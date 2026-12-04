import { test } from 'node:test';
import assert from 'node:assert/strict';

import { migrateStorage } from '../tasklane/migrate.js';
import { flattenTasks } from '../tasklane/shared.js';

// What a v0.1.0 user has in storage.
function v010() {
  return {
    local: {
      token: 'ghp_0123456789abcdefghijklmnopqrstuvwxyz',
      account: { login: 'octocat', name: 'The Octocat', avatarUrl: 'https://avatars.githubusercontent.com/u/1', tokenType: 'classic', scopes: ['project'], warning: null },
      cache: {
        fetchedAt: 1_796_000_000_000,
        login: 'octocat',
        rateLimit: { remaining: 4900, resetAt: '2026-12-04T12:00:00Z', low: false },
        authError: null,
        offline: false,
        lastError: null,
        projects: {
          'orgs/acme/5': {
            fetchedAt: 1_796_000_000_000,
            meta: { id: 'PVT_1', title: 'Roadmap', statusField: { id: 'F', name: 'Status', options: [{ id: 'a', name: 'Todo', color: 'GRAY' }] } },
            tasks: [
              { key: 'PVT_1:PVTI_1', itemId: 'PVTI_1', projectId: 'PVT_1', type: 'ISSUE', title: 'Fix', number: 123, repo: 'acme/web', labels: [], assignees: ['octocat'], status: { optionId: 'a', name: 'Todo' } },
              { key: 'PVT_1:PVTI_2', itemId: 'PVTI_2', projectId: 'PVT_1', type: 'DRAFT_ISSUE', title: 'Draft', number: null, repo: null, labels: [], assignees: ['octocat'], status: null },
            ],
            error: null,
          },
        },
      },
      ui: { tab: 'orgs/acme/5', collapsed: { done: true } },
    },
    sync: {
      projects: [{ key: 'orgs/acme/5', ownerType: 'orgs', owner: 'acme', number: 5, view: null, id: 'PVT_1', title: 'Roadmap', nickname: 'RM', statusFieldId: 'F', statusFieldName: 'Status' }],
    },
  };
}

/** Applies a migration result to plain objects, the way background.js applies it to storage. */
function apply(stored, changes) {
  const local = { ...stored.local, ...changes.local.set };
  for (const key of changes.local.remove) delete local[key];
  return { local, sync: { ...stored.sync, ...changes.sync.set } };
}

test('v0.1.0 → v0.2.0: token, account, projects, cache and UI tab move to the provider shape', () => {
  const stored = v010();
  const changes = migrateStorage(stored);
  const after = apply(stored, changes);

  assert.deepEqual(after.local.credentials, { github: { token: stored.local.token } });
  assert.equal('token' in after.local, false, 'the old token key is removed');
  assert.equal(after.local.account.github.login, 'octocat');
  assert.equal(after.local.account.github.id, 'octocat');

  const [project] = after.sync.projects;
  assert.equal(project.key, 'github:orgs/acme/5');
  assert.equal(project.provider, 'github');
  assert.equal(project.nickname, 'RM');
  assert.equal(project.statusFieldId, 'F');

  assert.equal(after.local.cache.providers.github.login, 'octocat');
  assert.deepEqual(after.local.cache.providers.github.rateLimit, stored.local.cache.rateLimit);
  assert.equal(after.local.ui.tab, 'github:orgs/acme/5');
  assert.deepEqual(after.local.ui.collapsed, { done: true });
});

test('the migrated cache is still valid: the popup shows the same tasks with no refresh', () => {
  const stored = v010();
  const after = apply(stored, migrateStorage(stored));
  const tasks = flattenTasks(after.local.cache, after.sync.projects);
  assert.equal(tasks.length, 2);
  assert.deepEqual(
    tasks.map((t) => [t.key, t.provider, t.sourceId, t.displayId, t.projectKey]),
    [
      ['github:PVT_1:PVTI_1', 'github', 'PVT_1', '#123', 'github:orgs/acme/5'],
      ['github:PVT_1:PVTI_2', 'github', 'PVT_1', null, 'github:orgs/acme/5'],
    ],
  );
  assert.deepEqual(tasks[0].status, { optionId: 'a', name: 'Todo' });
});

test('migration is idempotent and leaves new installs alone', () => {
  const stored = v010();
  const once = apply(stored, migrateStorage(stored));
  assert.equal(migrateStorage(once), null);
  assert.equal(migrateStorage({ local: {}, sync: {} }), null);
});

test('a token that is already in credentials is not overwritten', () => {
  const changes = migrateStorage({ local: { token: 'ghp_old_token_value_xxxxxxxx', credentials: { github: { token: 'ghp_new' } } }, sync: {} });
  assert.equal(changes.local.set.credentials, undefined);
  assert.deepEqual(changes.local.remove, ['token']);
});
