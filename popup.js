// ── Proxifly Popup ──────────────────────────────────────

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

function flag(cc) {
  if (!cc || cc === "??" || cc.length !== 2) return "\u{1F30D}";
  return String.fromCodePoint(
    ...[...cc.toUpperCase()].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65)
  );
}

function escHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function escAttr(s) {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

// ── State ────────────────────────────────────────────────

let state = {};
let allProxies = [];
let testResults = {};
let proxySource = "proxifly";
let favorites = {}; // key: "ip:port" → proxy object

// Per-source filters (persisted separately)
let filters = {
  proxifly: { countries: [], protocols: [] },
  geonode:  { countries: [], protocols: [] },
};

// Active filter arrays — always point to current source
let selectedCountries = [];
let selectedProtocols = [];

// ── Messaging ────────────────────────────────────────────

const send = (msg) => new Promise((r) => chrome.runtime.sendMessage(msg, r));

async function loadState() {
  state = await send({ action: "getState" });
  allProxies = state.proxies || [];
}

// ── Filter persistence ───────────────────────────────────

function snapshotFilters() {
  filters[proxySource].countries = [...selectedCountries];
  filters[proxySource].protocols = [...selectedProtocols];
}

function loadFiltersForSource(src) {
  const f = filters[src] || { countries: [], protocols: [] };
  selectedCountries.length = 0;
  selectedProtocols.length = 0;
  selectedCountries.push(...f.countries);
  selectedProtocols.push(...f.protocols);
}

async function saveFilters() {
  snapshotFilters();
  await chrome.storage.local.set({ _proxySource: proxySource, _filters: filters });
}

async function restoreFilters() {
  const data = await chrome.storage.local.get(["_proxySource", "_filters"]);
  if (data._proxySource) proxySource = data._proxySource;
  if (data._filters) filters = data._filters;
  loadFiltersForSource(proxySource);
}

// ── Favorites persistence ────────────────────────────────

async function saveFavorites() {
  await chrome.storage.local.set({ _favorites: favorites });
}

async function restoreFavorites() {
  const data = await chrome.storage.local.get("_favorites");
  if (data._favorites) favorites = data._favorites;
}

function isFav(proxy) { return !!favorites[proxy.proxy]; }

function toggleFav(proxy) {
  if (favorites[proxy.proxy]) {
    delete favorites[proxy.proxy];
  } else {
    favorites[proxy.proxy] = { ...proxy };
  }
  saveFavorites();
}

// ── Multi-Select Component ───────────────────────────────

function initMultiSelect(container, { options, selected, onChange }) {
  const header = container.querySelector(".ms-header");
  const label = container.querySelector(".ms-label");
  const optionsEl = container.querySelector(".ms-options");
  const searchInput = container.querySelector(".ms-search");

  let allOptions = options;
  let searchTerm = "";

  function updateLabel() {
    if (selected.length === 0) {
      label.textContent = container._singleSelect
        ? "Select country"
        : container.id === "msCountry" ? "All countries" : "All protocols";
    } else if (selected.length <= 2) {
      label.textContent = selected
        .map((v) => allOptions.find((o) => o.value === v)?.label || v)
        .join(", ");
    } else {
      label.textContent = `${selected.length} selected`;
    }
  }

  function renderOptions() {
    const list = searchTerm
      ? allOptions.filter((o) => o.label.toLowerCase().includes(searchTerm.toLowerCase()))
      : allOptions;

    optionsEl.innerHTML = list
      .map((o) => {
        const sel = selected.includes(o.value) ? "selected" : "";
        return `<div class="ms-option ${sel}" data-value="${escAttr(o.value)}">
          <span class="ms-check">\u2713</span>
          <span>${escHtml(o.label)}</span>
        </div>`;
      })
      .join("");
  }

  function refresh() { updateLabel(); renderOptions(); }

  header.addEventListener("click", (e) => {
    e.stopPropagation();
    const wasOpen = container.classList.contains("open");
    $$(".multi-select").forEach((ms) => ms.classList.remove("open"));
    if (!wasOpen) {
      container.classList.add("open");
      if (searchInput) { searchInput.value = ""; searchTerm = ""; renderOptions(); setTimeout(() => searchInput.focus(), 0); }
    }
  });

  if (searchInput) {
    searchInput.addEventListener("input", (e) => { searchTerm = e.target.value; renderOptions(); });
    searchInput.addEventListener("click", (e) => e.stopPropagation());
  }

  optionsEl.addEventListener("click", (e) => {
    e.stopPropagation();
    const opt = e.target.closest(".ms-option");
    if (!opt) return;
    const value = opt.dataset.value;

    if (container._singleSelect) {
      const was = selected.indexOf(value);
      selected.length = 0;
      if (was < 0) selected.push(value);
      refresh(); onChange(selected);
      container.classList.remove("open");
      return;
    }

    const idx = selected.indexOf(value);
    idx >= 0 ? selected.splice(idx, 1) : selected.push(value);
    refresh(); onChange(selected);
  });

  container._ms = {
    setOptions(newOpts) {
      allOptions = newOpts;
      const valid = new Set(newOpts.map((o) => o.value));
      for (let i = selected.length - 1; i >= 0; i--) {
        if (!valid.has(selected[i])) selected.splice(i, 1);
      }
      refresh();
    },
    refresh,
  };

  refresh();
}

// ── Tabs ─────────────────────────────────────────────────

$$(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    $$(".tab").forEach((b) => b.classList.remove("active"));
    $$(".tab-content").forEach((s) => s.classList.remove("active"));
    btn.classList.add("active");
    $(`#tab-${btn.dataset.tab}`).classList.add("active");
  });
});

// ── Toggle ───────────────────────────────────────────────

$("#toggleEnabled").addEventListener("change", async (e) => {
  state = await send({ action: "setEnabled", enabled: e.target.checked });
  updateStatus();
});

function updateStatus() {
  const on = state.enabled && state.activeProxy;
  const line = $("#statusLine");
  line.textContent = on ? `Proxy ON \u2014 ${state.activeProxy.ip}:${state.activeProxy.port}` : "Proxy OFF";
  line.className = `status ${on ? "on" : "off"}`;
  $("#toggleEnabled").checked = !!state.enabled;
}

// ── Country filter ───────────────────────────────────────

function populateCountries() {
  const options = [...new Set(allProxies.map((p) => p.country))]
    .sort()
    .map((cc) => ({ value: cc, label: `${flag(cc)} ${cc}` }));
  $("#msCountry")._ms.setOptions(options);
}

// ── Filtering & sorting ─────────────────────────────────

function getVisibleProxies() {
  let list = allProxies;

  // For proxifly, filter client-side; for geonode, API already filtered
  if (proxySource !== "geonode") {
    if (selectedCountries.length > 0) {
      const s = new Set(selectedCountries);
      list = list.filter((p) => s.has(p.country));
    }
    if (selectedProtocols.length > 0) {
      const s = new Set(selectedProtocols);
      list = list.filter((p) => s.has(p.protocol));
    }
  }

  // Sort: working first (by speed), then untested (by score), then failed
  list = list.slice().sort((a, b) => {
    const ra = testResults[a.proxy], rb = testResults[b.proxy];
    const aOk = ra?.ok ? 1 : 0, bOk = rb?.ok ? 1 : 0;
    if (aOk !== bOk) return bOk - aOk;
    if (aOk && bOk) return (ra.ms || 9999) - (rb.ms || 9999);
    const aT = ra ? 1 : 0, bT = rb ? 1 : 0;
    if (aT !== bT) return aT - bT;
    return (b.score || 0) - (a.score || 0);
  });

  return list.slice(0, 200);
}

// ── Render proxy card (shared) ───────────────────────────

function renderCard(p, i) {
  const sel = state.activeProxy?.proxy === p.proxy ? "selected" : "";
  const tr = testResults[p.proxy];
  const btnClass = tr ? (tr.ok ? "btn-test ok" : "btn-test fail") : "btn-test";
  const btnText = tr ? (tr.ok ? `${tr.ms}ms` : "Fail") : "Test";
  const favClass = isFav(p) ? "btn-fav is-fav" : "btn-fav";

  return `
  <div class="proxy-card ${sel}" data-idx="${i}">
    <span class="proxy-flag">${flag(p.country)}</span>
    <div class="proxy-info">
      <div class="proxy-addr">${p.ip}:${p.port}</div>
      <div class="proxy-meta">
        <span class="badge badge-${p.protocol}">${p.protocol}</span>
        <span>${p.country}${p.city !== "Unknown" ? " \u00B7 " + p.city : ""}</span>
        <span>score ${p.score ?? "\u2013"}</span>
        ${p.anonymity ? `<span>${p.anonymity}</span>` : ""}
      </div>
    </div>
    <button class="${favClass}" data-idx="${i}" title="Favorite">\u2605</button>
    <button class="${btnClass}" data-idx="${i}" title="Test proxy">${btnText}</button>
  </div>`;
}

// ── Render proxy list ────────────────────────────────────

function renderProxies() {
  const show = getVisibleProxies();

  $("#shownCount").textContent = show.length + (allProxies.length > 200 ? "+" : "");
  $("#totalCount").textContent = allProxies.length;

  const tested = show.filter((p) => testResults[p.proxy]);
  const working = tested.filter((p) => testResults[p.proxy]?.ok);

  if (state.lastFetch) {
    const ago = Math.round((Date.now() - state.lastFetch) / 60000);
    $("#lastFetch").textContent = tested.length > 0
      ? `\u00B7 ${working.length} working / ${tested.length} tested`
      : `\u00B7 updated ${ago}m ago`;
  }

  const list = $("#proxyList");
  if (show.length === 0) {
    list.innerHTML = '<div class="empty">No proxies found. Click \u27F3 to refresh.</div>';
    return;
  }

  list.innerHTML = show.map((p, i) => renderCard(p, i)).join("");
  list._filtered = show;
}

// ── Render favorites list ────────────────────────────────

function renderFavorites() {
  const favs = Object.values(favorites);
  $("#favCount").textContent = favs.length;

  const list = $("#favList");
  if (favs.length === 0) {
    list.innerHTML = '<div class="empty">No favorites yet. Star a proxy to save it here.</div>';
    return;
  }

  list.innerHTML = favs.map((p, i) => renderCard(p, i)).join("");
  list._filtered = favs;
}

// ── Event: select / test / fav proxy ─────────────────────

function handleProxyListClick(listEl) {
  listEl.addEventListener("click", async (e) => {
    const filtered = listEl._filtered || [];
    const favBtn = e.target.closest(".btn-fav");
    const testBtn = e.target.closest(".btn-test");
    const card = e.target.closest(".proxy-card");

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
      testBtn.textContent = "\u2026"; testBtn.className = "btn-test testing";
      const result = await send({ action: "testProxy", proxy });
      testResults[proxy.proxy] = result;
      testBtn.textContent = result.ok ? `${result.ms}ms` : "Fail";
      testBtn.className = result.ok ? "btn-test ok" : "btn-test fail";
      return;
    }

    if (card) {
      const proxy = filtered[parseInt(card.dataset.idx)];
      if (!proxy) return;
      state = await send({ action: "setActiveProxy", proxy });
      renderProxies();
      renderFavorites();
      updateStatus();
    }
  });
}

handleProxyListClick($("#proxyList"));
handleProxyListClick($("#favList"));

// ── Filter changes ───────────────────────────────────────

function onFilterChange() {
  if (proxySource === "geonode") {
    // Geonode filters server-side — refetch
    saveFilters();
    doRefresh();
    return;
  }
  renderProxies();
  resetTestAll();
  saveFilters();
}

// ── Test All ─────────────────────────────────────────────

let testAllRunning = false;
let testAllAbort = false;

function resetTestAll() {
  testAllRunning = false;
  testAllAbort = false;
  $("#btnTestAll").disabled = false;
  $("#btnTestAll").textContent = "Test All";
  $("#testAllProgress").classList.add("hidden");
}

$("#btnTestAll").addEventListener("click", async () => {
  if (testAllRunning) return;
  const proxies = getVisibleProxies();
  if (proxies.length === 0) return;

  testAllRunning = true;
  testAllAbort = false;
  $("#btnTestAll").disabled = true;
  $("#btnTestAll").textContent = "Testing\u2026";
  $("#testAllProgress").classList.remove("hidden");

  const total = proxies.length;
  let done = 0, okCount = 0;

  for (const p of proxies) {
    if (testAllAbort) break;

    const cards = $("#proxyList").querySelectorAll(".proxy-card");
    const currentFiltered = $("#proxyList")._filtered || [];
    const idx = currentFiltered.findIndex((fp) => fp.proxy === p.proxy);
    const btn = idx >= 0 && cards[idx] ? cards[idx].querySelector(".btn-test") : null;
    if (btn) { btn.textContent = "\u2026"; btn.className = "btn-test testing"; }

    const result = await send({ action: "testProxy", proxy: p });
    testResults[p.proxy] = result;
    done++;
    if (result.ok) okCount++;

    $("#progressFill").style.width = `${(done / total) * 100}%`;
    $("#progressText").textContent = `${done}/${total} (${okCount} ok)`;

    if (btn) {
      btn.textContent = result.ok ? `${result.ms}ms` : "Fail";
      btn.className = result.ok ? "btn-test ok" : "btn-test fail";
    }
  }

  testAllRunning = false;
  $("#btnTestAll").disabled = false;
  $("#btnTestAll").textContent = "Test All";
  renderProxies();
  setTimeout(() => { if (!testAllRunning) $("#testAllProgress").classList.add("hidden"); }, 3000);
});

$("#btnStopTest").addEventListener("click", async () => {
  testAllAbort = true;
  await send({ action: "abortTestAll" });
  resetTestAll();
  renderProxies();
});

// ── Source switcher ───────────────────────────────────────

function updateSourceUI() {
  $$(".source-btn").forEach((b) => b.classList.toggle("active", b.dataset.source === proxySource));
  $("#msCountry")._singleSelect = proxySource === "geonode";
  if ($("#msCountry")._ms) $("#msCountry")._ms.refresh();
  if ($("#msProtocol")._ms) $("#msProtocol")._ms.refresh();
}

$$(".source-btn").forEach((btn) => {
  btn.addEventListener("click", async () => {
    if (btn.dataset.source === proxySource) return;

    snapshotFilters();
    proxySource = btn.dataset.source;
    loadFiltersForSource(proxySource);

    updateSourceUI();
    saveFilters();
    await doRefresh();
  });
});

// ── Refresh ──────────────────────────────────────────────

async function doRefresh() {
  $("#btnRefresh").textContent = "\u2026";
  const msg = { action: "fetchProxies", source: proxySource };
  if (proxySource === "geonode") {
    msg.geonodeCountry = selectedCountries[0] || "";
    if (selectedProtocols.length > 0) msg.geonodeProtocols = [...selectedProtocols];
  }
  await send(msg);
  await loadState();
  testResults = {};
  populateCountries();
  renderProxies();
  $("#btnRefresh").textContent = "\u27F3";
}

$("#btnRefresh").addEventListener("click", doRefresh);

// ── URL Patterns ─────────────────────────────────────────

function renderPatterns() {
  const patterns = state.urlPatterns || [];
  const list = $("#patternList");
  if (patterns.length === 0) {
    list.innerHTML = '<li class="empty">No URL rules yet.</li>';
    return;
  }
  list.innerHTML = patterns.map((p) => `
    <li class="pattern-item">
      <code>${escHtml(p)}</code>
      <button class="pattern-remove" data-pattern="${escAttr(p)}" title="Remove">\u00D7</button>
    </li>`
  ).join("");
}

$("#btnAddPattern").addEventListener("click", async () => {
  const input = $("#inputPattern");
  const v = input.value.trim();
  if (!v) return;
  const res = await send({ action: "addUrlPattern", pattern: v });
  state.urlPatterns = res.patterns;
  input.value = "";
  renderPatterns();
});

$("#inputPattern").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("#btnAddPattern").click();
});

$("#patternList").addEventListener("click", async (e) => {
  const btn = e.target.closest(".pattern-remove");
  if (!btn) return;
  const res = await send({ action: "removeUrlPattern", pattern: btn.dataset.pattern });
  state.urlPatterns = res.patterns;
  renderPatterns();
});

// ── Clear all favorites ──────────────────────────────────

$("#btnClearFavs").addEventListener("click", () => {
  favorites = {};
  saveFavorites();
  renderFavorites();
  renderProxies();
});

// ── Close dropdowns on outside click ─────────────────────

document.addEventListener("click", () => {
  $$(".multi-select").forEach((ms) => ms.classList.remove("open"));
});

// ── Init ─────────────────────────────────────────────────

(async () => {
  await loadState();
  await restoreFilters();
  await restoreFavorites();

  initMultiSelect($("#msCountry"), {
    options: [],
    selected: selectedCountries,
    onChange: () => onFilterChange(),
  });

  initMultiSelect($("#msProtocol"), {
    options: [
      { value: "http", label: "HTTP" },
      { value: "https", label: "HTTPS" },
      { value: "socks4", label: "SOCKS4" },
      { value: "socks5", label: "SOCKS5" },
    ],
    selected: selectedProtocols,
    onChange: () => onFilterChange(),
  });

  updateSourceUI();
  updateStatus();
  populateCountries();
  renderPatterns();
  renderFavorites();

  // If saved source doesn't match what background last fetched — refetch
  if (proxySource !== (state.proxySource || "proxifly")) {
    await doRefresh();
  } else {
    renderProxies();
  }
})();
