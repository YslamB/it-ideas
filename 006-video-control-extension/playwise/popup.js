// Playwise popup: speed, volume/EQ and actions for the current tab, plus the
// list of tabs playing audio.
//
// Opening the popup counts as "invoking the extension" on the active tab, so
// the service worker may start tab capture for it (boost / EQ).
(() => {
  'use strict';
  const { MSG, storage } = globalThis.PW;

  const SPEED_CHIPS = [0.5, 1, 1.25, 1.5, 2, 3];
  const SNAP_RANGE = 6; // the volume slider snaps to 100% within ±6
  const MUTE_ICON = 'M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z';
  const VOLUME_ICON = 'M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02z';

  const $ = (id) => document.getElementById(id);

  const state = {
    tab: null,
    host: '',
    restricted: false,
    settings: null,
    frameId: 0,
    info: null,
    audio: storage.sanitizeAudio(),
    lastGoodAudio: storage.sanitizeAudio(),
    captured: false,
    customPresets: [],
  };

  // ------------------------------------------------------------ messaging

  async function send(message) {
    try {
      return await chrome.runtime.sendMessage(message);
    } catch {
      return undefined;
    }
  }

  async function tabMessage(message, frameId = state.frameId) {
    if (!state.tab) return undefined;
    try {
      return await chrome.tabs.sendMessage(state.tab.id, message, frameId === null ? undefined : { frameId });
    } catch {
      return undefined;
    }
  }

  /** Runs a content action in the media frame, with this click as user activation. */
  async function runInPage(fnName) {
    try {
      const [res] = await chrome.scripting.executeScript({
        target: { tabId: state.tab.id, frameIds: [state.frameId] },
        func: (name) => globalThis.__playwise?.[name]?.() ?? { ok: false, error: 'Reload the page to use Playwise here.' },
        args: [fnName],
      });
      return res?.result;
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  }

  // ------------------------------------------------------------ notices

  function showNotice(text, { error = false } = {}) {
    const el = $('notice');
    el.textContent = text;
    el.classList.toggle('error', error);
    el.hidden = !text;
  }

  let noticeTimer = 0;
  function flash(text, error = false) {
    showNotice(text, { error });
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => showNotice(''), 3500);
  }

  // ------------------------------------------------------------ speed

  function renderSpeed() {
    const info = state.info;
    const speed = info.speed;
    $('speedValue').textContent = storage.formatSpeed(speed);
    $('speedSlider').value = String(Math.min(4, speed));
    $('speedSlider').setAttribute('aria-valuetext', storage.formatSpeed(speed));
    for (const chip of $('speedChips').children) chip.setAttribute('aria-pressed', String(Math.abs(Number(chip.dataset.speed) - speed) < 0.001));

    const rule = info.rule || { source: 'default', speed };
    const ruleText = {
      channel: `Using: channel ${rule.label} ${storage.formatSpeed(rule.speed)}`,
      site: `Using: site ${rule.label} ${storage.formatSpeed(rule.speed)}`,
      default: `Using: default ${storage.formatSpeed(rule.speed)}`,
      manual: `Manual ${storage.formatSpeed(speed)} (not saved)`,
    }[rule.source];
    $('speedRule').textContent = ruleText || '';
    $('speedRule').title = ruleText || '';
    $('saveChannel').hidden = !info.channel;
    $('saveChannel').textContent = info.channel ? `Save for ${info.channel}` : 'Save for this channel';
    $('forgetRule').hidden = !(rule.source === 'channel' || rule.source === 'site');
    $('forgetRule').dataset.scope = rule.source;

    const live = !!info.live;
    $('liveNote').hidden = !live;
    for (const id of ['speedDown', 'speedUp', 'speedSlider', 'saveChannel', 'saveSite']) $(id).disabled = live;
    for (const chip of $('speedChips').children) chip.disabled = live;
  }

  let speedInFlight = false;
  let pendingSpeed = null;

  async function setSpeed(value) {
    const speed = storage.clampSpeed(value);
    state.info.speed = speed;
    state.info.rule = { source: 'manual', speed, label: 'manual' };
    renderSpeed();
    pendingSpeed = speed;
    if (speedInFlight) return;
    speedInFlight = true;
    while (pendingSpeed !== null) {
      const next = pendingSpeed;
      pendingSpeed = null;
      // Every frame of the tab gets the new speed.
      await tabMessage({ type: MSG.SET_SPEED, speed: next }, null);
    }
    speedInFlight = false;
    refreshInfo();
  }

  async function refreshInfo() {
    const info = await tabMessage({ type: MSG.GET_MEDIA_INFO });
    if (info?.hasMedia) {
      state.info = info;
      renderSpeed();
      $('loopBtn').setAttribute('aria-pressed', String(!!info.loop));
    }
  }

  async function saveRule(scope) {
    const res = await tabMessage({ type: MSG.SAVE_SPEED_RULE, scope });
    if (res?.ok) {
      flash(scope === 'channel' ? `Saved ${storage.formatSpeed(state.info.speed)} for ${state.info.channel}.` : `Saved ${storage.formatSpeed(state.info.speed)} for ${state.host}.`);
      refreshInfo();
    } else flash(res?.error || 'Could not save.', true);
  }

  async function forgetRule() {
    const scope = $('forgetRule').dataset.scope;
    const res = await tabMessage({ type: MSG.FORGET_SPEED_RULE, scope });
    if (res?.ok) refreshInfo();
  }

  // ------------------------------------------------------------ volume

  function volumeClass(v) {
    return v > 300 ? 'danger' : v > 100 ? 'warn' : '';
  }

  function renderVolume() {
    const a = state.audio;
    $('volumeSlider').value = String(a.volume);
    $('volumeSlider').setAttribute('aria-valuetext', `${a.volume}%`);
    $('volumeSlider').className = volumeClass(a.volume);
    if (document.activeElement !== $('volumeInput')) $('volumeInput').value = String(a.volume);
    $('volumeInput').className = `num ${volumeClass(a.volume)}`.trim();
    const muted = !!state.tab?.mutedInfo?.muted;
    $('muteBtn').setAttribute('aria-pressed', String(muted));
    $('muteBtn').setAttribute('aria-label', muted ? 'Unmute this tab' : 'Mute this tab');
    $('muteBtn').title = muted ? 'Unmute this tab' : 'Mute this tab';
    $('muteIcon').setAttribute('d', muted ? MUTE_ICON : VOLUME_ICON);
    renderEq();
  }

  function setVolumeHint(text, { error = false, action = null } = {}) {
    const hint = $('volumeHint');
    hint.replaceChildren();
    hint.hidden = !text;
    hint.classList.toggle('error', error);
    if (!text) return;
    if (action) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn small primary';
      btn.textContent = text;
      btn.addEventListener('click', action, { once: true });
      hint.append(btn);
    } else hint.textContent = text;
  }

  let audioInFlight = false;
  let audioPending = false;

  /** Sends the current audio settings; coalesces rapid slider moves. */
  async function pushAudio() {
    audioPending = true;
    if (audioInFlight) return;
    audioInFlight = true;
    while (audioPending) {
      audioPending = false;
      const audio = storage.sanitizeAudio(state.audio);
      const res = await send({ type: MSG.SET_TAB_AUDIO, tabId: state.tab.id, audio });
      if (res?.ok) {
        state.lastGoodAudio = res.audio;
        state.captured = res.captured;
        setVolumeHint('');
      } else {
        audioPending = false;
        state.audio = storage.sanitizeAudio(state.lastGoodAudio);
        renderVolume();
        setVolumeHint(res?.error || 'Could not change the volume of this tab.', { error: true });
      }
    }
    audioInFlight = false;
    loadAudioTabs();
  }

  function setVolume(value) {
    let v = Math.round(storage.clamp(Number(value) || 0, 0, storage.VOLUME_MAX));
    if (Math.abs(v - 100) <= SNAP_RANGE && v !== 100) v = 100;
    state.audio.volume = v;
    renderVolume();
    pushAudio();
  }

  async function toggleMute() {
    const muted = !state.tab.mutedInfo?.muted;
    await send({ type: MSG.SET_TAB_MUTED, tabId: state.tab.id, muted });
    state.tab.mutedInfo = { ...(state.tab.mutedInfo || {}), muted };
    renderVolume();
    loadAudioTabs();
  }

  async function offerRememberedVolume() {
    if (!state.settings.volume.rememberSite || !state.host) return;
    const map = await storage.getLocal(storage.LOCAL.SITE_AUDIO, {});
    const saved = map[state.host];
    if (!saved || !storage.needsCapture(saved) || state.captured) return;
    const extra = saved.eq.some((g) => g !== 0) || saved.mono || saved.night || saved.balance ? ' with EQ' : '';
    setVolumeHint(`Click to apply ${saved.volume}%${extra}`, {
      action: () => {
        state.audio = storage.sanitizeAudio(saved);
        renderVolume();
        pushAudio();
      },
    });
  }

  // ------------------------------------------------------------ equalizer

  function buildBands() {
    const wrap = $('bands');
    storage.EQ_BANDS.forEach((freq, i) => {
      const label = freq >= 1000 ? `${freq / 1000}k` : String(freq);
      const band = document.createElement('div');
      band.className = 'band';
      const out = document.createElement('output');
      const input = document.createElement('input');
      input.type = 'range';
      input.min = String(-storage.EQ_RANGE);
      input.max = String(storage.EQ_RANGE);
      input.step = '1';
      input.value = '0';
      input.dataset.index = String(i);
      input.setAttribute('aria-label', `${label} Hz`);
      const name = document.createElement('span');
      name.textContent = label;
      band.append(out, input, name);
      wrap.append(band);
      input.addEventListener('input', () => {
        state.audio.eq[i] = Number(input.value);
        state.audio.preset = 'custom';
        renderEq();
        pushAudio();
      });
    });
  }

  function renderPresetOptions() {
    const select = $('eqPreset');
    select.replaceChildren();
    const add = (value, text) => {
      const o = document.createElement('option');
      o.value = value;
      o.textContent = text;
      select.append(o);
    };
    for (const [key, p] of Object.entries(storage.EQ_PRESETS)) add(key, p.name);
    if (state.customPresets.length) {
      const group = document.createElement('optgroup');
      group.label = 'My presets';
      for (const p of state.customPresets) {
        const o = document.createElement('option');
        o.value = `u:${p.id}`;
        o.textContent = p.name;
        group.append(o);
      }
      select.append(group);
    }
    add('custom', 'Custom');
  }

  function presetGains(value) {
    if (value.startsWith('u:')) return state.customPresets.find((p) => `u:${p.id}` === value)?.gains;
    return storage.EQ_PRESETS[value]?.gains;
  }

  function renderEq() {
    const a = state.audio;
    for (const input of $('bands').querySelectorAll('input')) {
      const i = Number(input.dataset.index);
      input.value = String(a.eq[i]);
      const text = `${a.eq[i] > 0 ? '+' : ''}${a.eq[i]}`;
      input.previousElementSibling.textContent = text;
      input.setAttribute('aria-valuetext', `${text} dB`);
    }
    const select = $('eqPreset');
    const known = [...select.options].some((o) => o.value === a.preset);
    select.value = known ? a.preset : 'custom';
    $('mono').checked = a.mono;
    $('night').checked = a.night;
    $('balance').value = String(a.balance);
    const b = a.balance;
    const text = b === 0 ? 'Center' : b < 0 ? `L ${-b}%` : `R ${b}%`;
    $('balanceValue').textContent = text;
    $('balance').setAttribute('aria-valuetext', text);
  }

  async function savePreset(name) {
    const preset = { id: storage.newId(), name: name.trim().slice(0, 40), gains: state.audio.eq.slice() };
    state.customPresets = await storage.updateLocal(storage.LOCAL.EQ_PRESETS, (list) => [...(Array.isArray(list) ? list : []), preset], []);
    renderPresetOptions();
    state.audio.preset = `u:${preset.id}`;
    renderEq();
    pushAudio();
  }

  // ------------------------------------------------------------ audio tabs

  function faviconUrl(pageUrl) {
    const url = new URL(chrome.runtime.getURL('/_favicon/'));
    url.searchParams.set('pageUrl', pageUrl);
    url.searchParams.set('size', '32');
    return url.toString();
  }

  async function loadAudioTabs() {
    const tabs = (await send({ type: MSG.GET_AUDIO_TABS })) || [];
    const list = $('audioTabs');
    list.replaceChildren();
    $('noAudioTabs').hidden = tabs.length > 0;
    for (const t of tabs) list.append(audioTabRow(t));
  }

  function audioTabRow(t) {
    const li = document.createElement('li');
    li.className = 'tab-row';

    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'tab-main';
    const title = t.title || t.url || 'Tab';
    main.setAttribute('aria-label', `Switch to tab: ${title}`);
    main.title = title;
    if (/^https?:/.test(t.url)) {
      const img = document.createElement('img');
      img.alt = '';
      img.src = faviconUrl(t.url);
      main.append(img);
    } else {
      const fav = document.createElement('span');
      fav.className = 'fav';
      fav.textContent = (title[0] || '?').toUpperCase();
      main.append(fav);
    }
    const name = document.createElement('span');
    name.className = 'tab-title';
    name.textContent = t.id === state.tab?.id ? `${title} (this tab)` : title;
    const vol = document.createElement('span');
    vol.className = `tab-vol ${volumeClass(t.audio.volume)}`.trim();
    vol.textContent = `${t.audio.volume}%`;
    main.append(name, vol);
    main.addEventListener('click', async () => {
      try {
        await chrome.tabs.update(t.id, { active: true });
        await chrome.windows.update(t.windowId, { focused: true });
      } catch {
        // Tab closed.
      }
      window.close();
    });

    const slider = document.createElement('input');
    slider.type = 'range';
    slider.min = '0';
    slider.max = String(storage.VOLUME_MAX);
    slider.step = '5';
    slider.value = String(t.audio.volume);
    slider.setAttribute('aria-label', `Volume of ${title}`);
    slider.setAttribute('aria-valuetext', `${t.audio.volume}%`);

    let error = null;
    const apply = async () => {
      let v = Number(slider.value);
      if (Math.abs(v - 100) <= SNAP_RANGE) v = 100;
      vol.textContent = `${v}%`;
      vol.className = `tab-vol ${volumeClass(v)}`.trim();
      slider.setAttribute('aria-valuetext', `${v}%`);
      const res = await send({ type: MSG.SET_TAB_AUDIO, tabId: t.id, audio: { ...t.audio, volume: v } });
      error?.remove();
      error = null;
      if (res?.ok) {
        t.audio = res.audio;
        if (t.id === state.tab?.id) {
          state.audio = storage.sanitizeAudio(res.audio);
          state.lastGoodAudio = res.audio;
          renderVolume();
        }
      } else {
        slider.value = String(t.audio.volume);
        vol.textContent = `${t.audio.volume}%`;
        error = document.createElement('p');
        error.className = 'tab-error';
        error.textContent = res?.error || 'Could not change this tab.';
        li.append(error);
      }
    };
    slider.addEventListener('change', apply);
    slider.addEventListener('input', () => {
      vol.textContent = `${slider.value}%`;
    });

    const mute = document.createElement('button');
    mute.type = 'button';
    mute.className = 'icon-btn';
    mute.setAttribute('aria-pressed', String(t.muted));
    mute.setAttribute('aria-label', t.muted ? `Unmute ${title}` : `Mute ${title}`);
    mute.title = t.muted ? 'Unmute' : 'Mute';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', t.muted ? MUTE_ICON : VOLUME_ICON);
    svg.append(path);
    mute.append(svg);
    mute.addEventListener('click', async () => {
      await send({ type: MSG.SET_TAB_MUTED, tabId: t.id, muted: !t.muted });
      if (t.id === state.tab?.id) state.tab.mutedInfo = { muted: !t.muted };
      renderVolume();
      loadAudioTabs();
    });

    li.append(main, slider, mute);
    return li;
  }

  // ------------------------------------------------------------ site switch

  async function setSiteEnabled(enabled) {
    await storage.updateSettings((s) => {
      const list = s.disabledSites.filter((h) => h !== state.host);
      if (!enabled) list.push(state.host);
      s.disabledSites = list;
    });
    if (!enabled) await send({ type: MSG.RESET_TAB_AUDIO, tabId: state.tab.id });
    // Content scripts react to the storage change; give them a moment.
    setTimeout(() => location.reload(), 250);
  }

  // ------------------------------------------------------------ wiring

  function wire() {
    $('logo').addEventListener('error', () => {
      $('logo').hidden = true;
    });
    $('openOptions').addEventListener('click', () => chrome.runtime.openOptionsPage());
    $('siteEnabled').addEventListener('change', (e) => setSiteEnabled(e.target.checked));

    for (const s of SPEED_CHIPS) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip';
      chip.dataset.speed = String(s);
      chip.textContent = `${s}×`;
      chip.setAttribute('aria-pressed', 'false');
      chip.addEventListener('click', () => setSpeed(s));
      $('speedChips').append(chip);
    }
    $('speedSlider').addEventListener('input', (e) => setSpeed(Number(e.target.value)));
    $('speedDown').addEventListener('click', () => setSpeed(state.info.speed - state.settings.speed.step));
    $('speedUp').addEventListener('click', () => setSpeed(state.info.speed + state.settings.speed.step));
    $('saveChannel').addEventListener('click', () => saveRule('channel'));
    $('saveSite').addEventListener('click', () => saveRule('site'));
    $('forgetRule').addEventListener('click', forgetRule);

    $('volumeSlider').addEventListener('input', (e) => setVolume(e.target.value));
    $('volumeInput').addEventListener('change', (e) => setVolume(e.target.value));
    $('volumeInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') setVolume(e.target.value);
    });
    $('muteBtn').addEventListener('click', toggleMute);

    buildBands();
    $('eqPreset').addEventListener('change', (e) => {
      const gains = presetGains(e.target.value);
      if (!gains) return;
      state.audio.eq = gains.slice();
      state.audio.preset = e.target.value;
      renderEq();
      pushAudio();
    });
    $('eqReset').addEventListener('click', () => {
      state.audio.eq = storage.EQ_PRESETS.flat.gains.slice();
      state.audio.preset = 'flat';
      renderEq();
      pushAudio();
    });
    $('eqSaveOpen').addEventListener('click', () => {
      $('eqSaveForm').hidden = false;
      $('eqName').focus();
    });
    $('eqSaveCancel').addEventListener('click', () => {
      $('eqSaveForm').hidden = true;
    });
    $('eqSaveForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = $('eqName').value.trim();
      if (!name) return;
      await savePreset(name);
      $('eqName').value = '';
      $('eqSaveForm').hidden = true;
      flash(`Saved preset “${name}”.`);
    });
    $('mono').addEventListener('change', (e) => {
      state.audio.mono = e.target.checked;
      pushAudio();
    });
    $('night').addEventListener('change', (e) => {
      state.audio.night = e.target.checked;
      pushAudio();
    });
    $('balance').addEventListener('input', (e) => {
      let b = Number(e.target.value);
      if (Math.abs(b) <= 4) b = 0; // snap to center
      state.audio.balance = b;
      renderEq();
      pushAudio();
    });

    $('pipBtn').addEventListener('click', async () => {
      const res = await runInPage('togglePip');
      if (!res?.ok) flash(res?.error || 'Picture-in-Picture failed.', true);
    });
    $('snapBtn').addEventListener('click', async () => {
      const res = await runInPage('takeSnapshot');
      if (res?.ok) flash('Snapshot saved to your downloads.');
      else flash(res?.error || 'Snapshot failed.', true);
    });
    $('loopBtn').addEventListener('click', async () => {
      const res = await tabMessage({ type: MSG.TOGGLE_LOOP });
      if (res?.ok) $('loopBtn').setAttribute('aria-pressed', String(res.loop));
    });
  }

  // ------------------------------------------------------------ init

  async function init() {
    wire();
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    state.tab = tab || null;
    state.settings = await storage.loadSettings();
    state.customPresets = await storage.getLocal(storage.LOCAL.EQ_PRESETS, []);
    renderPresetOptions();
    loadAudioTabs();

    const url = tab?.url || '';
    state.restricted = !/^(https?|file):/.test(url);
    try {
      state.host = url ? storage.normalizeHost(new URL(url).hostname) : '';
    } catch {
      state.host = '';
    }
    $('host').textContent = state.host || (url.startsWith('file:') ? 'Local file' : 'This page');

    if (!tab || state.restricted) {
      $('siteSwitch').hidden = true;
      $('emptyState').hidden = false;
      $('emptyTitle').textContent = 'Not available here';
      $('emptyText').textContent = 'Chrome doesn’t let extensions work on this page.';
      return;
    }

    const enabled = !storage.hostMatches(state.host, state.settings.disabledSites);
    $('siteEnabled').checked = enabled;
    $('siteSwitch').hidden = !state.host;
    if (!enabled) {
      $('emptyState').hidden = false;
      $('emptyTitle').textContent = 'Off on this site';
      $('emptyText').textContent = `Playwise is turned off on ${state.host}. Use the switch above to turn it back on.`;
      return;
    }

    const tabState = (await send({ type: MSG.GET_TAB_STATE, tabId: tab.id })) || {};
    state.frameId = tabState.bestFrameId ?? 0;
    state.captured = !!tabState.captured;
    state.audio = storage.sanitizeAudio(tabState.audio);
    state.lastGoodAudio = storage.sanitizeAudio(tabState.audio);

    const info = await tabMessage({ type: MSG.GET_MEDIA_INFO });
    state.info = info?.hasMedia ? info : null;

    const showSpeed = !!state.info;
    const showVolume = showSpeed || tab.audible || state.captured || state.audio.volume !== 100;
    $('tabCard').hidden = !(showSpeed || showVolume);
    $('speedSection').hidden = !showSpeed;
    $('actions').hidden = !(showSpeed && state.info.isVideo);
    $('volumeSection').hidden = !showVolume;
    $('emptyState').hidden = showSpeed || showVolume;
    if (!info) $('emptyText').textContent = 'Playwise wakes up when a page has video or audio. If this page has one, reload it.';

    if (showSpeed) {
      renderSpeed();
      $('loopBtn').setAttribute('aria-pressed', String(!!state.info.loop));
      if (!state.info.canSeek) $('snapBtn').title = 'Snapshots still work; seeking is off on this site.';
    }
    if (showVolume) {
      renderVolume();
      if (state.audio.eq.some((g) => g !== 0) || state.audio.mono || state.audio.night || state.audio.balance) $('eq').open = true;
      offerRememberedVolume();
    }
  }

  init().catch(() => showNotice('Something went wrong. Close and reopen Playwise.', { error: true }));
})();
