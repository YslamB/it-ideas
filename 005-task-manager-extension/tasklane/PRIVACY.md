# Tasklane privacy policy

_Last updated: December 4, 2026_

Tasklane is a browser extension that shows the tasks assigned to you in GitHub Projects, Jira Cloud and Notion, and lets you change their status. This policy explains what data it handles and where that data goes.

## What Tasklane accesses

Only for the services you choose to connect:

- **GitHub**: your personal access token, your account name and avatar, and the projects you add with their items (titles, numbers, repository names, assignees, labels, status and other project fields).
- **Jira Cloud**: your Jira site address, your account email, your API token, your account ID and display name, and the boards or projects you add with the issues assigned to you (key, summary, status, priority, due date, labels, issue type, story points and sprint).
- **Notion**: your integration secret, the integration's name and workspace name, the list of people in the workspace (so you can pick "which user are you"), and the databases you add with the pages assigned to you (title, status, assignee, due date, priority and ID properties).

## Where the data goes

Tasklane sends requests **only** to these hosts, and only for the services you connect:

| Service | Host | When |
| --- | --- | --- |
| GitHub | `api.github.com` | After you connect GitHub. |
| Jira Cloud | your own site, for example `acme.atlassian.net` | After you connect Jira and allow that one site in Chrome's prompt. |
| Notion | `api.notion.com` | After you connect Notion and allow it in Chrome's prompt. |

- Tasklane has **no server of its own**. It uses no analytics, tracking, advertising or third-party services. Nothing is sent anywhere else.
- Your **credentials** (GitHub token, Jira email and API token, Notion secret) are stored only on your device, in the browser's local extension storage (`chrome.storage.local`). Each one is sent only to its own service. They are never synced to other devices, never written to logs, and never included in error messages.
- **Cached task data** is stored only on your device (`chrome.storage.local`) so the popup opens instantly and works offline.
- Your **source list and preferences** (source links, nicknames, chosen status fields and properties, refresh interval, badge and display options) are saved in `chrome.storage.sync`. If you have Chrome sync turned on, Google syncs them across your Chrome profile. They contain no credentials and no task content.

## What Tasklane does not do

- It does not sell, share or transfer your data to anyone.
- It does not read the web pages you visit. It has no content scripts and no access to your tabs or browsing history.
- It does not use your data for anything other than showing and updating your own tasks.

## Deleting your data

- **Disconnect** (settings → Accounts → the provider) removes that provider's credentials, account details, sources and cached tasks from this browser, and gives back its site permission.
- **Clear cache** (settings → Data) removes all cached tasks.
- **Removing the extension** deletes everything it stored on this device.
- You can revoke the credentials at any time at the source:
  - GitHub: <https://github.com/settings/tokens>
  - Atlassian: <https://id.atlassian.com/manage-profile/security/api-tokens>
  - Notion: <https://www.notion.so/profile/integrations>

## Permissions

| Permission | Why |
| --- | --- |
| `storage` | Save credentials (locally), cached tasks, your sources and preferences. |
| `alarms` | Refresh your tasks in the background at the interval you choose. |
| `https://api.github.com/*` | Talk to the GitHub API. |
| `https://*.atlassian.net/*` (optional) | Requested only when you click **Connect Jira**, and then only for your own site (for example `https://acme.atlassian.net/*`). Removed when you disconnect Jira. |
| `https://api.notion.com/*` (optional) | Requested only when you click **Connect Notion**. Removed when you disconnect Notion. |
| `notifications` (optional) | Only if you turn on "Notify me about new tasks". Chrome asks you first. |

## Contact

Questions or concerns: open an issue at <https://github.com/YslamB/it-ideas/issues>.
