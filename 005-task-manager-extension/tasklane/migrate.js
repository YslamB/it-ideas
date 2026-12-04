// Tasklane: storage migration from v0.1.0 (GitHub only) to v0.2.0 (providers).
//
// Pure: it takes what is in storage and returns what to write, so it is
// unit-tested in Node. It is idempotent, so running it on data that is
// already migrated changes nothing.
//
// v0.1.0 → v0.2.0
//   local.token                        → local.credentials.github.token
//   local.account  { login, … }        → local.account.github { id: login, login, … }
//   sync.projects  [{ key: 'orgs/a/5' }] → [{ key: 'github:orgs/a/5', provider: 'github' }]
//   local.cache    { login, projects, rateLimit, authError, offline, lastError }
//                  → { fetchedAt, projects (re-keyed, tasks re-keyed), providers: { github: { … } } }
//   local.ui.tab   'orgs/a/5'          → 'github:orgs/a/5'

export const LEGACY_TOKEN_KEY = 'token';
const GITHUB = 'github';

/**
 * @param {{ local: object, sync: object }} stored  values read from storage
 *   (local: token, credentials, account, cache, ui; sync: projects)
 * @returns {{ local: { set: object, remove: string[] }, sync: { set: object } } | null}
 *   null when there is nothing to migrate
 */
export function migrateStorage({ local = {}, sync = {} }) {
  const localSet = {};
  const remove = [];
  const syncSet = {};

  const token = local[LEGACY_TOKEN_KEY];
  if (typeof token === 'string' && token) {
    const credentials = local.credentials ?? {};
    if (!credentials[GITHUB]?.token) localSet.credentials = { ...credentials, [GITHUB]: { token } };
  }
  if (LEGACY_TOKEN_KEY in local) remove.push(LEGACY_TOKEN_KEY);

  const account = local.account;
  if (account && typeof account.login === 'string') {
    localSet.account = { [GITHUB]: { ...account, id: account.login } };
  }

  if (Array.isArray(sync.projects) && sync.projects.some((p) => !p.provider)) {
    syncSet.projects = sync.projects.map((p) => (p.provider ? p : { ...p, provider: GITHUB, key: githubKey(p.key) }));
  }

  const cache = local.cache;
  if (cache && !cache.providers) localSet.cache = migrateCache(cache);

  const ui = local.ui;
  if (ui?.tab && ui.tab !== 'all' && !ui.tab.includes(':')) localSet.ui = { ...ui, tab: githubKey(ui.tab) };

  const changed = Object.keys(localSet).length > 0 || remove.length > 0 || Object.keys(syncSet).length > 0;
  return changed ? { local: { set: localSet, remove }, sync: { set: syncSet } } : null;
}

function githubKey(key) {
  return String(key).startsWith(`${GITHUB}:`) ? key : `${GITHUB}:${key}`;
}

function migrateCache(cache) {
  const projects = {};
  for (const [key, entry] of Object.entries(cache.projects ?? {})) {
    projects[githubKey(key)] = {
      ...entry,
      tasks: (entry?.tasks ?? []).map((task) => ({
        ...task,
        key: githubKey(task.key),
        provider: GITHUB,
        sourceId: task.projectId,
        displayId: task.number != null ? `#${task.number}` : null,
      })),
    };
  }
  return {
    fetchedAt: cache.fetchedAt ?? null,
    projects,
    providers: {
      [GITHUB]: {
        fetchedAt: cache.fetchedAt ?? null,
        login: cache.login ?? null,
        rateLimit: cache.rateLimit ?? null,
        authError: cache.authError ?? null,
        permissionError: null,
        offline: Boolean(cache.offline),
        lastError: cache.lastError ?? null,
        backoffUntil: null,
      },
    },
  };
}
