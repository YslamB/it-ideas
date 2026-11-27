You are a senior browser-extension engineer with deep knowledge of Chrome Manifest V3, service workers, and network behavior. Build an MVP Chrome extension called **"OpenSites"**.

## Goal
In our country many websites are blocked. When people search on Google, they click a result and only then find out that the site does not open. OpenSites fixes this: **on the Google search results page, it checks every result's domain in the background and shows a status icon next to it**:
- ✅ green check: the site responds, it will open.
- ❌ red X: the site does not respond (blocked or down), don't bother clicking.

The user sees which results work **before** clicking. The extension works **only on Google search result pages**. It does nothing on any other site.

## Deliverable
- A ready-to-load **unpacked extension folder** (load via `chrome://extensions` → Developer mode → Load unpacked). No build step, no bundler, no npm.
- Plain vanilla JavaScript (ES2022), no frameworks, no external libraries, nothing loaded from a CDN.
- Files:
  - `manifest.json`
  - `background.js` (service worker: does all the network checks and the cache)
  - `content.js` + `content.css` (runs on Google search pages: finds results, draws icons)
  - `popup.html` + `popup.js` + `popup.css` (small settings popup)
  - `README.md` (how to install, how it works, known limits)
- Icons are optional. If you include them, generate simple PNGs (16/48/128). The extension must load fine without them.

## Important: how to "ping"
A browser extension **cannot send real ICMP ping**. Do this instead, and explain it in the README:
- From the **background service worker**, send an HTTP request to the result's origin (`scheme://host/`, not the full path) using `fetch` with `method: "HEAD"`, `credentials: "omit"`, `cache: "no-store"`, `redirect: "follow"`.
- Use an `AbortController` timeout (default **6 seconds**, configurable).
- Use the **same scheme as the result link** (https stays https). Some blocks only hit HTTPS (SNI filtering), so checking http instead would give a false "works".
- Decide the status:
  - **Any HTTP response** (200, 301, 403, 404, 405, 500, anything) = the server is reachable → ✅. A 405 on HEAD still means the site is reachable.
  - **Network error** (DNS fail, connection reset, TLS error) or **timeout** = ❌.
  - **Redirected to a block page** = ❌. Many ISPs redirect blocked sites to their own "this site is blocked" page. Check `response.url` after redirects: if the final host is different from the original domain and is in a user-editable **block-page host list** (in settings), mark it ❌ with reason "redirected to block page".
  - Optional third state ⚠️ yellow **"slow"**: the site responded, but after more than 3 seconds.
- The content script must **never** do the fetch itself (CORS and page CSP will break it). It sends a message to the background worker and gets the result back.
- Needed permissions: `host_permissions: ["<all_urls>"]` (to fetch any domain from the worker), `storage`. Nothing else. No `tabs`, no `webRequest`, no `history`.

## Running only on Google
- Chrome match patterns **cannot use a wildcard TLD** (`*://www.google.*/*` is invalid). List the Google domains explicitly in `content_scripts.matches`, with path `/search*`. Include at least: `google.com`, `google.tm`, `google.ru`, `google.com.tr`, `google.co.uk`, `google.de`, `google.kz`, `google.az` (both `www.` and no-`www`). Put the list in one place so it is easy to extend.
- In `content.js`, double-check `location.pathname === "/search"` and that it is a normal web search (not Images, Maps, Shopping). On any other page, exit right away.

## Content script: find results and draw icons
- Find organic results inside `#search` / `#rso`. Google changes its class names often, so **do not depend on obfuscated class names**. Use stable structure: an `<a href>` that contains an `<h3>`. Also handle the domain/breadcrumb line (`cite`) if present.
- Get the real target URL from the link. If the href is a Google redirect (`/url?q=...` or `/url?url=...`), read the real URL from the query param.
- Skip Google's own links (google.*, youtube.com is fine to check, but skip `webcache`, `translate.google`, etc.), and `javascript:` / `#` links.
- Also badge **ads** (`#tads`, `#bottomads`) and **sitelinks** if they point to external domains. Each unique domain is checked only once per page.
- Place the icon **right next to the domain/site name** of each result (before the `cite` line or next to the title if there is no `cite`). It must look native: small (14–16px), vertically centered, does not shift the layout, works in Google's **light and dark** themes.
- Draw icons as **inline SVG** (no image files), so they stay sharp.
- Icon states:
  - **checking**: small grey spinner
  - **reachable**: green check-circle
  - **unreachable**: red X-circle
  - **slow** (optional): yellow clock
- **Tooltip** on hover (use `title` or a small custom tooltip): domain, status, response time in ms, and the reason on failure ("timeout after 6s", "DNS error", "connection refused", "redirected to block page").
- **Click on the icon** = re-check that domain now (skip cache). It must **not** open the result link (stop propagation / prevent default).
- Use a **`MutationObserver`** on the results container, because Google loads more results dynamically ("More results", continuous scroll, back/forward cache). Mark processed links with a `data-opensites` attribute so nothing gets badged twice.
- Prefix all injected CSS classes (`.opensites-…`) so they never collide with Google's styles.

## Background worker: checks and cache
- **Dedupe**: if the same domain is already being checked, reuse the same pending promise.
- **Concurrency limit**: at most **6 checks at the same time**, queue the rest. A results page can have 10–30 domains.
- **Cache** results per domain in `chrome.storage.session` (or `storage.local`) with a TTL: **✅ results for 30 minutes, ❌ results for 5 minutes** (blocks can change, sites come back). Configurable.
- Remember that MV3 service workers can be killed at any time. Don't keep important state only in memory; the cache must survive in storage.
- Message API between content and background, for example:
  - `{ type: "check", url }` → `{ domain, status: "ok" | "blocked" | "slow", ms, reason, checkedAt }`
  - `{ type: "recheck", url }` (ignores cache)
  - `{ type: "clearCache" }`

## Popup (settings)
- Toggle: **enable / disable** the extension.
- Timeout (seconds), slow threshold, and cache TTLs.
- Toggle: show the "slow" yellow state or not.
- Editable list of **block-page hosts** (one per line).
- **"Clear cache"** button.
- Small counter for the current tab: "12 checked · 9 open · 3 blocked".
- A short note: *"If you use a VPN, results show what works through your VPN, not your normal connection."*
- Save settings in `chrome.storage.sync`. The content script and the worker must react to setting changes without a page reload where possible.

## Privacy (put this in the README too)
- The only network requests are the HEAD requests to the result sites themselves. No analytics, no own server, no third-party API.
- Never send cookies (`credentials: "omit"`).
- Do not store search queries. Store only domain → status in the cache.

## Edge cases to handle
- The same domain appears many times on the page: one check, update all icons for it.
- Very slow sites that hang: the timeout must always fire, and the spinner must never stay forever.
- `http://` only sites, IP addresses, non-standard ports, internationalized domains (punycode).
- The page language is not English (selectors must not depend on text).
- Extension disabled in the popup: remove all icons from open Google tabs.
- Back/forward navigation and Google's instant search updates (the URL changes without a full reload).

## Code quality
- Small, clear functions. Put constants (Google domain list, default settings, TTLs, timeouts) at the top of each file.
- Comment the non-obvious parts: why HEAD, why any HTTP status counts as "reachable", why the same scheme is used, the block-page detection, and the Google redirect-URL parsing.
- Handle every `fetch` error and every `chrome.runtime.sendMessage` error (the worker may be restarting). Nothing should throw into the Google page.

## Output
Return every file, each in its own code block with its file name as a heading, in this order: `manifest.json`, `background.js`, `content.js`, `content.css`, `popup.html`, `popup.css`, `popup.js`, `README.md`.

Then give a short list of what is implemented, the known limits (for example: a site can answer HEAD but still fail to load because its CDN or scripts are blocked; results depend on the user's current network/VPN), and ideas for later: checking the main CDN/asset hosts too, a Firefox version, support for Bing/Yandex/DuckDuckGo, an optional shared community list of blocked sites, and a "find a mirror/alternative" link next to blocked results.
