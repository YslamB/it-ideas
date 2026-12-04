import { test } from 'node:test';
import assert from 'node:assert/strict';

import * as jira from '../tasklane/providers/jira.js';
import { pickStepTarget } from '../tasklane/shared.js';
import { fixture, mockFetch, response } from './helpers.mjs';

const CREDS = { site: 'https://acme.atlassian.net', email: 'ada@example.com', apiToken: 'ATATT3xFfGF0-test-token-value' };
const ACCOUNT = { id: '5b10ac8d82e05b22cc7d4ef5', login: 'ada@example.com', name: 'Ada Lovelace' };
const BOARD = jira.parseSourceUrl('https://acme.atlassian.net/jira/software/projects/WEB/boards/12');

function statusesById() {
  return new Map(fixture('jira-statuses').map((s) => [s.id, s]));
}

function boardRoutes() {
  return [
    { url: '/rest/api/3/status', reply: { body: fixture('jira-statuses') } },
    { url: '/rest/api/3/field', reply: { body: fixture('jira-fields') } },
    { url: '/rest/api/3/project/WEB/statuses', reply: { body: fixture('jira-project-statuses') } },
    { url: /\/rest\/api\/3\/project\/WEB$/, reply: { body: fixture('jira-project') } },
    { url: /\/rest\/agile\/1\.0\/board\/12$/, reply: { body: fixture('jira-board') } },
    { url: '/rest/agile/1.0/board/12/configuration', reply: { body: fixture('jira-board-configuration') } },
  ];
}

// ---------------------------------------------------------------------------
// Columns
// ---------------------------------------------------------------------------

test('board configuration → columns in board order, each with its status ids', () => {
  const columns = jira.boardColumns(fixture('jira-board-configuration'), statusesById());
  assert.deepEqual(
    columns.map((c) => [c.name, c.statusIds, c.done, c.color]),
    [
      ['To Do', ['10000'], false, 'GRAY'],
      ['Doing', ['10001', '10002'], false, 'YELLOW'],
      ['Done', ['10003', '10004'], true, 'GREEN'],
    ],
  );
  // "Backlog" has no statuses: no issue can be in it, so it is left out.
});

test('project statuses → merged across issue types, ordered To Do → In Progress → Done', () => {
  const options = jira.projectStatusOptions(fixture('jira-project-statuses'));
  assert.deepEqual(
    options.map((o) => [o.name, o.done]),
    [
      ['To Do', false],
      ['In Progress', false],
      ['In Review', false],
      ['Done', true],
      ["Won't Do", true],
    ],
  );
});

test('fetchSource: board mode, board filter, extra fields and the board/project picker', async () => {
  const fetch = mockFetch(boardRoutes());
  try {
    const { meta, settings } = await jira.fetchSource(CREDS, BOARD);
    assert.equal(meta.mode, 'board');
    assert.equal(meta.filterId, '10040');
    assert.equal(meta.title, 'WEB board');
    assert.deepEqual(meta.extraFields, { estimate: 'customfield_10016', sprint: 'customfield_10020' });
    assert.equal(meta.statusField.lazyTargets, true);
    assert.equal(meta.statusField.clearable, false);
    assert.deepEqual(meta.statusField.options.map((o) => o.name), ['To Do', 'Doing', 'Done']);
    assert.deepEqual(meta.choices[0].options.map((o) => o.value), ['board', 'project']);
    assert.equal(settings.mode, 'board');
    const auth = fetch.calls[0].headers.Authorization;
    assert.equal(auth, `Basic ${Buffer.from(`${CREDS.email}:${CREDS.apiToken}`).toString('base64')}`);
  } finally {
    fetch.restore();
  }
});

test('fetchSource: a link from another site says which site is connected', async () => {
  const other = jira.parseSourceUrl('https://other.atlassian.net/browse/WEB');
  await assert.rejects(jira.fetchSource(CREDS, other), (err) => err.kind === 'badInput' && /other\.atlassian\.net.*acme\.atlassian\.net/.test(err.message));
});

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

test('fetchMyTasks: enhanced JQL search, paginated with nextPageToken, only the needed fields', async () => {
  const fetch = mockFetch([...boardRoutes(), { method: 'POST', url: '/rest/api/3/search/jql', reply: [{ body: fixture('jira-search-page1') }, { body: fixture('jira-search-page2') }] }]);
  try {
    const { meta } = await jira.fetchSource(CREDS, BOARD);
    const result = await jira.fetchMyTasks(CREDS, { config: BOARD, meta, prefs: { hideDone: true } }, ACCOUNT);
    const searches = fetch.calls.filter((c) => c.url.endsWith('/rest/api/3/search/jql'));
    assert.equal(searches.length, 2);
    assert.equal(searches[0].body.jql, 'assignee = currentUser() AND filter = 10040 AND statusCategory != Done ORDER BY updated DESC');
    assert.equal(searches[0].body.nextPageToken, undefined);
    assert.equal(searches[1].body.nextPageToken, 'CAEaAggD');
    assert.deepEqual(searches[0].body.fields, [...jira.TASK_FIELDS, 'customfield_10016', 'customfield_10020']);
    assert.equal(fetch.calls.some((c) => /\/rest\/api\/3\/search(\?|$)/.test(c.url)), false, 'the deprecated search endpoint is never used');
    assert.equal(result.truncated, false);
    assert.deepEqual(result.tasks.map((t) => t.displayId), ['WEB-123', 'WEB-124']);
  } finally {
    fetch.restore();
  }
});

test('normalizeIssue: the shared task shape, with the status mapped to its board column', () => {
  const meta = {
    id: 'acme.atlassian.net/board/12',
    statusField: { options: jira.boardColumns(fixture('jira-board-configuration'), statusesById()) },
    extraFields: { estimate: 'customfield_10016', sprint: 'customfield_10020' },
  };
  const task = jira.normalizeIssue(fixture('jira-search-page1').issues[0], meta, 'https://acme.atlassian.net');
  assert.deepEqual(task, {
    key: 'jira:acme.atlassian.net/board/12:20001',
    provider: 'jira',
    sourceId: 'acme.atlassian.net/board/12',
    itemId: '20001',
    type: 'TASK',
    issueType: 'Bug',
    title: 'Fix login redirect',
    displayId: 'WEB-123',
    number: null,
    url: 'https://acme.atlassian.net/browse/WEB-123',
    state: 'OPEN',
    stateReason: null,
    isDraft: false,
    repo: null,
    assignees: ['5b10ac8d82e05b22cc7d4ef5'],
    labels: [
      { name: 'auth', color: null },
      { name: 'frontend', color: null },
    ],
    updatedAt: '2026-12-01T09:30:00.000Z',
    status: { optionId: 'col:Doing', name: 'Doing', done: false },
    priority: { name: 'High', color: 'ORANGE', rank: 3 },
    dueDate: '2026-12-05',
    estimate: '3',
    iteration: 'Sprint 12',
  });
  assert.equal(jira.isAssignedTo(task, ACCOUNT), true);
  assert.equal(jira.isAssignedTo(task, { id: 'someone-else' }), false);
});

test('buildJql: a project source scopes by project; "Show Done" drops the category filter', () => {
  const config = jira.parseSourceUrl('https://acme.atlassian.net/browse/WEB');
  assert.equal(jira.buildJql(config, { mode: 'project' }, { hideDone: false }), 'assignee = currentUser() AND project = "WEB" ORDER BY updated DESC');
});

// ---------------------------------------------------------------------------
// Transitions and ← / →
// ---------------------------------------------------------------------------

const COLUMNS = jira.boardColumns(fixture('jira-board-configuration'), statusesById());
const TASK = { key: 'k', displayId: 'WEB-124', url: 'https://acme.atlassian.net/browse/WEB-124', status: { optionId: 'col:To Do', name: 'To Do' } };

test('transitions → which columns the issue can reach, with a reason for the others', () => {
  const targets = jira.transitionTargets(COLUMNS, fixture('jira-transitions').transitions, TASK);
  assert.deepEqual(targets, [
    { optionId: 'col:To Do', name: 'To Do', reachable: true, current: true },
    { optionId: 'col:Doing', name: 'Doing', reachable: true, transitionId: '21' },
    { optionId: 'col:Done', name: 'Done', reachable: true, transitionId: '31' },
  ]);

  const onlyStart = [fixture('jira-transitions').transitions[0]];
  const fromDoing = { ...TASK, status: { optionId: 'col:Doing', name: 'Doing' } };
  const blocked = jira.transitionTargets(COLUMNS, onlyStart, fromDoing);
  assert.deepEqual(blocked[0], { optionId: 'col:To Do', name: 'To Do', reachable: false, reason: 'No transition from Doing to To Do in this workflow.' });
  assert.equal(blocked[2].reachable, false);
});

test('← / → pick the nearest reachable column, skipping unreachable ones', () => {
  const options = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
  const targets = [
    { optionId: 'a', reachable: true },
    { optionId: 'b', reachable: true, current: true },
    { optionId: 'c', reachable: false },
    { optionId: 'd', reachable: true },
  ];
  assert.equal(pickStepTarget(options, 'b', +1, targets).id, 'd', '→ skips the unreachable c');
  assert.equal(pickStepTarget(options, 'b', -1, targets).id, 'a');
  assert.equal(pickStepTarget(options, 'd', +1, targets), null, 'nothing to the right');
  assert.equal(pickStepTarget(options, 'a', -1, [{ optionId: 'b', reachable: false }]), null);
  // Without targets (GitHub, Notion) every column is reachable.
  assert.equal(pickStepTarget(options, 'b', +1).id, 'c');
  // From "No status", → goes to the first column and ← does nothing.
  assert.equal(pickStepTarget(options, null, +1).id, 'a');
  assert.equal(pickStepTarget(options, null, -1), null);
});

test('moveTask runs the transition that leads to the target column', async () => {
  const fetch = mockFetch([
    { url: '/rest/api/3/issue/WEB-124/transitions', reply: { body: fixture('jira-transitions') } },
    { method: 'POST', url: '/rest/api/3/issue/WEB-124/transitions', reply: { status: 204, body: null } },
  ]);
  try {
    const meta = { statusField: { options: COLUMNS } };
    const result = await jira.moveTask(CREDS, TASK, { optionId: 'col:Doing' }, { meta });
    assert.deepEqual(result.status, { optionId: 'col:Doing', name: 'Doing', done: false });
    assert.deepEqual(fetch.calls.at(-1).body, { transition: { id: '21' } });
  } finally {
    fetch.restore();
  }
});

test('moveTask to a column no transition reaches fails with noTransition and the issue link', async () => {
  const fetch = mockFetch([{ url: '/transitions', reply: { body: { transitions: [] } } }]);
  try {
    const meta = { statusField: { options: COLUMNS } };
    await assert.rejects(jira.moveTask(CREDS, TASK, { optionId: 'col:Done' }, { meta }), (err) => {
      return err.kind === 'noTransition' && err.url === TASK.url && /No transition from To Do to Done/.test(err.message);
    });
  } finally {
    fetch.restore();
  }
});

test('a transition with required fields (400 + errors) asks to finish the move in Jira', async () => {
  const fetch = mockFetch([
    { url: '/transitions', reply: { body: fixture('jira-transitions') } },
    { method: 'POST', url: '/transitions', reply: { status: 400, body: { errorMessages: [], errors: { resolution: 'Resolution is required.' } } } },
  ]);
  try {
    const meta = { statusField: { options: COLUMNS } };
    await assert.rejects(jira.moveTask(CREDS, TASK, { optionId: 'col:Done' }, { meta }), (err) => {
      return err.kind === 'needsFields' && err.url === TASK.url && /needs extra fields in Jira/.test(err.message);
    });
  } finally {
    fetch.restore();
  }
});

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

test('classifyError: 401, 403, CAPTCHA, 404, 429, transition 400, JQL 400, 5xx', () => {
  const kind = (status, body = {}, headers = {}) => jira.classifyError(response(status, headers), body);
  assert.equal(kind(401).kind, 'unauthorized');
  assert.match(kind(401).message, /API token/);
  assert.equal(kind(403, { errorMessages: ['You do not have permission to view this board.'] }).kind, 'forbidden');
  assert.match(kind(403, { errorMessages: ['You do not have permission to view this board.'] }).message, /Jira says: You do not have permission/);
  assert.equal(kind(403, {}, { 'x-seraph-loginreason': 'AUTHENTICATION_DENIED,CAPTCHA_CHALLENGE' }).kind, 'unauthorized');
  assert.equal(kind(404).kind, 'notFound');

  const limited = kind(429, {}, { 'retry-after': '30' });
  assert.equal(limited.kind, 'rateLimited');
  assert.ok(Date.parse(limited.retryAt) > Date.now() + 25_000);

  assert.equal(kind(400, { errors: { resolution: 'Resolution is required.' } }).kind, 'needsFields');
  assert.equal(kind(400, { errorMessages: ["The value 'NOPE' does not exist for the field 'project'."], errors: {} }).kind, 'notFound');
  assert.equal(kind(400, { errorMessages: ['Error in the JQL Query.'], errors: {} }).kind, 'badInput');
  assert.equal(kind(503).kind, 'server');
});

test('credentials: email and token are checked before any request; secrets never appear in messages', () => {
  assert.throws(() => jira.normalizeCredentials({ site: 'acme', email: 'nope', apiToken: 'x'.repeat(30) }), /email address/);
  assert.throws(() => jira.normalizeCredentials({ site: 'acme', email: 'a@b.co', apiToken: 'short' }), /API token/);
  const secret = `ATATT${'s'.repeat(20)} with space`;
  assert.throws(() => jira.normalizeCredentials({ site: 'acme', email: 'a@b.co', apiToken: secret }), (err) => !err.message.includes('ATATT'));
  for (const status of [400, 401, 403, 404, 500]) {
    assert.ok(!jira.classifyError(response(status), {}).message.includes(CREDS.apiToken));
  }
  const creds = jira.normalizeCredentials({ site: ' acme ', email: ' a@b.co ', apiToken: ` ${'t'.repeat(30)} ` });
  assert.deepEqual(creds, { site: 'https://acme.atlassian.net', email: 'a@b.co', apiToken: 't'.repeat(30) });
  assert.deepEqual(jira.origins(creds), ['https://acme.atlassian.net/*']);
});

test('fetchAccount reads /myself', async () => {
  const fetch = mockFetch([{ url: '/rest/api/3/myself', reply: { body: fixture('jira-myself') } }]);
  try {
    assert.deepEqual(await jira.fetchAccount(CREDS), {
      id: '5b10ac8d82e05b22cc7d4ef5',
      login: 'ada@example.com',
      name: 'Ada Lovelace',
      avatarUrl: '',
      site: 'https://acme.atlassian.net',
    });
  } finally {
    fetch.restore();
  }
});
