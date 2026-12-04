You are a senior browser-extension engineer with deep knowledge of Chrome Manifest V3, service workers, and the **GitHub GraphQL API (Projects v2)**. Build an MVP Chrome extension called **"Tasklane"**.

## Goal
Teams track their work in **GitHub Projects** (the new Projects v2 boards). Opening the board, filtering by "assigned to me", and dragging a card to another column takes too many clicks. Tasklane puts **your own tasks one click away**: click the toolbar icon and you see every task assigned to you in your GitHub Projects, grouped by status, and you can **change a task's status right there**. The change is saved to GitHub immediately.

This is a **public extension** (it will go to the Chrome Web Store). Do **not** hardcode any organization, user, project, or token. Each user adds their own project(s) by pasting the project URL in the settings, for example:
- `https://github.com/orgs/<org>/projects/<number>`
- `https://github.com/orgs/<org>/projects/<number>/views/<view>`
- `https://github.com/users/<user>/projects/<number>`

## Deliverable
- A ready-to-load **unpacked extension folder** (load via `chrome://extensions` → Developer mode → Load unpacked). No build step, no bundler, no npm.
- Plain vanilla JavaScript (ES2022, ES modules are fine), no frameworks, no external libraries, nothing loaded from a CDN (Chrome Web Store rules forbid remote code).
- Files:
  - `manifest.json`
  - `background.js` (service worker: GitHub API calls, cache, auto-refresh, toolbar badge)
  - `github.js` (small GraphQL client + all queries and mutations in one place)
  - `popup.html` + `popup.css` + `popup.js` (the task list)
  - `options.html` + `options.css` + `options.js` (token, projects, preferences)
  - `README.md` (install, how to create the token, how it works, privacy, known limits)
  - `PRIVACY.md` (short privacy policy for the Web Store listing)
- Icons: generate simple PNGs (16/32/48/128). The extension must still load if they are missing.

## Authentication
- MVP uses a **GitHub Personal Access Token (PAT)** that the user pastes in the options page.
- The options page must explain how to create one, with a direct link to `https://github.com/settings/tokens/new?scopes=project,repo,read:org&description=Tasklane`:
  - **Classic token** (recommended for simplicity): scopes `project` (read/write), `repo` (to read issues in private repos; `public_repo` is enough for public-only), `read:org`.
  - **Fine-grained token** (alternative): resource owner = the organization, organization permission **Projects: Read and write**, repository permission **Issues: Read** and **Pull requests: Read**. Note that some organizations block fine-grained tokens or require admin approval.
- After the token is saved, call `viewer { login name avatarUrl }` and show "Connected as @login" with the avatar. On a bad token, show a clear error ("Token is invalid or expired" / "Token is missing the `project` scope").
- Store the token **only in `chrome.storage.local`** (never `storage.sync`, never in logs, never in error messages). A "Disconnect" button removes it and clears all cached data.
- Leave a clean seam (one `getToken()` function) so OAuth Device Flow can replace the PAT later.

## Adding projects
- The options page has an "Add project" input. The user pastes a project URL.
- Parse it with one well-tested function: owner type (`orgs` / `users`), owner login, project number, and optional view number. Reject anything else with a helpful message. Trim spaces, ignore query strings and trailing slashes.
- Validate by loading the project from the API. Show its **title** and the number of items. Error cases: project not found, no access (token not authorized for this org / SSO not granted), wrong scopes.
- **SAML SSO**: if the org uses SSO, GitHub returns a specific error. Detect it and tell the user to click "Configure SSO" → "Authorize" on their token page.
- Users can add **several projects**, rename them locally (nickname), reorder, and remove them.
- Per project, the user picks which **single-select field is the "status"** (default: the field named `Status`). Some teams use custom fields like "Stage" or "Column".
- The view number from the URL is saved but not required. If present, show the view name next to the project (from `projectV2.views`). Do not try to reproduce view filters in the MVP.

## GitHub API (put all of it in `github.js`)
- Use only the GraphQL endpoint `https://api.github.com/graphql` with `Authorization: Bearer <token>`.
- Load the project: `organization(login)` or `user(login)` → `projectV2(number)` → `id`, `title`, `url`, and `fields(first: 50)` including `ProjectV2SingleSelectField { id name options { id name color } }`. Keep the options **in their board order** (that is the column order).
- Load items: `projectV2.items(first: 100, after: $cursor)` with full **pagination**. For each item get:
  - `id`, `isArchived`, `type`
  - `fieldValueByName(name: <status field>)` → `ProjectV2ItemFieldSingleSelectValue { optionId name }`
  - other useful field values if present: Priority (single select), Iteration (title), Size/Estimate (number), a date field (due date)
  - `content` on `Issue` / `PullRequest`: `title`, `number`, `url`, `state`, `repository { nameWithOwner }`, `assignees(first: 10) { nodes { login } }`, `labels(first: 5) { nodes { name color } }`, `updatedAt`
  - `content` on `DraftIssue`: `title`, `assignees`
- **"Assigned to me"** = the item's content has the viewer's login in its assignees. Filter on the client. Skip archived items and `REDACTED` items (content the user can't see).
- **Move status**: mutation `updateProjectV2ItemFieldValue(input: { projectId, itemId, fieldId, value: { singleSelectOptionId } })`. To clear the status, use `clearProjectV2ItemFieldValue`.
- Watch the **rate limit**: request `rateLimit { cost remaining resetAt }` in queries. If `remaining` is low, slow down auto-refresh and show a small warning.
- Handle errors in one place: network failure, 401, 403 (scopes / SSO), GraphQL `errors` array, partial data. Return a typed error object `{ kind, message }` so the UI can show a friendly message.

## Popup (the main screen)
Size around 400×560 px. It must open fast: render **cached data immediately**, then refresh in the background and update in place.

- **Header**: avatar, "My tasks", task count, refresh button (spins while loading), "last updated 2 min ago", settings gear.
- **Project switcher**: tabs or a dropdown, with an "All projects" option.
- **Task list grouped by status**, in the board's column order. Each group header shows the status name, its GitHub color dot, and a count. Groups are collapsible (remember collapsed state). Hide the "Done" group by default (toggle in settings).
- **Task row**:
  - type icon (issue / PR / draft) and open/closed/merged color
  - title (2 lines max), `repo#number`, labels as small chips
  - priority / iteration / due date if the project has them (overdue dates in red)
  - **status dropdown** on the row: shows all status options of that project in board order. Picking one moves the task.
  - quick **← / →** buttons to move to the previous / next status column
  - click the title → open the issue/PR in a new tab
- **Moving status** must feel instant: **optimistic update** (the row jumps to the new group with a short highlight), then call the API. On failure, **roll back** the row and show an error toast with "Retry".
- **Search box** at the top: filters by title, repo, number, or label, as you type. `/` focuses it.
- **Sort** inside groups: last updated (default), priority, due date.
- **Copy menu** on each row: copy link, copy `#number`, copy a **branch name** like `123-fix-login-redirect` (slugified, max 50 chars).
- **Empty states**: no token → "Connect GitHub" button to options; no projects → "Add a project"; no tasks → "Nothing assigned to you 🎉".
- **Keyboard**: ↑/↓ to move between tasks, Enter to open, `[` / `]` to move status back/forward, `r` to refresh.
- Light and dark theme following `prefers-color-scheme`, styled close to GitHub's own look (Primer-like colors, system font). Accessible: real buttons, focus rings, `aria-label`s.

## Options page
- **Account**: token input (password field with show/hide), "Test & save", "Connected as @login", "Disconnect".
- **Projects**: add by URL, list with title, nickname, status-field picker, reorder, remove.
- **Preferences**:
  - auto-refresh interval: off / 5 / 15 / 30 min (default 15)
  - toolbar **badge** shows: nothing / all my open tasks / tasks in one chosen status (for example "In Progress")
  - hide "Done" group (on by default)
  - show closed issues and merged PRs (off by default)
  - **desktop notification when a new task is assigned to me** (off by default; request the `notifications` permission only when the user turns it on, via `optional_permissions`)
- "Clear cache" button.
- Save preferences in `chrome.storage.sync` (no secrets there). Popup and background react to changes without reloading.

## Background worker
- Use `chrome.alarms` for auto-refresh (not `setInterval`; MV3 workers get killed).
- After each refresh: save items to `chrome.storage.local` (cache with `fetchedAt`), update the badge, and compare with the previous list to detect **newly assigned tasks** for notifications. Clicking a notification opens the task.
- **Dedupe** refreshes: if one is already running, return the same promise.
- Message API between popup and worker, for example:
  - `{ type: "getTasks" }` → `{ tasks, projects, fetchedAt, error? }`
  - `{ type: "refresh" }`
  - `{ type: "moveStatus", projectId, itemId, fieldId, optionId }` → `{ ok, error? }`
  - `{ type: "validateProject", url }` → `{ project, statusFields } | { error }`
- Don't keep important state only in memory. Everything must survive the worker restarting.

## Permissions (keep them minimal, it matters for Web Store review)
- `permissions`: `storage`, `alarms`
- `optional_permissions`: `notifications`
- `host_permissions`: `https://api.github.com/*` only
- No `tabs`, no content scripts, no `<all_urls>`. Open links with `chrome.tabs.create({ url })` (works without the `tabs` permission).
- A strict CSP in the manifest. No `eval`, no inline scripts, no `innerHTML` with API data (titles and labels are user content, so build DOM nodes or escape text).

## Privacy (README + PRIVACY.md)
- The extension talks **only to `api.github.com`**. No analytics, no own server, no third parties.
- The token stays on the user's device in `chrome.storage.local`.
- Cached task data stays local and is deleted on "Disconnect" or "Clear cache".

## Edge cases to handle
- Projects with more than 100 items (pagination) and users in several orgs.
- The same issue added to two projects: show it once per project (each project has its own status).
- An item with **no status** set: show it in a "No status" group at the top.
- The status field or an option is renamed/deleted on GitHub after the user saved the project: refresh the field definition and handle missing options without crashing.
- Someone else moves the task on GitHub while the popup is open: the next refresh wins.
- Token expires or is revoked: show a "Reconnect" banner, keep showing cached tasks as read-only.
- Offline: show cached data with an "Offline" label, disable status changes.
- Very long titles, emoji, and non-Latin text in titles and labels.

## Code quality
- Small, clear functions. Constants (API URL, default preferences, alarm name, page sizes) at the top of each file.
- All GraphQL queries are named template strings in `github.js`, with a comment showing an example response shape.
- Comment the non-obvious parts: why filtering by assignee happens on the client, why the status field is configurable, how optimistic updates and rollback work, and the SSO error detection.
- Every `fetch` and every `chrome.runtime.sendMessage` is wrapped in error handling (the worker may be restarting). Nothing throws an uncaught error.

## Output
Return every file, each in its own code block with its file name as a heading, in this order: `manifest.json`, `github.js`, `background.js`, `popup.html`, `popup.css`, `popup.js`, `options.html`, `options.css`, `options.js`, `README.md`, `PRIVACY.md`.

Then give a short list of what is implemented, the known limits (for example: view filters are not applied, a PAT is less convenient than OAuth, very large projects take longer to load the first time), and ideas for later: OAuth Device Flow login, a full-tab **board view** with drag and drop, Chrome **side panel** mode, editing other fields (priority, iteration, assignees), adding a comment or creating a draft issue from the popup, a time tracker per task, and a Firefox version.
