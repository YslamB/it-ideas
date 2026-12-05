You are a senior browser-extension engineer with deep knowledge of Chrome Manifest V3, the HTML media APIs (`HTMLMediaElement`, Picture-in-Picture, Media Session), the Web Audio API, and `chrome.tabCapture` with offscreen documents. Build an MVP Chrome extension called **"Playwise"**.

## Goal
Three popular extensions do one job each: **Video Speed Controller** (speed keys for any video), **Volume Master** (volume above 100% per tab) and **Picture-in-Picture** (pop a video into a floating window). Users install all three, and none of them fixes the biggest annoyance on **Instagram**: videos have no real player controls (no seek bar, no time, no volume slider, no speed).

Playwise puts all of this in **one extension** for every site with a `<video>` or `<audio>` element:
1. **Speed**: keyboard and popup speed control, remembered **per site and per YouTube channel**.
2. **Volume**: per-tab volume from 0% to 600%, a **10-band equalizer** with presets, and a limiter so boosted audio doesn't distort.
3. **Picture-in-Picture**: one click or one shortcut, plus **automatic PiP when you switch tabs**.
4. **Player bar**: a normal video control bar on **Instagram** videos (feed, Reels, posts, Stories). The same bar can be turned on for any other site that hides its controls.

This is a **public extension** for the Chrome Web Store. It makes **no network requests**, has no analytics and no account.

## Deliverable
- A ready-to-load **unpacked extension folder** `playwise/` inside this folder (load via `chrome://extensions` → Developer mode → Load unpacked). No build step, no bundler, no npm.
- Plain vanilla JavaScript (ES2022), no frameworks, no external libraries, nothing loaded from a CDN (Chrome Web Store rules forbid remote code).
- Suggested files (adjust if you have a better split, but keep one job per file):
  - `manifest.json`
  - `background.js`: service worker. Message router, tab-capture handoff, badge, commands, cleanup when tabs close.
  - `offscreen.html` + `offscreen.js`: holds the audio graphs for captured tabs (volume boost, EQ, effects).
  - `content/media-finder.js`: finds every media element (including inside open shadow roots and iframes) and tracks new ones.
  - `content/speed.js`: speed logic, shortcuts, the speed overlay on the video.
  - `content/player-bar.js`: the custom control bar (generic, site-independent).
  - `content/sites/instagram.js`, `content/sites/youtube.js`, `content/sites/netflix.js`: small site adapters (selectors, quirks). All fragile selectors live **only** here.
  - `content/main-world.js`: a tiny script that runs in the page's `MAIN` world, only for things the isolated world can't do (Media Session auto-PiP handler). It talks to the content script with `CustomEvent`s.
  - `popup.html` + `popup.css` + `popup.js`
  - `options.html` + `options.css` + `options.js`
  - `shared/storage.js` (settings schema, defaults, migrations) and `shared/messages.js` (message type constants)
  - `README.md` (install, features, shortcuts, how it works, permissions and why, known limits)
  - `PRIVACY.md` (short privacy policy for the Web Store listing)
- Icons: generate simple PNGs (16/32/48/128). The extension must still load if they are missing.

## 1. Media detection (shared by all features)
- Content scripts on `<all_urls>` with `all_frames: true` and `match_about_blank: true`, run at `document_idle`.
- Find `video` and `audio` elements, including inside **open shadow roots**. Watch for new ones with **one** `MutationObserver` (debounced, about 100 ms). Track attached elements in a `WeakSet` so nothing is attached twice.
- Do **no work** on pages without media. Only start observing deeply after the first media element appears or after a short idle scan.
- Handle SPA navigation (YouTube `yt-navigate-finish`, Instagram history changes) without page reloads.
- The **"active video"** is the one the user last interacted with. If there is none, it is the largest visible playing video (use `IntersectionObserver`). Shortcuts and the popup act on the active video.
- Per-site **disable** switch (from the popup and the options page) turns off every feature on that hostname.

## 2. Speed (Video Speed Controller, improved)
- Speed range **0.1× to 16×** (Chrome's limit). Step size is configurable (default 0.1).
- Default keys, active only when focus is **not** in an input, textarea, select or `contenteditable` element, and only when no modifier key is pressed:
  - `S` slower · `D` faster · `R` reset to 1× · `G` jump to the preferred speed (default 1.8×), press again to go back
  - `Z` rewind 10 s · `X` forward 10 s · `,` / `.` one frame back / forward while paused
  - `V` show or hide the speed overlay
- All keys are **remappable** in the options page, and the user can add more (for example `1` → 1×, `2` → 2×).
- **Speed overlay**: a small pill at the top-left of the video showing the speed (`1.50×`), with `−` / `+` buttons on hover. It fades out after 2 s unless the user chooses "always show". It must also work in fullscreen (attach it inside the fullscreen element).
- **Remember speed** (each option can be switched on or off):
  - per **YouTube channel** (channel handle from the watch page or Shorts page, read in `sites/youtube.js` with fallback selectors)
  - per **site** (hostname)
  - a global default for everything else
  - Priority: channel → site → global default. The popup shows which rule is in effect and lets the user save the current speed to "this channel" or "this site" with one click.
- **Sites that fight back**: YouTube and others reset `playbackRate` on new videos, ads or quality changes. Listen to `ratechange`, `loadedmetadata` and `play`. Re-apply the wanted speed when the change did not come from the user, and avoid infinite loops.
- Ads on YouTube: option "play ads at 1×" (on by default). Detect ad state in `sites/youtube.js`.
- **Netflix**: setting `currentTime` directly crashes the Netflix player (error M7375). In `sites/netflix.js` turn off the seek and frame-step features. Speed still works.

## 3. Volume, boost and equalizer (Volume Master, improved)
- A per-tab volume from **0% to 600%**, plus mute. 100% is a snap point on the slider.
- **How it works**: use `chrome.tabCapture` so it works for all audio in the tab, including cross-origin media, iframes and Web Audio:
  1. The user opens the popup or presses a shortcut. Tab capture needs this user action on the tab.
  2. The service worker calls `chrome.tabCapture.getMediaStreamId({ targetTabId })`.
  3. It sends the id to the **offscreen document** (reason `USER_MEDIA`), which calls `getUserMedia({ audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: id } } })`.
  4. Graph per tab: `MediaStreamSource → 10 × BiquadFilter (EQ) → StereoPanner (balance) → Gain (volume) → DynamicsCompressor (limiter) → destination`. Always connect to `destination`, otherwise the tab goes silent.
- The single offscreen document holds a `Map<tabId, graph>` for all captured tabs. Create it only when needed. Close it when no tab is captured.
- **Release the capture** (stop the tracks, delete the graph) when the tab closes, when it navigates to a page with no audio for a while, or when the user resets the tab to 100% with a flat EQ and no effects. Do not keep capturing tabs that don't need it.
- Volume changes up to 100% that don't need boost or EQ should use `element.volume` on the page's media and **not** start a capture. Capture starts only for boost above 100%, EQ, balance, mono or night mode.
- **Equalizer**: 10 bands (32, 64, 125, 250, 500, 1k, 2k, 4k, 8k, 16k Hz, ±12 dB). Presets: Flat, Bass boost, Voice / Podcast, Movie, Treble boost, Loudness. Users can save their own presets.
- **Effects**: Mono (downmix), Balance (left/right), **Night mode** (stronger compression so quiet voices and loud explosions sound closer).
- **Remember volume per site** (optional, off by default). Applying it on page load needs a user action because of the capture rule, so show a small "Click to apply 250%" hint in the popup instead of failing silently.
- **Audio tabs list** in the popup: every tab with `audible: true` or a capture, with favicon, title, its own mini volume slider and mute button. Click the row to switch to that tab.
- **Mouse wheel over a video** with `Alt` held changes that video's volume (option, on by default).

## 4. Picture-in-Picture (improved)
- Toolbar popup button, the shortcut `Alt+P` (via `chrome.commands`), and a button in the player bar all toggle PiP for the active video.
- Remove the `disablePictureInPicture` attribute before calling `requestPictureInPicture()`. If the video is inside a cross-origin iframe, run the request inside that frame (`chrome.scripting.executeScript` with `frameIds`).
- **Auto PiP on tab switch** (option, on by default):
  - From `main-world.js`, register `navigator.mediaSession.setActionHandler('enterpictureinpicture', …)` that opens PiP for the playing video. Chrome then opens PiP automatically when the user switches away from a tab that is playing video. Re-register after SPA navigations.
  - Feature-detect it. If the browser doesn't support it, hide the option and explain why in the options page. **Verify the current Chrome behavior while building** and write the real requirements (Chrome version, flags or settings) in the README's "Known limits".
  - Only one auto-PiP at a time: when the user comes back to the tab, close PiP (option "close PiP when I return", on by default).
- On sites that don't set up Media Session themselves, add `seekbackward` / `seekforward` / `play` / `pause` handlers so the PiP window shows those buttons. Do **not** override them on YouTube or other sites that already set their own.

## 5. Player bar (the Instagram fix, usable on any site)
Instagram videos autoplay muted and only offer tap-to-pause and a mute icon. Playwise adds a normal player bar.

- **Controls**, left to right: play/pause · −10 s · +10 s · current time / duration · **seek bar** (with buffered range, hover time preview tooltip, drag to seek) · mute + **volume slider** (0–100% through `element.volume`; a "Boost" item opens the popup) · **speed menu** (0.25× to 3× plus custom) · **loop** toggle · **A-B repeat** · **PiP** · **fullscreen**.
- Render the bar in a **Shadow DOM** host so Instagram's CSS can't break it and our CSS can't leak out. Use clean icons as inline SVG, a dark translucent background, and a size that also works on small feed videos.
- Position it over the bottom of the video: attach to the closest positioned ancestor, and fall back to a fixed overlay that follows `getBoundingClientRect` (with `ResizeObserver` and scroll listeners) when the parent has `overflow: hidden` or transforms that hide it. Keep it inside the video area at every size.
- Show it on hover and when the video is paused. Hide it 2 s after the mouse stops. Option: "always visible".
- **Don't let Instagram steal the events**: stop propagation of `pointerdown`, `pointerup`, `mousedown`, `mouseup`, `click`, `dblclick`, `touchstart` and `touchend` on the bar so clicking it does not also pause, like or open the post.
- **Keep sound settings**: Instagram re-mutes videos on scroll and on new videos. Option "keep my volume and unmute" (off by default) re-applies the user's last volume and unmute on `play`.
- **Surfaces**, each with its own switch: Feed, Reels (`/reels/`, `/reel/`), Post view (`/p/`), Stories (`/stories/`, off by default because Stories have their own progress bar, but seeking in Stories is still useful). Detect the surface in `sites/instagram.js` from the URL plus DOM. Rely on `<video>` elements and ARIA roles, **never** on Instagram's generated class names.
- **Feed scrolling**: only the video that is mostly in view gets an active bar. Never auto-unpause a video Instagram paused for scrolling.
- **Other sites**: options page list "Show player bar on these sites" (empty by default; suggest X/Twitter, Facebook, TikTok web, Threads, LinkedIn). Plus an option "show the browser's native controls instead" (sets `controls = true`) for sites where that works better.
- Keyboard on the focused video (only when the bar is shown and focus is not in a text field): `Space`/`K` play/pause, `←`/`→` ±5 s, `↑`/`↓` volume, `M` mute, `F` fullscreen, `L` loop.

## 6. Extra features (include them, they're small)
- **Snapshot**: save the current frame as PNG. Try `canvas.drawImage` first. If the canvas is tainted (cross-origin video), fall back to `chrome.tabs.captureVisibleTab` and crop to the video's rectangle (account for `devicePixelRatio`). Files are saved with `chrome.downloads` or an `<a download>` link, named `site-title-mm-ss.png`.
- **Resume where you left off** for videos longer than 3 minutes on non-YouTube sites (YouTube already does this). Keyed by page URL plus duration, kept in `storage.local`, last 200 videos, opt-in.
- **Toolbar badge**: shows the speed when it isn't 1× (`1.5`), or the volume when it isn't 100% (`250`). Speed wins if both apply. Can be turned off.
- **Context menu** on videos: "Picture-in-Picture", "Snapshot", "Loop", "Speed ▸ 0.5 / 1 / 1.5 / 2 / 3".
- **Settings sync**: settings in `chrome.storage.sync`; large data (per-site speeds, resume positions, custom EQ presets if large) in `chrome.storage.local`. **Export / import** everything as JSON from the options page. "Reset to defaults" asks first.

**Do not** add video or audio downloading. The Chrome Web Store rejects YouTube downloaders, and downloading Instagram media breaks its terms. Snapshots of a single frame are fine.

## Popup (main screen)
About 380×560 px, opens instantly, and also works on pages without media.
- **Header**: logo, site name, "Disable on this site" toggle, settings gear.
- **This tab** card (hidden when no media is found, with a friendly "No video on this page" state):
  - Speed: big current value, slider, preset chips (0.5 · 1 · 1.25 · 1.5 · 2 · 3), "Save for this channel / this site" buttons, and the rule in effect ("Using: channel @mkbhd 1.75×").
  - Volume: 0–600% slider with marks at 100/200/400, mute, percent input. Turns amber above 100% and red above 300% (risk of distortion).
  - EQ: collapsible, 10 vertical sliders, preset dropdown, "Save preset". Toggles: Mono, Night mode, Balance slider.
  - Buttons: PiP, Snapshot, Loop.
- **Audio tabs** list (see section 3).
- Light and dark theme following `prefers-color-scheme`. Accessible: real buttons and sliders, keyboard navigation, focus rings, `aria-label`s, visible values for every slider.

## Options page
Sections: Speed (defaults, step, preferred speed, remember rules, ads at 1×, overlay), Shortcuts (remappable table with conflict warnings, link to `chrome://extensions/shortcuts` for global ones), Volume & EQ (custom presets, remember per site, Alt+wheel), Picture-in-Picture (auto PiP, close on return), Player bar (Instagram surfaces, other sites, always visible, keep volume, native controls), Site rules (per-site overrides and disabled sites, editable list), Data (export, import, reset), About (version, privacy, shortcuts help).

## Permissions (keep them minimal and explain each one in the README)
- `storage`: settings
- `tabCapture` + `offscreen`: volume above 100% and the equalizer
- `scripting` + `activeTab`: PiP and snapshots inside iframes, applying actions from the popup
- `contextMenus`: right-click actions on videos
- `downloads`: saving snapshots (or drop it if you use `<a download>`)
- Host permission `<all_urls>`: content scripts must run on every site with video. State clearly in README and the store listing that no page data leaves the browser.
- Do **not** request `tabs`, `history`, `webRequest` or `cookies`.

## Quality bar
- Code: small modules, JSDoc on public functions, one message-type list shared by all contexts, no `eval`, no inline scripts (MV3 CSP).
- Every `chrome.*` call handles `chrome.runtime.lastError` or rejected promises. The service worker may be killed at any time, so never keep needed state only in memory (persist the captured tab list in `chrome.storage.session`).
- No measurable slowdown on pages without media; no console errors on normal browsing.
- Graceful failure everywhere: a broken site adapter must not break the other features.

## Manual test plan (add it to the README and go through it)
- **YouTube**: watch page, Shorts, ads, channel memory, autoplay next video keeps the speed, theater and fullscreen, embedded YouTube on another site (iframe).
- **Instagram**: feed (scrolling with several videos), Reels, post modal, Stories, a carousel with a video, navigation without reload, the bar not pausing or liking on click.
- **Others**: Vimeo, Twitch (live: no seek bar, speed disabled on live), Netflix (speed only, no seeking), X/Twitter with player bar turned on, a plain `.mp4` file opened directly, an `<audio>` podcast page.
- **Volume**: boost to 400% on two tabs at once, EQ preset switching, closing a captured tab releases it, reset to 100% releases it, service worker restart keeps working.
- **PiP**: button, `Alt+P`, auto PiP on tab switch and closing on return, PiP from an iframe.
- Keyboard shortcuts don't fire while typing in a search box or comment field.

## Output
1. The complete `playwise/` folder with every file in full (no placeholders, no "TODO: implement").
2. A short summary: what was built, what to check by hand first, and every limit you found (especially auto-PiP and tab-capture behavior in the current Chrome version).
