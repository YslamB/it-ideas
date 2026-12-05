# OpenSites

**See which search results actually open on your network before you click.**

In many countries a lot of websites are blocked, and you only find out after you click a search result and wait for it to fail. OpenSites checks every result on a search results page in the background and puts a small icon next to each one:

| Icon | Meaning |
| --- | --- |
| ✅ green check | The site answered. It will open. |
| ⚠️ yellow clock | The site answered, but slowly (over 3 s by default). Optional. |
| ❌ red X | No answer: blocked, down, timed out, or redirected to an ISP block page. Don't bother clicking. |
| ⏳ grey spinner | Checking now. |
| ❔ grey question mark | Could not check (for example, the extension was restarting). Click to retry. |

Hover over an icon to see the domain, status, response time and the reason a check failed. Click the icon to check that site again right away. Clicking the icon never opens the result.

OpenSites runs only on search result pages of these engines. It does nothing on any other site.

| Engine | Pages |
| --- | --- |
| Google | `google.com/search` and 30+ country domains (`google.tm`, `google.ru`, `google.com.tr`…) |
| Bing | `www.bing.com/search`, `cn.bing.com/search` |
| Yandex | `yandex.ru/search/` and other Yandex domains (`yandex.com`, `yandex.com.tr`, `yandex.kz`, `yandex.tm`…), `ya.ru/search/` |
| Yahoo | `search.yahoo.com/search` and regional versions (`uk.search.yahoo.com`…) |
| DuckDuckGo | `duckduckgo.com/?q=…`, plus the no-JavaScript `html.duckduckgo.com` and `lite.duckduckgo.com` |
| Baidu | `www.baidu.com/s` |
| Brave Search | `search.brave.com/search` |
| Ecosia | `www.ecosia.org/search` |
| Startpage | `startpage.com/sp/search`, `startpage.com/do/search` |

Only web results are checked. Images, Videos, Maps, Shopping and similar tabs are skipped.

---

## Install (unpacked)

1. Download or clone this folder (`opensites/`).
2. Open `chrome://extensions` in Chrome (Edge, Brave, Opera, Vivaldi and other Chromium browsers work too).
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and pick the `opensites/` folder.
5. **Reload any search tabs that were already open.** Chrome only injects into pages loaded after installation.

There is no build step, no npm and no external libraries. Everything is plain JavaScript (ES2022) and runs as-is. It needs Chrome 110 or later.

## Files

| File | Role |
| --- | --- |
| `manifest.json` | Manifest V3. Permissions: `storage` + `host_permissions: <all_urls>`. Lists the search pages the content script runs on. |
| `background.js` | Service worker. Runs every network check, the cache, the concurrency queue and the toolbar badge. |
| `content.js` / `content.css` | Runs on search result pages. Has one small adapter per search engine, finds results, draws the icons and the tooltip, and talks to the worker. |
| `popup.html` / `popup.css` / `popup.js` | Settings and the counter for the current tab. |
| `icons/` | Toolbar and store icons (16/32/48/128). |

---

## How it works

```
Search results page                      Background service worker
───────────────────                      ─────────────────────────
content.js                               background.js
  finds result links (link + heading)      ┌─ cache hit (storage.session)? → answer
  reads real URL (unwraps redirects)       │
  draws ⏳ next to the <cite> line  ──────► ├─ already checking this origin? → share promise
  sendMessage({type:"check", url})         │
                                           └─ queue (max 6 at once)
                                                 fetch(origin + "/", {method:"HEAD", …})
  draws ✅ / ⚠️ / ❌   ◄────────────────────────  { status, ms, reason, checkedAt }
```

### Why not a real "ping"?

Browser extensions cannot send ICMP ping, and ICMP wouldn't answer the right question anyway: many blocks happen at the DNS, TLS or HTTP level, not the IP level. OpenSites asks the question that matters instead: **can this browser load something from this site right now?**

The background worker sends one HTTP request per site:

```js
fetch(`${origin}/`, {
  method: "HEAD",          // headers only, no page body is downloaded
  credentials: "omit",     // never send cookies
  cache: "no-store",       // always a fresh answer, never the browser cache
  redirect: "follow",      // follow redirects so we can see where we land
  referrerPolicy: "no-referrer",
  signal,                  // AbortController: 6 s timeout by default
});
```

- **Only the origin** (`scheme://host:port/`) is requested, never the full result URL.
- **The same scheme as the result link is used.** An `https://` result is checked over https. Many blocks only affect HTTPS (SNI filtering), so checking `http://` instead could report a false "works".
- The request comes from the service worker, not from the search page. The worker has `<all_urls>` host permission, so CORS does not apply and it can read the status code and final URL. The content script never fetches anything, because the search page's CSP and CORS would break it.

### How a status is decided

| What happened | Status |
| --- | --- |
| **Any HTTP response**: 200, 301, 403, 404, 405, 500… | ✅ The server is reachable: DNS, TCP, TLS and HTTP all worked. Many servers answer `HEAD` with 403 or 405 and still open fine in a browser. |
| Any response, but slower than the "slow" threshold | ⚠️ (if enabled) |
| Network error: DNS failure, connection refused/reset, TLS error | ❌ |
| No answer before the timeout | ❌ "timeout after 6s" |
| Redirected to a host on your **block-page list** | ❌ "redirected to block page (…)" |
| A public site redirected to a private address (10.x, 192.168.x, 100.64.x…) | ❌ An ISP block page or captive portal |

**Block-page detection.** Many ISPs don't drop blocked plain-http sites. They redirect them to their own "this site is blocked" page instead. `fetch` follows the redirect, and `response.url` then points to the ISP's host. If that host (or a parent domain of it) is in the editable block-page list in the popup, the result is ❌. Add your ISP's block-page host there. You can find it by opening a blocked `http://` site and looking at the address bar.

**About error messages:** `fetch` deliberately hides the exact network error (DNS vs refused vs TLS) from JavaScript. All of these show up as one generic "Failed to fetch", so the tooltip says "network error: DNS failure, connection refused/reset or TLS error" rather than guessing.

### Cache, dedupe and limits

- Results are cached per origin in `chrome.storage.session`: ✅ for **30 min**, ❌ for **5 min** (blocks change and sites come back). Both are configurable, and 0 disables caching.
- The cache lives in session storage, so it survives the service worker being stopped (MV3 workers can be killed at any moment) and is wiped when the browser closes.
- A status is re-derived from the stored raw result on every read. That means editing the block-page list or the slow threshold takes effect immediately, even for cached sites.
- If the same origin is already being checked, every caller shares the same in-flight request.
- At most **6 checks run at the same time**. The rest wait in a queue, and the timeout starts only when a check actually starts.
- A check that failed because *you* were offline is not cached.

### Finding results

Search engines change their class names often, so OpenSites relies on stable structure. Each engine has a small adapter at the top of `content.js`. It says where results live, how a result title looks (a heading inside the link like Google's `<a><h3>`, or around it like Bing's `<h2><a>`), where the domain line is, and how to read the engine's redirect links. Nothing depends on the page language.

| Engine | Results in | Real URL comes from |
| --- | --- | --- |
| Google | `#search`, `#rso`, `#tads`, `#bottomads`… | the link, or `/url?q=…`, `/aclk?…&adurl=…` |
| Bing | `#b_results`, `#b_context` | `/ck/a?…&u=a1<base64>`, decoded |
| Yandex | `#search-result` | the link; for ads, the domain shown in the path line |
| Yahoo | `#web`, `#main` | `r.search.yahoo.com/…/RU=<url>/…` |
| DuckDuckGo | `[data-testid=mainline]`, `#links` | the link, `/l/?uddg=<url>`, or `y.js?ad_domain=…` for ads |
| Baidu | `#content_left` | the result's `mu` attribute (title links are opaque `/link?url=…`) |
| Brave Search | `#results`, `main` | the domain shown in the result's `<cite>` (links are opaque `/go/v1/…`) |
| Ecosia, Startpage | `main` and the main result column | the link (they link directly) |

- The engine's own links (`google.*`, `bing.com`, `yandex.*`, `duckduckgo.com`…, caches, ad servers) are skipped, along with `javascript:` and `#` links. YouTube *is* checked.
- Sitelinks with their own title are badged. Small inline sitelinks are badged only when they point to a different origin than their result.
- The icon goes at the start of the domain line (`<cite>` on Google, Bing and Brave, the path line on Yandex, the URL line on DuckDuckGo), or after the title if there is none.
- A `MutationObserver` picks up results that the engine adds later ("More results", continuous scroll, instant search). Processed links are marked with `data-opensites`, so nothing is badged twice. If a React/Svelte re-render removes an icon, or reuses a link for a different result, the link is badged again.
- URL changes without a reload (`pushState`, back/forward, bfcache restore) are detected, so DuckDuckGo's in-page searches work too.
- Icons are inline SVG built with `createElementNS`, because Google enforces Trusted Types, which blocks `innerHTML`. They follow the page's light or dark theme, detected from the page's real background colour rather than the OS setting.

### Adding a domain or an engine

Chrome match patterns can't use a wildcard TLD (`*://www.google.*/*` is invalid), so every search page is listed in `manifest.json` → `content_scripts[0].matches`. To add a domain for an engine that is already supported (another Google or Yandex country domain, for example), append it and reload the extension:

```json
"*://www.google.example/search*",
"*://google.example/search*"
```

`content.js` already accepts any `google.<tld>` / `google.co(m).<tld>` and `yandex.<tld>` host. To add a new engine, add an adapter object to `ENGINES` in `content.js` and its pages to the manifest.

---

## Settings (popup)

- **On/off switch.** Turning it off removes every icon from open search tabs immediately, with no reload.
- **Timeout** (default 6 s) and **slow threshold** (default 3 s).
- **Show the yellow "slow" state** on or off.
- **Cache times** for open and blocked results.
- **Block-page hosts**, one per line. `# comments`, full URLs and `*.` prefixes are cleaned up automatically.
- **Clear cache.** Also re-checks the current tab right away.
- **Counter for the current tab**, e.g. `12 checked · 9 open · 3 blocked`. The toolbar icon also shows a red number when results on the page are blocked.

Settings are saved in `chrome.storage.sync`. The worker and the open search tabs react to changes immediately.

> **VPN note:** if you use a VPN, the results show what works *through your VPN*, not through your normal connection.

---

## Privacy

- The **only** network requests OpenSites makes are the `HEAD` requests to the result sites themselves, and only to their root (`https://example.com/`), never the result's full URL.
- No analytics, no server of our own, no third-party API, nothing loaded from a CDN.
- Cookies are never sent (`credentials: "omit"`), and no referrer is sent either.
- Search queries are never read or stored. The cache holds only `origin → status, response time, time checked`, in session storage that is cleared when the browser closes.
- Permissions: `storage` and `<all_urls>` host access (needed to send a HEAD request to any domain from the worker). No `tabs`, `webRequest`, `history` or `scripting`.

---

## Known limits

- **"Answers HEAD" ≠ "fully works".** A site can answer but still be unusable because its CDN, scripts, images or API hosts are blocked. OpenSites checks only the main host.
- **Results reflect your current network.** VPN, proxy, corporate network, mobile hotspot: whatever Chrome uses right now is what gets tested.
- **Same-host block pages aren't detected.** Some ISPs inject a block page *on the original host* (HTTP 200, no redirect) for plain-http sites. That looks like a working site. Only redirects to another host are caught.
- **The block-page list needs your ISP's host.** It ships with just one example (`warning.rt.ru`).
- **Exact error types are hidden by the browser** (see above).
- **A few servers mishandle `HEAD`.** They hang or drop the connection, which shows as ❌ even though a normal page load might work. Click the icon to retry. If it keeps happening, the site is at least unreliable.
- **Restricted site access.** If you limit the extension's "Site access" in Chrome, sites it can't reach show ❔ "not allowed to access this site" instead of a false ❌.
- **Search engines' markup will change.** The selectors are deliberately structural, but a big redesign could still need an update to that engine's adapter.
- **Brave Search and Yandex ads use opaque redirect links.** For those, the domain the engine *shows* is checked, which is almost always the real one.
- **Some engines aren't covered yet**: Naver, Seznam, Mail.ru search, Yahoo Japan.

## Ideas for later

- Also check each result's main CDN/asset hosts (for example by sampling `<link>`/`<script>` hosts once per domain) to catch "opens but broken" sites.
- A Firefox version (MV3 with `browser.*`, mostly a manifest change).
- An optional, opt-in shared community list of blocked sites and ISP block-page hosts.
- A "find a mirror / alternative" link next to blocked results (official mirrors, archive.org snapshot).
- Localised UI (Turkmen, Russian, Turkish…) via `_locales`.
- Keep a per-domain history so users can see when a site became blocked or came back.
