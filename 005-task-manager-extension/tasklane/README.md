# Tasklane

**Your GitHub Projects tasks, one click away.**

Click the toolbar icon to see every task assigned to you in your GitHub Projects (the new Projects v2 boards), grouped by status in the board's column order. Change a task's status right in the popup and it's saved to GitHub immediately. You don't need to open the board, filter by "assigned to me" or drag cards.

| | |
| --- | --- |
| **Popup** | Your tasks grouped by status, with a project switcher, search, sorting, a status dropdown and ← / → buttons on every row, and a copy menu (link, `#number`, branch name). |
| **Options** | GitHub token, your projects (add by URL, nickname, status field, reorder, remove) and preferences. |
| **Background** | Auto-refresh, a cache that works offline, the toolbar badge, and optional notifications when a new task is assigned to you. |

---

## Install (unpacked)

1. Download or clone this folder (`tasklane/`).
2. Open `chrome://extensions` in Chrome. Edge, Brave, Arc, Opera and Vivaldi work too.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and pick the `tasklane/` folder.
5. The settings page opens. Paste a token, then add a project.

There is no build step, no npm and no external libraries. Everything is plain JavaScript (ES2022 modules) and runs as-is. It needs Chrome 116 or later.

## Create a token

Tasklane uses a GitHub **personal access token (PAT)** for now. OAuth sign-in is planned.

### Classic token (recommended)

1. Open **[this link](https://github.com/settings/tokens/new?scopes=project,repo,read:org&description=Tasklane)**. The scopes below are already ticked.
2. Keep these scopes:
   - `project`: read and write Projects. Needed to change status.
   - `repo`: read issues and pull requests in private repositories. `public_repo` is enough if all your repositories are public.
   - `read:org`: see projects in your organizations.
3. Pick an expiration, click **Generate token**, copy it, and paste it into Tasklane's settings.

### Fine-grained token (alternative)

1. Open <https://github.com/settings/personal-access-tokens/new>.
2. **Resource owner**: the organization that owns the project.
3. **Repository access**: all repositories, or the ones whose issues are on your board.
4. **Organization permissions** → **Projects: Read and write**.
5. **Repository permissions** → **Issues: Read** and **Pull requests: Read**.

Some organizations block fine-grained tokens or need an admin to approve them. If that happens, use a classic token.

### Organizations with SAML single sign-on

If your organization uses SSO, GitHub won't let the token see its projects until you authorize it. Open your [tokens page](https://github.com/settings/tokens), click **Configure SSO** next to the token, then **Authorize** for the organization. Tasklane recognizes this error and tells you exactly that.

## Add a project

Open the project on GitHub, copy the address bar, and paste it into **Settings → Projects**. All of these work:

```
https://github.com/orgs/<org>/projects/<number>
https://github.com/orgs/<org>/projects/<number>/views/<view>
https://github.com/users/<user>/projects/<number>
```

Spaces, query strings (`?filterQuery=…`), trailing slashes and a missing `https://` are fine. Tasklane loads the project to check it, then shows its title and item count. If something is wrong, it says what: project not found, no access, missing scope, or SSO.

For each project you can:

- **Set a nickname**, shown in the popup's project tabs.
- **Pick the status field.** Most boards use the default `Status`, but some teams use a custom single-select field such as "Stage" or "Column". Pick whichever one your board's columns come from.
- **Reorder** projects with ↑ / ↓. The order is used for the tabs and for "All projects".
- **Remove** a project. Click twice to confirm.

If the link includes a view (`/views/3`), its name is shown next to the project. The view's filters are **not** applied. Tasklane always shows every task assigned to you.

## Using the popup

| Action | How |
| --- | --- |
| Change status | Pick from the dropdown on the row, or use the **←** / **→** buttons |
| Open the issue or PR | Click the title (Cmd/Ctrl-click opens it in the background) |
| Copy link / `#123` / branch name | **⋯** menu on the row. Branch names look like `123-fix-login-redirect` (max 50 characters). |
| Search | Type in the box. It matches title, `owner/repo`, `#number` and labels. Every word must match. |
| Sort within a status | Recently updated (default), priority, or due date |
| Collapse a status group | Click its header. Tasklane remembers it. |
| Show open / Done / closed / all tasks | "Show" filter in the toolbar, footer link, or the settings |

**Keyboard:** `/` search · `↑` `↓` move between tasks · `Enter` open · `[` `]` move status back / forward · `r` refresh · `Esc` clear search / close menu.

Status changes are **optimistic**. The row moves at once (with a short highlight), then Tasklane saves to GitHub. If saving fails, the row moves back and a toast offers **Retry**. After a successful move, the toast offers **Undo**.

## Preferences

| Setting | Default |
| --- | --- |
| Auto-refresh: off / 5 / 15 / 30 min | 15 min |
| Toolbar badge: nothing / all my open tasks / tasks in one status | All my open tasks |
| Hide the "Done" group | On |
| Show closed issues and merged PRs | Off |
| Desktop notification when a task is newly assigned to me | Off. Chrome asks for the permission when you turn it on. |

Preferences and your project list are saved in `chrome.storage.sync`, so they follow your Chrome profile. The token is never synced. The popup and the background worker pick up changes immediately.

## How it works

```
popup.html/js ──┐   chrome.runtime messages    ┌── background.js (service worker)
options.html/js ┘ ─────────────────────────────▶   token · refresh · cache · badge · alarms
        ▲                                              │
        └──── chrome.storage.onChanged ◀── cache ◀─────┤
                                                       ▼
                                           github.js ──▶ api.github.com/graphql
```

| File | Role |
| --- | --- |
| `manifest.json` | Manifest V3. Permissions: `storage`, `alarms`. Optional: `notifications`. Host: `https://api.github.com/*` only. Strict CSP. |
| `github.js` | The GraphQL client. All queries and mutations, error classification (401 / scopes / SSO / rate limit / network), the project URL parser and normalization. No `chrome.*` calls, so it is unit-tested in Node. |
| `background.js` | Service worker. Stores the token (`getToken()` is the single seam for a future OAuth flow), refreshes every project, caches tasks, updates the badge, schedules `chrome.alarms`, and sends notifications. |
| `shared.js` | Storage keys, default preferences, and pure helpers (grouping, sorting, search, badge count, branch names) shared by all three contexts. |
| `popup.*` | The task list. |
| `options.*` | Account, projects and preferences. |
| `icons/` | 16, 32, 48 and 128 px icons. |

Notes on the less obvious parts:

- **"Assigned to me" is filtered on the client.** The Projects v2 API has no assignee filter on `items` and doesn't apply view filters, so Tasklane pages through every item (100 per request) and keeps those whose issue, PR or draft lists you as an assignee. Archived items and items you can't see (`REDACTED`) are skipped.
- **The popup opens instantly.** It renders the cache straight from `chrome.storage.local`, then asks the worker to refresh if the cache is older than a minute. When the worker saves new data, the popup re-renders in place and keeps your scroll position and focus. If a status dropdown is open, the re-render waits until it closes.
- **Refreshes are deduplicated.** If a refresh is already running, the caller gets the same promise. Each refresh first reloads the project's field definitions, so a renamed or deleted status field or option is picked up. A deleted option puts the task in "No status" instead of crashing.
- **Nothing important lives only in memory.** MV3 workers are stopped when idle. The cache, settings and token are in `chrome.storage`. "A refresh is running" and "recent moves" are kept in `chrome.storage.session`. Recent moves are remembered so a refresh that started *before* your move can't put the old status back.
- **The rate limit is watched.** Every query asks for `rateLimit { cost remaining resetAt }`. Below 300 points, auto-refresh slows to once an hour and the popup shows a warning.
- **Offline and expired tokens are handled.** Cached tasks stay visible, read-only, with an "Offline" label or a "Reconnect" banner.

## Tests

Unit tests use Node's built-in test runner (Node 22+), with nothing to install:

```bash
node --test 005-task-manager-extension/tests/*.test.mjs
```

They cover the URL parser, error classification (SSO, scopes, not found, rate limit), item normalization (archived, redacted, renamed or deleted options, drafts), grouping and sorting, search, badge counts and branch names.

## Privacy

- Tasklane talks **only to `api.github.com`**. No analytics, no server of its own, no third parties.
- Your token stays on your device in `chrome.storage.local`. It is never synced, logged, or included in error messages.
- Cached task data stays on your device and is deleted by **Disconnect** or **Clear cache**.

The full policy is in [PRIVACY.md](PRIVACY.md).

## Known limits

- **View filters are not applied.** The view from the URL is shown by name only.
- **A pasted PAT is less convenient than signing in with OAuth.** It also expires, and Tasklane tells you when it does.
- **Very large projects take longer the first time** (about 1 request per 100 items). Loading stops at 5,000 items per project.
- **Only one status field per project**, and it must be a single-select field.
- **Only github.com.** GitHub Enterprise Server isn't supported.
- **Classic (repository) projects aren't supported.** GitHub has retired them.

## Ideas for later

- Sign in with the OAuth Device Flow (replace `getToken()` / `saveToken()` in `background.js`)
- A full-tab board view with drag and drop
- Chrome side panel mode
- Edit other fields: priority, iteration, assignees
- Add a comment or create a draft issue from the popup
- A time tracker per task
- A Firefox version (the code only uses standard WebExtension APIs, plus `chrome.storage.session`)
