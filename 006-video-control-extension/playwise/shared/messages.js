// Playwise: message types shared by every context (service worker, offscreen
// document, popup, options page and content scripts).
//
// Classic script on purpose: it sets globalThis.PW.MSG so the same file works
// with importScripts() in the worker, a <script> tag in pages and the
// content_scripts list in the manifest.
(() => {
  'use strict';
  const PW = (globalThis.PW = globalThis.PW || {});

  PW.MSG = Object.freeze({
    // content -> background
    MEDIA_STATE: 'pw:media-state', // { count, playing, area, interactedAt, speed, hasVideo }
    SNAPSHOT_CAPTURE: 'pw:snapshot-capture', // { rect, frameUrl, filename } -> crop of captureVisibleTab
    SAVE_FILE: 'pw:save-file', // { dataUrl, filename } -> forwarded to the top frame
    OPEN_POPUP: 'pw:open-popup',

    // popup / options -> background
    GET_TAB_STATE: 'pw:get-tab-state', // { tabId } -> { bestFrameId, frames, audio, captured }
    SET_TAB_AUDIO: 'pw:set-tab-audio', // { tabId, audio }
    RESET_TAB_AUDIO: 'pw:reset-tab-audio', // { tabId }
    GET_AUDIO_TABS: 'pw:get-audio-tabs',
    SET_TAB_MUTED: 'pw:set-tab-muted', // { tabId, muted }
    REFRESH_BADGES: 'pw:refresh-badges',

    // background / popup -> content
    GET_MEDIA_INFO: 'pw:get-media-info',
    SET_SPEED: 'pw:set-speed', // { speed }
    SAVE_SPEED_RULE: 'pw:save-speed-rule', // { scope: 'channel' | 'site' }
    FORGET_SPEED_RULE: 'pw:forget-speed-rule', // { scope }
    SET_ELEMENT_VOLUME: 'pw:set-element-volume', // { volume: 0..1 | null }
    TOGGLE_LOOP: 'pw:toggle-loop',
    FIND_FRAME_OFFSET: 'pw:find-frame-offset', // { url } -> { x, y, viewportWidth, found }
    DOWNLOAD_FILE: 'pw:download-file', // { dataUrl, filename }
    SET_HIDDEN: 'pw:set-hidden', // { hidden } hide overlays during a screenshot

    // background <-> offscreen document
    OFFSCREEN_START: 'pw:offscreen-start', // { tabId, streamId, audio }
    OFFSCREEN_UPDATE: 'pw:offscreen-update', // { tabId, audio }
    OFFSCREEN_STOP: 'pw:offscreen-stop', // { tabId }
    OFFSCREEN_LIST: 'pw:offscreen-list', // -> { tabIds }
    OFFSCREEN_NAVIGATED: 'pw:offscreen-navigated', // { tabId }
    CAPTURE_ENDED: 'pw:capture-ended', // offscreen -> background { tabId, reason }
  });

  // Messages with a `target` are only handled by that context.
  PW.TARGET = Object.freeze({ OFFSCREEN: 'offscreen' });

  // CustomEvents between the isolated content scripts and content/main-world.js.
  // Payloads are JSON strings so nothing depends on cross-world object access.
  PW.EVT = Object.freeze({
    CONFIG: 'playwise:config', // isolated -> main
    MEDIA: 'playwise:media', // isolated -> main: media list changed
    ACTIVE: 'playwise:active', // isolated -> main: dispatched on the active <video> itself
    STATUS: 'playwise:status', // main -> isolated: { autoPipSupported }
  });
})();
