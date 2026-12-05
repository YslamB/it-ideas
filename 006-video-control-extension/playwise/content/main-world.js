// Playwise: the only script that runs in the page's MAIN world (top frame).
// It does what the isolated world can't: register Media Session handlers.
//
//  - "enterpictureinpicture": Chrome 134+ calls it when the user switches
//    away from a tab that plays audible video, and we open PiP.
//  - play / pause / seekbackward / seekforward on sites that don't set their
//    own, so the PiP window shows those buttons.
//
// It runs at document_start so it can see which handlers the site registers
// itself and never overrides them. It talks to the content scripts only
// through CustomEvents with JSON payloads (see shared/messages.js PW.EVT).
(() => {
  'use strict';
  if (window.__playwiseMainWorld || window !== window.top) return;
  window.__playwiseMainWorld = true;

  const EVT = { CONFIG: 'playwise:config', MEDIA: 'playwise:media', ACTIVE: 'playwise:active', STATUS: 'playwise:status' };
  const ms = navigator.mediaSession;
  const nativeSet = ms && typeof ms.setActionHandler === 'function' ? ms.setActionHandler.bind(ms) : null;

  const siteActions = new Set(); // actions the site registered itself
  const ours = new Set(); // actions we registered
  let config = { autoPip: false, closeOnReturn: true, sessionButtons: false, canSeek: true };
  let activeVideo = null; // WeakRef
  let autoOpened = null; // the video we put in PiP automatically
  let autoPipSupported = false;

  if (nativeSet) {
    // Feature-detect: unknown actions throw a TypeError.
    try {
      nativeSet('enterpictureinpicture', null);
      autoPipSupported = true;
    } catch {
      autoPipSupported = false;
    }
    // Record the site's own handlers so we never replace them.
    try {
      const patched = function setActionHandler(action, handler) {
        if (handler) siteActions.add(action);
        else siteActions.delete(action);
        ours.delete(action);
        return nativeSet(action, handler);
      };
      Object.defineProperty(ms, 'setActionHandler', { value: patched, configurable: true, writable: true });
    } catch {
      // Can't observe the site; we'll only register when metadata is empty.
    }
  }

  function status() {
    document.dispatchEvent(new CustomEvent(EVT.STATUS, { detail: JSON.stringify({ autoPipSupported }) }));
  }

  function setOurs(action, handler) {
    if (siteActions.has(action)) return;
    try {
      nativeSet(action, handler);
      if (handler) ours.add(action);
      else ours.delete(action);
    } catch {
      // Unsupported action in this Chrome version.
    }
  }

  function isPlaying(v) {
    return !v.paused && !v.ended && v.readyState > 2;
  }

  /** The video to act on: the one the content script marked, else the largest playing one. */
  function pickVideo() {
    const marked = activeVideo?.deref();
    if (marked?.isConnected && isPlaying(marked)) return marked;
    let best = null;
    let bestArea = 0;
    for (const v of document.querySelectorAll('video')) {
      if (!isPlaying(v)) continue;
      const r = v.getBoundingClientRect();
      const area = r.width * r.height + (v.muted ? 0 : 1e7); // prefer the one with sound
      if (area > bestArea) {
        best = v;
        bestArea = area;
      }
    }
    return best || (marked?.isConnected ? marked : null);
  }

  async function enterPip() {
    const v = pickVideo();
    if (!v || document.pictureInPictureElement) return;
    try {
      v.disablePictureInPicture = false;
      v.removeAttribute('disablepictureinpicture');
      await v.requestPictureInPicture();
      autoOpened = v;
    } catch {
      // Chrome decided not to allow it (not audible, no permission, …).
    }
  }

  function seek(delta) {
    const v = pickVideo() || activeVideo?.deref();
    if (!v || !Number.isFinite(v.duration)) return;
    v.currentTime = Math.min(v.duration, Math.max(0, v.currentTime + delta));
  }

  /** (Re-)registers our handlers according to the current config. */
  function register() {
    if (!nativeSet) return;
    if (autoPipSupported) {
      if (config.autoPip) setOurs('enterpictureinpicture', enterPip);
      else if (ours.has('enterpictureinpicture')) setOurs('enterpictureinpicture', null);
    }
    // Only on sites with no Media Session of their own.
    const siteHasSession = ms.metadata !== null || [...siteActions].some((a) => a !== 'enterpictureinpicture');
    const want = config.sessionButtons && !siteHasSession;
    const handlers = {
      play: () => pickVideo()?.play() ?? activeVideo?.deref()?.play(),
      pause: () => (pickVideo() || activeVideo?.deref())?.pause(),
      seekbackward: config.canSeek ? (d) => seek(-(d?.seekOffset || 10)) : null,
      seekforward: config.canSeek ? (d) => seek(d?.seekOffset || 10) : null,
    };
    for (const [action, handler] of Object.entries(handlers)) {
      if (want && handler) setOurs(action, handler);
      else if (ours.has(action)) setOurs(action, null);
    }
  }

  document.addEventListener(EVT.CONFIG, (e) => {
    try {
      const next = JSON.parse(e.detail);
      config = {
        autoPip: !!next.autoPip,
        closeOnReturn: next.closeOnReturn !== false,
        sessionButtons: !!next.sessionButtons,
        canSeek: next.canSeek !== false,
      };
    } catch {
      return;
    }
    register();
    status();
  });
  document.addEventListener(EVT.MEDIA, register);
  document.addEventListener(
    EVT.ACTIVE,
    (e) => {
      const target = e.composedPath()[0];
      if (target instanceof HTMLVideoElement) activeVideo = new WeakRef(target);
    },
    true,
  );
  // SPA navigations can clear handlers; register again.
  window.addEventListener('yt-navigate-finish', () => setTimeout(register, 500));
  window.navigation?.addEventListener?.('navigatesuccess', () => setTimeout(register, 500));
  window.addEventListener('popstate', () => setTimeout(register, 500));

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    // Close the PiP window we opened automatically when the user comes back.
    if (config.closeOnReturn && autoOpened && document.pictureInPictureElement === autoOpened) {
      document.exitPictureInPicture().catch(() => {});
    }
    autoOpened = null;
  });

  status();
})();
