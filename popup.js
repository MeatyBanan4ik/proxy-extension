// ── Proxy Switcher Popup ─────────────────────────────────

import { SOURCES, ALL_SOURCES_ID } from "./sources.js";
import { initMultiSelect, closeAllDropdowns } from "./multiselect.js";
import { escHtml, escAttr, setHtml, replaceHtml } from "./lib/html.js";
import { pKey } from "./lib/proxy.js";
import { groupFailures } from "./lib/domains.js";
import { isDomainRule, ruleMatches } from "./lib/pac.js";

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const LIST_LIMIT = 200;
// Background refresh only runs while the extension is in use, so the popup
// refreshes a list older than this when it opens.
const LIST_STALE_MS = 30 * 60 * 1000;

function flag(cc) {
  if (!cc || cc === "??" || cc.length !== 2) return "🌍";
  return String.fromCodePoint(
    ...[...cc.toUpperCase()].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65)
  );
}



// ── State ────────────────────────────────────────────────

let state = {};
// Summary of the stored list from the last getProxies reply.
let listInfo = { total: 0, countries: [], lastFetch: 0 };
let testResults = {}; // pKey → { ok, ms, httpsOk, error, ts }, owned by background
let favorites = {}; // pKey → proxy object
let blocked = {}; // pKey → ts; never auto-selected (owned by background state)
let proxySource = "proxifly";
let searchTerm = "";

// Per-source filters; arrays below are live references used by the dropdowns.
let filters = {};
const selectedSource = [];
const selectedCountries = [];
const selectedProtocols = [];

// Auto-mode conditions; live references for the Auto tab dropdowns.
// `*Excluded` hold values the user turned off (tri-state) — proxies matching
// them are rejected even if the include lists are empty.
const autoCountries = [];
const autoProtocols = [];
const autoCountriesExcluded = [];
const autoProtocolsExcluded = [];

// Union of countries ever seen per server-filtered source, so narrowing the
// geonode list to one country doesn't wipe the other options from the picker.
const countryOptionsCache = {};

// ── Messaging ────────────────────────────────────────────

// Resolves with the handler's reply, or null after telling the user when the
// service worker didn't answer or the handler threw.
async function send(msg) {
  let res;
  try {
    res = await chrome.runtime.sendMessage(msg);
  } catch (e) {
    console.error("[proxy-ext] message failed:", msg.action, e);
    toast("Background is not responding — try reopening the popup", "err");
    return null;
  }
  if (res === undefined) {
    toast("Background is not responding — try reopening the popup", "err");
    return null;
  }
  if (res && res.__error) {
    console.error("[proxy-ext]", msg.action, res.__error);
    toast(`Error: ${res.__error}`, "err");
    return null;
  }
  return res;
}

async function loadState() {
  state = (await send({ action: "getState" })) || state;
  blocked = state.blocked || {};
}

// ── Persistence ──────────────────────────────────────────

function snapshotFilters() {
  filters[proxySource] = {
    countries: [...selectedCountries],
    protocols: [...selectedProtocols],
  };
}

function loadFiltersForSource(src) {
  const f = filters[src] || { countries: [], protocols: [] };
  selectedCountries.length = 0;
  selectedProtocols.length = 0;
  selectedCountries.push(...f.countries);
  selectedProtocols.push(...f.protocols);
}

async function saveUi() {
  snapshotFilters();
  await chrome.storage.local.set({ _ui: { source: proxySource, filters } });
}

async function restoreUi() {
  // Pre-2.0 keys are migrated to _ui by the service worker.
  const data = await chrome.storage.local.get("_ui");
  if (data._ui) {
    proxySource = data._ui.source || proxySource;
    filters = data._ui.filters || {};
  }
  if (proxySource !== ALL_SOURCES_ID && !SOURCES[proxySource]) proxySource = "proxifly";
  loadFiltersForSource(proxySource);
}

async function saveFavorites() {
  await chrome.storage.local.set({ _favorites: favorites });
}

async function restoreFavorites() {
  const data = await chrome.storage.local.get("_favorites");
  if (!data._favorites) return;
  // Re-key: pre-2.0 favorites were stored under "ip:port" without protocol.
  favorites = {};
  for (const p of Object.values(data._favorites)) {
    if (p && p.proxy && p.protocol) favorites[pKey(p)] = p;
  }
}

async function loadTestResults() {
  const fresh = (await send({ action: "getCheckResults" })) || {};
  // Live check:result events may have arrived during init; let them win.
  testResults = { ...fresh, ...testResults };
}

// ── Blocklist ────────────────────────────────────────────

const isBlocked = (p) => !!blocked[pKey(p)];

async function toggleBlock(p) {
  const action = isBlocked(p) ? "unblockProxy" : "blockProxy";
  const res = await send({ action, proxy: p });
  if (!res) return;
  blocked = res.blocked || {};
  state = (await send({ action: "getState" })) || state;
  renderProxies();
  renderFavorites();
  renderBlocked();
  updateStatus();
}

// ── Favorites ────────────────────────────────────────────

const isFav = (p) => !!favorites[pKey(p)];

function toggleFav(p) {
  const key = pKey(p);
  if (favorites[key]) delete favorites[key];
  else favorites[key] = { ...p };
  saveFavorites();
}

// ── Toast ────────────────────────────────────────────────

let toastTimer;
function toast(msg, type = "info") {
  const el = $("#toast");
  el.textContent = msg;
  el.className = `toast show ${type}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2200);
}

// ── Status line ──────────────────────────────────────────

function updateStatus() {
  const line = $("#statusLine");
  $("#toggleEnabled").checked = !!state.enabled;
  const auto = state.autoMode ? "AUTO · " : "";

  if (state.proxyControl === "controlled_by_other_extensions") {
    line.textContent = "Another extension controls the proxy — disable it to use this one";
    line.className = "status err";
    return;
  }
  if (state.proxyControl === "not_controllable") {
    line.textContent = "Proxy settings are locked by policy";
    line.className = "status err";
    return;
  }
  if (state.lastFetchError && !state.lastFetch) {
    line.textContent = `Couldn't load proxies: ${state.lastFetchError}`;
    line.className = "status err";
    return;
  }

  if (!state.enabled) {
    line.textContent = "Proxy OFF";
    line.className = "status off";
    return;
  }
  if (!state.activeProxy) {
    line.textContent = auto + (state.autoMode ? "ON — picking a proxy…" : "ON — no proxy selected");
    line.className = "status warn";
    return;
  }
  if (state.proxyMode !== "all" && (state.urlPatterns || []).length === 0) {
    line.textContent = auto + "ON — add URL rules or switch to All sites";
    line.className = "status warn";
    return;
  }
  if (state.autoMode && state.autoStalled) {
    line.textContent = "AUTO — no proxy matches conditions, searching…";
    line.className = "status warn";
    return;
  }
  const p = state.activeProxy;
  const scope = state.proxyMode === "all" ? "all sites" : `${state.urlPatterns.length} rule${state.urlPatterns.length > 1 ? "s" : ""}`;
  if (state.autoMode && state.pingFails > 0) {
    line.textContent = `AUTO — ${flag(p.country)} ${p.ip}:${p.port} not responding, retrying…`;
    line.className = "status warn";
    return;
  }
  line.textContent = `${auto}ON — ${flag(p.country)} ${p.ip}:${p.port} · ${scope}`;
  line.className = "status on";
}

// ── Filtering & sorting ──────────────────────────────────

// The service worker owns the list; ask it for the filtered, ordered slice.
function listQuery(limit = LIST_LIMIT) {
  return {
    action: "getProxies",
    serverFiltered: !!SOURCES[proxySource]?.serverFilter,
    countries: [...selectedCountries],
    protocols: [...selectedProtocols],
    search: searchTerm,
    limit,
  };
}

// ── Proxy card (shared by list & favorites) ──────────────

function speedClass(ms) {
  if (ms < 1500) return "fast";
  if (ms < 4000) return "slow";
  return "very-slow";
}

function anonBadge(a) {
  if (!a) return "";
  const cls = a === "elite" ? "anon-elite" : a === "anonymous" ? "anon-anon" : "anon-transparent";
  return `<span class="badge ${cls}">${escHtml(a)}</span>`;
}

function sslBadge(tr) {
  if (!tr || !tr.ok) return "";
  return tr.httpsOk
    ? '<span class="badge ssl-ok" title="HTTPS works — no certificate errors">🔒 ssl</span>'
    : '<span class="badge ssl-bad" title="HTTPS failed through this proxy — likely certificate errors">⚠ ssl</span>';
}

function renderCard(p, i, { showSource = false } = {}) {
  const key = pKey(p);
  const sel = state.activeProxy && pKey(state.activeProxy) === key ? "selected" : "";
  const blk = isBlocked(p);
  const tr = testResults[key];
  const btnClass = tr ? (tr.ok ? `btn-test ok ${speedClass(tr.ms)}` : "btn-test fail") : "btn-test";
  const btnText = tr ? (tr.ok ? `${tr.ms}ms` : "Fail") : "Test";
  const btnTitle = tr && !tr.ok && tr.error ? escAttr(tr.error) : "Test proxy";
  const favClass = isFav(p) ? "btn-fav is-fav" : "btn-fav";
  const blockClass = blk ? "btn-block is-blocked" : "btn-block";
  const blockTitle = blk ? "Blocked — click to allow auto mode again" : "Block — never auto-select this proxy";
  const place = escHtml(p.country) + (p.city ? " · " + escHtml(p.city) : "");
  const srcTag = showSource && p.source ? `<span class="src-tag">${escHtml(SOURCES[p.source]?.label || p.source)}</span>` : "";

  return `
  <div class="proxy-card ${sel} ${blk ? "blocked" : ""}" data-idx="${i}">
    <span class="proxy-flag">${flag(p.country)}</span>
    <div class="proxy-info">
      <div class="proxy-addr">
        <span class="addr-text">${escHtml(p.ip)}:${escHtml(p.port)}</span>
        <button class="btn-copy" data-idx="${i}" title="Copy ip:port">⧉</button>
      </div>
      <div class="proxy-meta">
        <span class="badge badge-${escAttr(p.protocol)}">${escHtml(p.protocol)}</span>
        <span>${place}</span>
        ${p.score != null ? `<span title="source quality score">▲ ${escHtml(p.score)}</span>` : ""}
        ${anonBadge(p.anonymity)}
        ${sslBadge(tr)}
        ${blk ? '<span class="badge blocked-badge">🚫 blocked</span>' : ""}
        ${srcTag}
      </div>
    </div>
    <button class="${blockClass}" data-idx="${i}" title="${blockTitle}">🚫</button>
    <button class="${favClass}" data-idx="${i}" title="Favorite">★</button>
    <button class="${btnClass}" data-idx="${i}" title="${btnTitle}">${btnText}</button>
  </div>`;
}

// Re-render a single card in place (no resort, so the list doesn't jump).
function updateCardInList(listEl, key) {
  const filtered = listEl._filtered || [];
  const idx = filtered.findIndex((p) => pKey(p) === key);
  if (idx < 0) return;
  const card = listEl.querySelectorAll(".proxy-card")[idx];
  if (!card) return;
  const showSource = listEl.id === "favList" || proxySource === ALL_SOURCES_ID;
  replaceHtml(card, renderCard(filtered[idx], idx, { showSource }));
}

function updateCardByKey(key) {
  updateCardInList($("#proxyList"), key);
  updateCardInList($("#favList"), key);
}

// ── Render lists ─────────────────────────────────────────

let renderSeq = 0;

async function renderProxies() {
  const seq = ++renderSeq;
  const res = await send(listQuery());
  if (seq !== renderSeq || !res) return; // a newer render is in flight, or it failed
  const visible = res.proxies || [];
  const matched = res.matched || 0;
  listInfo = { total: res.total || 0, countries: res.countries || [], lastFetch: res.lastFetch || 0 };
  populateCountries();
  populateAutoCountries();
  const showSource = proxySource === ALL_SOURCES_ID;

  $("#shownCount").textContent = visible.length + (matched > LIST_LIMIT ? "+" : "");
  $("#totalCount").textContent = listInfo.total;

  const tested = visible.filter((p) => testResults[pKey(p)]);
  const working = tested.filter((p) => testResults[pKey(p)]?.ok);

  let sub = "";
  if (tested.length > 0) {
    sub = `· ${working.length} working / ${tested.length} tested`;
  } else if (listInfo.lastFetch) {
    sub = `· updated ${Math.max(0, Math.round((Date.now() - listInfo.lastFetch) / 60000))}m ago`;
  }
  $("#lastFetch").textContent = sub;

  const list = $("#proxyList");
  if (visible.length === 0) {
    setHtml(list, '<div class="empty">No proxies found.<br>Try another source or click ⟳ to refresh.</div>');
    list._filtered = [];
    return;
  }

  setHtml(list, visible.map((p, i) => renderCard(p, i, { showSource })).join(""));
  list._filtered = visible;
}

function renderFavorites() {
  const favs = Object.values(favorites);
  $("#favCount").textContent = favs.length;

  const list = $("#favList");
  if (favs.length === 0) {
    setHtml(list, '<div class="empty">No favorites yet.<br>Star ★ a proxy to keep it here.</div>');
    list._filtered = [];
    return;
  }

  setHtml(list, favs.map((p, i) => renderCard(p, i, { showSource: true })).join(""));
  list._filtered = favs;
}

function renderSkeleton() {
  const list = $("#proxyList");
  setHtml(list, Array.from({ length: 6 })
    .map(() => `
      <div class="proxy-card skeleton">
        <span class="sk sk-flag"></span>
        <div class="proxy-info">
          <div class="sk sk-line w60"></div>
          <div class="sk sk-line w80"></div>
        </div>
      </div>`)
    .join(""));
  // Clear the previous mapping so live check:result events don't splice real
  // cards into the skeletons.
  list._filtered = [];
}

// ── List interactions (select / test / fav / copy) ───────

function handleProxyListClick(listEl) {
  listEl.addEventListener("click", async (e) => {
    const filtered = listEl._filtered || [];
    const copyBtn = e.target.closest(".btn-copy");
    const favBtn = e.target.closest(".btn-fav");
    const blockBtn = e.target.closest(".btn-block");
    const testBtn = e.target.closest(".btn-test");
    const card = e.target.closest(".proxy-card");

    if (copyBtn) {
      e.stopPropagation();
      const proxy = filtered[parseInt(copyBtn.dataset.idx)];
      if (!proxy) return;
      try {
        await navigator.clipboard.writeText(proxy.proxy);
        toast(`Copied ${proxy.proxy}`, "ok");
      } catch (_) {
        toast("Copy failed", "err");
      }
      return;
    }

    if (favBtn) {
      e.stopPropagation();
      const proxy = filtered[parseInt(favBtn.dataset.idx)];
      if (!proxy) return;
      toggleFav(proxy);
      renderProxies();
      renderFavorites();
      return;
    }

    if (blockBtn) {
      e.stopPropagation();
      const proxy = filtered[parseInt(blockBtn.dataset.idx)];
      if (!proxy) return;
      const wasBlocked = isBlocked(proxy);
      await toggleBlock(proxy);
      toast(wasBlocked ? "Proxy unblocked" : "Proxy blocked — auto mode will skip it", "info");
      return;
    }

    if (testBtn) {
      e.stopPropagation();
      const proxy = filtered[parseInt(testBtn.dataset.idx)];
      if (!proxy) return;
      if (checkRunning) {
        toast("A bulk check is running — try again when it finishes", "info");
        return;
      }
      testBtn.textContent = "…";
      testBtn.className = "btn-test testing";
      const result = await send({ action: "checkProxy", proxy });
      if (result) testResults[pKey(proxy)] = result;
      updateCardByKey(pKey(proxy));
      return;
    }

    if (card && !card.classList.contains("skeleton")) {
      const proxy = filtered[parseInt(card.dataset.idx)];
      if (!proxy) return;
      state = (await send({ action: "setActiveProxy", proxy })) || state;
      renderProxies();
      renderFavorites();
      updateStatus();
      renderAutoTab();
    }
  });
}

// ── Background checks (Test All / progress / live events) ─
// Checks run in the background service worker; the popup only reflects their
// progress and can be closed mid-run.

let checkRunning = false;

function progressText(phase, done, total, ok) {
  return phase === "verify" ? `SSL ${done}/${total}` : `${done}/${total} · ${ok} alive`;
}

function setCheckUI(running, done = 0, total = 0, ok = 0, phase = "screen") {
  checkRunning = running;
  $("#btnTestAll").disabled = running;
  $("#btnTestAll").textContent = running ? "Testing…" : "Test All";
  $("#testAllProgress").classList.toggle("hidden", !running);
  if (running && total > 0) {
    $("#progressFill").style.width = `${(done / total) * 100}%`;
    $("#progressText").textContent = progressText(phase, done, total, ok);
  }
}

async function runTestAll() {
  if (checkRunning) return;
  // The worker re-runs the same query and tests every match (up to its cap),
  // not only the rendered slice.
  const { action: _action, limit: _limit, ...filter } = listQuery();
  const res = await send({ action: "checkProxies", filter });
  if (!res) return;
  if (!res.started) {
    const why = { busy: "A check is already running", empty: "No proxies match the filters" }[res.error];
    toast(why || "Couldn't start the check", "err");
    return;
  }
  if (res.matched > res.total) toast(`Testing the first ${res.total} of ${res.matched} matches`, "info");
  setCheckUI(true, 0, res.total, 0, "screen");
  renderCheckStatus({ running: true, phase: "screen", done: 0, total: res.total, ok: 0 });
}

function checkStatusIsLive(cs) {
  return !!cs && cs.running && Date.now() - (cs.updatedAt || 0) < 90000;
}

function renderCheckStatus(live) {
  const el = $("#checkStatusLine");
  const cs = live || state.checkStatus;
  if (live?.running || checkStatusIsLive(cs)) {
    const label = cs.phase === "verify" ? "Verifying SSL" : "Screening";
    el.textContent = `${label}… ${cs.done || 0}/${cs.total || 0} (${cs.ok || 0} ${cs.phase === "verify" ? "ok" : "alive"})`;
    return;
  }
  if (cs?.finishedAt) {
    const m = Math.max(0, Math.round((Date.now() - cs.finishedAt) / 60000));
    el.textContent = `Last check ${m}m ago — ${cs.ok || 0} working`;
    return;
  }
  el.textContent = "No checks yet";
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || !msg.event) return;
  if (msg.event === "check:result") {
    testResults[msg.key] = msg.result;
    updateCardByKey(msg.key);
  } else if (msg.event === "check:progress") {
    setCheckUI(true, msg.done, msg.total, msg.ok, msg.phase);
    renderCheckStatus({ running: true, phase: msg.phase, done: msg.done, total: msg.total, ok: msg.ok });
  } else if (msg.event === "check:done") {
    (async () => {
      state = (await send({ action: "getState" })) || state;
      blocked = state.blocked || {};
      setCheckUI(false);
      renderProxies();
      renderFavorites();
      renderCheckStatus();
      renderAutoCurrent();
      renderBlocked();
      updateStatus();
      if (msg.error) toast(msg.error, "err");
      else if (msg.netDown) toast("Network seems offline — check skipped", "err");
    })();
  } else if (msg.event === "auto:switched") {
    (async () => {
      state = (await send({ action: "getState" })) || state;
      blocked = state.blocked || {};
      renderProxies();
      renderFavorites();
      updateStatus();
      renderAutoTab();
      toast(`Auto: switched to ${msg.proxy.ip}:${msg.proxy.port}`, "ok");
    })();
  } else if (msg.event === "ping:fail") {
    state.pingFails = msg.fails;
    updateStatus();
  } else if (msg.event === "auto:stalled") {
    state.autoStalled = true;
    updateStatus();
    toast("Auto: no proxy matches your conditions", "err");
  }
});

// ── Auto tab ─────────────────────────────────────────────

function renderAutoTab() {
  $("#toggleBgCheck").checked = !!state.bgCheck;
  $("#selInterval").value = String(state.bgCheckIntervalMin || 10);
  $("#toggleAuto").checked = !!state.autoMode;
  const rules = state.autoRules || {};
  $("#chkRequireHttps").checked = rules.requireHttps !== false;
  $("#chkOnlyFavs").checked = !!rules.onlyFavorites;
  $("#selMaxMs").value = String(rules.maxMs || 0);
  $("#autoRulesBlock").classList.toggle("dimmed", !state.autoMode);
  renderAutoCurrent();
  renderBlocked();
  renderCheckStatus();
}

function renderBlocked() {
  const keys = Object.keys(blocked).sort((a, b) => blocked[b] - blocked[a]);
  $("#blockedCount").textContent = keys.length;
  $("#btnUnblockAll").disabled = keys.length === 0;
  if (!keys.length) {
    setHtml($("#blockedList"), '<li class="empty">Nothing blocked.</li>');
    return;
  }
  setHtml(
    $("#blockedList"),
    keys
      .map(
        (k) => `
    <li class="pattern-item">
      <code>${escHtml(k)}</code>
      <button class="pattern-remove" data-key="${escAttr(k)}" title="Unblock">×</button>
    </li>`
      )
      .join("")
  );
}

async function unblock(msg) {
  const res = await send({ action: "unblockProxy", ...msg });
  if (!res) return;
  blocked = res.blocked || {};
  state = (await send({ action: "getState" })) || state;
  renderBlocked();
  renderProxies();
  renderFavorites();
  updateStatus();
}

// The proxy auto mode currently has applied, with a one-click reject.
function renderAutoCurrent() {
  const el = $("#autoCurrent");
  const p = state.activeProxy;
  if (!state.autoMode || !p) {
    el.classList.add("hidden");
    return;
  }
  el.classList.remove("hidden");
  const tr = testResults[pKey(p)];
  const speed = tr?.ok ? ` · ${tr.ms}ms ${tr.httpsOk ? "🔒" : "⚠"}` : "";
  $("#autoCurrentText").textContent = `${flag(p.country)} ${p.ip}:${p.port}${speed}`;
}

async function sendAutoRules() {
  state = (await send({
    action: "setAutoRules",
    rules: {
      countries: [...autoCountries],
      protocols: [...autoProtocols],
      excludeCountries: [...autoCountriesExcluded],
      excludeProtocols: [...autoProtocolsExcluded],
      requireHttps: $("#chkRequireHttps").checked,
      onlyFavorites: $("#chkOnlyFavs").checked,
      maxMs: parseInt($("#selMaxMs").value) || 0,
    },
  })) || state;
  updateStatus();
  renderProxies();
  renderFavorites();
}

function populateAutoCountries() {
  const seen = new Set(listInfo.countries);
  Object.values(favorites).forEach((p) => seen.add(p.country));
  autoCountries.forEach((c) => seen.add(c));
  autoCountriesExcluded.forEach((c) => seen.add(c));
  const options = [...seen].sort().map((cc) => ({ value: cc, label: `${flag(cc)} ${cc}` }));
  $("#msAutoCountry")._ms?.setOptions(options);
}

// ── Sources & filters ────────────────────────────────────

function sourceOptions() {
  return [
    { value: ALL_SOURCES_ID, label: "🌐 All sources" },
    ...Object.entries(SOURCES).map(([id, s]) => ({ value: id, label: s.label })),
  ];
}

function populateCountries() {
  const seen = new Set(listInfo.countries);

  // For server-filtered sources keep every country seen so far selectable.
  if (SOURCES[proxySource]?.serverFilter) {
    const cache = (countryOptionsCache[proxySource] ||= new Set());
    seen.forEach((c) => cache.add(c));
    selectedCountries.forEach((c) => cache.add(c));
    cache.forEach((c) => seen.add(c));
  }

  const options = [...seen].sort().map((cc) => ({ value: cc, label: `${flag(cc)} ${cc}` }));
  $("#msCountry")._ms.setOptions(options);
}

function updateSourceUI() {
  const serverFilter = !!SOURCES[proxySource]?.serverFilter;
  $("#msCountry")._singleSelect = serverFilter;
  $("#msCountry")._ms?.refresh();
  $("#msProtocol")._ms?.refresh();
}

function onFilterChange() {
  saveUi();
  if (SOURCES[proxySource]?.serverFilter) {
    doRefresh(); // filters are applied by the API
    return;
  }
  renderProxies();
}

// ── Refresh ──────────────────────────────────────────────

let refreshing = false;

async function doRefresh() {
  if (refreshing) return;
  refreshing = true;
  $("#btnRefresh").classList.add("spinning");
  renderSkeleton();

  const msg = { action: "fetchProxies", source: proxySource };
  if (SOURCES[proxySource]?.serverFilter) {
    msg.opts = {
      country: selectedCountries[0] || "",
      protocols: selectedProtocols.length ? [...selectedProtocols] : undefined,
    };
  }

  const res = await send(msg);
  await loadState();

  if (res && res.ok === false) {
    toast(`Fetch failed: ${res.error || "network error"}`, "err");
  }

  await renderProxies();
  $("#btnRefresh").classList.remove("spinning");
  refreshing = false;
}

// ── URL rules ────────────────────────────────────────────

function renderPatterns() {
  const patterns = state.urlPatterns || [];
  const list = $("#patternList");
  if (patterns.length === 0) {
    setHtml(list, '<li class="empty">No URL rules yet.</li>');
    return;
  }
  setHtml(list, patterns
    .map(
      (p) => `
    <li class="pattern-item">
      <code>${escHtml(p)}</code>${isDomainRule(p) ? '<span class="rule-kind" title="Matches this domain and all its subdomains">+ subdomains</span>' : ""}
      <button class="pattern-remove" data-pattern="${escAttr(p)}" title="Remove">×</button>
    </li>`
    )
    .join(""));
}

function renderModeUI() {
  const mode = state.proxyMode === "all" ? "all" : "rules";
  $$("#modeSeg .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.mode === mode));
  $("#allSitesWarning").classList.toggle("hidden", mode !== "all");
  $("#chkHttpsOnly").checked = !!state.httpsOnly;
  $("#chkWebRtc").checked = !!state.webrtcProtect;
  $("#rulesBlock").classList.toggle("dimmed", mode === "all");
}

async function addPattern(value) {
  const v = value.trim();
  if (!v) return;
  const res = await send({ action: "addUrlPattern", pattern: v });
  if (!res) return;
  state.urlPatterns = res.patterns;
  renderPatterns();
  updateStatus();
}

// ── Failed-domain → rule unification ─────────────────────

// Scan the active tab's failed requests and let the user pick which domains
// become rules — nothing is added without confirmation.
async function scanFailedDomains() {
  let tab;
  try {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch (_) {}
  if (!tab) {
    toast("No active tab", "err");
    return;
  }
  const res = await send({ action: "getFailures", tabId: tab.id });
  if (!res) return;
  const existing = state.urlPatterns || [];
  const covered = (host) => existing.some((r) => ruleMatches(r, `https://${host}/`));
  const groups = groupFailures(res.failures || [], covered);
  if (!(res.failures || []).length) {
    toast("No failed requests on this page — reload it, then try again", "info");
    return;
  }
  if (!groups.length) {
    toast("Those domains are already covered by your rules", "info");
    return;
  }
  showFailedPanel(groups);
}

function showFailedPanel(groups) {
  const panel = $("#failedPanel");
  setHtml(
    $("#failedList"),
    groups
      .map(
        (g) => `
    <label class="failed-item" title="${escAttr(g.errors.join(", "))}">
      <input type="checkbox" value="${escAttr(g.rule)}" checked />
      <span class="failed-rule">${escHtml(g.rule)}</span>
      <span class="failed-meta">${g.count}× · ${escHtml(g.hosts.slice(0, 3).join(", "))}${g.hosts.length > 3 ? "…" : ""}</span>
    </label>`
      )
      .join("")
  );
  panel.classList.remove("hidden");
}

function hideFailedPanel() {
  $("#failedPanel").classList.add("hidden");
  setHtml($("#failedList"), "");
}

async function addSelectedFailed() {
  const picked = $$("#failedList input:checked").map((i) => i.value);
  hideFailedPanel();
  if (!picked.length) return;
  const r = await send({ action: "addUrlPattern", patterns: picked });
  if (!r) return;
  state.urlPatterns = r.patterns;
  renderPatterns();
  updateStatus();
  const note = state.proxyMode === "all" ? " (switch to “Only URL rules” to use them)" : "";
  toast(`Added ${picked.length} domain${picked.length > 1 ? "s" : ""}${note}`, "ok");
}

// ── Event wiring ─────────────────────────────────────────

function bindEvents() {
  $$(".tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      $$(".tab").forEach((b) => b.classList.remove("active"));
      $$(".tab-content").forEach((s) => s.classList.remove("active"));
      btn.classList.add("active");
      $(`#tab-${btn.dataset.tab}`).classList.add("active");
    });
  });

  $("#toggleEnabled").addEventListener("change", async (e) => {
    state = (await send({ action: "setEnabled", enabled: e.target.checked })) || state;
    updateStatus();
  });

  handleProxyListClick($("#proxyList"));
  handleProxyListClick($("#favList"));

  $("#btnRefresh").addEventListener("click", doRefresh);
  $("#btnTestAll").addEventListener("click", runTestAll);

  // Background broadcasts "check:done" after aborting, which resets the UI.
  $("#btnStopTest").addEventListener("click", () => send({ action: "abortCheck" }));

  $("#toggleBgCheck").addEventListener("change", async (e) => {
    state = (await send({
      action: "setBgCheck",
      enabled: e.target.checked,
      intervalMin: parseInt($("#selInterval").value) || 10,
    })) || state;
    renderAutoTab();
  });

  $("#selInterval").addEventListener("change", async (e) => {
    state = (await send({
      action: "setBgCheck",
      enabled: $("#toggleBgCheck").checked,
      intervalMin: parseInt(e.target.value) || 10,
    })) || state;
  });

  $("#toggleAuto").addEventListener("change", async (e) => {
    state = (await send({ action: "setAutoMode", enabled: e.target.checked })) || state;
    renderAutoTab();
    updateStatus();
    renderProxies();
    renderFavorites();
  });

  $("#btnCheckNow").addEventListener("click", async () => {
    const res = await send({ action: "runCheckNow" });
    if (res && !res.started) toast("A check is already running", "err");
  });

  $("#btnBlockCurrent").addEventListener("click", async () => {
    const p = state.activeProxy;
    if (!p) return;
    // Blocking the active proxy under auto mode makes the background fail over
    // to the next best (or report stalled); the broadcast refreshes the rest.
    await send({ action: "blockProxy", proxy: p });
    state = (await send({ action: "getState" })) || state;
    blocked = state.blocked || {};
    renderProxies();
    renderFavorites();
    updateStatus();
    renderAutoTab();
    toast("Blocked — switching to another proxy…", "info");
  });

  $("#chkRequireHttps").addEventListener("change", sendAutoRules);
  $("#chkOnlyFavs").addEventListener("change", sendAutoRules);
  $("#selMaxMs").addEventListener("change", sendAutoRules);

  let searchTimer;
  $("#inputSearch").addEventListener("input", (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTerm = e.target.value.trim();
      renderProxies();
    }, 150);
  });

  $$("#modeSeg .seg-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      state = (await send({ action: "setProxyMode", mode: btn.dataset.mode })) || state;
      renderModeUI();
      updateStatus();
    });
  });

  $("#chkHttpsOnly").addEventListener("change", async (e) => {
    state = (await send({ action: "setProtection", httpsOnly: e.target.checked })) || state;
    renderModeUI();
  });

  $("#chkWebRtc").addEventListener("change", async (e) => {
    let on = e.target.checked;
    if (on) {
      // Optional permission, requested on this click (needs the user gesture).
      try {
        on = await chrome.permissions.request({ permissions: ["privacy"] });
      } catch (_) {
        on = false;
      }
      if (!on) toast("WebRTC protection needs the privacy permission", "err");
    }
    state = (await send({ action: "setProtection", webrtcProtect: on })) || state;
    renderModeUI();
  });

  $("#blockedList").addEventListener("click", (e) => {
    const btn = e.target.closest(".pattern-remove");
    if (btn) unblock({ key: btn.dataset.key });
  });
  $("#btnUnblockAll").addEventListener("click", () => unblock({ all: true }));

  $("#btnAddPattern").addEventListener("click", () => {
    const input = $("#inputPattern");
    addPattern(input.value);
    input.value = "";
  });

  $("#inputPattern").addEventListener("keydown", (e) => {
    if (e.key === "Enter") $("#btnAddPattern").click();
  });

  $("#btnAddCurrentSite").addEventListener("click", async () => {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const host = new URL(tab.url).hostname;
      if (!host) throw new Error("no host");
      await addPattern(host.replace(/^www\./, ""));
      toast(`Rule added for ${host}`, "ok");
    } catch (_) {
      toast("Can't add a rule for this tab", "err");
    }
  });

  $("#btnAddFailed").addEventListener("click", scanFailedDomains);
  $("#btnFailedAdd").addEventListener("click", addSelectedFailed);
  $("#btnFailedCancel").addEventListener("click", hideFailedPanel);

  $("#patternList").addEventListener("click", async (e) => {
    const btn = e.target.closest(".pattern-remove");
    if (!btn) return;
    const res = await send({ action: "removeUrlPattern", pattern: btn.dataset.pattern });
    if (!res) return;
    state.urlPatterns = res.patterns;
    renderPatterns();
    updateStatus();
  });

  $("#btnClearFavs").addEventListener("click", () => {
    if (Object.keys(favorites).length === 0) return;
    favorites = {};
    saveFavorites();
    renderFavorites();
    renderProxies();
    toast("Favorites cleared", "info");
  });

  document.addEventListener("click", closeAllDropdowns);
}

// ── Init ─────────────────────────────────────────────────

(async () => {
  await Promise.all([loadState(), restoreUi(), restoreFavorites(), loadTestResults()]);

  selectedSource.push(proxySource);
  autoCountries.push(...(state.autoRules?.countries || []));
  autoProtocols.push(...(state.autoRules?.protocols || []));
  autoCountriesExcluded.push(...(state.autoRules?.excludeCountries || []));
  autoProtocolsExcluded.push(...(state.autoRules?.excludeProtocols || []));

  const msSource = $("#msSource");
  msSource._singleSelect = true;
  initMultiSelect(msSource, {
    options: sourceOptions(),
    selected: selectedSource,
    onChange: async () => {
      snapshotFilters();
      proxySource = selectedSource[0];
      loadFiltersForSource(proxySource);
      updateSourceUI();
      await saveUi();
      await doRefresh();
    },
    placeholder: "Source",
    required: true,
  });

  initMultiSelect($("#msCountry"), {
    options: [],
    selected: selectedCountries,
    onChange: onFilterChange,
    placeholder: "All countries",
  });

  const PROTOCOL_OPTIONS = [
    { value: "http", label: "HTTP" },
    { value: "https", label: "HTTPS" },
    { value: "socks4", label: "SOCKS4" },
    { value: "socks5", label: "SOCKS5" },
  ];

  initMultiSelect($("#msProtocol"), {
    options: PROTOCOL_OPTIONS,
    selected: selectedProtocols,
    onChange: onFilterChange,
    placeholder: "All protocols",
  });

  initMultiSelect($("#msAutoCountry"), {
    options: [],
    selected: autoCountries,
    excluded: autoCountriesExcluded,
    tristate: true,
    clearable: true,
    onChange: sendAutoRules,
    placeholder: "All countries",
  });

  initMultiSelect($("#msAutoProtocol"), {
    options: PROTOCOL_OPTIONS,
    selected: autoProtocols,
    excluded: autoProtocolsExcluded,
    tristate: true,
    onChange: sendAutoRules,
    placeholder: "All protocols",
  });

  bindEvents();
  updateSourceUI();
  updateStatus();
  populateCountries();
  populateAutoCountries();
  renderPatterns();
  renderModeUI();
  renderFavorites();
  renderAutoTab();

  // A background check may already be running — restore the progress UI.
  if (checkStatusIsLive(state.checkStatus)) {
    const cs = state.checkStatus;
    setCheckUI(true, cs.done || 0, cs.total || 0, cs.ok || 0, cs.phase);
  }

  // Refetch if the saved source differs from what background last fetched,
  // nothing is cached yet, or the list is stale.
  await renderProxies();
  const stale = Date.now() - (listInfo.lastFetch || 0) > LIST_STALE_MS;
  if (proxySource !== (state.proxySource || "proxifly") || listInfo.total === 0 || stale) {
    await doRefresh();
  }
})();
