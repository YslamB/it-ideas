// Tasklane: GitHub GraphQL client.
//
// Every request to GitHub goes through this file. It has no chrome.* calls, so
// it can be unit-tested in Node and reused later in a side panel or a Firefox
// build. The service worker is the only caller.

export const API_URL = 'https://api.github.com/graphql';
export const ITEMS_PAGE_SIZE = 100; // GitHub's maximum for a connection page.
export const FIELDS_PAGE_SIZE = 50;
export const VIEWS_PAGE_SIZE = 50;
export const MAX_ITEM_PAGES = 50; // Safety stop: 50 x 100 = 5,000 items per project.
export const REQUEST_TIMEOUT_MS = 25_000;
export const RATE_LIMIT_LOW = 300; // Points left (of 5,000 per hour) before we slow down.

export const TOKEN_URL =
  'https://github.com/settings/tokens/new?scopes=project,repo,read:org&description=Tasklane';
export const FINE_GRAINED_TOKEN_URL = 'https://github.com/settings/personal-access-tokens/new';
export const TOKENS_PAGE_URL = 'https://github.com/settings/tokens';

// Error kinds the UI knows how to explain. Every failure becomes
// { kind, message } with one of these kinds.
export const ErrorKind = Object.freeze({
  NETWORK: 'network', // fetch failed or timed out (offline, DNS, proxy)
  UNAUTHORIZED: 'unauthorized', // 401: token invalid, expired or revoked
  SCOPES: 'scopes', // token lacks a required scope / permission
  SSO: 'sso', // org uses SAML SSO and the token is not authorized for it
  FORBIDDEN: 'forbidden', // other 403: org policy blocks the token, no access
  NOT_FOUND: 'notFound', // project / owner does not exist or is invisible
  RATE_LIMITED: 'rateLimited', // primary or secondary rate limit
  SERVER: 'server', // 5xx from GitHub
  BAD_INPUT: 'badInput', // we rejected the input before calling GitHub
  GRAPHQL: 'graphql', // any other GraphQL error
});

/** The only error type this module throws. */
export class ApiError extends Error {
  constructor(kind, message, extra = {}) {
    super(message);
    this.name = 'ApiError';
    this.kind = kind;
    Object.assign(this, extra);
  }
}

/** Turns anything thrown into a plain, serializable { kind, message } object. */
export function toPlainError(err) {
  if (err instanceof ApiError) {
    const plain = { kind: err.kind, message: err.message };
    if (err.resetAt) plain.resetAt = err.resetAt;
    return plain;
  }
  return { kind: 'internal', message: 'Something went wrong inside Tasklane. Try again.' };
}

// ---------------------------------------------------------------------------
// Project URL parsing
// ---------------------------------------------------------------------------

// GitHub login rules: alphanumerics and single hyphens, no leading or trailing
// hyphen, at most 39 characters.
const LOGIN_RE = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;
const POSITIVE_INT_RE = /^[1-9]\d{0,8}$/;
const URL_EXAMPLE = 'https://github.com/orgs/<org>/projects/<number>';

/**
 * Parses a GitHub Projects (v2) URL.
 *
 * Accepts:
 *   https://github.com/orgs/<org>/projects/<number>
 *   https://github.com/orgs/<org>/projects/<number>/views/<view>
 *   https://github.com/users/<user>/projects/<number>[/views/<view>]
 * Spaces, query strings, hashes, trailing slashes and a missing "https://"
 * are tolerated.
 *
 * @returns {{ ok: true, value: { ownerType: 'orgs'|'users', owner: string,
 *   number: number, view: number|null } } | { ok: false, error: string }}
 */
export function parseProjectUrl(input) {
  const fail = (error) => ({ ok: false, error });
  let text = String(input ?? '').trim();
  if (!text) return fail(`Paste a project link, for example ${URL_EXAMPLE}`);
  if (/^(www\.)?github\.com\//i.test(text)) text = `https://${text}`;

  let url;
  try {
    url = new URL(text);
  } catch {
    return fail(`That doesn't look like a link. Expected something like ${URL_EXAMPLE}`);
  }
  if (!/^https?:$/.test(url.protocol) || !/^(www\.)?github\.com$/i.test(url.hostname)) {
    return fail('Only github.com project links are supported (GitHub Enterprise Server is not, yet).');
  }

  const parts = url.pathname.split('/').filter(Boolean);
  const [scope, owner, section, number, viewWord, view, ...rest] = parts;

  if (scope !== 'orgs' && scope !== 'users') {
    if (parts[2] === 'projects') {
      return fail(
        'That is a repository projects page. Open the project itself and copy its link: ' +
          'it starts with github.com/orgs/… or github.com/users/…',
      );
    }
    return fail(`Expected a Projects link like ${URL_EXAMPLE}`);
  }
  if (!owner || !LOGIN_RE.test(owner)) {
    return fail(`"${owner ?? ''}" is not a valid GitHub ${scope === 'orgs' ? 'organization' : 'user'} name.`);
  }
  if (section !== 'projects') return fail(`Expected …/${scope}/${owner}/projects/<number>`);
  if (!number) return fail('This is the projects list. Open one project and copy its link.');
  if (!POSITIVE_INT_RE.test(number)) return fail(`"${number}" is not a project number.`);

  let viewNumber = null;
  if (viewWord !== undefined) {
    // Any other sub-page (settings, insights, workflows…) is rejected rather
    // than silently ignored, so the user knows which part we read.
    if (viewWord !== 'views' || !view || !POSITIVE_INT_RE.test(view) || rest.length > 0) {
      return fail(`Unexpected "/${parts.slice(4).join('/')}" after the project number.`);
    }
    viewNumber = Number(view);
  }

  return { ok: true, value: { ownerType: scope, owner, number: Number(number), view: viewNumber } };
}

/** Stable local key for a project: "orgs/acme/5". */
export function projectKey({ ownerType, owner, number }) {
  return `${ownerType}/${owner.toLowerCase()}/${number}`;
}

/** Canonical project URL (without the view). */
export function projectUrl({ ownerType, owner, number }) {
  return `https://github.com/${ownerType}/${owner}/projects/${number}`;
}

// ---------------------------------------------------------------------------
// Queries and mutations
// ---------------------------------------------------------------------------

const RATE_LIMIT_FIELDS = 'rateLimit { cost remaining resetAt }';

// Shared by the "by owner" and "by id" project queries.
const PROJECT_FIELDS = `
  id
  title
  url
  number
  closed
  items(first: 1) { totalCount }
  views(first: ${VIEWS_PAGE_SIZE}) { nodes { number name } }
  fields(first: ${FIELDS_PAGE_SIZE}) {
    nodes {
      __typename
      ... on ProjectV2FieldCommon { id name dataType }
      ... on ProjectV2SingleSelectField { options { id name color } }
    }
  }
`;

/*
 * Example response:
 * { "data": {
 *     "viewer": { "login": "octocat", "name": "The Octocat",
 *                 "avatarUrl": "https://avatars.githubusercontent.com/u/583231?v=4" },
 *     "rateLimit": { "cost": 1, "remaining": 4999, "resetAt": "2026-12-03T12:00:00Z" } } }
 */
export const VIEWER_QUERY = `
  query TasklaneViewer {
    viewer { login name avatarUrl }
    ${RATE_LIMIT_FIELDS}
  }
`;

/*
 * Example response (the user variant uses "user" instead of "organization"):
 * { "data": {
 *     "organization": { "projectV2": {
 *       "id": "PVT_kwDOA…", "title": "Roadmap", "url": "https://github.com/orgs/acme/projects/5",
 *       "number": 5, "closed": false,
 *       "items": { "totalCount": 132 },
 *       "views": { "nodes": [ { "number": 1, "name": "Board" } ] },
 *       "fields": { "nodes": [
 *         { "__typename": "ProjectV2SingleSelectField", "id": "PVTSSF_…", "name": "Status",
 *           "dataType": "SINGLE_SELECT",
 *           "options": [ { "id": "f75ad846", "name": "Todo", "color": "GRAY" },
 *                        { "id": "47fc9ee4", "name": "In Progress", "color": "YELLOW" },
 *                        { "id": "98236657", "name": "Done", "color": "GREEN" } ] },
 *         { "__typename": "ProjectV2IterationField", "id": "PVTIF_…", "name": "Iteration",
 *           "dataType": "ITERATION" } ] } } },
 *     "rateLimit": { "cost": 1, "remaining": 4990, "resetAt": "…" } } }
 */
export const ORG_PROJECT_QUERY = `
  query TasklaneOrgProject($login: String!, $number: Int!) {
    owner: organization(login: $login) { projectV2(number: $number) { ${PROJECT_FIELDS} } }
    ${RATE_LIMIT_FIELDS}
  }
`;

export const USER_PROJECT_QUERY = `
  query TasklaneUserProject($login: String!, $number: Int!) {
    owner: user(login: $login) { projectV2(number: $number) { ${PROJECT_FIELDS} } }
    ${RATE_LIMIT_FIELDS}
  }
`;

/*
 * Same shape as above, under "node" instead of "owner.projectV2". Used on every
 * refresh so renamed or deleted fields and options are picked up.
 */
export const PROJECT_BY_ID_QUERY = `
  query TasklaneProjectById($id: ID!) {
    node(id: $id) { ... on ProjectV2 { ${PROJECT_FIELDS} } }
    ${RATE_LIMIT_FIELDS}
  }
`;

/*
 * Example response:
 * { "data": { "node": { "items": {
 *     "pageInfo": { "hasNextPage": true, "endCursor": "Y3Vyc29yOnYyOpHOAA…" },
 *     "nodes": [ {
 *       "id": "PVTI_lADOA…", "databaseId": 12345, "isArchived": false, "type": "ISSUE",
 *       "updatedAt": "2026-12-01T09:30:00Z",
 *       "status": { "__typename": "ProjectV2ItemFieldSingleSelectValue",
 *                   "optionId": "47fc9ee4", "name": "In Progress" },
 *       "fieldValues": { "nodes": [
 *         { "__typename": "ProjectV2ItemFieldSingleSelectValue", "name": "P1", "optionId": "…",
 *           "field": { "id": "PVTSSF_…" } },
 *         { "__typename": "ProjectV2ItemFieldIterationValue", "title": "Sprint 12",
 *           "startDate": "2026-11-25", "duration": 14, "field": { "id": "PVTIF_…" } },
 *         { "__typename": "ProjectV2ItemFieldNumberValue", "number": 3, "field": { "id": "PVTF_…" } },
 *         { "__typename": "ProjectV2ItemFieldDateValue", "date": "2026-12-05", "field": { "id": "PVTF_…" } } ] },
 *       "content": {
 *         "__typename": "Issue", "title": "Fix login redirect", "number": 123,
 *         "url": "https://github.com/acme/web/issues/123", "state": "OPEN", "stateReason": null,
 *         "updatedAt": "2026-12-01T09:30:00Z",
 *         "repository": { "nameWithOwner": "acme/web" },
 *         "assignees": { "nodes": [ { "login": "octocat" } ] },
 *         "labels": { "nodes": [ { "name": "bug", "color": "d73a4a" } ] } } } ] } },
 *   "rateLimit": { "cost": 1, "remaining": 4980, "resetAt": "…" } } }
 */
export const PROJECT_ITEMS_QUERY = `
  query TasklaneItems($id: ID!, $first: Int!, $after: String, $statusField: String!) {
    node(id: $id) {
      ... on ProjectV2 {
        items(first: $first, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id
            databaseId
            isArchived
            type
            updatedAt
            status: fieldValueByName(name: $statusField) {
              __typename
              ... on ProjectV2ItemFieldSingleSelectValue { optionId name }
            }
            fieldValues(first: 30) {
              nodes {
                __typename
                ... on ProjectV2ItemFieldSingleSelectValue {
                  name optionId
                  field { ... on ProjectV2FieldCommon { id } }
                }
                ... on ProjectV2ItemFieldIterationValue {
                  title startDate duration
                  field { ... on ProjectV2FieldCommon { id } }
                }
                ... on ProjectV2ItemFieldNumberValue {
                  number
                  field { ... on ProjectV2FieldCommon { id } }
                }
                ... on ProjectV2ItemFieldDateValue {
                  date
                  field { ... on ProjectV2FieldCommon { id } }
                }
              }
            }
            content {
              __typename
              ... on Issue {
                title number url state stateReason updatedAt
                repository { nameWithOwner }
                assignees(first: 10) { nodes { login } }
                labels(first: 5) { nodes { name color } }
              }
              ... on PullRequest {
                title number url state isDraft updatedAt
                repository { nameWithOwner }
                assignees(first: 10) { nodes { login } }
                labels(first: 5) { nodes { name color } }
              }
              ... on DraftIssue {
                title updatedAt
                assignees(first: 10) { nodes { login } }
              }
            }
          }
        }
      }
    }
    ${RATE_LIMIT_FIELDS}
  }
`;

/*
 * Example response:
 * { "data": { "updateProjectV2ItemFieldValue": {
 *     "projectV2Item": { "id": "PVTI_lADOA…", "updatedAt": "2026-12-03T10:00:00Z" } } } }
 */
export const UPDATE_STATUS_MUTATION = `
  mutation TasklaneMove($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: String!) {
    updateProjectV2ItemFieldValue(input: {
      projectId: $projectId, itemId: $itemId, fieldId: $fieldId,
      value: { singleSelectOptionId: $optionId }
    }) { projectV2Item { id updatedAt } }
  }
`;

/*
 * Example response:
 * { "data": { "clearProjectV2ItemFieldValue": {
 *     "projectV2Item": { "id": "PVTI_lADOA…", "updatedAt": "2026-12-03T10:00:00Z" } } } }
 */
export const CLEAR_STATUS_MUTATION = `
  mutation TasklaneClear($projectId: ID!, $itemId: ID!, $fieldId: ID!) {
    clearProjectV2ItemFieldValue(input: {
      projectId: $projectId, itemId: $itemId, fieldId: $fieldId
    }) { projectV2Item { id updatedAt } }
  }
`;

// ---------------------------------------------------------------------------
// Transport and error handling (the one place errors are classified)
// ---------------------------------------------------------------------------

/**
 * Sends one GraphQL request.
 *
 * @param {string} token
 * @param {string} query
 * @param {object} variables
 * @param {{ partialOk?: (data: object) => boolean }} options
 *   partialOk decides whether data that came back together with an `errors`
 *   array is still usable. For example, a project query can succeed while a
 *   few items fail because they live in an org whose SSO the token can't pass.
 * @returns {Promise<{ data: object, rateLimit: object|null, scopes: string[]|null,
 *   partialErrors: object[] }>}
 */
export async function graphql(token, query, variables = {}, { partialOk } = {}) {
  if (!token) throw new ApiError(ErrorKind.UNAUTHORIZED, 'Connect your GitHub account first.');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(API_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/vnd.github+json',
      },
      body: JSON.stringify({ query, variables }),
      signal: controller.signal,
      cache: 'no-store',
      credentials: 'omit', // Never send github.com cookies; only the token authenticates.
    });
  } catch (err) {
    throw new ApiError(
      ErrorKind.NETWORK,
      err?.name === 'AbortError'
        ? 'GitHub took too long to answer. Try again.'
        : "Can't reach GitHub. Check your internet connection.",
    );
  } finally {
    clearTimeout(timer);
  }

  const headers = response.headers;
  let body = null;
  try {
    body = await response.json();
  } catch {
    // Non-JSON bodies happen on 502/504 from GitHub's edge; handled below.
  }

  if (!response.ok) throw httpError(response.status, headers, body);

  const errors = Array.isArray(body?.errors) ? body.errors : [];
  const data = body?.data ?? null;
  if (errors.length > 0 && !(data && partialOk?.(data))) {
    throw graphqlError(errors, headers);
  }
  if (!data) throw new ApiError(ErrorKind.GRAPHQL, 'GitHub returned an empty response. Try again.');

  return {
    data,
    rateLimit: data.rateLimit ?? null,
    scopes: parseScopes(headers.get('x-oauth-scopes')),
    partialErrors: errors,
  };
}

/** Classic tokens report their scopes in a header. Fine-grained tokens don't (→ null). */
export function parseScopes(header) {
  if (header == null) return null;
  return header
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function httpError(status, headers, body) {
  const message = typeof body?.message === 'string' ? body.message : '';
  if (status === 401) {
    return new ApiError(ErrorKind.UNAUTHORIZED, 'Token is invalid or expired. Create a new one and reconnect.');
  }
  if (status === 403 || status === 429) {
    if (headers.get('x-ratelimit-remaining') === '0' || /rate limit/i.test(message)) {
      return rateLimitError(headers);
    }
    if (isSsoError(message, headers)) return ssoError();
    return new ApiError(ErrorKind.FORBIDDEN, 'GitHub refused the request (403). Check the token permissions.');
  }
  if (status >= 500) {
    return new ApiError(ErrorKind.SERVER, `GitHub had a problem (${status}). Try again in a minute.`);
  }
  return new ApiError(ErrorKind.GRAPHQL, `GitHub answered with an unexpected status (${status}).`);
}

/**
 * Picks the most useful error out of a GraphQL `errors` array.
 * Order matters: SSO and scope problems explain NOT_FOUND-looking results, so
 * they are checked first.
 */
export function graphqlError(errors, headers = new Headers()) {
  const messages = errors.map((e) => String(e?.message ?? ''));
  const types = errors.map((e) => String(e?.type ?? ''));

  // SAML SSO. When an org enforces SAML, GitHub answers 200 with an error like
  // "Resource protected by organization SAML enforcement. You must grant your
  // Personal Access token access to this organization." and sets the
  // `X-GitHub-SSO` header ("required; url=…" or "partial-results; organizations=…").
  // The fix is on the user's side: tokens page → "Configure SSO" → "Authorize".
  if (messages.some((m) => isSsoError(m, headers))) return ssoError();

  if (types.includes('INSUFFICIENT_SCOPES')) {
    const needed = messages.join(' ').match(/requires one of the following scopes: \[([^\]]+)\]/i);
    const which = needed ? needed[1].replace(/'/g, '').split(',')[0].trim() : 'project';
    return new ApiError(
      ErrorKind.SCOPES,
      `Token is missing the \`${which === 'read:project' ? 'project' : which}\` scope. ` +
        'Create a token with the project, repo and read:org scopes.',
    );
  }
  if (types.includes('RATE_LIMITED')) return rateLimitError(headers);
  if (types.includes('NOT_FOUND')) {
    const msg = messages.find((m) => /could not resolve/i.test(m)) ?? '';
    if (/organization/i.test(msg)) {
      return new ApiError(ErrorKind.NOT_FOUND, 'Organization not found. Check the link.');
    }
    if (/user/i.test(msg)) return new ApiError(ErrorKind.NOT_FOUND, 'User not found. Check the link.');
    return new ApiError(
      ErrorKind.NOT_FOUND,
      'Project not found, or this token cannot see it. For private org projects the token needs ' +
        'the `read:org` scope and access to that organization.',
    );
  }
  if (messages.some((m) => /(not|n't) have permission|must have (write|admin) access/i.test(m))) {
    return new ApiError(ErrorKind.FORBIDDEN, "You don't have write access to this project.");
  }
  if (types.includes('FORBIDDEN')) {
    const fineGrainedBlocked = messages.some((m) => /fine-grained personal access token/i.test(m));
    const oauthRestricted = messages.some((m) => /OAuth App access restrictions/i.test(m));
    let text = "This token doesn't have access to that project.";
    if (fineGrainedBlocked) {
      text = 'This organization blocks fine-grained tokens (or needs an admin to approve yours). Try a classic token.';
    } else if (oauthRestricted) {
      text = 'This organization restricts third-party access. Ask an org owner to allow it, or use a classic token.';
    }
    return new ApiError(ErrorKind.FORBIDDEN, text);
  }
  // Fallback: show GitHub's own message, trimmed. It never contains the token.
  const first = messages.find(Boolean) ?? 'Unknown error';
  return new ApiError(ErrorKind.GRAPHQL, `GitHub error: ${first.slice(0, 200)}`);
}

function isSsoError(message, headers) {
  return /SAML/i.test(message) || /^required/i.test(headers?.get?.('x-github-sso') ?? '');
}

function ssoError() {
  return new ApiError(
    ErrorKind.SSO,
    'This organization uses SAML single sign-on. On your GitHub tokens page, click ' +
      '"Configure SSO" next to the token, then "Authorize" for the organization.',
  );
}

function rateLimitError(headers) {
  const reset = Number(headers?.get?.('x-ratelimit-reset'));
  const resetAt = Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000).toISOString() : null;
  const when = resetAt ? ` It resets at ${new Date(resetAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.` : '';
  return new ApiError(ErrorKind.RATE_LIMITED, `GitHub API rate limit reached.${when}`, { resetAt });
}

// ---------------------------------------------------------------------------
// Public API used by the service worker
// ---------------------------------------------------------------------------

/**
 * Validates a token. Returns the account and, for classic tokens, its scopes.
 * @returns {Promise<{ viewer: {login,name,avatarUrl}, scopes: string[]|null, rateLimit: object }>}
 */
export async function fetchViewer(token) {
  const { data, scopes, rateLimit } = await graphql(token, VIEWER_QUERY);
  if (!data.viewer?.login) throw new ApiError(ErrorKind.UNAUTHORIZED, 'Token is invalid or expired.');
  return { viewer: data.viewer, scopes, rateLimit };
}

/**
 * Checks classic-token scopes. Fine-grained tokens (scopes === null) can't be
 * checked up front; their missing permissions show up as errors later.
 * @returns {null | { kind: 'scopes', message: string, fatal: boolean }}
 */
export function checkScopes(scopes) {
  if (scopes === null) return null;
  if (scopes.includes('project')) return null;
  if (scopes.includes('read:project')) {
    return {
      kind: ErrorKind.SCOPES,
      fatal: false,
      message: 'Token has read-only project access (`read:project`). You can see tasks but not move them. Add the `project` scope to change status.',
    };
  }
  return { kind: ErrorKind.SCOPES, fatal: true, message: 'Token is missing the `project` scope.' };
}

/** Loads a project's metadata from its URL parts. */
export async function fetchProject(token, { ownerType, owner, number }) {
  const query = ownerType === 'orgs' ? ORG_PROJECT_QUERY : USER_PROJECT_QUERY;
  const { data, rateLimit } = await graphql(token, query, { login: owner, number });
  const node = data.owner?.projectV2;
  if (!node) throw new ApiError(ErrorKind.NOT_FOUND, 'Project not found, or this token cannot see it.');
  return { project: normalizeProject(node), rateLimit };
}

/** Reloads a project's metadata by node id (picks up renamed fields/options). */
export async function fetchProjectById(token, projectId) {
  const { data, rateLimit } = await graphql(token, PROJECT_BY_ID_QUERY, { id: projectId });
  if (!data.node?.id) {
    throw new ApiError(ErrorKind.NOT_FOUND, 'Project not found. It may have been deleted, or the token lost access.');
  }
  return { project: normalizeProject(data.node), rateLimit };
}

/**
 * Loads every item of a project, following pagination.
 *
 * Items whose content can't be read (another org's SSO, a deleted repo) come
 * back as partial errors. They are counted, not fatal.
 *
 * @returns {Promise<{ nodes: object[], rateLimit: object|null, hiddenCount: number, truncated: boolean }>}
 */
export async function fetchAllItems(token, projectId, statusFieldName) {
  const nodes = [];
  let after = null;
  let rateLimit = null;
  let hiddenCount = 0;
  let pageSize = ITEMS_PAGE_SIZE;

  for (let page = 0; page < MAX_ITEM_PAGES; page++) {
    const variables = { id: projectId, first: pageSize, after, statusField: statusFieldName || 'Status' };
    let result;
    try {
      result = await graphql(token, PROJECT_ITEMS_QUERY, variables, {
        partialOk: (data) => Boolean(data.node?.items),
      });
    } catch (err) {
      // Big pages with many nested connections sometimes time out on GitHub's
      // side (502). Retry the same page once with a smaller size.
      if (err instanceof ApiError && err.kind === ErrorKind.SERVER && pageSize > 25) {
        pageSize = Math.floor(pageSize / 2);
        page--;
        continue;
      }
      throw err;
    }
    const conn = result.data.node?.items;
    if (!conn) throw new ApiError(ErrorKind.NOT_FOUND, 'Project not found, or this token cannot see it.');
    rateLimit = result.rateLimit ?? rateLimit;
    hiddenCount += result.partialErrors.length;
    nodes.push(...(conn.nodes ?? []).filter(Boolean));
    if (!conn.pageInfo?.hasNextPage) return { nodes, rateLimit, hiddenCount, truncated: false };
    after = conn.pageInfo.endCursor;
  }
  return { nodes, rateLimit, hiddenCount, truncated: true };
}

/** Sets an item's single-select value. optionId === null clears it. */
export async function setItemStatus(token, { projectId, itemId, fieldId, optionId }) {
  const isClear = optionId == null;
  const { data } = await graphql(
    token,
    isClear ? CLEAR_STATUS_MUTATION : UPDATE_STATUS_MUTATION,
    isClear ? { projectId, itemId, fieldId } : { projectId, itemId, fieldId, optionId },
  );
  const payload = isClear ? data.clearProjectV2ItemFieldValue : data.updateProjectV2ItemFieldValue;
  return { updatedAt: payload?.projectV2Item?.updatedAt ?? new Date().toISOString() };
}

// ---------------------------------------------------------------------------
// Normalization (pure functions, unit-tested)
// ---------------------------------------------------------------------------

const PRIORITY_RE = /priority|prio\b|severity|urgency/i;
const ITERATION_RE = /iteration|sprint|cycle/i;
const ESTIMATE_RE = /estimate|size|points?|effort|story/i;
const DUE_RE = /due|deadline|target|end date|eta/i;
const START_RE = /start/i;

/** Flattens a ProjectV2 node into the shape the extension stores. */
export function normalizeProject(node) {
  const fields = (node.fields?.nodes ?? []).filter((f) => f?.id);
  const singleSelectFields = fields
    .filter((f) => f.dataType === 'SINGLE_SELECT' || f.__typename === 'ProjectV2SingleSelectField')
    .map((f) => ({
      id: f.id,
      name: f.name,
      // Option order is the board's column order. Never sort it.
      options: (f.options ?? []).map((o) => ({ id: o.id, name: o.name, color: o.color || 'GRAY' })),
    }));

  const pick = (predicate) => fields.find(predicate)?.id ?? null;
  const dateFields = fields.filter((f) => f.dataType === 'DATE');
  const extraFields = {
    priority: singleSelectFields.find((f) => PRIORITY_RE.test(f.name))?.id ?? null,
    iteration:
      pick((f) => f.dataType === 'ITERATION' && ITERATION_RE.test(f.name)) ??
      pick((f) => f.dataType === 'ITERATION'),
    estimate:
      pick((f) => f.dataType === 'NUMBER' && ESTIMATE_RE.test(f.name)) ??
      singleSelectFields.find((f) => /^size$/i.test(f.name))?.id ??
      null,
    due:
      dateFields.find((f) => DUE_RE.test(f.name))?.id ??
      dateFields.find((f) => !START_RE.test(f.name))?.id ??
      null,
  };

  return {
    id: node.id,
    title: node.title,
    url: node.url,
    number: node.number,
    closed: Boolean(node.closed),
    itemCount: node.items?.totalCount ?? null,
    views: (node.views?.nodes ?? []).filter(Boolean).map((v) => ({ number: v.number, name: v.name })),
    singleSelectFields,
    extraFields,
  };
}

/**
 * Picks the status field for a project.
 * Teams name it differently ("Status", "Stage", "Column"), so the user chooses
 * it per project. We remember its id (stable across renames) and fall back to
 * the saved name, then "Status", then the first single-select field.
 */
export function resolveStatusField(project, { statusFieldId, statusFieldName } = {}) {
  const fields = project.singleSelectFields ?? [];
  const byName = (name) => name && fields.find((f) => f.name.toLowerCase() === name.toLowerCase());
  return (
    fields.find((f) => f.id === statusFieldId) ??
    byName(statusFieldName) ??
    byName('Status') ??
    fields[0] ??
    null
  );
}

/**
 * Converts a raw item node to a task, or returns null if it should be skipped
 * (archived, redacted, or content we can't read).
 */
export function normalizeItem(node, project, statusField) {
  if (!node || node.isArchived || node.type === 'REDACTED') return null;
  const c = node.content;
  if (!c || !c.title) return null;

  const type = c.__typename === 'PullRequest' ? 'PULL_REQUEST' : c.__typename === 'DraftIssue' ? 'DRAFT_ISSUE' : 'ISSUE';
  const values = indexFieldValues(node.fieldValues?.nodes ?? []);
  const priorityField = project.singleSelectFields.find((f) => f.id === project.extraFields.priority);

  return {
    key: `${project.id}:${node.id}`,
    itemId: node.id,
    databaseId: node.databaseId ?? null,
    projectId: project.id,
    type,
    title: c.title,
    number: c.number ?? null,
    url: c.url ?? (node.databaseId ? `${project.url}?pane=issue&itemId=${node.databaseId}` : project.url),
    state: type === 'DRAFT_ISSUE' ? 'OPEN' : c.state ?? 'OPEN',
    stateReason: c.stateReason ?? null,
    isDraft: Boolean(c.isDraft),
    repo: c.repository?.nameWithOwner ?? null,
    assignees: (c.assignees?.nodes ?? []).filter(Boolean).map((a) => a.login),
    labels: (c.labels?.nodes ?? []).filter(Boolean).map((l) => ({ name: l.name, color: l.color })),
    updatedAt: c.updatedAt ?? node.updatedAt ?? null,
    status: resolveStatusValue(node.status, statusField),
    priority: priorityValue(values.get(project.extraFields.priority), priorityField),
    iteration: values.get(project.extraFields.iteration)?.title ?? null,
    estimate: estimateValue(values.get(project.extraFields.estimate)),
    dueDate: values.get(project.extraFields.due)?.date ?? null,
  };
}

function indexFieldValues(nodes) {
  const map = new Map();
  for (const v of nodes) {
    if (v?.field?.id) map.set(v.field.id, v);
  }
  return map;
}

/**
 * Maps the item's status to an option of the current field definition.
 * If the option was renamed we still match by id; if it was deleted we try
 * the name; otherwise the task lands in "No status" instead of crashing.
 */
function resolveStatusValue(value, statusField) {
  if (!value || !statusField || value.__typename !== 'ProjectV2ItemFieldSingleSelectValue') return null;
  const option =
    statusField.options.find((o) => o.id === value.optionId) ??
    statusField.options.find((o) => o.name.toLowerCase() === String(value.name ?? '').toLowerCase());
  return option ? { optionId: option.id, name: option.name } : null;
}

function priorityValue(value, field) {
  if (!value || !field) return null;
  const rank = field.options.findIndex((o) => o.id === value.optionId);
  const option = field.options[rank];
  return { name: option?.name ?? value.name, color: option?.color ?? 'GRAY', rank: rank < 0 ? 999 : rank };
}

function estimateValue(value) {
  if (!value) return null;
  if (typeof value.number === 'number') return String(value.number);
  if (value.name) return value.name;
  return null;
}

/**
 * "Assigned to me" is checked here, on the client: the Projects v2 API has no
 * server-side assignee filter on `items` and does not apply view filters, so
 * we page through all items and keep the viewer's.
 */
export function isAssignedTo(task, login) {
  const me = login.toLowerCase();
  return task.assignees.some((a) => a.toLowerCase() === me);
}
