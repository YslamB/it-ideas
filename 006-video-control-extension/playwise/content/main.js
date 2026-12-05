// Playwise content script: startup, settings, keyboard dispatch, message
// router, state reports to the service worker and the bridge to
// content/main-world.js. Loaded last.
//
// Nothing starts until this frame has media: settings are read and features
// are switched on only after the first <video>/<audio> is found.
(() => {
  'use strict';
  const C = globalThis.__playwise;
  if (!C) return;
  const { MSG, EVT, storage } = C.PW;

  let started = false;
  let lastContextMedia = null;
  C.autoPipSupported = null;

  // --------------------------------------------------------------- startup

  async function start() {
    if (started || C.dead) return;
    started = true;
    C.settings = await storage.loadSettings();
    if (C.dead) return;
    C.enabled = !storage.hostMatches(C.host, C.settings.disabledSites);
    C.ready = true;
    const unsubscribe = storage.onSettingsChanged(onSettings);
    C.onTeardown(() => {
      try {
        unsubscribe();
      } catch {
        // Extension context already gone.
      }
    });

    const siteNav = C.site().onNavigate;
    if (typeof siteNav === 'function') {
      try {
        siteNav.call(C.site(), () => C.emit('navigate'));
      } catch (err) {
        C.warn('onNavigate', err);
        C.onUrlChange(() => C.emit('navigate'));
      }
    } else {
      C.onUrlChange(() => C.emit('navigate'));
    }

    if (C.enabled) activate();
    else report();
  }

  function activate() {
    C.media.startHoverTracking();
    C.emit('activate');
    sendConfig();
    report();
  }

  function deactivate() {
    C.emit('deactivate');
    sendConfig();
    report();
  }

  function onSettings(settings) {
    const wasEnabled = C.enabled;
    C.settings = settings;
    C.enabled = !storage.hostMatches(C.host, settings.disabledSites);
    if (C.enabled && !wasEnabled) activate();
    else if (!C.enabled && wasEnabled) deactivate();
    else if (C.enabled) {
      C.emit('settings-changed', settings);
      sendConfig();
    }
  }

  // ---------------------------------------------------------------- keyboard

  function onKeyDown(e) {
    if (!C.active() || e.isComposing) return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    if (!C.media.count() || C.isEditableEvent(e)) return;
    let used = false;
    try {
      used = C.speed.handleKey(e) || C.bar.handleKey(e);
    } catch (err) {
      C.warn('key', err);
    }
    if (used) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }

  // ------------------------------------------------------- service worker

  let lastReport = '';
  const report = C.debounce(() => {
    if (!C.ready || C.dead) return;
    const all = C.media.all();
    let area = 0;
    for (const el of all) {
      if (!C.isVideo(el)) continue;
      const r = el.getBoundingClientRect();
      area = Math.max(area, Math.round(r.width * r.height * C.media.ratio(el)));
    }
    const state = {
      type: MSG.MEDIA_STATE,
      count: all.length,
      playing: all.some(C.media.isPlaying),
      hasVideo: all.some(C.isVideo),
      area,
      interactedAt: C.media.interactedAt(),
      speed: C.enabled ? C.speed.get() : 1,
      enabled: C.enabled,
    };
    const key = JSON.stringify(state);
    if (key === lastReport) return;
    lastReport = key;
    C.send(state);
  }, 300);

  // ------------------------------------------------- main-world bridge

  function sendConfig() {
    if (!C.isTop || !C.settings) return;
    const s = C.settings;
    const active = C.active();
    const config = {
      autoPip: active && s.pip.autoPip,
      closeOnReturn: s.pip.closeOnReturn,
      sessionButtons: active && s.pip.mediaSessionButtons && !C.site().ownsMediaSession,
      canSeek: C.siteCall('canSeek', true, null) !== false,
    };
    document.dispatchEvent(new CustomEvent(EVT.CONFIG, { detail: JSON.stringify(config) }));
  }

  function tellMainWorldActive(el) {
    if (!C.isTop || !C.isVideo(el)) return;
    // Dispatched on the element so the main world gets the element itself
    // (composed: also from inside open shadow roots).
    el.dispatchEvent(new CustomEvent(EVT.ACTIVE, { bubbles: true, composed: true }));
  }

  // ---------------------------------------------------- public actions
  // Called through chrome.scripting.executeScript (popup, Alt+P, context
  // menu) so the user's click counts as activation for PiP.

  function blocked() {
    if (!C.ready) return { ok: false, error: 'No media on this page yet.' };
    if (!C.enabled) return { ok: false, error: 'Playwise is turned off on this site.' };
    return null;
  }

  C.togglePip = () => blocked() || C.pip.toggle(C.media.active());
  C.takeSnapshot = () => blocked() || C.snapshot.take(C.media.active());
  C.contextAction = (action, value) => {
    const stop = blocked();
    if (stop) return stop;
    const el = lastContextMedia?.isConnected ? lastContextMedia : C.media.active();
    if (!el) return { ok: false, error: 'No media found.' };
    switch (action) {
      case 'pip':
        return C.pip.toggle(el);
      case 'snapshot':
        return C.snapshot.take(el);
      case 'loop':
        C.speed.runAction({ action: 'loop' }, el);
        return { ok: true, loop: el.loop };
      case 'speed':
        C.speed.set(value, { user: true, target: el });
        return { ok: true };
      default:
        return { ok: false, error: 'Unknown action.' };
    }
  };

  // ---------------------------------------------------------- messages

  const handlers = {
    [MSG.GET_MEDIA_INFO]() {
      const el = C.ready ? C.media.active() : null;
      if (!el) return { hasMedia: false, ready: C.ready, enabled: C.enabled };
      const info = C.speed.info();
      return {
        hasMedia: true,
        ready: true,
        enabled: C.enabled,
        isVideo: C.isVideo(el),
        count: C.media.count(),
        speed: info.speed,
        rule: info.rule,
        channel: info.channel,
        live: !!C.siteCall('isLive', false, el),
        canSeek: C.siteCall('canSeek', true, el) !== false,
        loop: el.loop,
        paused: el.paused,
        pip: !!document.pictureInPictureElement,
        site: C.site().name,
        host: C.host,
        autoPipSupported: C.autoPipSupported,
      };
    },
    [MSG.SET_SPEED](msg) {
      if (!C.active() || !C.media.count()) return { ok: false };
      C.speed.set(msg.speed, { user: true });
      return { ok: true, speed: C.speed.get() };
    },
    [MSG.SAVE_SPEED_RULE](msg) {
      return C.active() ? C.speed.saveRule(msg.scope) : { ok: false, error: 'Playwise is off here.' };
    },
    [MSG.FORGET_SPEED_RULE](msg) {
      return C.active() ? C.speed.forgetRule(msg.scope) : { ok: false, error: 'Playwise is off here.' };
    },
    [MSG.SET_ELEMENT_VOLUME](msg) {
      if (C.ready && !C.enabled) return { ok: false };
      C.volume.setLevel(msg.volume);
      return { ok: true };
    },
    [MSG.TOGGLE_LOOP]() {
      const el = C.active() ? C.media.active() : null;
      if (!el) return { ok: false };
      C.speed.runAction({ action: 'loop' }, el);
      return { ok: true, loop: el.loop };
    },
    [MSG.FIND_FRAME_OFFSET](msg) {
      return C.isTop ? C.snapshot.findFrameOffset(msg.url) : undefined;
    },
    [MSG.DOWNLOAD_FILE](msg) {
      if (!C.isTop) return undefined;
      C.snapshot.download(msg.dataUrl, msg.filename);
      return { ok: true };
    },
    [MSG.SET_HIDDEN](msg) {
      C.anchor.setAllHidden(!!msg.hidden);
      return { ok: true };
    },
  };

  function onMessage(msg, _sender, sendResponse) {
    if (!msg || typeof msg.type !== 'string' || msg.target || !handlers[msg.type]) return false;
    if (!C.alive()) return false;
    Promise.resolve()
      .then(() => handlers[msg.type](msg))
      .then(sendResponse, (err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }

  // ------------------------------------------------------------ wiring

  chrome.runtime.onMessage.addListener(onMessage);
  C.onTeardown(() => {
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
    } catch {
      // Context invalidated.
    }
  });

  C.on(window, 'keydown', onKeyDown, true);
  C.on(
    window,
    'contextmenu',
    (e) => {
      if (!C.media.count()) return;
      lastContextMedia = e.target instanceof HTMLMediaElement ? e.target : C.media.at(e.clientX, e.clientY);
    },
    true,
  );
  if (C.isTop) {
    C.on(document, EVT.STATUS, (e) => {
      try {
        const status = JSON.parse(e.detail);
        if (typeof status.autoPipSupported === 'boolean') C.autoPipSupported = status.autoPipSupported;
      } catch {
        // Not ours.
      }
    });
  }

  C.listen('media-added', (el) => {
    el.addEventListener('play', report);
    el.addEventListener('pause', report);
  });
  C.listen('media-changed', () => {
    report();
    if (C.isTop) document.dispatchEvent(new CustomEvent(EVT.MEDIA));
  });
  C.listen('active-changed', (el) => {
    report();
    tellMainWorldActive(el);
  });
  C.listen('speed-changed', report);
  C.listen('visibility-changed', report);
  C.listen('navigate', () => {
    sendConfig();
    report();
  });

  C.listen('first-media', start);
  if (C.media.count()) start();
})();
