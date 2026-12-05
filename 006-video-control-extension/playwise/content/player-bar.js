// Playwise content script: a normal video control bar for sites that hide
// their controls (Instagram by default, any site from the options list).
//
// Site-independent: which videos get a bar is decided by the site adapter
// (Instagram surfaces) or the "other sites" list. Drawn inside the video's
// anchor (Shadow DOM), so page CSS can't break it and clicks on it never
// reach the page (see anchor.js).
(() => {
  'use strict';
  const C = globalThis.__playwise;
  if (!C) return;
  const { storage, MSG } = C.PW;

  const HIDE_AFTER_MS = 2000;
  const MIN_WIDTH = 140;
  const MIN_HEIGHT = 80;
  const FOCUS_RATIO = 0.6;
  const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const ICONS = {
    play: 'M8 5v14l11-7z',
    pause: 'M6 19h4V5H6v14zm8-14v14h4V5h-4z',
    back: 'M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z',
    forward: 'M12 5V1l5 5-5 5V7c-3.31 0-6 2.69-6 6s2.69 6 6 6 6-2.69 6-6h2c0 4.42-3.58 8-8 8s-8-3.58-8-8 3.58-8 8-8z',
    volume: 'M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z',
    muted: 'M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z',
    boost: 'M7 2v11h3v9l7-12h-4l4-8z',
    loop: 'M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z',
    pip: 'M19 7h-8v6h8V7zm2-4H3c-1.1 0-2 .9-2 2v14c0 1.1.9 1.98 2 1.98h18c1.1 0 2-.88 2-1.98V5c0-1.1-.9-2-2-2zm0 16.01H3V4.98h18v14.03z',
    fullscreen: 'M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z',
    exitFullscreen: 'M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z',
  };

  C.anchor.addStyle(`
    .bar { position: absolute; left: 0; right: 0; bottom: 0; padding: 18px 8px 6px; display: flex; flex-direction: column; gap: 2px;
      background: linear-gradient(to top, rgba(0,0,0,.78), rgba(0,0,0,.45) 60%, rgba(0,0,0,0)); opacity: 0; transition: opacity .2s ease;
      pointer-events: none; user-select: none; -webkit-user-select: none; font-variant-numeric: tabular-nums; }
    .bar.show { opacity: 1; pointer-events: auto; }
    .bar.inactive, .bar.tiny { display: none; }
    .row { display: flex; align-items: center; gap: 2px; min-width: 0; }
    .spacer { flex: 1 1 auto; }
    .btn { position: relative; flex: none; display: inline-flex; align-items: center; justify-content: center; min-width: 30px; height: 30px; padding: 0 4px;
      border: 0; border-radius: 6px; background: transparent; cursor: pointer; color: #fff; }
    .btn:hover { background: rgba(255,255,255,.16); }
    .btn:focus-visible, .seek:focus-visible, .vol:focus-visible, .menu button:focus-visible, .menu input:focus-visible { outline: 2px solid #8ab4ff; outline-offset: 1px; }
    .btn svg { width: 20px; height: 20px; fill: currentColor; }
    .btn .num { position: absolute; font-size: 7px; font-weight: 700; top: 50%; left: 50%; transform: translate(-50%, -32%); pointer-events: none; }
    .btn[aria-pressed="true"] { color: #8ab4ff; }
    .btn.text { font-size: 12px; font-weight: 600; min-width: 36px; }
    .time { flex: none; padding: 0 6px; font-size: 12px; white-space: nowrap; opacity: .95; }
    .seek { position: relative; height: 16px; cursor: pointer; touch-action: none; }
    .track { position: absolute; left: 0; right: 0; top: 6px; height: 4px; border-radius: 2px; background: rgba(255,255,255,.25); overflow: hidden; transition: height .1s, top .1s; }
    .seek:hover .track, .seek.drag .track { top: 5px; height: 6px; }
    .buf { position: absolute; top: 0; bottom: 0; left: 0; background: rgba(255,255,255,.4); }
    .played { position: absolute; top: 0; bottom: 0; left: 0; background: #e8eaed; }
    .thumb { position: absolute; top: 2px; width: 12px; height: 12px; margin-left: -6px; border-radius: 50%; background: #fff; box-shadow: 0 0 2px rgba(0,0,0,.5);
      transform: scale(0); transition: transform .1s; }
    .seek:hover .thumb, .seek.drag .thumb, .seek:focus-visible .thumb { transform: scale(1); }
    .mark { position: absolute; top: 0; width: 2px; height: 16px; background: #ffd43b; display: none; }
    .mark.on { display: block; }
    .abfill { position: absolute; top: 6px; height: 4px; background: rgba(255,212,59,.45); display: none; }
    .abfill.on { display: block; }
    .tip { position: absolute; bottom: 20px; padding: 2px 6px; border-radius: 4px; background: rgba(0,0,0,.85); font-size: 11px; transform: translateX(-50%);
      white-space: nowrap; display: none; }
    .seek:hover .tip, .seek.drag .tip { display: block; }
    .vol { width: 72px; flex: none; accent-color: #e8eaed; height: 4px; cursor: pointer; margin: 0 4px; }
    .menu { position: absolute; right: 8px; bottom: 44px; min-width: 112px; max-height: 70%; overflow: auto; padding: 4px; border-radius: 8px;
      background: rgba(28,28,32,.96); box-shadow: 0 4px 16px rgba(0,0,0,.4); display: none; flex-direction: column; }
    .menu.open { display: flex; }
    .menu button { border: 0; background: transparent; color: #fff; text-align: left; padding: 6px 10px; border-radius: 4px; cursor: pointer; font-size: 12px; }
    .menu button:hover { background: rgba(255,255,255,.12); }
    .menu button[aria-checked="true"]::before { content: "✓ "; }
    .menu form { display: flex; gap: 4px; padding: 4px 6px; }
    .menu input { width: 56px; background: rgba(255,255,255,.1); color: #fff; border: 1px solid rgba(255,255,255,.25); border-radius: 4px; padding: 2px 4px; font: inherit; font-size: 12px; }
    .live { color: #ff6b6b; font-weight: 700; }
    .bar.sm .opt-md, .bar.xs .opt-md, .bar.xs .opt-sm { display: none; }
    .bar.xs .vol { display: none; }
    .bar.minimal .row > :not(.keep) { display: none; }
    .bar.minimal .vol { display: block; }
  `);

  const bars = new Map(); // video -> Bar
  let lastUser = null; // { volume, muted } last sound setting the user chose

  function icon(name, num) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', ICONS[name]);
    svg.append(path);
    const frag = document.createDocumentFragment();
    frag.append(svg);
    if (num) {
      const n = document.createElement('span');
      n.className = 'num';
      n.textContent = num;
      frag.append(n);
    }
    return frag;
  }

  function button(label, iconName, { cls = '', num = '', text = '' } = {}) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `btn ${cls}`.trim();
    b.setAttribute('aria-label', label);
    b.title = label;
    if (iconName) b.append(icon(iconName, num));
    if (text) b.textContent = text;
    return b;
  }

  function setIcon(btn, name) {
    btn.querySelector('path')?.setAttribute('d', ICONS[name]);
  }

  function el(tag, cls) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    return e;
  }

  /**
   * False when the video or an ancestor is display:none or visibility:hidden.
   * Opacity is not checked: sites fade their own videos in and out.
   */
  function isRendered(video) {
    return video.getClientRects().length > 0 && getComputedStyle(video).visibility !== 'hidden';
  }

  /** Which of two overlapping videos owns the bar: playing, then active, then later in the DOM (drawn on top). */
  function preferred(a, b) {
    const pa = C.media.isPlaying(a);
    if (pa !== C.media.isPlaying(b)) return pa;
    const active = C.media.active();
    if (active === a || active === b) return active === a;
    return !!(b.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING);
  }

  /**
   * True when another video with a bar covers most of this one and should own
   * the bar (Reels stacks the previous/next reel in the same spot). Uses only
   * geometry: Instagram's own overlays sit above every video, so a hit test
   * would hide the bar on the current reel too.
   */
  function coveredByOther(video) {
    const r = video.getBoundingClientRect();
    const area = r.width * r.height;
    if (!area) return false;
    for (const other of bars.keys()) {
      if (other === video || !other.isConnected || C.media.ratio(other) === 0 || !isRendered(other)) continue;
      const q = other.getBoundingClientRect();
      const w = Math.min(r.right, q.right) - Math.max(r.left, q.left);
      const h = Math.min(r.bottom, q.bottom) - Math.max(r.top, q.top);
      if (w > 0 && h > 0 && w * h >= area * 0.5 && preferred(other, video)) return true;
    }
    return false;
  }

  function isFullscreenFor(video) {
    const fs = document.fullscreenElement;
    return !!fs && fs.contains(video);
  }

  class Bar {
    /** @param {HTMLVideoElement} video */
    constructor(video) {
      this.video = video;
      this.anchor = C.anchor.get(video);
      this.hovering = false;
      this.dragging = false;
      this.dragRatio = 0;
      this.menuOpen = false;
      this.hideTimer = 0;
      this.ab = { a: null, b: null };
      this.minimal = C.siteCall('minimalBar', false, video);
      this.build();
      this.bind();
      this.anchor.onResize((w, h) => this.layout(w, h));
      this.refreshAll();
    }

    build() {
      const root = el('div', this.minimal ? 'bar minimal' : 'bar');
      root.setAttribute('role', 'toolbar');
      root.setAttribute('aria-label', 'Playwise video controls');

      // Row 1: seek bar
      const seek = el('div', 'seek');
      seek.tabIndex = 0;
      seek.setAttribute('role', 'slider');
      seek.setAttribute('aria-label', 'Seek');
      seek.setAttribute('aria-valuemin', '0');
      const track = el('div', 'track');
      this.buf = el('div', 'buf');
      this.played = el('div', 'played');
      track.append(this.buf, this.played);
      this.abfill = el('div', 'abfill');
      this.markA = el('div', 'mark');
      this.markB = el('div', 'mark');
      this.thumb = el('div', 'thumb');
      this.tip = el('div', 'tip');
      seek.append(track, this.abfill, this.markA, this.markB, this.thumb, this.tip);
      this.seek = seek;

      // Row 2: buttons
      const row = el('div', 'row');
      this.playBtn = button('Play (k)', 'play', { cls: 'keep' });
      this.backBtn = button('Back 10 seconds', 'back', { cls: 'opt-sm', num: '10' });
      this.fwdBtn = button('Forward 10 seconds', 'forward', { cls: 'opt-sm', num: '10' });
      this.time = el('span', 'time');
      this.time.setAttribute('aria-live', 'off');
      this.muteBtn = button('Mute (m)', 'volume', { cls: 'keep' });
      this.vol = el('input', 'vol keep');
      this.vol.type = 'range';
      this.vol.min = '0';
      this.vol.max = '100';
      this.vol.step = '1';
      this.vol.setAttribute('aria-label', 'Volume');
      this.boostBtn = button('Boost above 100% (opens Playwise)', 'boost', { cls: 'opt-md' });
      this.speedBtn = button('Playback speed', null, { cls: 'text', text: '1×' });
      this.speedBtn.setAttribute('aria-haspopup', 'menu');
      this.speedBtn.setAttribute('aria-expanded', 'false');
      this.loopBtn = button('Loop (l)', 'loop', { cls: 'opt-sm' });
      this.loopBtn.setAttribute('aria-pressed', 'false');
      this.abBtn = button('A-B repeat: set A', null, { cls: 'text opt-md', text: 'A-B' });
      this.abBtn.setAttribute('aria-pressed', 'false');
      this.pipBtn = button('Picture-in-Picture', 'pip');
      this.fsBtn = button('Fullscreen (f)', 'fullscreen');
      row.append(this.playBtn, this.backBtn, this.fwdBtn, this.time, el('span', 'spacer'), this.muteBtn, this.vol, this.boostBtn, this.speedBtn, this.loopBtn, this.abBtn, this.pipBtn, this.fsBtn);

      // Speed menu
      this.menu = el('div', 'menu');
      this.menu.setAttribute('role', 'menu');
      this.menu.setAttribute('aria-label', 'Playback speed');
      this.speedItems = SPEEDS.map((s) => {
        const b = el('button');
        b.type = 'button';
        b.setAttribute('role', 'menuitemradio');
        b.dataset.speed = String(s);
        b.textContent = s === 1 ? 'Normal' : `${s}×`;
        this.menu.append(b);
        return b;
      });
      const form = el('form');
      this.customInput = el('input');
      this.customInput.type = 'number';
      this.customInput.min = String(storage.SPEED_MIN);
      this.customInput.max = String(storage.SPEED_MAX);
      this.customInput.step = '0.05';
      this.customInput.placeholder = 'Custom';
      this.customInput.setAttribute('aria-label', 'Custom speed');
      const ok = el('button');
      ok.type = 'submit';
      ok.textContent = 'Set';
      form.append(this.customInput, ok);
      this.menu.append(form);

      root.append(seek, row, this.menu);
      this.root = root;
      this.anchor.box.append(root);
    }

    bind() {
      const v = this.video;
      const on = (target, type, fn, opts) => target.addEventListener(type, fn, opts);

      on(this.playBtn, 'click', () => togglePlay(v));
      on(this.backBtn, 'click', () => C.speed.seekBy(v, -10));
      on(this.fwdBtn, 'click', () => C.speed.seekBy(v, 10));
      on(this.muteBtn, 'click', () => {
        if (v.muted || v.volume === 0) {
          v.muted = false;
          if (v.volume === 0) v.volume = 0.5;
        } else v.muted = true;
        rememberUserSound(v);
      });
      on(this.vol, 'input', () => {
        v.volume = Number(this.vol.value) / 100;
        v.muted = v.volume === 0;
        rememberUserSound(v);
      });
      on(this.boostBtn, 'click', async () => {
        const res = await C.send({ type: MSG.OPEN_POPUP });
        if (!res?.ok) C.toast(v, 'Click the Playwise icon to boost', 2500);
      });
      on(this.speedBtn, 'click', () => this.toggleMenu());
      on(this.menu, 'click', (e) => {
        const item = e.target.closest?.('button[data-speed]');
        if (!item) return;
        C.speed.set(Number(item.dataset.speed), { user: true, target: v });
        this.toggleMenu(false);
      });
      on(this.menu.querySelector('form'), 'submit', (e) => {
        e.preventDefault();
        const value = Number(this.customInput.value);
        if (value > 0) C.speed.set(value, { user: true, target: v });
        this.toggleMenu(false);
      });
      on(this.loopBtn, 'click', () => {
        v.loop = !v.loop;
        this.refreshLoop();
      });
      on(this.abBtn, 'click', () => this.cycleAB());
      on(this.pipBtn, 'click', () => C.pip?.toggle(v));
      on(this.fsBtn, 'click', () => this.toggleFullscreen());

      // Seek bar: hover preview, click and drag.
      on(this.seek, 'pointermove', (e) => this.previewAt(e.clientX));
      on(this.seek, 'pointerdown', (e) => {
        if (e.button !== 0 || !this.canSeek()) return;
        this.dragging = true;
        this.seek.classList.add('drag');
        this.seek.setPointerCapture(e.pointerId);
        this.dragRatio = this.ratioAt(e.clientX);
        this.renderProgress();
      });
      on(this.seek, 'pointermove', (e) => {
        if (!this.dragging) return;
        this.dragRatio = this.ratioAt(e.clientX);
        this.renderProgress();
      });
      const endDrag = (e) => {
        if (!this.dragging) return;
        this.dragging = false;
        this.seek.classList.remove('drag');
        if (e.type === 'pointerup' && Number.isFinite(v.duration)) v.currentTime = this.dragRatio * v.duration;
        this.renderProgress();
        this.updateVisibility();
      };
      on(this.seek, 'pointerup', endDrag);
      on(this.seek, 'pointercancel', endDrag);
      on(this.seek, 'keydown', (e) => {
        const step = { ArrowLeft: -5, ArrowRight: 5, PageDown: -30, PageUp: 30 }[e.key];
        if (step === undefined) return;
        e.preventDefault();
        C.speed.seekBy(v, step);
      });

      // Media state
      this.onTime = () => {
        this.checkAB();
        if (!this.dragging) this.renderProgress();
      };
      this.onState = () => this.refreshAll();
      v.addEventListener('timeupdate', this.onTime);
      for (const type of ['play', 'pause', 'durationchange', 'progress', 'volumechange', 'ratechange', 'loadedmetadata', 'seeked', 'ended', 'emptied']) {
        v.addEventListener(type, this.onState);
      }
      this.onFs = () => {
        setIcon(this.fsBtn, isFullscreenFor(v) ? 'exitFullscreen' : 'fullscreen');
        this.fsBtn.setAttribute('aria-label', isFullscreenFor(v) ? 'Exit fullscreen (f)' : 'Fullscreen (f)');
      };
      document.addEventListener('fullscreenchange', this.onFs);
      this.onPip = () => this.pipBtn.setAttribute('aria-pressed', String(document.pictureInPictureElement === v));
      v.addEventListener('enterpictureinpicture', this.onPip);
      v.addEventListener('leavepictureinpicture', this.onPip);
    }

    canSeek() {
      const v = this.video;
      return C.siteCall('canSeek', true, v) && !C.siteCall('isLive', false, v) && Number.isFinite(v.duration) && v.duration > 0;
    }

    ratioAt(clientX) {
      const r = this.seek.getBoundingClientRect();
      return r.width ? C.clamp((clientX - r.left) / r.width, 0, 1) : 0;
    }

    previewAt(clientX) {
      if (!Number.isFinite(this.video.duration)) return;
      const ratio = this.ratioAt(clientX);
      this.tip.textContent = C.formatTime(ratio * this.video.duration);
      const w = this.seek.getBoundingClientRect().width;
      this.tip.style.left = `${C.clamp(ratio * w, 22, Math.max(22, w - 22))}px`;
    }

    renderProgress() {
      const v = this.video;
      const d = v.duration;
      const live = C.siteCall('isLive', false, v);
      if (live) {
        this.time.textContent = '';
        const badge = el('span', 'live');
        badge.textContent = 'LIVE';
        this.time.replaceChildren(badge);
        return;
      }
      const t = this.dragging ? this.dragRatio * d : v.currentTime;
      this.time.textContent = `${C.formatTime(t)} / ${C.formatTime(d)}`;
      if (!Number.isFinite(d) || d <= 0) return;
      const ratio = C.clamp(t / d, 0, 1);
      this.played.style.width = `${ratio * 100}%`;
      this.thumb.style.left = `${ratio * 100}%`;
      this.seek.setAttribute('aria-valuemax', String(Math.round(d)));
      this.seek.setAttribute('aria-valuenow', String(Math.round(t)));
      this.seek.setAttribute('aria-valuetext', `${C.formatTime(t)} of ${C.formatTime(d)}`);
      let end = 0;
      const b = v.buffered;
      for (let i = 0; i < b.length; i++) {
        if (b.start(i) <= v.currentTime + 0.5 && b.end(i) >= v.currentTime) end = b.end(i);
      }
      this.buf.style.width = `${C.clamp(end / d, 0, 1) * 100}%`;
    }

    refreshAll() {
      const v = this.video;
      const playing = !v.paused && !v.ended;
      setIcon(this.playBtn, playing ? 'pause' : 'play');
      this.playBtn.setAttribute('aria-label', playing ? 'Pause (k)' : 'Play (k)');
      const silent = v.muted || v.volume === 0;
      setIcon(this.muteBtn, silent ? 'muted' : 'volume');
      this.muteBtn.setAttribute('aria-label', silent ? 'Unmute (m)' : 'Mute (m)');
      const pct = Math.round((v.muted ? 0 : v.volume) * 100);
      this.vol.value = String(pct);
      this.vol.setAttribute('aria-valuetext', `${pct}%`);
      // Rate 0 means the player is stalled on a seek; show the wanted speed.
      const rate = v.playbackRate || C.speed.get();
      this.speedBtn.textContent = `${Number(rate.toFixed(2))}×`;
      for (const item of this.speedItems) item.setAttribute('aria-checked', String(Math.abs(Number(item.dataset.speed) - rate) < 0.001));
      const seekable = this.canSeek();
      this.seek.style.visibility = seekable ? 'visible' : 'hidden';
      this.backBtn.hidden = !seekable;
      this.fwdBtn.hidden = !seekable;
      this.abBtn.hidden = !seekable;
      this.pipBtn.hidden = !document.pictureInPictureEnabled;
      this.onPip?.();
      this.onFs?.();
      this.refreshLoop();
      this.renderProgress();
      this.updateVisibility();
    }

    refreshLoop() {
      this.loopBtn.setAttribute('aria-pressed', String(this.video.loop));
    }

    toggleMenu(force) {
      this.menuOpen = force ?? !this.menuOpen;
      this.menu.classList.toggle('open', this.menuOpen);
      this.speedBtn.setAttribute('aria-expanded', String(this.menuOpen));
      if (this.menuOpen) this.menu.querySelector('[aria-checked="true"]')?.focus();
      this.updateVisibility();
    }

    cycleAB() {
      const v = this.video;
      const ab = this.ab;
      if (ab.a === null) ab.a = v.currentTime;
      else if (ab.b === null) {
        if (v.currentTime <= ab.a + 0.2) {
          C.toast(v, 'B must be after A');
          return;
        }
        ab.b = v.currentTime;
      } else {
        ab.a = null;
        ab.b = null;
      }
      const label = ab.a === null ? 'A-B repeat: set A' : ab.b === null ? 'A-B repeat: set B' : 'A-B repeat: clear';
      this.abBtn.textContent = ab.a === null ? 'A-B' : ab.b === null ? 'A…' : 'A-B ✓';
      this.abBtn.setAttribute('aria-label', label);
      this.abBtn.title = label;
      this.abBtn.setAttribute('aria-pressed', String(ab.b !== null));
      this.renderAB();
    }

    renderAB() {
      const d = this.video.duration;
      const { a, b } = this.ab;
      const pos = (t) => `${C.clamp(t / d, 0, 1) * 100}%`;
      this.markA.classList.toggle('on', a !== null && Number.isFinite(d));
      this.markB.classList.toggle('on', b !== null && Number.isFinite(d));
      this.abfill.classList.toggle('on', a !== null && b !== null);
      if (a !== null) this.markA.style.left = pos(a);
      if (b !== null) {
        this.markB.style.left = pos(b);
        this.abfill.style.left = pos(a);
        this.abfill.style.width = `${C.clamp((b - a) / d, 0, 1) * 100}%`;
      }
    }

    checkAB() {
      const { a, b } = this.ab;
      if (a !== null && b !== null && this.video.currentTime >= b) this.video.currentTime = a;
    }

    toggleFullscreen() {
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
        return;
      }
      const target = this.anchor.fullscreenTarget();
      target.requestFullscreen?.().catch(() => C.toast(this.video, 'Fullscreen was blocked'));
    }

    layout(width, height) {
      this.root.classList.toggle('tiny', width < MIN_WIDTH || height < MIN_HEIGHT);
      this.root.classList.toggle('xs', width < 300);
      this.root.classList.toggle('sm', width >= 300 && width < 420);
    }

    /**
     * A bar is only active while its video is rendered. Feed and Reels videos
     * also need to be mostly in view and not covered (by the next reel).
     */
    isFocused() {
      const v = this.video;
      if (!v.isConnected || !isRendered(v)) return false;
      if (!C.siteCall('needsFocusForBar', false, v)) return true;
      return C.media.ratio(v) >= FOCUS_RATIO && !coveredByOther(v);
    }

    poke() {
      this.hovering = true;
      clearTimeout(this.hideTimer);
      this.hideTimer = setTimeout(() => {
        this.hovering = false;
        this.updateVisibility();
      }, HIDE_AFTER_MS);
      this.updateVisibility();
    }

    updateVisibility() {
      const focused = this.isFocused();
      this.root.classList.toggle('inactive', !focused);
      if (!focused && this.menuOpen) this.toggleMenu(false);
      const show = focused && (C.settings.bar.alwaysVisible || this.minimal || this.video.paused || this.hovering || this.dragging || this.menuOpen);
      this.root.classList.toggle('show', show);
      if (show) this.anchor.verify('bottom');
    }

    destroy() {
      const v = this.video;
      clearTimeout(this.hideTimer);
      v.removeEventListener('timeupdate', this.onTime);
      for (const type of ['play', 'pause', 'durationchange', 'progress', 'volumechange', 'ratechange', 'loadedmetadata', 'seeked', 'ended', 'emptied']) {
        v.removeEventListener(type, this.onState);
      }
      v.removeEventListener('enterpictureinpicture', this.onPip);
      v.removeEventListener('leavepictureinpicture', this.onPip);
      document.removeEventListener('fullscreenchange', this.onFs);
      this.root.remove();
      bars.delete(v);
    }
  }

  function togglePlay(v) {
    if (v.paused || v.ended) v.play().catch(() => {});
    else v.pause();
  }

  function rememberUserSound(v) {
    lastUser = { volume: v.volume, muted: v.muted };
  }

  // ------------------------------------------------------------ which videos

  function nativeControlsSite() {
    return storage.hostMatches(C.host, C.settings.bar.nativeControlsSites);
  }

  /** True when this video should get our bar. */
  function wantsBar(video) {
    if (!C.isVideo(video) || !C.active()) return false;
    if (nativeControlsSite()) return false;
    const surface = C.siteCall('barSurface', null, video);
    if (surface) return !!C.settings.bar.instagram[surface];
    return storage.hostMatches(C.host, C.settings.bar.sites);
  }

  // A sound change on a video right after a real click on it is the user
  // using the site's own mute button. Anything else (Instagram muting the
  // next reel on scroll) is the site and must not overwrite the user's choice.
  // userActivation.isActive can't tell them apart: it stays true for seconds.
  const USER_CLICK_MS = 800;
  let lastPageClick = null; // { t, x, y } of the last trusted click outside our bar
  C.on(window, 'click', (e) => {
    if (!e.isTrusted || e.composedPath().some((n) => n.localName === 'playwise-ui')) return;
    lastPageClick = { t: performance.now(), x: e.clientX, y: e.clientY };
  }, { capture: true, passive: true });

  function userClickedOn(video) {
    const c = lastPageClick;
    if (!c || performance.now() - c.t > USER_CLICK_MS) return false;
    const r = video.getBoundingClientRect();
    return c.x >= r.left && c.x <= r.right && c.y >= r.top && c.y <= r.bottom;
  }

  const soundWired = new WeakSet();

  function evaluate(video) {
    if (!C.isVideo(video)) return;
    if (C.active() && nativeControlsSite()) {
      video.controls = true;
      return;
    }
    const want = wantsBar(video);
    const bar = bars.get(video);
    if (want && !bar && video.isConnected) bars.set(video, new Bar(video));
    else if (!want && bar) bar.destroy();
    else bar?.updateVisibility();
    if (want && !soundWired.has(video)) {
      soundWired.add(video);
      // "Keep my volume and unmute": Instagram re-mutes on scroll and on new videos.
      const canKeep = () =>
        C.active() && C.settings.bar.keepVolume && lastUser && bars.has(video) &&
        // Unmuting without a past user gesture would make the browser pause the video.
        navigator.userActivation?.hasBeenActive;
      const keep = () => {
        if (!canKeep()) return;
        if (video.muted !== lastUser.muted) video.muted = lastUser.muted;
        if (Math.abs(video.volume - lastUser.volume) > 0.01) video.volume = lastUser.volume;
      };
      video.addEventListener('play', keep);
      video.addEventListener('loadeddata', keep);
      // Instagram can also re-mute a video after it started playing. Only
      // `muted` is put back (volume belongs to Alt+wheel and the popup too),
      // and a few times per second at most so we never fight the page in a loop.
      let fixes = 0;
      let fixesSince = 0;
      video.addEventListener('volumechange', () => {
        if (!bars.has(video)) return;
        if (userClickedOn(video)) {
          rememberUserSound(video);
          return;
        }
        if (!canKeep() || video.muted === lastUser.muted) return;
        const now = performance.now();
        if (now - fixesSince > 1000) {
          fixes = 0;
          fixesSince = now;
        }
        if (++fixes > 3) return;
        video.muted = lastUser.muted;
      });
    }
  }

  function evaluateAll() {
    for (const v of C.media.videos()) evaluate(v);
  }

  function destroyAll() {
    for (const bar of [...bars.values()]) bar.destroy();
  }

  const P = {};
  C.bar = P;

  /** Keys on the active video while it has a bar. Returns true if used. */
  P.handleKey = (e) => {
    if (e.shiftKey) return false;
    const v = C.media.active();
    const bar = v && bars.get(v);
    if (!bar || !bar.isFocused()) return false;
    switch (e.key.length === 1 ? e.key.toLowerCase() : e.key) {
      case ' ':
      case 'k':
        togglePlay(v);
        break;
      case 'ArrowLeft':
        C.speed.seekBy(v, -5);
        break;
      case 'ArrowRight':
        C.speed.seekBy(v, 5);
        break;
      case 'ArrowUp':
        v.muted = false;
        v.volume = Math.min(1, v.volume + 0.05);
        rememberUserSound(v);
        C.toast(v, `Volume ${Math.round(v.volume * 100)}%`, 900);
        break;
      case 'ArrowDown':
        v.volume = Math.max(0, v.volume - 0.05);
        rememberUserSound(v);
        C.toast(v, `Volume ${Math.round(v.volume * 100)}%`, 900);
        break;
      case 'm':
        v.muted = !v.muted;
        rememberUserSound(v);
        break;
      case 'f':
        bar.toggleFullscreen();
        break;
      case 'l':
        v.loop = !v.loop;
        bar.refreshLoop();
        C.toast(v, v.loop ? 'Loop on' : 'Loop off', 900);
        break;
      default:
        return false;
    }
    bar.poke();
    return true;
  };

  P.has = (video) => bars.has(video);
  /** Remembers the sound the user just set on `video` (keys, Alt+wheel). */
  P.rememberSound = (video) => {
    if (bars.has(video)) rememberUserSound(video);
  };
  P.refresh = (video) => bars.get(video)?.refreshAll();

  C.listen('activate', evaluateAll);
  C.listen('media-added', (v) => {
    if (C.active()) evaluate(v);
  });
  C.listen('media-removed', (v) => bars.get(v)?.destroy());
  C.listen('navigate', () => setTimeout(evaluateAll, 300));
  C.listen('settings-changed', evaluateAll);
  const updateAllVisibility = () => {
    for (const bar of bars.values()) bar.updateVisibility();
  };
  C.listen('visibility-changed', updateAllVisibility);
  C.listen('active-changed', updateAllVisibility);
  // Reels swap which video is on top without always crossing an
  // IntersectionObserver threshold; look again once scrolling settles.
  const settleScroll = C.debounce(() => {
    if (bars.size) updateAllVisibility();
  }, 150);
  C.on(window, 'scroll', settleScroll, { capture: true, passive: true });
  C.listen('hover', (v) => bars.get(v)?.poke());
  C.listen('loop-changed', (v) => bars.get(v)?.refreshLoop());
  C.listen('deactivate', destroyAll);
  C.listen('teardown', destroyAll);
})();
