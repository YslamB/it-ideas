// Tasklane: pieces every task provider shares. The error type, the HTTP
// transport (timeouts, Retry-After) and a small request throttle.
//
// No chrome.* calls, so the providers built on it can be unit-tested in Node.

export const REQUEST_TIMEOUT_MS = 25_000;
export const MAX_ITEMS = 5_000; // Safety stop per source, the same for every provider.
export const MAX_INLINE_WAIT_MS = 20_000; // Longer Retry-After waits become a back-off instead.
const MAX_RETRIES = 3;

// Error kinds the UI knows how to explain. Every failure becomes
// { kind, message } with one of these kinds.
export const ErrorKind = Object.freeze({
  NETWORK: 'network', // fetch failed or timed out (offline, DNS, proxy)
  UNAUTHORIZED: 'unauthorized', // 401: token invalid, expired or revoked
  SCOPES: 'scopes', // token lacks a required scope / permission
  SSO: 'sso', // org uses SAML SSO and the token is not authorized for it
  FORBIDDEN: 'forbidden', // other 403: no access to this resource
  NOT_FOUND: 'notFound', // project / board / database does not exist or is invisible
  NOT_SHARED: 'notShared', // Notion: the database is not shared with the integration
  RATE_LIMITED: 'rateLimited', // primary or secondary rate limit, or 429
  SERVER: 'server', // 5xx from the provider
  BAD_INPUT: 'badInput', // we rejected the input before calling the API, or the API did
  GRAPHQL: 'graphql', // any other GitHub GraphQL error
  NEEDS_FIELDS: 'needsFields', // Jira: the transition has a screen with required fields
  NO_TRANSITION: 'noTransition', // Jira: the workflow has no transition to that column
  NO_PERMISSION: 'noPermission', // the browser permission for the provider's host is missing
  SETUP: 'setup', // the source needs a setting before it can load (e.g. "which Notion user are you")
});

/** The only error type providers throw. */
export class TasklaneError extends Error {
  constructor(kind, message, extra = {}) {
    super(message);
    this.name = 'TasklaneError';
    this.kind = kind;
    Object.assign(this, extra);
  }
}

/** Turns anything thrown into a plain, serializable { kind, message } object. */
export function toPlainError(err) {
  if (err instanceof TasklaneError) {
    const plain = { kind: err.kind, message: err.message };
    for (const key of ['resetAt', 'retryAt', 'url', 'section']) if (err[key]) plain[key] = err[key];
    return plain;
  }
  return { kind: 'internal', message: 'Something went wrong inside Tasklane. Try again.' };
}

/**
 * Parses a Retry-After header (seconds or an HTTP date) into milliseconds to
 * wait. Returns null when the header is missing or unreadable.
 */
export function parseRetryAfter(value, now = Date.now()) {
  if (value == null || value === '') return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A request queue: at most `concurrency` calls at once, at least
 * `minIntervalMs` between starts, and a shared pause after a 429.
 *
 * `now` and `sleep` are injectable so tests can run on a fake clock.
 */
export function createLimiter({ concurrency = 1, minIntervalMs = 0, now = Date.now, sleep = defaultSleep } = {}) {
  let active = 0;
  let nextStart = 0;
  let pausedUntil = 0;
  let pumping = false;
  const waiting = [];

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (waiting.length > 0 && active < concurrency) {
        const wait = Math.max(nextStart, pausedUntil) - now();
        if (wait > 0) {
          // A 429 may extend the pause while we sleep, so check again after.
          await sleep(wait);
          continue;
        }
        active++;
        nextStart = now() + minIntervalMs;
        waiting.shift()();
      }
    } finally {
      pumping = false;
    }
  }

  return {
    /** Runs `task` when a slot is free. */
    async run(task) {
      await new Promise((resolve) => {
        waiting.push(resolve);
        pump();
      });
      try {
        return await task();
      } finally {
        active--;
        pump();
      }
    },
    /** Holds every queued request until `time` (ms since epoch). */
    pauseUntil(time) {
      pausedUntil = Math.max(pausedUntil, time);
    },
    now,
  };
}

/**
 * Sends one JSON request through a provider's limiter.
 *
 * On 429 it honors Retry-After: short waits pause the whole queue and the
 * request is retried; long ones (or too many retries) throw RATE_LIMITED with
 * `retryAt`, so the worker can back off until then. Any other non-2xx
 * response goes to the provider's `classify(response, body)`.
 *
 * @param {{ url: string, method?: string, headers?: object, body?: object,
 *   label: string, limiter: ReturnType<typeof createLimiter>,
 *   classify: (response: Response, body: any) => TasklaneError }} options
 * @returns {Promise<any>} the parsed JSON body (null for an empty body)
 */
export async function requestJson({ url, method = 'GET', headers = {}, body, label, limiter, classify }) {
  for (let attempt = 0; ; attempt++) {
    const { response, json, retryAt, retry } = await limiter.run(async () => {
      const result = await fetchOnce({ url, method, headers, body, label });
      if (result.response.status !== 429) return result;
      const waitMs = parseRetryAfter(result.response.headers.get('retry-after'), limiter.now()) ?? 2 ** attempt * 1000;
      const inline = attempt + 1 < MAX_RETRIES && waitMs <= MAX_INLINE_WAIT_MS;
      // Pause before this slot is released, so no queued request slips through.
      if (inline) limiter.pauseUntil(limiter.now() + waitMs);
      return { ...result, retryAt: limiter.now() + waitMs, retry: inline };
    });
    if (response.ok) return json;
    if (response.status === 429) {
      if (retry) continue;
      throw rateLimitError(label, retryAt);
    }
    throw classify(response, json);
  }
}

async function fetchOnce({ url, method, headers, body, label }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: body === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
      cache: 'no-store',
      credentials: 'omit', // Never send site cookies; only the token authenticates.
    });
  } catch (err) {
    throw new TasklaneError(
      ErrorKind.NETWORK,
      err?.name === 'AbortError'
        ? `${label} took too long to answer. Try again.`
        : `Can't reach ${label}. Check your internet connection.`,
    );
  } finally {
    clearTimeout(timer);
  }
  let json = null;
  try {
    json = await response.json();
  } catch {
    // Empty or non-JSON bodies (204, HTML error pages from a proxy) are fine.
  }
  return { response, json };
}

export function rateLimitError(label, retryAt) {
  const when = retryAt
    ? ` Tasklane will try again after ${new Date(retryAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`
    : ' Try again in a minute.';
  return new TasklaneError(ErrorKind.RATE_LIMITED, `${label} is rate-limiting requests.${when}`, {
    retryAt: retryAt ? new Date(retryAt).toISOString() : null,
  });
}

/** Trims an API message for display. Provider messages never contain credentials. */
export function apiMessage(text, max = 200) {
  const s = String(text ?? '').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * Maps a provider color name to one of the eight colors the popup knows
 * (GitHub Projects option colors).
 */
export function toOptionColor(name) {
  const key = String(name ?? '').toLowerCase();
  if (/green/.test(key)) return 'GREEN';
  if (/yellow/.test(key)) return 'YELLOW';
  if (/orange|brown/.test(key)) return 'ORANGE';
  if (/red/.test(key)) return 'RED';
  if (/pink/.test(key)) return 'PINK';
  if (/purple/.test(key)) return 'PURPLE';
  if (/blue(?!-gray)/.test(key)) return 'BLUE';
  return 'GRAY';
}
