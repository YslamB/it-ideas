# Chrome Web Store pre-submission review: Tasklane 0.1.0

Scanned: `tasklane/` (vanilla MV3, no build step). Date: 2026-12-03.

| Severity | Count |
| --- | --- |
| CRITICAL | 0 |
| HIGH | 0 |
| MEDIUM | 0 |
| ACTION (listing form, not code) | 2 |
| PASS | 15 |

**Verdict: LIKELY APPROVED.** First, finish the two listing-form actions at the end.

## Checks

| # | Check | Code | Result | Evidence |
| --- | --- | --- | --- | --- |
| 1 | Remote code execution | Blue Argon | PASS | No `eval`, `new Function`, remote `import()` or remote `<script>`. CSP: `script-src 'self'; object-src 'none'`. |
| 2 | Obfuscation | Red Titanium | PASS | Readable source, no `atob`/`fromCharCode`/hex blobs, no minification. |
| 3 | Excessive permissions | Purple Potassium | PASS | `storage` (all contexts), `alarms` (auto-refresh). `notifications` is optional and requested only when the user turns it on. Host: `https://api.github.com/*` only. No `tabs`, no content scripts, no `<all_urls>`. |
| 4 | Privacy policy | Purple Lithium | PASS | `tasklane/PRIVACY.md`, linked from the options page. |
| 5 | Metadata | Yellow Zinc | PASS | Icons 16/32/48/128, a description of 116 characters (limit 132), 4 screenshots (1280×800), a promo tile (440×280) and a store icon in `store-assets/`. |
| 6 | Single purpose | Red Magnesium | PASS | One purpose: view your GitHub Projects tasks and change their status. |
| 7 | Deceptive behavior | Red Nickel | PASS | The description matches what the extension does. |
| 8 | Insecure transmission | Purple Copper | PASS | HTTPS only. The only `http://` string is the SVG namespace (`popup.js`). |
| 9 | Keyword stuffing | Yellow Argon | PASS | Name "Tasklane for GitHub Projects" uses the "for <product>" form for the trademark. |
| 10 | Minimum functionality | Yellow Potassium | PASS | Full feature set, with unit tests and end-to-end tests. |
| 11 | Undisclosed affiliate links | Grey Titanium | PASS | None. |
| 12 | Crypto mining | Grey Silicon | PASS | None. |
| 13 | Copyright circumvention | Blue Zinc | PASS | None. |
| 14 | Notification spam | Yellow Nickel | PASS | Off by default and opt-in. Only for newly assigned tasks, at most 3 per refresh (then one summary). Never on the first load of a project. |
| 15 | Data collection without consent | Purple Nickel | PASS | No analytics and no developer server. The token stays in `chrome.storage.local`, and data goes only to `api.github.com`. |

Also checked: no `innerHTML`, `outerHTML`, `insertAdjacentHTML` or `document.write` anywhere. All API text goes through `textContent`. No inline event handlers or inline `style=""` in HTML. The background sender check rejects messages from other extensions. Avatar URLs and opened links are limited to `avatars.githubusercontent.com` and `https://github.com`. End-to-end runs logged no console or CSP errors.

## Actions for the listing form (not code)

1. **Host the privacy policy at a public URL.** The dashboard needs a link, not a file in the package. For example, link to `tasklane/PRIVACY.md` on GitHub.
2. **Privacy practices tab.** Declare **Authentication information** (the GitHub token) and **Website content** (task titles from GitHub), used only for the extension's single purpose and not sold or transferred. Tick the three certification boxes. Justify the permissions with:
   - `storage`: "Stores the user's GitHub token locally, cached tasks, the project list and preferences."
   - `alarms`: "Refreshes the user's tasks in the background at the interval they choose."
   - Host `api.github.com`: "The only server the extension talks to, to read and update the user's GitHub Projects."
   - `notifications` (optional): "Optional desktop notification when a new task is assigned to the user."
