// Tasklane: constants and pure helpers shared by the popup, options page and
// service worker. Everything below `sendMessage` is pure and unit-tested.

// chrome.storage.local (this device only)
export const LOCAL = Object.freeze({
  // { github: { token }, jira: { site, email, apiToken }, notion: { token } }.
  // Only background.js reads it (see getCredentials()).
  CREDENTIALS: 'credentials',
  ACCOUNT: 'account', // { [provider]: { id, login, name, avatarUrl, … } }
  // { fetchedAt, projects: { [sourceKey]: entry },
  //   providers: { [provider]: { fetchedAt, login, rateLimit, authError, permissionError, offline, lastError, backoffUntil } } }
  CACHE: 'cache',
  UI: 'ui', // popup state: { tab, collapsed: { [group]: true } }
});

// chrome.storage.sync (no secrets, follows the user's Chrome profile)
export const SYNC = Object.freeze({
  PREFS: 'prefs',
  // Sources of every provider, in the user's order:
  // [{ key, provider, title, url, nickname, …provider settings }]. The key
  // starts with the provider: "github:orgs/acme/5", "jira:acme.atlassian.net/board/12", "notion:<id>".
  PROJECTS: 'projects',
});

// chrome.storage.session (memory only, survives worker restarts, cleared on browser restart)
export const SESSION = Object.freeze({
  SYNC_STATE: 'syncState', // { refreshing, startedAt }
  RECENT_MOVES: 'recentMoves', // { [taskKey]: { optionId, name, at } }
});

export const DEFAULT_PREFS = Object.freeze({
  refreshMinutes: 15, // 0 = off
  badgeMode: 'open', // 'none' | 'open' | 'status'
  badgeStatus: 'In Progress',
  hideDone: true,
  showClosed: false,
  notifyNew: false,
  sortBy: 'updated', // 'updated' | 'priority' | 'due'
});

export const REFRESH_CHOICES = [0, 5, 15, 30];
export const NO_STATUS = Object.freeze({ id: null, name: 'No status', color: 'NONE' });
export const BRANCH_MAX_LENGTH = 50;

const MESSAGE_RETRIES = 3;

/** Reads preferences from sync storage, filling in defaults. Never throws. */
export async function loadPrefs() {
  try {
    const { [SYNC.PREFS]: prefs } = await chrome.storage.sync.get(SYNC.PREFS);
    return { ...DEFAULT_PREFS, ...(prefs ?? {}) };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

/** Reads the saved project list. Never throws. */
export async function loadProjects() {
  try {
    const { [SYNC.PROJECTS]: projects } = await chrome.storage.sync.get(SYNC.PROJECTS);
    return Array.isArray(projects) ? projects : [];
  } catch {
    return [];
  }
}

/**
 * Sends a message to the service worker and never throws.
 * The worker may be asleep or restarting ("Receiving end does not exist"),
 * so we retry a few times with a short backoff before giving up.
 */
export async function sendMessage(message) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await chrome.runtime.sendMessage(message);
      if (response !== undefined) return response;
      throw new Error('empty response');
    } catch {
      if (attempt + 1 >= MESSAGE_RETRIES) {
        return {
          error: {
            kind: 'internal',
            message: 'Tasklane is restarting in the background. Try again in a moment.',
          },
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
    }
  }
}

/** Opens a task or source link in a new tab. Works without the "tabs" permission. */
export async function openTaskUrl(url, { background = false } = {}) {
  if (!isTaskUrl(url)) return;
  try {
    await chrome.tabs.create({ url, active: !background });
  } catch {
    // The popup may close before the promise settles; nothing to recover.
  }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * True for https links on the sites tasks come from: github.com, a Jira Cloud
 * site, or Notion. Anything else is never opened.
 */
export function isTaskUrl(url) {
  try {
    const u = new URL(url);
    return (
      u.protocol === 'https:' &&
      (u.hostname === 'github.com' || /^(www\.|app\.)?notion\.(so|com)$/.test(u.hostname) || /^[a-z0-9-]+\.(atlassian\.net|notion\.site)$/.test(u.hostname))
    );
  } catch {
    return false;
  }
}

/** "Done", "✅ Done", "Shipped", "Closed"… are treated as the done column. */
export function isDoneStatus(name) {
  return /\b(done|closed|complete|completed|shipped|released|finished|resolved|deployed)\b/i.test(name ?? '');
}

/**
 * Whether a task sits in a done column. Jira (status category) and Notion
 * (status group) say so explicitly; otherwise the column name decides.
 */
export function isTaskDone(task) {
  return task.status?.done ?? isDoneStatus(task.status?.name);
}

/** Closed issues and closed or merged PRs. */
export function isClosedTask(task) {
  return task.state === 'CLOSED' || task.state === 'MERGED';
}

/** Turns a title into a git-friendly slug: ASCII, lowercase, hyphen-separated. */
export function slugify(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '') // strip accents: "Café" → "Cafe"
    .toLowerCase()
    .replace(/['’"]/g, '') // "don't" → "dont"
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Branch name like "123-fix-login-redirect" or "PROJ-123-fix-login-redirect",
 * at most 50 characters, cut on a word boundary when possible. Titles with no
 * Latin letters fall back to "123-task".
 */
export function branchName(task, maxLength = BRANCH_MAX_LENGTH) {
  const id = String(task.displayId ?? '').replace(/^#/, '').replace(/[^A-Za-z0-9_-]+/g, '-');
  const prefix = id ? `${id}-` : task.type === 'DRAFT_ISSUE' ? 'draft-' : 'task-';
  const slug = slugify(task.title) || 'task';
  let name = `${prefix}${slug}`;
  if (name.length <= maxLength) return name;
  name = name.slice(0, maxLength);
  const lastDash = name.lastIndexOf('-');
  if (lastDash > prefix.length + 8) name = name.slice(0, lastDash);
  return name.replace(/-+$/, '');
}

/** "just now", "2 min ago", "3 h ago", "yesterday", "5 days ago". */
export function timeAgo(timestamp, now = Date.now()) {
  if (!timestamp) return 'never';
  const seconds = Math.round((now - new Date(timestamp).getTime()) / 1000);
  if (!Number.isFinite(seconds)) return 'never';
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

/** Local "YYYY-MM-DD" for today, to compare with project date fields. */
export function todayIso(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function isOverdue(task, today = todayIso()) {
  return Boolean(task.dueDate) && task.dueDate < today && !isClosedTask(task) && !isTaskDone(task);
}

/** Splits the query into words; every word must match title, repo, ID (#123, PROJ-123) or a label. */
export function matchesQuery(task, query) {
  const words = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = [
    task.title,
    task.repo ?? '',
    task.displayId ?? '',
    task.number != null ? `#${task.number} ${task.number}` : '',
    task.repo && task.number != null ? `${task.repo}#${task.number}` : '',
    ...task.labels.map((l) => l.name),
  ]
    .join('\n')
    .toLowerCase();
  return words.every((w) => haystack.includes(w));
}

const byUpdatedDesc = (a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''));

const SORTERS = {
  updated: byUpdatedDesc,
  priority: (a, b) => (a.priority?.rank ?? 999) - (b.priority?.rank ?? 999) || byUpdatedDesc(a, b),
  due: (a, b) => {
    if (a.dueDate && b.dueDate) return a.dueDate.localeCompare(b.dueDate) || byUpdatedDesc(a, b);
    if (a.dueDate) return -1;
    if (b.dueDate) return 1;
    return byUpdatedDesc(a, b);
  },
};

export function sortTasks(tasks, sortBy) {
  return [...tasks].sort(SORTERS[sortBy] ?? SORTERS.updated);
}

/**
 * Groups tasks by status in board order.
 *
 * For a single project the groups are that project's options in order. For
 * "All projects", projects can name their columns differently, so groups are
 * merged by name (case-insensitive) in the order they first appear while
 * walking the projects in the user's order, across providers. "No status"
 * always comes first.
 *
 * @param tasks       tasks to group (already filtered)
 * @param statusLists array of option lists, one per project, in project order
 * @returns [{ id, name, color, done, tasks }]
 */
export function groupTasks(tasks, statusLists, sortBy) {
  const groups = new Map();
  groups.set('', { id: '', name: NO_STATUS.name, color: NO_STATUS.color, done: false, tasks: [] });
  for (const options of statusLists) {
    for (const option of options) {
      const id = option.name.toLowerCase();
      if (!groups.has(id)) {
        groups.set(id, { id, name: option.name, color: option.color, done: option.done ?? isDoneStatus(option.name), tasks: [] });
      }
    }
  }
  for (const task of tasks) {
    const id = task.status?.name?.toLowerCase() ?? '';
    (groups.get(id) ?? groups.get('')).tasks.push(task);
  }
  return [...groups.values()]
    .filter((g) => g.tasks.length > 0)
    .map((g) => ({ ...g, tasks: sortTasks(g.tasks, sortBy) }));
}

/** Badge number for the toolbar icon, or '' to hide it. */
export function badgeText(tasks, prefs) {
  if (prefs.badgeMode === 'none') return '';
  let count;
  if (prefs.badgeMode === 'status') {
    const wanted = String(prefs.badgeStatus ?? '').trim().toLowerCase();
    count = tasks.filter(
      (t) => (t.status?.name ?? '').toLowerCase() === wanted && (prefs.showClosed || !isClosedTask(t)),
    ).length;
  } else {
    count = tasks.filter((t) => !isClosedTask(t) && !isTaskDone(t)).length;
  }
  if (count === 0) return '';
  return count > 99 ? '99+' : String(count);
}

/** Every task in the cache, in project order, for configured projects only. */
export function flattenTasks(cache, projects) {
  const out = [];
  for (const p of projects) {
    const entry = cache?.projects?.[p.key];
    if (entry?.tasks) out.push(...entry.tasks.map((t) => ({ ...t, projectKey: p.key })));
  }
  return out;
}

/** Display name for a source: nickname, else title, else something from its link. */
export function projectLabel(p) {
  if (p.nickname?.trim()) return p.nickname.trim();
  if (p.title) return p.title;
  if (p.owner) return `${p.owner} #${p.number}`;
  return p.projectKey ?? 'Untitled source';
}

/** "Ada Lovelace" → "AL", "octocat" → "O". Used instead of remote avatars. */
export function initials(name) {
  const words = String(name ?? '').replace(/[@._-]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '?';
  const first = [...words[0]][0] ?? '';
  const last = words.length > 1 ? [...words[words.length - 1]][0] ?? '' : '';
  return (first + last).toUpperCase();
}

/**
 * The column a ← / → press moves to: the nearest one in that direction that
 * the task can reach. `targets` (from the provider) lists what is reachable;
 * without it every column is. From "No status", → goes to the first
 * reachable column and ← does nothing.
 *
 * @param options   status options in board order
 * @param currentId the task's current option id, or null
 * @param direction -1 or +1
 * @param targets   [{ optionId, reachable }] or null
 */
export function pickStepTarget(options, currentId, direction, targets = null) {
  const index = currentId == null ? -1 : options.findIndex((o) => o.id === currentId);
  if (index === -1 && direction < 0) return null;
  const reachable = (option) => !targets || targets.some((t) => t.optionId === option.id && t.reachable && !t.current);
  for (let i = index + direction; i >= 0 && i < options.length; i += direction) {
    if (reachable(options[i])) return options[i];
  }
  return null;
}
