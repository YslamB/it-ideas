// Playwise content script: page-side volume (0–100% through element.volume),
// Alt + mouse wheel over a video, and the remembered per-site volume when it
// needs no tab capture. Boost above 100%, EQ and effects run in the offscreen
// document (see offscreen.js).
(() => {
  'use strict';
  const C = globalThis.__playwise;
  if (!C) return;
  const { storage } = C.PW;

  let level = null; // 0..1 set by Playwise for every media element, or null

  function applyLevel(el) {
    if (level === null) return;
    try {
      if (Math.abs(el.volume - level) > 0.001) el.volume = level;
    } catch {
      // Some players make volume read-only; nothing to do.
    }
  }

  /**
   * Sets the volume of every media element in this frame.
   * @param {number|null} value 0..1, or null to stop managing (back to 100%)
   */
  function setLevel(value) {
    if (value === null) {
      if (level !== null) {
        level = 1;
        for (const el of C.media.all()) applyLevel(el);
      }
      level = null;
      return;
    }
    level = C.clamp(Number(value) || 0, 0, 1);
    for (const el of C.media.all()) applyLevel(el);
  }

  function onWheel(e) {
    if (!e.altKey || e.ctrlKey || e.metaKey || !C.active() || !C.settings.volume.altWheel) return;
    const el = C.media.at(e.clientX, e.clientY);
    if (!el || !C.media.isTopmostAt(el, e.clientX, e.clientY)) return;
    e.preventDefault();
    e.stopPropagation();
    const step = (C.settings.volume.wheelStep || 5) / 100;
    const dir = e.deltaY < 0 || e.deltaX < 0 ? 1 : -1;
    const next = C.clamp(Math.round((el.volume + dir * step) * 100) / 100, 0, 1);
    el.volume = next;
    if (dir > 0 && el.muted) el.muted = false;
    C.bar?.rememberSound(el);
    C.toast(el, `Volume ${Math.round(next * 100)}%`, 900);
  }

  async function applyRemembered() {
    if (!C.settings.volume.rememberSite || !C.isTop) return;
    const map = await storage.getLocal(storage.LOCAL.SITE_AUDIO, {});
    const audio = map[C.host];
    // Above 100% or with effects needs a click on the toolbar icon (tab
    // capture rule); the popup offers "Click to apply".
    if (audio && !storage.needsCapture(audio) && audio.volume < 100) {
      setLevel(audio.volume / 100);
    }
  }

  C.volume = { setLevel, getLevel: () => level };

  let wheelBound = false;
  C.listen('activate', () => {
    applyRemembered();
    // A non-passive wheel listener can slow scrolling, so it is only added
    // once this frame has media.
    if (!wheelBound) {
      wheelBound = true;
      C.on(window, 'wheel', onWheel, { capture: true, passive: false });
    }
  });
  C.listen('media-added', (el) => {
    applyLevel(el);
    el.addEventListener('loadedmetadata', () => applyLevel(el));
  });
})();
