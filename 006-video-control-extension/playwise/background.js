// Playwise: service worker.
//
// Jobs: message router, tab-capture handoff to the offscreen document,
// toolbar badge, keyboard commands, context menu, and cleanup when tabs close
// or navigate. The worker can be stopped at any moment, so everything it
// needs later is in chrome.storage.session:
//   audio    { [tabId]: audio settings }       (volume, EQ, effects)
//   captured [tabId, …]                        (tabs with a live capture)
//   frames   { [tabId]: { [frameId]: state } } (frames that have media)

importScripts('shared/messages.js', 'shared/storage.js');

const { MSG, TARGET, storage } = self.PW;

const OFFSCREEN_URL = 'offscreen.html';
const CONTENT_FILES = [
  'shared/messages.js',
  'shared/storage.js',
  'content/core.js',
  'content/sites/youtube.js',
  'content/sites/instagram.js',
  'content/sites/netflix.js',
  'content/media-finder.js',
  'content/anchor.js',
  'content/speed.js',
  'content/player-bar.js',
  'content/pip.js',
  'content/volume.js',
  'content/snapshot.js',
  'content/resume.js',
  'content/main.js',
];
const MENU_SPEEDS = [0.5, 1, 1.5, 2, 3];
const COMMAND_VOLUME_STEP = 25;
const ICON_SIZES = [16, 32, 48, 128];

// ------------------------------------------------------------ session state

let stateQueue = Promise.resolve();

/**
 * Serialised read-modify-write of session state. `fn` gets
 * { audio, captured, frames } and may mutate it.
 */
function withState(fn) {
  const run = stateQueue.then(async () => {
    const s = await chrome.storage.session.get(['audio', 'captured', 'frames']);
    const state = { audio: s.audio || {}, captured: s.captured || [], frames: s.frames || {} };
    const result = await fn(state);
    await chrome.storage.session.set(state);
    return result;
  });
  stateQueue = run.catch(() => {});
  return run;
}

async function readState() {
  await stateQueue;
  const s = await chrome.storage.session.get(['audio', 'captured', 'frames']);
  return { audio: s.audio || {}, captured: s.captured || [], frames: s.frames || {} };
}

// Per-tab lock so two quick slider moves can't start two captures.
const tabLocks = new Map();
function withTabLock(tabId, fn) {
  const prev = tabLocks.get(tabId) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  tabLocks.set(tabId, tail);
  tail.then(() => {
    if (tabLocks.get(tabId) === tail) tabLocks.delete(tabId);
  });
  return run;
}

// -------------------------------------------------------------- offscreen

let creatingOffscreen = null;

async function hasOffscreen() {
  try {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
    });
    return contexts.length > 0;
  } catch {
    return false;
  }
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_URL,
        reasons: ['USER_MEDIA'],
        justification: 'Plays captured tab audio through the volume boost, equalizer and limiter.',
      })
      .catch((err) => {
        // Another call may have created it in the meantime.
        if (!String(err?.message).includes('single offscreen')) throw err;
      })
      .finally(() => {
        creatingOffscreen = null;
      });
  }
  await creatingOffscreen;
}

async function closeOffscreenIfIdle() {
  const { captured } = await readState();
  if (captured.length || !(await hasOffscreen())) return;
  try {
    await chrome.offscreen.closeDocument();
  } catch {
    // Already closed.
  }
}

/** Sends to the offscreen document, retrying while it finishes loading. */
async function sendOffscreen(message) {
  let lastErr;
  for (let i = 0; i < 5; i++) {
    try {
      return await chrome.runtime.sendMessage({ ...message, target: TARGET.OFFSCREEN });
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 60 * (i + 1)));
    }
  }
  throw lastErr;
}

/** On worker start, trust the offscreen document over session storage. */
async function reconcileCaptures() {
  let live = [];
  if (await hasOffscreen()) {
    try {
      live = (await sendOffscreen({ type: MSG.OFFSCREEN_LIST }))?.tabIds || [];
    } catch {
      live = [];
    }
  }
  await withState((s) => {
    s.captured = live;
  });
  if (!live.length) await closeOffscreenIfIdle();
}

const ready = reconcileCaptures().catch(() => {});

// ------------------------------------------------------------ tab audio

class UserError extends Error {}

async function sendToTab(tabId, message, frameId) {
  try {
    return await chrome.tabs.sendMessage(tabId, message, frameId === undefined ? undefined : { frameId });
  } catch {
    return undefined;
  }
}

async function startCapture(tabId, audio) {
  let streamId;
  try {
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  } catch (err) {
    const text = String(err?.message || err);
    if (text.includes('active stream')) {
      // A capture exists that we lost track of; adopt it if the offscreen
      // document has it.
      await reconcileCaptures();
      const { captured } = await readState();
      if (captured.includes(tabId)) {
        await sendOffscreen({ type: MSG.OFFSCREEN_UPDATE, tabId, audio });
        return;
      }
    }
    throw new UserError('Open Playwise from that tab (click the toolbar icon there) to boost above 100% or use the equalizer.');
  }
  await ensureOffscreen();
  const res = await sendOffscreen({ type: MSG.OFFSCREEN_START, tabId, streamId, audio });
  if (!res?.ok) throw new UserError(res?.error || 'Could not capture the tab audio.');
  await withState((s) => {
    if (!s.captured.includes(tabId)) s.captured.push(tabId);
  });
  // The graph now does the volume; stop changing the page's media volume.
  await sendToTab(tabId, { type: MSG.SET_ELEMENT_VOLUME, volume: null });
}

async function stopCapture(tabId) {
  const { captured } = await readState();
  if (!captured.includes(tabId)) return;
  try {
    await sendOffscreen({ type: MSG.OFFSCREEN_STOP, tabId });
  } catch {
    // Offscreen already gone.
  }
  await withState((s) => {
    s.captured = s.captured.filter((id) => id !== tabId);
  });
  await closeOffscreenIfIdle();
}

/**
 * Applies volume/EQ/effects to a tab. Volume ≤ 100% with no effects uses the
 * page's media elements; anything else uses tab capture.
 * @returns {Promise<{ok: boolean, audio?: object, captured?: boolean, error?: string}>}
 */
function setTabAudio(tabId, rawAudio, { remember = true } = {}) {
  return withTabLock(tabId, async () => {
    await ready;
    const audio = storage.sanitizeAudio(rawAudio);
    const { captured } = await readState();
    const isCaptured = captured.includes(tabId);
    try {
      if (storage.needsCapture(audio)) {
        if (isCaptured) await sendOffscreen({ type: MSG.OFFSCREEN_UPDATE, tabId, audio });
        else await startCapture(tabId, audio);
      } else {
        if (isCaptured) await stopCapture(tabId);
        await sendToTab(tabId, { type: MSG.SET_ELEMENT_VOLUME, volume: audio.volume === 100 ? null : audio.volume / 100 });
      }
    } catch (err) {
      return { ok: false, error: err instanceof UserError ? err.message : 'Could not change the volume of this tab.' };
    }
    await withState((s) => {
      if (audio.volume === 100 && !storage.needsCapture(audio)) delete s.audio[tabId];
      else s.audio[tabId] = audio;
    });
    if (remember) await rememberSiteAudio(tabId, audio);
    await updateBadge(tabId);
    const after = await readState();
    return { ok: true, audio, captured: after.captured.includes(tabId) };
  });
}

async function rememberSiteAudio(tabId, audio) {
  const settings = await storage.loadSettings();
  if (!settings.volume.rememberSite) return;
  let host = '';
  try {
    const tab = await chrome.tabs.get(tabId);
    host = tab.url ? storage.normalizeHost(new URL(tab.url).hostname) : '';
  } catch {
    return;
  }
  if (!host) return;
  await storage.updateLocal(
    storage.LOCAL.SITE_AUDIO,
    (map) => {
      const next = { ...map };
      if (audio.volume === 100 && !storage.needsCapture(audio)) delete next[host];
      else next[host] = audio;
      return next;
    },
    {},
  );
}

async function releaseTab(tabId) {
  await stopCapture(tabId);
  await withState((s) => {
    delete s.audio[tabId];
    delete s.frames[tabId];
  });
}

// ------------------------------------------------------------ frames

function bestFrameId(frames) {
  const entries = Object.entries(frames || {});
  if (!entries.length) return null;
  entries.sort(([, a], [, b]) => b.interactedAt - a.interactedAt || Number(b.playing) - Number(a.playing) || Number(b.hasVideo) - Number(a.hasVideo) || b.area - a.area);
  return Number(entries[0][0]);
}

// ------------------------------------------------------------ badge

function formatBadgeSpeed(speed) {
  return String(Number(speed.toFixed(2))).replace(/^0\./, '.');
}

async function updateBadge(tabId) {
  try {
    const settings = await storage.loadSettings();
    const { frames, audio } = await readState();
    let text = '';
    let color = '#4c6ef5';
    if (settings.badge) {
      const tabFrames = frames[tabId] || {};
      const best = bestFrameId(tabFrames);
      const speed = best === null ? 1 : tabFrames[best]?.speed ?? 1;
      const volume = audio[tabId]?.volume ?? 100;
      if (Math.abs(speed - 1) > 0.001) text = formatBadgeSpeed(speed);
      else if (volume !== 100) {
        text = String(volume);
        color = volume > 300 ? '#e03131' : volume > 100 ? '#e8590c' : '#495057';
      }
    }
    await chrome.action.setBadgeText({ tabId, text });
    if (text) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color });
      await chrome.action.setBadgeTextColor?.({ tabId, color: '#ffffff' });
    }
  } catch {
    // The tab is gone.
  }
}

async function refreshAllBadges() {
  const { frames, audio } = await readState();
  const ids = new Set([...Object.keys(frames), ...Object.keys(audio)].map(Number));
  await Promise.all([...ids].map(updateBadge));
}

// ------------------------------------------------------------ icon

/** Uses the PNG icons if present, else draws one (the extension works without them). */
async function setToolbarIcon() {
  const path = {};
  for (const size of ICON_SIZES) path[size] = `icons/icon${size}.png`;
  try {
    await chrome.action.setIcon({ path });
  } catch {
    try {
      const imageData = {};
      for (const size of [16, 32]) imageData[size] = drawIcon(size);
      await chrome.action.setIcon({ imageData });
    } catch {
      // Default puzzle icon.
    }
  }
}

function drawIcon(size) {
  const canvas = new OffscreenCanvas(size, size);
  const ctx = canvas.getContext('2d');
  const r = size * 0.22;
  ctx.fillStyle = '#4c6ef5';
  ctx.beginPath();
  ctx.roundRect(0, 0, size, size, r);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.moveTo(size * 0.36, size * 0.26);
  ctx.lineTo(size * 0.76, size * 0.5);
  ctx.lineTo(size * 0.36, size * 0.74);
  ctx.closePath();
  ctx.fill();
  return ctx.getImageData(0, 0, size, size);
}

// ------------------------------------------------------------ snapshot

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}

function dataUrlToBlob(dataUrl) {
  const [head, body] = dataUrl.split(',');
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: head.slice(5).split(';')[0] || 'image/png' });
}

/** Crops a screenshot of the visible tab to the video and saves it via the top frame. */
async function snapshotFromScreen(msg, sender) {
  const tab = sender.tab;
  if (!tab) return { ok: false, error: 'No tab.' };
  let offset = { x: 0, y: 0, viewportWidth: msg.viewportWidth };
  const top = await sendToTab(tab.id, { type: MSG.FIND_FRAME_OFFSET, url: msg.frameUrl }, 0);
  if (top) offset.viewportWidth = top.viewportWidth || offset.viewportWidth;
  if (sender.frameId !== 0) {
    if (!top?.found) return { ok: false, error: 'Could not locate the video frame for the screenshot.' };
    offset = { x: top.x, y: top.y, viewportWidth: top.viewportWidth };
  }
  let dataUrl;
  try {
    dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  } catch {
    return { ok: false, error: 'Chrome did not allow a screenshot of this tab.' };
  }
  const bitmap = await createImageBitmap(dataUrlToBlob(dataUrl));
  const scale = offset.viewportWidth ? bitmap.width / offset.viewportWidth : msg.dpr || 1;
  const sx = Math.max(0, Math.round((offset.x + msg.rect.x) * scale));
  const sy = Math.max(0, Math.round((offset.y + msg.rect.y) * scale));
  const sw = Math.min(bitmap.width - sx, Math.round(msg.rect.width * scale));
  const sh = Math.min(bitmap.height - sy, Math.round(msg.rect.height * scale));
  if (sw <= 0 || sh <= 0) return { ok: false, error: 'The video is not visible.' };
  const canvas = new OffscreenCanvas(sw, sh);
  canvas.getContext('2d').drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  const png = `data:image/png;base64,${bytesToBase64(new Uint8Array(await blob.arrayBuffer()))}`;
  await sendToTab(tab.id, { type: MSG.DOWNLOAD_FILE, dataUrl: png, filename: msg.filename }, 0);
  return { ok: true, method: 'screenshot' };
}

// ------------------------------------------------------------ scripting

/** Runs a content-script action in one frame with the user's gesture. */
async function runInFrame(tabId, frameId, fn, args = []) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId ?? 0] },
      func: fn,
      args,
    });
    return res?.result;
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

async function frameForTab(tabId) {
  const { frames } = await readState();
  return bestFrameId(frames[tabId]) ?? 0;
}

// ------------------------------------------------------------ messages

const handlers = {
  async [MSG.MEDIA_STATE](msg, sender) {
    const tabId = sender.tab?.id;
    if (tabId === undefined || sender.frameId === undefined) return;
    await withState((s) => {
      const tabFrames = s.frames[tabId] || {};
      if (!msg.count) delete tabFrames[sender.frameId];
      else {
        tabFrames[sender.frameId] = {
          count: msg.count,
          playing: !!msg.playing,
          hasVideo: !!msg.hasVideo,
          area: Number(msg.area) || 0,
          interactedAt: Number(msg.interactedAt) || 0,
          speed: storage.clampSpeed(msg.speed),
          enabled: msg.enabled !== false,
        };
      }
      if (Object.keys(tabFrames).length) s.frames[tabId] = tabFrames;
      else delete s.frames[tabId];
    });
    await updateBadge(tabId);
  },

  async [MSG.GET_TAB_STATE](msg) {
    await ready;
    const { frames, audio, captured } = await readState();
    const tabFrames = frames[msg.tabId] || {};
    return {
      frames: tabFrames,
      bestFrameId: bestFrameId(tabFrames),
      audio: storage.sanitizeAudio(audio[msg.tabId]),
      captured: captured.includes(msg.tabId),
    };
  },

  [MSG.SET_TAB_AUDIO](msg) {
    return setTabAudio(msg.tabId, msg.audio, { remember: msg.remember !== false });
  },

  [MSG.RESET_TAB_AUDIO](msg) {
    return setTabAudio(msg.tabId, storage.DEFAULT_AUDIO);
  },

  async [MSG.GET_AUDIO_TABS]() {
    await ready;
    const { audio, captured } = await readState();
    const audible = await chrome.tabs.query({ audible: true });
    const byId = new Map(audible.map((t) => [t.id, t]));
    for (const id of captured) {
      if (byId.has(id)) continue;
      try {
        byId.set(id, await chrome.tabs.get(id));
      } catch {
        // Closed.
      }
    }
    return [...byId.values()].map((t) => ({
      id: t.id,
      windowId: t.windowId,
      title: t.title || '',
      url: t.url || '',
      favIconUrl: t.favIconUrl || '',
      audible: !!t.audible,
      muted: !!t.mutedInfo?.muted,
      captured: captured.includes(t.id),
      audio: storage.sanitizeAudio(audio[t.id]),
    }));
  },

  async [MSG.SET_TAB_MUTED](msg) {
    await chrome.tabs.update(msg.tabId, { muted: !!msg.muted });
    return { ok: true };
  },

  async [MSG.REFRESH_BADGES]() {
    await refreshAllBadges();
    return { ok: true };
  },

  async [MSG.SNAPSHOT_CAPTURE](msg, sender) {
    try {
      return await snapshotFromScreen(msg, sender);
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  },

  async [MSG.SAVE_FILE](msg, sender) {
    if (!sender.tab) return { ok: false };
    await sendToTab(sender.tab.id, { type: MSG.DOWNLOAD_FILE, dataUrl: msg.dataUrl, filename: msg.filename }, 0);
    return { ok: true };
  },

  async [MSG.OPEN_POPUP]() {
    try {
      await chrome.action.openPopup();
      return { ok: true };
    } catch {
      return { ok: false };
    }
  },

  async [MSG.CAPTURE_ENDED](msg) {
    const tabId = msg.tabId;
    await withState((s) => {
      s.captured = s.captured.filter((id) => id !== tabId);
      delete s.audio[tabId];
    });
    await updateBadge(tabId);
    await closeOffscreenIfIdle();
  },
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string' || msg.target === TARGET.OFFSCREEN) return false;
  if (sender.id !== chrome.runtime.id) return false;
  const handler = handlers[msg.type];
  if (!handler) return false;
  Promise.resolve()
    .then(() => handler(msg, sender))
    .then(sendResponse, (err) => sendResponse({ ok: false, error: String(err?.message || err) }));
  return true;
});

// ------------------------------------------------------------ commands

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (!tab?.id) return;
  if (command === 'toggle-pip') {
    const frameId = await frameForTab(tab.id);
    await runInFrame(tab.id, frameId, () => globalThis.__playwise?.togglePip?.() ?? { ok: false });
    return;
  }
  if (command === 'toggle-mute') {
    await chrome.tabs.update(tab.id, { muted: !tab.mutedInfo?.muted }).catch(() => {});
    return;
  }
  if (command === 'volume-up' || command === 'volume-down') {
    const { audio } = await readState();
    const current = storage.sanitizeAudio(audio[tab.id]);
    const delta = command === 'volume-up' ? COMMAND_VOLUME_STEP : -COMMAND_VOLUME_STEP;
    let volume = storage.clamp(current.volume + delta, 0, storage.VOLUME_MAX);
    if ((current.volume < 100 && volume > 100) || (current.volume > 100 && volume < 100)) volume = 100; // stop at 100% once
    await setTabAudio(tab.id, { ...current, volume });
  }
});

// ------------------------------------------------------------ context menu

function createMenus() {
  chrome.contextMenus.removeAll(() => {
    void chrome.runtime.lastError;
    const add = (props) =>
      chrome.contextMenus.create(props, () => {
        void chrome.runtime.lastError;
      });
    add({ id: 'pw-pip', title: 'Picture-in-Picture', contexts: ['video'] });
    add({ id: 'pw-snapshot', title: 'Snapshot', contexts: ['video'] });
    add({ id: 'pw-loop', title: 'Loop', contexts: ['video', 'audio'] });
    add({ id: 'pw-speed', title: 'Speed', contexts: ['video', 'audio'] });
    for (const s of MENU_SPEEDS) add({ id: `pw-speed-${s}`, parentId: 'pw-speed', title: `${s}×`, contexts: ['video', 'audio'] });
  });
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab?.id || !String(info.menuItemId).startsWith('pw-')) return;
  const id = String(info.menuItemId);
  let action;
  let value;
  if (id === 'pw-pip') action = 'pip';
  else if (id === 'pw-snapshot') action = 'snapshot';
  else if (id === 'pw-loop') action = 'loop';
  else if (id.startsWith('pw-speed-')) {
    action = 'speed';
    value = Number(id.slice('pw-speed-'.length));
  } else return;
  await runInFrame(tab.id, info.frameId ?? 0, (a, v) => globalThis.__playwise?.contextAction?.(a, v) ?? { ok: false }, [action, value ?? null]);
});

// ------------------------------------------------------------ tabs

chrome.tabs.onRemoved.addListener((tabId) => {
  releaseTab(tabId).catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== 'loading' || !changeInfo.url) return;
  // A real navigation: old frames are gone. A capture is kept until the new
  // page has been silent for a while (the offscreen document decides).
  (async () => {
    const { captured } = await withState((s) => {
      delete s.frames[tabId];
      return s;
    });
    if (captured.includes(tabId)) await sendOffscreen({ type: MSG.OFFSCREEN_NAVIGATED, tabId }).catch(() => {});
    await updateBadge(tabId);
  })().catch(() => {});
});

// ------------------------------------------------------------ lifecycle

/** Injects content scripts into tabs that were open before install/update. */
async function injectIntoOpenTabs() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
  } catch {
    return;
  }
  for (const tab of tabs) {
    if (tab.discarded) continue;
    chrome.scripting
      .executeScript({ target: { tabId: tab.id, allFrames: true }, files: CONTENT_FILES })
      .then(() => chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/main-world.js'], world: 'MAIN' }))
      .catch(() => {});
  }
}

chrome.runtime.onInstalled.addListener(async (details) => {
  createMenus();
  setToolbarIcon();
  // Migrate stored settings to the current schema.
  try {
    await storage.saveSettings(await storage.loadSettings());
  } catch {
    // Sync storage unavailable; defaults apply.
  }
  if (details.reason === 'install' || details.reason === 'update') injectIntoOpenTabs();
});

chrome.runtime.onStartup.addListener(() => {
  setToolbarIcon();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && changes.settings) {
    const before = changes.settings.oldValue?.badge;
    const after = changes.settings.newValue?.badge;
    if (before !== after) refreshAllBadges();
  }
});
