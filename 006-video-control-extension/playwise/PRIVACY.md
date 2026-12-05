# Playwise privacy policy

_Last updated: 4 December 2026_

Playwise is a browser extension that controls video and audio playback (speed, volume, equalizer, Picture-in-Picture, a player bar). This policy explains what it does with data.

## The short version

- Playwise **makes no network requests**. It has no server, no analytics, no ads, no tracking and no account.
- Nothing you watch or listen to is recorded, stored or sent anywhere.
- Your settings stay in your browser.

## What Playwise stores, and where

All of it is kept by Chrome on your computer:

| Data | Where | Why |
| --- | --- | --- |
| Your settings (shortcuts, options, sites where Playwise is off, player-bar sites) | `chrome.storage.sync` | So your settings follow your Chrome profile. If you use Chrome Sync, Google syncs this the same way it syncs your other Chrome settings. |
| Saved speeds per site and per YouTube channel, saved volume per site, your EQ presets | `chrome.storage.local` | So Playwise can apply them next time. |
| Resume positions (page address + video length + time), only if you turn on “Resume where I left off” | `chrome.storage.local` | To continue a long video. Only the newest 200 are kept. |
| Which tabs have boosted audio, and their volume | `chrome.storage.session` | Cleared when you close the browser. |

You can see, export, import and delete all of this from the options page (**Data** section). Uninstalling Playwise deletes it.

## Page content and audio

Playwise needs access to all sites (“Read and change all your data on all websites”) because videos can be on any site. It uses that access only to find `<video>` and `<audio>` elements and to draw its controls. It does not read, collect or send the text, images, forms or browsing history of the pages you visit.

When you boost volume above 100% or use the equalizer, Chrome’s tab capture sends the tab’s **audio** to Playwise’s own hidden page, where it is processed in real time (volume, EQ, limiter) and played back straight away. It is never recorded, saved or sent anywhere. Chrome shows a capture indicator on the tab while this is on.

Snapshots (saving one video frame as a PNG) are created on your computer and saved to your downloads folder. They are not uploaded.

## Changes

If this policy changes, the new version will be published with the extension update and the date above will change.

## Contact

Questions: open an issue in the project repository, or write to the developer through the Chrome Web Store listing.
