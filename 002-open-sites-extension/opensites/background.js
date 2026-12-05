// OpenSites — background service worker.
//
// Does every network check and owns the result cache. Content scripts never
// fetch anything themselves: page CSP and CORS would break it, and the search
// page must not be able to see or influence the checks.
//
// MV3 service workers can be stopped at any moment (usually after ~30s idle).
// Everything that must survive lives in chrome.storage; the in-memory maps
// below (in-flight checks, the concurrency queue) are only optimisations and
// are safe to lose.

"use strict";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MAX_CONCURRENT_CHECKS = 6;
const CACHE_PREFIX = "cache:";
const PRUNE_EVERY_N_WRITES = 25;
const MAX_URL_LENGTH = 2048;
const BADGE_COLOR = "#d93025";
const BADGE_TEXT_COLOR = "#ffffff";

// Single source of truth for settings. The popup asks for these via the
// "getSettings" message instead of keeping its own copy.
const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  timeoutSec: 6, // abort a check after this long → ❌ "timeout"
  slowSec: 3, // answered, but slower than this → ⚠️ "slow"
  showSlow: true,
  ttlOkMin: 30, // cache lifetime of ✅ / ⚠️ results
  ttlBlockedMin: 5, // cache lifetime of ❌ results (blocks change, sites come back)
  // Hosts that ISPs redirect blocked sites to. Matching is "equal or
  // subdomain of", so "example-isp.net" also matches "block.example-isp.net".
  // Add your own ISP's block page host in the popup.
  blockPageHosts: Object.freeze(["warning.rt.ru"]),
});

// [min, max] for each numeric setting.
const LIMITS = Object.freeze({
  timeoutSec: [1, 30],
  slowSec: [0.5, 30],
  ttlOkMin: [0, 1440],
  ttlBlockedMin: [0, 1440],
});

const REASON_NETWORK =
  "network error: DNS failure, connection refused/reset or TLS error";
const REASON_OFFLINE = "you are offline";
const REASON_NO_PERMISSION =
  "OpenSites is not allowed to access this site (check “Site access” on the extension's details page)";
const REASON_BAD_URL = "not a checkable http(s) address";

// Session storage is in memory, survives service-worker restarts and is wiped
// when the browser closes, which is what we want for a privacy-friendly cache.
const cacheArea = chrome.storage.session ?? chrome.storage.local;

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

let settingsPromise = null;

function getSettings() {
  settingsPromise ??= chrome.storage.sync
    .get(Object.keys(DEFAULT_SETTINGS))
    .then(sanitizeSettings)
    .catch(() => sanitizeSettings({}));
  return settingsPromise;
}

function sanitizeSettings(raw) {
  const settings = { ...DEFAULT_SETTINGS, blockPageHosts: [...DEFAULT_SETTINGS.blockPageHosts] };
  for (const key of ["enabled", "showSlow"]) {
    if (typeof raw?.[key] === "boolean") settings[key] = raw[key];
  }
  for (const [key, [min, max]] of Object.entries(LIMITS)) {
    const value = Number(raw?.[key]);
    if (raw?.[key] !== undefined && raw?.[key] !== "" && Number.isFinite(value)) {
      settings[key] = Math.min(max, Math.max(min, value));
    }
  }
  if (Array.isArray(raw?.blockPageHosts)) {
    settings.blockPageHosts = normalizeHostList(raw.blockPageHosts);
  }
  return settings;
}

// Accepts "host", "https://host/path", "host:8080", "*.host" and returns bare
// lower-case hostnames, without duplicates or blanks.
function normalizeHostList(list) {
  const hosts = new Set();
  for (const item of list) {
    const host = String(item ?? "")
      .trim()
      .toLowerCase()
      .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
      .replace(/^\*\./, "")
      .replace(/[/?#].*$/, "")
      .replace(/:\d+$/, "")
      .replace(/\.$/, "");
    if (host && !host.startsWith("#")) hosts.add(host);
  }
  return [...hosts];
}

chrome.storage.onChanged.addListener((_changes, area) => {
  if (area === "sync") settingsPromise = null;
});

// ---------------------------------------------------------------------------
// Target parsing
// ---------------------------------------------------------------------------

// Returns { origin, domain } for an http(s) URL, or null. We only ever look
// at the origin (scheme://host:port): the path and query of a search result
// are not needed for a reachability check and are never stored.
function parseTarget(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.length > MAX_URL_LENGTH) return null;
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!url.hostname) return null;
  // Keep the scheme of the result link. Many blocks only affect HTTPS (SNI
  // filtering), so probing http:// for an https:// result could report a
  // false "works" for a site the user can't actually open.
  return { origin: url.origin, domain: url.hostname };
}

async function hasHostPermission(origin) {
  try {
    return await chrome.permissions.contains({ origins: [`${origin}/*`] });
  } catch {
    // Some origins (e.g. IPv6 literals) can't be expressed as a match
    // pattern. Assume the <all_urls> grant covers them and let fetch decide.
    return true;
  }
}

// ---------------------------------------------------------------------------
// Probing
// ---------------------------------------------------------------------------

// A browser extension cannot send ICMP ping. We send an HTTP HEAD request to
// the site's root instead:
//  * HEAD asks only for headers, so no page body is downloaded.
//  * The worker has <all_urls> host permission, so CORS does not apply and
//    we can read the status and the final URL after redirects.
//  * No cookies, no cache, no referrer: the site sees an anonymous request
//    and learns nothing about what the user searched for.
async function probe({ origin, domain }, settings) {
  const timeoutMs = settings.timeoutSec * 1000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = performance.now();
  const elapsed = () => Math.round(performance.now() - startedAt);

  try {
    const response = await fetch(`${origin}/`, {
      method: "HEAD",
      credentials: "omit",
      cache: "no-store",
      redirect: "follow",
      referrerPolicy: "no-referrer",
      signal: controller.signal,
    });
    const finalHost = hostnameOf(response.url);
    return {
      origin,
      domain,
      reachable: true,
      ms: elapsed(),
      httpStatus: response.status,
      finalHost: finalHost && finalHost !== domain ? finalHost : "",
      checkedAt: Date.now(),
    };
  } catch {
    const offline = self.navigator?.onLine === false;
    let reason = REASON_NETWORK;
    if (controller.signal.aborted) reason = `timeout after ${formatSeconds(settings.timeoutSec)}s`;
    else if (offline) reason = REASON_OFFLINE;
    // fetch() only ever rejects with a generic "Failed to fetch" TypeError:
    // the browser deliberately hides whether it was DNS, a refused/reset
    // connection or a TLS failure, so we can't be more specific here.
    return { origin, domain, reachable: false, ms: elapsed(), reason, offline, checkedAt: Date.now() };
  } finally {
    clearTimeout(timer);
  }
}

// Turns a raw probe (or cache entry) into a status using the *current*
// settings. Classification happens on every read, so editing the block-page
// list or the slow threshold takes effect immediately, even for cached data.
function classify(raw, settings) {
  if (!raw.reachable) return { status: "blocked", reason: raw.reason || REASON_NETWORK };

  // Any HTTP response at all — 200, 301, 403, 404, 405, 500… — proves that
  // DNS resolved, a TCP connection opened, TLS succeeded and the server
  // spoke HTTP. That is exactly "the site is not blocked". Plenty of servers
  // answer HEAD with 403/405 and still open fine in a browser.
  //
  // Exception: many ISPs answer blocked plain-http sites with a redirect to
  // their own "this site is blocked" page. fetch() follows it, so the final
  // URL (response.url) ends up on a different host. If that host is on the
  // user's block-page list, the site is blocked.
  if (raw.finalHost) {
    if (matchesHostList(raw.finalHost, settings.blockPageHosts)) {
      return { status: "blocked", reason: `redirected to block page (${raw.finalHost})` };
    }
    // A public site that redirects into a private network is almost always
    // an ISP block page or a captive portal, never a real website.
    if (isPrivateHost(raw.finalHost) && !isPrivateHost(raw.domain)) {
      return {
        status: "blocked",
        reason: `redirected to a private network address (${raw.finalHost}), likely an ISP block page`,
      };
    }
  }

  if (settings.showSlow && raw.ms > settings.slowSec * 1000) {
    return { status: "slow", reason: `slow: answered in ${raw.ms} ms` };
  }
  return { status: "ok", reason: "" };
}

function matchesHostList(host, list) {
  return list.some((entry) => host === entry || host.endsWith(`.${entry}`));
}

function isPrivateHost(host) {
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127) // carrier-grade NAT, used by ISPs
    );
  }
  if (host.startsWith("[")) {
    const v6 = host.slice(1, -1);
    return v6 === "::1" || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6);
  }
  return false;
}

// ---------------------------------------------------------------------------
// Concurrency limit + in-flight dedupe
// ---------------------------------------------------------------------------

const inflight = new Map(); // origin → Promise<raw>
const queue = [];
let activeChecks = 0;

function runLimited(task) {
  return new Promise((resolve, reject) => {
    queue.push({ task, resolve, reject });
    pumpQueue();
  });
}

function pumpQueue() {
  while (activeChecks < MAX_CONCURRENT_CHECKS && queue.length > 0) {
    const { task, resolve, reject } = queue.shift();
    activeChecks += 1;
    Promise.resolve()
      .then(task)
      .then(resolve, reject)
      .finally(() => {
        activeChecks -= 1;
        pumpQueue();
      });
  }
}

// If the same origin is already being checked, every caller gets the same
// promise, so one results page never probes a site twice at once.
function checkOrigin(target) {
  let pending = inflight.get(target.origin);
  if (!pending) {
    pending = runLimited(async () => probe(target, await getSettings()))
      .then(async (raw) => {
        await writeCache(raw);
        return raw;
      })
      .finally(() => inflight.delete(target.origin));
    inflight.set(target.origin, pending);
  }
  return pending;
}

// ---------------------------------------------------------------------------
// Cache (domain → status only; never URLs or search queries)
// ---------------------------------------------------------------------------

let writesSincePrune = 0;

const cacheKey = (origin) => CACHE_PREFIX + origin;

function ttlMs(status, settings) {
  const minutes = status === "blocked" ? settings.ttlBlockedMin : settings.ttlOkMin;
  return minutes * 60_000;
}

async function readCache(origin, settings) {
  try {
    const key = cacheKey(origin);
    const entry = (await cacheArea.get(key))[key];
    if (!entry || typeof entry.checkedAt !== "number") return null;
    const { status } = classify(entry, settings);
    if (Date.now() - entry.checkedAt > ttlMs(status, settings)) return null;
    return entry;
  } catch {
    return null;
  }
}

async function writeCache(raw) {
  // A failure caused by the user's own connection being down says nothing
  // about the site, so don't remember it.
  if (raw.offline) return;
  try {
    await cacheArea.set({ [cacheKey(raw.origin)]: raw });
    writesSincePrune += 1;
    if (writesSincePrune >= PRUNE_EVERY_N_WRITES) {
      writesSincePrune = 0;
      await pruneCache();
    }
  } catch {
    // Quota or a storage hiccup: the result is still returned, just not cached.
  }
}

async function pruneCache() {
  try {
    const settings = await getSettings();
    const maxAge = Math.max(settings.ttlOkMin, settings.ttlBlockedMin) * 60_000;
    const all = await cacheArea.get(null);
    const now = Date.now();
    const stale = Object.keys(all).filter(
      (key) => key.startsWith(CACHE_PREFIX) && !(now - all[key]?.checkedAt <= maxAge),
    );
    if (stale.length > 0) await cacheArea.remove(stale);
  } catch {
    // Pruning is best effort.
  }
}

async function clearCache() {
  const all = await cacheArea.get(null);
  const keys = Object.keys(all).filter((key) => key.startsWith(CACHE_PREFIX));
  if (keys.length > 0) await cacheArea.remove(keys);
  return { ok: true, removed: keys.length };
}

// ---------------------------------------------------------------------------
// Public check API
// ---------------------------------------------------------------------------

function present(raw, settings, cached) {
  const { status, reason } = classify(raw, settings);
  return {
    domain: raw.domain,
    origin: raw.origin,
    status,
    ms: raw.ms,
    reason,
    checkedAt: raw.checkedAt,
    httpStatus: raw.httpStatus ?? null,
    finalHost: raw.finalHost || "",
    cached,
  };
}

async function handleCheck(rawUrl, { force }) {
  const target = parseTarget(rawUrl);
  if (!target) return { status: "unknown", reason: REASON_BAD_URL, checkedAt: Date.now() };

  // Users can restrict an <all_urls> extension to "on click" or specific
  // sites. Without access the fetch fails with a CORS error, which would
  // look exactly like a block, so report it as "can't check" instead.
  if (!(await hasHostPermission(target.origin))) {
    return { ...target, status: "unknown", reason: REASON_NO_PERMISSION, checkedAt: Date.now() };
  }

  const settings = await getSettings();
  if (!force) {
    const cached = await readCache(target.origin, settings);
    if (cached) return present(cached, settings, true);
  }
  const raw = await checkOrigin(target);
  return present(raw, await getSettings(), false);
}

function setToolbarBadge(tabId, stats) {
  if (typeof tabId !== "number" || tabId < 0) return;
  const blocked = Math.max(0, Number(stats?.blocked) || 0);
  const text = blocked > 0 ? String(Math.min(blocked, 999)) : "";
  // Tab-specific values reset automatically when the tab navigates away.
  chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: BADGE_COLOR }).catch(() => {});
  chrome.action.setBadgeTextColor?.({ tabId, color: BADGE_TEXT_COLOR })?.catch?.(() => {});
}

// ---------------------------------------------------------------------------
// Messaging
// ---------------------------------------------------------------------------

const HANDLERS = {
  check: (msg) => handleCheck(msg.url, { force: false }),
  recheck: (msg) => handleCheck(msg.url, { force: true }),
  clearCache: () => clearCache(),
  getSettings: async () => ({ settings: await getSettings(), defaults: DEFAULT_SETTINGS, limits: LIMITS }),
  stats: (msg, sender) => {
    setToolbarBadge(sender.tab?.id, msg.stats);
    return { ok: true };
  },
};

// Listeners must be registered synchronously at the top level so Chrome can
// wake the worker for them.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  const handler = HANDLERS[msg?.type];
  if (!handler) return false;
  Promise.resolve()
    .then(() => handler(msg, sender))
    .then(sendResponse, (err) => sendResponse({ error: String(err?.message ?? err) }));
  return true; // keep the channel open for the async response
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function hostnameOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function formatSeconds(sec) {
  return Number.isInteger(sec) ? String(sec) : sec.toFixed(1);
}

// Drop expired entries whenever the worker wakes up.
pruneCache();
