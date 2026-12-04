You are a senior browser-extension engineer with deep knowledge of Chrome Manifest V3, service workers, the **GitHub GraphQL API (Projects v2)**, the **Jira Cloud REST API (v3 + Agile 1.0)** and the **Notion API**. You are extending an existing extension, not building a new one.

## Context
**Tasklane** (folder `tasklane/`, v0.1.0) is a working MV3 extension: click the toolbar icon and see every GitHub Projects v2 task assigned to you, grouped by status in board-column order, and move a task to another status in one click. Read these files before changing anything:

- `manifest.json`: permissions `storage`, `alarms`; optional `notifications`; host `https://api.github.com/*`; strict CSP.
- `github.js`: GraphQL client, URL parser, error classification, `normalizeProject` / `normalizeItem` / `isAssignedTo`. No `chrome.*` calls.
- `background.js`: service worker. Token (`getToken()` is the auth seam), refresh, cache, badge, alarms, notifications, message handler.
- `shared.js`: storage keys (`LOCAL`, `SYNC`, `SESSION`), default prefs, pure helpers (grouping, sorting, search, badge, branch names).
- `popup.*`, `options.*`, `README.md`, `PRIVACY.md`. Also read `../PROMPT.md`: it was the original spec and all its rules still apply.

The working tree has uncommitted changes in `popup.*`, `options.html` and `README.md`. Build on the current files. Do not regenerate them from scratch or revert those changes.

## Goal
Add two new task sources next to GitHub:
1. **Jira** (Jira Cloud): issues assigned to me, from a board or project.
2. **Notion**: pages assigned to me in a Notion database used as a task board.

The user experience stays the same: one popup and one list grouped by status, with one-click status changes saved to the source immediately. A user can connect any combination of GitHub, Jira and Notion, and can also connect none of them and only one later. A user who only uses Jira or Notion must never be asked for a GitHub token.

It is still a **public Chrome Web Store extension**: nothing hardcoded (no site, workspace, database, project or token), no build step, no npm, no external libraries, no remote code, vanilla ES2022 modules.

## Architecture: providers
Refactor into a small provider layer. Do not put `if (provider === ...)` branches all over the popup.

```
tasklane/
  providers/
    index.js     # registry: { github, jira, notion }, getProvider(id)
    github.js    # moved from ./github.js, same behavior, adapted to the interface
    jira.js
    notion.js
```

Each provider module exports the same interface. It is pure apart from `fetch`, has no `chrome.*` calls, and can be unit-tested in Node:

| Export | Purpose |
| --- | --- |
| `id`, `label`, `icon` | `'github' \| 'jira' \| 'notion'`, display name, and an inline SVG string (no remote images). |
| `fetchAccount(creds)` | Validate credentials and return `{ id, login, name, avatarUrl }`. |
| `parseSourceUrl(input)` | Parse a pasted URL into a source descriptor, or throw a helpful `TasklaneError`. |
| `fetchSource(creds, descriptor)` | Load the board/project/database: id, title, url, **status options in column order**, and the fields the user can pick. |
| `fetchMyTasks(creds, source, account)` | Return normalized tasks assigned to the current user, fully paginated. |
| `getMoveTargets(creds, task, source)` | Return the statuses this task can move to. For Jira this differs per issue; see below. |
| `moveTask(creds, task, target)` | Change the status and return the updated task. |
| `classifyError(response, body)` | Map errors to the existing error kinds: `auth`, `scopes`, `sso`, `not_found`, `no_access`, `rate_limit`, `network`, plus any new kind with a clear user message. |

**Normalized task** (extend today's `normalizeItem` shape, don't break it):
`key` (globally unique: `${provider}:${sourceId}:${itemId}`), `provider`, `sourceId`, `itemId`, `type`, `title`, `displayId` (GitHub `#123`, Jira `PROJ-123`, Notion unique-ID property if the database has one, else `null`), `url`, `state`, `assignees`, `labels`, `updatedAt`, `status: { optionId, name } | null`, `priority`, `dueDate`, `estimate`, `iteration`. Use `null` when a provider has no value for a field.

Keep `isAssignedTo` / "assigned to me" semantics per provider. Branch names and the copy menu use `displayId` (for example `PROJ-123-fix-login-redirect`).

## Storage and migration
- `LOCAL.TOKEN` becomes `LOCAL.CREDENTIALS`: `{ github: { token }, jira: { site, email, apiToken }, notion: { token } }`. It is read only in `background.js`, through **one `getCredentials(provider)` seam per provider**, so OAuth can replace it later (GitHub Device Flow, Atlassian OAuth 2.0 3LO, Notion public-integration OAuth). Secrets never go to `storage.sync`, logs or error messages.
- `LOCAL.ACCOUNT` becomes `{ [provider]: account }`.
- `SYNC.PROJECTS` entries get a `provider` field and provider-specific settings (for example the Notion status, assignee and date property ids, or the Jira board id). Keep the list ordered and shared across providers.
- Cache entries are keyed by source key, which already includes the provider.
- **Migration on `runtime.onInstalled` (reason `update`)**: move the old `token` into `credentials.github.token`, set `provider: 'github'` on existing projects, and keep the cache valid or clear it cleanly. A v0.1.0 user must update and see their tasks with no action needed. Write the migration as a pure function and test it.

## Jira (Jira Cloud only)
**Auth (MVP):** site URL (`https://<site>.atlassian.net`), account email, and an **API token** from <https://id.atlassian.com/manage-profile/security/api-tokens>. Send `Authorization: Basic base64(email:apiToken)`. Validate with `GET /rest/api/3/myself` → `accountId`, `displayName`, `avatarUrls`. The options page explains where to create the token, with a direct link.

**Sources:** the user pastes one of these:
- a board: `https://<site>.atlassian.net/jira/software/projects/<KEY>/boards/<id>` (also the `/c/projects/...` and `/jira/software/c/...` variants, with or without query strings)
- a project: `https://<site>.atlassian.net/browse/<KEY>` or `https://<site>.atlassian.net/jira/software/projects/<KEY>/...`

Reject other hosts and paths with a clear message. If the pasted site differs from the connected site, tell the user.

**Columns / status order:**
- For a board: `GET /rest/agile/1.0/board/{id}/configuration` → `columnConfig.columns[]`, each column mapped to its status ids. Group tasks by **board column**, in board order.
- For a project: `GET /rest/api/3/project/{key}/statuses` (or the workflow statuses), ordered by status category (To Do → In Progress → Done).

**My tasks:** use the **enhanced JQL search** `POST /rest/api/3/search/jql`, paginated with `nextPageToken`. The old `/rest/api/3/search` endpoint is deprecated, so don't use it. JQL: `assignee = currentUser() AND project = <KEY>` (for a board, add the board's filter via `GET /rest/agile/1.0/board/{id}/filter` or use the board's issue endpoint). Hide resolved issues according to the existing `hideDone` pref. Request only the fields you need: `summary,status,priority,duedate,labels,assignee,updated,issuetype`, plus story points or a sprint if present.

**Moving:** Jira does **not** let you set a status directly. You must run a workflow transition.
- `GET /rest/api/3/issue/{key}/transitions` lists the allowed transitions. Map each transition's `to.id` to a column/status. Fetch this lazily when the status dropdown opens, and cache it briefly.
- Move with `POST /rest/api/3/issue/{key}/transitions` `{ transition: { id } }`.
- Disable statuses that no transition reaches, with a tooltip ("No transition from <current> to <target> in this workflow").
- If the transition needs a screen or required fields (400 with `errors`), don't guess values. Show "This move needs extra fields in Jira" with a link that opens the issue.
- The ← / → buttons move to the nearest **reachable** column.
- The existing "recent moves" protection must cover Jira and Notion too.

**Limits:** respect `429` + `Retry-After`. Back off and slow auto-refresh as the GitHub rate-limit logic already does.

**Out of scope (list under Known limits):** Jira Server / Data Center, editing fields other than status, and Atlassian OAuth.

## Notion
**Auth (MVP):** an **internal integration secret** (`ntn_…` or the older `secret_…`) from <https://www.notion.so/profile/integrations>. Send headers `Authorization: Bearer <token>` and `Notion-Version: <current version>`. **Check the current Notion API version and its database model before coding.** Newer versions split a database into one or more **data sources**: query through `data_sources/{id}/query`, and update a page's properties through the data source schema. Support that model, and keep the version string in one constant. The options page explains the two required steps:
1. Create the integration with **Read content** and **Update content** capabilities, plus **Read user information** (needed to list people).
2. Open the database in Notion → `•••` → **Connections** → add the integration. Without this, every call returns `object_not_found`. Detect that case and say exactly this, instead of "not found".

**Who is "me":** `GET /v1/users/me` on an internal integration returns the **bot**, not the person. So after connecting, the user picks **"Which Notion user are you?"** from `GET /v1/users` (people only, not bots), with a search box. Save `notionUserId`. Never guess from an email.

**Sources:** the user pastes a database URL (`https://www.notion.so/<workspace>/<title>-<32hex>?v=<viewId>`, also `notion.site` and bare 32-hex or UUID ids). Extract the database id; save the view id but don't apply view filters (same rule as GitHub). Then load the schema and let the user pick:
- **Status property**: type `status` (preferred) or `select`. Default to one named `Status`. Column order = option order. For `status`, also respect its groups (To-do / In progress / Complete) for `hideDone`.
- **Assignee property**: type `people`. Default to the first one named `Assignee`, `Assignees`, `Owner` or `Person`.
- Optional **Due date** (`date`), **Priority** (`select`), and **ID** (`unique_id`, used as `displayId`).

**My tasks:** query with a server-side filter `{ property: <assignee>, people: { contains: notionUserId } }`, `page_size: 100`, and paginate with `start_cursor` / `has_more`. Skip archived and in-trash pages. The title comes from the `title`-type property, and the URL from `page.url`.

**Moving:** `PATCH /v1/pages/{id}` with `{ properties: { [statusPropId]: { status: { id } } } }` (or `select: { id }`). Use option ids, not names, so renamed options keep working.

**Limits:** Notion allows about 3 requests per second on average. Add a small per-provider request queue/throttle, and honor `429` + `Retry-After`. Large databases: stop at 5,000 pages, the same cap as GitHub.

**Out of scope:** Notion public OAuth, creating pages, and editing other properties.

## Permissions and CSP (important for Web Store review and existing users)
- **Do not add new required host permissions.** That would disable the extension for existing users on update. Add:
  `"optional_host_permissions": ["https://*.atlassian.net/*", "https://api.notion.com/*"]`
  and call `chrome.permissions.request` **from the user's click** on "Connect Jira" / "Connect Notion" in the options page. For Jira, request only the exact site origin (`https://<site>.atlassian.net/*`), not the wildcard. On disconnect, `chrome.permissions.remove` that origin.
- Before any provider call, check `chrome.permissions.contains`. If permission is missing (the user revoked it), show a "Grant access" banner instead of failing silently.
- Update `connect-src` in the CSP: `https://api.github.com https://*.atlassian.net https://api.notion.com`.
- Do **not** widen `img-src` to arbitrary hosts. Jira and Notion avatars come from many CDNs, so show **initials avatars** for them, generated locally.
- All API calls stay in the service worker (host permissions bypass CORS there; Notion's API does not allow browser CORS anyway). Popup and options talk to the worker through the existing message channel.

## Popup changes
- The project switcher shows a small provider icon per source and has an "All" option. "All" merges tasks across providers. Its status groups are matched **by name, case-insensitive**, ordered by the first source that has that status, with "No status" last.
- Each row shows `displayId` and a provider icon. Keep search, sort, collapse, copy menu, keyboard support and the scroll and focus preservation exactly as they work now.
- Per-provider error states: an expired Jira token must not hide GitHub tasks. Show a per-source banner ("Jira: token expired. Reconnect") and keep the other sources live. Each provider has its own offline/read-only cached state.
- The empty state, when nothing is connected, offers three "Connect" buttons.

## Options page changes
- The **Accounts** section has one card per provider: Connect / Connected as (initials or avatar) / Disconnect, with setup instructions in a collapsible "How to get a token". Disconnecting a provider removes only that provider's credentials, sources, cache and permission.
- The **Add source** input accepts a GitHub, Jira or Notion URL. Detect the provider from the URL. If that provider isn't connected yet, say so and point to its card.
- After a source is added, show the provider-specific pickers: GitHub status field (as today), Jira board vs. project, and the Notion property pickers plus "which user are you".

## Background worker
- Refresh all sources in parallel, with one concurrency limit per provider. Dedupe refreshes as today. A failure in one source never blocks the others.
- The badge count and the "new task assigned" notifications cover all providers. Notification ids include the provider.
- Rate-limit and back-off state is tracked per provider.

## Branding and docs
- `manifest.json`: bump to `0.2.0`. Rename to **"Tasklane: GitHub, Jira & Notion tasks"** (keep `short_name` "Tasklane"), and update the description.
- `README.md`: add Jira and Notion setup sections (token creation step by step, sharing the database with the integration, picking "who you are"), update the "How it works" diagram and file table, update Known limits, and add OAuth for Jira and Notion to "Ideas for later".
- `PRIVACY.md`: list exactly which hosts are contacted (`api.github.com`, the user's own `<site>.atlassian.net`, `api.notion.com`), and state that credentials stay in `chrome.storage.local` and nothing goes to any other server.
- Add a short **permission justification** paragraph for the Web Store listing covering `optional_host_permissions`.

## Tests
The README says tests live in `005-task-manager-extension/tests/*.test.mjs`, but that folder doesn't exist. Create it. Use Node's built-in runner (`node --test`) with no dependencies. Cover:
- URL parsers for all three providers (valid variants, query strings, trailing slashes, wrong host, wrong path, Notion bare ids)
- the storage migration from v0.1.0
- Jira: column mapping from board configuration, transition-to-column reachability, ← / → picking the nearest reachable column, and error classification (401, 403, 404, 429, transition 400)
- Notion: schema → property defaults, `object_not_found` → "share the database with the integration", status vs. select option handling, people filter construction, and pagination
- normalization to the shared task shape for each provider, and "All" view status grouping by name
- the throttle/queue: it respects `Retry-After`

Mock `fetch` with recorded JSON fixtures. Don't call real APIs in tests.

## Code quality
- Keep the existing style: small pure functions, JSDoc on exported functions, a comment only where the *why* isn't obvious, and no dead code.
- Never log credentials, auth headers or full response bodies that might contain them.
- Every user-facing error says what happened and what to do next.
- No regressions for GitHub-only users. Run through the existing GitHub flows after the refactor.

## Output
1. A short plan (files added, changed and moved) before writing code.
2. The changed and new files, complete. No "rest unchanged" placeholders inside files you touch.
3. A manual test checklist: fresh install (each provider alone and all three together), update from v0.1.0, token revoked, permission revoked, Notion database not shared, Jira transition blocked, and offline.
4. The exact `node --test` command and its passing output.
