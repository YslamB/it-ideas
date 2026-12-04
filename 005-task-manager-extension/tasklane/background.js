// Tasklane: service worker.
//
// Owns everything that talks to GitHub: the token, refreshes, the task cache,
// the toolbar badge, auto-refresh alarms and notifications. MV3 workers are
// stopped after ~30 s of idle, so nothing important lives only in memory:
// the cache is in chrome.storage.local, short-lived state in storage.session.

import * as gh from './github.js';
import {
  LOCAL,
  SYNC,
  SESSION,
  loadPrefs,
  loadProjects,
  badgeText,
  flattenTasks,
  isClosedTask,
  isDoneStatus,
  isGitHubUrl,
  projectLabel,
} from './shared.js';

const ALARM_NAME = 'tasklane-refresh';
const PROJECT_CONCURRENCY = 2;
const SLOW_REFRESH_MINUTES = 60; // used while the rate limit is low
const MAX_NOTIFICATIONS = 3;
const NOTIFICATION_PREFIX = 'tasklane|';
const BADGE_COLOR = '#1f6feb';
const BADGE_ERROR_COLOR = '#cf222e';
const RECENT_MOVE_TTL_MS = 5 * 60_000;
const STARTUP_STALE_MS = 5 * 60_000;

// ---------------------------------------------------------------------------
// Token: the one seam for authentication
// ---------------------------------------------------------------------------

/**
 * Returns the GitHub token, or null when not connected.
 * This is the only place that reads it. To switch from a pasted PAT to the
 * OAuth Device Flow later, change this function (and saveToken) only.
 */
async function getToken() {
  try {
    const { [LOCAL.TOKEN]: token } = await chrome.storage.local.get(LOCAL.TOKEN);
    return typeof token === 'string' && token ? token : null;
  } catch {
    return null;
  }
}

async function getAccount() {
  const { [LOCAL.ACCOUNT]: account } = await chrome.storage.local.get(LOCAL.ACCOUNT);
  return account ?? null;
}

async function getCache() {
  const { [LOCAL.CACHE]: cache } = await chrome.storage.local.get(LOCAL.CACHE);
  return cache ?? { fetchedAt: null, login: null, projects: {}, rateLimit: null, authError: null, offline: false };
}

async function setCache(cache) {
  await chrome.storage.local.set({ [LOCAL.CACHE]: cache });
}

// ---------------------------------------------------------------------------
// Event listeners. They are registered synchronously at the top level so
// Chrome can wake the worker for them.
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(({ reason }) => {
  safely(async () => {
    await scheduleAlarm();
    await updateBadge();
    if (reason === 'install') await chrome.runtime.openOptionsPage();
  });
});

chrome.runtime.onStartup.addListener(() => {
  safely(async () => {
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

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Only our own pages may talk to the worker. There are no content scripts
  // and no externally_connectable, but check anyway.
  if (sender.id !== chrome.runtime.id || !message || typeof message.type !== 'string') return false;
  handleMessage(message)
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: gh.toPlainError(err) }));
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
      const url = id.slice(NOTIFICATION_PREFIX.length);
      if (isGitHubUrl(url)) await chrome.tabs.create({ url });
      await chrome.notifications.clear(id);
    });
  });
}
registerNotificationHandlers();
chrome.permissions.onAdded.addListener(registerNotificationHandlers);

/** Runs an async task and swallows errors, so no listener throws uncaught. */
function safely(task) {
  Promise.resolve()
    .then(task)
    .catch((err) => console.warn('Tasklane:', err?.kind ?? err?.name ?? 'error', err?.message ?? ''));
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
    case 'moveStatus':
      return moveStatus(message);
    case 'validateProject':
      return validateProject(message.url);
    case 'saveToken':
      return saveToken(message.token);
    case 'disconnect':
      return disconnect();
    case 'clearCache':
      return clearCache();
    default:
      return { ok: false, error: { kind: 'badInput', message: `Unknown message: ${message.type}` } };
  }
}

async function getTasks() {
  const [cache, projects] = await Promise.all([getCache(), loadProjects()]);
  return {
    tasks: flattenTasks(cache, projects),
    projects,
    fetchedAt: cache.fetchedAt,
    error: cache.authError ?? cache.lastError ?? undefined,
  };
}

async function saveToken(rawToken) {
  const token = String(rawToken ?? '').trim();
  if (!token) return { error: { kind: 'badInput', message: 'Paste a token first.' } };
  if (/\s/.test(token) || token.length < 20 || token.length > 255) {
    return { error: { kind: 'badInput', message: "That doesn't look like a GitHub token. Copy it again from GitHub." } };
  }

  let result;
  try {
    result = await gh.fetchViewer(token);
  } catch (err) {
    return { error: gh.toPlainError(err) };
  }
  const scopeProblem = gh.checkScopes(result.scopes);
  if (scopeProblem?.fatal) return { error: { kind: scopeProblem.kind, message: scopeProblem.message } };

  const previous = await getAccount();
  const account = {
    login: result.viewer.login,
    name: result.viewer.name ?? '',
    avatarUrl: result.viewer.avatarUrl ?? '',
    tokenType: result.scopes === null ? 'fine-grained' : 'classic',
    scopes: result.scopes,
    warning: scopeProblem?.message ?? null,
    connectedAt: Date.now(),
  };
  await chrome.storage.local.set({ [LOCAL.TOKEN]: token, [LOCAL.ACCOUNT]: account });

  // A different GitHub user means the old cache belongs to someone else.
  if (previous?.login && previous.login !== account.login) {
    await chrome.storage.local.remove(LOCAL.CACHE);
  } else {
    const cache = await getCache();
    await setCache({ ...cache, authError: null });
  }
  await updateBadge();
  safely(() => refresh({ queue: true }));
  return { account };
}

async function disconnect() {
  await chrome.storage.local.remove([LOCAL.TOKEN, LOCAL.ACCOUNT, LOCAL.CACHE]);
  await chrome.storage.session.clear();
  await updateBadge();
  return { ok: true };
}

async function clearCache() {
  await chrome.storage.local.remove(LOCAL.CACHE);
  await chrome.storage.session.remove(SESSION.RECENT_MOVES);
  await updateBadge();
  return { ok: true };
}

async function validateProject(url) {
  const parsed = gh.parseProjectUrl(url);
  if (!parsed.ok) return { error: { kind: 'badInput', message: parsed.error } };
  const token = await getToken();
  if (!token) return { error: { kind: 'unauthorized', message: 'Connect your GitHub account first (Account section above).' } };

  try {
    const { project } = await gh.fetchProject(token, parsed.value);
    const { view } = parsed.value;
    const statusField = gh.resolveStatusField(project);
    return {
      project: {
        key: gh.projectKey(parsed.value),
        ...parsed.value,
        id: project.id,
        title: project.title,
        url: project.url,
        closed: project.closed,
        itemCount: project.itemCount,
        viewName: view ? project.views.find((v) => v.number === view)?.name ?? null : null,
      },
      statusFields: project.singleSelectFields,
      defaultStatusFieldId: statusField?.id ?? null,
    };
  } catch (err) {
    return { error: gh.toPlainError(err) };
  }
}

// ---------------------------------------------------------------------------
// Moving a task
// ---------------------------------------------------------------------------

/**
 * Changes an item's status on GitHub.
 *
 * The popup has already moved the row (optimistic update). If this fails it
 * rolls the row back. On success we patch the cached task and remember the
 * move in session storage for a few minutes, so a refresh that started
 * *before* the move can't put the old status back.
 */
async function moveStatus({ projectId, itemId, fieldId, optionId = null, taskKey }) {
  const token = await getToken();
  if (!token) return { ok: false, error: { kind: 'unauthorized', message: 'Connect your GitHub account first.' } };

  // Only accept moves that match a project and status field we know about.
  const projects = await loadProjects();
  const config = projects.find((p) => p.id === projectId);
  const cache = await getCache();
  const statusField = config && cache.projects?.[config.key]?.meta?.statusField;
  if (!statusField || statusField.id !== fieldId) {
    return { ok: false, error: { kind: 'badInput', message: 'This project changed. Refresh and try again.' } };
  }
  const option = optionId == null ? null : statusField.options.find((o) => o.id === optionId);
  if (optionId != null && !option) {
    return { ok: false, error: { kind: 'badInput', message: 'That status no longer exists. Refresh and try again.' } };
  }

  try {
    const { updatedAt } = await gh.setItemStatus(token, { projectId, itemId, fieldId, optionId });
    const status = option ? { optionId: option.id, name: option.name } : null;
    await rememberMove(taskKey, status);
    await patchCachedTask(config.key, taskKey, { status, updatedAt });
    return { ok: true, updatedAt };
  } catch (err) {
    const error = gh.toPlainError(err);
    if (error.kind === gh.ErrorKind.UNAUTHORIZED) await markAuthError(error);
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

async function patchCachedTask(projectKey, taskKey, patch) {
  const cache = await getCache();
  const entry = cache.projects?.[projectKey];
  const task = entry?.tasks?.find((t) => t.key === taskKey);
  if (!task) return;
  Object.assign(task, patch);
  await setCache(cache);
  await updateBadge(cache);
}

async function markAuthError(error) {
  const cache = await getCache();
  await setCache({ ...cache, authError: error });
  await updateBadge();
}

// ---------------------------------------------------------------------------
// Refresh
// ---------------------------------------------------------------------------

let inflight = null;
let rerunQueued = false;

/**
 * Refreshes every project. Concurrent calls share one run: if a refresh is
 * already going, the caller gets the same promise. With `queue: true` (used
 * after the token or the project list changes) one more run follows, so the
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
    return { ok: false, error: gh.toPlainError(err) };
  } finally {
    await setSyncState({ refreshing: false, startedAt });
  }
}

async function doRefresh(startedAt) {
  const token = await getToken();
  if (!token) {
    await updateBadge();
    return { ok: false, error: { kind: 'unauthorized', message: 'Connect your GitHub account first.' } };
  }
  const [projects, prev] = await Promise.all([loadProjects(), getCache()]);

  let account = await getAccount();
  if (!account?.login) {
    try {
      const { viewer } = await gh.fetchViewer(token);
      account = { ...(account ?? {}), ...viewer };
      await chrome.storage.local.set({ [LOCAL.ACCOUNT]: account });
    } catch (err) {
      return finishWithError(prev, gh.toPlainError(err));
    }
  }

  const entries = {};
  const patches = [];
  const rateLimits = [];
  let authError = null;
  let networkFailures = 0;

  await mapLimit(projects, PROJECT_CONCURRENCY, async (config) => {
    if (authError) return;
    try {
      const result = await loadProjectTasks(token, config, account.login);
      entries[config.key] = result.entry;
      if (result.patch) patches.push({ key: config.key, ...result.patch });
      rateLimits.push(...result.rateLimits);
    } catch (err) {
      const error = gh.toPlainError(err);
      if (error.kind === gh.ErrorKind.UNAUTHORIZED) authError = error;
      if (error.kind === gh.ErrorKind.NETWORK) networkFailures++;
      // Keep the last good tasks so the popup still has something to show.
      entries[config.key] = { ...(prev.projects?.[config.key] ?? { tasks: [] }), error };
    }
  });

  if (authError) return finishWithError(prev, authError);

  const offline = projects.length > 0 && networkFailures === projects.length;
  const rateLimit = pickRateLimit(rateLimits) ?? prev.rateLimit ?? null;
  const next = {
    fetchedAt: offline ? prev.fetchedAt : Date.now(),
    login: account.login,
    projects: entries,
    rateLimit: rateLimit ? { ...rateLimit, low: rateLimit.remaining < gh.RATE_LIMIT_LOW } : null,
    authError: null,
    offline,
    lastError: offline ? { kind: gh.ErrorKind.NETWORK, message: 'Offline. Showing saved tasks.' } : null,
  };
  await applyRecentMoves(next, startedAt);
  await setCache(next);
  await savePatches(patches);
  await updateBadge(next);
  await scheduleAlarm(next.rateLimit);
  if (!offline) safely(() => notifyNewTasks(prev, next, projects));
  return { ok: !offline, fetchedAt: next.fetchedAt, error: next.lastError ?? undefined };
}

async function finishWithError(prev, error) {
  const isAuth = error.kind === gh.ErrorKind.UNAUTHORIZED;
  const isNetwork = error.kind === gh.ErrorKind.NETWORK;
  await setCache({
    ...prev,
    authError: isAuth ? error : prev.authError ?? null,
    offline: isNetwork,
    lastError: error,
  });
  await updateBadge();
  return { ok: false, error };
}

/**
 * Loads one project: first its field definitions (so a renamed or deleted
 * status field or option is picked up), then all items, keeping the viewer's.
 */
async function loadProjectTasks(token, config, login) {
  const rateLimits = [];
  let meta;
  if (config.id) {
    try {
      ({ project: meta } = await fetchWithRate(rateLimits, gh.fetchProjectById(token, config.id)));
    } catch (err) {
      if (err?.kind !== gh.ErrorKind.NOT_FOUND) throw err;
    }
  }
  if (!meta) ({ project: meta } = await fetchWithRate(rateLimits, gh.fetchProject(token, config)));

  const statusField = gh.resolveStatusField(meta, config);
  const items = await gh.fetchAllItems(token, meta.id, statusField?.name);
  if (items.rateLimit) rateLimits.push(items.rateLimit);

  const tasks = items.nodes
    .map((node) => gh.normalizeItem(node, meta, statusField))
    .filter((task) => task && gh.isAssignedTo(task, login));

  const viewName = config.view ? meta.views.find((v) => v.number === config.view)?.name ?? null : null;
  const entry = {
    fetchedAt: Date.now(),
    meta: {
      id: meta.id,
      title: meta.title,
      url: meta.url,
      closed: meta.closed,
      itemCount: meta.itemCount,
      viewName,
      singleSelectFields: meta.singleSelectFields,
      statusField: statusField ? { id: statusField.id, name: statusField.name, options: statusField.options } : null,
    },
    tasks,
    hiddenCount: items.hiddenCount,
    truncated: items.truncated,
    error: null,
  };

  // Keep the saved config in sync with GitHub (renames, re-resolved field).
  const patch = {};
  if (config.id !== meta.id) patch.id = meta.id;
  if (config.title !== meta.title) patch.title = meta.title;
  if (config.url !== meta.url) patch.url = meta.url;
  if (config.viewName !== viewName && config.view) patch.viewName = viewName;
  if ((config.statusFieldId ?? null) !== (statusField?.id ?? null)) patch.statusFieldId = statusField?.id ?? null;
  if ((config.statusFieldName ?? null) !== (statusField?.name ?? null)) patch.statusFieldName = statusField?.name ?? null;

  return { entry, patch: Object.keys(patch).length ? patch : null, rateLimits };
}

async function fetchWithRate(list, promise) {
  const result = await promise;
  if (result.rateLimit) list.push(result.rateLimit);
  return result;
}

function pickRateLimit(list) {
  if (list.length === 0) return null;
  return list.reduce((low, r) => (r.remaining < low.remaining ? r : low));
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
async function scheduleAlarm(rateLimit) {
  const prefs = await loadPrefs();
  let minutes = Number(prefs.refreshMinutes) || 0;
  if (minutes <= 0) {
    await chrome.alarms.clear(ALARM_NAME);
    return;
  }
  if (rateLimit === undefined) rateLimit = (await getCache()).rateLimit;
  // Low on API points: refresh less often until the limit resets.
  if (rateLimit?.low) minutes = Math.max(minutes * 4, SLOW_REFRESH_MINUTES);
  const existing = await chrome.alarms.get(ALARM_NAME);
  if (existing?.periodInMinutes === minutes) return;
  await chrome.alarms.create(ALARM_NAME, { delayInMinutes: minutes, periodInMinutes: minutes });
}

async function updateBadge(cacheArg) {
  try {
    const [cache, prefs, projects, account] = await Promise.all([
      cacheArg ?? getCache(),
      loadPrefs(),
      loadProjects(),
      getAccount(),
    ]);
    if (!account) {
      await setBadge('', BADGE_COLOR, 'Tasklane: connect your GitHub account');
      return;
    }
    if (cache.authError) {
      await setBadge('!', BADGE_ERROR_COLOR, `Tasklane: ${cache.authError.message}`);
      return;
    }
    const tasks = flattenTasks(cache, projects);
    const text = badgeText(tasks, prefs);
    const open = tasks.filter((t) => !isClosedTask(t) && !isDoneStatus(t.status?.name)).length;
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
 * that were not assigned to the user before. Projects without a previous
 * successful load (just added) are skipped, so adding a project doesn't
 * produce a burst of notifications.
 */
async function notifyNewTasks(prev, next, projects) {
  const prefs = await loadPrefs();
  if (!prefs.notifyNew || !chrome.notifications) return;
  if (!(await chrome.permissions.contains({ permissions: ['notifications'] }))) return;
  if (!prev.login || prev.login !== next.login) return;

  const fresh = [];
  for (const config of projects) {
    const before = prev.projects?.[config.key];
    const after = next.projects?.[config.key];
    if (!before?.meta || before.error || !after?.tasks || after.error) continue;
    const known = new Set(before.tasks.map((t) => t.key));
    for (const task of after.tasks) {
      if (!known.has(task.key) && !isClosedTask(task) && !isDoneStatus(task.status?.name)) {
        fresh.push({ task, project: projectLabel(config) });
      }
    }
  }
  if (fresh.length === 0) return;

  const iconUrl = chrome.runtime.getURL('icons/icon128.png');
  if (fresh.length > MAX_NOTIFICATIONS) {
    const first = fresh[0];
    await createNotification(`${NOTIFICATION_PREFIX}${first.task.url}`, {
      type: 'basic',
      iconUrl,
      title: `${fresh.length} new tasks assigned to you`,
      message: fresh.slice(0, 3).map((f) => `• ${f.task.title}`).join('\n'),
      contextMessage: 'Tasklane',
    });
    return;
  }
  for (const { task, project } of fresh) {
    const ref = task.repo && task.number != null ? `${task.repo}#${task.number}` : 'Draft';
    await createNotification(`${NOTIFICATION_PREFIX}${task.url}`, {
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

  if (changes[SYNC.PREFS]) {
    const before = changes[SYNC.PREFS].oldValue ?? {};
    const after = changes[SYNC.PREFS].newValue ?? {};
    if (before.refreshMinutes !== after.refreshMinutes) {
      await chrome.alarms.clear(ALARM_NAME);
      await scheduleAlarm();
    }
    await updateBadge();
  }

  if (changes[SYNC.PROJECTS]) {
    await updateBadge();
    // Refresh only when the change needs new data: a project was added, or
    // the user picked another status field. Nicknames and order don't.
    const projects = changes[SYNC.PROJECTS].newValue ?? [];
    const cache = await getCache();
    const needsData = projects.some((p) => {
      const entry = cache.projects?.[p.key];
      if (!entry?.meta) return true;
      return Boolean(p.statusFieldId) && p.statusFieldId !== entry.meta.statusField?.id;
    });
    if (needsData && (await getToken())) await refresh({ queue: true });
  }
}
