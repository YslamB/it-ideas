// Playwise content script: Picture-in-Picture toggle for the active video.
// Called from the player bar, the keyboard, and (through
// chrome.scripting.executeScript, which carries the user's click) the popup,
// the Alt+P command and the context menu.
(() => {
  'use strict';
  const C = globalThis.__playwise;
  if (!C) return;

  function pickVideo(preferred) {
    if (C.isVideo(preferred)) return preferred;
    const active = C.media.active();
    if (C.isVideo(active)) return active;
    const videos = C.media.videos();
    return videos.find(C.media.isPlaying) || videos[0] || null;
  }

  /**
   * Opens or closes Picture-in-Picture.
   * @param {HTMLVideoElement} [video] defaults to the active video
   * @returns {Promise<{ok: boolean, pip?: boolean, error?: string}>}
   */
  async function toggle(video) {
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
        return { ok: true, pip: false };
      }
      const v = pickVideo(video);
      if (!v) return { ok: false, error: 'No video in this frame.' };
      if (!document.pictureInPictureEnabled) return { ok: false, error: 'Picture-in-Picture is turned off on this page.' };
      // Sites set this to hide the browser's PiP button; the user asked for it.
      v.disablePictureInPicture = false;
      v.removeAttribute('disablepictureinpicture');
      if (v.readyState < 1) await new Promise((resolve) => v.addEventListener('loadedmetadata', resolve, { once: true }));
      await v.requestPictureInPicture();
      return { ok: true, pip: true };
    } catch (err) {
      const msg = err?.name === 'NotAllowedError' ? 'Chrome needs a click on the page first. Click the video, then try again.' : err?.message || 'Picture-in-Picture failed.';
      C.toast(pickVideo(video), 'PiP failed', 1600);
      return { ok: false, error: msg };
    }
  }

  C.pip = { toggle, isActive: () => !!document.pictureInPictureElement };
})();
