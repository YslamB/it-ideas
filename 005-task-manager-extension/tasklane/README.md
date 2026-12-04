# Tasklane

**Your GitHub, Jira and Notion tasks, one click away.**

Click the toolbar icon to see every task assigned to you, from GitHub Projects (the Projects v2 boards), Jira Cloud boards and projects, and Notion databases. They appear in one list, grouped by status in board column order. Change a task's status right in the popup and it's saved to the source immediately. You don't need to open the board, filter by "assigned to me" or drag cards.

Connect any combination of GitHub, Jira and Notion, now or later. Each one is optional. If you only use Jira or Notion, Tasklane never asks for a GitHub token.

| | |
| --- | --- |
| **Popup** | Your tasks grouped by status, with a source switcher (each source has a small provider icon, plus "All"), search, sorting, a status dropdown and ← / → buttons on every row, and a copy menu (link, ID, branch name). |
| **Options** | One account card each for GitHub, Jira and Notion. Your sources: add by URL, nickname, the provider's pickers, reorder, remove. Preferences. |
| **Background** | Auto-refresh, a cache that works offline, the toolbar badge, and optional notifications when a new task is assigned to you, from any source. |

---

## Install (unpacked)

1. Download or clone this folder (`tasklane/`).
2. Open `chrome://extensions` in Chrome. Edge, Brave, Arc, Opera and Vivaldi work too.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and pick the `tasklane/` folder.
5. The settings page opens. Connect GitHub, Jira or Notion, then add a source.

There is no build step, no npm and no external libraries. Everything is plain JavaScript (ES2022 modules) and runs as-is. It needs Chrome 116 or later.

**Updating from 0.1.0** needs nothing from you. Your token, projects, nicknames, status fields and cached tasks move to the new format the first time the new version starts.

## Connect GitHub

Tasklane uses a GitHub **personal access token (PAT)** for now. OAuth sign-in is planned.

### Classic token (recommended)

1. Open **[this link](https://github.com/settings/tokens/new?scopes=project,repo,read:org&description=Tasklane)**. The scopes below are already ticked.
2. Keep these scopes:
   - `project`: read and write Projects. Needed to change status.
   - `repo`: read issues and pull requests in private repositories. `public_repo` is enough if all your repositories are public.
   - `read:org`: see projects in your organizations.
3. Pick an expiration, click **Generate token**, copy it, and paste it into **Settings → Accounts → GitHub**.

### Fine-grained token (alternative)

1. Open <https://github.com/settings/personal-access-tokens/new>.
2. **Resource owner**: the organization that owns the project.
3. **Repository access**: all repositories, or the ones whose issues are on your board.
4. **Organization permissions** → **Projects: Read and write**.
5. **Repository permissions** → **Issues: Read** and **Pull requests: Read**.

Some organizations block fine-grained tokens or need an admin to approve them. If that happens, use a classic token.

### Organizations with SAML single sign-on

If your organization uses SSO, GitHub won't let the token see its projects until you authorize it. Open your [tokens page](https://github.com/settings/tokens), click **Configure SSO** next to the token, then **Authorize** for the organization. Tasklane recognizes this error and tells you exactly that.

## Connect Jira (Jira Cloud)

Tasklane signs in with your Atlassian email and an **API token**.

1. Open <https://id.atlassian.com/manage-profile/security/api-tokens> and click **Create API token**. Use the plain one, not "Create API token with scopes".
2. Name it "Tasklane", choose an expiry date, click **Create**, and copy the token.
3. In **Settings → Accounts → Jira**, enter:
   - **Site**: the address you open Jira at, for example `https://acme.atlassian.net`. Typing `acme` works too.
   - **Email**: the email of your Atlassian account.
   - **API token**: the token you just copied.
4. Click **Test & save**. Chrome asks you to let Tasklane access `acme.atlassian.net`. That one site is all Tasklane asks for, and it is the only Atlassian address Tasklane contacts.

If the token expires or is revoked, the popup shows "Jira: … Reconnect" and keeps your other sources working.

## Connect Notion

Tasklane uses an **internal integration** that you create in your workspace.

1. Open <https://www.notion.so/profile/integrations>, click **New integration**, choose **Internal**, and pick your workspace.
2. Under **Capabilities**, turn on **Read content**, **Update content** and **Read user information**. Tasklane needs the last one to list people. Save.
3. Copy the **Internal Integration Secret**. It starts with `ntn_` (older ones start with `secret_`).
4. Paste it into **Settings → Accounts → Notion** and click **Test & save**. Chrome asks you to let Tasklane access `api.notion.com`.
5. **Share each database with the integration.** Open the database in Notion, click **•••** → **Connections**, and add your integration. Until you do, Notion answers "not found" for that database. Tasklane recognizes this and tells you to share it.
6. **Pick "Which Notion user are you?"** in the Notion card. An integration signs in as a bot, not as you, so Tasklane can't tell who you are on its own. Pick yourself once from the list of people in the workspace. Tasks whose assignee is that person are yours. Tasklane never guesses from an email.

## Add a source

Copy the address bar of the board and paste it into **Settings → Sources**. Tasklane detects the provider from the link. If that provider isn't connected yet, it says so and points to its card.

```
GitHub   https://github.com/orgs/<org>/projects/<number>
         https://github.com/orgs/<org>/projects/<number>/views/<view>
         https://github.com/users/<user>/projects/<number>

Jira     https://<site>.atlassian.net/jira/software/projects/<KEY>/boards/<id>
         https://<site>.atlassian.net/jira/software/c/projects/<KEY>/boards/<id>
         https://<site>.atlassian.net/browse/<KEY>
         https://<site>.atlassian.net/jira/software/projects/<KEY>/…   (any project page)

Notion   https://www.notion.so/<workspace>/<title>-<id>?v=<view>
         https://app.notion.com/p/<id>?v=<view>
         https://<site>.notion.site/<title>-<id>
         <database id> (32 hex characters, or a UUID)
```

Spaces, query strings, trailing slashes and a missing `https://` are fine. Tasklane loads the source to check it, then shows its title. If something is wrong, it says what and what to do next.

For each source you can:

- **Set a nickname**, shown in the popup's source switcher.
- **Pick how it maps to columns**:
  - **GitHub**: the status field. Most boards use `Status`, but some teams use a custom single-select field such as "Stage".
  - **Jira**: for a board link, **Board columns** (the default) or **Project statuses**. Board columns follow the board's column order and its status mapping. Project statuses are ordered To Do → In Progress → Done.
  - **Notion**: the **Status** property (a `status` property is preferred, a `select` also works), the **Assignee** (a Person property; by default the first one named Assignee, Assignees, Owner or Person), and optionally **Due date**, **Priority** and **ID** (a unique-ID property, shown as `TASK-42`). If the database has several data sources, you also pick one.
- **Reorder** sources with ↑ / ↓. The order is used for the switcher and for "All".
- **Remove** a source. Click twice to confirm.

If a GitHub or Notion link includes a view, it is saved, but the view's filters are **not** applied. Tasklane always shows every task assigned to you.

## Using the popup

| Action | How |
| --- | --- |
| Change status | Pick from the dropdown on the row, or use the **←** / **→** buttons |
| Open the task | Click the title (Cmd/Ctrl-click opens it in the background) |
| Copy link / ID / branch name | **⋯** menu on the row. The ID is `#123`, `PROJ-123` or `TASK-42`. Branch names look like `123-fix-login-redirect` or `PROJ-123-fix-login-redirect` (max 50 characters). |
| Search | Type in the box. It matches title, `owner/repo`, the ID and labels. Every word must match. |
| Sort within a status | Recently updated (default), priority, or due date |
| Collapse a status group | Click its header. Tasklane remembers it. |
| Show open / Done / closed / all tasks | "Show" filter in the toolbar, footer link, or the settings |

**Keyboard:** `/` search · `↑` `↓` move between tasks · `Enter` open · `[` `]` move status back / forward · `r` refresh · `Esc` clear search / close menu.

**"All"** merges the tasks of every source. Status groups are matched **by name, ignoring case**, so "In progress" in Notion and "In Progress" on GitHub become one group. Groups are ordered by the first source that has that status, and "No status" comes first, as in 0.1.0.

Status changes are **optimistic**. The row moves at once (with a short highlight), then Tasklane saves to the source. If saving fails, the row moves back and a toast offers **Retry**. After a successful GitHub or Notion move, the toast offers **Undo**.

### Moving Jira issues

Jira doesn't let anyone set a status directly: a move runs a **workflow transition**. So which columns a Jira issue can reach depends on its workflow:

- When you focus or point at a Jira row, Tasklane asks Jira for the issue's transitions (and remembers them for a minute). Columns that no transition reaches are disabled in the dropdown, with a tooltip like "No transition from To Do to Done in this workflow."
- **←** / **→** move to the nearest column you can actually reach, skipping the others.
- If the transition has a screen with required fields (a resolution, a comment…), Tasklane doesn't guess values. It says "This move needs extra fields in Jira" with an **Open in Jira** button.

### When something goes wrong

Each provider has its own error state, so a problem with one never hides the others' tasks:

- **Expired or revoked token**: a banner such as "Jira: … Reconnect". That provider's tasks stay visible, read-only.
- **Browser access removed** (you revoked the Jira or Notion site in `chrome://extensions`): a banner with a **Grant access** button.
- **Offline**: cached tasks stay visible with an "Offline" label, and status changes are disabled.
- **Rate limits**: Tasklane honors `Retry-After` and backs off for that provider only. Auto-refresh slows down until the limit resets.

## Preferences

| Setting | Default |
| --- | --- |
| Auto-refresh: off / 5 / 15 / 30 min | 15 min |
| Toolbar badge: nothing / all my open tasks / tasks in one status (all sources) | All my open tasks |
| Hide the "Done" group (done-like column names, Jira's done category, Notion's Complete group) | On |
| Show closed issues and merged PRs (GitHub) | Off |
| Desktop notification when a task is newly assigned to me (any source) | Off. Chrome asks for the permission when you turn it on. |

Preferences and your source list are saved in `chrome.storage.sync`, so they follow your Chrome profile. Credentials are never synced. The popup and the background worker pick up changes immediately.

## How it works

```
popup.html/js ──┐   chrome.runtime messages    ┌── background.js (service worker)
options.html/js ┘ ─────────────────────────────▶   credentials · refresh · cache · badge · alarms
        ▲                                              │  (one getCredentials(provider) seam)
        └──── chrome.storage.onChanged ◀── cache ◀─────┤
                                                       ▼
                                             providers/index.js (same interface for all)
                                   ┌───────────────────┼────────────────────┐
                                   ▼                   ▼                    ▼
                         providers/github.js   providers/jira.js    providers/notion.js
                                   │                   │                    │
                                   ▼                   ▼                    ▼
                       api.github.com/graphql   <site>.atlassian.net   api.notion.com
                                                (REST v3 + Agile 1.0)  (version 2026-12-01)
```

| File | Role |
| --- | --- |
| `manifest.json` | Manifest V3. Permissions: `storage`, `alarms`. Optional: `notifications`. Host: `https://api.github.com/*`. Optional hosts: `https://*.atlassian.net/*` (only your own site is ever requested) and `https://api.notion.com/*`. Strict CSP. |
| `providers/index.js` | The registry (`github`, `jira`, `notion`), `getProvider(id)`, `detectProvider(link)`, and the interface every provider implements. |
| `providers/common.js` | The shared error type and kinds, the HTTP transport (timeouts, `Retry-After`), and the per-provider request throttle. |
| `providers/github.js` | GitHub GraphQL: queries and mutations, error classification (401 / scopes / SSO / rate limit / network), the project URL parser and normalization. |
| `providers/jira.js` | Jira Cloud: Basic auth, board columns and project statuses, the enhanced JQL search (`/rest/api/3/search/jql`), workflow transitions and error classification. |
| `providers/notion.js` | Notion: data sources and schemas, property defaults, the server-side people filter, status/select updates and error classification. |
| `background.js` | Service worker. Reads credentials only through `getCredentials(provider)`, checks host permissions, refreshes every source, caches tasks, updates the badge, schedules `chrome.alarms`, sends notifications, and migrates 0.1.0 data. |
| `migrate.js` | The 0.1.0 → 0.2.0 storage migration, as a pure function. |
| `shared.js` | Storage keys, default preferences, and pure helpers (grouping, sorting, search, badge count, branch names, ← / → targets) shared by all three contexts. |
| `popup.*` | The task list. |
| `options.*` | Accounts, sources and preferences. |
| `icons/` | 16, 32, 48 and 128 px icons. |

The provider modules have no `chrome.*` calls, so they are unit-tested in Node. All API calls happen in the service worker. The popup and options page talk to it through messages. Host permissions also mean CORS doesn't apply there, and Notion's API doesn't allow browser CORS at all.

Notes on the less obvious parts:

- **"Assigned to me" is per provider.** On GitHub, the Projects v2 API has no assignee filter on `items` and doesn't apply view filters, so Tasklane pages through every item (100 per request) and keeps yours. On Jira, the JQL search asks for `assignee = currentUser()`, inside the board's own filter or the project. On Notion, the query filters on the server: your Person property `contains` the user you picked.
- **Jira "Hide Done" is applied on the server** (`statusCategory != Done`), so very old resolved issues aren't downloaded. Turning "Show Done" on triggers a refresh.
- **Notion API 2026-12-01.** A database holds one or more data sources. The schema and the query live on the data source. Since this version, a query returns only the title unless the properties are listed in `filter_properties`, so Tasklane lists the ones it shows. The version string is in one constant (`NOTION_VERSION`). Moves set options **by id**, so renamed options keep working.
- **The popup opens instantly.** It renders the cache straight from `chrome.storage.local`, then asks the worker to refresh if the cache is older than a minute. When the worker saves new data, the popup re-renders in place and keeps your scroll position and focus. If a status dropdown is open, the re-render waits until it closes.
- **Refreshes are deduplicated and isolated.** If a refresh is already running, the caller gets the same promise. Providers refresh in parallel, each with its own concurrency limit, and a failure in one source never blocks the others. Each refresh first reloads the source's definition, so a renamed or deleted column, field or option is picked up. A deleted option puts the task in "No status" instead of crashing.
- **Nothing important lives only in memory.** MV3 workers are stopped when idle. The cache, settings and credentials are in `chrome.storage`. "A refresh is running" and "recent moves" are kept in `chrome.storage.session`. Recent moves are remembered so a refresh that started *before* your move can't put the old status back, on every provider.
- **Rate limits are watched per provider.** GitHub queries ask for `rateLimit { cost remaining resetAt }`; below 300 points, auto-refresh slows to once an hour. Jira and Notion requests go through a small throttle (Notion: about 3 per second). A `429` pauses that provider's queue for `Retry-After`, or backs it off until then if the wait is long.
- **Avatars.** `img-src` allows only GitHub's avatar host. Jira and Notion avatars come from many CDNs, so Tasklane draws initials locally instead.

## Tests

Unit tests use Node's built-in test runner (Node 22+), with nothing to install. API calls are mocked with recorded JSON fixtures in `tests/fixtures/`. No test calls a real API.

```bash
node --test 005-task-manager-extension/tests/*.test.mjs
```

They cover:

- the URL parsers for all three providers, and provider detection
- the 0.1.0 → 0.2.0 storage migration
- Jira: column mapping from the board configuration, transition reachability, ← / → to the nearest reachable column, pagination by `nextPageToken`, and error classification (401, 403, CAPTCHA, 404, 429, transition 400)
- Notion: property defaults from the schema, `object_not_found` → "share the database", status vs. select options, the people filter, `filter_properties`, and pagination
- normalization to the shared task shape for each provider, and the "All" grouping by name
- the throttle: `Retry-After` pauses the whole queue, long waits become a back-off, and the request spacing

## Privacy

- Tasklane talks **only to the services you connect**: `api.github.com`, your own `<site>.atlassian.net`, and `api.notion.com`. There are no analytics, no server of its own, and no third parties.
- Your credentials stay on your device in `chrome.storage.local`. They are never synced, logged, or included in error messages.
- Cached task data stays on your device. **Disconnect** removes one provider's credentials, sources, cached tasks and site permission. **Clear cache** removes all cached tasks.

The full policy is in [PRIVACY.md](PRIVACY.md).

## Permission justification (Chrome Web Store listing)

- **`storage`**: stores the user's credentials locally, cached tasks, the source list and preferences.
- **`alarms`**: refreshes the user's tasks in the background at the interval they choose.
- **Host `https://api.github.com/*`**: the GitHub API, to read and update the user's GitHub Projects. This was already required in 0.1.0.
- **`notifications` (optional)**: an optional desktop notification when a new task is assigned to the user.
- **Optional hosts `https://*.atlassian.net/*` and `https://api.notion.com/*`**: these are optional and are never granted at install. Tasklane requests one only when the user clicks **Connect Jira** or **Connect Notion**. For Jira, it requests the user's own site only (for example `https://acme.atlassian.net/*`), not the wildcard. The wildcard in the manifest exists because each Jira Cloud customer has a different subdomain. Tasklane uses the access only to read the issues or pages assigned to the user and to change their status. Disconnecting the provider gives the permission back.

## Known limits

- **View filters are not applied.** The view from a GitHub or Notion URL is saved and shown by name only.
- **Pasted tokens are less convenient than OAuth** (GitHub Device Flow, Atlassian OAuth 2.0, Notion public integrations). Tokens also expire, and Tasklane tells you when they do.
- **Very large sources take longer the first time.** Loading stops at 5,000 items per source.
- **GitHub: only one status field per project**, and it must be a single-select field. Only github.com: GitHub Enterprise Server isn't supported. Classic (repository) projects aren't supported, because GitHub has retired them.
- **Jira Cloud only.** Jira Server and Data Center aren't supported. Only the status can be changed, and moves that need extra fields on a transition screen have to be finished in Jira.
- **Notion: one assignee property and one status property per database.** You have to share each database with the integration yourself. Tasklane can't create pages or edit other properties.
- **Jira undo:** after a Jira move, the toast doesn't offer Undo, because the workflow may have no transition back.

## Ideas for later

- Sign in with OAuth: the GitHub Device Flow, Atlassian OAuth 2.0 (3LO) and Notion public-integration OAuth. Only `getCredentials()` and the account cards change.
- A full-tab board view with drag and drop
- Chrome side panel mode
- Edit other fields: priority, iteration, assignees
- Add a comment or create a draft issue from the popup
- A time tracker per task
- A Firefox version (the code only uses standard WebExtension APIs, plus `chrome.storage.session`)
