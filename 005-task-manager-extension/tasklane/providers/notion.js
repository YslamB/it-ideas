// Tasklane: Notion provider (API version 2026-12-01).
//
// A Notion database holds one or more data sources. Schemas and queries live
// on the data source (/v1/data_sources/{id}); the database only lists them.
// Since 2026-12-01 a query returns only the title property unless the
// properties are named in `filter_properties`, so every query names them.
//
// An internal integration's /v1/users/me is the bot, not the person, so the
// user picks "which Notion user are you" once (account.me).
//
// No chrome.* calls; the service worker is the only caller.

import {
  ErrorKind,
  TasklaneError,
  MAX_ITEMS,
  createLimiter,
  requestJson,
  rateLimitError,
  parseRetryAfter,
  apiMessage,
  toOptionColor,
} from './common.js';

export const id = 'notion';
export const label = 'Notion';
export const icon =
  '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="1.75" y="1.75" width="12.5" height="12.5" rx="2.25" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M5.5 11V5l5 6V5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

export const API_BASE = 'https://api.notion.com/v1';
export const NOTION_VERSION = '2026-12-01'; // The one place the API version is set.
export const INTEGRATIONS_URL = 'https://www.notion.so/profile/integrations';
export const CONCURRENCY = 2; // Sources loaded at once during a refresh.
export const PAGE_SIZE = 100; // Notion's maximum.
const MAX_PAGES = Math.ceil(MAX_ITEMS / PAGE_SIZE);

// Notion allows about three requests per second per integration.
const limiter = createLimiter({ concurrency: 3, minIntervalMs: 340 });

const HEX32_RE = /^[0-9a-f]{32}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOST_RE = /^((www\.|app\.)?notion\.(so|com)|[a-z0-9-]+\.notion\.site)$/i;
const URL_EXAMPLE = 'https://www.notion.so/<workspace>/<title>-<id>?v=<view>';
const ASSIGNEE_NAMES = ['assignee', 'assignees', 'owner', 'person'];
const DONE_GROUP_RE = /complete|done/i;

// ---------------------------------------------------------------------------
// Ids, credentials and URL parsing
// ---------------------------------------------------------------------------

/** "1a2b…" (32 hex) or a dashed UUID → 32 lowercase hex, else null. */
export function normalizeId(text) {
  const s = String(text ?? '').trim();
  if (HEX32_RE.test(s)) return s.toLowerCase();
  if (UUID_RE.test(s)) return s.replace(/-/g, '').toLowerCase();
  return null;
}

/** 32 hex → 8-4-4-4-12, the form the API returns. */
export function dashedId(hex) {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Checks the shape of an internal integration secret before any request.
 * @returns {{ token: string }}
 */
export function normalizeCredentials(input) {
  const token = String(input?.token ?? '').trim();
  if (!token) throw new TasklaneError(ErrorKind.BAD_INPUT, 'Paste your Notion integration secret first.');
  if (!/^(ntn_|secret_)\S{20,}$/.test(token)) {
    throw new TasklaneError(
      ErrorKind.BAD_INPUT,
      "That doesn't look like a Notion integration secret. It starts with ntn_ (or secret_ for older integrations).",
    );
  }
  return { token };
}

/** True when the input is a Notion link or a bare database id. */
export function matchesInput(input) {
  const text = String(input ?? '').trim();
  return normalizeId(text) !== null || /^(https?:\/\/)?((www\.|app\.)?notion\.(so|com)|[a-z0-9-]+\.notion\.site)(\/|$|\?)/i.test(text);
}

/**
 * Parses a Notion database link (or a bare id) into a source descriptor.
 *
 * Accepts:
 *   https://www.notion.so/<workspace>/<title>-<32 hex>?v=<32 hex>
 *   https://www.notion.so/<32 hex>, https://<site>.notion.site/<title>-<32 hex>
 *   https://app.notion.com/p/<32 hex>?v=<32 hex>
 *   <32 hex> or a dashed UUID
 * The view id is saved, but its filters are not applied.
 *
 * @returns {{ provider: 'notion', key: string, databaseId: string, view: string|null }}
 * @throws {TasklaneError} BAD_INPUT that says what to paste instead
 */
export function parseSourceUrl(input) {
  const fail = (message) => {
    throw new TasklaneError(ErrorKind.BAD_INPUT, message);
  };
  let text = String(input ?? '').trim();
  if (!text) fail(`Paste a Notion database link, for example ${URL_EXAMPLE}`);

  const bare = normalizeId(text);
  if (bare) return descriptor(bare, null);

  if (!/^https?:\/\//i.test(text)) text = `https://${text}`;
  let url;
  try {
    url = new URL(text);
  } catch {
    fail(`That doesn't look like a link. Expected something like ${URL_EXAMPLE}`);
  }
  if (!HOST_RE.test(url.hostname)) fail('Only notion.so, notion.com and notion.site links are supported.');

  const last = decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() ?? '');
  const match = last.match(/([0-9a-f]{32})$/i) ?? last.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  if (!match) {
    fail('That Notion link has no database id. Open the database as a full page (••• → Open as full page) and copy its link.');
  }
  return descriptor(normalizeId(match[1]), normalizeId(url.searchParams.get('v')));
}

function descriptor(hex, view) {
  return { provider: id, key: `${id}:${hex}`, databaseId: dashedId(hex), view };
}

/** Link to a saved source, used to open it and to load it again. */
export function sourceUrl(config) {
  const hex = config.databaseId.replace(/-/g, '');
  return `https://www.notion.so/${hex}${config.view ? `?v=${config.view}` : ''}`;
}

/** One line about a saved source for the settings page. */
export function describeSource(config) {
  return config.dataSourceName ? `Notion database · ${config.dataSourceName}` : 'Notion database';
}

/** Requested from the user's click on "Connect Notion". */
export function origins() {
  return ['https://api.notion.com/*'];
}

/** The saved settings that change what a refresh loads. */
export function sourceSettings(config) {
  return {
    dataSourceId: config.dataSourceId ?? null,
    statusPropId: config.statusPropId ?? null,
    assigneePropId: config.assigneePropId ?? null,
    duePropId: config.duePropId ?? null,
    priorityPropId: config.priorityPropId ?? null,
    idPropId: config.idPropId ?? null,
  };
}

// ---------------------------------------------------------------------------
// Transport and error handling
// ---------------------------------------------------------------------------

function api(creds, path, { method = 'GET', body } = {}) {
  return requestJson({
    url: `${API_BASE}${path}`,
    method,
    body,
    headers: { Authorization: `Bearer ${creds.token}`, 'Notion-Version': NOTION_VERSION, Accept: 'application/json' },
    label: 'Notion',
    limiter,
    classify: classifyError,
  });
}

/**
 * Maps a failed Notion response ({ object: 'error', status, code, message })
 * to a TasklaneError.
 *
 * `object_not_found` almost always means the database exists but was never
 * shared with the integration, so that is what we say.
 */
export function classifyError(response, body) {
  const status = response.status;
  const code = String(body?.code ?? '');
  const message = apiMessage(body?.message);

  if (status === 401 || code === 'unauthorized') {
    return new TasklaneError(
      ErrorKind.UNAUTHORIZED,
      'Notion rejected the integration secret. It may have been regenerated or the integration removed. Copy the secret again and reconnect.',
    );
  }
  if (code === 'object_not_found' || status === 404) {
    return new TasklaneError(
      ErrorKind.NOT_SHARED,
      'Notion says this database is not shared with your integration. Open the database in Notion → ••• → Connections → add your integration, then try again.',
    );
  }
  if (code === 'restricted_resource' || status === 403) {
    return new TasklaneError(
      ErrorKind.FORBIDDEN,
      'The Notion integration is missing a capability. In its settings, turn on Read content, Update content and Read user information.',
    );
  }
  if (status === 429 || code === 'rate_limited') {
    const wait = parseRetryAfter(response.headers?.get?.('retry-after'));
    return rateLimitError('Notion', wait == null ? null : Date.now() + wait);
  }
  if (status === 400 && /is a page, not a database/i.test(message)) {
    return new TasklaneError(
      ErrorKind.BAD_INPUT,
      'That link is a page, not a database. Open the database itself (••• → Open as full page) and copy that link.',
    );
  }
  if (status === 409 || code === 'conflict_error') {
    return new TasklaneError(ErrorKind.SERVER, 'Notion had a conflict saving the change. Try again.');
  }
  if (status >= 500) {
    return new TasklaneError(ErrorKind.SERVER, `Notion had a problem (${status}). Try again in a minute.`);
  }
  return new TasklaneError(ErrorKind.BAD_INPUT, `Notion rejected the request: ${message || `status ${status}`}.`);
}

// ---------------------------------------------------------------------------
// Provider interface (see providers/index.js)
// ---------------------------------------------------------------------------

/**
 * Validates the secret. The account is the integration's bot user; the
 * person ("me") is chosen afterwards from fetchPeople.
 * @returns {Promise<{ id: string, login: string, name: string, avatarUrl: string, me: null }>}
 */
export async function fetchAccount(creds) {
  const bot = await api(creds, '/users/me');
  if (!bot?.id) throw new TasklaneError(ErrorKind.UNAUTHORIZED, 'Notion did not return the integration. Reconnect.');
  const workspace = bot.bot?.workspace_name ?? null;
  return {
    id: bot.id,
    login: workspace ?? bot.name ?? 'Notion',
    name: bot.name ?? 'Notion integration',
    workspace,
    avatarUrl: '', // Notion avatars live on many CDNs; the UI shows initials instead.
    me: null,
  };
}

/**
 * Lists the people in the workspace (bots left out), for "which Notion user
 * are you". Needs the integration's "Read user information" capability.
 * @returns {Promise<Array<{ id: string, name: string, email: string|null }>>}
 */
export async function fetchPeople(creds) {
  const people = [];
  let cursor = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const query = new URLSearchParams({ page_size: String(PAGE_SIZE) });
    if (cursor) query.set('start_cursor', cursor);
    const result = await api(creds, `/users?${query}`);
    for (const user of result?.results ?? []) {
      if (user?.type !== 'person') continue;
      const email = user.person?.email ?? null;
      people.push({ id: user.id, name: user.name || email || 'Unnamed user', email });
    }
    if (!result?.has_more || !result.next_cursor) break;
    cursor = result.next_cursor;
  }
  return people.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Loads the database, picks its data source and reads the schema. Missing
 * property settings get defaults (see resolveSettings).
 * @returns {Promise<{ meta: object, settings: object, rateLimit: null }>}
 */
export async function fetchSource(creds, config) {
  const database = await api(creds, `/databases/${config.databaseId}`);
  const dataSources = (database?.data_sources ?? []).filter((ds) => ds?.id).map((ds) => ({ id: ds.id, name: ds.name || 'Untitled' }));
  if (dataSources.length === 0) {
    throw new TasklaneError(ErrorKind.NOT_FOUND, 'This Notion database has no data source Tasklane can read.');
  }
  const dataSource = dataSources.find((ds) => ds.id === config.dataSourceId) ?? dataSources[0];
  const schema = await api(creds, `/data_sources/${dataSource.id}`);
  const properties = listProperties(schema?.properties);
  const settings = resolveSettings(properties, config);
  const prop = (pid) => properties.find((p) => p.id === pid) ?? null;
  const status = prop(settings.statusPropId);
  const priority = prop(settings.priorityPropId);
  const title = plainText(database.title) || plainText(schema?.title) || 'Untitled database';

  return {
    meta: {
      id: config.databaseId.replace(/-/g, ''),
      title,
      url: database.url || sourceUrl(config),
      dataSourceId: dataSource.id,
      props: {
        title: properties.find((p) => p.type === 'title') ?? null,
        assignee: prop(settings.assigneePropId),
        due: prop(settings.duePropId),
        priority: priority ? { id: priority.id, name: priority.name, options: selectOptions(priority) } : null,
        uniqueId: prop(settings.idPropId),
      },
      statusField: status
        ? { id: status.id, name: status.name, kind: status.type, options: statusOptions(status), clearable: status.type === 'select' }
        : null,
      choices: buildChoices(properties, settings, dataSources, dataSource.id),
    },
    settings: {
      ...settings,
      dataSourceId: dataSource.id,
      dataSourceName: dataSources.length > 1 ? dataSource.name : null,
      title,
      url: database.url || sourceUrl(config),
    },
    rateLimit: null,
  };
}

/**
 * Queries the data source for pages whose assignee property contains "me",
 * following start_cursor / has_more, up to 5,000 pages.
 * @returns {Promise<{ tasks: object[], hiddenCount: number, truncated: boolean, rateLimit: null }>}
 */
export async function fetchMyTasks(creds, { meta }, account) {
  const me = account?.me?.id;
  if (!me) {
    throw new TasklaneError(ErrorKind.SETUP, 'Choose which Notion user you are in Settings → Accounts → Notion.', {
      section: 'account-notion',
    });
  }
  if (!meta.props.assignee) {
    throw new TasklaneError(
      ErrorKind.SETUP,
      'This database has no Person property picked as the assignee. Pick one in Settings → Sources.',
      { section: 'projects' },
    );
  }

  const path = `/data_sources/${meta.dataSourceId}/query?${filterPropertiesQuery(meta)}`;
  const filter = peopleFilter(meta.props.assignee.id, me);
  const pages = [];
  let cursor = null;
  let truncated = true;
  for (let page = 0; page < MAX_PAGES; page++) {
    const body = { filter, page_size: PAGE_SIZE, ...(cursor ? { start_cursor: cursor } : {}) };
    const result = await api(creds, path, { method: 'POST', body });
    pages.push(...(result?.results ?? []));
    if (!result?.has_more || !result.next_cursor) {
      truncated = result?.request_status?.type === 'incomplete';
      break;
    }
    cursor = result.next_cursor;
  }
  const tasks = pages.map((p) => normalizePage(p, meta)).filter((task) => task && isAssignedTo(task, account));
  return { tasks, hiddenCount: 0, truncated, rateLimit: null };
}

/** Any option can be set directly. A select (not a status) can also be cleared. */
export async function getMoveTargets(creds, task, { meta }) {
  const field = meta.statusField;
  const targets = (field?.options ?? []).map((o) => ({ optionId: o.id, name: o.name, reachable: true }));
  if (field?.clearable) targets.push({ optionId: null, name: 'No status', reachable: true });
  return targets;
}

/**
 * Sets the page's status (or select) by option id, so renamed options keep
 * working.
 * @returns {Promise<{ status: { optionId, name, done }|null, updatedAt: string }>}
 */
export async function moveTask(creds, task, target, { meta }) {
  const field = meta.statusField;
  const option = target.optionId == null ? null : field?.options.find((o) => o.id === target.optionId);
  if (!field || (target.optionId != null && !option) || (!option && !field.clearable)) {
    throw new TasklaneError(ErrorKind.BAD_INPUT, 'That status no longer exists. Refresh and try again.');
  }
  const value = field.kind === 'status' ? { status: { id: option.id } } : { select: option ? { id: option.id } : null };
  const page = await api(creds, `/pages/${task.itemId}`, { method: 'PATCH', body: { properties: { [field.id]: value } } });
  return {
    status: option ? { optionId: option.id, name: option.name, done: option.done } : null,
    updatedAt: page?.last_edited_time ?? new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested)
// ---------------------------------------------------------------------------

/** Schema properties as a list, in the order Notion returns them. */
export function listProperties(properties) {
  return Object.entries(properties ?? {})
    .filter(([, p]) => p?.id && p.type)
    .map(([name, p]) => ({ ...p, name: p.name ?? name }));
}

/**
 * Resolves the property settings for a source: the saved choice if the
 * property still exists with the right type, else a default. An empty
 * string means the user chose "none" for an optional property.
 *
 *   status:   saved, else one named "Status", else the first `status` property
 *   assignee: saved, else the first named Assignee / Assignees / Owner / Person, else the first `people`
 *   due:      saved, else a `date` property whose name says due / deadline
 *   priority: saved, else a `select` property whose name says priority
 *   id:       saved, else the first `unique_id` property
 */
export function resolveSettings(properties, config = {}) {
  const ofType = (types) => properties.filter((p) => types.includes(p.type));
  const saved = (key, types) => {
    if (config[key] === '') return '';
    return ofType(types).find((p) => p.id === config[key])?.id ?? null;
  };
  const named = (names, types) => {
    for (const n of names) {
      const hit = ofType(types).find((p) => p.name.trim().toLowerCase() === n);
      if (hit) return hit.id;
    }
    return null;
  };
  const pick = (key, types, fallback) => {
    const value = saved(key, types);
    return value !== null ? value : fallback() ?? null;
  };
  return {
    statusPropId: pick('statusPropId', ['status', 'select'], () => named(['status'], ['status', 'select']) ?? ofType(['status'])[0]?.id),
    assigneePropId: pick('assigneePropId', ['people'], () => named(ASSIGNEE_NAMES, ['people']) ?? ofType(['people'])[0]?.id),
    duePropId: pick('duePropId', ['date'], () => ofType(['date']).find((p) => /due|deadline/i.test(p.name))?.id),
    priorityPropId: pick('priorityPropId', ['select'], () => ofType(['select']).find((p) => /priority|prio\b/i.test(p.name))?.id),
    idPropId: pick('idPropId', ['unique_id'], () => ofType(['unique_id'])[0]?.id),
  };
}

/**
 * Options of a status or select property, in Notion's order (= the board's
 * column order). For a status property, options in the "Complete" group are
 * done, which drives the "Hide Done" filter.
 */
export function statusOptions(prop) {
  if (prop.type === 'select') return selectOptions(prop);
  const groups = prop.status?.groups ?? [];
  const doneGroup = groups.find((g) => DONE_GROUP_RE.test(g.name ?? '')) ?? (groups.length >= 3 ? groups[groups.length - 1] : null);
  const doneIds = new Set(doneGroup?.option_ids ?? []);
  return (prop.status?.options ?? []).map((o) => ({ id: o.id, name: o.name, color: toOptionColor(o.color), done: doneIds.has(o.id) }));
}

function selectOptions(prop) {
  // No `done` flag: for a plain select the option name decides (isDoneStatus).
  return (prop.select?.options ?? []).map((o) => ({ id: o.id, name: o.name, color: toOptionColor(o.color) }));
}

/** The server-side "assigned to me" filter. */
export function peopleFilter(propertyId, userId) {
  return { property: propertyId, people: { contains: userId } };
}

/**
 * `filter_properties` query string: the properties a task needs. Without it
 * (API 2026-12-01) a query returns only the title.
 */
export function filterPropertiesQuery(meta) {
  const names = [meta.props.title, meta.statusField, meta.props.assignee, meta.props.due, meta.props.priority, meta.props.uniqueId]
    .filter(Boolean)
    .map((p) => p.name);
  const query = new URLSearchParams();
  for (const name of new Set(names)) query.append('filter_properties', name);
  return query.toString();
}

/** Converts a query result page into the shared task shape, or null to skip it. */
export function normalizePage(page, meta) {
  if (!page?.id || page.in_trash || page.archived || page.is_archived) return null;
  const values = new Map(Object.values(page.properties ?? {}).filter((v) => v?.id).map((v) => [v.id, v]));
  const value = (prop) => (prop ? values.get(prop.id) : undefined);
  const titleValue = value(meta.props.title) ?? Object.values(page.properties ?? {}).find((v) => v?.type === 'title');

  return {
    key: `${id}:${meta.id}:${page.id}`,
    provider: id,
    sourceId: meta.id,
    itemId: page.id,
    type: 'TASK',
    title: plainText(titleValue?.title) || 'Untitled',
    displayId: uniqueIdText(value(meta.props.uniqueId)?.unique_id),
    number: null,
    url: page.url,
    state: 'OPEN',
    stateReason: null,
    isDraft: false,
    repo: null,
    assignees: (value(meta.props.assignee)?.people ?? []).map((p) => p.id),
    labels: [],
    updatedAt: page.last_edited_time ?? null,
    status: statusValue(value(meta.statusField), meta.statusField),
    priority: priorityValue(value(meta.props.priority)?.select, meta.props.priority),
    dueDate: value(meta.props.due)?.date?.start?.slice(0, 10) ?? null,
    estimate: null,
    iteration: null,
  };
}

/** The filter already matched "me"; this keeps the semantics explicit and testable. */
export function isAssignedTo(task, account) {
  const me = account?.me?.id;
  return Boolean(me) && task.assignees.includes(me);
}

function statusValue(value, field) {
  const chosen = value?.status ?? value?.select;
  if (!chosen || !field) return null;
  const option =
    field.options.find((o) => o.id === chosen.id) ??
    field.options.find((o) => o.name.toLowerCase() === String(chosen.name ?? '').toLowerCase());
  if (!option) return null;
  return option.done === undefined
    ? { optionId: option.id, name: option.name }
    : { optionId: option.id, name: option.name, done: option.done };
}

function priorityValue(selected, field) {
  if (!selected || !field) return null;
  const rank = field.options.findIndex((o) => o.id === selected.id);
  return { name: selected.name, color: toOptionColor(selected.color), rank: rank < 0 ? 999 : rank };
}

function uniqueIdText(uid) {
  if (!uid || uid.number == null) return null;
  return uid.prefix ? `${uid.prefix}-${uid.number}` : String(uid.number);
}

function plainText(richText) {
  return (Array.isArray(richText) ? richText : []).map((t) => t?.plain_text ?? '').join('').trim();
}

function buildChoices(properties, settings, dataSources, dataSourceId) {
  const choice = (setting, labelText, types, { optional = false, hint } = {}) => ({
    setting,
    label: labelText,
    value: settings[setting] ?? '',
    empty: `No ${types.join(' or ')} property`,
    none: optional ? 'None' : null,
    options: properties
      .filter((p) => types.includes(p.type))
      .map((p) => ({ value: p.id, label: `${p.name} (${p.type})`, hint: hint?.(p) ?? null })),
  });
  const choices = [];
  if (dataSources.length > 1) {
    choices.push({
      setting: 'dataSourceId',
      label: 'Data source',
      value: dataSourceId,
      options: dataSources.map((ds) => ({ value: ds.id, label: ds.name })),
    });
  }
  choices.push(
    choice('statusPropId', 'Status property', ['status', 'select'], { hint: (p) => statusOptions(p).map((o) => o.name).join(' → ') }),
    choice('assigneePropId', 'Assignee property', ['people']),
    choice('duePropId', 'Due date', ['date'], { optional: true }),
    choice('priorityPropId', 'Priority', ['select'], { optional: true }),
    choice('idPropId', 'ID', ['unique_id'], { optional: true }),
  );
  return choices;
}
