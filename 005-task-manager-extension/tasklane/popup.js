// Tasklane: popup.
//
// Renders the cached tasks from chrome.storage right away (no round trip to
// the service worker), then asks the worker to refresh. When the worker writes
// a new cache, chrome.storage.onChanged fires and the list re-renders in
// place, keeping scroll position and focus.
//
// Tasks from GitHub, Jira and Notion share one shape, so the popup only asks
// the provider registry for labels and icons, never for behavior.

import {
  LOCAL,
  SYNC,
  SESSION,
  DEFAULT_PREFS,
  NO_STATUS,
  sendMessage,
  openTaskUrl,
  flattenTasks,
  groupTasks,
  matchesQuery,
  isClosedTask,
  isTaskDone,
  isOverdue,
  timeAgo,
  todayIso,
  branchName,
  projectLabel,
  initials,
  pickStepTarget,
} from './shared.js';
import { PROVIDER_IDS, getProvider } from './providers/index.js';

const STALE_AFTER_MS = 60_000; // refresh on open if the cache is older than this
const REFRESH_STUCK_MS = 2 * 60_000; // ignore a "refreshing" flag left by a killed worker
const CLOCK_TICK_MS = 30_000;
const TOAST_MS = 4_000;
const ERROR_TOAST_MS = 10_000;
const HIGHLIGHT_MS = 1_600;
const MAX_LABELS = 3;
const MENU_SCROLL_GRACE_MS = 300;
const TARGETS_TTL_MS = 60_000; // how long a Jira issue's reachable columns are reused
const PREFETCH_DELAY_MS = 150;
const SVG_NS = 'http://www.w3.org/2000/svg';

const state = {
  loaded: false,
  accounts: {}, // { [provider]: account }
  prefs: { ...DEFAULT_PREFS },
  projects: [],
  cache: null,
  ui: { tab: 'all', collapsed: {} },
  query: '',
  syncState: null,
  online: navigator.onLine,
  // Optimistic moves not confirmed yet: taskKey -> { status, token }
  pending: new Map(),
  // Statuses a task can reach, for sources whose workflow decides (Jira):
  // taskKey -> { at, targets } or { at, promise } while loading
  targets: new Map(),
  activeKey: null,
  highlightKey: null,
  menuKey: null,
  renderDeferred: false,
};

const els = {
  avatar: document.getElementById('avatar'),
  avatarInitials: document.getElementById('avatar-initials'),
  count: document.getElementById('task-count'),
  subtitle: document.getElementById('subtitle'),
  refresh: document.getElementById('refresh-btn'),
  settings: document.getElementById('settings-btn'),
  banners: document.getElementById('banners'),
  toolbar: document.getElementById('toolbar'),
  search: document.getElementById('search'),
  sort: document.getElementById('sort'),
  show: document.getElementById('show'),
  tabs: document.getElementById('tabs'),
  list: document.getElementById('list'),
  footer: document.getElementById('footer'),
  toasts: document.getElementById('toasts'),
  menu: document.getElementById('copy-menu'),
};

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

init().catch(() => {
  renderEmpty('⚠️', 'Something went wrong', 'Close and reopen the popup. If it keeps happening, reload the extension.');
});

async function init() {
  bindEvents();
  await loadState();
  state.loaded = true;
  render();
  chrome.storage.onChanged.addListener(onStorageChanged);
  setInterval(renderSubtitle, CLOCK_TICK_MS);

  const fetchedAt = state.cache?.fetchedAt ?? 0;
  if (isConnected() && state.projects.length > 0 && Date.now() - fetchedAt > STALE_AFTER_MS) {
    refresh({ quiet: true });
  }
}

async function loadState() {
  try {
    const [local, sync, session] = await Promise.all([
      chrome.storage.local.get([LOCAL.ACCOUNT, LOCAL.CACHE, LOCAL.UI]),
      chrome.storage.sync.get([SYNC.PREFS, SYNC.PROJECTS]),
      chrome.storage.session.get(SESSION.SYNC_STATE).catch(() => ({})),
    ]);
    state.accounts = local[LOCAL.ACCOUNT] ?? {};
    state.cache = local[LOCAL.CACHE] ?? null;
    state.ui = { tab: 'all', collapsed: {}, ...(local[LOCAL.UI] ?? {}) };
    state.prefs = { ...DEFAULT_PREFS, ...(sync[SYNC.PREFS] ?? {}) };
    state.projects = Array.isArray(sync[SYNC.PROJECTS]) ? sync[SYNC.PROJECTS] : [];
    state.syncState = session[SESSION.SYNC_STATE] ?? null;
  } catch {
    // Storage unavailable (should not happen). Render the empty state.
  }
}

function onStorageChanged(changes, area) {
  if (area === 'local') {
    if (changes[LOCAL.ACCOUNT]) state.accounts = changes[LOCAL.ACCOUNT].newValue ?? {};
    if (changes[LOCAL.CACHE]) state.cache = changes[LOCAL.CACHE].newValue ?? null;
    if (!changes[LOCAL.ACCOUNT] && !changes[LOCAL.CACHE]) return;
  } else if (area === 'sync') {
    if (changes[SYNC.PREFS]) state.prefs = { ...DEFAULT_PREFS, ...(changes[SYNC.PREFS].newValue ?? {}) };
    if (changes[SYNC.PROJECTS]) state.projects = changes[SYNC.PROJECTS].newValue ?? [];
  } else if (area === 'session') {
    if (!changes[SESSION.SYNC_STATE]) return;
    state.syncState = changes[SESSION.SYNC_STATE].newValue ?? null;
    renderHeader();
    return;
  }
  scheduleRender();
}

// ---------------------------------------------------------------------------
// Derived state
// ---------------------------------------------------------------------------

function isRefreshing() {
  const s = state.syncState;
  return Boolean(s?.refreshing && Date.now() - s.startedAt < REFRESH_STUCK_MS);
}

function isConnected() {
  return Object.keys(state.accounts).length > 0;
}

function connectedIds() {
  return PROVIDER_IDS.filter((id) => state.accounts[id]);
}

function providerState(id) {
  return state.cache?.providers?.[id] ?? null;
}

/** Offline when the browser is, or when every connected provider failed to reach its server. */
function isOffline() {
  if (!state.online) return true;
  const ids = connectedIds();
  return ids.length > 0 && ids.every((id) => providerState(id)?.offline);
}

/**
 * Why status changes are disabled for this task right now, or null if they
 * are allowed. Each provider has its own read-only state: an expired Jira
 * token doesn't lock GitHub tasks.
 */
function readOnlyReason(task) {
  const s = providerState(task.provider);
  const label = getProvider(task.provider)?.label ?? 'this source';
  if (s?.authError) return `Reconnect ${label} to change status.`;
  if (s?.permissionError) return `Grant access to ${label} to change status.`;
  if (!state.online || s?.offline) return "You're offline. Status changes are disabled.";
  return null;
}

function metaFor(projectKey) {
  return state.cache?.projects?.[projectKey]?.meta ?? null;
}

function selectedProjects() {
  if (state.ui.tab === 'all') return state.projects;
  return state.projects.filter((p) => p.key === state.ui.tab);
}

/** All tasks with optimistic moves applied (no tab, search or "closed" filters). */
function allTasks() {
  return flattenTasks(state.cache, state.projects).map((task) => {
    const pending = state.pending.get(task.key);
    return pending ? { ...task, status: pending.status } : task;
  });
}

// The "Show" filter is a view over two prefs: hideDone and showClosed.
const SHOW_FILTERS = {
  open: { hideDone: true, showClosed: false },
  done: { hideDone: false, showClosed: false },
  closed: { hideDone: true, showClosed: true },
  all: { hideDone: false, showClosed: true },
};

function showFilter() {
  const { hideDone, showClosed } = state.prefs;
  return Object.keys(SHOW_FILTERS).find(
    (k) => SHOW_FILTERS[k].hideDone === hideDone && SHOW_FILTERS[k].showClosed === showClosed,
  );
}

/** True if the "Show" filter keeps the task (ignores tab and search). */
function isShown(task) {
  if (!state.prefs.showClosed && isClosedTask(task)) return false;
  return !(state.prefs.hideDone && isTaskDone(task));
}

function findTask(key) {
  return allTasks().find((t) => t.key === key) ?? null;
}

/** Tasks for the current tab, grouped and sorted, with "Done" hidden if set. */
function buildView() {
  const projects = selectedProjects();
  const keys = new Set(projects.map((p) => p.key));
  const tabTasks = allTasks().filter((t) => keys.has(t.projectKey));
  const inTab = tabTasks.filter((t) => state.prefs.showClosed || !isClosedTask(t));
  const matching = inTab.filter((t) => matchesQuery(t, state.query));
  const statusLists = projects.map((p) => metaFor(p.key)?.statusField?.options ?? []);
  const groups = groupTasks(matching, statusLists, state.prefs.sortBy);

  const doneGroups = groups.filter((g) => g.done);
  const hideDone = state.prefs.hideDone && doneGroups.length > 0;
  const visible = hideDone ? groups.filter((g) => !g.done) : groups;
  return {
    groups: visible,
    total: inTab.length,
    shown: visible.reduce((n, g) => n + g.tasks.length, 0),
    hiddenDone: hideDone ? doneGroups.reduce((n, g) => n + g.tasks.length, 0) : 0,
    hiddenClosed: tabTasks.length - inTab.length,
    hasDone: doneGroups.length > 0,
  };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/**
 * Background updates (refresh results) can arrive while the user has a
 * status dropdown open. Re-rendering would close it, so we wait until focus
 * leaves the dropdown.
 */
function scheduleRender() {
  const active = document.activeElement;
  if (active?.tagName === 'SELECT' && els.list.contains(active)) {
    state.renderDeferred = true;
    return;
  }
  render();
}

function render() {
  state.renderDeferred = false;
  renderHeader();
  renderBanners();
  renderTabs();
  renderList();
}

function renderHeader() {
  renderAvatar();
  const refreshing = isRefreshing();
  els.refresh.classList.toggle('spinning', refreshing);
  els.refresh.setAttribute('aria-busy', String(refreshing));
  els.refresh.disabled = !isConnected();
  els.sort.value = state.prefs.sortBy;
  els.show.value = showFilter();
  els.toolbar.hidden = !isConnected() || state.projects.length === 0;
  renderSubtitle();
}

/**
 * The GitHub avatar when GitHub is connected (img-src allows only GitHub's
 * avatar host); otherwise initials, generated locally.
 */
function renderAvatar() {
  const github = state.accounts.github;
  const signedIn = connectedIds()
    .map((id) => `${getProvider(id).label}: ${state.accounts[id].name || state.accounts[id].login}`)
    .join(' · ');
  if (github?.avatarUrl && /^https:\/\/avatars\.githubusercontent\.com\//.test(github.avatarUrl)) {
    const src = withSize(github.avatarUrl, 56);
    if (els.avatar.getAttribute('src') !== src) els.avatar.src = src;
    els.avatar.alt = `@${github.login}`;
    els.avatar.title = `Signed in to ${signedIn}`;
    els.avatar.hidden = false;
    els.avatarInitials.hidden = true;
    return;
  }
  els.avatar.hidden = true;
  const first = state.accounts[connectedIds()[0]];
  els.avatarInitials.hidden = !first;
  if (!first) return;
  els.avatarInitials.textContent = initials(first.name || first.login);
  els.avatarInitials.title = `Signed in to ${signedIn}`;
}

function renderSubtitle() {
  const parts = [];
  els.subtitle.replaceChildren();
  if (!isConnected()) {
    els.subtitle.textContent = 'Not connected';
    return;
  }
  if (isOffline()) {
    const offline = document.createElement('span');
    offline.className = 'offline';
    offline.textContent = 'Offline';
    els.subtitle.append(offline, ' · ');
  }
  if (isRefreshing()) parts.push('Refreshing…');
  else if (state.cache?.fetchedAt) parts.push(`Updated ${timeAgo(state.cache.fetchedAt)}`);
  else parts.push('Not loaded yet');
  els.subtitle.append(parts.join(' · '));
  if (state.cache?.fetchedAt) els.subtitle.title = new Date(state.cache.fetchedAt).toLocaleString();
}

/**
 * One banner per provider problem (expired token, revoked permission,
 * offline, rate limit), then one per failing source. A problem with one
 * provider never hides the others' tasks.
 */
function renderBanners() {
  const banners = [];
  const { cache } = state;
  const shown = new Set(selectedProjects().map((p) => p.provider));
  const broken = new Set();

  if (isConnected() && isOffline()) {
    banners.push(banner('warn', [strong('Offline. '), 'Showing saved tasks. Status changes are disabled.']));
  }
  for (const id of connectedIds()) {
    if (!shown.has(id) && state.ui.tab !== 'all') continue;
    const label = getProvider(id).label;
    const s = providerState(id);
    const account = state.accounts[id];
    if (s?.authError) {
      broken.add(id);
      banners.push(
        banner('error', [strong(`${label}: `), s.authError.message, ' Showing saved tasks (read-only).'], {
          label: 'Reconnect',
          onClick: () => openOptions(`account-${id}`),
        }),
      );
    } else if (s?.permissionError) {
      broken.add(id);
      banners.push(
        banner('error', [strong(`${label}: `), s.permissionError.message], {
          label: 'Grant access',
          onClick: () => grantAccess(s.permissionError.origins),
        }),
      );
    } else if (s?.offline && !isOffline()) {
      banners.push(banner('warn', [strong(`${label}: `), s.lastError?.message ?? 'Offline. Showing saved tasks.']));
    } else if (s?.backoffUntil && Date.parse(s.backoffUntil) > Date.now()) {
      banners.push(banner('warn', [strong(`${label}: `), s.lastError?.message ?? 'Rate-limited. Auto-refresh is slowed down.']));
    }
    if (account?.warning && !s?.authError) {
      banners.push(banner('warn', [strong(`${label}: `), account.warning], { label: 'Fix', onClick: () => openOptions(`account-${id}`) }));
    }
    if (s?.rateLimit?.low && !s?.authError) {
      const reset = s.rateLimit.resetAt
        ? new Date(s.rateLimit.resetAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : 'soon';
      banners.push(
        banner('warn', [
          strong(`${label} API limit low. `),
          `${s.rateLimit.remaining} points left, resets at ${reset}. Auto-refresh is slowed down.`,
        ]),
      );
    }
  }

  if (!isOffline()) {
    for (const p of selectedProjects()) {
      const error = cache?.projects?.[p.key]?.error;
      if (!error || broken.has(p.provider) || providerState(p.provider)?.offline) continue;
      // `section` says where in the settings the fix lives.
      banners.push(
        banner('error', [strong(`${projectLabel(p)}: `), error.message], {
          label: 'Settings',
          onClick: () => openOptions(error.section ?? 'projects'),
        }),
      );
    }
  }

  els.banners.replaceChildren(...banners);
}

function renderTabs() {
  const show = isConnected() && state.projects.length > 1;
  els.tabs.hidden = !show;
  if (!show) return;
  if (state.ui.tab !== 'all' && !state.projects.some((p) => p.key === state.ui.tab)) state.ui.tab = 'all';

  const counts = new Map();
  for (const t of allTasks()) {
    if (isShown(t)) counts.set(t.projectKey, (counts.get(t.projectKey) ?? 0) + 1);
  }
  const tabs = [{ key: 'all', label: 'All', count: [...counts.values()].reduce((a, b) => a + b, 0) }];
  for (const p of state.projects) {
    tabs.push({
      key: p.key,
      provider: p.provider,
      label: projectLabel(p),
      count: counts.get(p.key) ?? 0,
      error: Boolean(state.cache?.projects?.[p.key]?.error),
    });
  }

  els.tabs.replaceChildren(
    ...tabs.map((t) => {
      const provider = getProvider(t.provider);
      const b = el('button', { type: 'button', class: 'tab', role: 'tab', 'data-tab': t.key, title: provider ? `${provider.label}: ${t.label}` : t.label });
      const selected = t.key === state.ui.tab;
      b.setAttribute('aria-selected', String(selected));
      b.tabIndex = selected ? 0 : -1;
      if (provider) b.append(providerIcon(provider, 'tab-provider'));
      b.append(t.label, el('span', { class: 'tab-count' }, String(t.count)));
      if (t.error) b.append(el('span', { class: 'tab-error', title: 'This project failed to refresh' }));
      return b;
    }),
  );
  els.tabs.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function renderList() {
  const focus = captureFocus();
  const scrollTop = els.list.scrollTop;
  els.footer.hidden = true;
  els.count.hidden = true;

  if (!state.loaded) return;
  if (!isConnected()) {
    renderEmpty(
      svgIcon('mark', 40),
      'Connect a task source',
      'Tasklane shows the tasks assigned to you in GitHub Projects, Jira and Notion. Connect one to get started; you can add the others later.',
      PROVIDER_IDS.map((id, i) => ({
        label: `Connect ${getProvider(id).label}`,
        primary: i === 0,
        icon: getProvider(id),
        onClick: () => openOptions(`account-${id}`),
      })),
    );
    return;
  }
  if (state.projects.length === 0) {
    renderEmpty(
      svgIcon('board', 40),
      'Add a source',
      'Paste the link of a GitHub project, a Jira board or project, or a Notion database in the settings.',
      { label: 'Add a source', primary: true, onClick: () => openOptions('projects') },
    );
    return;
  }
  if (!state.cache?.fetchedAt && !hasAnyTasks()) {
    if (isRefreshing()) {
      renderSkeleton();
      return;
    }
    // Nothing loaded yet and no refresh running: first load failed or never ran.
    const error = state.cache?.lastError ?? state.cache?.authError;
    renderEmpty('📭', error ? "Couldn't load your tasks" : 'Not loaded yet', error?.message ?? 'Load the tasks assigned to you.', {
      label: error ? 'Try again' : 'Load tasks',
      onClick: () => refresh(),
    });
    return;
  }

  const view = buildView();
  els.count.hidden = false;
  els.count.textContent = String(view.shown);
  els.count.setAttribute('aria-label', `${view.shown} tasks`);
  renderFooter(view);

  if (view.groups.length === 0) {
    if (state.query) {
      renderEmpty('🔍', 'No matching tasks', `Nothing matches “${state.query}”.`, {
        label: 'Clear search',
        onClick: () => {
          els.search.value = '';
          state.query = '';
          renderList();
          els.search.focus();
        },
      });
    } else if (view.hiddenDone > 0) {
      renderEmpty('🎉', 'All done', `${view.hiddenDone} finished task${view.hiddenDone === 1 ? ' is' : 's are'} in the hidden Done group.`, {
        label: 'Show all tasks',
        onClick: () => updatePrefs(SHOW_FILTERS.all),
      });
    } else if (view.hiddenClosed > 0) {
      renderEmpty('🎉', 'No open tasks', `${view.hiddenClosed} closed task${view.hiddenClosed === 1 ? ' is' : 's are'} hidden.`, {
        label: 'Show all tasks',
        onClick: () => updatePrefs(SHOW_FILTERS.all),
      });
    } else {
      renderEmpty('🎉', 'Nothing assigned to you', 'When someone assigns you a task in these sources, it shows up here.');
    }
    return;
  }

  const ctx = {
    showProject: state.ui.tab === 'all' && state.projects.length > 1,
    today: todayIso(),
  };
  const firstKey = view.groups.find((g) => !state.ui.collapsed[g.id])?.tasks[0]?.key ?? null;
  const visibleKeys = new Set(view.groups.flatMap((g) => (state.ui.collapsed[g.id] ? [] : g.tasks.map((t) => t.key))));
  if (!state.activeKey || !visibleKeys.has(state.activeKey)) state.activeKey = firstKey;

  els.list.replaceChildren(...view.groups.map((g) => renderGroup(g, ctx)));
  els.list.scrollTop = scrollTop;
  restoreFocus(focus);
  flashHighlightedRow();
}

function hasAnyTasks() {
  return Object.values(state.cache?.projects ?? {}).some((e) => e.tasks?.length);
}

function renderGroup(group, ctx) {
  const collapsed = Boolean(state.ui.collapsed[group.id]);
  const listId = `group-${cssId(group.id || 'none')}`;
  const toggle = el('button', {
    type: 'button',
    class: 'group-toggle',
    'data-group': group.id,
    'aria-expanded': String(!collapsed),
    'aria-controls': listId,
  });
  const dot = el('span', { class: group.color === 'NONE' ? 'dot dot--none' : `dot c-${group.color}` });
  toggle.append(
    svgIcon('chevron', 12, 'chevron'),
    dot,
    el('span', { class: 'group-name' }, group.name),
    el('span', { class: 'group-count', 'aria-label': `${group.tasks.length} tasks` }, String(group.tasks.length)),
  );

  const section = el('section', { class: 'group', 'aria-label': group.name });
  const header = el('h2', { class: 'group-header' });
  header.append(toggle);
  const list = el('ul', { class: 'tasks', id: listId });
  list.hidden = collapsed;
  if (!collapsed) list.append(...group.tasks.map((t) => renderTask(t, ctx)));
  section.append(header, list);
  return section;
}

function renderTask(task, ctx) {
  const field = metaFor(task.projectKey)?.statusField ?? null;
  const li = el('li', { class: 'task', 'data-key': task.key, 'aria-label': task.title });
  li.tabIndex = task.key === state.activeKey ? 0 : -1;

  // Column 1: type / state icon
  const icon = stateIcon(task);
  const iconWrap = el('span', { class: `task-icon ${icon.className}`, title: icon.label });
  iconWrap.append(svgIcon(icon.name, 16));
  iconWrap.append(el('span', { class: 'sr-only' }, icon.label));

  // Column 2: title, meta line, chips + mover
  const main = el('div', { class: 'task-main' });
  const title = el('a', { class: 'task-title', href: task.url, 'data-role': 'title', tabindex: '-1', title: task.title });
  title.textContent = task.title;

  const meta = el('div', { class: 'task-meta' });
  const provider = getProvider(task.provider);
  if (provider) meta.append(providerIcon(provider, 'row-provider'));
  const ref = taskRef(task);
  if (ref) meta.append(el('span', { class: 'ref', title: ref }, ref));
  if (ctx.showProject) {
    const p = state.projects.find((x) => x.key === task.projectKey);
    if (p) meta.append(el('span', { class: 'project-chip', title: `Project: ${projectLabel(p)}` }, projectLabel(p)));
  }
  for (const label of task.labels.slice(0, MAX_LABELS)) meta.append(labelChip(label));
  if (task.labels.length > MAX_LABELS) {
    const rest = task.labels.slice(MAX_LABELS).map((l) => l.name);
    meta.append(el('span', { class: 'label-more', title: rest.join(', ') }, `+${rest.length}`));
  }

  const bottom = el('div', { class: 'task-bottom' });
  bottom.append(fieldChips(task, ctx), mover(task, field));
  main.append(title, meta, bottom);

  // Column 3: copy menu
  const more = el('button', {
    type: 'button',
    class: 'icon-btn more-btn',
    'data-role': 'more',
    'aria-label': `Copy options for ${task.title}`,
    'aria-haspopup': 'menu',
    'aria-expanded': 'false',
    title: 'Copy link, ID or branch name',
    tabindex: '-1',
  });
  more.append(svgIcon('kebab', 16));

  li.append(iconWrap, main, more);
  return li;
}

function fieldChips(task, ctx) {
  const chips = el('div', { class: 'chips' });
  if (task.priority) {
    const c = el('span', { class: `chip c-${task.priority.color}`, title: `Priority: ${task.priority.name}` });
    c.append(el('span', { class: 'dot' }), task.priority.name);
    chips.append(c);
  }
  if (task.iteration) chips.append(el('span', { class: 'chip', title: `Iteration: ${task.iteration}` }, `↻ ${task.iteration}`));
  if (task.estimate) chips.append(el('span', { class: 'chip', title: `Estimate: ${task.estimate}` }, `◷ ${task.estimate}`));
  if (task.dueDate) {
    const overdue = isOverdue(task, ctx.today);
    const text = formatDate(task.dueDate);
    chips.append(
      el(
        'span',
        { class: overdue ? 'chip chip--overdue' : 'chip', title: `${overdue ? 'Overdue, was due' : 'Due'} ${text}` },
        overdue ? `Overdue · ${text}` : `Due ${text}`,
      ),
    );
  }
  return chips;
}

/** "acme/web#123" for GitHub, "PROJ-123" for Jira, the ID property for Notion. */
function taskRef(task) {
  if (task.repo && task.displayId) return `${task.repo}${task.displayId}`;
  if (task.displayId) return task.displayId;
  return task.type === 'DRAFT_ISSUE' ? 'Draft issue' : '';
}

/**
 * Status dropdown and ← / → buttons. For sources whose workflow decides
 * where a task can go (Jira), the reachable statuses are loaded when the row
 * gets focus or the pointer; unreachable ones are disabled with the reason.
 */
function mover(task, field) {
  const box = el('div', { class: 'mover' });
  const options = field?.options ?? [];
  const disabledReason = readOnlyReason(task) ?? (options.length === 0 ? 'This source has no status field.' : null);
  const targets = field?.lazyTargets ? knownTargets(task.key) : null;
  const current = task.status?.optionId ?? null;
  const prev = pickStepTarget(options, current, -1, targets);
  const next = pickStepTarget(options, current, +1, targets);
  // Until the workflow is known, ← / → stay enabled and look it up on click.

  const prevBtn = el('button', {
    type: 'button',
    class: 'step-btn',
    'data-role': 'prev',
    tabindex: '-1',
    'aria-label': prev ? `Move back to ${prev.name} ([)` : 'Move back ([)',
    title: disabledReason ?? (prev ? `Move to ${prev.name}  [` : targets ? 'No reachable column to the left' : 'First column'),
  });
  prevBtn.append(svgIcon('left', 14));
  prevBtn.disabled = Boolean(disabledReason) || !(prev || (field?.lazyTargets && !targets && current != null && options[0]?.id !== current));

  const select = el('select', {
    class: 'status-select',
    'data-role': 'status',
    tabindex: '-1',
    'aria-label': `Status of ${task.title}`,
    title: disabledReason ?? 'Change status',
  });
  const index = current == null ? -1 : options.findIndex((o) => o.id === current);
  // "No status" is a choice only where the source allows clearing it.
  if (field?.clearable || index < 0) {
    const none = el('option', { value: '' }, NO_STATUS.name);
    none.disabled = !field?.clearable;
    select.append(none);
  }
  for (const o of options) {
    const option = el('option', { value: o.id }, o.name);
    const target = targets?.find((t) => t.optionId === o.id);
    if (target && !target.reachable) {
      option.disabled = true;
      option.title = target.reason ?? `Can't move to ${o.name}.`;
    }
    select.append(option);
  }
  select.value = index >= 0 ? current : '';
  select.disabled = Boolean(disabledReason);

  const nextBtn = el('button', {
    type: 'button',
    class: 'step-btn',
    'data-role': 'next',
    tabindex: '-1',
    'aria-label': next ? `Move forward to ${next.name} (])` : 'Move forward (])',
    title: disabledReason ?? (next ? `Move to ${next.name}  ]` : targets ? 'No reachable column to the right' : 'Last column'),
  });
  nextBtn.append(svgIcon('right', 14));
  nextBtn.disabled = Boolean(disabledReason) || !(next || (field?.lazyTargets && !targets && options[options.length - 1]?.id !== current));

  box.append(prevBtn, select, nextBtn);
  return box;
}

function labelChip(label) {
  const chip = el('span', { class: 'label', title: label.name }, label.name);
  // Label colors come from GitHub as 6 hex digits; anything else (Jira labels
  // have none) is ignored.
  // Set through CSSOM, which the strict CSP allows (inline style attributes it doesn't).
  if (/^[0-9a-f]{6}$/i.test(label.color ?? '')) chip.style.setProperty('--label', `#${label.color}`);
  return chip;
}

function renderFooter(view) {
  const parts = [];
  const hidden = selectedProjects().reduce((n, p) => n + (state.cache?.projects?.[p.key]?.hiddenCount ?? 0), 0);
  const truncated = selectedProjects().some((p) => state.cache?.projects?.[p.key]?.truncated);
  const info = [];
  if (hidden > 0) info.push(`${hidden} item${hidden === 1 ? '' : 's'} hidden (no access)`);
  if (truncated) info.push('very large source: first 5,000 items only');
  if (info.length) parts.push(el('span', { title: info.join('. ') }, info.join(' · ')));
  else parts.push(el('span'));

  if (view.hiddenDone > 0) {
    const b = el('button', { type: 'button', class: 'link-btn', 'data-action': 'show-done' }, `Show Done (${view.hiddenDone})`);
    parts.push(b);
  } else if (view.hasDone && !state.prefs.hideDone) {
    parts.push(el('button', { type: 'button', class: 'link-btn', 'data-action': 'hide-done' }, 'Hide Done'));
  }
  if (parts.length > 1 || info.length) {
    els.footer.replaceChildren(...parts);
    els.footer.hidden = false;
  }
}

/** Empty state with an optional action, or several (one button each). */
function renderEmpty(art, heading, text, action) {
  const box = el('div', { class: 'empty' });
  const artBox = el('div', { class: 'empty-art', 'aria-hidden': 'true' });
  artBox.append(art);
  box.append(artBox, el('h2', {}, heading), el('p', {}, text));
  const actions = Array.isArray(action) ? action : action ? [action] : [];
  if (actions.length > 0) {
    const row = el('div', { class: 'empty-actions' });
    for (const a of actions) {
      const b = el('button', { type: 'button', class: a.primary ? 'btn btn--primary' : 'btn' });
      if (a.icon) b.append(providerIcon(a.icon, 'btn-icon', { decorative: true }));
      b.append(a.label);
      b.addEventListener('click', a.onClick);
      row.append(b);
    }
    box.append(row);
  }
  els.list.replaceChildren(box);
}

function renderSkeleton() {
  const rows = [];
  for (let i = 0; i < 6; i++) {
    const row = el('div', { class: 'skeleton-row', 'aria-hidden': 'true' });
    const lines = el('div');
    const a = el('div', { class: 'skeleton' });
    a.style.height = '12px';
    a.style.width = `${60 + ((i * 17) % 35)}%`;
    const b = el('div', { class: 'skeleton' });
    b.style.cssText = 'height:10px;width:40%;margin-top:8px';
    lines.append(a, b);
    const dot = el('div', { class: 'skeleton' });
    dot.style.cssText = 'width:16px;height:16px;border-radius:50%';
    row.append(dot, lines);
    rows.push(row);
  }
  const live = el('p', { class: 'sr-only' }, 'Loading your tasks…');
  els.list.replaceChildren(live, ...rows);
}

function banner(kind, content, action) {
  const box = el('div', { class: `banner banner--${kind}`, role: kind === 'error' ? 'alert' : 'status' });
  const p = el('p');
  p.append(...content);
  box.append(el('span', { class: 'banner-dot', 'aria-hidden': 'true' }), p);
  if (action) {
    const b = el('button', { type: 'button' }, action.label);
    b.addEventListener('click', action.onClick);
    box.append(b);
  }
  return box;
}

function strong(text) {
  return el('strong', {}, text);
}

// ---------------------------------------------------------------------------
// Focus handling (roving tabindex: one task row is in the tab order)
// ---------------------------------------------------------------------------

function captureFocus() {
  const active = document.activeElement;
  const row = active?.closest?.('.task');
  if (!row || !els.list.contains(row)) return null;
  return { key: row.dataset.key, role: active === row ? 'row' : active.dataset.role ?? 'row' };
}

function restoreFocus(snapshot) {
  if (!snapshot) return;
  const row = rowFor(snapshot.key);
  if (!row) {
    // The task left the view (e.g. moved into the hidden Done group).
    rowFor(state.activeKey)?.focus({ preventScroll: false });
    return;
  }
  const target = snapshot.role === 'row' ? row : row.querySelector(`[data-role="${snapshot.role}"]`) ?? row;
  (target.disabled ? row : target).focus({ preventScroll: true });
}

function rowFor(key) {
  if (!key) return null;
  return els.list.querySelector(`.task[data-key="${CSS.escape(key)}"]`);
}

function rows() {
  return [...els.list.querySelectorAll('.task')];
}

function setActiveRow(row, { focus = true } = {}) {
  if (!row) return;
  for (const r of rows()) r.tabIndex = r === row ? 0 : -1;
  state.activeKey = row.dataset.key;
  if (focus) {
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: 'nearest' });
  }
}

function flashHighlightedRow() {
  if (!state.highlightKey) return;
  const row = rowFor(state.highlightKey);
  state.highlightKey = null;
  if (!row) return;
  row.classList.add('task--moved');
  row.scrollIntoView({ block: 'nearest' });
  setTimeout(() => row.classList.remove('task--moved'), HIGHLIGHT_MS);
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function refresh({ quiet = false } = {}) {
  if (!isConnected()) return;
  // Show the spinner immediately; the worker confirms through storage.session.
  state.syncState = { refreshing: true, startedAt: Date.now() };
  renderHeader();
  const result = await sendMessage({ type: 'refresh' });
  if (state.syncState?.refreshing) {
    state.syncState = { refreshing: false, startedAt: Date.now() };
    renderHeader();
  }
  if (!quiet && result?.error && !['network', 'unauthorized', 'noPermission'].includes(result.error.kind)) {
    showToast(result.error.message, { kind: 'error' });
  }
}

/**
 * Moves a task to another status.
 *
 * 1. Optimistic: record the new status in `state.pending` and re-render, so
 *    the row jumps to its new group right away (with a short highlight).
 * 2. Ask the worker to save it at the source (GitHub, Jira or Notion).
 * 3. Success: copy the new status into our cache copy and drop the pending
 *    entry. Failure: drop the pending entry, which puts the row back where
 *    the cache says it is (rollback), and offer Retry.
 * A token per move makes sure an older, slower response can't undo a newer
 * move of the same task.
 */
async function moveTask(taskKey, optionId) {
  const task = findTask(taskKey);
  const field = task && metaFor(task.projectKey)?.statusField;
  if (!task || !field) return;

  const reason = readOnlyReason(task);
  if (reason) {
    showToast(reason, { kind: 'error' });
    return;
  }
  const target = optionId ? field.options.find((o) => o.id === optionId) : null;
  if (optionId && !target) return;
  if (!target && !field.clearable) return;
  const from = task.status?.optionId ?? null;
  if (from === (target?.id ?? null)) return;
  const blocked = field.lazyTargets ? knownTargets(taskKey)?.find((t) => t.optionId === target?.id && !t.reachable) : null;
  if (blocked) {
    render(); // put the dropdown back on the current status
    showToast(blocked.reason ?? `Can't move to ${target.name}.`, { kind: 'error' });
    return;
  }

  const token = Symbol('move');
  const status = target ? { optionId: target.id, name: target.name, ...(target.done === undefined ? {} : { done: target.done }) } : null;
  state.pending.set(taskKey, { status, token });
  // If the task moves into the hidden Done group its row disappears; keep the
  // keyboard position on the row that takes its place.
  const leavesView = state.prefs.hideDone && Boolean(status) && isTaskDone({ status });
  const all = rows();
  const index = all.indexOf(rowFor(taskKey));
  const neighbor = index >= 0 ? all[index + 1] ?? all[index - 1] : null;
  state.activeKey = leavesView ? neighbor?.dataset.key ?? null : taskKey;
  state.highlightKey = leavesView ? null : taskKey;
  render();

  const result = await sendMessage({ type: 'moveStatus', sourceKey: task.projectKey, taskKey, optionId: target?.id ?? null });
  if (state.pending.get(taskKey)?.token !== token) return; // a newer move took over
  // The workflow position changed, so the reachable statuses did too.
  state.targets.delete(taskKey);

  const toName = target?.name ?? NO_STATUS.name;
  if (result?.ok) {
    patchLocalTask(task.projectKey, taskKey, { status: result.status ?? status, updatedAt: result.updatedAt ?? task.updatedAt });
    state.pending.delete(taskKey);
    render();
    // Jira can only undo along a transition back, which may not exist.
    const undo = field.lazyTargets ? {} : { action: 'Undo', onAction: () => moveTask(taskKey, from) };
    showToast(`Moved to ${toName}`, undo);
  } else {
    state.pending.delete(taskKey);
    state.highlightKey = taskKey;
    state.activeKey = taskKey;
    render();
    const error = result?.error ?? { message: 'Unknown error.' };
    const label = getProvider(task.provider)?.label ?? 'the source';
    // Moves that need Jira's own screen can't be retried from here: open the issue instead.
    const opensIssue = error.kind === 'needsFields' || error.kind === 'noTransition';
    showToast(`Couldn't move “${shorten(task.title, 40)}” to ${toName}. ${error.message}`, {
      kind: 'error',
      action: opensIssue ? `Open in ${label}` : 'Retry',
      onAction: opensIssue ? () => openTask(taskKey) : () => moveTask(taskKey, target?.id ?? null),
    });
  }
}

/** Reachable statuses for a task, if loaded recently; else null. */
function knownTargets(taskKey) {
  const entry = state.targets.get(taskKey);
  if (!entry?.targets || Date.now() - entry.at > TARGETS_TTL_MS) return null;
  return entry.targets;
}

/**
 * Loads (once, then reuses for a minute) the statuses a task can reach.
 * Only sources with `lazyTargets` (Jira) need this. Never throws: on error
 * it returns null and the worker checks again when the move is made.
 */
async function ensureTargets(task) {
  const field = metaFor(task.projectKey)?.statusField;
  if (!field?.lazyTargets || readOnlyReason(task)) return null;
  const known = knownTargets(task.key);
  if (known) return known;
  const entry = state.targets.get(task.key);
  if (entry?.promise && Date.now() - entry.at < TARGETS_TTL_MS) return entry.promise;

  const promise = sendMessage({ type: 'getMoveTargets', sourceKey: task.projectKey, taskKey: task.key }).then((result) => {
    if (!Array.isArray(result?.targets)) {
      state.targets.delete(task.key);
      return null;
    }
    state.targets.set(task.key, { at: Date.now(), targets: result.targets });
    updateRowTargets(task.key);
    return result.targets;
  });
  state.targets.set(task.key, { at: Date.now(), promise });
  return promise;
}

/**
 * Applies newly loaded targets to one row without re-rendering the list, so
 * an open dropdown stays open.
 */
function updateRowTargets(taskKey) {
  const row = rowFor(taskKey);
  const task = findTask(taskKey);
  if (!row || !task) return;
  const fresh = mover(task, metaFor(task.projectKey)?.statusField);
  const old = row.querySelector('.mover');
  const select = old?.querySelector('select');
  if (!old) return;
  if (select && document.activeElement === select) {
    // Only toggle the options while the user is in the dropdown.
    for (const option of select.options) {
      const updated = fresh.querySelector(`option[value="${CSS.escape(option.value)}"]`);
      option.disabled = Boolean(updated?.disabled);
      option.title = updated?.title ?? '';
    }
    return;
  }
  const focusedRole = old.contains(document.activeElement) ? document.activeElement.dataset.role : null;
  old.replaceWith(fresh);
  if (focusedRole) fresh.querySelector(`[data-role="${focusedRole}"]:not(:disabled)`)?.focus({ preventScroll: true });
}

let prefetchTimer = 0;
function prefetchTargets(row) {
  clearTimeout(prefetchTimer);
  prefetchTimer = setTimeout(() => {
    const task = findTask(row.dataset.key);
    if (task) ensureTargets(task);
  }, PREFETCH_DELAY_MS);
}

function patchLocalTask(projectKey, taskKey, patch) {
  const task = state.cache?.projects?.[projectKey]?.tasks?.find((t) => t.key === taskKey);
  if (task) Object.assign(task, patch);
}

/**
 * ← / →: moves to the nearest column in that direction the task can reach.
 * Every column is reachable on GitHub and Notion; on Jira only those a
 * workflow transition leads to.
 */
async function stepTask(taskKey, direction) {
  const task = findTask(taskKey);
  const field = task ? metaFor(task.projectKey)?.statusField : null;
  if (!task || !field?.options.length) return;
  const targets = field.lazyTargets ? await ensureTargets(task) : null;
  const latest = findTask(taskKey) ?? task;
  const target = pickStepTarget(field.options, latest.status?.optionId ?? null, direction, targets);
  if (target) moveTask(taskKey, target.id);
  else if (targets) showToast(`No reachable column to the ${direction < 0 ? 'left' : 'right'} in this workflow.`, { kind: 'error' });
}

function openTask(taskKey, { background = false } = {}) {
  const task = findTask(taskKey);
  if (task) openTaskUrl(task.url, { background });
}

/**
 * "Grant access" on a revoked host permission. permissions.request must run
 * inside the click, before any await. The worker refreshes when it is granted.
 */
function grantAccess(origins) {
  if (!Array.isArray(origins) || origins.length === 0) return;
  chrome.permissions
    .request({ origins })
    .then((granted) => {
      if (!granted) showToast('Access was not granted. Tasks from this source stay read-only.', { kind: 'error' });
    })
    .catch(() => openOptions('account'));
}

function openOptions(section) {
  const url = chrome.runtime.getURL(`options.html${section ? `#${section}` : ''}`);
  chrome.tabs.create({ url }).catch(() => chrome.runtime.openOptionsPage().catch(() => {}));
}

async function updatePrefs(patch) {
  state.prefs = { ...state.prefs, ...patch };
  render();
  try {
    await chrome.storage.sync.set({ [SYNC.PREFS]: state.prefs });
  } catch {
    showToast("Couldn't save the setting.", { kind: 'error' });
  }
}

let uiSaveTimer = 0;
function saveUi() {
  clearTimeout(uiSaveTimer);
  uiSaveTimer = setTimeout(() => {
    chrome.storage.local.set({ [LOCAL.UI]: state.ui }).catch(() => {});
  }, 150);
}

// ---------------------------------------------------------------------------
// Copy menu
// ---------------------------------------------------------------------------

let menuOpenedAt = 0;
function openMenu(button, taskKey) {
  closeMenu();
  const task = findTask(taskKey);
  if (!task) return;
  state.menuKey = taskKey;
  menuOpenedAt = Date.now();
  const idItem = els.menu.querySelector('[data-copy="number"]');
  idItem.hidden = !task.displayId;
  idItem.textContent = `Copy ${task.displayId ?? 'ID'}`;
  els.menu.hidden = false;
  button.setAttribute('aria-expanded', 'true');

  const rect = button.getBoundingClientRect();
  const menuRect = els.menu.getBoundingClientRect();
  const top = rect.bottom + 4 + menuRect.height > window.innerHeight ? rect.top - menuRect.height - 4 : rect.bottom + 4;
  els.menu.style.top = `${Math.max(4, top)}px`;
  els.menu.style.left = `${Math.max(4, rect.right - menuRect.width)}px`;
  els.menu.querySelector('button:not([hidden])')?.focus();
}

function closeMenu({ restoreFocus: restore = false } = {}) {
  if (els.menu.hidden) return;
  els.menu.hidden = true;
  const row = rowFor(state.menuKey);
  const button = row?.querySelector('[data-role="more"]');
  button?.setAttribute('aria-expanded', 'false');
  if (restore) button?.focus();
  state.menuKey = null;
}

async function copyFromMenu(kind) {
  const task = findTask(state.menuKey);
  closeMenu({ restoreFocus: true });
  if (!task) return;
  const text = kind === 'link' ? task.url : kind === 'number' ? task.displayId : branchName(task);
  const what = kind === 'link' ? 'Link' : kind === 'number' ? task.displayId : `Branch name “${text}”`;
  try {
    await navigator.clipboard.writeText(text);
    showToast(`${what} copied`);
  } catch {
    showToast("Couldn't copy to the clipboard.", { kind: 'error' });
  }
}

// ---------------------------------------------------------------------------
// Toast
// ---------------------------------------------------------------------------

let toastTimer = 0;
function showToast(message, { kind = 'info', action, onAction } = {}) {
  clearTimeout(toastTimer);
  const toast = el('div', { class: kind === 'error' ? 'toast toast--error' : 'toast' });
  toast.append(el('p', {}, message));
  if (action) {
    const b = el('button', { type: 'button' }, action);
    b.addEventListener('click', () => {
      hideToast();
      onAction();
    });
    toast.append(b);
  }
  els.toasts.replaceChildren(toast);
  toastTimer = setTimeout(hideToast, kind === 'error' ? ERROR_TOAST_MS : TOAST_MS);
  // Keep the toast while the pointer is over it, so the action can be clicked.
  toast.addEventListener('mouseenter', () => clearTimeout(toastTimer));
  toast.addEventListener('mouseleave', () => {
    toastTimer = setTimeout(hideToast, TOAST_MS);
  });
}

function hideToast() {
  clearTimeout(toastTimer);
  els.toasts.replaceChildren();
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

function bindEvents() {
  els.refresh.addEventListener('click', () => refresh());
  els.settings.addEventListener('click', () => {
    chrome.runtime.openOptionsPage().catch(() => openOptions());
  });

  els.search.addEventListener('input', () => {
    state.query = els.search.value.trim();
    renderList();
  });
  els.sort.addEventListener('change', () => updatePrefs({ sortBy: els.sort.value }));
  els.show.addEventListener('change', () => {
    const filter = SHOW_FILTERS[els.show.value];
    if (filter) updatePrefs(filter);
  });

  els.tabs.addEventListener('click', (e) => {
    const tab = e.target.closest('[data-tab]');
    if (!tab) return;
    selectTab(tab.dataset.tab);
  });
  els.tabs.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const tabs = [...els.tabs.querySelectorAll('[data-tab]')];
    const i = tabs.findIndex((t) => t.dataset.tab === state.ui.tab);
    const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
    selectTab(next.dataset.tab);
    els.tabs.querySelector(`[data-tab="${CSS.escape(next.dataset.tab)}"]`)?.focus();
  });

  els.list.addEventListener('click', onListClick);
  els.list.addEventListener('auxclick', (e) => {
    const title = e.target.closest('.task-title');
    if (title && e.button === 1) {
      e.preventDefault();
      openTask(title.closest('.task').dataset.key, { background: true });
    }
  });
  els.list.addEventListener('change', (e) => {
    const select = e.target.closest('select[data-role="status"]');
    if (select) moveTask(select.closest('.task').dataset.key, select.value || null);
  });
  els.list.addEventListener('focusin', (e) => {
    const row = e.target.closest('.task');
    if (row) {
      setActiveRow(row, { focus: false });
      prefetchTargets(row);
    }
  });
  els.list.addEventListener('pointerover', (e) => {
    const row = e.target.closest('.task');
    if (row && row.dataset.key !== els.list.dataset.hoverKey) {
      els.list.dataset.hoverKey = row.dataset.key;
      prefetchTargets(row);
    }
  });
  els.list.addEventListener('focusout', () => {
    // Flush a render that waited for the status dropdown to close.
    if (state.renderDeferred) setTimeout(() => state.renderDeferred && scheduleRender(), 0);
  });

  els.footer.addEventListener('click', (e) => {
    const action = e.target.closest('[data-action]')?.dataset.action;
    if (action === 'show-done') updatePrefs({ hideDone: false });
    if (action === 'hide-done') updatePrefs({ hideDone: true });
  });

  els.menu.addEventListener('click', (e) => {
    const item = e.target.closest('[data-copy]');
    if (item) copyFromMenu(item.dataset.copy);
  });
  els.menu.addEventListener('keydown', onMenuKeydown);
  document.addEventListener('pointerdown', (e) => {
    if (!els.menu.hidden && !els.menu.contains(e.target) && !e.target.closest('[data-role="more"]')) closeMenu();
  });
  document.addEventListener('keydown', onKeydown);
  // Close the menu when the list scrolls, but ignore the scroll that a click
  // near the edge can trigger right as the menu opens.
  els.list.addEventListener('scroll', () => Date.now() - menuOpenedAt > MENU_SCROLL_GRACE_MS && closeMenu(), { passive: true });

  window.addEventListener('online', () => {
    state.online = true;
    render();
    refresh({ quiet: true });
  });
  window.addEventListener('offline', () => {
    state.online = false;
    render();
  });
}

function selectTab(key) {
  if (state.ui.tab === key) return;
  state.ui.tab = key;
  state.activeKey = null;
  saveUi();
  render();
  els.list.scrollTop = 0;
}

function onListClick(e) {
  const toggle = e.target.closest('.group-toggle');
  if (toggle) {
    const id = toggle.dataset.group;
    if (state.ui.collapsed[id]) delete state.ui.collapsed[id];
    else state.ui.collapsed[id] = true;
    saveUi();
    renderList();
    els.list.querySelector(`.group-toggle[data-group="${CSS.escape(id)}"]`)?.focus();
    return;
  }
  const row = e.target.closest('.task');
  if (!row) return;
  const key = row.dataset.key;

  if (e.target.closest('.task-title')) {
    e.preventDefault();
    openTask(key, { background: e.metaKey || e.ctrlKey });
    return;
  }
  const role = e.target.closest('[data-role]')?.dataset.role;
  if (role === 'prev') stepTask(key, -1);
  else if (role === 'next') stepTask(key, +1);
  else if (role === 'more') {
    const button = e.target.closest('[data-role="more"]');
    if (state.menuKey === key && !els.menu.hidden) closeMenu();
    else openMenu(button, key);
  }
}

function onMenuKeydown(e) {
  const items = [...els.menu.querySelectorAll('button:not([hidden])')];
  const i = items.indexOf(document.activeElement);
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeMenu({ restoreFocus: true });
  } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    e.stopPropagation();
    items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
  } else if (e.key === 'Tab') {
    closeMenu();
  }
}

/**
 * Keyboard shortcuts:
 *   /        focus search          ↑ / ↓   previous / next task
 *   Enter    open the task         [ / ]   move status back / forward
 *   r        refresh               Esc     clear search / close menu
 */
function onKeydown(e) {
  if (e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey) return;
  if (!els.menu.hidden) return; // the menu handles its own keys

  const target = e.target;
  const typing = target === els.search;
  const inControl = target.tagName === 'SELECT' || target.tagName === 'INPUT';

  if (typing) {
    if (e.key === 'Escape' && els.search.value) {
      e.preventDefault();
      els.search.value = '';
      state.query = '';
      renderList();
    } else if (e.key === 'ArrowDown' || e.key === 'Enter') {
      e.preventDefault();
      setActiveRow(rowFor(state.activeKey) ?? rows()[0]);
    }
    return;
  }
  if (inControl) return; // let native selects handle their own arrows

  const row = target.closest?.('.task') ?? rowFor(state.activeKey);
  switch (e.key) {
    case '/':
      e.preventDefault();
      els.search.focus();
      els.search.select();
      break;
    case 'r':
    case 'R':
      e.preventDefault();
      refresh();
      break;
    case 'ArrowDown':
    case 'ArrowUp': {
      if (target.closest?.('.tabs')) return;
      e.preventDefault();
      const all = rows();
      if (all.length === 0) return;
      const focusedRow = target.closest?.('.task');
      const i = focusedRow ? all.indexOf(focusedRow) : -1;
      const next = i === -1 ? (rowFor(state.activeKey) ?? all[0]) : all[Math.min(all.length - 1, Math.max(0, i + (e.key === 'ArrowDown' ? 1 : -1)))];
      setActiveRow(next);
      break;
    }
    case 'Home':
    case 'End': {
      const all = rows();
      if (all.length && (target === document.body || target.closest?.('.task'))) {
        e.preventDefault();
        setActiveRow(e.key === 'Home' ? all[0] : all[all.length - 1]);
      }
      break;
    }
    case 'Enter':
      if (row && target === row) {
        e.preventDefault();
        openTask(row.dataset.key, { background: e.shiftKey });
      }
      break;
    case '[':
    case ']':
      if (row) {
        e.preventDefault();
        stepTask(row.dataset.key, e.key === ']' ? 1 : -1);
      }
      break;
    default:
  }
}

// ---------------------------------------------------------------------------
// Small DOM helpers. API data is only ever set through textContent or
// attributes, never innerHTML.
// ---------------------------------------------------------------------------

function el(tag, attrs = {}, text) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value != null) node.setAttribute(name, value);
  }
  if (text != null) node.textContent = text;
  return node;
}

/** Icons drawn from primitives, in a 16x16 box, using currentColor. */
const ICONS = {
  issueOpen: [
    ['circle', { cx: 8, cy: 8, r: 6.75, fill: 'none', 'stroke-width': 1.5 }],
    ['circle', { cx: 8, cy: 8, r: 1.6, fill: 'currentColor', stroke: 'none' }],
  ],
  issueDone: [
    ['circle', { cx: 8, cy: 8, r: 6.75, fill: 'none', 'stroke-width': 1.5 }],
    ['path', { d: 'M5.25 8.25 7.1 10.1 10.85 6.1', fill: 'none', 'stroke-width': 1.6 }],
  ],
  issueNotPlanned: [
    ['circle', { cx: 8, cy: 8, r: 6.75, fill: 'none', 'stroke-width': 1.5 }],
    ['path', { d: 'M3.5 12.5 12.5 3.5', fill: 'none', 'stroke-width': 1.5 }],
  ],
  draft: [['circle', { cx: 8, cy: 8, r: 6.75, fill: 'none', 'stroke-width': 1.5, 'stroke-dasharray': '2.6 2.1' }]],
  pr: [
    ['circle', { cx: 4, cy: 3.5, r: 1.75, fill: 'none', 'stroke-width': 1.5 }],
    ['circle', { cx: 4, cy: 12.5, r: 1.75, fill: 'none', 'stroke-width': 1.5 }],
    ['circle', { cx: 12, cy: 12.5, r: 1.75, fill: 'none', 'stroke-width': 1.5 }],
    ['path', { d: 'M4 5.25v5.5M12 10.75V6.5a2 2 0 0 0-2-2H7.25M8.9 2.85 7.25 4.5 8.9 6.15', fill: 'none', 'stroke-width': 1.5 }],
  ],
  prMerged: [
    ['circle', { cx: 4, cy: 3.5, r: 1.75, fill: 'none', 'stroke-width': 1.5 }],
    ['circle', { cx: 4, cy: 12.5, r: 1.75, fill: 'none', 'stroke-width': 1.5 }],
    ['circle', { cx: 12, cy: 8.5, r: 1.75, fill: 'none', 'stroke-width': 1.5 }],
    ['path', { d: 'M4 5.25v5.5M4 5.25c0 2 1.6 3.25 3.75 3.25h2.5', fill: 'none', 'stroke-width': 1.5 }],
  ],
  chevron: [['path', { d: 'm4 6 4 4 4-4', fill: 'none', 'stroke-width': 1.75 }]],
  left: [['path', { d: 'M10 3.5 5.5 8l4.5 4.5', fill: 'none', 'stroke-width': 1.75 }]],
  right: [['path', { d: 'm6 3.5 4.5 4.5L6 12.5', fill: 'none', 'stroke-width': 1.75 }]],
  kebab: [
    ['circle', { cx: 3.5, cy: 8, r: 1.25, fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: 8, cy: 8, r: 1.25, fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: 12.5, cy: 8, r: 1.25, fill: 'currentColor', stroke: 'none' }],
  ],
  board: [
    ['rect', { x: 1.75, y: 2.25, width: 12.5, height: 11.5, rx: 1.75, fill: 'none', 'stroke-width': 1.1 }],
    ['path', { d: 'M6 2.25v11.5M10 2.25v11.5', fill: 'none', 'stroke-width': 1.1 }],
    ['rect', { x: 2.9, y: 4, width: 2, height: 1.6, rx: 0.4, fill: 'currentColor', stroke: 'none' }],
    ['rect', { x: 7, y: 4, width: 2, height: 1.6, rx: 0.4, fill: 'currentColor', stroke: 'none' }],
    ['rect', { x: 7, y: 6.6, width: 2, height: 1.6, rx: 0.4, fill: 'currentColor', stroke: 'none' }],
    ['rect', { x: 11.1, y: 4, width: 2, height: 1.6, rx: 0.4, fill: 'currentColor', stroke: 'none' }],
  ],
  mark: [
    ['circle', { cx: 8, cy: 8, r: 6.6, fill: 'none', 'stroke-width': 1.1 }],
    ['path', { d: 'M4.75 5.5h6.5M4.75 8h4.5M4.75 10.5h5.5', fill: 'none', 'stroke-width': 1.1 }],
  ],
};

/**
 * A provider's icon, parsed from the constant SVG string in its module.
 * Never used with API data, so DOMParser here is safe under the strict CSP.
 * Parsed as HTML so the <svg> lands in the SVG namespace without an xmlns
 * attribute (as XML it would be a null-namespace element that never renders).
 * Decorative icons (next to a label that already names the provider) get no
 * screen-reader text.
 */
const providerIconCache = new Map();
function providerIcon(provider, className, { decorative = false } = {}) {
  if (!providerIconCache.has(provider.id)) {
    const doc = new DOMParser().parseFromString(provider.icon, 'text/html');
    providerIconCache.set(provider.id, doc.body.firstElementChild);
  }
  const svg = document.importNode(providerIconCache.get(provider.id), true);
  svg.setAttribute('class', `provider-icon ${className ?? ''}`.trim());
  svg.setAttribute('aria-hidden', 'true');
  if (decorative) return svg;
  const wrap = el('span', { class: 'provider-icon-wrap', title: provider.label });
  wrap.append(svg, el('span', { class: 'sr-only' }, provider.label));
  return wrap;
}

function svgIcon(name, size = 16, className) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  if (className) svg.setAttribute('class', className);
  for (const [tag, attrs] of ICONS[name] ?? []) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    svg.append(node);
  }
  return svg;
}

function stateIcon(task) {
  if (task.type === 'TASK') {
    const what = task.issueType ?? `${getProvider(task.provider)?.label ?? ''} task`.trim();
    return isTaskDone(task)
      ? { name: 'issueDone', className: 'state-done', label: `${what} (done)` }
      : { name: 'issueOpen', className: 'state-open', label: what };
  }
  if (task.type === 'DRAFT_ISSUE') return { name: 'draft', className: 'state-muted', label: 'Draft issue' };
  if (task.type === 'PULL_REQUEST') {
    if (task.state === 'MERGED') return { name: 'prMerged', className: 'state-done', label: 'Merged pull request' };
    if (task.state === 'CLOSED') return { name: 'pr', className: 'state-closed', label: 'Closed pull request' };
    if (task.isDraft) return { name: 'pr', className: 'state-muted', label: 'Draft pull request' };
    return { name: 'pr', className: 'state-open', label: 'Open pull request' };
  }
  if (task.state === 'CLOSED') {
    return task.stateReason === 'NOT_PLANNED'
      ? { name: 'issueNotPlanned', className: 'state-muted', label: 'Closed issue (not planned)' }
      : { name: 'issueDone', className: 'state-done', label: 'Closed issue (completed)' };
  }
  return { name: 'issueOpen', className: 'state-open', label: 'Open issue' };
}

function formatDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  const sameYear = y === new Date().getFullYear();
  return date.toLocaleDateString([], { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
}

function withSize(url, size) {
  try {
    const u = new URL(url);
    u.searchParams.set('s', String(size));
    return u.toString();
  } catch {
    return url;
  }
}

function shorten(text, max) {
  const chars = [...text]; // split by code point so emoji aren't cut in half
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}

function cssId(text) {
  return text.replace(/[^a-z0-9_-]/gi, (c) => `_${c.codePointAt(0).toString(16)}`);
}
