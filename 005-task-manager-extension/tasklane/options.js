// Tasklane: options page (accounts, sources, preferences, data).
//
// The page never reads credentials back. It hands new ones to the service
// worker, which validates and stores them. Source and preference changes are
// written to chrome.storage.sync; the worker and the popup react through
// chrome.storage.onChanged, so nothing needs a reload.

import { PROVIDER_IDS, getProvider, detectProvider } from './providers/index.js';
import { toPlainError } from './providers/common.js';
import { TOKEN_URL, FINE_GRAINED_TOKEN_URL, TOKENS_PAGE_URL } from './providers/github.js';
import { API_TOKEN_URL } from './providers/jira.js';
import { INTEGRATIONS_URL } from './providers/notion.js';
import { LOCAL, SYNC, DEFAULT_PREFS, sendMessage, isTaskUrl, timeAgo, projectLabel, isDoneStatus, initials } from './shared.js';

const CONFIRM_MS = 3_000;
const SAVED_FLASH_MS = 1_800;
const NICKNAME_SAVE_DELAY_MS = 400;
const MAX_PROJECTS = 20; // keeps the source list well inside the storage.sync item quota

const state = {
  accounts: {}, // { [provider]: account }
  projects: [],
  prefs: { ...DEFAULT_PREFS },
  cache: null,
  replacing: new Set(), // providers whose "Replace token" form is open
  // Source metadata from "validateSource", used until the cache has it.
  metaByKey: new Map(),
  loadingMeta: new Set(),
  people: null, // Notion people for "which user are you", once loaded
  loadingPeople: false,
};

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

init().catch(() => setStatus($('github-status'), 'Could not load settings. Reload this page.', 'error'));

async function init() {
  $('classic-token-link').href = TOKEN_URL;
  $('fine-token-link').href = FINE_GRAINED_TOKEN_URL;
  $('tokens-page-link').href = TOKENS_PAGE_URL;
  $('jira-token-link').href = API_TOKEN_URL;
  $('notion-integrations-link').href = INTEGRATIONS_URL;
  $('version').textContent = `v${chrome.runtime.getManifest().version}`;
  for (const node of document.querySelectorAll('[data-icon]')) {
    const provider = getProvider(node.dataset.icon);
    if (provider) node.append(providerIcon(provider));
  }

  const [local, sync] = await Promise.all([
    chrome.storage.local.get([LOCAL.ACCOUNT, LOCAL.CACHE]),
    chrome.storage.sync.get([SYNC.PREFS, SYNC.PROJECTS]),
  ]);
  state.accounts = local[LOCAL.ACCOUNT] ?? {};
  state.cache = local[LOCAL.CACHE] ?? null;
  state.prefs = { ...DEFAULT_PREFS, ...(sync[SYNC.PREFS] ?? {}) };
  state.projects = Array.isArray(sync[SYNC.PROJECTS]) ? sync[SYNC.PROJECTS] : [];

  for (const id of PROVIDER_IDS) bindAccount(id);
  bindNotionMe();
  bindProjects();
  bindPreferences();
  bindData();
  renderAll();
  chrome.storage.onChanged.addListener(onStorageChanged);

  // Opened from the popup with #account-<provider> / #projects: focus the right input.
  const hash = location.hash.slice(1);
  const hashProvider = hash.startsWith('account-') ? hash.slice('account-'.length) : null;
  if (getProvider(hashProvider)) {
    $(`account-${hashProvider}`).scrollIntoView({ block: 'start' });
    if (!state.accounts[hashProvider]) $(`${hashProvider}-form`).querySelector('input')?.focus();
    else if (hashProvider === 'notion' && !state.accounts.notion.me) $('notion-me-search').focus();
  }
  if (hash === 'projects' && isConnected()) $('project-url').focus();
}

function onStorageChanged(changes, area) {
  if (area === 'local') {
    if (changes[LOCAL.ACCOUNT]) {
      state.accounts = changes[LOCAL.ACCOUNT].newValue ?? {};
      renderAccounts();
    }
    if (changes[LOCAL.CACHE]) {
      state.cache = changes[LOCAL.CACHE].newValue ?? null;
      renderAccounts(); // shows the reconnect form when a token stops working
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
  renderAccounts();
  renderProjects();
  renderPreferences();
  renderCacheInfo();
}

function isConnected() {
  return Object.keys(state.accounts).length > 0;
}

// ---------------------------------------------------------------------------
// Accounts: one card per provider, same element ids with a provider prefix
// ---------------------------------------------------------------------------

function bindAccount(id) {
  const provider = getProvider(id);
  const form = $(`${id}-form`);
  const status = $(`${id}-status`);

  for (const toggle of form.querySelectorAll('[data-toggle]')) {
    toggle.addEventListener('click', () => {
      const input = $(toggle.dataset.toggle);
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      toggle.textContent = show ? 'Hide' : 'Show';
      toggle.setAttribute('aria-pressed', String(show));
      input.focus();
    });
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const inputs = [...form.querySelectorAll('input[name]')];
    for (const input of inputs) input.removeAttribute('aria-invalid');

    let creds;
    try {
      creds = provider.normalizeCredentials(Object.fromEntries(inputs.map((i) => [i.name, i.value])));
    } catch (err) {
      showError(status, toPlainError(err));
      const empty = inputs.find((i) => !i.value.trim()) ?? inputs[0];
      empty.setAttribute('aria-invalid', 'true');
      empty.focus();
      return;
    }

    // The host permission must be requested inside the click, before any
    // other await, or Chrome refuses. GitHub's host is a required permission.
    const origins = provider.origins(creds);
    if (origins.length > 0) {
      let granted = false;
      try {
        granted = await chrome.permissions.request({ origins });
      } catch {
        granted = false;
      }
      if (!granted) {
        const host = origins[0].replace(/^https:\/\/|\/\*$/g, '');
        setStatus(status, `Chrome did not grant access to ${host}. Tasklane needs it to talk to ${provider.label}. Click Test & save and choose Allow.`, 'error');
        return;
      }
    }

    const button = $(`${id}-save`);
    setBusy(button, true, 'Testing…');
    setStatus(status, `Checking with ${provider.label}…`, 'info');
    const result = await sendMessage({ type: 'connect', provider: id, credentials: creds });
    setBusy(button, false);

    if (result?.error) {
      // Don't leave a host permission behind for a connection that failed.
      if (origins.length > 0 && !state.accounts[id]) chrome.permissions.remove({ origins }).catch(() => {});
      for (const input of inputs) input.setAttribute('aria-invalid', 'true');
      showError(status, result.error);
      return;
    }
    // Clear the secrets (the inputs with a Show/Hide toggle); keep site and email.
    for (const toggle of form.querySelectorAll('[data-toggle]')) {
      $(toggle.dataset.toggle).value = '';
      $(toggle.dataset.toggle).type = 'password';
      toggle.textContent = 'Show';
      toggle.setAttribute('aria-pressed', 'false');
    }
    state.replacing.delete(id);
    state.accounts = { ...state.accounts, [id]: result.account };
    renderAccounts();
    setStatus(status, `Connected as ${result.account.name || result.account.login}.`, 'ok');
    if (id === 'notion' && !result.account.me) $('notion-me-search').focus();
    else if (state.projects.length === 0) $('project-url').focus();
  });

  $(`${id}-replace`).addEventListener('click', () => {
    state.replacing.add(id);
    renderAccount(id);
    form.querySelector('input[name]')?.focus();
  });
  $(`${id}-cancel`).addEventListener('click', () => {
    state.replacing.delete(id);
    for (const input of form.querySelectorAll('input[type="password"]')) input.value = '';
    setStatus(status, '');
    renderAccount(id);
  });

  confirmable($(`${id}-disconnect`), 'Click again to disconnect', async () => {
    const result = await sendMessage({ type: 'disconnect', provider: id });
    if (result?.error) {
      showError(status, result.error);
      return;
    }
    const { [id]: _removed, ...rest } = state.accounts;
    state.accounts = rest;
    if (id === 'notion') state.people = null;
    renderAll();
    const sources = result.removedSources
      ? ` and ${result.removedSources} source${result.removedSources === 1 ? '' : 's'} with their cached tasks`
      : '';
    setStatus(status, `Disconnected. The ${provider.label} credentials${sources} were removed from this browser.`, 'ok');
  });
}

function renderAccounts() {
  for (const id of PROVIDER_IDS) renderAccount(id);
  renderNotionMe();
}

function renderAccount(id) {
  const account = state.accounts[id];
  const providerState = state.cache?.providers?.[id];
  const problem = providerState?.authError ?? providerState?.permissionError ?? null;
  const connected = Boolean(account);
  const replacing = state.replacing.has(id);

  $(`${id}-connected`).hidden = !connected;
  $(`${id}-form`).hidden = connected && !replacing && !providerState?.authError;
  $(`${id}-cancel`).hidden = !(connected && replacing);
  $(`${id}-howto`).open = !connected;

  const pill = $(`${id}-pill`);
  pill.className = `pill ${connected ? (problem ? 'pill--error' : 'pill--ok') : ''}`;
  pill.textContent = connected ? (problem ? 'Needs attention' : 'Connected') : 'Not connected';

  const warning = $(`${id}-warning`);
  warning.hidden = true;
  if (!connected) return;

  $(`${id}-login`).textContent = id === 'github' ? `@${account.login}` : account.name || account.login;
  $(`${id}-detail`).textContent = accountDetail(id, account);
  const avatar = $(`${id}-avatar`);
  const hasAvatar = Boolean(avatar) && /^https:\/\/avatars\.githubusercontent\.com\//.test(account.avatarUrl ?? '');
  if (avatar) {
    avatar.hidden = !hasAvatar;
    if (hasAvatar) avatar.src = account.avatarUrl;
  }
  const initialsBox = $(`${id}-initials`);
  initialsBox.hidden = hasAvatar;
  initialsBox.textContent = initials(account.name || account.login);

  if (providerState?.authError) {
    warning.textContent = `${providerState.authError.message} Enter new credentials to reconnect. Your cached tasks are still shown in the popup (read-only).`;
    warning.className = 'notice notice--error';
    warning.hidden = false;
  } else if (providerState?.permissionError) {
    warning.replaceChildren(providerState.permissionError.message, ' ');
    const grant = el('button', { type: 'button', class: 'btn btn--small' }, 'Grant access');
    grant.addEventListener('click', () => {
      chrome.permissions.request({ origins: providerState.permissionError.origins }).catch(() => false);
    });
    warning.append(grant);
    warning.className = 'notice notice--error';
    warning.hidden = false;
  } else if (account.warning) {
    warning.textContent = account.warning;
    warning.className = 'notice notice--warn';
    warning.hidden = false;
  }
}

/** The second line of a connected account card. */
function accountDetail(id, account) {
  if (id === 'github') {
    const kind = account.tokenType === 'fine-grained' ? 'Fine-grained token' : 'Classic token';
    const scopes = account.scopes?.length ? ` · scopes: ${account.scopes.join(', ')}` : '';
    return `${account.name ? `${account.name} · ` : ''}${kind}${scopes}`;
  }
  if (id === 'jira') return `${account.login} · ${String(account.site ?? '').replace(/^https:\/\//, '')}`;
  const me = account.me ? `You are ${account.me.name || 'set'}` : 'Choose which Notion user you are below';
  return `Integration “${account.name}” · ${me}`;
}

// ---------------------------------------------------------------------------
// Notion: "which user are you"
// ---------------------------------------------------------------------------

function bindNotionMe() {
  $('notion-me-search').addEventListener('input', renderPeopleList);
  $('notion-me-search').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      $('notion-me-list').focus();
    }
  });
  $('notion-me-list').addEventListener('dblclick', saveNotionMe);
  $('notion-me-save').addEventListener('click', saveNotionMe);
  $('notion-me-reload').addEventListener('click', () => {
    state.people = null;
    loadPeople();
  });
}

function renderNotionMe() {
  const account = state.accounts.notion;
  const box = $('notion-me');
  box.hidden = !account || Boolean(state.cache?.providers?.notion?.authError);
  if (box.hidden) return;
  if (!state.people && !state.loadingPeople) loadPeople();
  renderPeopleList();
  if (account.me && !$('notion-me-status').textContent) {
    setStatus($('notion-me-status'), `You are ${account.me.name || 'set'}. Pick someone else and Save to change it.`, 'ok');
  }
}

async function loadPeople() {
  state.loadingPeople = true;
  setStatus($('notion-me-status'), 'Loading people from Notion…', 'info');
  const result = await sendMessage({ type: 'listNotionPeople' });
  state.loadingPeople = false;
  if (result?.error) {
    showError($('notion-me-status'), result.error);
    return;
  }
  state.people = result.people ?? [];
  setStatus(
    $('notion-me-status'),
    state.people.length === 0 ? 'No people found. Turn on “Read user information” for the integration, then Reload list.' : '',
    state.people.length === 0 ? 'error' : 'info',
  );
  renderPeopleList();
}

function renderPeopleList() {
  const select = $('notion-me-list');
  const words = $('notion-me-search').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const people = (state.people ?? []).filter((p) => {
    const text = `${p.name} ${p.email ?? ''}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
  const current = select.value || state.accounts.notion?.me?.id || '';
  select.replaceChildren(...people.map((p) => el('option', { value: p.id }, p.email && p.email !== p.name ? `${p.name} · ${p.email}` : p.name)));
  if (people.some((p) => p.id === current)) select.value = current;
}

async function saveNotionMe() {
  const select = $('notion-me-list');
  const person = state.people?.find((p) => p.id === select.value);
  if (!person) {
    setStatus($('notion-me-status'), 'Pick yourself in the list first.', 'error');
    select.focus();
    return;
  }
  const result = await sendMessage({ type: 'setNotionUser', user: { id: person.id, name: person.name } });
  if (result?.error) return showError($('notion-me-status'), result.error);
  state.accounts = { ...state.accounts, notion: result.account };
  renderAccount('notion');
  setStatus($('notion-me-status'), `Saved: you are ${person.name}. Your Notion tasks load now.`, 'ok');
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

function bindProjects() {
  const input = $('project-url');
  const status = $('add-status');

  // Instant feedback while typing; the API check happens on submit.
  input.addEventListener('input', () => {
    input.removeAttribute('aria-invalid');
    const text = input.value.trim();
    if (!text) return setStatus(status, '');
    const preview = previewSource(text);
    setStatus(status, preview.message, 'info');
  });

  $('add-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const preview = previewSource(input.value);
    if (!preview.descriptor) {
      input.setAttribute('aria-invalid', 'true');
      setStatus(status, preview.message, 'error');
      if (preview.notConnected) status.append(' ', sectionLink(`account-${preview.provider.id}`, `Connect ${preview.provider.label}`));
      return;
    }
    const { descriptor, provider } = preview;
    if (state.projects.some((p) => p.key === descriptor.key)) {
      return setStatus(status, 'This source is already in your list.', 'error');
    }
    if (state.projects.length >= MAX_PROJECTS) {
      return setStatus(status, `You can add up to ${MAX_PROJECTS} sources.`, 'error');
    }

    const button = $('add-btn');
    setBusy(button, true, 'Checking…');
    setStatus(status, `Loading it from ${provider.label}…`, 'info');
    const result = await sendMessage({ type: 'validateSource', url: input.value });
    setBusy(button, false);

    if (result?.error) {
      input.setAttribute('aria-invalid', 'true');
      showError(status, result.error);
      return;
    }
    const { source, meta } = result;
    state.metaByKey.set(source.key, meta);
    // Re-read before writing, in case the worker updated the list meanwhile.
    const latest = await readProjects();
    if (latest.some((p) => p.key === source.key)) return setStatus(status, 'This source is already in your list.', 'error');
    const saved = await saveProjects([...latest, source]);
    if (!saved) return;

    input.value = '';
    const items = meta.itemCount != null ? ` · ${meta.itemCount} item${meta.itemCount === 1 ? '' : 's'}` : '';
    const closed = meta.closed ? ' (this project is closed on GitHub)' : '';
    const noField = meta.statusField ? '' : ' It has no status field Tasklane can use yet, so status changes are off.';
    setStatus(status, `Added “${meta.title}”${items}${closed}.${noField}`, 'ok');
    if (provider.id === 'notion' && !state.accounts.notion?.me) {
      status.append(' Next: ', sectionLink('account-notion', 'choose which Notion user you are'), '.');
    }
  });

  $('project-list').addEventListener('click', onProjectListClick);
  $('project-list').addEventListener('change', onProjectListChange);
  $('project-list').addEventListener('input', onProjectListInput);
}

/**
 * Reads a pasted link without calling any API: which provider it belongs to,
 * whether it parses, and whether that provider is connected.
 * @returns {{ message: string, descriptor?: object, provider?: object, notConnected?: boolean }}
 */
function previewSource(text) {
  const id = detectProvider(text);
  if (!id) return { message: 'Paste a GitHub project, a Jira board or project, or a Notion database link.' };
  const provider = getProvider(id);
  let descriptor;
  try {
    descriptor = provider.parseSourceUrl(text);
  } catch (err) {
    return { message: toPlainError(err).message, provider };
  }
  if (!state.accounts[id]) {
    return { message: `That is a ${provider.label} link, but ${provider.label} isn't connected yet. Connect it in Accounts above.`, provider, notConnected: true };
  }
  return { message: `${provider.label}: ${provider.describeSource(descriptor)}. Press Enter to add it.`, descriptor, provider };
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
  const provider = getProvider(p.provider);
  const entry = state.cache?.projects?.[p.key];
  const meta = entry?.meta?.choices ? entry.meta : state.metaByKey.get(p.key) ?? null;
  if (!meta && provider && state.accounts[p.provider]) loadMeta(p, provider);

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
  if (provider) head.append(providerIcon(provider));
  const url = isTaskUrl(p.url) ? p.url : provider?.sourceUrl(p);
  head.append(el('a', { class: 'project-title', href: url, target: '_blank', rel: 'noopener noreferrer' }, projectLabel({ ...p, nickname: '' })));
  if (p.view) {
    head.append(el('span', { class: 'view-chip', title: 'Saved view (its filters are not applied)' }, `View: ${p.viewName ?? (typeof p.view === 'number' ? `#${p.view}` : 'saved')}`));
  }
  head.append(el('button', { type: 'button', class: 'btn btn--small btn--danger', 'data-action': 'remove' }, 'Remove'));

  const info = [];
  if (provider) info.push(`${provider.label} · ${provider.describeSource(p)}`);
  const itemCount = entry?.meta?.itemCount ?? p.itemCount;
  if (itemCount != null) info.push(`${itemCount} item${itemCount === 1 ? '' : 's'}`);
  if (entry?.tasks && !entry.error) info.push(`${entry.tasks.length} assigned to you`);
  if (entry?.fetchedAt) info.push(`checked ${timeAgo(entry.fetchedAt)}`);

  // Nickname + the provider's pickers (status field, board vs project, Notion properties…)
  const grid = el('div', { class: 'project-fields' });
  const nickId = `nick-${cssId(p.key)}`;
  const nickBox = el('div');
  nickBox.append(
    el('label', { for: nickId }, 'Nickname'),
    el('input', { type: 'text', id: nickId, 'data-role': 'nickname', placeholder: p.title || 'Shown in the popup', maxlength: '40', autocomplete: 'off' }),
  );
  nickBox.querySelector('input').value = p.nickname ?? '';
  grid.append(nickBox);

  if (meta?.choices) {
    for (const choice of meta.choices) grid.append(renderChoice(p, choice));
  } else {
    const box = el('div');
    const select = el('select', { id: `loading-${cssId(p.key)}`, disabled: '' });
    select.append(el('option', { value: '' }, state.accounts[p.provider] ? 'Loading settings…' : `Connect ${provider?.label ?? 'this provider'} to load settings`));
    box.append(el('label', { for: select.id }, 'Settings'), select);
    grid.append(box);
  }

  body.append(head, el('p', { class: 'project-meta' }, info.join(' · ')), grid);
  if (entry?.error) body.append(projectError(entry.error));

  li.append(reorder, body);
  return li;
}

/**
 * One provider-defined picker: a select bound to one setting of the saved
 * source, with an optional hint under it (column order, for example).
 */
function renderChoice(p, choice) {
  const box = el('div');
  const id = `${choice.setting}-${cssId(p.key)}`;
  const select = el('select', { id, 'data-setting': choice.setting });
  if (choice.options.length === 0 && !choice.none) {
    select.append(el('option', { value: '' }, choice.empty ?? 'Nothing to choose'));
    select.disabled = true;
  } else {
    if (choice.none) select.append(el('option', { value: '' }, choice.none));
    for (const o of choice.options) select.append(el('option', { value: o.value }, o.label));
    // The saved setting if it still exists, else the provider's default.
    const values = [...select.options].map((o) => o.value);
    select.value = [p[choice.setting], choice.value].find((v) => v != null && values.includes(v)) ?? values[0];
  }
  box.append(el('label', { for: id }, choice.label), select);
  const hint = choice.options.find((o) => o.value === select.value)?.hint;
  if (hint) box.append(el('p', { class: 'columns', title: 'Column order' }, hint));
  return box;
}

function projectError(error) {
  const box = el('p', { class: 'project-error', role: 'alert' });
  box.append(el('strong', {}, 'Last refresh failed: '), error.message);
  if (error.kind === 'sso') {
    box.append(' ', el('a', { href: TOKENS_PAGE_URL, target: '_blank', rel: 'noopener noreferrer' }, 'Open your tokens page'));
  } else if (error.section) {
    box.append(' ', sectionLink(error.section, 'Fix it'));
  }
  return box;
}

/** Loads the pickers of a saved source that isn't cached yet. */
async function loadMeta(p, provider) {
  if (state.loadingMeta.has(p.key)) return;
  state.loadingMeta.add(p.key);
  const result = await sendMessage({ type: 'validateSource', url: provider.sourceUrl(p) });
  if (result?.meta) {
    state.metaByKey.set(p.key, result.meta);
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
  const select = e.target.closest('select[data-setting]');
  if (!select) return;
  const key = select.closest('[data-key]').dataset.key;
  // The worker sees the changed setting and refreshes this source.
  await updateProject(key, { [select.dataset.setting]: select.value });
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
    setStatus($('add-status'), quota ? 'Chrome sync storage is full. Remove a source and try again.' : 'Could not save the source list.', 'error');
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

/** Status names from all cached sources, in board order, for the badge picker. */
function renderBadgeStatusOptions() {
  const select = $('pref-badge-status');
  select.hidden = state.prefs.badgeMode !== 'status';
  const names = [];
  const seen = new Set();
  for (const p of state.projects) {
    for (const o of state.cache?.projects?.[p.key]?.meta?.statusField?.options ?? []) {
      if (!seen.has(o.name.toLowerCase()) && !(o.done ?? isDoneStatus(o.name))) {
        seen.add(o.name.toLowerCase());
        names.push(o.name);
      }
    }
  }
  const current = state.prefs.badgeStatus;
  if (current && !seen.has(current.toLowerCase())) names.unshift(current);
  select.replaceChildren(...names.map((n) => el('option', { value: n }, n)));
  select.value = current;
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

function bindData() {
  $('refresh-now').addEventListener('click', async (e) => {
    const button = e.currentTarget;
    if (!isConnected()) return setStatus($('data-status'), 'Connect GitHub, Jira or Notion first (Accounts above).', 'error');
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
    ? `${tasks} cached task${tasks === 1 ? '' : 's'} from ${entries.length} source${entries.length === 1 ? '' : 's'}, updated ${timeAgo(cache.fetchedAt)}. Stored only in this browser.`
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

/** A provider's icon, parsed from the constant SVG string in its module (never API data). */
function providerIcon(provider) {
  const doc = new DOMParser().parseFromString(provider.icon, 'image/svg+xml');
  const svg = document.importNode(doc.documentElement, true);
  svg.setAttribute('class', 'provider-icon');
  svg.setAttribute('aria-hidden', 'true');
  return svg;
}

/** An in-page link to a section such as "account-notion" or "projects". */
function sectionLink(section, text) {
  const a = el('a', { href: `#${section}` }, text);
  a.addEventListener('click', (e) => {
    e.preventDefault();
    const target = $(section);
    target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    target?.querySelector('input:not([type="hidden"]), select')?.focus({ preventScroll: true });
  });
  return a;
}

function setStatus(node, text, kind = 'info') {
  node.textContent = text;
  node.className = node.className.replace(/\bstatus--\w+/g, '').trim();
  if (text) node.classList.add(`status--${kind}`);
}

/** Shows an API error, with a direct link where the fix lives. */
function showError(node, error) {
  setStatus(node, error.message, 'error');
  if (error.kind === 'sso' || error.kind === 'scopes') {
    const href = error.kind === 'sso' ? TOKENS_PAGE_URL : TOKEN_URL;
    const label = error.kind === 'sso' ? 'Open your tokens page' : 'Create a new token';
    node.append(' ', el('a', { href, target: '_blank', rel: 'noopener noreferrer' }, label));
  } else if (error.section) {
    node.append(' ', sectionLink(error.section, 'Go there'));
  } else if (error.kind === 'noPermission' && error.origins?.length) {
    const grant = el('button', { type: 'button', class: 'btn btn--small' }, 'Grant access');
    grant.addEventListener('click', () => chrome.permissions.request({ origins: error.origins }).catch(() => false));
    node.append(' ', grant);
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
  const selector = active.dataset.role
    ? `[data-role="${active.dataset.role}"]`
    : active.dataset.setting
      ? `[data-setting="${active.dataset.setting}"]`
      : active.dataset.action
        ? `[data-action="${active.dataset.action}"]`
        : null;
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
