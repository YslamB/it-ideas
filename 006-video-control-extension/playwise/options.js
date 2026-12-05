// Playwise options page. Every control with data-setting="a.b" is bound to
// that path in the settings object and saved on change.
(() => {
  'use strict';
  const { MSG, storage } = globalThis.PW;
  const $ = (id) => document.getElementById(id);

  let settings = null;
  let lastOwnSave = 0;

  // ------------------------------------------------------------ helpers

  function getPath(obj, path) {
    return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
  }

  function setPath(obj, path, value) {
    const keys = path.split('.');
    const last = keys.pop();
    const target = keys.reduce((o, k) => (o[k] ??= {}), obj);
    target[last] = value;
  }

  let savedTimer = 0;
  function showSaved(text = 'Saved', error = false) {
    const el = $('saved');
    el.textContent = text;
    el.classList.toggle('error', error);
    el.classList.add('show');
    clearTimeout(savedTimer);
    savedTimer = setTimeout(() => el.classList.remove('show'), error ? 6000 : 1500);
  }

  let saveTimer = 0;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      try {
        lastOwnSave = Date.now();
        settings = await storage.saveSettings(settings);
        showSaved();
        chrome.runtime.sendMessage({ type: MSG.REFRESH_BADGES }).catch(() => {});
      } catch (err) {
        showSaved(`Could not save: ${err?.message || err}`, true);
      }
    }, 200);
  }

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('aria-') || k === 'role' || k === 'for') node.setAttribute(k, v);
      else node[k] = v;
    }
    node.append(...children);
    return node;
  }

  function download(text, filename) {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    const a = el('a', { href: url, download: filename });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  // ------------------------------------------------------------ bound fields

  function renderFields() {
    for (const input of document.querySelectorAll('[data-setting]')) {
      const value = getPath(settings, input.dataset.setting);
      if (input.type === 'checkbox') input.checked = !!value;
      else input.value = String(value ?? '');
    }
  }

  function bindFields() {
    for (const input of document.querySelectorAll('[data-setting]')) {
      input.addEventListener('change', () => {
        let value;
        if (input.type === 'checkbox') value = input.checked;
        else if (input.type === 'number') {
          const n = Number(input.value);
          const min = Number(input.min);
          const max = Number(input.max);
          value = storage.clamp(Number.isFinite(n) ? n : min, min, max);
          input.value = String(value);
        } else value = input.value;
        setPath(settings, input.dataset.setting, value);
        save();
      });
    }
  }

  // ------------------------------------------------------------ shortcuts

  const KEY_NAMES = { ' ': 'Space', ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', Escape: 'Esc' };
  const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Fn', 'AltGraph']);

  function keyLabel(key) {
    if (!key) return '—';
    return KEY_NAMES[key] || (key.length === 1 ? key.toUpperCase() : key);
  }

  let listening = null; // { index, button }

  function stopListening() {
    if (!listening) return;
    listening.button.classList.remove('listening');
    listening.button.textContent = keyLabel(settings.keys[listening.index]?.key);
    window.removeEventListener('keydown', onCaptureKey, true);
    listening = null;
  }

  function onCaptureKey(e) {
    if (!listening) return;
    e.preventDefault();
    e.stopPropagation();
    if (MODIFIERS.has(e.key)) return;
    if (e.key === 'Escape') {
      stopListening();
      return;
    }
    if (e.ctrlKey || e.altKey || e.metaKey) {
      renderKeyWarnings(['Keys with Ctrl, Alt or ⌘ can’t be used here. Use Chrome’s shortcut settings for global shortcuts.']);
      return;
    }
    const binding = settings.keys[listening.index];
    binding.key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    binding.code = e.code || '';
    stopListening();
    renderKeys();
    save();
  }

  function keyConflicts() {
    const seen = new Map();
    const dupes = new Set();
    const warnings = [];
    settings.keys.forEach((b, i) => {
      const id = b.key;
      if (seen.has(id)) {
        dupes.add(i);
        dupes.add(seen.get(id));
      } else seen.set(id, i);
      if (storage.BAR_KEYS.includes(b.key.length === 1 ? b.key.toLowerCase() : b.key.toLowerCase())) {
        warnings.push(`${keyLabel(b.key)} is also a player bar key. On videos with the player bar, “${storage.ACTIONS[b.action].label}” wins.`);
      }
    });
    if (dupes.size) warnings.unshift({ error: true, text: 'Two actions use the same key. Only the first one will work.' });
    return { dupes, warnings };
  }

  function renderKeyWarnings(list) {
    const box = $('keyWarnings');
    box.replaceChildren(
      ...list.map((w) => {
        const text = typeof w === 'string' ? w : w.text;
        return el('p', { class: typeof w === 'object' && w.error ? 'error' : '', text });
      }),
    );
  }

  function renderKeys() {
    const body = $('keysBody');
    body.replaceChildren();
    const { dupes, warnings } = keyConflicts();
    settings.keys.forEach((binding, index) => {
      const action = el('select', { 'aria-label': 'Action' });
      for (const [key, def] of Object.entries(storage.ACTIONS)) action.append(el('option', { value: key, text: def.label }));
      action.value = binding.action;
      action.addEventListener('change', () => {
        binding.action = action.value;
        const kind = storage.ACTIONS[binding.action].value;
        if (kind) binding.value = kind === 'speed' ? 2 : 10;
        else delete binding.value;
        renderKeys();
        save();
      });

      const keyBtn = el('button', { type: 'button', class: `keycap${dupes.has(index) ? ' conflict' : ''}`, text: keyLabel(binding.key), 'aria-label': `Key for ${storage.ACTIONS[binding.action].label}: ${keyLabel(binding.key)}. Click to change.` });
      keyBtn.addEventListener('click', () => {
        stopListening();
        listening = { index, button: keyBtn };
        keyBtn.classList.add('listening');
        keyBtn.textContent = 'Press a key…';
        window.addEventListener('keydown', onCaptureKey, true);
      });

      const valueCell = el('td');
      const kind = storage.ACTIONS[binding.action].value;
      if (kind) {
        const input = el('input', {
          type: 'number',
          min: kind === 'speed' ? String(storage.SPEED_MIN) : '1',
          max: kind === 'speed' ? String(storage.SPEED_MAX) : '600',
          step: kind === 'speed' ? '0.05' : '1',
          value: String(binding.value ?? ''),
          'aria-label': kind === 'speed' ? 'Speed' : 'Seconds',
        });
        input.addEventListener('change', () => {
          const n = storage.clamp(Number(input.value) || 1, Number(input.min), Number(input.max));
          binding.value = n;
          input.value = String(n);
          save();
        });
        valueCell.append(input, el('span', { class: 'muted', text: kind === 'speed' ? ' ×' : ' s' }));
      }

      const remove = el('button', { type: 'button', class: 'icon-btn', text: '×', 'aria-label': `Remove shortcut ${keyLabel(binding.key)}` });
      remove.addEventListener('click', () => {
        settings.keys.splice(index, 1);
        renderKeys();
        save();
      });

      body.append(el('tr', {}, [el('td', {}, [action]), el('td', {}, [keyBtn]), valueCell, el('td', {}, [remove])]));
    });
    renderKeyWarnings(warnings);
  }

  async function renderCommands() {
    const list = $('commandsList');
    list.replaceChildren();
    try {
      const commands = await chrome.commands.getAll();
      for (const c of commands) {
        const name = c.name === '_execute_action' ? 'Open Playwise' : c.description;
        list.append(el('li', {}, [el('kbd', { text: c.shortcut || 'not set' }), document.createTextNode(` ${name}`)]));
      }
    } catch {
      list.append(el('li', { class: 'muted', text: 'Could not read Chrome’s shortcuts.' }));
    }
  }

  // ------------------------------------------------------------ host lists

  function renderHostList(container) {
    const path = container.dataset.list;
    const list = getPath(settings, path) || [];
    container.replaceChildren();
    const items = el('div', { class: 'items' });
    if (!list.length) items.append(el('span', { class: 'muted', text: 'No sites.' }));
    for (const host of list) {
      const remove = el('button', { type: 'button', text: '×', 'aria-label': `Remove ${host}` });
      remove.addEventListener('click', () => {
        setPath(
          settings,
          path,
          list.filter((h) => h !== host),
        );
        renderAllHostLists();
        save();
      });
      items.append(el('span', { class: 'host-chip' }, [document.createTextNode(host), remove]));
    }
    const input = el('input', { type: 'text', placeholder: 'example.com', 'aria-label': 'Add a site' });
    const form = el('form', { class: 'row gap' }, [input, el('button', { type: 'submit', class: 'btn small', text: 'Add' })]);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      addHost(path, input.value);
    });
    container.append(items, form);
  }

  function addHost(path, raw) {
    const host = storage.normalizeHost(raw);
    if (!host || !host.includes('.')) {
      showSaved('Enter a site like example.com', true);
      return;
    }
    const list = getPath(settings, path) || [];
    if (!list.includes(host)) setPath(settings, path, [...list, host]);
    renderAllHostLists();
    save();
  }

  function renderSuggestions() {
    const box = $('barSuggest');
    box.replaceChildren();
    const missing = storage.SUGGESTED_BAR_SITES.filter((h) => !settings.bar.sites.includes(h));
    if (!missing.length) return;
    box.append(el('span', { class: 'muted', text: 'Suggestions:' }));
    for (const host of missing) {
      const b = el('button', { type: 'button', text: `+ ${host}` });
      b.addEventListener('click', () => addHost('bar.sites', host));
      box.append(b);
    }
  }

  function renderAllHostLists() {
    for (const c of document.querySelectorAll('.hostlist[data-list]')) renderHostList(c);
    renderSuggestions();
  }

  // ------------------------------------------------------------ local data

  function speedRows(tbodyId, emptyId, key, map) {
    const body = $(tbodyId);
    body.replaceChildren();
    const entries = Object.entries(map || {}).sort(([a], [b]) => a.localeCompare(b));
    $(emptyId).hidden = entries.length > 0;
    for (const [name, value] of entries) {
      const input = el('input', { type: 'number', min: String(storage.SPEED_MIN), max: String(storage.SPEED_MAX), step: '0.05', value: String(value), 'aria-label': `Speed for ${name}` });
      input.addEventListener('change', async () => {
        const v = storage.clampSpeed(input.value);
        input.value = String(v);
        await storage.updateLocal(key, (m) => ({ ...m, [name]: v }), {});
        showSaved();
      });
      const remove = el('button', { type: 'button', class: 'icon-btn', text: '×', 'aria-label': `Remove ${name}` });
      remove.addEventListener('click', async () => {
        await storage.updateLocal(
          key,
          (m) => {
            const next = { ...m };
            delete next[name];
            return next;
          },
          {},
        );
        showSaved('Removed');
      });
      body.append(el('tr', {}, [el('td', { text: name }), el('td', {}, [input, el('span', { class: 'muted', text: ' ×' })]), el('td', {}, [remove])]));
    }
  }

  function volumeRows(map) {
    const body = $('siteVolumes');
    body.replaceChildren();
    const entries = Object.entries(map || {}).sort(([a], [b]) => a.localeCompare(b));
    $('noSiteVolumes').hidden = entries.length > 0;
    for (const [host, raw] of entries) {
      const a = storage.sanitizeAudio(raw);
      const extras = [a.eq.some((g) => g !== 0) && 'EQ', a.mono && 'mono', a.night && 'night mode', a.balance && 'balance'].filter(Boolean);
      const remove = el('button', { type: 'button', class: 'icon-btn', text: '×', 'aria-label': `Remove ${host}` });
      remove.addEventListener('click', async () => {
        await storage.updateLocal(
          storage.LOCAL.SITE_AUDIO,
          (m) => {
            const next = { ...m };
            delete next[host];
            return next;
          },
          {},
        );
        showSaved('Removed');
      });
      body.append(el('tr', {}, [el('td', { text: host }), el('td', { text: `${a.volume}%${extras.length ? ` · ${extras.join(', ')}` : ''}` }), el('td', {}, [remove])]));
    }
  }

  function presetRows(list) {
    const ul = $('presetList');
    ul.replaceChildren();
    const presets = Array.isArray(list) ? list : [];
    $('noPresets').hidden = presets.length > 0;
    for (const p of presets) {
      const name = el('input', { type: 'text', value: p.name, maxLength: 40, 'aria-label': 'Preset name' });
      name.addEventListener('change', async () => {
        const value = name.value.trim().slice(0, 40) || p.name;
        name.value = value;
        await storage.updateLocal(storage.LOCAL.EQ_PRESETS, (l) => l.map((x) => (x.id === p.id ? { ...x, name: value } : x)), []);
        showSaved();
      });
      const gains = el('span', { class: 'muted', text: p.gains.map((g) => (g > 0 ? `+${g}` : String(g))).join(' ') });
      const remove = el('button', { type: 'button', class: 'icon-btn', text: '×', 'aria-label': `Delete preset ${p.name}` });
      remove.addEventListener('click', async () => {
        await storage.updateLocal(storage.LOCAL.EQ_PRESETS, (l) => l.filter((x) => x.id !== p.id), []);
        showSaved('Deleted');
      });
      ul.append(el('li', {}, [name, gains, remove]));
    }
  }

  async function renderLocal() {
    const L = storage.LOCAL;
    const data = await chrome.storage.local.get([L.SITE_SPEEDS, L.CHANNEL_SPEEDS, L.SITE_AUDIO, L.EQ_PRESETS]);
    speedRows('siteSpeeds', 'noSiteSpeeds', L.SITE_SPEEDS, data[L.SITE_SPEEDS]);
    speedRows('channelSpeeds', 'noChannelSpeeds', L.CHANNEL_SPEEDS, data[L.CHANNEL_SPEEDS]);
    volumeRows(data[L.SITE_AUDIO]);
    presetRows(data[L.EQ_PRESETS]);
  }

  // ------------------------------------------------------------ data

  function bindData() {
    $('exportBtn').addEventListener('click', async () => {
      const data = await storage.exportAll();
      download(JSON.stringify(data, null, 2), `playwise-settings-${new Date().toISOString().slice(0, 10)}.json`);
      $('dataStatus').textContent = 'Exported.';
    });
    $('importFile').addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      try {
        await storage.importAll(JSON.parse(await file.text()));
        $('dataStatus').textContent = 'Imported. Reloading…';
        setTimeout(() => location.reload(), 500);
      } catch (err) {
        $('dataStatus').textContent = err instanceof SyntaxError ? 'That file is not valid JSON.' : err.message;
      }
    });
    $('clearResume').addEventListener('click', async () => {
      await chrome.storage.local.remove(storage.LOCAL.RESUME);
      $('dataStatus').textContent = 'Resume positions forgotten.';
    });
    $('resetBtn').addEventListener('click', () => $('confirmDialog').showModal());
    $('confirmDialog').addEventListener('close', async () => {
      if ($('confirmDialog').returnValue !== 'ok') return;
      await storage.resetAll();
      $('dataStatus').textContent = 'Reset to defaults. Reloading…';
      setTimeout(() => location.reload(), 500);
    });
  }

  // ------------------------------------------------------------ PiP support

  function detectAutoPip() {
    // The action exists since Chrome 120 (video calls); auto-PiP for media
    // playback needs Chrome 134.
    let supported = false;
    try {
      navigator.mediaSession.setActionHandler('enterpictureinpicture', null);
      const chrome = navigator.userAgentData?.brands?.find((b) => /Chrom/.test(b.brand));
      const major = Number(chrome?.version || navigator.userAgent.match(/Chrome\/(\d+)/)?.[1] || 0);
      supported = major >= 134;
    } catch {
      supported = false;
    }
    $('autoPipBlock').hidden = !supported;
    $('autoPipUnsupported').hidden = supported;
  }

  // ------------------------------------------------------------ init

  async function init() {
    $('logo').addEventListener('error', () => {
      $('logo').hidden = true;
    });
    settings = await storage.loadSettings();
    $('version').textContent = `v${chrome.runtime.getManifest().version}`;
    renderFields();
    bindFields();
    renderKeys();
    renderCommands();
    renderAllHostLists();
    renderLocal();
    bindData();
    detectAutoPip();

    $('addKey').addEventListener('click', () => {
      settings.keys.push({ action: 'setSpeed', key: '', code: '', value: 2 });
      renderKeys();
      const buttons = $('keysBody').querySelectorAll('.keycap');
      buttons[buttons.length - 1]?.click();
    });
    $('resetKeys').addEventListener('click', () => {
      settings.keys = JSON.parse(JSON.stringify(storage.DEFAULT_KEYS));
      renderKeys();
      save();
    });
    $('openShortcuts').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));

    $('addSiteSpeed').addEventListener('submit', async (e) => {
      e.preventDefault();
      const host = storage.normalizeHost($('newSpeedHost').value);
      if (!host || !host.includes('.')) {
        showSaved('Enter a site like example.com', true);
        return;
      }
      const speed = storage.clampSpeed($('newSpeedValue').value);
      await storage.updateLocal(storage.LOCAL.SITE_SPEEDS, (m) => ({ ...m, [host]: speed }), {});
      $('newSpeedHost').value = '';
      showSaved();
    });

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local') renderLocal();
      if (area === 'sync' && changes.settings && Date.now() - lastOwnSave > 1000) {
        // Changed elsewhere (popup, another device): show it.
        settings = storage.migrate(changes.settings.newValue);
        renderFields();
        if (!listening) renderKeys();
        renderAllHostLists();
      }
    });
    window.addEventListener('focus', renderCommands);
  }

  init();
})();
