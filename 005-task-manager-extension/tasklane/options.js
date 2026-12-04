// Tasklane: options page (account, projects, preferences, data).
//
// The page never reads the token back. It hands a new token to the service
// worker, which validates and stores it. Project and preference changes are
// written to chrome.storage.sync; the worker and the popup react through
// chrome.storage.onChanged, so nothing needs a reload.

import { parseProjectUrl, projectKey, TOKEN_URL, FINE_GRAINED_TOKEN_URL, TOKENS_PAGE_URL } from './github.js';
import { LOCAL, SYNC, DEFAULT_PREFS, sendMessage, isGitHubUrl, timeAgo, projectLabel, isDoneStatus } from './shared.js';

const CONFIRM_MS = 3_000;
const SAVED_FLASH_MS = 1_800;
const NICKNAME_SAVE_DELAY_MS = 400;
const MAX_PROJECTS = 20; // keeps the project list well inside the storage.sync item quota

const state = {
  account: null,
  projects: [],
  prefs: { ...DEFAULT_PREFS },
  cache: null,
  replacingToken: false,
  // Single-select fields from "validateProject", used until the cache has them.
  fieldsByKey: new Map(),
  loadingFields: new Set(),
};

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

init().catch(() => setStatus($('token-status'), 'Could not load settings. Reload this page.', 'error'));

async function init() {
  $('classic-token-link').href = TOKEN_URL;
  $('fine-token-link').href = FINE_GRAINED_TOKEN_URL;
  $('tokens-page-link').href = TOKENS_PAGE_URL;
  $('version').textContent = `v${chrome.runtime.getManifest().version}`;

  const [local, sync] = await Promise.all([
    chrome.storage.local.get([LOCAL.ACCOUNT, LOCAL.CACHE]),
    chrome.storage.sync.get([SYNC.PREFS, SYNC.PROJECTS]),
  ]);
  state.account = local[LOCAL.ACCOUNT] ?? null;
  state.cache = local[LOCAL.CACHE] ?? null;
  state.prefs = { ...DEFAULT_PREFS, ...(sync[SYNC.PREFS] ?? {}) };
  state.projects = Array.isArray(sync[SYNC.PROJECTS]) ? sync[SYNC.PROJECTS] : [];

  bindAccount();
  bindProjects();
  bindPreferences();
  bindData();
  renderAll();
  chrome.storage.onChanged.addListener(onStorageChanged);

  // Opened from the popup with #account / #projects: focus the right input.
  const hash = location.hash.slice(1);
  if (hash === 'account' && !state.account) $('token-input').focus();
  if (hash === 'projects' && state.account) $('project-url').focus();
}

function onStorageChanged(changes, area) {
  if (area === 'local') {
    if (changes[LOCAL.ACCOUNT]) {
      state.account = changes[LOCAL.ACCOUNT].newValue ?? null;
      renderAccount();
    }
    if (changes[LOCAL.CACHE]) {
      state.cache = changes[LOCAL.CACHE].newValue ?? null;
      renderAccount(); // shows the reconnect form when the token stops working
      renderProjects();
      renderBadgeStatusOptions();
      renderCacheInfo();
    }
  }
  if (area === 'sync') {
    if (changes[SYNC.PROJECTS]) {
      state.projects = changes[SYNC.PROJECTS].newValue ?? [];
      renderProjects();
    }
    if (changes[SYNC.PREFS]) {
      state.prefs = { ...DEFAULT_PREFS, ...(changes[SYNC.PREFS].newValue ?? {}) };
      renderPreferences();
    }
  }
}

function renderAll() {
  renderAccount();
  renderProjects();
  renderPreferences();
  renderCacheInfo();
}

// ---------------------------------------------------------------------------
// Account
// ---------------------------------------------------------------------------

function bindAccount() {
  const input = $('token-input');
  const toggle = $('toggle-token');

  toggle.addEventListener('click', () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    toggle.textContent = show ? 'Hide' : 'Show';
    toggle.setAttribute('aria-pressed', String(show));
    input.focus();
  });

  $('token-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const status = $('token-status');
    const token = input.value.trim();
    if (!token) {
      setStatus(status, 'Paste your token first.', 'error');
      input.setAttribute('aria-invalid', 'true');
      input.focus();
      return;
    }
    input.removeAttribute('aria-invalid');
    const button = $('save-token');
    setBusy(button, true, 'Testing…');
    setStatus(status, 'Checking the token with GitHub…', 'info');
    const result = await sendMessage({ type: 'saveToken', token });
    setBusy(button, false);

    if (result?.error) {
      input.setAttribute('aria-invalid', 'true');
      showError(status, result.error);
      return;
    }
    input.value = '';
    input.type = 'password';
    toggle.textContent = 'Show';
    toggle.setAttribute('aria-pressed', 'false');
    state.replacingToken = false;
    state.account = result.account;
    renderAccount();
    setStatus(status, `Connected as @${result.account.login}.`, 'ok');
    if (state.projects.length === 0) $('project-url').focus();
  });

  $('replace-token').addEventListener('click', () => {
    state.replacingToken = true;
    renderAccount();
    input.focus();
  });
  $('cancel-token').addEventListener('click', () => {
    state.replacingToken = false;
    input.value = '';
    setStatus($('token-status'), '');
    renderAccount();
  });

  confirmable($('disconnect'), 'Click again to disconnect', async () => {
    const result = await sendMessage({ type: 'disconnect' });
    if (result?.error) {
      showError($('token-status'), result.error);
      return;
    }
    state.account = null;
    state.cache = null;
    renderAll();
    setStatus($('token-status'), 'Disconnected. The token and all cached tasks were removed from this browser.', 'ok');
  });
}

function renderAccount() {
  const { account } = state;
  const connected = Boolean(account);
  const authError = state.cache?.authError;
  $('connected').hidden = !connected;
  $('token-form').hidden = connected && !state.replacingToken;
  $('cancel-token').hidden = !(connected && state.replacingToken);

  const pill = $('account-pill');
  pill.className = `pill ${connected ? (authError ? 'pill--error' : 'pill--ok') : ''}`;
  pill.textContent = connected ? (authError ? 'Needs reconnect' : 'Connected') : 'Not connected';

  const warning = $('account-warning');
  warning.hidden = true;
  if (!connected) return;

  $('connected-login').textContent = `@${account.login}`;
  const avatar = $('connected-avatar');
  if (/^https:\/\/avatars\.githubusercontent\.com\//.test(account.avatarUrl ?? '')) {
    avatar.src = account.avatarUrl;
    avatar.hidden = false;
  } else {
    avatar.hidden = true;
  }
  const kind = account.tokenType === 'fine-grained' ? 'Fine-grained token' : 'Classic token';
  const scopes = account.scopes?.length ? ` · scopes: ${account.scopes.join(', ')}` : '';
  $('connected-detail').textContent = `${account.name ? `${account.name} · ` : ''}${kind}${scopes}`;

  if (authError) {
    warning.textContent = `${authError.message} Paste a new token to reconnect. Your cached tasks are still shown in the popup (read-only).`;
    warning.className = 'notice notice--error';
    warning.hidden = false;
    $('token-form').hidden = false;
  } else if (account.warning) {
    warning.textContent = account.warning;
    warning.className = 'notice notice--warn';
    warning.hidden = false;
  }
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

function bindProjects() {
  const input = $('project-url');
  const status = $('add-status');

  // Instant feedback while typing; the API check happens on submit.
  input.addEventListener('input', () => {
    input.removeAttribute('aria-invalid');
    const text = input.value.trim();
    if (!text) return setStatus(status, '');
    const parsed = parseProjectUrl(text);
    if (!parsed.ok) return setStatus(status, parsed.error, 'info');
    setStatus(status, describeParsed(parsed.value), 'info');
  });

  $('add-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const parsed = parseProjectUrl(input.value);
    if (!parsed.ok) {
      input.setAttribute('aria-invalid', 'true');
      return setStatus(status, parsed.error, 'error');
    }
    if (!state.account) {
      return setStatus(status, 'Connect your GitHub account first (Account section above).', 'error');
    }
    const key = projectKey(parsed.value);
    if (state.projects.some((p) => p.key === key)) {
      return setStatus(status, 'This project is already in your list.', 'error');
    }
    if (state.projects.length >= MAX_PROJECTS) {
      return setStatus(status, `You can add up to ${MAX_PROJECTS} projects.`, 'error');
    }

    const button = $('add-btn');
    setBusy(button, true, 'Checking…');
    setStatus(status, 'Loading the project from GitHub…', 'info');
    const result = await sendMessage({ type: 'validateProject', url: input.value });
    setBusy(button, false);

    if (result?.error) {
      input.setAttribute('aria-invalid', 'true');
      showError(status, result.error);
      return;
    }
    const { project, statusFields, defaultStatusFieldId } = result;
    const field = statusFields.find((f) => f.id === defaultStatusFieldId) ?? null;
    state.fieldsByKey.set(project.key, statusFields);
    const config = {
      key: project.key,
      ownerType: project.ownerType,
      owner: project.owner,
      number: project.number,
      view: project.view,
      viewName: project.viewName,
      id: project.id,
      title: project.title,
      url: project.url,
      itemCount: project.itemCount,
      nickname: '',
      statusFieldId: field?.id ?? null,
      statusFieldName: field?.name ?? null,
    };
    // Re-read before writing, in case the worker updated the list meanwhile.
    const latest = await readProjects();
    if (latest.some((p) => p.key === config.key)) return setStatus(status, 'This project is already in your list.', 'error');
    const saved = await saveProjects([...latest, config]);
    if (!saved) return;

    input.value = '';
    const items = project.itemCount != null ? ` · ${project.itemCount} item${project.itemCount === 1 ? '' : 's'}` : '';
    const closed = project.closed ? ' (this project is closed on GitHub)' : '';
    const noField = field ? '' : ' It has no single-select field yet, so status changes are off.';
    setStatus(status, `Added “${project.title}”${items}${closed}.${noField}`, 'ok');
  });

  $('project-list').addEventListener('click', onProjectListClick);
  $('project-list').addEventListener('change', onProjectListChange);
  $('project-list').addEventListener('input', onProjectListInput);
}

function describeParsed({ ownerType, owner, number, view }) {
  const who = ownerType === 'orgs' ? `organization ${owner}` : `user ${owner}`;
  return `Project #${number} of ${who}${view ? `, view ${view}` : ''}. Press Enter to add it.`;
}

function renderProjects() {
  const list = $('project-list');
  const focus = captureFocus(list);
  $('projects-pill').textContent = String(state.projects.length);
  $('projects-empty').hidden = state.projects.length > 0;
  list.replaceChildren(...state.projects.map((p, i) => renderProject(p, i)));
  restoreFocus(list, focus);
}

function renderProject(p, index) {
  const entry = state.cache?.projects?.[p.key];
  const fields = entry?.meta?.singleSelectFields ?? state.fieldsByKey.get(p.key) ?? null;
  if (!fields && state.account) loadFields(p);

  const li = el('li', { class: entry?.error ? 'project project--error' : 'project', 'data-key': p.key });

  // Reorder
  const reorder = el('div', { class: 'reorder' });
  const up = el('button', { type: 'button', 'data-action': 'up', 'aria-label': `Move ${projectLabel(p)} up`, title: 'Move up' }, '↑');
  up.disabled = index === 0;
  const down = el('button', { type: 'button', 'data-action': 'down', 'aria-label': `Move ${projectLabel(p)} down`, title: 'Move down' }, '↓');
  down.disabled = index === state.projects.length - 1;
  reorder.append(up, down);

  // Body
  const body = el('div');
  const head = el('div', { class: 'project-head' });
  const url = isGitHubUrl(p.url) ? p.url : `https://github.com/${p.ownerType}/${p.owner}/projects/${p.number}`;
  head.append(el('a', { class: 'project-title', href: url, target: '_blank', rel: 'noopener noreferrer' }, p.title || `${p.owner} #${p.number}`));
  if (p.view) {
    head.append(el('span', { class: 'view-chip', title: 'Saved view (its filters are not applied)' }, `View: ${p.viewName ?? `#${p.view}`}`));
  }
  const remove = el('button', { type: 'button', class: 'btn btn--small btn--danger', 'data-action': 'remove' }, 'Remove');
  head.append(remove);

  const meta = [];
  meta.push(`${p.ownerType === 'orgs' ? 'Organization' : 'User'} ${p.owner} · #${p.number}`);
  const itemCount = entry?.meta?.itemCount ?? p.itemCount;
  if (itemCount != null) meta.push(`${itemCount} item${itemCount === 1 ? '' : 's'}`);
  if (entry?.tasks && !entry.error) meta.push(`${entry.tasks.length} assigned to you`);
  if (entry?.fetchedAt) meta.push(`checked ${timeAgo(entry.fetchedAt)}`);

  // Nickname + status field
  const grid = el('div', { class: 'project-fields' });
  const nickId = `nick-${cssId(p.key)}`;
  const fieldId = `field-${cssId(p.key)}`;
  const nickBox = el('div');
  nickBox.append(
    el('label', { for: nickId }, 'Nickname'),
    el('input', { type: 'text', id: nickId, 'data-role': 'nickname', placeholder: p.title || 'Shown in the popup', maxlength: '40', autocomplete: 'off' }),
  );
  nickBox.querySelector('input').value = p.nickname ?? '';

  const fieldBox = el('div');
  const select = el('select', { id: fieldId, 'data-role': 'status-field' });
  if (!fields) {
    select.append(el('option', { value: '' }, state.account ? 'Loading fields…' : 'Connect to load fields'));
    select.disabled = true;
  } else if (fields.length === 0) {
    select.append(el('option', { value: '' }, 'No single-select fields'));
    select.disabled = true;
  } else {
    for (const f of fields) select.append(el('option', { value: f.id }, f.name));
    const current = fields.find((f) => f.id === p.statusFieldId) ?? fields.find((f) => f.name === p.statusFieldName);
    select.value = current?.id ?? fields[0].id;
  }
  fieldBox.append(el('label', { for: fieldId }, 'Status field'), select);
  const selected = fields?.find((f) => f.id === select.value);
  if (selected) {
    fieldBox.append(
      el('p', { class: 'columns', title: 'Column order on the board' }, selected.options.map((o) => o.name).join(' → ') || 'This field has no options.'),
    );
  }
  grid.append(nickBox, fieldBox);

  body.append(head, el('p', { class: 'project-meta' }, meta.join(' · ')), grid);
  if (entry?.error) body.append(projectError(entry.error));

  li.append(reorder, body);
  return li;
}

function projectError(error) {
  const box = el('p', { class: 'project-error', role: 'alert' });
  box.append(el('strong', {}, 'Last refresh failed: '), error.message);
  if (error.kind === 'sso') {
    box.append(' ', el('a', { href: TOKENS_PAGE_URL, target: '_blank', rel: 'noopener noreferrer' }, 'Open your tokens page'));
  }
  return box;
}

/** Fetches the single-select fields of a saved project that isn't cached yet. */
async function loadFields(p) {
  if (state.loadingFields.has(p.key)) return;
  state.loadingFields.add(p.key);
  const result = await sendMessage({ type: 'validateProject', url: p.url ?? `https://github.com/${p.ownerType}/${p.owner}/projects/${p.number}` });
  if (result?.statusFields) {
    state.fieldsByKey.set(p.key, result.statusFields);
    renderProjects();
  }
  // On error, leave it in the set: the refresh error is shown on the card and
  // we don't want to retry on every re-render.
}

async function onProjectListClick(e) {
  const button = e.target.closest('[data-action]');
  if (!button) return;
  const key = button.closest('[data-key]').dataset.key;
  const list = await readProjects();
  const index = list.findIndex((p) => p.key === key);
  if (index < 0) return;

  if (button.dataset.action === 'up' || button.dataset.action === 'down') {
    const target = index + (button.dataset.action === 'up' ? -1 : 1);
    if (target < 0 || target >= list.length) return;
    [list[index], list[target]] = [list[target], list[index]];
    await saveProjects(list);
    // Keep focus on the same arrow after the list re-renders.
    const moved = $('project-list').querySelector(`[data-key="${CSS.escape(key)}"] [data-action="${button.dataset.action}"]`);
    (moved && !moved.disabled ? moved : $('project-list').querySelector(`[data-key="${CSS.escape(key)}"] button:not(:disabled)`))?.focus();
  } else if (button.dataset.action === 'remove') {
    if (!button.classList.contains('confirming')) {
      armConfirm(button, 'Click again to remove');
      return;
    }
    const [removed] = list.splice(index, 1);
    if (await saveProjects(list)) setStatus($('add-status'), `Removed “${projectLabel(removed)}”.`, 'ok');
  }
}

async function onProjectListChange(e) {
  const select = e.target.closest('[data-role="status-field"]');
  if (!select) return;
  const key = select.closest('[data-key]').dataset.key;
  const fields = state.cache?.projects?.[key]?.meta?.singleSelectFields ?? state.fieldsByKey.get(key) ?? [];
  const field = fields.find((f) => f.id === select.value);
  if (!field) return;
  await updateProject(key, { statusFieldId: field.id, statusFieldName: field.name });
  flashSaved();
}

const nicknameTimers = new Map();
function onProjectListInput(e) {
  const input = e.target.closest('[data-role="nickname"]');
  if (!input) return;
  const key = input.closest('[data-key]').dataset.key;
  clearTimeout(nicknameTimers.get(key));
  nicknameTimers.set(
    key,
    setTimeout(async () => {
      await updateProject(key, { nickname: input.value.trim() });
      flashSaved();
    }, NICKNAME_SAVE_DELAY_MS),
  );
}

async function updateProject(key, patch) {
  const list = await readProjects();
  const p = list.find((x) => x.key === key);
  if (!p) return;
  Object.assign(p, patch);
  await saveProjects(list);
}

async function readProjects() {
  try {
    const { [SYNC.PROJECTS]: list } = await chrome.storage.sync.get(SYNC.PROJECTS);
    return Array.isArray(list) ? list : [];
  } catch {
    return [...state.projects];
  }
}

async function saveProjects(list) {
  try {
    await chrome.storage.sync.set({ [SYNC.PROJECTS]: list });
    state.projects = list;
    renderProjects();
    return true;
  } catch (err) {
    const quota = /quota/i.test(err?.message ?? '');
    setStatus($('add-status'), quota ? 'Chrome sync storage is full. Remove a project and try again.' : 'Could not save the project list.', 'error');
    return false;
  }
}

// ---------------------------------------------------------------------------
// Preferences
// ---------------------------------------------------------------------------

function bindPreferences() {
  $('pref-refresh').addEventListener('change', (e) => savePrefs({ refreshMinutes: Number(e.target.value) }));
  $('pref-badge').addEventListener('change', (e) => savePrefs({ badgeMode: e.target.value }));
  $('pref-badge-status').addEventListener('change', (e) => savePrefs({ badgeStatus: e.target.value }));
  $('pref-hide-done').addEventListener('change', (e) => savePrefs({ hideDone: e.target.checked }));
  $('pref-show-closed').addEventListener('change', (e) => savePrefs({ showClosed: e.target.checked }));
  $('pref-notify').addEventListener('change', onNotifyToggle);
}

/**
 * "notifications" is an optional permission: we ask for it only when the user
 * turns the feature on (this handler runs inside the click, which Chrome
 * requires), and give it back when they turn it off.
 */
async function onNotifyToggle(e) {
  const box = e.target;
  if (box.checked) {
    let granted = false;
    try {
      granted = await chrome.permissions.request({ permissions: ['notifications'] });
    } catch {
      granted = false;
    }
    if (!granted) {
      box.checked = false;
      setStatus($('prefs-status'), 'Notifications permission was not granted.', 'error');
      return;
    }
    await savePrefs({ notifyNew: true });
  } else {
    await savePrefs({ notifyNew: false });
    chrome.permissions.remove({ permissions: ['notifications'] }).catch(() => {});
  }
}

async function savePrefs(patch) {
  state.prefs = { ...state.prefs, ...patch };
  try {
    await chrome.storage.sync.set({ [SYNC.PREFS]: state.prefs });
    renderPreferences();
    flashSaved();
  } catch {
    setStatus($('prefs-status'), 'Could not save. Try again.', 'error');
  }
}

async function renderPreferences() {
  const { prefs } = state;
  $('pref-refresh').value = String(prefs.refreshMinutes);
  $('pref-badge').value = prefs.badgeMode;
  $('pref-hide-done').checked = prefs.hideDone;
  $('pref-show-closed').checked = prefs.showClosed;
  renderBadgeStatusOptions();

  // The permission can be revoked from chrome://extensions; reflect that.
  let notifyAllowed = false;
  try {
    notifyAllowed = await chrome.permissions.contains({ permissions: ['notifications'] });
  } catch {
    notifyAllowed = false;
  }
  $('pref-notify').checked = prefs.notifyNew && notifyAllowed;
}

/** Status names from all cached projects, in board order, for the badge picker. */
function renderBadgeStatusOptions() {
  const select = $('pref-badge-status');
  select.hidden = state.prefs.badgeMode !== 'status';
  const names = [];
  const seen = new Set();
  for (const p of state.projects) {
    for (const o of state.cache?.projects?.[p.key]?.meta?.statusField?.options ?? []) {
      if (!seen.has(o.name.toLowerCase())) {
        seen.add(o.name.toLowerCase());
        names.push(o.name);
      }
    }
  }
  const current = state.prefs.badgeStatus;
  if (current && !seen.has(current.toLowerCase())) names.unshift(current);
  select.replaceChildren(...names.filter((n) => !isDoneStatus(n) || n === current).map((n) => el('option', { value: n }, n)));
  select.value = current;
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

function bindData() {
  $('refresh-now').addEventListener('click', async (e) => {
    const button = e.currentTarget;
    if (!state.account) return setStatus($('data-status'), 'Connect your GitHub account first.', 'error');
    setBusy(button, true, 'Refreshing…');
    const result = await sendMessage({ type: 'refresh', force: true });
    setBusy(button, false);
    if (result?.error) showError($('data-status'), result.error);
    else setStatus($('data-status'), 'Refreshed.', 'ok');
  });

  $('clear-cache').addEventListener('click', async () => {
    const result = await sendMessage({ type: 'clearCache' });
    if (result?.error) return showError($('data-status'), result.error);
    state.cache = null;
    renderCacheInfo();
    renderProjects();
    setStatus($('data-status'), 'Cache cleared. Tasks will load again the next time you open the popup.', 'ok');
  });
}

function renderCacheInfo() {
  const cache = state.cache;
  const entries = Object.values(cache?.projects ?? {});
  const tasks = entries.reduce((n, e) => n + (e.tasks?.length ?? 0), 0);
  $('cache-info').textContent = cache?.fetchedAt
    ? `${tasks} cached task${tasks === 1 ? '' : 's'} from ${entries.length} project${entries.length === 1 ? '' : 's'}, updated ${timeAgo(cache.fetchedAt)}. Stored only in this browser.`
    : 'No cached tasks.';
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function el(tag, attrs = {}, text) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value != null) node.setAttribute(name, value);
  }
  if (text != null) node.textContent = text;
  return node;
}

function setStatus(node, text, kind = 'info') {
  node.textContent = text;
  node.className = node.className.replace(/\bstatus--\w+/g, '').trim();
  if (text) node.classList.add(`status--${kind}`);
}

/** Shows an API error, with a direct link where the fix lives on GitHub. */
function showError(node, error) {
  setStatus(node, error.message, 'error');
  if (error.kind === 'sso' || error.kind === 'scopes' || error.kind === 'unauthorized') {
    const href = error.kind === 'sso' ? TOKENS_PAGE_URL : TOKEN_URL;
    const label = error.kind === 'sso' ? 'Open your tokens page' : 'Create a new token';
    node.append(' ', el('a', { href, target: '_blank', rel: 'noopener noreferrer' }, label));
  }
}

function setBusy(button, busy, label) {
  if (busy) {
    button.dataset.label = button.textContent;
    button.textContent = label;
  } else if (button.dataset.label) {
    button.textContent = button.dataset.label;
  }
  button.disabled = busy;
  button.classList.toggle('busy', busy);
}

let savedTimer = 0;
function flashSaved() {
  const node = $('prefs-status');
  setStatus(node, 'Saved', 'ok');
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => setStatus(node, ''), SAVED_FLASH_MS);
}

/** Two-step button for destructive actions (no blocking confirm() dialog). */
function confirmable(button, confirmLabel, action) {
  button.addEventListener('click', async () => {
    if (!button.classList.contains('confirming')) {
      armConfirm(button, confirmLabel);
      return;
    }
    disarm(button);
    await action();
  });
}

function armConfirm(button, label) {
  button.dataset.original = button.textContent;
  button.textContent = label;
  button.classList.add('confirming');
  button._timer = setTimeout(() => disarm(button), CONFIRM_MS);
}

function disarm(button) {
  clearTimeout(button._timer);
  if (button.dataset.original) button.textContent = button.dataset.original;
  button.classList.remove('confirming');
}

function captureFocus(container) {
  const active = document.activeElement;
  if (!container.contains(active)) return null;
  const card = active.closest('[data-key]');
  if (!card) return null;
  const selector = active.dataset.role ? `[data-role="${active.dataset.role}"]` : active.dataset.action ? `[data-action="${active.dataset.action}"]` : null;
  const typing = active.dataset.role === 'nickname';
  return {
    key: card.dataset.key,
    selector,
    value: typing ? active.value : null, // keep characters typed after the last save
    start: typing ? active.selectionStart : null,
    end: typing ? active.selectionEnd : null,
  };
}

function restoreFocus(container, snap) {
  if (!snap?.selector) return;
  const target = container.querySelector(`[data-key="${CSS.escape(snap.key)}"] ${snap.selector}`);
  if (!target || target.disabled) return;
  if (snap.value != null) target.value = snap.value;
  target.focus();
  if (typeof snap.start === 'number' && target.setSelectionRange) target.setSelectionRange(snap.start, snap.end);
}

function cssId(text) {
  return text.replace(/[^a-z0-9_-]/gi, '_');
}
