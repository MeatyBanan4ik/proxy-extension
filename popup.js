// ── Proxy Switcher Popup ─────────────────────────────────

import { SOURCES, ALL_SOURCES_ID } from "./sources.js";
import { initMultiSelect, closeAllDropdowns } from "./multiselect.js";

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const LIST_LIMIT = 200;

function flag(cc) {
  if (!cc || cc === "??" || cc.length !== 2) return "🌍";
  return String.fromCodePoint(
    ...[...cc.toUpperCase()].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65)
  );
}

function escHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function escAttr(s) {
  return String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

// Unique key for a proxy: same ip:port can appear with different protocols.
const pKey = (p) => `${p.protocol}://${p.proxy}`;

// ── State ────────────────────────────────────────────────

let state = {};
let allProxies = [];
let testResults = {}; // pKey → { ok, ms, error }, persisted in session storage
let favorites = {}; // pKey → proxy object
let proxySource = "proxifly";
let searchTerm = "";

// Per-source filters; arrays below are live references used by the dropdowns.
let filters = {};
const selectedSource = [];
const selectedCountries = [];
const selectedProtocols = [];

// Union of countries ever seen per server-filtered source, so narrowing the
// geonode list to one country doesn't wipe the other options from the picker.
const countryOptionsCache = {};

// ── Messaging ────────────────────────────────────────────

const send = (msg) => new Promise((r) => chrome.runtime.sendMessage(msg, r));

async function loadState() {
  state = await send({ action: "getState" });
  allProxies = state.proxies || [];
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
  const data = await chrome.storage.local.get(["_ui", "_proxySource", "_filters"]);
  if (data._ui) {
    proxySource = data._ui.source || proxySource;
    filters = data._ui.filters || {};
  } else {
    // migrate from the pre-2.0 keys
    if (data._proxySource) proxySource = data._proxySource;
    if (data._filters) filters = data._filters;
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

async function saveTestResults() {
  try { await chrome.storage.session.set({ testResults }); } catch (_) {}
}

async function restoreTestResults() {
  try {
    const data = await chrome.storage.session.get("testResults");
    if (data.testResults) testResults = data.testResults;
  } catch (_) {}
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

  if (!state.enabled) {
    line.textContent = "Proxy OFF";
    line.className = "status off";
    return;
  }
  if (!state.activeProxy) {
    line.textContent = "ON — no proxy selected";
    line.className = "status warn";
    return;
  }
  if (state.proxyMode !== "all" && (state.urlPatterns || []).length === 0) {
    line.textContent = "ON — add URL rules or switch to All sites";
    line.className = "status warn";
    return;
  }
  const p = state.activeProxy;
  const scope = state.proxyMode === "all" ? "all sites" : `${state.urlPatterns.length} rule${state.urlPatterns.length > 1 ? "s" : ""}`;
  line.textContent = `ON — ${flag(p.country)} ${p.ip}:${p.port} · ${scope}`;
  line.className = "status on";
}

// ── Filtering & sorting ──────────────────────────────────

function getVisibleProxies() {
  let list = allProxies;
  const serverFilter = SOURCES[proxySource]?.serverFilter;

  if (!serverFilter) {
    if (selectedCountries.length > 0) {
      const s = new Set(selectedCountries);
      list = list.filter((p) => s.has(p.country));
    }
    if (selectedProtocols.length > 0) {
      const s = new Set(selectedProtocols);
      list = list.filter((p) => s.has(p.protocol));
    }
  }

  if (searchTerm) {
    const q = searchTerm.toLowerCase();
    list = list.filter(
      (p) =>
        p.proxy.includes(q) ||
        p.country.toLowerCase().includes(q) ||
        (p.city && p.city.toLowerCase().includes(q))
    );
  }

  // Working first (fastest on top), then untested (best score first), then failed.
  list = list.slice().sort((a, b) => {
    const ra = testResults[pKey(a)], rb = testResults[pKey(b)];
    const aOk = ra?.ok ? 1 : 0, bOk = rb?.ok ? 1 : 0;
    if (aOk !== bOk) return bOk - aOk;
    if (aOk && bOk) return (ra.ms || 9999) - (rb.ms || 9999);
    const aT = ra ? 1 : 0, bT = rb ? 1 : 0;
    if (aT !== bT) return aT - bT;
    return (b.score || 0) - (a.score || 0);
  });

  return { visible: list.slice(0, LIST_LIMIT), matched: list.length };
}

// ── Proxy card (shared by list & favorites) ──────────────

function speedClass(ms) {
  if (ms < 2000) return "ok";
  if (ms < 5000) return "slow";
  return "slow";
}

function anonBadge(a) {
  if (!a) return "";
  const cls = a === "elite" ? "anon-elite" : a === "anonymous" ? "anon-anon" : "anon-transparent";
  return `<span class="badge ${cls}">${escHtml(a)}</span>`;
}

function renderCard(p, i, { showSource = false } = {}) {
  const key = pKey(p);
  const sel = state.activeProxy && pKey(state.activeProxy) === key ? "selected" : "";
  const tr = testResults[key];
  const btnClass = tr ? (tr.ok ? `btn-test ok ${speedClass(tr.ms)}` : "btn-test fail") : "btn-test";
  const btnText = tr ? (tr.ok ? `${tr.ms}ms` : "Fail") : "Test";
  const favClass = isFav(p) ? "btn-fav is-fav" : "btn-fav";
  const place = p.country + (p.city ? " · " + escHtml(p.city) : "");
  const srcTag = showSource && p.source ? `<span class="src-tag">${escHtml(SOURCES[p.source]?.label || p.source)}</span>` : "";

  return `
  <div class="proxy-card ${sel}" data-idx="${i}">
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
        ${srcTag}
      </div>
    </div>
    <button class="${favClass}" data-idx="${i}" title="Favorite">★</button>
    <button class="${btnClass}" data-idx="${i}" title="Test proxy">${btnText}</button>
  </div>`;
}

// ── Render lists ─────────────────────────────────────────

function renderProxies() {
  const { visible, matched } = getVisibleProxies();
  const showSource = proxySource === ALL_SOURCES_ID;

  $("#shownCount").textContent = visible.length + (matched > LIST_LIMIT ? "+" : "");
  $("#totalCount").textContent = allProxies.length;

  const tested = visible.filter((p) => testResults[pKey(p)]);
  const working = tested.filter((p) => testResults[pKey(p)]?.ok);

  let sub = "";
  if (tested.length > 0) {
    sub = `· ${working.length} working / ${tested.length} tested`;
  } else if (state.lastFetch) {
    sub = `· updated ${Math.max(0, Math.round((Date.now() - state.lastFetch) / 60000))}m ago`;
  }
  $("#lastFetch").textContent = sub;

  const list = $("#proxyList");
  if (visible.length === 0) {
    list.innerHTML = '<div class="empty">No proxies found.<br>Try another source or click ⟳ to refresh.</div>';
    list._filtered = [];
    return;
  }

  list.innerHTML = visible.map((p, i) => renderCard(p, i, { showSource })).join("");
  list._filtered = visible;
}

function renderFavorites() {
  const favs = Object.values(favorites);
  $("#favCount").textContent = favs.length;

  const list = $("#favList");
  if (favs.length === 0) {
    list.innerHTML = '<div class="empty">No favorites yet.<br>Star ★ a proxy to keep it here.</div>';
    list._filtered = [];
    return;
  }

  list.innerHTML = favs.map((p, i) => renderCard(p, i, { showSource: true })).join("");
  list._filtered = favs;
}

function renderSkeleton() {
  $("#proxyList").innerHTML = Array.from({ length: 6 })
    .map(() => `
      <div class="proxy-card skeleton">
        <span class="sk sk-flag"></span>
        <div class="proxy-info">
          <div class="sk sk-line w60"></div>
          <div class="sk sk-line w80"></div>
        </div>
      </div>`)
    .join("");
}

// ── List interactions (select / test / fav / copy) ───────

function handleProxyListClick(listEl) {
  listEl.addEventListener("click", async (e) => {
    const filtered = listEl._filtered || [];
    const copyBtn = e.target.closest(".btn-copy");
    const favBtn = e.target.closest(".btn-fav");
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

    if (testBtn) {
      e.stopPropagation();
      const proxy = filtered[parseInt(testBtn.dataset.idx)];
      if (!proxy) return;
      testBtn.textContent = "…";
      testBtn.className = "btn-test testing";
      const result = await send({ action: "testProxy", proxy });
      testResults[pKey(proxy)] = result;
      saveTestResults();
      testBtn.textContent = result.ok ? `${result.ms}ms` : "Fail";
      testBtn.className = result.ok ? "btn-test ok" : "btn-test fail";
      return;
    }

    if (card && !card.classList.contains("skeleton")) {
      const proxy = filtered[parseInt(card.dataset.idx)];
      if (!proxy) return;
      state = await send({ action: "setActiveProxy", proxy });
      renderProxies();
      renderFavorites();
      updateStatus();
    }
  });
}

// ── Test All ─────────────────────────────────────────────

let testAllRunning = false;
let testAllAbort = false;

function resetTestAllUI() {
  $("#btnTestAll").disabled = false;
  $("#btnTestAll").textContent = "Test All";
  $("#testAllProgress").classList.add("hidden");
}

async function runTestAll() {
  if (testAllRunning) return;
  const { visible } = getVisibleProxies();
  if (visible.length === 0) return;

  testAllRunning = true;
  testAllAbort = false;
  $("#btnTestAll").disabled = true;
  $("#btnTestAll").textContent = "Testing…";
  $("#testAllProgress").classList.remove("hidden");

  const total = visible.length;
  let done = 0, okCount = 0;

  for (const p of visible) {
    if (testAllAbort) break;

    const listEl = $("#proxyList");
    const idx = (listEl._filtered || []).findIndex((fp) => pKey(fp) === pKey(p));
    const btn = idx >= 0 ? listEl.querySelectorAll(".proxy-card")[idx]?.querySelector(".btn-test") : null;
    if (btn) { btn.textContent = "…"; btn.className = "btn-test testing"; }

    const result = await send({ action: "testProxy", proxy: p });
    if (testAllAbort) break;

    testResults[pKey(p)] = result;
    done++;
    if (result.ok) okCount++;

    $("#progressFill").style.width = `${(done / total) * 100}%`;
    $("#progressText").textContent = `${done}/${total} (${okCount} ok)`;

    if (btn) {
      btn.textContent = result.ok ? `${result.ms}ms` : "Fail";
      btn.className = result.ok ? "btn-test ok" : "btn-test fail";
    }
  }

  saveTestResults();
  testAllRunning = false;
  resetTestAllUI();
  renderProxies();
}

// ── Sources & filters ────────────────────────────────────

function sourceOptions() {
  return [
    { value: ALL_SOURCES_ID, label: "🌐 All sources" },
    ...Object.entries(SOURCES).map(([id, s]) => ({ value: id, label: s.label })),
  ];
}

function populateCountries() {
  const seen = new Set(allProxies.map((p) => p.country));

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

  populateCountries();
  renderProxies();
  $("#btnRefresh").classList.remove("spinning");
  refreshing = false;
}

// ── URL rules ────────────────────────────────────────────

function renderPatterns() {
  const patterns = state.urlPatterns || [];
  const list = $("#patternList");
  if (patterns.length === 0) {
    list.innerHTML = '<li class="empty">No URL rules yet.</li>';
    return;
  }
  list.innerHTML = patterns
    .map(
      (p) => `
    <li class="pattern-item">
      <code>${escHtml(p)}</code>
      <button class="pattern-remove" data-pattern="${escAttr(p)}" title="Remove">×</button>
    </li>`
    )
    .join("");
}

function renderModeUI() {
  const mode = state.proxyMode === "all" ? "all" : "rules";
  $$("#modeSeg .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.mode === mode));
  $("#rulesBlock").classList.toggle("dimmed", mode === "all");
}

async function addPattern(value) {
  const v = value.trim();
  if (!v) return;
  const res = await send({ action: "addUrlPattern", pattern: v });
  state.urlPatterns = res.patterns;
  renderPatterns();
  updateStatus();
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
    state = await send({ action: "setEnabled", enabled: e.target.checked });
    updateStatus();
  });

  handleProxyListClick($("#proxyList"));
  handleProxyListClick($("#favList"));

  $("#btnRefresh").addEventListener("click", doRefresh);
  $("#btnTestAll").addEventListener("click", runTestAll);

  $("#btnStopTest").addEventListener("click", async () => {
    testAllAbort = true;
    testAllRunning = false;
    await send({ action: "abortTest" });
    resetTestAllUI();
    renderProxies();
  });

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
      state = await send({ action: "setProxyMode", mode: btn.dataset.mode });
      renderModeUI();
      updateStatus();
    });
  });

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
      await addPattern(`*://*.${host.replace(/^www\./, "")}/*`);
      toast(`Rule added for ${host}`, "ok");
    } catch (_) {
      toast("Can't add a rule for this tab", "err");
    }
  });

  $("#patternList").addEventListener("click", async (e) => {
    const btn = e.target.closest(".pattern-remove");
    if (!btn) return;
    const res = await send({ action: "removeUrlPattern", pattern: btn.dataset.pattern });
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
  await Promise.all([loadState(), restoreUi(), restoreFavorites(), restoreTestResults()]);

  selectedSource.push(proxySource);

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

  initMultiSelect($("#msProtocol"), {
    options: [
      { value: "http", label: "HTTP" },
      { value: "https", label: "HTTPS" },
      { value: "socks4", label: "SOCKS4" },
      { value: "socks5", label: "SOCKS5" },
    ],
    selected: selectedProtocols,
    onChange: onFilterChange,
    placeholder: "All protocols",
  });

  bindEvents();
  updateSourceUI();
  updateStatus();
  populateCountries();
  renderPatterns();
  renderModeUI();
  renderFavorites();

  // Refetch if the saved source differs from what background last fetched,
  // or nothing is cached yet.
  if (proxySource !== (state.proxySource || "proxifly") || allProxies.length === 0) {
    await doRefresh();
  } else {
    renderProxies();
  }
})();
