# Chrome Web Store pre-submission review: Playwise 0.1.0

Scanned: `006-video-control-extension/playwise/` (vanilla MV3, no build step), 4 December 2026.

## Summary

| Severity | Count |
| --- | --- |
| CRITICAL | 0 |
| HIGH | 2 |
| MEDIUM | 2 |
| PASS | 11 |

**Verdict: NEEDS FIXES.** Both HIGH items are packaging and listing steps, not code changes. Expect an in-depth review, which takes longer, because of `<all_urls>` and `tabCapture`.

## Issue: `icons` missing from the manifest
- **Severity**: HIGH
- **Violation code**: Yellow Zinc (missing metadata)
- **Root cause**: The brief requires the extension to load even if the PNGs are missing. Chrome refuses to load an extension whose manifest lists a missing icon, so `manifest.json` has no `icons` / `action.default_icon`. The toolbar icon is set at runtime instead (`background.js`, `setToolbarIcon`). The Web Store needs the 128 px icon in the manifest.
- **File(s)**: `playwise/manifest.json`
- **Solution**: Add this before zipping for the store. The PNGs exist in `icons/`.
  ```json
  "icons": { "16": "icons/icon16.png", "32": "icons/icon32.png", "48": "icons/icon48.png", "128": "icons/icon128.png" }
  ```

## Issue: The privacy policy must be hosted at a public URL
- **Severity**: HIGH
- **Violation code**: Purple Lithium
- **Root cause**: Playwise stores settings and handles user data (tab audio, page URLs for resume positions). `PRIVACY.md` exists, but the dashboard needs a URL.
- **File(s)**: `playwise/PRIVACY.md`
- **Solution**: Publish `PRIVACY.md` (GitHub Pages, or the repository file URL) and put that link in the dashboard’s **Privacy** tab. In the data-use form, declare “Website content” (tab audio, processed locally) and certify that nothing is sold or transferred.

## Issue: Broad host access and tab capture trigger an in-depth review
- **Severity**: MEDIUM
- **Violation code**: Purple Potassium (permissions)
- **Root cause**: `host_permissions: ["<all_urls>"]` (content scripts must run wherever video can be) and `tabCapture` (boost and EQ). Both are used.
- **File(s)**: `playwise/manifest.json`
- **Solution**: No code change. In the dashboard’s permission justifications, reuse the “Permissions and why” table from `README.md`. Say clearly that no page data leaves the browser, and that captured audio is played back immediately and never recorded.

## Issue: Single-purpose statement
- **Severity**: MEDIUM
- **Violation code**: Red Magnesium
- **Root cause**: Speed, volume/EQ, PiP and a player bar could look like several products bundled together.
- **Solution**: All four are controls for media playback, which is a single purpose. Use that wording in the single-purpose field: “Playwise controls how videos and audio play in the browser: speed, volume and equalizer, Picture-in-Picture, and on-video player controls.”

## Passed checks

| # | Check | Result |
| --- | --- | --- |
| 1 | Remote code (Blue Argon) | No `eval`, `new Function`, remote scripts or dynamic imports. CSP is `script-src 'self'`. |
| 2 | Obfuscation (Red Titanium) | `atob`/`btoa`/`String.fromCharCode` appear only in `background.js` to decode and encode the snapshot PNG data URL. Justified. Code is readable and unminified. |
| 3 | Unused permissions | Every permission is used: `storage`, `tabCapture` and `offscreen` (background/offscreen), `scripting` (popup and background PiP/snapshot, install-time injection), `contextMenus`, `favicon` (popup), `activeTab` (user-invoked capture and scripting). No `tabs`, `history`, `webRequest`, `cookies` or `downloads`. |
| 7 | Deceptive behavior (Red Nickel) | Name and description match the features. |
| 8 | Insecure transmission (Purple Copper) | No network requests at all (no `fetch`, XHR, WebSocket or beacon). `connect-src 'none'`. |
| 9 | Keyword stuffing (Yellow Argon) | The name lists three features, with no repetition and no competitor names. “Instagram” appears only in the description, and only descriptively. |
| 10 | Minimum functionality | Full feature set. |
| 11 | Affiliate links (Grey Titanium) | None. |
| 12 | Crypto mining (Grey Silicon) | None. |
| 13 | Copyright circumvention (Blue Zinc) | No video or audio downloading. Snapshots are single frames only. |
| 14 | Notification spam | No notifications permission. |
| 15 | Data collection (Purple Nickel) | `tab.url` is used only to get the hostname locally (per-site rules, favicons) and is never stored remotely. Resume positions are opt-in. |

## Before submitting
1. Add `icons` to the manifest (above) and zip the contents of `playwise/` (not the parent folder).
2. Host `PRIVACY.md` and link it.
3. Upload at least one 1280×800 screenshot: the popup on a YouTube page and the Instagram player bar.
4. Fill in the permission justifications from the README table.
