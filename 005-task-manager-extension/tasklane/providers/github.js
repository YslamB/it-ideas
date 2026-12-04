// Tasklane: GitHub provider (GraphQL, Projects v2).
//
// Every request to GitHub goes through this file. It has no chrome.* calls, so
// it can be unit-tested in Node and reused later in a side panel or a Firefox
// build. The service worker is the only caller of the network functions.

import { ErrorKind, TasklaneError, REQUEST_TIMEOUT_MS } from './common.js';

export const id = 'github';
export const label = 'GitHub';
export const icon =
  '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M8 0c4.42 0 8 3.58 8 8a8.01 8.01 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>';

export const API_URL = 'https://api.github.com/graphql';
export const ITEMS_PAGE_SIZE = 100; // GitHub's maximum for a connection page.
export const FIELDS_PAGE_SIZE = 50;
export const VIEWS_PAGE_SIZE = 50;
export const MAX_ITEM_PAGES = 50; // Safety stop: 50 x 100 = 5,000 items per project.
export const RATE_LIMIT_LOW = 300; // Points left (of 5,000 per hour) before we slow down.
export const CONCURRENCY = 2; // Projects loaded at once during a refresh.

export const TOKEN_URL =
  'https://github.com/settings/tokens/new?scopes=project,repo,read:org&description=Tasklane';
export const FINE_GRAINED_TOKEN_URL = 'https://github.com/settings/personal-access-tokens/new';
export const TOKENS_PAGE_URL = 'https://github.com/settings/tokens';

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

/** True when the input looks like a GitHub link, even an invalid one. */
export function matchesInput(input) {
  return /^(https?:\/\/)?(www\.)?github\.com(\/|$)/i.test(String(input ?? '').trim());
}

/**
 * Parses a pasted project URL into a source descriptor.
 * @returns {{ provider: 'github', key: string, ownerType: 'orgs'|'users', owner: string,
 *   number: number, view: number|null }}
 * @throws {TasklaneError} BAD_INPUT with a message that says what to paste instead
 */
export function parseSourceUrl(input) {
  const parsed = parseProjectUrl(input);
  if (!parsed.ok) throw new TasklaneError(ErrorKind.BAD_INPUT, parsed.error);
  return { provider: id, key: projectKey(parsed.value), ...parsed.value };
}

/** Stable local key for a project: "github:orgs/acme/5". */
export function projectKey({ ownerType, owner, number }) {
  return `${id}:${ownerType}/${owner.toLowerCase()}/${number}`;
}

/** Canonical project URL (without the view). */
export function projectUrl({ ownerType, owner, number }) {
  return `https://github.com/${ownerType}/${owner}/projects/${number}`;
}

/** Link to a saved source, used to open it and to load it again. */
export function sourceUrl(config) {
  return projectUrl(config);
}

/** One line about a saved source for the settings page. */
export function describeSource(config) {
  return `${config.ownerType === 'orgs' ? 'Organization' : 'User'} ${config.owner} · #${config.number}`;
}

/** Host permissions this provider needs. api.github.com is a required host, so none are optional. */
export function origins() {
  return [];
}

/** The saved settings that change what a refresh loads. */
export function sourceSettings(config) {
  return { statusFieldId: config.statusFieldId ?? null };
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
  if (!token) throw new TasklaneError(ErrorKind.UNAUTHORIZED, 'Connect your GitHub account first.');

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
    throw new TasklaneError(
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

  if (!response.ok) throw classifyError(response, body);

  const errors = Array.isArray(body?.errors) ? body.errors : [];
  const data = body?.data ?? null;
  if (errors.length > 0 && !(data && partialOk?.(data))) {
    throw classifyError(response, body);
  }
  if (!data) throw new TasklaneError(ErrorKind.GRAPHQL, 'GitHub returned an empty response. Try again.');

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

/**
 * Maps a failed response to a TasklaneError: an HTTP error, or a 200 whose
 * GraphQL `errors` array is the real answer.
 */
export function classifyError(response, body) {
  if (response.ok) return graphqlError(Array.isArray(body?.errors) ? body.errors : [], response.headers);
  return httpError(response.status, response.headers, body);
}

function httpError(status, headers, body) {
  const message = typeof body?.message === 'string' ? body.message : '';
  if (status === 401) {
    return new TasklaneError(ErrorKind.UNAUTHORIZED, 'Token is invalid or expired. Create a new one and reconnect.');
  }
  if (status === 403 || status === 429) {
    if (headers.get('x-ratelimit-remaining') === '0' || /rate limit/i.test(message)) {
      return rateLimitError(headers);
    }
    if (isSsoError(message, headers)) return ssoError();
    return new TasklaneError(ErrorKind.FORBIDDEN, 'GitHub refused the request (403). Check the token permissions.');
  }
  if (status >= 500) {
    return new TasklaneError(ErrorKind.SERVER, `GitHub had a problem (${status}). Try again in a minute.`);
  }
  return new TasklaneError(ErrorKind.GRAPHQL, `GitHub answered with an unexpected status (${status}).`);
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
    return new TasklaneError(
      ErrorKind.SCOPES,
      `Token is missing the \`${which === 'read:project' ? 'project' : which}\` scope. ` +
        'Create a token with the project, repo and read:org scopes.',
    );
  }
  if (types.includes('RATE_LIMITED')) return rateLimitError(headers);
  if (types.includes('NOT_FOUND')) {
    const msg = messages.find((m) => /could not resolve/i.test(m)) ?? '';
    if (/organization/i.test(msg)) {
      return new TasklaneError(ErrorKind.NOT_FOUND, 'Organization not found. Check the link.');
    }
    if (/user/i.test(msg)) return new TasklaneError(ErrorKind.NOT_FOUND, 'User not found. Check the link.');
    return new TasklaneError(
      ErrorKind.NOT_FOUND,
      'Project not found, or this token cannot see it. For private org projects the token needs ' +
        'the `read:org` scope and access to that organization.',
    );
  }
  if (messages.some((m) => /(not|n't) have permission|must have (write|admin) access/i.test(m))) {
    return new TasklaneError(ErrorKind.FORBIDDEN, "You don't have write access to this project.");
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
    return new TasklaneError(ErrorKind.FORBIDDEN, text);
  }
  // Fallback: show GitHub's own message, trimmed. It never contains the token.
  const first = messages.find(Boolean) ?? 'Unknown error';
  return new TasklaneError(ErrorKind.GRAPHQL, `GitHub error: ${first.slice(0, 200)}`);
}

function isSsoError(message, headers) {
  return /SAML/i.test(message) || /^required/i.test(headers?.get?.('x-github-sso') ?? '');
}

function ssoError() {
  return new TasklaneError(
    ErrorKind.SSO,
    'This organization uses SAML single sign-on. On your GitHub tokens page, click ' +
      '"Configure SSO" next to the token, then "Authorize" for the organization.',
  );
}

function rateLimitError(headers) {
  const reset = Number(headers?.get?.('x-ratelimit-reset'));
  const resetAt = Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000).toISOString() : null;
  const when = resetAt ? ` It resets at ${new Date(resetAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.` : '';
  return new TasklaneError(ErrorKind.RATE_LIMITED, `GitHub API rate limit reached.${when}`, { resetAt });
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
  if (!data.viewer?.login) throw new TasklaneError(ErrorKind.UNAUTHORIZED, 'Token is invalid or expired.');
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
  if (!node) throw new TasklaneError(ErrorKind.NOT_FOUND, 'Project not found, or this token cannot see it.');
  return { project: normalizeProject(node), rateLimit };
}

/** Reloads a project's metadata by node id (picks up renamed fields/options). */
export async function fetchProjectById(token, projectId) {
  const { data, rateLimit } = await graphql(token, PROJECT_BY_ID_QUERY, { id: projectId });
  if (!data.node?.id) {
    throw new TasklaneError(ErrorKind.NOT_FOUND, 'Project not found. It may have been deleted, or the token lost access.');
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
      if (err instanceof TasklaneError && err.kind === ErrorKind.SERVER && pageSize > 25) {
        pageSize = Math.floor(pageSize / 2);
        page--;
        continue;
      }
      throw err;
    }
    const conn = result.data.node?.items;
    if (!conn) throw new TasklaneError(ErrorKind.NOT_FOUND, 'Project not found, or this token cannot see it.');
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
// Provider interface (see providers/index.js)
// ---------------------------------------------------------------------------

/**
 * Checks the shape of a pasted token before any request.
 * @returns {{ token: string }}
 */
export function normalizeCredentials(input) {
  const token = String(input?.token ?? '').trim();
  if (!token) throw new TasklaneError(ErrorKind.BAD_INPUT, 'Paste a token first.');
  if (/\s/.test(token) || token.length < 20 || token.length > 255) {
    throw new TasklaneError(ErrorKind.BAD_INPUT, "That doesn't look like a GitHub token. Copy it again from GitHub.");
  }
  return { token };
}

/**
 * Validates the token and returns the account. A token without the
 * `project` scope is rejected; a read-only one is accepted with a warning.
 * @returns {Promise<{ id: string, login: string, name: string, avatarUrl: string,
 *   tokenType: string, scopes: string[]|null, warning: string|null }>}
 */
export async function fetchAccount(creds) {
  const { viewer, scopes } = await fetchViewer(creds.token);
  const problem = checkScopes(scopes);
  if (problem?.fatal) throw new TasklaneError(problem.kind, problem.message);
  return {
    id: viewer.login,
    login: viewer.login,
    name: viewer.name ?? '',
    avatarUrl: viewer.avatarUrl ?? '',
    tokenType: scopes === null ? 'fine-grained' : 'classic',
    scopes,
    warning: problem?.message ?? null,
  };
}

/**
 * Loads a project's metadata: title, status options in column order and the
 * single-select fields the user can pick as "status". By id first, so a
 * renamed owner or project still resolves; by URL parts if the id is gone.
 *
 * @returns {Promise<{ meta: object, settings: object, rateLimit: object|null }>}
 *   meta goes into the cache; settings are the resolved values to keep in
 *   the saved source (renames, the status field picked by default).
 */
export async function fetchSource(creds, config) {
  const rateLimits = [];
  let project = null;
  if (config.id) {
    try {
      const result = await fetchProjectById(creds.token, config.id);
      rateLimits.push(result.rateLimit);
      project = result.project;
    } catch (err) {
      if (err?.kind !== ErrorKind.NOT_FOUND) throw err;
    }
  }
  if (!project) {
    const result = await fetchProject(creds.token, config);
    rateLimits.push(result.rateLimit);
    project = result.project;
  }

  const statusField = resolveStatusField(project, config);
  const viewName = config.view ? project.views.find((v) => v.number === config.view)?.name ?? null : null;
  return {
    meta: {
      id: project.id,
      title: project.title,
      url: project.url,
      closed: project.closed,
      itemCount: project.itemCount,
      viewName,
      singleSelectFields: project.singleSelectFields,
      extraFields: project.extraFields,
      statusField: statusField
        ? { id: statusField.id, name: statusField.name, options: statusField.options, clearable: true }
        : null,
      choices: [
        {
          setting: 'statusFieldId',
          label: 'Status field',
          empty: 'No single-select fields',
          value: statusField?.id ?? null,
          options: project.singleSelectFields.map((f) => ({
            value: f.id,
            label: f.name,
            hint: f.options.map((o) => o.name).join(' → ') || 'This field has no options.',
          })),
        },
      ],
    },
    settings: {
      id: project.id,
      title: project.title,
      url: project.url,
      viewName,
      statusFieldId: statusField?.id ?? null,
      statusFieldName: statusField?.name ?? null,
    },
    rateLimit: lowestRateLimit(rateLimits),
  };
}

/**
 * Loads every item and keeps the ones assigned to the account.
 * @param {{ token: string }} creds
 * @param {{ config: object, meta: object }} source  meta from fetchSource
 * @param {{ login: string }} account
 * @returns {Promise<{ tasks: object[], hiddenCount: number, truncated: boolean, rateLimit: object|null }>}
 */
export async function fetchMyTasks(creds, { meta }, account) {
  const items = await fetchAllItems(creds.token, meta.id, meta.statusField?.name);
  const tasks = items.nodes
    .map((node) => normalizeItem(node, meta, meta.statusField))
    .filter((task) => task && isAssignedTo(task, account));
  return { tasks, hiddenCount: items.hiddenCount, truncated: items.truncated, rateLimit: items.rateLimit };
}

/** Any option of the status field can be set directly, and the status can be cleared. */
export async function getMoveTargets(creds, task, { meta }) {
  const options = meta.statusField?.options ?? [];
  return [...options.map((o) => ({ optionId: o.id, name: o.name, reachable: true })), { optionId: null, name: 'No status', reachable: true }];
}

/**
 * Sets the item's status. target.optionId === null clears it.
 * @returns {Promise<{ status: { optionId, name }|null, updatedAt: string }>}
 */
export async function moveTask(creds, task, target, { meta }) {
  const field = meta.statusField;
  const option = target.optionId == null ? null : field?.options.find((o) => o.id === target.optionId);
  if (!field || (target.optionId != null && !option)) {
    throw new TasklaneError(ErrorKind.BAD_INPUT, 'That status no longer exists. Refresh and try again.');
  }
  const { updatedAt } = await setItemStatus(creds.token, {
    projectId: meta.id,
    itemId: task.itemId,
    fieldId: field.id,
    optionId: option?.id ?? null,
  });
  return { status: option ? { optionId: option.id, name: option.name } : null, updatedAt };
}

function lowestRateLimit(list) {
  const known = list.filter(Boolean);
  if (known.length === 0) return null;
  return known.reduce((low, r) => (r.remaining < low.remaining ? r : low));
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
    key: `${id}:${project.id}:${node.id}`,
    provider: id,
    sourceId: project.id,
    itemId: node.id,
    databaseId: node.databaseId ?? null,
    projectId: project.id,
    type,
    title: c.title,
    displayId: c.number != null ? `#${c.number}` : null,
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
export function isAssignedTo(task, account) {
  const me = String(account?.login ?? '').toLowerCase();
  return task.assignees.some((a) => a.toLowerCase() === me);
}
