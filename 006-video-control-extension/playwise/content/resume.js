// Playwise content script: "resume where you left off" for videos longer than
// 3 minutes on sites that don't do it themselves (opt-in).
// Positions are keyed by page URL + duration and kept in storage.local
// (newest 200 only).
(() => {
  'use strict';
  const C = globalThis.__playwise;
  if (!C) return;
  const { storage } = C.PW;

  const SAVE_EVERY_MS = 10000;
  const MIN_POSITION = 10;
  const END_MARGIN = 15;

  const wired = new WeakSet();

  function enabled(el) {
    return C.active() && C.settings.resume && C.site().supportsResume && C.siteCall('canSeek', true, el) && C.isVideo(el);
  }

  function keyFor(el) {
    const d = el.duration;
    if (!Number.isFinite(d) || d < storage.RESUME_MIN_DURATION) return null;
    return `${location.origin}${location.pathname}${location.search}|${Math.round(d)}`;
  }

  async function save(el, { remove = false } = {}) {
    const key = keyFor(el);
    if (!key) return;
    try {
      await storage.updateLocal(
        storage.LOCAL.RESUME,
        (map) => {
          const next = { ...map };
          if (remove) delete next[key];
          else next[key] = { t: Math.floor(el.currentTime), d: Math.round(el.duration), at: Date.now(), title: document.title.slice(0, 80) };
          const keys = Object.keys(next);
          if (keys.length > storage.RESUME_LIMIT) {
            keys
              .sort((a, b) => next[a].at - next[b].at)
              .slice(0, keys.length - storage.RESUME_LIMIT)
              .forEach((k) => delete next[k]);
          }
          return next;
        },
        {},
      );
    } catch (err) {
      C.warn('resume save', err);
    }
  }

  async function restore(el) {
    const key = keyFor(el);
    if (!key) return;
    const map = await storage.getLocal(storage.LOCAL.RESUME, {});
    const entry = map[key];
    if (!entry || entry.t < MIN_POSITION || entry.t > el.duration - END_MARGIN) return;
    if (el.currentTime > MIN_POSITION) return; // the site already resumed
    el.currentTime = entry.t;
    C.toast(el, `Resumed at ${C.formatTime(entry.t)}`, 2500);
  }

  function wire(el) {
    if (wired.has(el) || !C.isVideo(el)) return;
    wired.add(el);
    let lastSave = 0;
    let restored = false;
    const tryRestore = () => {
      if (restored || !enabled(el)) return;
      restored = true;
      restore(el);
    };
    el.addEventListener('loadedmetadata', () => {
      restored = false;
      tryRestore();
    });
    if (el.readyState >= 1) tryRestore();
    el.addEventListener('timeupdate', () => {
      const now = Date.now();
      if (now - lastSave < SAVE_EVERY_MS || !enabled(el) || el.paused) return;
      lastSave = now;
      save(el);
    });
    el.addEventListener('pause', () => {
      if (enabled(el) && !el.ended) save(el);
    });
    el.addEventListener('ended', () => {
      if (enabled(el)) save(el, { remove: true });
    });
  }

  C.listen('activate', () => {
    for (const el of C.media.all()) wire(el);
  });
  C.listen('media-added', (el) => {
    if (C.active()) wire(el);
  });
})();
