// Playwise content script: shared namespace for the isolated-world modules.
//
// Every content file adds itself to `globalThis.__playwise` (called `C` below).
// Modules talk through a tiny event bus so one broken module (for example a
// site adapter whose selectors stopped matching) cannot break the others.
(() => {
  'use strict';

  // A copy from a previous extension version may still live in this world
  // after an update; it can no longer reach the extension, so remove it.
  try {
    globalThis.__playwise?.teardown?.();
  } catch {
    // The old copy is already gone.
  }

  const PW = globalThis.PW;
  const listeners = new Map();
  const cleanups = [];

  const C = {
    PW,
    host: PW.storage.normalizeHost(location.hostname),
    isTop: window === window.top,
    settings: null,
    ready: false, // settings loaded and features started
    enabled: true, // false when the site is in disabledSites
    dead: false,
  };

  /** True while the extension context is valid (false after an update/uninstall). */
  C.alive = () => {
    if (C.dead) return false;
    try {
      if (chrome.runtime?.id) return true;
    } catch {
      // Context invalidated.
    }
    C.teardown();
    return false;
  };

  // Time of the last real pointer or key input. Chrome's user activation
  // lasts ~5 s, too long to tell "the user changed the speed in the site's
  // menu" from "the site reset it right after some click".
  C.lastInputAt = 0;

  /** True when features should run on this page. */
  C.active = () => C.ready && C.enabled && C.alive();

  // ------------------------------------------------------------- event bus

  /** Subscribes to an internal event. */
  C.listen = (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(fn);
  };

  /** Emits an internal event; a throwing listener does not stop the others. */
  C.emit = (type, data) => {
    for (const fn of listeners.get(type) || []) {
      try {
        fn(data);
      } catch (err) {
        C.warn(type, err);
      }
    }
  };

  /** Adds a DOM listener that is removed on teardown. */
  C.on = (target, type, fn, options) => {
    target.addEventListener(type, fn, options);
    cleanups.push(() => target.removeEventListener(type, fn, options));
  };

  /** Registers a function to run on teardown. */
  C.onTeardown = (fn) => cleanups.push(fn);

  /** Removes every listener and UI element (used when the extension is updated). */
  C.teardown = () => {
    if (C.dead) return;
    C.dead = true;
    C.emit('teardown');
    for (const fn of cleanups.splice(0)) {
      try {
        fn();
      } catch {
        // Keep tearing down.
      }
    }
    listeners.clear();
    if (globalThis.__playwise === C) delete globalThis.__playwise;
  };

  C.warn = (...args) => {
    // Quiet by default: normal browsing must not fill the console.
    if (globalThis.__playwiseDebug) console.debug('[Playwise]', ...args);
  };

  // ------------------------------------------------------------- messaging

  /** Sends a message to the service worker; resolves undefined on failure. */
  C.send = async (message) => {
    if (!C.alive()) return undefined;
    try {
      return await chrome.runtime.sendMessage(message);
    } catch (err) {
      C.warn('send', message.type, err);
      return undefined;
    }
  };

  // ----------------------------------------------------------- site adapters

  const DEFAULT_ADAPTER = {
    name: 'generic',
    match: () => true,
    canSeek: () => true,
    canFrameStep: () => true,
    hasAds: false,
    isAd: () => false,
    channel: () => null,
    isLive: (media) => media.duration === Infinity,
    barSurface: () => null, // null = use the "other sites" list
    fullscreenTarget: () => null,
    ownsMediaSession: false, // site sets its own Media Session handlers
    supportsResume: true,
    onNavigate: null, // (callback) => void, for SPA navigation events
  };

  const adapters = [];
  let site = null;

  /** Registers a site adapter (see content/sites/*.js). */
  C.registerSite = (adapter) => adapters.push(adapter);

  /** The adapter for this hostname, falling back to the generic one. */
  C.site = () => {
    if (site) return site;
    let found = null;
    for (const a of adapters) {
      try {
        if (a.match(C.host)) {
          found = a;
          break;
        }
      } catch {
        // A broken adapter is skipped.
      }
    }
    site = { ...DEFAULT_ADAPTER, ...(found || {}) };
    return site;
  };

  /**
   * Calls an adapter method with a fallback, so a broken selector can never
   * throw into the feature code.
   */
  C.siteCall = (name, fallback, ...args) => {
    const adapter = C.site();
    const member = adapter[name];
    if (typeof member !== 'function') return member === undefined ? fallback : member;
    try {
      const value = member.apply(adapter, args);
      return value === undefined ? fallback : value;
    } catch (err) {
      C.warn('adapter', name, err);
      try {
        return DEFAULT_ADAPTER[name]?.(...args) ?? fallback;
      } catch {
        return fallback;
      }
    }
  };

  // --------------------------------------------------------------- helpers

  const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

  /** True when a key event is typed into a text field or contenteditable. */
  C.isEditableEvent = (event) => {
    const path = event.composedPath ? event.composedPath() : [event.target];
    for (const node of path) {
      if (!(node instanceof Element)) continue;
      if (EDITABLE_TAGS.has(node.tagName)) {
        if (node.tagName !== 'INPUT') return true;
        const type = (node.getAttribute('type') || 'text').toLowerCase();
        if (!['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'color', 'file', 'image'].includes(type)) return true;
      }
      if (node.isContentEditable) return true;
      if (node.getAttribute?.('role') === 'textbox') return true;
    }
    return false;
  };

  /** 75.4 -> "1:15", 3725 -> "1:02:05" */
  C.formatTime = (seconds) => {
    if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
    const s = Math.floor(seconds % 60);
    const m = Math.floor((seconds / 60) % 60);
    const h = Math.floor(seconds / 3600);
    const ss = String(s).padStart(2, '0');
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
  };

  C.clamp = PW.storage.clamp;

  /** Runs `fn` at most once per animation frame. */
  C.rafThrottle = (fn) => {
    let queued = false;
    let lastArgs = null;
    return (...args) => {
      lastArgs = args;
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        fn(...lastArgs);
      });
    };
  };

  /** Trailing debounce. */
  C.debounce = (fn, ms) => {
    let timer = 0;
    const wrapped = (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), ms);
    };
    wrapped.cancel = () => clearTimeout(timer);
    return wrapped;
  };

  /** True if `video` is a real <video> (not <audio>). */
  C.isVideo = (el) => el instanceof HTMLVideoElement;

  /** Watches SPA URL changes (Navigation API, popstate fallback). */
  C.onUrlChange = (callback) => {
    let last = location.href;
    const check = () => {
      if (location.href === last) return;
      last = location.href;
      callback(location.href);
    };
    if (window.navigation?.addEventListener) {
      C.on(window.navigation, 'navigatesuccess', check);
      C.on(window.navigation, 'currententrychange', () => setTimeout(check, 0));
    }
    C.on(window, 'popstate', check);
    C.on(window, 'hashchange', check);
  };

  const markInput = () => {
    C.lastInputAt = performance.now();
  };
  C.on(window, 'pointerdown', markInput, { capture: true, passive: true });
  C.on(window, 'keydown', markInput, { capture: true, passive: true });

  globalThis.__playwise = C;
})();
