// Tasklane: Jira Cloud provider (REST API v3 + Agile 1.0).
//
// Auth is the account email plus an API token, sent as HTTP Basic. Statuses
// can't be set directly in Jira: a move runs a workflow transition, so which
// columns a task can reach depends on the issue (see getMoveTargets).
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

export const id = 'jira';
export const label = 'Jira';
export const icon =
  '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M15.2 7.53 8.47.8 8 .33 2.93 5.4.8 7.53a.66.66 0 0 0 0 .94l4.63 4.63L8 15.67l5.07-5.07.08-.08 2.05-2.05a.66.66 0 0 0 0-.94ZM8 10.27 5.73 8 8 5.73 10.27 8 8 10.27Z"/></svg>';

export const API_TOKEN_URL = 'https://id.atlassian.com/manage-profile/security/api-tokens';
export const CONCURRENCY = 3; // Sources loaded at once during a refresh.
// "Hide Done" leaves resolved issues out on the server (statusCategory != Done),
// so changing it needs a refresh.
export const USES_PREFS = Object.freeze(['hideDone']);
export const PAGE_SIZE = 100;
const MAX_PAGES = Math.ceil(MAX_ITEMS / PAGE_SIZE);

// Only the fields the popup shows. Story points and sprint are added when the
// site has them (their ids differ per site, see findExtraFields).
export const TASK_FIELDS = Object.freeze(['summary', 'status', 'priority', 'duedate', 'labels', 'assignee', 'updated', 'issuetype']);
const SPRINT_FIELD_TYPE = 'com.pyxis.greenhopper.jira:gh-sprint';
const ESTIMATE_FIELD_RE = /^story points?( estimate)?$/i;

const CATEGORY_ORDER = { new: 0, indeterminate: 1, done: 2 };
const PRIORITY_ORDER = ['highest', 'blocker', 'critical', 'high', 'major', 'medium', 'low', 'minor', 'lowest', 'trivial'];

const SITE_HOST_RE = /^[a-z0-9][a-z0-9-]*\.atlassian\.net$/i;
const PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]{1,9}$/;
const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]{1,9}-\d+$/;
const URL_EXAMPLE = 'https://<site>.atlassian.net/jira/software/projects/<KEY>/boards/<id>';

// Jira Cloud allows bursts; a small cap keeps a refresh of many boards polite.
const limiter = createLimiter({ concurrency: 4, minIntervalMs: 50 });

// ---------------------------------------------------------------------------
// Credentials and URL parsing
// ---------------------------------------------------------------------------

/**
 * Normalizes a site typed as "acme", "acme.atlassian.net" or a full link.
 * @returns {string} "https://acme.atlassian.net"
 */
export function normalizeSite(input) {
  let text = String(input ?? '').trim();
  if (!text) throw new TasklaneError(ErrorKind.BAD_INPUT, 'Enter your Jira site, for example https://acme.atlassian.net');
  if (/^[a-z0-9][a-z0-9-]*$/i.test(text)) text = `${text}.atlassian.net`;
  if (!/^https?:\/\//i.test(text)) text = `https://${text}`;
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new TasklaneError(ErrorKind.BAD_INPUT, "That doesn't look like a Jira site. Expected https://<site>.atlassian.net");
  }
  if (!SITE_HOST_RE.test(url.hostname)) {
    throw new TasklaneError(
      ErrorKind.BAD_INPUT,
      'Only Jira Cloud sites (https://<site>.atlassian.net) are supported. Jira Server and Data Center are not.',
    );
  }
  return `https://${url.hostname.toLowerCase()}`;
}

/**
 * Checks the site, email and API token before any request.
 * @returns {{ site: string, email: string, apiToken: string }}
 */
export function normalizeCredentials(input) {
  const site = normalizeSite(input?.site);
  const email = String(input?.email ?? '').trim();
  const apiToken = String(input?.apiToken ?? '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new TasklaneError(ErrorKind.BAD_INPUT, 'Enter the email address you sign in to Jira with.');
  }
  if (!apiToken) throw new TasklaneError(ErrorKind.BAD_INPUT, 'Paste your Jira API token.');
  if (/\s/.test(apiToken) || apiToken.length < 16 || apiToken.length > 1024) {
    throw new TasklaneError(ErrorKind.BAD_INPUT, "That doesn't look like an Atlassian API token. Copy it again.");
  }
  return { site, email, apiToken };
}

/** True when the input points at an Atlassian Cloud host, even an invalid link. */
export function matchesInput(input) {
  const text = String(input ?? '').trim();
  return /^(https?:\/\/)?[a-z0-9][a-z0-9-]*\.atlassian\.net(\/|$|\?)/i.test(text);
}

/**
 * Parses a Jira Cloud board or project link.
 *
 * Accepts:
 *   https://<site>.atlassian.net/jira/software/projects/<KEY>/boards/<id>
 *   https://<site>.atlassian.net/jira/software/c/projects/<KEY>/boards/<id>
 *   https://<site>.atlassian.net/jira/software/projects/<KEY>/…   (a project page)
 *   https://<site>.atlassian.net/browse/<KEY>
 *   https://<site>.atlassian.net/secure/RapidBoard.jspa?rapidView=<id>&projectKey=<KEY>
 * Query strings, hashes, trailing slashes and a missing "https://" are fine.
 *
 * @returns {{ provider: 'jira', key: string, site: string, projectKey: string,
 *   boardId: number|null, mode: 'board'|'project' }}
 * @throws {TasklaneError} BAD_INPUT that says what to paste instead
 */
export function parseSourceUrl(input) {
  const fail = (message) => {
    throw new TasklaneError(ErrorKind.BAD_INPUT, message);
  };
  let text = String(input ?? '').trim();
  if (!text) fail(`Paste a Jira board or project link, for example ${URL_EXAMPLE}`);
  if (!/^https?:\/\//i.test(text)) text = `https://${text}`;
  let url;
  try {
    url = new URL(text);
  } catch {
    fail(`That doesn't look like a link. Expected something like ${URL_EXAMPLE}`);
  }
  if (!SITE_HOST_RE.test(url.hostname)) {
    fail('Only Jira Cloud links (https://<site>.atlassian.net/…) are supported. Jira Server and Data Center are not.');
  }
  const site = `https://${url.hostname.toLowerCase()}`;
  const path = url.pathname.replace(/\/+$/, '');

  let projectKey = null;
  let boardId = null;
  const projectPath = path.match(/^\/jira\/(?:(?:software|core|business)\/)?(?:c\/)?projects\/([^/]+)(?:\/(.*))?$/i);
  const browse = path.match(/^\/browse\/([^/]+)$/i);
  if (projectPath) {
    projectKey = projectPath[1];
    const board = (projectPath[2] ?? '').match(/^boards\/(\d+)(?:\/|$)/);
    if (board) boardId = Number(board[1]);
  } else if (browse) {
    if (ISSUE_KEY_RE.test(browse[1].toUpperCase())) {
      fail('That is a link to one issue. Paste the link of its board or project instead.');
    }
    projectKey = browse[1];
  } else if (/^\/secure\/RapidBoard\.jspa$/i.test(path) && /^\d+$/.test(url.searchParams.get('rapidView') ?? '')) {
    boardId = Number(url.searchParams.get('rapidView'));
    projectKey = url.searchParams.get('projectKey');
    if (!projectKey) fail('This old-style board link has no project key. Open the board and copy the new link.');
  } else {
    fail(`Expected a Jira board or project link like ${URL_EXAMPLE}`);
  }

  projectKey = decodeURIComponent(projectKey).toUpperCase();
  if (!PROJECT_KEY_RE.test(projectKey)) fail(`"${projectKey}" is not a Jira project key.`);
  if (boardId !== null && !(boardId > 0)) fail('That board number is not valid.');

  const host = url.hostname.toLowerCase();
  return {
    provider: id,
    key: `${id}:${host}/${boardId ? `board/${boardId}` : `project/${projectKey}`}`,
    site,
    projectKey,
    boardId,
    mode: boardId ? 'board' : 'project',
  };
}

/** Link to a saved source, used to open it and to load it again. */
export function sourceUrl(config) {
  return config.boardId
    ? `${config.site}/jira/software/projects/${config.projectKey}/boards/${config.boardId}`
    : `${config.site}/browse/${config.projectKey}`;
}

/** One line about a saved source for the settings page. */
export function describeSource(config) {
  const host = config.site.replace(/^https:\/\//, '');
  return config.boardId ? `Board ${config.boardId} · project ${config.projectKey} · ${host}` : `Project ${config.projectKey} · ${host}`;
}

/** The exact site origin, requested from the user's click on "Connect Jira". */
export function origins(creds) {
  return creds?.site ? [`${creds.site}/*`] : [];
}

/** The saved settings that change what a refresh loads. */
export function sourceSettings(config) {
  return { mode: config.mode ?? null };
}

// ---------------------------------------------------------------------------
// Transport and error handling
// ---------------------------------------------------------------------------

function basicAuth(email, apiToken) {
  // btoa only takes Latin-1, so encode to UTF-8 bytes first.
  let binary = '';
  for (const byte of new TextEncoder().encode(`${email}:${apiToken}`)) binary += String.fromCharCode(byte);
  return `Basic ${btoa(binary)}`;
}

function api(creds, path, { method = 'GET', body } = {}) {
  return requestJson({
    url: `${creds.site}${path}`,
    method,
    body,
    headers: { Authorization: basicAuth(creds.email, creds.apiToken), Accept: 'application/json' },
    label: 'Jira',
    limiter,
    classify: classifyError,
  });
}

/**
 * Maps a failed Jira response to a TasklaneError.
 *
 * Jira bodies look like { errorMessages: [...], errors: { field: message } }.
 * A 400 with field `errors` on a transition means the transition has a screen
 * with required fields; we don't guess values for them.
 */
export function classifyError(response, body) {
  const status = response.status;
  const fieldErrors = body?.errors && typeof body.errors === 'object' ? Object.values(body.errors) : [];
  const messages = [...(Array.isArray(body?.errorMessages) ? body.errorMessages : []), ...fieldErrors, body?.message];
  const first = apiMessage(messages.find((m) => typeof m === 'string' && m.trim()));

  if (status === 401) {
    return new TasklaneError(
      ErrorKind.UNAUTHORIZED,
      'Jira rejected the email or API token. The token may have expired or been revoked. Create a new one and reconnect.',
    );
  }
  if (status === 403) {
    if (/captcha/i.test(response.headers?.get?.('x-seraph-loginreason') ?? '')) {
      return new TasklaneError(
        ErrorKind.UNAUTHORIZED,
        'Jira wants a CAPTCHA after failed sign-ins. Log in to Jira in this browser once, then reconnect.',
      );
    }
    return new TasklaneError(
      ErrorKind.FORBIDDEN,
      `Your Jira account doesn't have permission for this.${first ? ` Jira says: ${first}` : ''}`,
    );
  }
  if (status === 404) {
    return new TasklaneError(
      ErrorKind.NOT_FOUND,
      "Not found in Jira, or your account can't see it. Check the link and your project permissions.",
    );
  }
  if (status === 429) {
    const wait = parseRetryAfter(response.headers?.get?.('retry-after'));
    return rateLimitError('Jira', wait == null ? null : Date.now() + wait);
  }
  if (status === 400 && fieldErrors.length > 0) {
    return new TasklaneError(ErrorKind.NEEDS_FIELDS, 'This move needs extra fields in Jira. Open the issue to move it there.');
  }
  if (status === 400) {
    if (/does not exist for the field 'project'|project .* (does not exist|not found)/i.test(first)) {
      return new TasklaneError(ErrorKind.NOT_FOUND, "Jira project not found, or your account can't see it.");
    }
    return new TasklaneError(ErrorKind.BAD_INPUT, `Jira rejected the request: ${first || 'bad request'}.`);
  }
  if (status >= 500) {
    return new TasklaneError(ErrorKind.SERVER, `Jira had a problem (${status}). Try again in a minute.`);
  }
  return new TasklaneError(ErrorKind.BAD_INPUT, `Jira answered with an unexpected status (${status}).`);
}

// ---------------------------------------------------------------------------
// Provider interface (see providers/index.js)
// ---------------------------------------------------------------------------

/**
 * Validates the credentials with GET /rest/api/3/myself.
 * @returns {Promise<{ id: string, login: string, name: string, avatarUrl: string, site: string }>}
 */
export async function fetchAccount(creds) {
  const me = await api(creds, '/rest/api/3/myself');
  if (!me?.accountId) throw new TasklaneError(ErrorKind.UNAUTHORIZED, 'Jira did not return your account. Reconnect.');
  return {
    id: me.accountId,
    login: me.emailAddress || creds.email,
    name: me.displayName ?? '',
    avatarUrl: '', // Atlassian avatars live on many CDNs; the UI shows initials instead.
    site: creds.site,
  };
}

/**
 * Loads a board or project: its columns (or statuses) in order, the board
 * filter, and the site's story-point and sprint field ids.
 *
 * @returns {Promise<{ meta: object, settings: object, rateLimit: null }>}
 */
export async function fetchSource(creds, config) {
  if (config.site !== creds.site) {
    const linkHost = config.site.replace(/^https:\/\//, '');
    const connectedHost = creds.site.replace(/^https:\/\//, '');
    throw new TasklaneError(
      ErrorKind.BAD_INPUT,
      `This link is on ${linkHost}, but Jira is connected to ${connectedHost}. Reconnect Jira with ${linkHost}, or paste a link from ${connectedHost}.`,
    );
  }
  const key = encodeURIComponent(config.projectKey);
  const [statuses, fields, projectStatuses, project, board, boardConfig] = await Promise.all([
    api(creds, '/rest/api/3/status'),
    api(creds, '/rest/api/3/field'),
    api(creds, `/rest/api/3/project/${key}/statuses`),
    api(creds, `/rest/api/3/project/${key}`),
    config.boardId ? api(creds, `/rest/agile/1.0/board/${config.boardId}`) : null,
    config.boardId ? api(creds, `/rest/agile/1.0/board/${config.boardId}/configuration`) : null,
  ]);

  const statusesById = new Map((statuses ?? []).map((s) => [String(s.id), s]));
  const projectOptions = projectStatusOptions(projectStatuses);
  const columnOptions = boardConfig ? boardColumns(boardConfig, statusesById) : null;
  const mode = columnOptions && config.mode !== 'project' ? 'board' : 'project';
  const options = mode === 'board' ? columnOptions : projectOptions;
  const projectName = project?.name ?? config.projectKey;
  const boardName = board?.name ?? boardConfig?.name ?? `Board ${config.boardId}`;
  const sourceId = config.key.slice(id.length + 1);
  const url = sourceUrl(config);

  const choices = [];
  if (columnOptions) {
    choices.push({
      setting: 'mode',
      label: 'Group by',
      value: mode,
      options: [
        { value: 'board', label: `Board columns (${boardName})`, hint: columnOptions.map((o) => o.name).join(' → ') },
        { value: 'project', label: `Project statuses (${config.projectKey})`, hint: projectOptions.map((o) => o.name).join(' → ') },
      ],
    });
  }

  return {
    meta: {
      id: sourceId,
      title: config.boardId ? boardName : projectName,
      url,
      mode,
      filterId: boardConfig?.filter?.id ?? null,
      extraFields: findExtraFields(fields),
      statusField: {
        id: mode === 'board' ? `board:${config.boardId}` : `project:${config.projectKey}`,
        name: mode === 'board' ? 'Board columns' : 'Status',
        options,
        clearable: false,
        // Reachable columns depend on the issue's workflow: ask when needed.
        lazyTargets: true,
      },
      choices,
    },
    settings: { title: config.boardId ? boardName : projectName, url, mode: columnOptions ? mode : 'project' },
    rateLimit: null,
  };
}

/**
 * Loads the issues assigned to the current user with the enhanced JQL search
 * (POST /rest/api/3/search/jql, paginated by nextPageToken).
 *
 * @param {{ config: object, meta: object, prefs: { hideDone: boolean } }} source
 * @returns {Promise<{ tasks: object[], hiddenCount: number, truncated: boolean, rateLimit: null }>}
 */
export async function fetchMyTasks(creds, source, account) {
  const { config, meta, prefs } = source;
  const fields = [...TASK_FIELDS, meta.extraFields?.estimate, meta.extraFields?.sprint].filter(Boolean);
  const jql = buildJql(config, meta, prefs ?? {});
  const issues = [];
  let nextPageToken = null;
  let truncated = true;
  for (let page = 0; page < MAX_PAGES; page++) {
    const body = { jql, fields, maxResults: PAGE_SIZE, ...(nextPageToken ? { nextPageToken } : {}) };
    const result = await api(creds, '/rest/api/3/search/jql', { method: 'POST', body });
    issues.push(...(result?.issues ?? []));
    if (result?.isLast !== false || !result.nextPageToken) {
      truncated = false;
      break;
    }
    nextPageToken = result.nextPageToken;
  }
  const tasks = issues
    .map((issue) => normalizeIssue(issue, meta, config.site))
    .filter((task) => task && isAssignedTo(task, account));
  return { tasks, hiddenCount: 0, truncated, rateLimit: null };
}

/**
 * Lists the columns this issue can move to. Jira only allows moves along
 * workflow transitions, so this asks Jira for the issue's transitions.
 * @returns {Promise<Array<{ optionId: string, name: string, reachable: boolean,
 *   transitionId?: string, reason?: string, current?: boolean }>>}
 */
export async function getMoveTargets(creds, task, { meta }) {
  const result = await api(creds, `/rest/api/3/issue/${encodeURIComponent(task.displayId)}/transitions`);
  return transitionTargets(meta.statusField?.options ?? [], result?.transitions ?? [], task);
}

/**
 * Runs the transition that leads to the target column.
 * @returns {Promise<{ status: { optionId, name, done }, updatedAt: string }>}
 */
export async function moveTask(creds, task, target, source) {
  const option = source.meta.statusField?.options.find((o) => o.id === target.optionId);
  if (!option) throw new TasklaneError(ErrorKind.BAD_INPUT, 'That column no longer exists. Refresh and try again.');
  // Always ask Jira again: the workflow may have changed since the popup looked.
  const targets = await getMoveTargets(creds, task, source);
  const match = targets.find((t) => t.optionId === option.id);
  if (!match?.transitionId) {
    throw new TasklaneError(ErrorKind.NO_TRANSITION, match?.reason ?? `No transition to ${option.name} in this workflow.`, {
      url: task.url,
    });
  }
  try {
    await api(creds, `/rest/api/3/issue/${encodeURIComponent(task.displayId)}/transitions`, {
      method: 'POST',
      body: { transition: { id: match.transitionId } },
    });
  } catch (err) {
    if (err instanceof TasklaneError && err.kind === ErrorKind.NEEDS_FIELDS) err.url = task.url;
    throw err;
  }
  return { status: { optionId: option.id, name: option.name, done: option.done }, updatedAt: new Date().toISOString() };
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested)
// ---------------------------------------------------------------------------

/**
 * Board columns in board order, each with the status ids mapped to it.
 * Columns with no statuses (an empty Kanban backlog) can't hold issues and
 * are left out. A column counts as done when all its statuses are "done".
 */
export function boardColumns(configuration, statusesById = new Map()) {
  return (configuration?.columnConfig?.columns ?? [])
    .map((column) => {
      const statusIds = (column.statuses ?? []).map((s) => String(s.id));
      const categories = statusIds.map((sid) => statusesById.get(sid)?.statusCategory).filter(Boolean);
      return {
        id: `col:${column.name}`,
        name: column.name,
        color: categoryColor(categories[0]),
        done: categories.length > 0 && categories.every((c) => c.key === 'done'),
        statusIds,
      };
    })
    .filter((column) => column.statusIds.length > 0);
}

/**
 * Statuses of a project (all issue types merged), ordered To Do → In
 * Progress → Done. Within a category, Jira's own order is kept.
 */
export function projectStatusOptions(issueTypes) {
  const seen = new Map();
  for (const type of Array.isArray(issueTypes) ? issueTypes : []) {
    for (const s of type.statuses ?? []) {
      if (!seen.has(String(s.id))) seen.set(String(s.id), s);
    }
  }
  return [...seen.values()]
    .map((s, index) => ({ s, index }))
    .sort((a, b) => rankCategory(a.s) - rankCategory(b.s) || a.index - b.index)
    .map(({ s }) => ({
      id: String(s.id),
      name: s.name,
      color: categoryColor(s.statusCategory),
      done: s.statusCategory?.key === 'done',
      statusIds: [String(s.id)],
    }));
}

function rankCategory(status) {
  return CATEGORY_ORDER[status.statusCategory?.key] ?? 1;
}

function categoryColor(category) {
  if (category?.key === 'done') return 'GREEN';
  if (category?.colorName) return toOptionColor(category.colorName);
  return category?.key === 'indeterminate' ? 'YELLOW' : 'GRAY';
}

/** Finds the site's story-point and sprint fields; their ids differ per site. */
export function findExtraFields(fields) {
  const list = Array.isArray(fields) ? fields : [];
  return {
    estimate: list.find((f) => ESTIMATE_FIELD_RE.test(f.name ?? ''))?.id ?? null,
    sprint: list.find((f) => f.schema?.custom === SPRINT_FIELD_TYPE)?.id ?? null,
  };
}

/**
 * JQL for "my issues in this source". A board uses its saved filter, so its
 * own scope (several projects, components…) is respected.
 */
export function buildJql(config, meta, { hideDone = false } = {}) {
  const scope = meta.mode === 'board' && meta.filterId ? `filter = ${Number(meta.filterId)}` : `project = "${config.projectKey}"`;
  return `assignee = currentUser() AND ${scope}${hideDone ? ' AND statusCategory != Done' : ''} ORDER BY updated DESC`;
}

/** Converts a search result issue into the shared task shape, or null if unusable. */
export function normalizeIssue(issue, meta, site) {
  const f = issue?.fields;
  if (!issue?.id || !issue.key || !f?.summary) return null;
  const statusId = f.status?.id != null ? String(f.status.id) : null;
  const option = statusId ? meta.statusField?.options.find((o) => o.statusIds.includes(statusId)) : null;
  const estimate = meta.extraFields?.estimate ? f[meta.extraFields.estimate] : null;
  return {
    key: `${id}:${meta.id}:${issue.id}`,
    provider: id,
    sourceId: meta.id,
    itemId: String(issue.id),
    type: 'TASK',
    issueType: f.issuetype?.name ?? null,
    title: f.summary,
    displayId: issue.key,
    number: null,
    url: `${site}/browse/${issue.key}`,
    state: 'OPEN',
    stateReason: null,
    isDraft: false,
    repo: null,
    assignees: f.assignee?.accountId ? [f.assignee.accountId] : [],
    labels: (Array.isArray(f.labels) ? f.labels : []).map((name) => ({ name: String(name), color: null })),
    updatedAt: toIso(f.updated),
    status: option ? { optionId: option.id, name: option.name, done: option.done } : null,
    priority: priorityValue(f.priority),
    dueDate: typeof f.duedate === 'string' ? f.duedate.slice(0, 10) : null,
    estimate: estimate == null || estimate === '' ? null : String(estimate),
    iteration: sprintName(meta.extraFields?.sprint ? f[meta.extraFields.sprint] : null),
  };
}

/** Jira assigns one person per issue; "me" is the account id from /myself. */
export function isAssignedTo(task, account) {
  return Boolean(account?.id) && task.assignees.includes(account.id);
}

/**
 * Maps transitions onto columns: a column is reachable when some available
 * transition leads to one of its statuses. The current column is always
 * "reachable" (it is a no-op).
 */
export function transitionTargets(options, transitions, task) {
  const from = task.status?.name ?? 'its current status';
  return options.map((option) => {
    if (option.id === task.status?.optionId) return { optionId: option.id, name: option.name, reachable: true, current: true };
    const transition = transitions.find((t) => t.isAvailable !== false && option.statusIds.includes(String(t.to?.id)));
    if (transition) return { optionId: option.id, name: option.name, reachable: true, transitionId: String(transition.id) };
    return {
      optionId: option.id,
      name: option.name,
      reachable: false,
      reason: `No transition from ${from} to ${option.name} in this workflow.`,
    };
  });
}

function priorityValue(priority) {
  if (!priority?.name) return null;
  const name = priority.name;
  const lower = name.toLowerCase();
  const order = PRIORITY_ORDER.indexOf(lower);
  let color = 'GRAY';
  if (/highest|blocker|critical/.test(lower)) color = 'RED';
  else if (/high|major/.test(lower)) color = 'ORANGE';
  else if (/medium/.test(lower)) color = 'YELLOW';
  else if (/^low$|minor/.test(lower)) color = 'BLUE';
  const idRank = Number(priority.id);
  return { name, color, rank: order >= 0 ? order : Number.isFinite(idRank) ? 100 + idRank : 999 };
}

function sprintName(value) {
  const sprints = Array.isArray(value) ? value.filter((s) => s?.name) : [];
  if (sprints.length === 0) return null;
  return (sprints.find((s) => s.state === 'active') ?? sprints[sprints.length - 1]).name;
}

function toIso(value) {
  const time = Date.parse(value ?? '');
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}
