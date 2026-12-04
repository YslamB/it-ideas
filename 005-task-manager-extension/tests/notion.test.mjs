import { test } from 'node:test';
import assert from 'node:assert/strict';

import * as notion from '../tasklane/providers/notion.js';
import { isTaskDone } from '../tasklane/shared.js';
import { fixture, mockFetch, response } from './helpers.mjs';

const CREDS = { token: 'ntn_1234567890abcdefghijklmnopqrstuv' };
const ACCOUNT = { id: 'bot-1', login: 'Acme', name: 'Tasklane', me: { id: 'user-ada', name: 'Ada Lovelace' } };
const SOURCE = notion.parseSourceUrl('https://www.notion.so/acme/Sprint-board-1a2b3c4d5e6f4a1b8c9d0e1f2a3b4c5d');

function schemaRoutes() {
  return [
    { url: '/v1/databases/1a2b3c4d-5e6f-4a1b-8c9d-0e1f2a3b4c5d', reply: { body: fixture('notion-database') } },
    { url: '/v1/data_sources/9f8e7d6c-5b4a-4321-8fed-cba987654321', reply: { body: fixture('notion-data-source') } },
  ];
}

const properties = () => notion.listProperties(fixture('notion-data-source').properties);

// ---------------------------------------------------------------------------
// Schema → settings
// ---------------------------------------------------------------------------

test('schema → property defaults: Status, the assignee by name (not the first people property), Due, Priority, ID', () => {
  assert.deepEqual(notion.resolveSettings(properties()), {
    statusPropId: 's%3Ast',
    assigneePropId: 'ow%5E', // "Owner" wins over "Reviewer", which comes first
    duePropId: 'du%40', // "Due", not "Start"
    priorityPropId: 'pr%21',
    idPropId: 'id%23',
  });
});

test('saved settings win while the property exists; "" means none; a deleted property falls back to the default', () => {
  const resolved = notion.resolveSettings(properties(), { assigneePropId: 'rv%3D', duePropId: '', statusPropId: 'gone' });
  assert.equal(resolved.assigneePropId, 'rv%3D');
  assert.equal(resolved.duePropId, '');
  assert.equal(resolved.statusPropId, 's%3Ast');
  // A saved id with the wrong type is not accepted (Priority is a select, not people).
  assert.equal(notion.resolveSettings(properties(), { assigneePropId: 'pr%21' }).assigneePropId, 'ow%5E');
});

test('a select property named Status is used when there is no status property', () => {
  const props = [
    { id: 'title', name: 'Name', type: 'title' },
    { id: 'x', name: 'Stage', type: 'select', select: { options: [] } },
    { id: 'y', name: 'status', type: 'select', select: { options: [] } },
  ];
  assert.equal(notion.resolveSettings(props).statusPropId, 'y');
});

test('status vs select options: status groups decide "done"; select options leave it to the name', () => {
  const [status] = properties().filter((p) => p.type === 'status');
  const options = notion.statusOptions(status);
  assert.deepEqual(
    options.map((o) => [o.name, o.color, o.done]),
    [
      ['Not started', 'GRAY', false],
      ['In progress', 'BLUE', false],
      ['Review', 'PURPLE', false],
      ['Shipped', 'GREEN', true], // in the "Complete" group, even though the name is not "Done"
    ],
  );
  assert.equal(isTaskDone({ status: { name: 'Shipped', done: true } }), true);

  const select = { type: 'select', select: { options: [{ id: '1', name: 'Doing', color: 'yellow' }, { id: '2', name: 'Done', color: 'green' }] } };
  const selectOptions = notion.statusOptions(select);
  assert.equal(selectOptions[1].done, undefined);
  assert.equal(isTaskDone({ status: { name: selectOptions[1].name } }), true);
});

test('fetchSource: picks the data source, sends the API version, and exposes the pickers', async () => {
  const fetch = mockFetch(schemaRoutes());
  try {
    const { meta, settings } = await notion.fetchSource(CREDS, SOURCE);
    assert.equal(fetch.calls[0].headers['Notion-Version'], notion.NOTION_VERSION);
    assert.equal(fetch.calls[0].headers.Authorization, `Bearer ${CREDS.token}`);
    assert.equal(meta.title, 'Sprint board');
    assert.equal(meta.dataSourceId, '9f8e7d6c-5b4a-4321-8fed-cba987654321');
    assert.equal(meta.statusField.kind, 'status');
    assert.equal(meta.statusField.clearable, false);
    assert.deepEqual(meta.choices.map((c) => c.setting), ['statusPropId', 'assigneePropId', 'duePropId', 'priorityPropId', 'idPropId']);
    assert.equal(meta.choices.find((c) => c.setting === 'duePropId').none, 'None');
    assert.equal(settings.assigneePropId, 'ow%5E');
    assert.equal(settings.dataSourceName, null, 'only named when the database has several data sources');
  } finally {
    fetch.restore();
  }
});

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

test('object_not_found → "share the database with the integration", not "not found"', async () => {
  const fetch = mockFetch([{ url: '/v1/databases/', reply: { status: 404, body: fixture('notion-error-not-found') } }]);
  try {
    await assert.rejects(notion.fetchSource(CREDS, SOURCE), (err) => {
      return err.kind === 'notShared' && /••• → Connections → add your integration/.test(err.message) && !err.message.includes(CREDS.token);
    });
  } finally {
    fetch.restore();
  }
});

test('classifyError: unauthorized, restricted_resource, rate_limited, page-not-database, 5xx', () => {
  const classify = (status, body, headers) => notion.classifyError(response(status, headers), body);
  assert.equal(classify(401, { code: 'unauthorized' }).kind, 'unauthorized');
  assert.match(classify(403, { code: 'restricted_resource' }).message, /Read content, Update content and Read user information/);
  assert.equal(classify(429, { code: 'rate_limited' }, { 'retry-after': '2' }).kind, 'rateLimited');
  assert.match(classify(400, { code: 'validation_error', message: 'Provided ID abc is a page, not a database.' }).message, /Open as full page/);
  assert.equal(classify(502, { code: 'bad_gateway' }).kind, 'server');
});

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

test('people filter construction', () => {
  assert.deepEqual(notion.peopleFilter('ow%5E', 'user-ada'), { property: 'ow%5E', people: { contains: 'user-ada' } });
});

test('fetchMyTasks: server-side people filter, filter_properties, start_cursor pagination, trashed pages skipped', async () => {
  const fetch = mockFetch([
    ...schemaRoutes(),
    { method: 'POST', url: '/v1/data_sources/9f8e7d6c-5b4a-4321-8fed-cba987654321/query', reply: [{ body: fixture('notion-query-page1') }, { body: fixture('notion-query-page2') }] },
  ]);
  try {
    const { meta } = await notion.fetchSource(CREDS, SOURCE);
    const result = await notion.fetchMyTasks(CREDS, { config: SOURCE, meta }, ACCOUNT);
    const queries = fetch.calls.filter((c) => c.method === 'POST');
    assert.equal(queries.length, 2);
    assert.deepEqual(queries[0].body, { filter: { property: 'ow%5E', people: { contains: 'user-ada' } }, page_size: 100 });
    assert.equal(queries[1].body.start_cursor, 'cursor-2');
    const named = new URL(queries[0].url).searchParams.getAll('filter_properties');
    assert.deepEqual(named, ['Name', 'Status', 'Owner', 'Due', 'Priority', 'Task ID']);
    assert.deepEqual(result.tasks.map((t) => t.title), ['Write release notes', 'Ship it']);
    assert.equal(result.truncated, false);
  } finally {
    fetch.restore();
  }
});

test('fetchMyTasks asks for "which Notion user are you" instead of guessing', async () => {
  await assert.rejects(notion.fetchMyTasks(CREDS, { meta: { props: {} } }, { ...ACCOUNT, me: null }), (err) => {
    return err.kind === 'setup' && err.section === 'account-notion';
  });
});

test('normalizePage: the shared task shape', async () => {
  const fetch = mockFetch(schemaRoutes());
  let meta;
  try {
    ({ meta } = await notion.fetchSource(CREDS, SOURCE));
  } finally {
    fetch.restore();
  }
  const task = notion.normalizePage(fixture('notion-query-page1').results[0], meta);
  assert.deepEqual(task, {
    key: 'notion:1a2b3c4d5e6f4a1b8c9d0e1f2a3b4c5d:aaaa1111-0000-4000-8000-000000000001',
    provider: 'notion',
    sourceId: '1a2b3c4d5e6f4a1b8c9d0e1f2a3b4c5d',
    itemId: 'aaaa1111-0000-4000-8000-000000000001',
    type: 'TASK',
    title: 'Write release notes',
    displayId: 'TASK-42',
    number: null,
    url: 'https://www.notion.so/Write-release-notes-aaaa1111000040008000000000000001',
    state: 'OPEN',
    stateReason: null,
    isDraft: false,
    repo: null,
    assignees: ['user-ada'],
    labels: [],
    updatedAt: '2026-12-02T10:00:00.000Z',
    status: { optionId: 'opt-doing', name: 'In progress', done: false },
    priority: { name: 'High', color: 'RED', rank: 0 },
    dueDate: '2026-12-04',
    estimate: null,
    iteration: null,
  });
  assert.equal(notion.normalizePage(fixture('notion-query-page1').results[1], meta), null, 'in_trash');
  assert.equal(notion.isAssignedTo(task, ACCOUNT), true);
});

// ---------------------------------------------------------------------------
// Moving
// ---------------------------------------------------------------------------

test('moveTask sets a status property by option id', async () => {
  const fetch = mockFetch([{ method: 'PATCH', url: '/v1/pages/page-1', reply: { body: { id: 'page-1', last_edited_time: '2026-12-04T10:00:00.000Z' } } }]);
  try {
    const field = { id: 's%3Ast', kind: 'status', clearable: false, options: [{ id: 'opt-done', name: 'Shipped', done: true }] };
    const result = await notion.moveTask(CREDS, { itemId: 'page-1' }, { optionId: 'opt-done' }, { meta: { statusField: field } });
    assert.deepEqual(fetch.calls[0].body, { properties: { 's%3Ast': { status: { id: 'opt-done' } } } });
    assert.deepEqual(result, { status: { optionId: 'opt-done', name: 'Shipped', done: true }, updatedAt: '2026-12-04T10:00:00.000Z' });
  } finally {
    fetch.restore();
  }
});

test('moveTask sets or clears a select property; a status property cannot be cleared', async () => {
  const fetch = mockFetch([{ method: 'PATCH', url: '/v1/pages/page-1', reply: { body: { id: 'page-1' } } }]);
  try {
    const select = { id: 'sel', kind: 'select', clearable: true, options: [{ id: 'o1', name: 'Doing' }] };
    await notion.moveTask(CREDS, { itemId: 'page-1' }, { optionId: 'o1' }, { meta: { statusField: select } });
    await notion.moveTask(CREDS, { itemId: 'page-1' }, { optionId: null }, { meta: { statusField: select } });
    assert.deepEqual(fetch.calls[0].body, { properties: { sel: { select: { id: 'o1' } } } });
    assert.deepEqual(fetch.calls[1].body, { properties: { sel: { select: null } } });

    const status = { id: 'st', kind: 'status', clearable: false, options: [] };
    await assert.rejects(notion.moveTask(CREDS, { itemId: 'page-1' }, { optionId: null }, { meta: { statusField: status } }), /no longer exists/);
    const targets = await notion.getMoveTargets(CREDS, {}, { meta: { statusField: { ...select } } });
    assert.deepEqual(targets.at(-1), { optionId: null, name: 'No status', reachable: true });
  } finally {
    fetch.restore();
  }
});

test('fetchPeople lists people only (no bots), sorted by name', async () => {
  const fetch = mockFetch([{ url: '/v1/users?', reply: { body: fixture('notion-users') } }]);
  try {
    assert.deepEqual(await notion.fetchPeople(CREDS), [
      { id: 'user-ada', name: 'Ada Lovelace', email: 'ada@example.com' },
      { id: 'user-bob', name: 'Bob', email: 'bob@example.com' },
    ]);
  } finally {
    fetch.restore();
  }
});

test('integration secrets are checked before any request', () => {
  assert.throws(() => notion.normalizeCredentials({ token: 'ghp_wrong_kind_of_token_xxxxxxxx' }), /ntn_/);
  assert.deepEqual(notion.normalizeCredentials({ token: ` ${CREDS.token} ` }), CREDS);
  assert.deepEqual(notion.normalizeCredentials({ token: 'secret_abcdefghijklmnopqrstuvwxyz0123' }), { token: 'secret_abcdefghijklmnopqrstuvwxyz0123' });
});
