import { test } from 'node:test';
import assert from 'node:assert/strict';

import * as github from '../tasklane/providers/github.js';
import * as jira from '../tasklane/providers/jira.js';
import * as notion from '../tasklane/providers/notion.js';
import { PROVIDERS } from '../tasklane/providers/index.js';
import {
  groupTasks,
  branchName,
  matchesQuery,
  badgeText,
  isTaskUrl,
  initials,
  isTaskDone,
  DEFAULT_PREFS,
} from '../tasklane/shared.js';
import { fixture, mockFetch, response } from './helpers.mjs';

// Fields every normalized task has, whatever the provider.
const SHARED_FIELDS = [
  'key', 'provider', 'sourceId', 'itemId', 'type', 'title', 'displayId', 'url', 'state',
  'assignees', 'labels', 'updatedAt', 'status', 'priority', 'dueDate', 'estimate', 'iteration',
];

test('every provider exports the same interface', () => {
  const api = [
    'id', 'label', 'icon', 'CONCURRENCY', 'normalizeCredentials', 'origins', 'fetchAccount', 'matchesInput',
    'parseSourceUrl', 'sourceUrl', 'describeSource', 'sourceSettings', 'fetchSource', 'fetchMyTasks',
    'getMoveTargets', 'moveTask', 'classifyError', 'isAssignedTo',
  ];
  for (const [id, provider] of Object.entries(PROVIDERS)) {
    for (const name of api) assert.ok(name in provider, `${id} exports ${name}`);
    assert.equal(provider.id, id);
    assert.match(provider.icon, /^<svg [^>]*viewBox="0 0 16 16"/);
    assert.doesNotMatch(provider.icon, /https?:|<script|on\w+=/i, 'icons are inline and inert');
  }
});

test('github: items normalize to the shared shape; archived and other people\'s items are dropped', async () => {
  const project = {
    id: 'PVT_1',
    url: 'https://github.com/orgs/acme/projects/5',
    singleSelectFields: [{ id: 'PVTSSF_prio', name: 'Priority', options: [{ id: 'p0', name: 'P0', color: 'RED' }, { id: 'p1', name: 'P1', color: 'ORANGE' }] }],
    extraFields: { priority: 'PVTSSF_prio', iteration: null, estimate: null, due: 'PVTF_due' },
    statusField: { id: 'F', name: 'Status', options: [{ id: '47fc9ee4', name: 'In Progress', color: 'YELLOW' }] },
  };
  const fetch = mockFetch([{ method: 'POST', url: 'https://api.github.com/graphql', reply: { body: fixture('github-items') } }]);
  try {
    const { tasks, rateLimit } = await github.fetchMyTasks({ token: 'ghp_x' }, { meta: project }, { login: 'octocat' });
    assert.equal(rateLimit.remaining, 4980);
    assert.equal(tasks.length, 1, 'the draft is hubot\'s and the archived item is skipped');
    const [task] = tasks;
    for (const field of SHARED_FIELDS) assert.ok(field in task, `github task has ${field}`);
    assert.equal(task.key, 'github:PVT_1:PVTI_1');
    assert.equal(task.displayId, '#123');
    assert.deepEqual(task.status, { optionId: '47fc9ee4', name: 'In Progress' });
    assert.deepEqual(task.priority, { name: 'P1', color: 'ORANGE', rank: 1 });
    assert.equal(task.dueDate, '2026-12-05');
  } finally {
    fetch.restore();
  }
});

test('jira and notion tasks have the same shared fields', () => {
  const jiraTask = jira.normalizeIssue(fixture('jira-search-page1').issues[0], { id: 's', statusField: { options: [] }, extraFields: {} }, 'https://acme.atlassian.net');
  const notionMeta = { id: 'db', statusField: null, props: { title: { id: 'title' }, assignee: { id: 'ow%5E' }, due: null, priority: null, uniqueId: null } };
  const notionTask = notion.normalizePage(fixture('notion-query-page1').results[0], notionMeta);
  for (const field of SHARED_FIELDS) {
    assert.ok(field in jiraTask, `jira task has ${field}`);
    assert.ok(field in notionTask, `notion task has ${field}`);
  }
  assert.equal(notionTask.displayId, null, 'no ID property picked → no displayId');
});

test('github: classifyError keeps the v0.1.0 behavior (401, SSO, rate limit, NOT_FOUND)', () => {
  assert.equal(github.classifyError(response(401), {}).kind, 'unauthorized');
  assert.equal(github.classifyError(response(403, { 'x-ratelimit-remaining': '0' }), {}).kind, 'rateLimited');
  assert.equal(github.classifyError(response(200), { errors: [{ message: 'Resource protected by organization SAML enforcement.' }] }).kind, 'sso');
  assert.equal(github.classifyError(response(200), { errors: [{ type: 'NOT_FOUND', message: "Could not resolve to an Organization with the login of 'x'." }] }).message, 'Organization not found. Check the link.');
});

// ---------------------------------------------------------------------------
// "All" view grouping
// ---------------------------------------------------------------------------

test('"All" groups statuses by name across providers, in the first source\'s order, "No status" first', () => {
  const githubOptions = [
    { id: 'g1', name: 'Todo', color: 'GRAY' },
    { id: 'g2', name: 'In Progress', color: 'YELLOW' },
    { id: 'g3', name: 'Done', color: 'GREEN' },
  ];
  const jiraColumns = [
    { id: 'col:To Do', name: 'To Do', color: 'GRAY', done: false },
    { id: 'col:In progress', name: 'IN PROGRESS', color: 'YELLOW', done: false },
    { id: 'col:Released', name: 'Released', color: 'GREEN', done: true },
  ];
  const tasks = [
    { key: 'a', title: 'gh', labels: [], updatedAt: '2026-12-01', status: { optionId: 'g2', name: 'In Progress' } },
    { key: 'b', title: 'jira', labels: [], updatedAt: '2026-12-02', status: { optionId: 'col:In progress', name: 'IN PROGRESS', done: false } },
    { key: 'c', title: 'jira done', labels: [], updatedAt: '2026-12-03', status: { optionId: 'col:Released', name: 'Released', done: true } },
    { key: 'd', title: 'none', labels: [], updatedAt: '2026-12-04', status: null },
  ];
  const groups = groupTasks(tasks, [githubOptions, jiraColumns], 'updated');
  assert.deepEqual(
    groups.map((g) => [g.name, g.done, g.tasks.map((t) => t.key)]),
    [
      ['No status', false, ['d']],
      ['In Progress', false, ['b', 'a']],
      ['Released', true, ['c']],
    ],
  );
});

test('done-ness: explicit flags (Jira category, Notion group) win over the column name', () => {
  assert.equal(isTaskDone({ status: { name: 'Released', done: true } }), true);
  assert.equal(isTaskDone({ status: { name: 'Done', done: false } }), false);
  assert.equal(isTaskDone({ status: { name: '✅ Done' } }), true);
  assert.equal(badgeText([{ state: 'OPEN', status: { name: 'Released', done: true } }, { state: 'OPEN', status: null }], DEFAULT_PREFS), '1');
});

// ---------------------------------------------------------------------------
// Copy menu, search, links
// ---------------------------------------------------------------------------

test('branch names use displayId', () => {
  assert.equal(branchName({ displayId: '#123', title: 'Fix login redirect' }), '123-fix-login-redirect');
  assert.equal(branchName({ displayId: 'PROJ-123', title: 'Fix login redirect' }), 'PROJ-123-fix-login-redirect');
  assert.equal(branchName({ displayId: null, type: 'DRAFT_ISSUE', title: 'Café menu' }), 'draft-cafe-menu');
  assert.equal(branchName({ displayId: null, type: 'TASK', title: '日本語' }), 'task-task');
  assert.ok(branchName({ displayId: 'PROJ-1', title: 'a '.repeat(60) }).length <= 50);
});

test('search matches displayId, repo#number and labels', () => {
  const t = { title: 'Fix login', repo: 'acme/web', number: 123, displayId: '#123', labels: [{ name: 'bug' }] };
  assert.equal(matchesQuery(t, 'acme/web#123'), true);
  assert.equal(matchesQuery({ title: 'Update footer', displayId: 'WEB-124', labels: [] }, 'web-124'), true);
  assert.equal(matchesQuery({ title: 'Update footer', displayId: 'WEB-124', labels: [] }, 'web-125'), false);
});

test('only task hosts are opened', () => {
  assert.equal(isTaskUrl('https://github.com/acme/web/issues/1'), true);
  assert.equal(isTaskUrl('https://acme.atlassian.net/browse/WEB-1'), true);
  assert.equal(isTaskUrl('https://www.notion.so/Task-abc'), true);
  assert.equal(isTaskUrl('https://acme.notion.site/Task-abc'), true);
  assert.equal(isTaskUrl('https://app.notion.com/p/Task-abc'), true);
  assert.equal(isTaskUrl('https://notion.com.evil.example/Task-abc'), false);
  assert.equal(isTaskUrl('http://github.com/acme'), false);
  assert.equal(isTaskUrl('https://evil.example/atlassian.net'), false);
  assert.equal(isTaskUrl('javascript:alert(1)'), false);
});

test('initials avatars', () => {
  assert.equal(initials('Ada Lovelace'), 'AL');
  assert.equal(initials('octocat'), 'O');
  assert.equal(initials('ada.lovelace@example.com'), 'AC');
  assert.equal(initials(''), '?');
});
