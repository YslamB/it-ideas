// Tasklane: popup.
//
// Renders the cached tasks from chrome.storage right away (no round trip to
// the service worker), then asks the worker to refresh. When the worker writes
// a new cache, chrome.storage.onChanged fires and the list re-renders in
// place, keeping scroll position and focus.

import {
  LOCAL,
  SYNC,
  SESSION,
  DEFAULT_PREFS,
  NO_STATUS,
  sendMessage,
  openGitHubUrl,
  flattenTasks,
  groupTasks,
  matchesQuery,
  isClosedTask,
  isDoneStatus,
  isOverdue,
  timeAgo,
  todayIso,
  branchName,
  projectLabel,
} from './shared.js';

const STALE_AFTER_MS = 60_000; // refresh on open if the cache is older than this
const REFRESH_STUCK_MS = 2 * 60_000; // ignore a "refreshing" flag left by a killed worker
const CLOCK_TICK_MS = 30_000;
const TOAST_MS = 4_000;
const ERROR_TOAST_MS = 10_000;
const HIGHLIGHT_MS = 1_600;
const MAX_LABELS = 3;
const MENU_SCROLL_GRACE_MS = 300;
const SVG_NS = 'http://www.w3.org/2000/svg';

const state = {
  loaded: false,
  account: null,
  prefs: { ...DEFAULT_PREFS },
  projects: [],
  cache: null,
  ui: { tab: 'all', collapsed: {} },
  query: '',
  syncState: null,
  online: navigator.onLine,
  // Optimistic moves not confirmed yet: taskKey -> { status, token }
  pending: new Map(),
  activeKey: null,
  highlightKey: null,
  menuKey: null,
  renderDeferred: false,
};

const els = {
  avatar: document.getElementById('avatar'),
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
  if (state.account && state.projects.length > 0 && Date.now() - fetchedAt > STALE_AFTER_MS) {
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
    state.account = local[LOCAL.ACCOUNT] ?? null;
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
    if (changes[LOCAL.ACCOUNT]) state.account = changes[LOCAL.ACCOUNT].newValue ?? null;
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

function isOffline() {
  return !state.online || Boolean(state.cache?.offline);
}

/** Why status changes are disabled right now, or null if they are allowed. */
function readOnlyReason() {
  if (state.cache?.authError) return 'Reconnect GitHub to change status.';
  if (isOffline()) return "You're offline. Status changes are disabled.";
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
  return !(state.prefs.hideDone && isDoneStatus(task.status?.name));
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
  const { account } = state;
  if (account?.avatarUrl && /^https:\/\/avatars\.githubusercontent\.com\//.test(account.avatarUrl)) {
    const src = withSize(account.avatarUrl, 56);
    if (els.avatar.getAttribute('src') !== src) els.avatar.src = src;
    els.avatar.alt = `@${account.login}`;
    els.avatar.title = `Signed in as @${account.login}`;
    els.avatar.hidden = false;
  } else {
    els.avatar.hidden = true;
  }

  const refreshing = isRefreshing();
  els.refresh.classList.toggle('spinning', refreshing);
  els.refresh.setAttribute('aria-busy', String(refreshing));
  els.refresh.disabled = !account;
  els.sort.value = state.prefs.sortBy;
  els.show.value = showFilter();
  els.toolbar.hidden = !account || state.projects.length === 0;
  renderSubtitle();
}

function renderSubtitle() {
  const parts = [];
  els.subtitle.replaceChildren();
  if (!state.account) {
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

function renderBanners() {
  const banners = [];
  const { cache, account } = state;

  if (account && cache?.authError) {
    banners.push(
      banner('error', [strong('GitHub disconnected. '), cache.authError.message, ' Showing saved tasks (read-only).'], {
        label: 'Reconnect',
        onClick: () => openOptions('account'),
      }),
    );
  } else if (account && isOffline()) {
    banners.push(banner('warn', [strong('Offline. '), 'Showing saved tasks. Status changes are disabled.']));
  }

  if (account?.warning && !cache?.authError) {
    banners.push(banner('warn', [account.warning], { label: 'Fix', onClick: () => openOptions('account') }));
  }

  if (cache?.rateLimit?.low && !cache?.authError) {
    const reset = cache.rateLimit.resetAt
      ? new Date(cache.rateLimit.resetAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : 'soon';
    banners.push(
      banner('warn', [
        strong('GitHub API limit low. '),
        `${cache.rateLimit.remaining} points left, resets at ${reset}. Auto-refresh is slowed down.`,
      ]),
    );
  }

  if (!cache?.authError && !isOffline()) {
    for (const p of selectedProjects()) {
      const error = cache?.projects?.[p.key]?.error;
      if (!error) continue;
      banners.push(
        banner('error', [strong(`${projectLabel(p)}: `), error.message], {
          label: 'Settings',
          onClick: () => openOptions('projects'),
        }),
      );
    }
  }

  els.banners.replaceChildren(...banners);
}

function renderTabs() {
  const show = Boolean(state.account) && state.projects.length > 1;
  els.tabs.hidden = !show;
  if (!show) return;
  if (state.ui.tab !== 'all' && !state.projects.some((p) => p.key === state.ui.tab)) state.ui.tab = 'all';

  const counts = new Map();
  for (const t of allTasks()) {
    if (isShown(t)) counts.set(t.projectKey, (counts.get(t.projectKey) ?? 0) + 1);
  }
  const tabs = [{ key: 'all', label: 'All projects', count: [...counts.values()].reduce((a, b) => a + b, 0) }];
  for (const p of state.projects) {
    tabs.push({
      key: p.key,
      label: projectLabel(p),
      count: counts.get(p.key) ?? 0,
      error: Boolean(state.cache?.projects?.[p.key]?.error),
    });
  }

  els.tabs.replaceChildren(
    ...tabs.map((t) => {
      const b = el('button', { type: 'button', class: 'tab', role: 'tab', 'data-tab': t.key, title: t.label });
      const selected = t.key === state.ui.tab;
      b.setAttribute('aria-selected', String(selected));
      b.tabIndex = selected ? 0 : -1;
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
  if (!state.account) {
    renderEmpty(svgIcon('mark', 40), 'Connect GitHub', 'Tasklane shows the tasks assigned to you in your GitHub Projects. Add a token to get started.', {
      label: 'Connect GitHub',
      primary: true,
      onClick: () => openOptions('account'),
    });
    return;
  }
  if (state.projects.length === 0) {
    renderEmpty(svgIcon('board', 40), 'Add a project', 'Paste the link of a GitHub Projects board in the settings, for example github.com/orgs/acme/projects/5.', {
      label: 'Add a project',
      primary: true,
      onClick: () => openOptions('projects'),
    });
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
      renderEmpty('🎉', 'Nothing assigned to you', 'When someone assigns you an issue or pull request in these projects, it shows up here.');
    }
    return;
  }

  const ctx = {
    showProject: state.ui.tab === 'all' && state.projects.length > 1,
    readOnly: readOnlyReason(),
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
  const options = metaFor(task.projectKey)?.statusField?.options ?? [];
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
  const ref = task.repo ? `${task.repo}#${task.number}` : 'Draft issue';
  meta.append(el('span', { class: 'ref', title: ref }, ref));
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
  bottom.append(fieldChips(task, ctx), mover(task, options, ctx));
  main.append(title, meta, bottom);

  // Column 3: copy menu
  const more = el('button', {
    type: 'button',
    class: 'icon-btn more-btn',
    'data-role': 'more',
    'aria-label': `Copy options for ${task.title}`,
    'aria-haspopup': 'menu',
    'aria-expanded': 'false',
    title: 'Copy link, number or branch name',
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

function mover(task, options, ctx) {
  const box = el('div', { class: 'mover' });
  const disabledReason = ctx.readOnly ?? (options.length === 0 ? 'This project has no status field.' : null);
  const index = task.status ? options.findIndex((o) => o.id === task.status.optionId) : -1;
  const prev = index > 0 ? options[index - 1] : null;
  const next = index < options.length - 1 ? options[index + 1] : null;

  const prevBtn = el('button', {
    type: 'button',
    class: 'step-btn',
    'data-role': 'prev',
    tabindex: '-1',
    'aria-label': prev ? `Move back to ${prev.name} ([)` : 'Already in the first column',
    title: disabledReason ?? (prev ? `Move to ${prev.name}  [` : 'First column'),
  });
  prevBtn.append(svgIcon('left', 14));
  prevBtn.disabled = Boolean(disabledReason) || !prev;

  const select = el('select', {
    class: 'status-select',
    'data-role': 'status',
    tabindex: '-1',
    'aria-label': `Status of ${task.title}`,
    title: disabledReason ?? 'Change status',
  });
  select.append(el('option', { value: '' }, NO_STATUS.name));
  for (const o of options) select.append(el('option', { value: o.id }, o.name));
  select.value = index >= 0 ? task.status.optionId : '';
  select.disabled = Boolean(disabledReason);

  const nextBtn = el('button', {
    type: 'button',
    class: 'step-btn',
    'data-role': 'next',
    tabindex: '-1',
    'aria-label': next ? `Move forward to ${next.name} (])` : 'Already in the last column',
    title: disabledReason ?? (next ? `Move to ${next.name}  ]` : 'Last column'),
  });
  nextBtn.append(svgIcon('right', 14));
  nextBtn.disabled = Boolean(disabledReason) || !next;

  box.append(prevBtn, select, nextBtn);
  return box;
}

function labelChip(label) {
  const chip = el('span', { class: 'label', title: label.name }, label.name);
  // Label colors come from GitHub as 6 hex digits; anything else is ignored.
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
  if (truncated) info.push('very large project: first 5,000 items only');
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

function renderEmpty(art, heading, text, action) {
  const box = el('div', { class: 'empty' });
  const artBox = el('div', { class: 'empty-art', 'aria-hidden': 'true' });
  artBox.append(art);
  box.append(artBox, el('h2', {}, heading), el('p', {}, text));
  if (action) {
    const b = el('button', { type: 'button', class: action.primary ? 'btn btn--primary' : 'btn' }, action.label);
    b.addEventListener('click', action.onClick);
    box.append(b);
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
  if (!state.account) return;
  // Show the spinner immediately; the worker confirms through storage.session.
  state.syncState = { refreshing: true, startedAt: Date.now() };
  renderHeader();
  const result = await sendMessage({ type: 'refresh' });
  if (state.syncState?.refreshing) {
    state.syncState = { refreshing: false, startedAt: Date.now() };
    renderHeader();
  }
  if (!quiet && result?.error && result.error.kind !== 'network' && result.error.kind !== 'unauthorized') {
    showToast(result.error.message, { kind: 'error' });
  }
}

/**
 * Moves a task to another status.
 *
 * 1. Optimistic: record the new status in `state.pending` and re-render, so
 *    the row jumps to its new group right away (with a short highlight).
 * 2. Ask the worker to save it on GitHub.
 * 3. Success: copy the new status into our cache copy and drop the pending
 *    entry. Failure: drop the pending entry, which puts the row back where
 *    the cache says it is (rollback), and offer Retry.
 * A token per move makes sure an older, slower response can't undo a newer
 * move of the same task.
 */
async function moveTask(taskKey, optionId) {
  const task = findTask(taskKey);
  const meta = task && metaFor(task.projectKey);
  const field = meta?.statusField;
  if (!task || !field) return;

  const reason = readOnlyReason();
  if (reason) {
    showToast(reason, { kind: 'error' });
    return;
  }
  const target = optionId ? field.options.find((o) => o.id === optionId) : null;
  if (optionId && !target) return;
  const from = task.status?.optionId ?? null;
  if (from === (target?.id ?? null)) return;

  const token = Symbol('move');
  const status = target ? { optionId: target.id, name: target.name } : null;
  state.pending.set(taskKey, { status, token });
  // If the task moves into the hidden Done group its row disappears; keep the
  // keyboard position on the row that takes its place.
  const leavesView = state.prefs.hideDone && isDoneStatus(target?.name);
  const all = rows();
  const index = all.indexOf(rowFor(taskKey));
  const neighbor = index >= 0 ? all[index + 1] ?? all[index - 1] : null;
  state.activeKey = leavesView ? neighbor?.dataset.key ?? null : taskKey;
  state.highlightKey = leavesView ? null : taskKey;
  render();

  const result = await sendMessage({
    type: 'moveStatus',
    projectId: meta.id,
    itemId: task.itemId,
    fieldId: field.id,
    optionId: target?.id ?? null,
    taskKey,
  });
  if (state.pending.get(taskKey)?.token !== token) return; // a newer move took over

  const toName = target?.name ?? NO_STATUS.name;
  if (result?.ok) {
    patchLocalTask(task.projectKey, taskKey, { status, updatedAt: result.updatedAt ?? task.updatedAt });
    state.pending.delete(taskKey);
    render();
    showToast(`Moved to ${toName}`, { action: 'Undo', onAction: () => moveTask(taskKey, from) });
  } else {
    state.pending.delete(taskKey);
    state.highlightKey = taskKey;
    state.activeKey = taskKey;
    render();
    const message = result?.error?.message ?? 'Unknown error.';
    showToast(`Couldn't move “${shorten(task.title, 40)}” to ${toName}. ${message}`, {
      kind: 'error',
      action: 'Retry',
      onAction: () => moveTask(taskKey, target?.id ?? null),
    });
  }
}

function patchLocalTask(projectKey, taskKey, patch) {
  const task = state.cache?.projects?.[projectKey]?.tasks?.find((t) => t.key === taskKey);
  if (task) Object.assign(task, patch);
}

function stepTask(taskKey, direction) {
  const task = findTask(taskKey);
  const options = task ? metaFor(task.projectKey)?.statusField?.options ?? [] : [];
  if (!task || options.length === 0) return;
  const index = task.status ? options.findIndex((o) => o.id === task.status.optionId) : -1;
  const target = options[index + direction];
  // From "No status", → goes to the first column; ← does nothing.
  if (index === -1 && direction < 0) return;
  if (target) moveTask(taskKey, target.id);
}

function openTask(taskKey, { background = false } = {}) {
  const task = findTask(taskKey);
  if (task) openGitHubUrl(task.url, { background });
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
  els.menu.querySelector('[data-copy="number"]').hidden = task.number == null;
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
  const text = kind === 'link' ? task.url : kind === 'number' ? `#${task.number}` : branchName(task);
  const what = kind === 'link' ? 'Link' : kind === 'number' ? `#${task.number}` : `Branch name “${text}”`;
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
    if (row) setActiveRow(row, { focus: false });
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
