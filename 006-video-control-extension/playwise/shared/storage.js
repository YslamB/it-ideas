// Playwise: settings schema, defaults, migrations and small pure helpers.
//
// Where data lives:
//   chrome.storage.sync    `settings` (one object, well under the 8 KB item limit)
//   chrome.storage.local   per-site speeds, per-channel speeds, per-site volume,
//                          custom EQ presets, resume positions (can grow large)
//   chrome.storage.session captured tabs, tab audio, media frames (worker only)
//
// Classic script: sets globalThis.PW.storage (see shared/messages.js for why).
(() => {
  'use strict';
  const PW = (globalThis.PW = globalThis.PW || {});

  const SCHEMA_VERSION = 2;
  const SYNC_KEY = 'settings';

  const LOCAL = Object.freeze({
    SITE_SPEEDS: 'siteSpeeds', // { [host]: speed }
    CHANNEL_SPEEDS: 'channelSpeeds', // { [channel]: speed }
    SITE_AUDIO: 'siteAudio', // { [host]: audio }
    EQ_PRESETS: 'eqPresets', // [{ id, name, gains[10] }]
    RESUME: 'resume', // { [key]: { t, d, at, title } }
  });

  const SPEED_MIN = 0.1;
  const SPEED_MAX = 16;
  const VOLUME_MAX = 600;
  const RESUME_LIMIT = 200;
  const RESUME_MIN_DURATION = 180;

  const EQ_BANDS = Object.freeze([32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]);
  const EQ_RANGE = 12;

  const EQ_PRESETS = Object.freeze({
    flat: { name: 'Flat', gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
    bass: { name: 'Bass boost', gains: [7, 6, 5, 3, 1, 0, 0, 0, 0, 0] },
    voice: { name: 'Voice / Podcast', gains: [-6, -4, -2, 0, 2, 4, 4, 3, 1, -1] },
    movie: { name: 'Movie', gains: [4, 3, 1, 0, -1, 1, 2, 2, 2, 1] },
    treble: { name: 'Treble boost', gains: [0, 0, 0, 0, 0, 1, 3, 5, 6, 7] },
    loudness: { name: 'Loudness', gains: [6, 4, 0, 0, -2, 0, -1, -3, 4, 3] },
  });

  /** Key actions. `value` actions take a number (speed or seconds). */
  const ACTIONS = Object.freeze({
    slower: { label: 'Slower' },
    faster: { label: 'Faster' },
    reset: { label: 'Reset to 1×' },
    preferred: { label: 'Preferred speed (toggle)' },
    rewind: { label: 'Rewind', value: 'seconds' },
    advance: { label: 'Forward', value: 'seconds' },
    frameBack: { label: 'Frame back (paused)' },
    frameForward: { label: 'Frame forward (paused)' },
    toggleOverlay: { label: 'Show / hide speed overlay' },
    setSpeed: { label: 'Set speed', value: 'speed' },
    pip: { label: 'Picture-in-Picture' },
    loop: { label: 'Loop' },
    mute: { label: 'Mute' },
    snapshot: { label: 'Snapshot' },
  });

  const DEFAULT_KEYS = Object.freeze([
    { action: 'slower', key: 's', code: 'KeyS' },
    { action: 'faster', key: 'd', code: 'KeyD' },
    { action: 'reset', key: 'r', code: 'KeyR' },
    { action: 'preferred', key: 'g', code: 'KeyG' },
    { action: 'rewind', key: 'z', code: 'KeyZ', value: 10 },
    { action: 'advance', key: 'x', code: 'KeyX', value: 10 },
    { action: 'frameBack', key: ',', code: 'Comma' },
    { action: 'frameForward', key: '.', code: 'Period' },
    { action: 'toggleOverlay', key: 'v', code: 'KeyV' },
  ]);

  /** Keys the player bar uses on a focused video (not remappable). */
  const BAR_KEYS = Object.freeze([' ', 'k', 'arrowleft', 'arrowright', 'arrowup', 'arrowdown', 'm', 'f', 'l']);

  const DEFAULT_SETTINGS = Object.freeze({
    schema: SCHEMA_VERSION,
    speed: {
      defaultSpeed: 1,
      step: 0.1,
      preferred: 1.8,
      rememberChannel: true,
      rememberSite: true,
      adsAtNormal: true,
      overlay: 'auto', // 'auto' (fade after 2 s) | 'always' | 'off'
    },
    keys: DEFAULT_KEYS,
    volume: {
      rememberSite: false,
      altWheel: true,
      wheelStep: 5,
    },
    pip: {
      autoPip: true,
      closeOnReturn: true,
      mediaSessionButtons: true,
    },
    bar: {
      instagram: { feed: true, reels: true, post: true, stories: false },
      sites: [],
      nativeControlsSites: [],
      alwaysVisible: false,
      keepVolume: true,
    },
    badge: true,
    resume: false,
    disabledSites: [],
  });

  const DEFAULT_AUDIO = Object.freeze({
    volume: 100,
    eq: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    preset: 'flat',
    balance: 0,
    mono: false,
    night: false,
  });

  const SUGGESTED_BAR_SITES = Object.freeze(['x.com', 'twitter.com', 'facebook.com', 'tiktok.com', 'threads.net', 'linkedin.com']);

  // ---------------------------------------------------------------- helpers

  const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const clone = (v) => JSON.parse(JSON.stringify(v));

  /** Fills missing keys from `defaults`, drops unknown types, keeps arrays as given. */
  function mergeDefaults(defaults, value) {
    if (Array.isArray(defaults)) return Array.isArray(value) ? clone(value) : clone(defaults);
    if (isPlainObject(defaults)) {
      const out = {};
      const src = isPlainObject(value) ? value : {};
      for (const key of Object.keys(defaults)) out[key] = mergeDefaults(defaults[key], src[key]);
      return out;
    }
    return typeof value === typeof defaults ? value : defaults;
  }

  /**
   * Upgrades any stored settings object to the current schema.
   * @param {object|undefined} raw
   * @returns {object} complete settings
   */
  function migrate(raw) {
    const input = isPlainObject(raw) ? clone(raw) : {};
    // Schema 0 (never shipped) used a flat `speedStep`; keep the branch as the
    // pattern for future migrations.
    if (!input.schema && typeof input.speedStep === 'number') {
      input.speed = { ...(input.speed || {}), step: input.speedStep };
      delete input.speedStep;
    }
    // Schema 2: "Keep my volume and unmute" became the default. Schema 1 saved
    // the old default (off) with every settings change, so turn it on once.
    if ((input.schema || 0) < 2 && isPlainObject(input.bar)) input.bar.keepVolume = true;
    const settings = mergeDefaults(DEFAULT_SETTINGS, input);
    settings.schema = SCHEMA_VERSION;
    settings.keys = sanitizeKeys(settings.keys);
    settings.speed.step = clamp(Number(settings.speed.step) || 0.1, 0.01, 1);
    settings.speed.defaultSpeed = clampSpeed(settings.speed.defaultSpeed);
    settings.speed.preferred = clampSpeed(settings.speed.preferred);
    if (!['auto', 'always', 'off'].includes(settings.speed.overlay)) settings.speed.overlay = 'auto';
    for (const list of ['sites', 'nativeControlsSites']) settings.bar[list] = cleanHostList(settings.bar[list]);
    settings.disabledSites = cleanHostList(settings.disabledSites);
    return settings;
  }

  function sanitizeKeys(keys) {
    if (!Array.isArray(keys)) return clone(DEFAULT_KEYS);
    return keys
      .filter((k) => isPlainObject(k) && ACTIONS[k.action] && typeof k.key === 'string' && k.key)
      .map((k) => {
        const out = { action: k.action, key: k.key.length === 1 ? k.key.toLowerCase() : k.key, code: String(k.code || '') };
        if (ACTIONS[k.action].value) out.value = Number(k.value) || (ACTIONS[k.action].value === 'speed' ? 1 : 10);
        return out;
      });
  }

  function cleanHostList(list) {
    if (!Array.isArray(list)) return [];
    return [...new Set(list.map(normalizeHost).filter(Boolean))];
  }

  /** `https://www.Example.com/x` or `www.example.com` -> `example.com`. */
  function normalizeHost(value) {
    let host = String(value || '').trim().toLowerCase();
    if (!host) return '';
    if (host.includes('/')) {
      try {
        host = new URL(host.includes('://') ? host : `https://${host}`).hostname;
      } catch {
        return '';
      }
    }
    return host.replace(/^www\./, '').replace(/\.$/, '');
  }

  /** True when `host` equals an entry of `list` or is a subdomain of one. */
  function hostMatches(host, list) {
    const h = normalizeHost(host);
    if (!h || !Array.isArray(list)) return false;
    return list.some((entry) => {
      const e = normalizeHost(entry);
      return e && (h === e || h.endsWith(`.${e}`));
    });
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function roundSpeed(speed) {
    return Math.round(speed * 100) / 100;
  }

  function clampSpeed(speed) {
    const n = Number(speed);
    return roundSpeed(clamp(Number.isFinite(n) ? n : 1, SPEED_MIN, SPEED_MAX));
  }

  /** 1.5 -> "1.50×" */
  function formatSpeed(speed) {
    return `${Number(speed).toFixed(2)}×`;
  }

  function sanitizeAudio(audio) {
    const a = mergeDefaults(DEFAULT_AUDIO, audio);
    a.volume = Math.round(clamp(Number(a.volume) || 0, 0, VOLUME_MAX));
    a.eq = EQ_BANDS.map((_, i) => clamp(Number(a.eq[i]) || 0, -EQ_RANGE, EQ_RANGE));
    a.balance = Math.round(clamp(Number(a.balance) || 0, -100, 100));
    a.mono = !!a.mono;
    a.night = !!a.night;
    a.preset = String(a.preset || 'custom');
    return a;
  }

  /** Volume up to 100% with no effects is done on the page; anything else needs tab capture. */
  function needsCapture(audio) {
    const a = sanitizeAudio(audio);
    return a.volume > 100 || a.eq.some((g) => g !== 0) || a.balance !== 0 || a.mono || a.night;
  }

  /**
   * Picks the remembered speed for a page. Priority: channel -> site -> default.
   * @returns {{ speed: number, source: 'channel'|'site'|'default', label: string }}
   */
  function resolveSpeed({ settings, host, channel, siteSpeeds, channelSpeeds }) {
    const s = settings.speed;
    if (s.rememberChannel && channel && channelSpeeds && channelSpeeds[channel] != null) {
      return { speed: clampSpeed(channelSpeeds[channel]), source: 'channel', label: channel };
    }
    const h = normalizeHost(host);
    if (s.rememberSite && h && siteSpeeds) {
      const match = Object.keys(siteSpeeds).find((k) => h === k || h.endsWith(`.${k}`));
      if (match) return { speed: clampSpeed(siteSpeeds[match]), source: 'site', label: match };
    }
    return { speed: clampSpeed(s.defaultSpeed), source: 'default', label: 'default' };
  }

  // ---------------------------------------------------------------- storage

  /** @returns {Promise<object>} complete, migrated settings */
  async function loadSettings() {
    try {
      const data = await chrome.storage.sync.get(SYNC_KEY);
      return migrate(data[SYNC_KEY]);
    } catch {
      return migrate(undefined);
    }
  }

  /** Saves the whole settings object (after migrating it). */
  async function saveSettings(settings) {
    const clean = migrate(settings);
    await chrome.storage.sync.set({ [SYNC_KEY]: clean });
    return clean;
  }

  /** Read-modify-write of settings. `mutator` edits the object in place. */
  async function updateSettings(mutator) {
    const settings = await loadSettings();
    mutator(settings);
    return saveSettings(settings);
  }

  /** @returns {Promise<any>} value of a storage.local key, or `fallback` */
  async function getLocal(key, fallback) {
    try {
      const data = await chrome.storage.local.get(key);
      return data[key] === undefined ? fallback : data[key];
    } catch {
      return fallback;
    }
  }

  /** Read-modify-write of one storage.local key. `mutator` returns the new value. */
  async function updateLocal(key, mutator, fallback) {
    const current = await getLocal(key, fallback);
    const next = mutator(current);
    await chrome.storage.local.set({ [key]: next });
    return next;
  }

  /** Listens for settings changes. Returns an unsubscribe function. */
  function onSettingsChanged(callback) {
    const listener = (changes, area) => {
      if (area === 'sync' && changes[SYNC_KEY]) callback(migrate(changes[SYNC_KEY].newValue));
    };
    chrome.storage.onChanged.addListener(listener);
    return () => chrome.storage.onChanged.removeListener(listener);
  }

  /** Everything the user owns, as one JSON-friendly object. */
  async function exportAll() {
    const settings = await loadSettings();
    const local = await chrome.storage.local.get(Object.values(LOCAL));
    return { app: 'playwise', version: SCHEMA_VERSION, exportedAt: new Date().toISOString(), settings, local };
  }

  /** Replaces all data with an export. Throws on an invalid file. */
  async function importAll(data) {
    if (!isPlainObject(data) || data.app !== 'playwise' || !isPlainObject(data.settings)) {
      throw new Error('This is not a Playwise export file.');
    }
    const settings = migrate(data.settings);
    const local = {};
    const src = isPlainObject(data.local) ? data.local : {};
    if (isPlainObject(src[LOCAL.SITE_SPEEDS])) local[LOCAL.SITE_SPEEDS] = cleanSpeedMap(src[LOCAL.SITE_SPEEDS], true);
    if (isPlainObject(src[LOCAL.CHANNEL_SPEEDS])) local[LOCAL.CHANNEL_SPEEDS] = cleanSpeedMap(src[LOCAL.CHANNEL_SPEEDS], false);
    if (isPlainObject(src[LOCAL.SITE_AUDIO])) {
      local[LOCAL.SITE_AUDIO] = {};
      for (const [host, audio] of Object.entries(src[LOCAL.SITE_AUDIO])) {
        const h = normalizeHost(host);
        if (h) local[LOCAL.SITE_AUDIO][h] = sanitizeAudio(audio);
      }
    }
    if (Array.isArray(src[LOCAL.EQ_PRESETS])) {
      local[LOCAL.EQ_PRESETS] = src[LOCAL.EQ_PRESETS]
        .filter((p) => isPlainObject(p) && typeof p.name === 'string')
        .map((p) => ({ id: String(p.id || newId()), name: p.name.slice(0, 40), gains: sanitizeAudio({ eq: p.gains }).eq }));
    }
    if (isPlainObject(src[LOCAL.RESUME])) local[LOCAL.RESUME] = src[LOCAL.RESUME];
    await chrome.storage.sync.set({ [SYNC_KEY]: settings });
    await chrome.storage.local.clear();
    await chrome.storage.local.set(local);
  }

  function cleanSpeedMap(map, hosts) {
    const out = {};
    for (const [k, v] of Object.entries(map)) {
      const key = hosts ? normalizeHost(k) : String(k).slice(0, 120);
      if (key) out[key] = clampSpeed(v);
    }
    return out;
  }

  /** Back to factory defaults (sync and local). */
  async function resetAll() {
    await chrome.storage.sync.set({ [SYNC_KEY]: migrate(undefined) });
    await chrome.storage.local.clear();
  }

  function newId() {
    return Math.random().toString(36).slice(2, 10);
  }

  PW.storage = Object.freeze({
    SCHEMA_VERSION,
    LOCAL,
    SPEED_MIN,
    SPEED_MAX,
    VOLUME_MAX,
    RESUME_LIMIT,
    RESUME_MIN_DURATION,
    EQ_BANDS,
    EQ_RANGE,
    EQ_PRESETS,
    ACTIONS,
    DEFAULT_KEYS,
    BAR_KEYS,
    DEFAULT_SETTINGS,
    DEFAULT_AUDIO,
    SUGGESTED_BAR_SITES,
    migrate,
    normalizeHost,
    hostMatches,
    clamp,
    clampSpeed,
    roundSpeed,
    formatSpeed,
    sanitizeAudio,
    needsCapture,
    resolveSpeed,
    loadSettings,
    saveSettings,
    updateSettings,
    getLocal,
    updateLocal,
    onSettingsChanged,
    exportAll,
    importAll,
    resetAll,
    newId,
  });
})();
