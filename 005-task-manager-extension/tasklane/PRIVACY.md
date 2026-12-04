# Tasklane privacy policy

_Last updated: December 3, 2026_

Tasklane is a browser extension that shows the GitHub Projects tasks assigned to you and lets you change their status. This policy explains what data it handles and where that data goes.

## What Tasklane accesses

- **Your GitHub personal access token**, which you paste into the settings page.
- **Your GitHub account name and avatar**, to show which account is connected.
- **The projects you add** and their items: titles, numbers, repository names, assignees, labels, status and other project fields.

## Where the data goes

- Tasklane sends requests **only to `api.github.com`**, GitHub's official API, using your token. It has no server of its own and uses no analytics, tracking, advertising or third-party services.
- Your **token** is stored only on your device, in the browser's local extension storage (`chrome.storage.local`). It is never synced to other devices, never written to logs, and never included in error messages.
- **Cached task data** is stored only on your device (`chrome.storage.local`) so the popup opens instantly and works offline.
- Your **project list and preferences** (project links, nicknames, chosen status field, refresh interval, badge and display options) are saved in `chrome.storage.sync`. If you have Chrome sync turned on, Google syncs them across your Chrome profile. They contain no token and no task content.

## What Tasklane does not do

- It does not sell, share or transfer your data to anyone.
- It does not read the web pages you visit. It has no content scripts and no access to your tabs or browsing history.
- It does not use your data for anything other than showing and updating your own GitHub Projects tasks.

## Deleting your data

- **Disconnect** (settings → GitHub account) removes the token, your account details and all cached tasks from this browser.
- **Clear cache** (settings → Data) removes cached tasks.
- **Removing the extension** deletes everything it stored on this device.
- You can revoke the token at any time on GitHub: <https://github.com/settings/tokens>.

## Permissions

| Permission | Why |
| --- | --- |
| `storage` | Save the token (locally), cached tasks, your projects and preferences. |
| `alarms` | Refresh your tasks in the background at the interval you choose. |
| `https://api.github.com/*` | Talk to the GitHub API. No other site is contacted. |
| `notifications` (optional) | Only if you turn on "Notify me about new tasks". Chrome asks you first. |

## Contact

Questions or concerns: open an issue at <https://github.com/YslamB/it-ideas/issues>.
