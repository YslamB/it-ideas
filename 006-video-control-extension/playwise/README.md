# Playwise – Video Speed, Volume Booster & Picture-in-Picture

One Chrome extension that replaces three: **Video Speed Controller**, **Volume Master** and **Picture-in-Picture**. It also adds a simple, always-visible **player bar to Instagram videos** (play/pause, volume, seek bar).

- No network requests, no analytics, no account. See [PRIVACY.md](PRIVACY.md).
- Plain JavaScript, Manifest V3, no build step, no dependencies.

## Install (unpacked)

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick this `playwise/` folder.
4. Pin Playwise to the toolbar (puzzle icon → pin).
5. Reload tabs that were already open, or let Playwise inject itself. It does this automatically on install and update for normal `http(s)` tabs.

Needs Chrome 116 or newer. Automatic PiP needs Chrome 134 or newer (see [Known limits](#known-limits)).

## Features

### Speed
- 0.1× to 16×, step 0.1 (configurable). Works on any `<video>`/`<audio>`, including inside open shadow roots and iframes.
- Speed overlay at the top-left of the video (`1.50×`, with `−`/`+` on hover). It fades after 2 s, or stays always on, or never shows. It also works in fullscreen.
- Remembered speed **per YouTube channel → per site → global default**. The popup shows the rule in effect (“Using: channel @mkbhd 1.75×”) and saves the current speed for this channel or site in one click.
- Re-applies your speed when sites like YouTube reset it (new video, ad, quality change). If you pick a speed in the site’s own menu, Playwise follows it. A loop guard stops it from fighting a player forever.
- YouTube ads play at 1× (option, on by default).
- Live streams: speed stays at 1× and the seek controls are hidden.
- Netflix: speed only. Seeking and frame stepping are off, because setting `currentTime` crashes the Netflix player (error M7375).

### Volume, boost and equalizer
- Per-tab volume 0–600%, snapping to 100%. The slider turns amber above 100% and red above 300%.
- Up to 100% with no effects, Playwise sets `element.volume` on the page and **does not capture the tab**.
- Boost above 100%, the 10-band EQ (32 Hz–16 kHz, ±12 dB), balance, mono and night mode use `chrome.tabCapture`. That works for all audio in the tab, including cross-origin iframes and Web Audio.
- EQ presets: Flat, Bass boost, Voice / Podcast, Movie, Treble boost, Loudness, plus your own.
- A limiter at the end of the chain keeps boosted audio from clipping.
- **Audio tabs** list in the popup: every tab playing sound or boosted, with its own volume slider and mute button. Click a row to switch to that tab.
- Optional: remember volume per site. Hold **Alt** and scroll over a video to change its volume.

### Picture-in-Picture
- Toolbar popup button, **Alt+P**, right-click menu and the player bar button.
- Removes `disablePictureInPicture` before asking. For videos inside iframes, the request runs in that frame.
- **Automatic PiP when you switch tabs** (Chrome 134+), and closes again when you come back.
- Adds play/pause/±10 s buttons to the PiP window on sites that don’t set up Media Session themselves. It never overrides YouTube’s or Netflix’s own buttons.

### Player bar (Instagram and any site you add)
- Play/pause · −10 s · +10 s · time · seek bar (buffered range, hover preview, drag) · mute + volume · Boost · speed menu (0.25×–3× + custom) · loop · A-B repeat · PiP · fullscreen.
- Lives in a closed Shadow DOM, so site CSS can’t break it. It stops pointer, mouse, click and touch events, so clicking the bar never pauses, likes or opens the post.
- Shows on hover and while paused, and hides 2 s after the mouse stops. An “always visible” option is available.
- On Instagram the bar is minimal and always visible: play/pause, mute + volume and the seek bar. Speed, PiP, fullscreen and loop stay on the keyboard shortcuts.
- Instagram surfaces each have their own switch: Feed, Reels, Posts, Stories (off by default). In the feed, only the video that is mostly in view gets an active bar.
- “Keep my volume and unmute” re-applies your last volume when Instagram re-mutes a video (off by default).
- Add other sites (X/Twitter, Facebook, TikTok, Threads, LinkedIn…) in the options. Or use the browser’s native controls on a site instead.

### Extras
- **Snapshot**: saves the current frame as `site-title-mm-ss.png`. If the video is cross-origin, Playwise crops a screenshot of the tab to the video instead.
- **Resume where you left off** (opt-in): videos over 3 minutes on sites other than YouTube and Netflix. Keeps the newest 200.
- **Toolbar badge**: speed when it isn’t 1× (`1.5`), otherwise volume when it isn’t 100% (`250`).
- **Context menu** on videos: Picture-in-Picture, Snapshot, Loop, Speed ▸ 0.5 / 1 / 1.5 / 2 / 3.
- Settings sync through `chrome.storage.sync`. Large data stays in `chrome.storage.local`. Export / import / reset from the options page.

No video or audio downloading, on purpose. Single-frame snapshots only.

## Shortcuts

Page keys work only when focus is **not** in a text field and **no modifier** is held. All are remappable in **Options → Shortcuts**, and you can add more (for example `1` → 1×, `2` → 2×).

| Key | Action |
| --- | --- |
| `S` / `D` | Slower / faster |
| `R` | Reset to 1× |
| `G` | Preferred speed (1.8×); press again to go back |
| `Z` / `X` | Rewind / forward 10 s |
| `,` / `.` | One frame back / forward (while paused) |
| `V` | Show / hide the speed overlay |

Player bar keys (on a video with the bar): `Space`/`K` play/pause, `←`/`→` ±5 s, `↑`/`↓` volume, `M` mute, `F` fullscreen, `L` loop.

Global shortcuts (change them at `chrome://extensions/shortcuts`):

| Default | Action |
| --- | --- |
| `Alt+P` | Picture-in-Picture for the active video |
| `Alt+Shift+↑` / `Alt+Shift+↓` | Tab volume ±25% (stops at 100% once, then boosts) |
| `Alt+Shift+M` | Mute / unmute the tab |

## How it works

```
 page (every frame)                                   extension
┌──────────────────────────────────────┐      ┌───────────────────────────────┐
│ content/*.js (isolated world)        │ msgs │ background.js (service worker)│
│  media-finder → active video         │◄────►│  router, badge, commands,     │
│  speed, player-bar, pip, volume,     │      │  context menu, tab capture    │
│  snapshot, resume, anchor (Shadow DOM)│      │  state in storage.session     │
│  sites/youtube|instagram|netflix.js  │      └──────────────┬────────────────┘
│                                      │                     │ stream id
│ content/main-world.js (MAIN, top)    │      ┌──────────────▼────────────────┐
│  Media Session: auto-PiP, PiP buttons│      │ offscreen.html/js (USER_MEDIA)│
└──────────────────────────────────────┘      │  Map<tabId, audio graph>      │
        ▲ CustomEvents (JSON)                 │  source→EQ×10→mono→night→     │
        └── isolated ⇄ main world             │  pan→gain→limiter→destination │
                                              └───────────────────────────────┘
```

- **Media detection** (`content/media-finder.js`). A quick tag lookup runs, then a full scan (including open shadow roots) at idle time. After that, one `MutationObserver` whose callback only queues nodes for a 100 ms debounced check. Capture-phase media events (`play`, `loadstart`…) find light-DOM media at no cost. A `WeakSet` stops anything being attached twice. Settings are not even read until the first media element appears. On pages without media, almost nothing runs.
- **Active video**: the one you last clicked or started. Otherwise, the largest visible playing video (from an `IntersectionObserver`).
- **Overlays** (`content/anchor.js`). One closed Shadow DOM host per video, placed inside the video’s positioned ancestor. If the page covers it (checked with `elementFromPoint`), it switches to a fixed overlay that follows `getBoundingClientRect`. In fullscreen it moves into the fullscreen element.
- **Site adapters** (`content/sites/*.js`) hold every site-specific selector. `core.js` wraps every adapter call in `try/catch` with a generic fallback, so a broken adapter can’t break the other features.
- **Tab capture**. The popup (or a shortcut) is the user action. The worker calls `chrome.tabCapture.getMediaStreamId({ targetTabId })`, and the offscreen document opens the stream with `getUserMedia` and builds the graph. One offscreen document holds all captured tabs and closes when none are left. A capture is released when:
  - the tab closes,
  - you go back to 100% with a flat EQ and no effects, or
  - the tab navigates and the new page stays silent for 30 s.
- **Worker restarts**. Captured tabs, tab audio and media frames live in `chrome.storage.session`. On startup the worker reconciles that list with the live offscreen document.
- **PiP from the popup, Alt+P and the context menu** runs through `chrome.scripting.executeScript` in the frame that has the media. That way the user’s click or key press counts as activation for `requestPictureInPicture()`.

## Permissions and why

| Permission | Why |
| --- | --- |
| `storage` | Settings (sync), saved speeds/volumes/presets/resume positions (local), captured-tab state (session). |
| `tabCapture`, `offscreen` | Volume above 100%, equalizer, balance, mono and night mode for all audio in a tab. The audio is processed and played back immediately, never recorded or sent. |
| `scripting`, `activeTab` | Picture-in-Picture and snapshots inside iframes, and running popup / shortcut / context-menu actions with your click as the user gesture. Also used once on install/update to add Playwise to tabs that are already open. |
| `contextMenus` | Right-click actions on videos (PiP, snapshot, loop, speed). |
| `favicon` | Site icons in the popup’s audio-tabs list, read from Chrome’s local favicon cache (no network). |
| Host access `<all_urls>` | Content scripts must run on every site that can have video. Also lets the snapshot fallback use `captureVisibleTab`. **No page data leaves the browser.** |

Not requested: `tabs`, `history`, `webRequest`, `cookies`, `downloads`. Snapshots are saved with an `<a download>` link.

## Known limits

**Automatic Picture-in-Picture (checked against Chrome’s docs, December 2026)**
- Needs **Chrome 134+ on desktop**, using the Media Session `enterpictureinpicture` action that Playwise registers from `content/main-world.js`.
- Chrome only fires it when all of these hold:
  - the video is in the **top frame** (not an iframe),
  - it is **playing** and was **audible in the last 2 seconds**, with audio focus,
  - the site passes Safe Browsing.
- Chrome then shows a per-site permission prompt (“Automatic picture-in-picture”: allow, only this time, never) unless your Media Engagement with the site is already high. You can change it in the site’s settings.
- Instagram feed videos that autoplay **muted** never trigger it. Unmute first.
- Chrome closes an auto-opened PiP window by itself when you return to the tab. So turning off “close PiP when I return” only affects windows Playwise didn’t open automatically.
- If a site registers its own `enterpictureinpicture` handler, Playwise leaves it alone.
- Chrome 142+ also has a flag, `chrome://flags/#browser-initiated-automatic-picture-in-picture`, that does this without any handler. It is independent of Playwise.
- Where unsupported, the options page hides the switch and explains why.

**Tab capture (boost / EQ)**
- Chrome only allows a capture right after you **invoke Playwise on that tab**: open the popup there, use a Playwise shortcut, or use the context menu. That has several effects:
  - Boosting another tab from the audio-tabs list works only if it is already captured.
  - A remembered boost (“remember volume per site”) shows **Click to apply** instead of applying itself.
  - After a browser restart, boosts must be applied again.
- While a tab is captured, Chrome shows its capture indicator on the tab. Another extension that captures the same tab will conflict (“active stream”).
- The audio passes through Web Audio, which adds a few milliseconds of latency.

**Other**
- Chrome supports 0.0625×–16×. At extreme speeds, Chrome may mute the audio.
- Closed shadow roots can’t be seen by any extension.
- Keyboard shortcuts act on media in the frame that has keyboard focus. Click into an embedded player first.
- The right-click menu appears only when the click lands on the `<video>` itself. Instagram covers its videos with a transparent layer, so use the player bar there.
- DRM video (Netflix, Disney+, …) snapshots come out black. That is Chrome’s protection, not a bug.
- The screenshot fallback for snapshots needs the video on screen. For a cross-origin iframe, Playwise must be able to find that iframe in the page; otherwise the snapshot fails with a message.
- The player bar’s Boost button opens the popup with `chrome.action.openPopup()` (Chrome 127+). If that isn’t available, a hint asks you to click the toolbar icon.
- Extensions can’t run on `chrome://` pages, the Chrome Web Store or the built-in PDF viewer.
- Icons: `manifest.json` doesn’t list `icons`, so the extension loads even if the PNGs are missing (the toolbar icon is set at runtime, with a drawn fallback). **Before publishing**, add this to the manifest:

  ```json
  "icons": { "16": "icons/icon16.png", "32": "icons/icon32.png", "48": "icons/icon48.png", "128": "icons/icon128.png" }
  ```

## Manual test plan

**YouTube**
- [ ] Watch page: `S`/`D`/`R`/`G` change speed. The overlay shows and fades.
- [ ] Shorts: speed keys work, and the channel is detected (popup shows “Save for @handle”).
- [ ] Ads play at 1×, and your speed comes back after the ad.
- [ ] Channel memory: save 1.75× for a channel, open another video from that channel, and it starts at 1.75×.
- [ ] Autoplay next video keeps a manual speed.
- [ ] Theater mode and fullscreen: the overlay stays on the video.
- [ ] Embedded YouTube on another site (iframe): keys work after clicking the player, and popup PiP works.

**Instagram**
- [ ] Feed with several videos: only the video mostly in view has an active bar while scrolling, and no video is unpaused by Playwise.
- [ ] Reels, the post modal (`/p/`), Stories (after turning that surface on), and a carousel with a video.
- [ ] Moving between pages without reload keeps the bar working.
- [ ] Clicking the bar (seek, volume, speed, loop) never pauses, likes or opens the post.
- [ ] “Keep my volume and unmute” keeps sound on new videos after you have clicked the page once.

**Others**
- [ ] Vimeo: speed, seek and the PiP window buttons.
- [ ] Twitch live: no seek bar, speed fixed at 1× (“Live” toast).
- [ ] Netflix: speed works; seek keys show “Seeking is off on this site”.
- [ ] X/Twitter with the player bar turned on in the options.
- [ ] A plain `.mp4` opened directly. An `<audio>` podcast page (speed and volume).

**Volume**
- [ ] Boost to 400% on two tabs at once (open the popup on each).
- [ ] EQ preset switching is smooth. Save a custom preset and it appears in the options.
- [ ] Closing a captured tab releases it (no capture indicator, offscreen document closed in `chrome://extensions` → service worker → inspect → `chrome.runtime.getContexts({})`).
- [ ] Reset to 100% flat releases the capture.
- [ ] Stop the service worker (`chrome://serviceworker-internals` or the extensions page). The popup still shows the boosted tab, and the slider still works.

**PiP**
- [ ] Popup button, `Alt+P`, the context menu and the player bar button.
- [ ] Auto PiP on tab switch (Chrome 134+, video audible) and closing on return.
- [ ] PiP from an iframe video.

**Keyboard safety**
- [ ] Shortcuts don’t fire while typing in YouTube search, an Instagram comment, or any `contenteditable` editor.

## Files

```
manifest.json         MV3 manifest
background.js         service worker: router, capture handoff, badge, commands, menus, cleanup
offscreen.html/.js    audio graphs for captured tabs
shared/messages.js    message types (all contexts)
shared/storage.js     settings schema, defaults, migrations, helpers
content/core.js       namespace, event bus, site adapter registry, helpers
content/media-finder.js  media detection, active video, hover tracking
content/anchor.js     Shadow DOM host per video (inline / fixed / fullscreen)
content/speed.js      speed rules, site-reset handling, key actions, overlay pill
content/player-bar.js the control bar
content/pip.js        Picture-in-Picture toggle
content/volume.js     page volume ≤100%, Alt+wheel, remembered volume
content/snapshot.js   PNG snapshot (canvas, screenshot fallback)
content/resume.js     resume positions
content/main.js       startup, keyboard dispatch, message router, main-world bridge
content/main-world.js MAIN-world Media Session handlers (auto-PiP)
content/sites/*.js    YouTube, Instagram, Netflix adapters
popup.*  options.*    UI
```
