// Playwise content script: save the current video frame as a PNG.
// 1. Draw the video on a canvas (fast, exact pixels).
// 2. If the canvas is tainted (cross-origin video without CORS), ask the
//    service worker for chrome.tabs.captureVisibleTab and crop it to the
//    video's rectangle.
// The file is saved by the top frame with an <a download> link.
(() => {
  'use strict';
  const C = globalThis.__playwise;
  if (!C) return;
  const { MSG } = C.PW;

  function slug(text, max = 40) {
    return (
      String(text || '')
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, max)
        .replace(/-+$/, '') || 'video'
    );
  }

  /** "site-title-mm-ss.png" */
  function filename(video) {
    const t = Math.max(0, Math.floor(video.currentTime || 0));
    const mm = String(Math.floor(t / 60)).padStart(2, '0');
    const ss = String(t % 60).padStart(2, '0');
    return `${slug(C.host, 30)}-${slug(document.title)}-${mm}-${ss}.png`;
  }

  /** Saves a Blob or data: URL as a file (top frame only). */
  function download(source, name) {
    const url = typeof source === 'string' ? source : URL.createObjectURL(source);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    // Not attached to the document: the click can't bubble into a site's
    // router that would try to navigate to the link.
    a.click();
    if (typeof source !== 'string') setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

  /**
   * Takes a snapshot of a video.
   * @param {HTMLVideoElement} [video] defaults to the active video
   * @returns {Promise<{ok: boolean, error?: string, method?: string}>}
   */
  async function take(video) {
    const v = C.isVideo(video) ? video : C.media.active();
    if (!C.isVideo(v)) return { ok: false, error: 'No video found.' };
    if (!v.videoWidth || v.readyState < 2) return { ok: false, error: 'The video has no frame yet.' };
    const name = filename(v);

    const canvas = document.createElement('canvas');
    canvas.width = v.videoWidth;
    canvas.height = v.videoHeight;
    try {
      canvas.getContext('2d').drawImage(v, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise((resolve, reject) => {
        try {
          canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('empty'))), 'image/png');
        } catch (err) {
          reject(err); // SecurityError: tainted canvas
        }
      });
      if (C.isTop) download(blob, name);
      else await C.send({ type: MSG.SAVE_FILE, dataUrl: await blobToDataUrl(blob), filename: name });
      C.toast(v, 'Snapshot saved', 1200);
      return { ok: true, method: 'canvas' };
    } catch (err) {
      if (err?.name !== 'SecurityError') C.warn('snapshot canvas', err);
    }

    // Tainted canvas: crop a screenshot of the tab instead.
    C.anchor.setAllHidden(true);
    await nextFrame();
    const r = v.getBoundingClientRect();
    let res;
    try {
      res = await C.send({
        type: MSG.SNAPSHOT_CAPTURE,
        rect: { x: r.left, y: r.top, width: r.width, height: r.height },
        viewportWidth: innerWidth,
        dpr: devicePixelRatio,
        frameUrl: location.href,
        filename: name,
      });
    } finally {
      C.anchor.setAllHidden(false);
    }
    if (res?.ok) C.toast(v, 'Snapshot saved', 1200);
    else C.toast(v, 'Snapshot failed', 1600);
    return res || { ok: false, error: 'Snapshot failed.' };
  }

  /** Where a child frame sits in this (top) page, for cropping screenshots. */
  function findFrameOffset(url) {
    const out = { found: false, x: 0, y: 0, viewportWidth: innerWidth };
    let target;
    try {
      target = new URL(url);
    } catch {
      return out;
    }
    const matches = [...document.querySelectorAll('iframe, frame')].filter((f) => {
      try {
        const src = new URL(f.src, location.href);
        return src.origin === target.origin && src.pathname === target.pathname;
      } catch {
        return false;
      }
    });
    const frame = matches.length === 1 ? matches[0] : matches.find((f) => f.src === url);
    if (!frame) return out;
    const r = frame.getBoundingClientRect();
    return { found: true, x: r.left + frame.clientLeft, y: r.top + frame.clientTop, viewportWidth: innerWidth };
  }

  C.snapshot = { take, download, findFrameOffset };
})();
