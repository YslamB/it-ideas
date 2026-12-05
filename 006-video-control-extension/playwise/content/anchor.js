// Playwise content script: one Shadow-DOM host per video that the speed
// overlay and the player bar draw into.
//
// Placement: first the video's closest positioned ancestor (offsetParent),
// absolutely positioned over the video. If something from the page covers the
// host there (stacking contexts, overflow clipping) or there is no usable
// ancestor, it falls back to a fixed overlay that follows the video's
// getBoundingClientRect. In fullscreen the host moves into the fullscreen
// element.
(() => {
  'use strict';
  const C = globalThis.__playwise;
  if (!C) return;

  // Events stopped at our host so the page (Instagram's tap-to-pause, like on
  // double-click, open-post on click) never sees clicks on our controls.
  const STOP_EVENTS = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'touchstart', 'touchend', 'contextmenu', 'keydown', 'keyup', 'keypress'];

  const BASE_CSS = `
    :host { all: initial; }
    .box { position: absolute; inset: 0; pointer-events: none; font: 500 13px/1.2 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #fff; }
    .box * { box-sizing: border-box; }
    button { font: inherit; color: inherit; }
  `;

  const anchors = new Map(); // video -> Anchor
  const fixedAnchors = new Set();
  const sheets = [];
  let hiddenAll = false;

  function makeSheet(css) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    return sheet;
  }

  function stop(e) {
    e.stopPropagation();
  }

  class Anchor {
    /** @param {HTMLVideoElement} video */
    constructor(video) {
      this.video = video;
      this.mode = null;
      this.forceFixed = false;
      this.verified = new Set();
      this.hidden = new Set();
      this.resizeHandlers = new Set();
      this.width = 0;
      this.height = 0;

      this.host = document.createElement('playwise-ui');
      this.host.style.cssText = 'all: initial; position: absolute; display: block; left: 0; top: 0; width: 0; height: 0; z-index: 2147483646; pointer-events: none;';
      this.root = this.host.attachShadow({ mode: 'closed' });
      this.root.adoptedStyleSheets = sheets.slice();
      this.box = document.createElement('div');
      this.box.className = 'box';
      this.root.append(this.box);
      for (const type of STOP_EVENTS) this.host.addEventListener(type, stop);

      this.schedule = C.rafThrottle(() => this.update());
      this.ro = new ResizeObserver(this.schedule);
      this.ro.observe(video);
      this.onMedia = () => this.schedule();
      video.addEventListener('loadedmetadata', this.onMedia);
      video.addEventListener('resize', this.onMedia);
      this.place();
    }

    /** Picks inline or fixed mode and (re)mounts the host. */
    place() {
      const v = this.video;
      const fs = document.fullscreenElement;
      if (fs) {
        if (fs === v) {
          // Nothing can be drawn over a fullscreen <video>; the browser's
          // own controls take over.
          this.setHidden('fullscreen', true);
          return;
        }
        if (fs.contains(v)) {
          this.setHidden('fullscreen', false);
          if (this.mode !== 'inline' || !fs.contains(this.host)) this.mountFixed(fs);
          else this.update();
          return;
        }
      }
      this.setHidden('fullscreen', false);
      const parent = v.offsetParent;
      const usable = parent && parent !== document.body && parent !== document.documentElement && !(parent instanceof HTMLVideoElement);
      if (usable && !this.forceFixed) this.mountInline(parent);
      else this.mountFixed(document.documentElement);
    }

    mountInline(parent) {
      this.mode = 'inline';
      fixedAnchors.delete(this);
      this.host.style.position = 'absolute';
      if (this.host.parentNode !== parent) parent.appendChild(this.host);
      this.update();
    }

    mountFixed(container) {
      this.mode = 'fixed';
      fixedAnchors.add(this);
      this.host.style.position = 'fixed';
      if (this.host.parentNode !== container) container.appendChild(this.host);
      this.update();
    }

    /** Moves the host over the video's current box. */
    update() {
      const v = this.video;
      if (!v.isConnected) return;
      let left;
      let top;
      let width;
      let height;
      if (this.mode === 'inline') {
        if (v.offsetParent !== this.host.parentNode) {
          this.place();
          return;
        }
        left = v.offsetLeft;
        top = v.offsetTop;
        width = v.offsetWidth;
        height = v.offsetHeight;
      } else {
        const r = v.getBoundingClientRect();
        left = r.left;
        top = r.top;
        width = r.width;
        height = r.height;
        const offscreen = r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth;
        this.setHidden('offscreen', offscreen || (width === 0 && height === 0));
      }
      const s = this.host.style;
      s.left = `${left}px`;
      s.top = `${top}px`;
      s.width = `${width}px`;
      s.height = `${height}px`;
      if (Math.abs(width - this.width) > 0.5 || Math.abs(height - this.height) > 0.5) {
        this.width = width;
        this.height = height;
        for (const fn of this.resizeHandlers) fn(width, height);
      }
    }

    /**
     * Checks once per spot (when something is first shown there) that the
     * inline host is not covered by the page. If it is, switches to fixed mode.
     * @param {'top'|'bottom'} where top-left (speed pill) or bottom (player bar)
     */
    verify(where = 'bottom') {
      if (this.mode !== 'inline' || this.verified.has(where)) return;
      const r = this.video.getBoundingClientRect();
      const x = where === 'top' ? r.left + Math.min(24, r.width / 4) : r.left + r.width / 2;
      const y = where === 'top' ? r.top + Math.min(16, r.height / 4) : r.bottom - Math.min(12, r.height / 4);
      if (x < 0 || y < 0 || x > innerWidth || y > innerHeight || r.width < 2) return;
      this.verified.add(where);
      const root = this.host.getRootNode();
      this.host.style.pointerEvents = 'auto';
      const hit = (root.elementFromPoint ? root : document).elementFromPoint(x, y);
      this.host.style.pointerEvents = 'none';
      if (hit && hit !== this.host) {
        this.forceFixed = true;
        this.place();
      }
    }

    setHidden(reason, hide) {
      if (hide) this.hidden.add(reason);
      else this.hidden.delete(reason);
      this.host.style.visibility = this.hidden.size || hiddenAll ? 'hidden' : 'visible';
    }

    /** Element to request fullscreen on so our UI stays visible. */
    fullscreenTarget() {
      const fromSite = C.siteCall('fullscreenTarget', null, this.video);
      if (fromSite && fromSite !== this.video) return fromSite;
      if (this.mode === 'inline' && this.host.parentNode instanceof Element) return this.host.parentNode;
      return this.video.parentElement || this.video;
    }

    onResize(fn) {
      this.resizeHandlers.add(fn);
      if (this.width) fn(this.width, this.height);
    }

    destroy() {
      this.ro.disconnect();
      this.video.removeEventListener('loadedmetadata', this.onMedia);
      this.video.removeEventListener('resize', this.onMedia);
      this.host.remove();
      fixedAnchors.delete(this);
      anchors.delete(this.video);
    }
  }

  const A = {};
  C.anchor = A;

  /** Registers CSS for every anchor (modules call this once at load). */
  A.addStyle = (css) => {
    const sheet = makeSheet(css);
    sheets.push(sheet);
    for (const a of anchors.values()) a.root.adoptedStyleSheets = sheets.slice();
  };

  /** The anchor for a video, created on first use (videos only). */
  A.get = (video, create = true) => {
    let a = anchors.get(video);
    if (!a && create && C.isVideo(video) && video.isConnected) {
      a = new Anchor(video);
      anchors.set(video, a);
    }
    return a || null;
  };

  /** Hides every overlay (used while taking a tab screenshot). */
  A.setAllHidden = (hide) => {
    hiddenAll = hide;
    for (const a of anchors.values()) a.setHidden('screenshot', hide);
  };

  A.destroy = (video) => anchors.get(video)?.destroy();
  A.destroyAll = () => {
    for (const a of [...anchors.values()]) a.destroy();
  };

  const updateFixed = C.rafThrottle(() => {
    for (const a of fixedAnchors) a.update();
  });

  sheets.push(makeSheet(BASE_CSS));
  C.on(window, 'scroll', updateFixed, { capture: true, passive: true });
  C.on(window, 'resize', () => {
    for (const a of anchors.values()) a.schedule();
  });
  C.on(document, 'fullscreenchange', () => {
    for (const a of anchors.values()) {
      a.verified = new Set();
      a.place();
    }
  });
  // Videos moved by transforms (Reels swipes) fire no scroll event.
  C.listen('visibility-changed', updateFixed);
  C.listen('media-removed', (video) => A.destroy(video));
  C.listen('hover', (video) => anchors.get(video)?.schedule());
  C.listen('deactivate', A.destroyAll);
  C.listen('teardown', A.destroyAll);
})();
