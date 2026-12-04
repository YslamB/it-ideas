// Tasklane: service worker.
//
// Owns everything that talks to GitHub, Jira and Notion: credentials,
// refreshes, the task cache, the toolbar badge, auto-refresh alarms and
// notifications. MV3 workers are stopped after ~30 s of idle, so nothing
// important lives only in memory: the cache is in chrome.storage.local,
// short-lived state in storage.session.
//
// The worker never branches on a provider's name: everything provider-specific
// goes through the interface in providers/index.js.

import { PROVIDER_IDS, getProvider, detectProvider } from './providers/index.js';
import { ErrorKind, toPlainError } from './providers/common.js';
import { migrateStorage, LEGACY_TOKEN_KEY } from './migrate.js';
import {
  LOCAL,
  SYNC,
  SESSION,
  loadPrefs,
  loadProjects,
  badgeText,
  flattenTasks,
  isClosedTask,
  isTaskDone,
  isTaskUrl,
  projectLabel,
} from './shared.js';

const ALARM_NAME = 'tasklane-refresh';
const SLOW_REFRESH_MINUTES = 60; // used while a provider is rate-limited
const MAX_NOTIFICATIONS = 3;
const NOTIFICATION_PREFIX = 'tasklane|';
const BADGE_COLOR = '#1f6feb';
const BADGE_ERROR_COLOR = '#cf222e';
const RECENT_MOVE_TTL_MS = 5 * 60_000;
const STARTUP_STALE_MS = 5 * 60_000;

// ---------------------------------------------------------------------------
// Credentials: the one seam for authentication
// ---------------------------------------------------------------------------

/**
 * Returns a provider's credentials, or null when it is not connected.
 * This is the only place that reads them. To switch a provider from a
 * pasted token to OAuth later (GitHub Device Flow, Atlassian OAuth 2.0 3LO,
 * Notion public-integration OAuth), change this function and
 * saveCredentials() only.
 */
async function getCredentials(provider) {
  try {
    const { [LOCAL.CREDENTIALS]: all } = await chrome.storage.local.get(LOCAL.CREDENTIALS);
    const creds = all?.[provider];
    return creds && typeof creds === 'object' ? creds : null;
  } catch {
    return null;
  }
}

/** Stores (or, with null, deletes) one provider's credentials. */
async function saveCredentials(provider, creds) {
  const { [LOCAL.CREDENTIALS]: all = {} } = await chrome.storage.local.get(LOCAL.CREDENTIALS);
  if (creds) all[provider] = creds;
  else delete all[provider];
  await chrome.storage.local.set({ [LOCAL.CREDENTIALS]: all });
}

async function getAccounts() {
  const { [LOCAL.ACCOUNT]: accounts } = await chrome.storage.local.get(LOCAL.ACCOUNT);
  return accounts && typeof accounts === 'object' ? accounts : {};
}

async function getCache() {
  const { [LOCAL.CACHE]: cache } = await chrome.storage.local.get(LOCAL.CACHE);
  return { fetchedAt: null, projects: {}, providers: {}, ...(cache ?? {}) };
}

async function setCache(cache) {
  await chrome.storage.local.set({ [LOCAL.CACHE]: cache });
}

/**
 * Whether the browser still lets us reach the provider's host. Jira and
 * Notion hosts are optional permissions, and the user can revoke them from
 * chrome://extensions at any time.
 */
async function hasAccess(provider, creds) {
  const origins = provider.origins(creds);
  if (origins.length === 0) return true;
  try {
    return await chrome.permissions.contains({ origins });
  } catch {
    return false;
  }
}

function noPermissionError(provider, creds) {
  return {
    kind: ErrorKind.NO_PERMISSION,
    message: `Chrome isn't letting Tasklane reach ${provider.label}. Grant access to load and move these tasks.`,
    provider: provider.id,
    origins: provider.origins(creds),
  };
}

function notConnectedError(provider) {
  return {
    kind: ErrorKind.SETUP,
    message: `Connect ${provider.label} first (Settings → Accounts → ${provider.label}).`,
    provider: provider.id,
    section: `account-${provider.id}`,
  };
}

// ---------------------------------------------------------------------------
// Event listeners. They are registered synchronously at the top level so
// Chrome can wake the worker for them.
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(({ reason }) => {
  safely(async () => {
    const migrated = await migrate();
    await scheduleAlarm();
    await updateBadge();
    if (reason === 'install') await chrome.runtime.openOptionsPage();
    if (migrated) await refresh({ queue: true });
  });
});

chrome.runtime.onStartup.addListener(() => {
  safely(async () => {
    await migrate();
    await scheduleAlarm();
    await updateBadge();
    const cache = await getCache();
    if (!cache.fetchedAt || Date.now() - cache.fetchedAt > STARTUP_STALE_MS) await refresh();
  });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) safely(() => refresh());
});

chrome.storage.onChanged.addListener((changes, area) => {
  safely(() => onStorageChanged(changes, area));
});

// A host permission granted from the popup's "Grant access", or revoked in
// chrome://extensions: refresh so the banners and tasks follow.
chrome.permissions.onAdded.addListener((permissions) => {
  registerNotificationHandlers();
  if (permissions.origins?.length) safely(() => refresh({ queue: true }));
});
chrome.permissions.onRemoved.addListener((permissions) => {
  if (permissions.origins?.length) safely(() => refresh({ queue: true }));
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Only our own pages may talk to the worker. There are no content scripts
  // and no externally_connectable, but check anyway.
  if (sender.id !== chrome.runtime.id || !message || typeof message.type !== 'string') return false;
  handleMessage(message)
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: toPlainError(err) }));
  return true; // keep the channel open for the async response
});

// Notifications are an optional permission, so chrome.notifications only
// exists after the user turns the feature on.
let notificationHandlersReady = false;
function registerNotificationHandlers() {
  if (notificationHandlersReady || !chrome.notifications) return;
  notificationHandlersReady = true;
  chrome.notifications.onClicked.addListener((id) => {
    safely(async () => {
      if (!id.startsWith(NOTIFICATION_PREFIX)) return;
      // "tasklane|<provider>|<url>"
      const rest = id.slice(NOTIFICATION_PREFIX.length);
      const url = rest.slice(rest.indexOf('|') + 1);
      if (isTaskUrl(url)) await chrome.tabs.create({ url });
      await chrome.notifications.clear(id);
    });
  });
}
registerNotificationHandlers();

/** Runs an async task and swallows errors, so no listener throws uncaught. */
function safely(task) {
  Promise.resolve()
    .then(task)
    .catch((err) => console.warn('Tasklane:', err?.kind ?? err?.name ?? 'error', err?.message ?? ''));
}

// ---------------------------------------------------------------------------
// Migration from v0.1.0 (see migrate.js)
// ---------------------------------------------------------------------------

async function migrate() {
  const [local, sync] = await Promise.all([
    chrome.storage.local.get([LEGACY_TOKEN_KEY, LOCAL.CREDENTIALS, LOCAL.ACCOUNT, LOCAL.CACHE, LOCAL.UI]),
    chrome.storage.sync.get(SYNC.PROJECTS),
  ]);
  const changes = migrateStorage({ local, sync });
  if (!changes) return false;
  // Local first: when the new project keys land in sync, the cache and the
  // credentials they need are already in place.
  if (Object.keys(changes.local.set).length > 0) await chrome.storage.local.set(changes.local.set);
  if (changes.local.remove.length > 0) await chrome.storage.local.remove(changes.local.remove);
  if (Object.keys(changes.sync.set).length > 0) await chrome.storage.sync.set(changes.sync.set);
  return true;
}

// ---------------------------------------------------------------------------
// Messages from the popup and the options page
// ---------------------------------------------------------------------------

async function handleMessage(message) {
  switch (message.type) {
    case 'getTasks':
      return getTasks();
    case 'refresh':
      return refresh({ queue: Boolean(message.force) });
    case 'connect':
      return connect(message.provider, message.credentials);
    case 'disconnect':
      return disconnect(message.provider);
    case 'validateSource':
      return validateSource(message.url);
    case 'listNotionPeople':
      return listNotionPeople();
    case 'setNotionUser':
      return setNotionUser(message.user);
    case 'getMoveTargets':
      return getMoveTargets(message);
    case 'moveStatus':
      return moveStatus(message);
    case 'clearCache':
      return clearCache();
    default:
      return { ok: false, error: { kind: 'badInput', message: `Unknown message: ${message.type}` } };
  }
}

async function getTasks() {
  const [cache, projects] = await Promise.all([getCache(), loadProjects()]);
  return { tasks: flattenTasks(cache, projects), projects, fetchedAt: cache.fetchedAt, providers: cache.providers };
}

/**
 * Validates and stores a provider's credentials. The options page has
 * already asked for the host permission (it must, from the user's click).
 */
async function connect(providerId, input) {
  const provider = getProvider(providerId);
  if (!provider) return { error: { kind: 'badInput', message: 'Unknown provider.' } };

  let creds;
  let account;
  try {
    creds = provider.normalizeCredentials(input);
    if (!(await hasAccess(provider, creds))) return { error: noPermissionError(provider, creds) };
    account = await provider.fetchAccount(creds);
  } catch (err) {
    return { error: toPlainError(err) };
  }

  const [accounts, previousCreds] = await Promise.all([getAccounts(), getCredentials(providerId)]);
  const previous = accounts[providerId];
  // Reconnecting the same Notion workspace keeps "which user are you".
  if (previous?.me && previous.id === account.id) account.me = previous.me;
  account.connectedAt = Date.now();
  await saveCredentials(providerId, creds);
  await chrome.storage.local.set({ [LOCAL.ACCOUNT]: { ...accounts, [providerId]: account } });

  // A Jira site that changed leaves the old site's permission behind.
  const stale = provider.origins(previousCreds ?? {}).filter((o) => !provider.origins(creds).includes(o));
  if (stale.length > 0) await chrome.permissions.remove({ origins: stale }).catch(() => {});

  // Another user's cached tasks don't belong to this one.
  const cache = await getCache();
  if (previous && previous.id !== account.id) {
    for (const p of await loadProjects()) if (p.provider === providerId) delete cache.projects[p.key];
  }
  cache.providers[providerId] = { ...(cache.providers[providerId] ?? {}), authError: null, permissionError: null };
  await setCache(cache);
  await updateBadge();
  safely(() => refresh({ queue: true }));
  return { account };
}

/** Removes one provider: its credentials, account, sources, cache and host permission. */
async function disconnect(providerId) {
  const provider = getProvider(providerId);
  if (!provider) return { error: { kind: 'badInput', message: 'Unknown provider.' } };
  const creds = await getCredentials(providerId);
  await saveCredentials(providerId, null);

  const accounts = await getAccounts();
  delete accounts[providerId];
  await chrome.storage.local.set({ [LOCAL.ACCOUNT]: accounts });

  const projects = await loadProjects();
  const removed = projects.filter((p) => p.provider === providerId);
  const cache = await getCache();
  for (const p of removed) delete cache.projects[p.key];
  delete cache.providers[providerId];
  await setCache(cache);
  if (removed.length > 0) await chrome.storage.sync.set({ [SYNC.PROJECTS]: projects.filter((p) => p.provider !== providerId) });

  const origins = provider.origins(creds ?? {});
  if (origins.length > 0) await chrome.permissions.remove({ origins }).catch(() => {});
  await updateBadge();
  return { ok: true, removedSources: removed.length };
}

async function clearCache() {
  await chrome.storage.local.remove(LOCAL.CACHE);
  await chrome.storage.session.remove(SESSION.RECENT_MOVES);
  await updateBadge();
  return { ok: true };
}

/**
 * Checks a pasted link: which provider, is it connected, and can we load
 * it? Returns the source config to save and the pickers to show.
 */
async function validateSource(url) {
  const providerId = detectProvider(url);
  if (!providerId) {
    return {
      error: {
        kind: 'badInput',
        message: 'Paste a GitHub project, a Jira board or project, or a Notion database link.',
      },
    };
  }
  const provider = getProvider(providerId);
  let descriptor;
  try {
    descriptor = provider.parseSourceUrl(url);
  } catch (err) {
    return { error: toPlainError(err) };
  }
  const creds = await getCredentials(providerId);
  if (!creds) return { error: notConnectedError(provider) };
  if (!(await hasAccess(provider, creds))) return { error: noPermissionError(provider, creds) };

  try {
    const { meta, settings } = await provider.fetchSource(creds, descriptor);
    return { source: { ...descriptor, ...settings, nickname: '' }, meta };
  } catch (err) {
    return { error: toPlainError(err) };
  }
}

async function listNotionPeople() {
  const provider = getProvider('notion');
  const creds = await getCredentials(provider.id);
  if (!creds) return { error: notConnectedError(provider) };
  if (!(await hasAccess(provider, creds))) return { error: noPermissionError(provider, creds) };
  try {
    return { people: await provider.fetchPeople(creds) };
  } catch (err) {
    return { error: toPlainError(err) };
  }
}

async function setNotionUser(user) {
  const accounts = await getAccounts();
  if (!accounts.notion) return { error: notConnectedError(getProvider('notion')) };
  if (!user?.id || typeof user.id !== 'string') return { error: { kind: 'badInput', message: 'Pick a user from the list.' } };
  accounts.notion = { ...accounts.notion, me: { id: user.id, name: String(user.name ?? '') } };
  await chrome.storage.local.set({ [LOCAL.ACCOUNT]: accounts });
  safely(() => refresh({ queue: true }));
  return { account: accounts.notion };
}

// ---------------------------------------------------------------------------
// Moving a task
// ---------------------------------------------------------------------------

/** Finds the saved source, cached task, provider and credentials for a move. */
async function taskContext(sourceKey, taskKey) {
  const [projects, cache] = await Promise.all([loadProjects(), getCache()]);
  const config = projects.find((p) => p.key === sourceKey);
  const entry = config && cache.projects?.[config.key];
  const task = entry?.tasks?.find((t) => t.key === taskKey);
  const provider = config && getProvider(config.provider);
  if (!provider || !entry?.meta || !task) {
    return { error: { kind: 'badInput', message: 'This task changed. Refresh and try again.' } };
  }
  const creds = await getCredentials(provider.id);
  if (!creds) return { error: notConnectedError(provider) };
  if (!(await hasAccess(provider, creds))) return { error: noPermissionError(provider, creds) };
  return { provider, creds, config, meta: entry.meta, task };
}

/** The statuses a task can move to (Jira asks its workflow; others allow all). */
async function getMoveTargets({ sourceKey, taskKey }) {
  const ctx = await taskContext(sourceKey, taskKey);
  if (ctx.error) return { error: ctx.error };
  try {
    return { targets: await ctx.provider.getMoveTargets(ctx.creds, ctx.task, { config: ctx.config, meta: ctx.meta }) };
  } catch (err) {
    return { error: toPlainError(err) };
  }
}

/**
 * Changes a task's status at its source.
 *
 * The popup has already moved the row (optimistic update). If this fails it
 * rolls the row back. On success we patch the cached task and remember the
 * move in session storage for a few minutes, so a refresh that started
 * *before* the move can't put the old status back.
 */
async function moveStatus({ sourceKey, taskKey, optionId = null }) {
  const ctx = await taskContext(sourceKey, taskKey);
  if (ctx.error) return { ok: false, error: ctx.error };
  const field = ctx.meta.statusField;
  // Only accept moves to a status we know about.
  if (optionId != null ? !field?.options.some((o) => o.id === optionId) : !field?.clearable) {
    return { ok: false, error: { kind: 'badInput', message: 'That status no longer exists. Refresh and try again.' } };
  }

  try {
    const { status, updatedAt } = await ctx.provider.moveTask(ctx.creds, ctx.task, { optionId }, { config: ctx.config, meta: ctx.meta });
    await rememberMove(taskKey, status);
    await patchCachedTask(sourceKey, taskKey, { status, updatedAt });
    return { ok: true, status, updatedAt };
  } catch (err) {
    const error = toPlainError(err);
    if (error.kind === ErrorKind.UNAUTHORIZED) await patchProviderState(ctx.provider.id, { authError: error });
    return { ok: false, error };
  }
}

async function rememberMove(taskKey, status) {
  const { [SESSION.RECENT_MOVES]: moves = {} } = await chrome.storage.session.get(SESSION.RECENT_MOVES);
  const now = Date.now();
  for (const [key, move] of Object.entries(moves)) {
    if (now - move.at > RECENT_MOVE_TTL_MS) delete moves[key];
  }
  moves[taskKey] = { status, at: now };
  await chrome.storage.session.set({ [SESSION.RECENT_MOVES]: moves });
}

async function patchCachedTask(sourceKey, taskKey, patch) {
  const cache = await getCache();
  const task = cache.projects?.[sourceKey]?.tasks?.find((t) => t.key === taskKey);
  if (!task) return;
  Object.assign(task, patch);
  await setCache(cache);
  await updateBadge(cache);
}

async function patchProviderState(providerId, patch) {
  const cache = await getCache();
  cache.providers[providerId] = { ...(cache.providers[providerId] ?? {}), ...patch };
  await setCache(cache);
  await updateBadge(cache);
}

// ---------------------------------------------------------------------------
// Refresh
// ---------------------------------------------------------------------------

let inflight = null;
let rerunQueued = false;

/**
 * Refreshes every source. Concurrent calls share one run: if a refresh is
 * already going, the caller gets the same promise. With `queue: true` (used
 * after credentials or the source list change) one more run follows, so the
 * change isn't lost.
 */
async function refresh({ queue = false } = {}) {
  if (inflight) {
    if (queue) rerunQueued = true;
    return inflight;
  }
  inflight = runRefresh().finally(() => {
    inflight = null;
  });
  const result = await inflight;
  if (rerunQueued) {
    rerunQueued = false;
    return refresh();
  }
  return result;
}

async function runRefresh() {
  const startedAt = Date.now();
  await setSyncState({ refreshing: true, startedAt });
  try {
    return await doRefresh(startedAt);
  } catch (err) {
    return { ok: false, error: toPlainError(err) };
  } finally {
    await setSyncState({ refreshing: false, startedAt });
  }
}

/**
 * Providers refresh in parallel, each with its own concurrency limit. A
 * failure in one provider or source never blocks the others: it keeps its
 * last good tasks and records the error next to them.
 */
async function doRefresh(startedAt) {
  const [projects, prev, accounts, prefs] = await Promise.all([loadProjects(), getCache(), getAccounts(), loadPrefs()]);
  const connected = [];
  for (const id of PROVIDER_IDS) {
    const creds = await getCredentials(id);
    if (creds) connected.push({ provider: getProvider(id), creds });
  }
  if (connected.length === 0) {
    await updateBadge();
    return { ok: false, error: { kind: ErrorKind.SETUP, message: 'Connect GitHub, Jira or Notion first.' } };
  }

  const results = await Promise.all(
    connected.map(({ provider, creds }) =>
      refreshProvider({
        provider,
        creds,
        account: accounts[provider.id],
        sources: projects.filter((p) => p.provider === provider.id),
        prev,
        prefs,
      }),
    ),
  );

  const next = { fetchedAt: prev.fetchedAt, projects: {}, providers: {} };
  const patches = [];
  const freshAccounts = {};
  for (const [i, result] of results.entries()) {
    const id = connected[i].provider.id;
    next.providers[id] = result.state;
    Object.assign(next.projects, result.entries);
    patches.push(...result.patches);
    if (result.account) freshAccounts[id] = result.account;
    if (result.loaded) next.fetchedAt = Date.now();
  }
  // Sources synced from another device whose provider isn't connected here.
  for (const p of projects) {
    if (next.projects[p.key]) continue;
    const provider = getProvider(p.provider);
    if (provider) next.projects[p.key] = { tasks: [], error: notConnectedError(provider) };
  }

  await applyRecentMoves(next, startedAt);
  await setCache(next);
  if (Object.keys(freshAccounts).length > 0) {
    // Re-read: the user may have changed an account while this refresh ran.
    await chrome.storage.local.set({ [LOCAL.ACCOUNT]: { ...(await getAccounts()), ...freshAccounts } });
  }
  await savePatches(patches);
  await updateBadge(next);
  await scheduleAlarm(next);
  safely(() => notifyNewTasks(prev, next, projects));

  const failed = connected.map(({ provider }) => next.providers[provider.id]).filter((s) => !s.fetchedAt || s.fetchedAt < startedAt);
  const error = failed.length === connected.length ? failed.map((s) => s.authError ?? s.permissionError ?? s.lastError).find(Boolean) : null;
  return { ok: !error, fetchedAt: next.fetchedAt, error: error ?? undefined };
}

/**
 * Refreshes one provider's sources.
 * @returns {{ state: object, entries: object, patches: object[], account: object|null, loaded: boolean }}
 */
async function refreshProvider({ provider, creds, account, sources, prev, prefs }) {
  const before = prev.providers?.[provider.id] ?? {};
  const state = {
    fetchedAt: before.fetchedAt ?? null,
    login: account?.login ?? before.login ?? null,
    rateLimit: before.rateLimit ?? null,
    authError: null,
    permissionError: null,
    offline: false,
    lastError: null,
    backoffUntil: null,
  };
  const entries = {};
  const keepAll = () => {
    for (const config of sources) entries[config.key] = prev.projects?.[config.key] ?? { tasks: [] };
  };
  const done = (extra = {}) => ({ state, entries, patches: [], account: null, loaded: false, ...extra });

  // Still inside a back-off after a 429: keep the saved tasks, don't call.
  if (before.backoffUntil && Date.parse(before.backoffUntil) > Date.now()) {
    keepAll();
    Object.assign(state, { backoffUntil: before.backoffUntil, lastError: before.lastError });
    return done();
  }
  if (!(await hasAccess(provider, creds))) {
    keepAll();
    state.permissionError = noPermissionError(provider, creds);
    return done();
  }

  let freshAccount = null;
  if (!account?.id) {
    try {
      freshAccount = { ...(account ?? {}), ...(await provider.fetchAccount(creds)) };
      account = freshAccount;
      state.login = account.login;
    } catch (err) {
      keepAll();
      failProvider(state, toPlainError(err), provider, before);
      return done();
    }
  }

  const patches = [];
  const rateLimits = [];
  let stopError = null;
  let networkFailures = 0;

  await mapLimit(sources, provider.CONCURRENCY, async (config) => {
    if (stopError) {
      entries[config.key] = prev.projects?.[config.key] ?? { tasks: [] };
      return;
    }
    try {
      const result = await loadSource(provider, creds, config, account, prefs);
      entries[config.key] = result.entry;
      if (result.patch) patches.push({ key: config.key, ...result.patch });
      rateLimits.push(...result.rateLimits);
    } catch (err) {
      const error = toPlainError(err);
      // An expired token or a 429 affects every source of this provider.
      if (error.kind === ErrorKind.UNAUTHORIZED || error.kind === ErrorKind.RATE_LIMITED) stopError ??= error;
      if (error.kind === ErrorKind.NETWORK) networkFailures++;
      // Keep the last good tasks so the popup still has something to show.
      entries[config.key] = { ...(prev.projects?.[config.key] ?? { tasks: [] }), error };
    }
  });

  if (stopError) {
    // One provider-wide banner says it; the sources keep their saved tasks.
    keepAll();
    failProvider(state, stopError, provider, before);
    return done({ account: freshAccount });
  }

  const offline = sources.length > 0 && networkFailures === sources.length;
  const rateLimit = rateLimits.reduce((low, r) => (!low || r.remaining < low.remaining ? r : low), null) ?? before.rateLimit;
  Object.assign(state, {
    fetchedAt: offline ? before.fetchedAt ?? null : Date.now(),
    rateLimit: rateLimit ? { ...rateLimit, low: rateLimit.remaining < (provider.RATE_LIMIT_LOW ?? 0) } : null,
    offline,
    lastError: offline ? { kind: ErrorKind.NETWORK, message: `Offline. Showing saved ${provider.label} tasks.` } : null,
  });
  return { state, entries, patches, account: freshAccount, loaded: !offline };
}

/** Records a provider-wide failure (expired token, offline, 429) in its state. */
function failProvider(state, error, provider, before) {
  if (error.kind === ErrorKind.UNAUTHORIZED) state.authError = error;
  if (error.kind === ErrorKind.NETWORK) {
    state.offline = true;
    error = { kind: ErrorKind.NETWORK, message: `Offline. Showing saved ${provider.label} tasks.` };
  }
  if (error.kind === ErrorKind.RATE_LIMITED) state.backoffUntil = error.retryAt ?? null;
  state.lastError = error;
  state.fetchedAt = before.fetchedAt ?? null;
}

/**
 * Loads one source: first its definition (so renamed or deleted columns,
 * fields and options are picked up), then the tasks assigned to the user.
 */
async function loadSource(provider, creds, config, account, prefs) {
  const { meta, settings, rateLimit } = await provider.fetchSource(creds, config);
  const merged = { ...config, ...settings };
  const result = await provider.fetchMyTasks(creds, { config: merged, meta, prefs }, account);
  return {
    entry: {
      fetchedAt: Date.now(),
      meta: { ...meta, settingsKey: settingsKey(provider, merged) },
      tasks: result.tasks,
      hiddenCount: result.hiddenCount,
      truncated: result.truncated,
      error: null,
    },
    patch: configPatch(config, settings),
    rateLimits: [rateLimit, result.rateLimit].filter(Boolean),
  };
}

function settingsKey(provider, config) {
  return JSON.stringify(provider.sourceSettings(config));
}

/** Keeps the saved source in sync with the provider (renames, resolved defaults). */
function configPatch(config, settings) {
  const patch = {};
  for (const [key, value] of Object.entries(settings)) {
    if ((config[key] ?? null) !== (value ?? null)) patch[key] = value;
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

async function savePatches(patches) {
  if (patches.length === 0) return;
  const projects = await loadProjects();
  let changed = false;
  for (const { key, ...patch } of patches) {
    const p = projects.find((x) => x.key === key);
    if (p) {
      Object.assign(p, patch);
      changed = true;
    }
  }
  if (changed) await chrome.storage.sync.set({ [SYNC.PROJECTS]: projects });
}

/** Re-applies moves made while this refresh was running (see moveStatus). */
async function applyRecentMoves(cache, startedAt) {
  const { [SESSION.RECENT_MOVES]: moves = {} } = await chrome.storage.session.get(SESSION.RECENT_MOVES);
  for (const entry of Object.values(cache.projects)) {
    for (const task of entry.tasks ?? []) {
      const move = moves[task.key];
      if (move && move.at >= startedAt) task.status = move.status;
    }
  }
}

async function mapLimit(list, limit, worker) {
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (index < list.length) await worker(list[index++]);
  });
  await Promise.all(runners);
}

async function setSyncState(state) {
  try {
    await chrome.storage.session.set({ [SESSION.SYNC_STATE]: state });
  } catch {
    // storage.session is best-effort UI state.
  }
}

// ---------------------------------------------------------------------------
// Alarm, badge, notifications
// ---------------------------------------------------------------------------

/** Uses chrome.alarms (not setInterval): MV3 workers are stopped when idle. */
async function scheduleAlarm(cacheArg) {
  const prefs = await loadPrefs();
  let minutes = Number(prefs.refreshMinutes) || 0;
  if (minutes <= 0) {
    await chrome.alarms.clear(ALARM_NAME);
    return;
  }
  const cache = cacheArg ?? (await getCache());
  // A provider low on API points or backing off after a 429: refresh less often.
  const slow = Object.values(cache.providers ?? {}).some(
    (s) => s?.rateLimit?.low || (s?.backoffUntil && Date.parse(s.backoffUntil) > Date.now()),
  );
  if (slow) minutes = Math.max(minutes * 4, SLOW_REFRESH_MINUTES);
  const existing = await chrome.alarms.get(ALARM_NAME);
  if (existing?.periodInMinutes === minutes) return;
  await chrome.alarms.create(ALARM_NAME, { delayInMinutes: minutes, periodInMinutes: minutes });
}

async function updateBadge(cacheArg) {
  try {
    const [cache, prefs, projects, accounts] = await Promise.all([cacheArg ?? getCache(), loadPrefs(), loadProjects(), getAccounts()]);
    const connected = Object.keys(accounts);
    if (connected.length === 0) {
      await setBadge('', BADGE_COLOR, 'Tasklane: connect GitHub, Jira or Notion');
      return;
    }
    const problems = connected
      .map((id) => cache.providers?.[id]?.authError ?? cache.providers?.[id]?.permissionError)
      .filter(Boolean)
      .map((e) => e.message);
    const tasks = flattenTasks(cache, projects);
    const text = badgeText(tasks, prefs);
    if (problems.length > 0) {
      // Other providers keep their count; the red color says something needs attention.
      await setBadge(problems.length === connected.length ? '!' : text || '!', BADGE_ERROR_COLOR, `Tasklane: ${problems.join(' ')}`);
      return;
    }
    const open = tasks.filter((t) => !isClosedTask(t) && !isTaskDone(t)).length;
    await setBadge(text, BADGE_COLOR, `Tasklane: ${open} open task${open === 1 ? '' : 's'} assigned to you`);
  } catch {
    // The badge is cosmetic; never fail a refresh because of it.
  }
}

async function setBadge(text, color, title) {
  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color });
  if (chrome.action.setBadgeTextColor) await chrome.action.setBadgeTextColor({ color: '#ffffff' });
  await chrome.action.setTitle({ title });
}

/**
 * Compares the new task list with the previous one and notifies about tasks
 * that were not assigned to the user before. Sources without a previous
 * successful load (just added) are skipped, so adding a source doesn't
 * produce a burst of notifications.
 */
async function notifyNewTasks(prev, next, projects) {
  const prefs = await loadPrefs();
  if (!prefs.notifyNew || !chrome.notifications) return;
  if (!(await chrome.permissions.contains({ permissions: ['notifications'] }))) return;

  const fresh = [];
  for (const config of projects) {
    const before = prev.projects?.[config.key];
    const after = next.projects?.[config.key];
    if (!before?.meta || before.error || !after?.tasks || after.error || after === before) continue;
    const known = new Set(before.tasks.map((t) => t.key));
    for (const task of after.tasks) {
      if (!known.has(task.key) && !isClosedTask(task) && !isTaskDone(task)) {
        fresh.push({ task, project: projectLabel(config) });
      }
    }
  }
  if (fresh.length === 0) return;

  const iconUrl = chrome.runtime.getURL('icons/icon128.png');
  const notificationId = (task) => `${NOTIFICATION_PREFIX}${task.provider}|${task.url}`;
  if (fresh.length > MAX_NOTIFICATIONS) {
    await createNotification(notificationId(fresh[0].task), {
      type: 'basic',
      iconUrl,
      title: `${fresh.length} new tasks assigned to you`,
      message: fresh.slice(0, 3).map((f) => `• ${f.task.title}`).join('\n'),
      contextMessage: 'Tasklane',
    });
    return;
  }
  for (const { task, project } of fresh) {
    const ref = task.repo && task.displayId ? `${task.repo}${task.displayId}` : task.displayId ?? getProvider(task.provider)?.label ?? 'Task';
    await createNotification(notificationId(task), {
      type: 'basic',
      iconUrl,
      title: 'New task assigned to you',
      message: task.title,
      contextMessage: `${ref} · ${project}`,
    });
  }
}

async function createNotification(id, options) {
  try {
    await chrome.notifications.create(id, options);
  } catch {
    // Missing icon or notifications blocked at the OS level.
  }
}

// ---------------------------------------------------------------------------
// React to settings changes made in the options page (or on another device)
// ---------------------------------------------------------------------------

async function onStorageChanged(changes, area) {
  if (area !== 'sync') return;
  const hasCredentials = async () => (await Promise.all(PROVIDER_IDS.map(getCredentials))).some(Boolean);

  if (changes[SYNC.PREFS]) {
    const before = changes[SYNC.PREFS].oldValue ?? {};
    const after = changes[SYNC.PREFS].newValue ?? {};
    if (before.refreshMinutes !== after.refreshMinutes) {
      await chrome.alarms.clear(ALARM_NAME);
      await scheduleAlarm();
    }
    await updateBadge();
    // Some providers filter on the server with a pref (Jira leaves resolved
    // issues out when "Hide Done" is on), so their data depends on it.
    const projects = await loadProjects();
    const needsData = projects.some((p) => (getProvider(p.provider)?.USES_PREFS ?? []).some((k) => before[k] !== after[k]));
    if (needsData && (await hasCredentials())) await refresh({ queue: true });
  }

  if (changes[SYNC.PROJECTS]) {
    await updateBadge();
    // Refresh only when the change needs new data: a source was added, or
    // a setting that changes what loads (status field, property, board
    // mode). Nicknames and order don't.
    const projects = changes[SYNC.PROJECTS].newValue ?? [];
    const cache = await getCache();
    const needsData = projects.some((p) => {
      const provider = getProvider(p.provider);
      const entry = cache.projects?.[p.key];
      if (!provider) return false;
      if (!entry?.meta) return true;
      return entry.meta.settingsKey !== settingsKey(provider, p);
    });
    if (needsData && (await hasCredentials())) await refresh({ queue: true });
  }
}
