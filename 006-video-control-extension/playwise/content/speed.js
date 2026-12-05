// Playwise content script: playback speed, keyboard shortcuts and the speed
// overlay pill shown at the top-left of a video.
//
// One wanted speed per frame (S.speed) is applied to every media element.
// Sites like YouTube reset playbackRate on new videos, ads and quality
// changes; ratechange events we did not cause are re-applied, with a loop
// guard, unless they come from a user action on the site's own speed menu.
(() => {
  'use strict';
  const C = globalThis.__playwise;
  if (!C) return;
  const { storage } = C.PW;

  const FIGHT_LIMIT = 4; // re-applies per second before we give up for a while
  const FIGHT_PAUSE_MS = 3000;
  const RESET_WINDOW_MS = 1500; // a ratechange this soon after a source change is a site reset
  const USER_WINDOW_MS = 1000; // a ratechange this soon after a click/key may be the user's choice
  const FRAME = 1 / 30;
  const HIDE_AFTER_MS = 2000;

  const S = {
    speed: 1,
    rule: { speed: 1, source: 'default', label: 'default' },
    manual: false, // the user changed speed on this page and no rule was saved
    previous: null, // speed before the preferred-speed toggle
    userHidden: false, // overlay hidden with the V key
  };

  const expected = new WeakMap(); // media -> rate we set
  const resetAt = new WeakMap(); // media -> time of last source change
  const fights = new WeakMap(); // media -> { n, since, pausedUntil }
  const lastAd = new WeakMap(); // media -> was an ad last time we looked
  const wired = new WeakSet();
  const pills = new Map(); // video -> pill

  const speed = {};
  C.speed = speed;

  C.anchor.addStyle(`
    .pill { position: absolute; top: 8px; left: 8px; display: flex; align-items: center; gap: 2px; padding: 3px; border-radius: 999px;
      background: rgba(16, 16, 20, 0.72); backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px); box-shadow: 0 1px 4px rgba(0,0,0,.3);
      pointer-events: auto; opacity: 0; transition: opacity .25s ease; user-select: none; font-variant-numeric: tabular-nums; }
    .pill.show { opacity: 1; }
    .pill.off { opacity: 0 !important; pointer-events: none; }
    .pill .val { padding: 2px 8px; min-width: 50px; text-align: center; white-space: nowrap; }
    .pill button { display: none; width: 22px; height: 22px; padding: 0; border: 0; border-radius: 50%; background: rgba(255,255,255,.16);
      cursor: pointer; font-size: 15px; line-height: 22px; align-items: center; justify-content: center; }
    .pill:hover button, .pill:focus-within button { display: inline-flex; }
    .pill button:hover { background: rgba(255,255,255,.3); }
    .pill button:focus-visible { outline: 2px solid #8ab4ff; outline-offset: 1px; }
  `);

  // ------------------------------------------------------------ rules

  async function resolveRule() {
    const channel = C.isTop ? C.siteCall('channel', null) : null;
    const [siteSpeeds, channelSpeeds] = await Promise.all([storage.getLocal(storage.LOCAL.SITE_SPEEDS, {}), storage.getLocal(storage.LOCAL.CHANNEL_SPEEDS, {})]);
    return storage.resolveSpeed({ settings: C.settings, host: C.host, channel, siteSpeeds, channelSpeeds });
  }

  /**
   * Applies the remembered speed for this page. A manual speed survives SPA
   * navigation (autoplay-next keeps it) unless a channel rule matches.
   */
  async function applyRule() {
    if (!C.active()) return;
    const rule = await resolveRule();
    S.rule = rule;
    if (rule.source === 'channel' || !S.manual) {
      S.manual = false;
      setSpeed(rule.speed, { quiet: true });
    }
  }

  /** YouTube fills in the channel name after navigation; wait for it. */
  function waitForChannelThenApply() {
    let tries = 0;
    const tick = () => {
      if (!C.active()) return;
      const ch = C.siteCall('channel', null);
      if (ch || ++tries >= 12) applyRule();
      else setTimeout(tick, 500);
    };
    setTimeout(tick, 300);
  }

  // ------------------------------------------------------------ apply

  function wantedRate(el) {
    if (C.site().hasAds && C.settings.speed.adsAtNormal && C.siteCall('isAd', false, el)) return 1;
    return S.speed;
  }

  function applyTo(el) {
    if (!C.active() || C.siteCall('isLive', false, el)) return;
    const rate = wantedRate(el);
    lastAd.set(el, rate === 1 && S.speed !== 1);
    expected.set(el, rate);
    if (Math.abs(el.playbackRate - rate) < 0.001) return;
    try {
      el.playbackRate = rate;
    } catch (err) {
      C.warn('playbackRate', err);
    }
  }

  /**
   * Sets the wanted speed for every media element in this frame.
   * @param {number} value speed (clamped to 0.1–16)
   * @param {{user?: boolean, quiet?: boolean, target?: HTMLMediaElement}} [opts]
   */
  function setSpeed(value, { user = false, quiet = false, target = null } = {}) {
    S.speed = storage.clampSpeed(value);
    if (user) S.manual = Math.abs(S.speed - S.rule.speed) > 0.001;
    for (const el of C.media.all()) applyTo(el);
    if (!quiet) showPill(target || C.media.active());
    C.emit('speed-changed', S.speed);
  }
  speed.set = setSpeed;
  speed.get = () => S.speed;

  function onRateChange(e) {
    const el = e.target;
    if (!C.active()) return;
    const exp = expected.get(el);
    if (exp !== undefined && Math.abs(el.playbackRate - exp) < 0.001) return;
    if (C.siteCall('isLive', false, el)) return;
    // Players (Instagram, Shaka, …) set the rate to 0 to stall while a seek
    // into unbuffered video loads, then restore it. That is neither a user
    // choice nor a reset to fight; adopting it would clamp to 0.1×.
    if (!(el.playbackRate >= storage.SPEED_MIN && el.playbackRate <= storage.SPEED_MAX)) return;
    const now = performance.now();
    const f = fights.get(el) || { n: 0, since: now, pausedUntil: 0 };
    fights.set(el, f);
    if (now < f.pausedUntil) return;
    const siteReset = now - (resetAt.get(el) || 0) < RESET_WINDOW_MS;
    const userJustActed = navigator.userActivation?.isActive && now - C.lastInputAt < USER_WINDOW_MS;
    if (!siteReset && userJustActed && !lastAd.get(el)) {
      // The user picked a speed in the site's own menu: follow it.
      setSpeed(el.playbackRate, { user: true, target: el });
      return;
    }
    if (now - f.since > 1000) {
      f.n = 0;
      f.since = now;
    }
    if (++f.n > FIGHT_LIMIT) {
      f.pausedUntil = now + FIGHT_PAUSE_MS;
      expected.set(el, el.playbackRate);
      return;
    }
    expected.delete(el);
    applyTo(el);
  }

  function wire(el) {
    if (wired.has(el)) return;
    wired.add(el);
    const markReset = () => resetAt.set(el, performance.now());
    el.addEventListener('ratechange', onRateChange);
    el.addEventListener('loadstart', markReset);
    el.addEventListener('emptied', markReset);
    // Rate changes around a seek come from the player's buffering logic, even
    // though the user just clicked (the seek bar), so never adopt them.
    el.addEventListener('seeking', markReset);
    el.addEventListener('seeked', () => {
      markReset();
      applyTo(el);
    });
    el.addEventListener('loadedmetadata', () => {
      markReset();
      applyTo(el);
    });
    el.addEventListener('play', () => applyTo(el));
    el.addEventListener('playing', () => applyTo(el));
    if (C.site().hasAds) {
      // Ads can start or end without a new source; check about once a second.
      let last = 0;
      el.addEventListener('timeupdate', () => {
        const now = performance.now();
        if (now - last < 900 || !C.active()) return;
        last = now;
        const isAd = C.siteCall('isAd', false, el);
        if (isAd !== !!lastAd.get(el) && S.speed !== 1) {
          markReset();
          applyTo(el);
        }
      });
    }
    applyTo(el);
    if (C.settings.speed.overlay === 'always') refreshAlwaysPills();
  }

  // ------------------------------------------------------------ pill

  function overlayAllowed() {
    return C.settings.speed.overlay !== 'off' && !S.userHidden;
  }

  function createPill(video) {
    const anchor = C.anchor.get(video);
    if (!anchor) return null;
    const el = document.createElement('div');
    el.className = 'pill';
    const minus = document.createElement('button');
    minus.type = 'button';
    minus.textContent = '−';
    minus.setAttribute('aria-label', 'Slower');
    const val = document.createElement('span');
    val.className = 'val';
    val.setAttribute('role', 'status');
    const plus = document.createElement('button');
    plus.type = 'button';
    plus.textContent = '+';
    plus.setAttribute('aria-label', 'Faster');
    el.append(minus, val, plus);
    minus.addEventListener('click', () => setSpeed(S.speed - C.settings.speed.step, { user: true, target: video }));
    plus.addEventListener('click', () => setSpeed(S.speed + C.settings.speed.step, { user: true, target: video }));
    el.addEventListener('pointerenter', () => keep(pill));
    el.addEventListener('pointerleave', () => scheduleHide(pill));
    anchor.box.append(el);
    const pill = { el, val, video, anchor, timer: 0, toastUntil: 0 };
    pills.set(video, pill);
    return pill;
  }

  function keep(pill) {
    clearTimeout(pill.timer);
    pill.el.classList.add('show');
  }

  function scheduleHide(pill) {
    clearTimeout(pill.timer);
    if (C.settings.speed.overlay === 'always' && overlayAllowed()) return;
    pill.timer = setTimeout(() => pill.el.classList.remove('show'), HIDE_AFTER_MS);
  }

  function render(pill) {
    if (Date.now() < pill.toastUntil) return;
    const live = C.siteCall('isLive', false, pill.video);
    pill.val.textContent = live ? 'LIVE' : storage.formatSpeed(wantedRate(pill.video));
    pill.el.classList.toggle('off', !overlayAllowed());
  }

  /** Shows the speed pill on a video for a moment. */
  function showPill(video) {
    if (!video || !C.isVideo(video) || !overlayAllowed()) return;
    const pill = pills.get(video) || createPill(video);
    if (!pill) return;
    render(pill);
    keep(pill);
    pill.anchor.verify('top');
    scheduleHide(pill);
  }
  speed.showPill = showPill;

  /**
   * Shows a short message in the pill (volume, resume, errors). Toasts show
   * even when the speed overlay is hidden.
   */
  C.toast = (video, text, ms = 1600) => {
    if (!video || !C.isVideo(video) || !C.active()) return;
    const pill = pills.get(video) || createPill(video);
    if (!pill) return;
    pill.toastUntil = Date.now() + ms;
    pill.val.textContent = text;
    pill.el.classList.remove('off');
    keep(pill);
    pill.anchor.verify('top');
    clearTimeout(pill.timer);
    pill.timer = setTimeout(() => {
      pill.toastUntil = 0;
      render(pill);
      if (!(C.settings.speed.overlay === 'always' && overlayAllowed())) pill.el.classList.remove('show');
    }, ms);
  };

  function refreshAlwaysPills() {
    const always = C.settings.speed.overlay === 'always' && overlayAllowed();
    for (const v of C.media.videos()) {
      if (always && v.offsetWidth >= 160 && v.offsetHeight >= 90) showPill(v);
    }
    for (const pill of pills.values()) {
      render(pill);
      if (!always) scheduleHide(pill);
    }
  }

  function removePills() {
    for (const pill of pills.values()) {
      clearTimeout(pill.timer);
      pill.el.remove();
    }
    pills.clear();
  }

  // ------------------------------------------------------------ actions

  /** Seeks by `seconds`, unless the site forbids seeking or the media is live. */
  function seekBy(el, seconds) {
    if (!C.siteCall('canSeek', true, el)) {
      C.toast(el, 'Seeking is off on this site');
      return;
    }
    if (C.siteCall('isLive', false, el)) return;
    const end = Number.isFinite(el.duration) ? el.duration : Infinity;
    el.currentTime = C.clamp(el.currentTime + seconds, 0, end);
    C.toast(el, `${seconds > 0 ? '+' : '−'}${Math.abs(seconds)} s`, 800);
  }
  speed.seekBy = seekBy;

  function frameStep(el, dir) {
    if (!el.paused) return false; // let the site handle the key while playing
    if (!C.siteCall('canFrameStep', true, el)) {
      C.toast(el, 'Frame step is off on this site');
      return true;
    }
    el.currentTime = Math.max(0, el.currentTime + dir * FRAME);
    return true;
  }

  function togglePreferred(el) {
    const pref = C.settings.speed.preferred;
    if (Math.abs(S.speed - pref) < 0.001) setSpeed(S.previous ?? 1, { user: true, target: el });
    else {
      S.previous = S.speed;
      setSpeed(pref, { user: true, target: el });
    }
  }

  /** Runs a key action on the active media. Returns false to let the key through. */
  function runAction(binding, el) {
    const step = C.settings.speed.step;
    const live = C.siteCall('isLive', false, el);
    const speedAction = ['slower', 'faster', 'reset', 'preferred', 'setSpeed'].includes(binding.action);
    if (live && speedAction) {
      C.toast(el, 'Live: speed is fixed');
      return true;
    }
    switch (binding.action) {
      case 'slower':
        setSpeed(S.speed - step, { user: true, target: el });
        return true;
      case 'faster':
        setSpeed(S.speed + step, { user: true, target: el });
        return true;
      case 'reset':
        setSpeed(1, { user: true, target: el });
        return true;
      case 'preferred':
        togglePreferred(el);
        return true;
      case 'setSpeed':
        setSpeed(binding.value || 1, { user: true, target: el });
        return true;
      case 'rewind':
        seekBy(el, -(binding.value || 10));
        return true;
      case 'advance':
        seekBy(el, binding.value || 10);
        return true;
      case 'frameBack':
        return frameStep(el, -1);
      case 'frameForward':
        return frameStep(el, 1);
      case 'toggleOverlay':
        S.userHidden = !S.userHidden;
        if (S.userHidden) for (const pill of pills.values()) render(pill);
        else showPill(el);
        return true;
      case 'pip':
        C.pip?.toggle(el);
        return true;
      case 'loop':
        el.loop = !el.loop;
        C.toast(el, el.loop ? 'Loop on' : 'Loop off');
        C.emit('loop-changed', el);
        return true;
      case 'mute':
        el.muted = !el.muted;
        C.bar?.rememberSound(el);
        C.toast(el, el.muted ? 'Muted' : `Volume ${Math.round(el.volume * 100)}%`);
        return true;
      case 'snapshot':
        C.snapshot?.take(el);
        return true;
      default:
        return false;
    }
  }

  /** Keydown handler (called by main.js). Returns true if the key was used. */
  speed.handleKey = (e) => {
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const binding = C.settings.keys.find((b) => b.key === key || (b.code && b.code === e.code));
    if (!binding) return false;
    const el = C.media.active();
    if (!el) return false;
    return runAction(binding, el);
  };

  /** Context-menu and popup actions share the key action code. */
  speed.runAction = runAction;

  // ------------------------------------------------------------ rules (popup)

  /** What the popup shows: the speed and which rule is in effect. */
  speed.info = () => ({
    speed: S.speed,
    rule: S.manual ? { speed: S.speed, source: 'manual', label: 'manual' } : S.rule,
    channel: C.isTop ? C.siteCall('channel', null) : null,
  });

  /** Saves the current speed for this channel or site. */
  speed.saveRule = async (scope) => {
    const value = S.speed;
    if (scope === 'channel') {
      const channel = C.siteCall('channel', null);
      if (!channel) return { ok: false, error: 'No channel found on this page.' };
      await storage.updateLocal(storage.LOCAL.CHANNEL_SPEEDS, (m) => ({ ...m, [channel]: value }), {});
      S.rule = { speed: value, source: 'channel', label: channel };
    } else {
      await storage.updateLocal(storage.LOCAL.SITE_SPEEDS, (m) => ({ ...m, [C.host]: value }), {});
      S.rule = { speed: value, source: 'site', label: C.host };
    }
    S.manual = false;
    return { ok: true, rule: S.rule };
  };

  /** Removes the saved rule for this channel or site and re-applies. */
  speed.forgetRule = async (scope) => {
    if (scope === 'channel') {
      const channel = C.siteCall('channel', null);
      if (channel) {
        await storage.updateLocal(
          storage.LOCAL.CHANNEL_SPEEDS,
          (m) => {
            const next = { ...m };
            delete next[channel];
            return next;
          },
          {},
        );
      }
    } else {
      await storage.updateLocal(
        storage.LOCAL.SITE_SPEEDS,
        (m) => {
          const next = { ...m };
          delete next[C.host];
          return next;
        },
        {},
      );
    }
    S.manual = false;
    await applyRule();
    return { ok: true, rule: S.rule };
  };

  // ------------------------------------------------------------ lifecycle

  C.listen('activate', () => {
    for (const el of C.media.all()) wire(el);
    applyRule();
  });
  C.listen('media-added', (el) => {
    if (C.active()) wire(el);
  });
  C.listen('deactivate', removePills);
  C.listen('teardown', removePills);
  C.listen('media-removed', (el) => {
    const pill = pills.get(el);
    if (pill) {
      clearTimeout(pill.timer);
      pills.delete(el);
    }
  });
  C.listen('settings-changed', () => {
    refreshAlwaysPills();
    applyRule();
  });
  C.listen('visibility-changed', () => {
    if (C.active() && C.settings.speed.overlay === 'always') refreshAlwaysPills();
  });
  C.listen('hover', (video) => {
    if (C.active() && overlayAllowed()) showPill(video);
  });
  C.listen('navigate', () => {
    if (!C.active()) return;
    if (C.site().name === 'youtube') waitForChannelThenApply();
    else applyRule();
  });
})();
