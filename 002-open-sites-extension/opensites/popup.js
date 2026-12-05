// OpenSites — settings popup.
//
// Defaults and limits come from the background worker (the single source of
// truth); the popup only edits chrome.storage.sync. The worker and the
// content scripts react to storage changes, so nothing needs a reload.

"use strict";

const STATS_POLL_MS = 1000;
const SAVE_DEBOUNCE_MS = 400;
const FLASH_MS = 1600;
const NUMBER_FIELDS = ["timeoutSec", "slowSec", "ttlOkMin", "ttlBlockedMin"];
const BOOLEAN_FIELDS = ["enabled", "showSlow"];
// Pages the content script runs on, read from the manifest so the list
// lives in one place.
const SEARCH_PAGE_RES = (chrome.runtime.getManifest().content_scripts ?? [])
  .flatMap((script) => script.matches ?? [])
  .map(matchPatternToRegExp)
  .filter(Boolean);

const $ = (id) => document.getElementById(id);

let defaults = null;
let limits = {};
let saveTimer = 0;
let flashTimer = 0;

// ---------------------------------------------------------------------------
// Settings form
// ---------------------------------------------------------------------------

async function init() {
  const { settings, defaults: d, limits: l } = await sendToWorker({ type: "getSettings" });
  defaults = d;
  limits = l;
  for (const key of NUMBER_FIELDS) {
    const [min, max] = limits[key] ?? [];
    if (min !== undefined) $(key).min = String(min);
    if (max !== undefined) $(key).max = String(max);
  }
  fillForm(settings);

  $("enabled").addEventListener("change", () => save({ enabled: $("enabled").checked }));
  $("showSlow").addEventListener("change", () => save({ showSlow: $("showSlow").checked }));
  for (const key of NUMBER_FIELDS) {
    $(key).addEventListener("input", () => scheduleSave());
    // Show the clamped value once the user leaves the field.
    $(key).addEventListener("change", () => {
      const value = readNumber(key);
      if (value !== null) $(key).value = String(value);
      save(collectForm());
    });
  }
  $("blockPageHosts").addEventListener("input", () => scheduleSave());
  $("blockPageHosts").addEventListener("change", () => save(collectForm()));
  $("settings").addEventListener("submit", (event) => event.preventDefault());
  $("clearCache").addEventListener("click", onClearCache);
  $("resetDefaults").addEventListener("click", onResetDefaults);

  refreshStats();
  setInterval(refreshStats, STATS_POLL_MS);
}

function fillForm(settings) {
  for (const key of BOOLEAN_FIELDS) $(key).checked = Boolean(settings[key]);
  for (const key of NUMBER_FIELDS) $(key).value = String(settings[key]);
  $("blockPageHosts").value = (settings.blockPageHosts ?? []).join("\n");
  $("slowSec").disabled = !settings.showSlow;
  document.body.classList.toggle("is-disabled", !settings.enabled);
}

function readNumber(key) {
  const raw = $(key).value.trim();
  if (raw === "") return null;
  const value = Number(raw.replace(",", "."));
  if (!Number.isFinite(value)) return null;
  const [min, max] = limits[key] ?? [-Infinity, Infinity];
  return Math.min(max, Math.max(min, value));
}

function collectForm() {
  const patch = { showSlow: $("showSlow").checked };
  for (const key of NUMBER_FIELDS) {
    const value = readNumber(key);
    if (value !== null) patch[key] = value;
  }
  patch.blockPageHosts = parseHosts($("blockPageHosts").value);
  return patch;
}

function parseHosts(text) {
  const hosts = text
    .split(/[\n,]+/)
    .map((line) =>
      line
        .replace(/#.*$/, "") // allow "# comments"
        .trim()
        .toLowerCase()
        .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
        .replace(/^\*\./, "")
        .replace(/[/?#].*$/, "")
        .replace(/:\d+$/, ""),
    )
    .filter((host) => host && !host.startsWith("#"));
  return [...new Set(hosts)];
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => save(collectForm()), SAVE_DEBOUNCE_MS);
}

async function save(patch) {
  clearTimeout(saveTimer);
  try {
    await chrome.storage.sync.set(patch);
    if ("enabled" in patch) document.body.classList.toggle("is-disabled", !patch.enabled);
    if ("showSlow" in patch) $("slowSec").disabled = !patch.showSlow;
    flash("Saved");
  } catch (err) {
    flash(`Not saved: ${err?.message ?? err}`, true);
  }
}

async function onResetDefaults() {
  if (!defaults) return;
  const fresh = { ...defaults, blockPageHosts: [...defaults.blockPageHosts], enabled: $("enabled").checked };
  fillForm(fresh);
  await save(fresh);
  flash("Defaults restored");
}

async function onClearCache() {
  const button = $("clearCache");
  button.disabled = true;
  try {
    const { removed } = await sendToWorker({ type: "clearCache" });
    // Ask the current search tab to check everything again right away.
    const tabId = await activeTabId();
    if (tabId !== null) await chrome.tabs.sendMessage(tabId, { type: "recheckAll" }).catch(() => {});
    flash(removed ? `Cleared ${removed} entr${removed === 1 ? "y" : "ies"}` : "Cache was empty");
  } catch {
    flash("Could not clear the cache", true);
  } finally {
    button.disabled = false;
  }
}

function flash(text, isError = false) {
  const el = $("saveState");
  el.textContent = text;
  el.style.color = isError ? "var(--blocked)" : "";
  el.classList.add("is-visible");
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => el.classList.remove("is-visible"), FLASH_MS);
}

// ---------------------------------------------------------------------------
// Stats for the current tab
// ---------------------------------------------------------------------------

async function activeTabId() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return typeof tab?.id === "number" ? tab.id : null;
  } catch {
    return null;
  }
}

async function refreshStats() {
  let tab = null;
  try {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch {
    // No tab info.
  }
  let info = null;
  if (typeof tab?.id === "number") {
    info = await chrome.tabs.sendMessage(tab.id, { type: "getStats" }).catch(() => null);
  }
  renderStats(info, tab);
}

function renderStats(info, tab) {
  const stats = info?.stats;
  const showNumbers = Boolean(info?.active && stats);
  $("statOpen").textContent = showNumbers ? String(stats.open) : "–";
  $("statBlocked").textContent = showNumbers ? String(stats.blocked) : "–";
  $("statSlow").textContent = showNumbers ? String(stats.slow) : "–";
  const showSlow = $("showSlow").checked;
  $("statSlowWrap").hidden = !showSlow;
  document.querySelector(".stats-grid").classList.toggle("no-slow", !showSlow);
  $("statsLine").textContent = describeStats(info, tab);
}

function describeStats(info, tab) {
  if (!info) {
    // No content script answered. If this *is* a search page, the tab was
    // probably opened before OpenSites was installed or updated.
    const url = tab?.url ?? "";
    return SEARCH_PAGE_RES.some((re) => re.test(url))
      ? "Reload this page to start checking results."
      : "Search on Google, Bing, Yandex, DuckDuckGo… to see which results open.";
  }
  if (!info.enabled) return "OpenSites is turned off.";
  if (!info.webSearch) return "Only web search results are checked (not Images, Maps, Shopping…).";
  const s = info.stats;
  if (s.checked + s.checking + s.unknown === 0) return "No results to check on this page yet.";
  const parts = [`${s.checked} checked`, `${s.open} open`, `${s.blocked} blocked`];
  if (s.checking) parts.push(`${s.checking} checking`);
  if (s.unknown) parts.push(`${s.unknown} unknown`);
  return parts.join(" · ");
}

// "*://*.search.yahoo.com/search*" → /^https?:\/\/(?:[^/]+\.)?search\.yahoo\.com\/search.*/
function matchPatternToRegExp(pattern) {
  const match = /^(\*|https?):\/\/([^/]+)(\/.*)$/.exec(pattern);
  if (!match) return null;
  const [, scheme, host, path] = match;
  const escape = (text) => text.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const schemeRe = scheme === "*" ? "https?" : scheme;
  const hostRe = host.startsWith("*.") ? `(?:[^/]+\\.)?${escape(host.slice(2))}` : escape(host);
  const pathRe = path.split("*").map(escape).join(".*");
  return new RegExp(`^${schemeRe}:\\/\\/${hostRe}${pathRe}`, "i");
}

// ---------------------------------------------------------------------------
// Messaging
// ---------------------------------------------------------------------------

// The worker may be asleep or restarting; a message wakes it, but the very
// first one can still fail, so retry a couple of times.
async function sendToWorker(message, attempts = 3) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await chrome.runtime.sendMessage(message);
      if (!response || response.error) throw new Error(response?.error ?? "empty response");
      return response;
    } catch (err) {
      if (attempt >= attempts) throw err;
      await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
    }
  }
}

init().catch((err) => {
  $("statsLine").textContent = `Could not load settings: ${err?.message ?? err}`;
});
