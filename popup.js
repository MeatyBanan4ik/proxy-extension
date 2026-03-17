// ── Proxifly Popup ──────────────────────────────────────

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

// Country code → flag emoji
function flag(cc) {
  if (!cc || cc === "??" || cc.length !== 2) return "🌍";
  return String.fromCodePoint(
    ...[...cc.toUpperCase()].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65)
  );
}

// ── State ────────────────────────────────────────────────
let state = {};
let allProxies = [];

// Test results cache: proxy string → { ok, ms, error, ... }
let testResults = {};

async function send(msg) {
  return new Promise((resolve) =>
    chrome.runtime.sendMessage(msg, (res) => resolve(res))
  );
}

async function loadState() {
  state = await send({ action: "getState" });
  allProxies = state.proxies || [];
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
  const line = $("#statusLine");
  const on = state.enabled && state.activeProxy;
  line.textContent = on
    ? `Proxy ON — ${state.activeProxy.ip}:${state.activeProxy.port}`
    : "Proxy OFF";
  line.className = `status ${on ? "on" : "off"}`;
  $("#toggleEnabled").checked = !!state.enabled;
}

// ── Country filter ───────────────────────────────────────
function populateCountries() {
  const countries = [...new Set(allProxies.map((p) => p.country))].sort();
  const sel = $("#filterCountry");
  sel.innerHTML = '<option value="">All countries</option>';
  countries.forEach((cc) => {
    const opt = document.createElement("option");
    opt.value = cc;
    opt.textContent = `${flag(cc)} ${cc}`;
    sel.appendChild(opt);
  });
}

// ── Sorting helper ───────────────────────────────────────
// Tested & ok → top, sorted by ms ascending
// Tested & fail → bottom
// Not tested → middle, sorted by score descending
function sortProxies(list) {
  return list.slice().sort((a, b) => {
    const ra = testResults[a.proxy];
    const rb = testResults[b.proxy];

    const aOk = ra?.ok ? 1 : 0;
    const bOk = rb?.ok ? 1 : 0;

    // Working proxies first
    if (aOk !== bOk) return bOk - aOk;

    // Both working → sort by latency ascending
    if (aOk && bOk) return (ra.ms || 9999) - (rb.ms || 9999);

    // Both not working: tested-fail goes below untested
    const aTested = ra ? 1 : 0;
    const bTested = rb ? 1 : 0;
    if (aTested !== bTested) return aTested - bTested; // untested first

    // Both untested → sort by score descending
    return (b.score || 0) - (a.score || 0);
  });
}

// ── Render proxy list ────────────────────────────────────
function renderProxies() {
  const countryFilter = $("#filterCountry").value;
  const protocolFilter = $("#filterProtocol").value;

  let filtered = allProxies;
  if (countryFilter) filtered = filtered.filter((p) => p.country === countryFilter);
  if (protocolFilter) filtered = filtered.filter((p) => p.protocol === protocolFilter);

  // Sort with test results awareness
  filtered = sortProxies(filtered);

  // Limit rendered items for performance
  const show = filtered.slice(0, 200);

  $("#shownCount").textContent = show.length + (filtered.length > 200 ? "+" : "");
  $("#totalCount").textContent = allProxies.length;

  // Count working
  const workingCount = show.filter((p) => testResults[p.proxy]?.ok).length;
  const testedCount = show.filter((p) => testResults[p.proxy]).length;

  if (state.lastFetch) {
    const ago = Math.round((Date.now() - state.lastFetch) / 60000);
    $("#lastFetch").textContent = testedCount > 0
      ? `· ${workingCount} working / ${testedCount} tested`
      : `· updated ${ago}m ago`;
  }

  const list = $("#proxyList");
  if (show.length === 0) {
    list.innerHTML = '<div class="empty">No proxies found. Click ⟳ to refresh.</div>';
    return;
  }

  list.innerHTML = show
    .map((p, i) => {
      const sel = state.activeProxy?.proxy === p.proxy ? "selected" : "";
      const tr = testResults[p.proxy];
      let btnClass = "btn-test";
      let btnText = "Test";
      if (tr) {
        if (tr.ok) {
          btnClass = "btn-test ok";
          btnText = `${tr.ms}ms`;
        } else {
          btnClass = "btn-test fail";
          btnText = "Fail";
        }
      }

      return `
      <div class="proxy-card ${sel}" data-idx="${i}">
        <span class="proxy-flag">${flag(p.country)}</span>
        <div class="proxy-info">
          <div class="proxy-addr">${p.ip}:${p.port}</div>
          <div class="proxy-meta">
            <span class="badge badge-${p.protocol}">${p.protocol}</span>
            <span>${p.country}${p.city !== "Unknown" ? " · " + p.city : ""}</span>
            <span>score ${p.score ?? "–"}</span>
            ${p.anonymity ? `<span>${p.anonymity}</span>` : ""}
          </div>
        </div>
        <button class="${btnClass}" data-idx="${i}" title="Test proxy">${btnText}</button>
      </div>`;
    })
    .join("");

  // Store reference for event handlers
  list._filtered = show;
}

// ── Event: select proxy ──────────────────────────────────
$("#proxyList").addEventListener("click", async (e) => {
  const card = e.target.closest(".proxy-card");
  const testBtn = e.target.closest(".btn-test");
  const list = $("#proxyList");
  const filtered = list._filtered || [];

  if (testBtn) {
    e.stopPropagation();
    const idx = parseInt(testBtn.dataset.idx);
    const proxy = filtered[idx];
    if (!proxy) return;

    testBtn.textContent = "…";
    testBtn.className = "btn-test testing";

    const result = await send({ action: "testProxy", proxy });
    testResults[proxy.proxy] = result;

    if (result.ok) {
      testBtn.textContent = `${result.ms}ms`;
      testBtn.className = "btn-test ok";
    } else {
      testBtn.textContent = "Fail";
      testBtn.className = "btn-test fail";
    }
    return;
  }

  if (card) {
    const idx = parseInt(card.dataset.idx);
    const proxy = filtered[idx];
    if (!proxy) return;
    state = await send({ action: "setActiveProxy", proxy });
    renderProxies();
    updateStatus();
  }
});

// ── Filters ──────────────────────────────────────────────
$("#filterCountry").addEventListener("change", () => { renderProxies(); resetTestAll(); });
$("#filterProtocol").addEventListener("change", () => { renderProxies(); resetTestAll(); });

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

function getFilteredProxies() {
  const countryFilter = $("#filterCountry").value;
  const protocolFilter = $("#filterProtocol").value;
  let filtered = allProxies;
  if (countryFilter) filtered = filtered.filter((p) => p.country === countryFilter);
  if (protocolFilter) filtered = filtered.filter((p) => p.protocol === protocolFilter);
  filtered.sort((a, b) => (b.score || 0) - (a.score || 0));
  return filtered.slice(0, 200);
}

$("#btnTestAll").addEventListener("click", async () => {
  if (testAllRunning) return;
  const proxies = getFilteredProxies();
  if (proxies.length === 0) return;

  testAllRunning = true;
  testAllAbort = false;
  $("#btnTestAll").disabled = true;
  $("#btnTestAll").textContent = "Testing…";
  $("#testAllProgress").classList.remove("hidden");

  const total = proxies.length;
  let done = 0;
  let okCount = 0;

  for (const p of proxies) {
    if (testAllAbort) break;

    // Find the card's test button
    const list = $("#proxyList");
    const cards = list.querySelectorAll(".proxy-card");
    const currentFiltered = list._filtered || [];
    const idx = currentFiltered.findIndex((fp) => fp.proxy === p.proxy);
    let btn = null;
    if (idx >= 0 && cards[idx]) {
      btn = cards[idx].querySelector(".btn-test");
      if (btn) { btn.textContent = "…"; btn.className = "btn-test testing"; }
    }

    const result = await send({ action: "testProxy", proxy: p });
    testResults[p.proxy] = result;
    done++;

    if (result.ok) okCount++;

    // Update progress UI
    $("#progressFill").style.width = `${(done / total) * 100}%`;
    $("#progressText").textContent = `${done}/${total} (${okCount} ok)`;

    if (btn) {
      if (result.ok) {
        btn.textContent = `${result.ms}ms`;
        btn.className = "btn-test ok";
      } else {
        btn.textContent = "Fail";
        btn.className = "btn-test fail";
      }
    }
  }

  // Done — re-sort the list so working proxies float to top
  testAllRunning = false;
  $("#btnTestAll").disabled = false;
  $("#btnTestAll").textContent = "Test All";
  renderProxies(); // re-renders with sorting
  setTimeout(() => {
    if (!testAllRunning) $("#testAllProgress").classList.add("hidden");
  }, 3000);
});

$("#btnStopTest").addEventListener("click", async () => {
  // Set abort flag FIRST — the loop checks this on each iteration
  testAllAbort = true;
  // Tell background to close the test tab (kills in-flight navigation)
  await send({ action: "abortTestAll" });
  // Update UI but do NOT reset testAllAbort — the loop needs to see it as true
  testAllRunning = false;
  $("#btnTestAll").disabled = false;
  $("#btnTestAll").textContent = "Test All";
  $("#testAllProgress").classList.add("hidden");
  renderProxies(); // re-sort with whatever results we have
});

// ── Refresh ──────────────────────────────────────────────
$("#btnRefresh").addEventListener("click", async () => {
  $("#btnRefresh").textContent = "…";
  const res = await send({ action: "fetchProxies" });
  await loadState();
  testResults = {}; // clear old results on refresh
  populateCountries();
  renderProxies();
  $("#btnRefresh").textContent = "⟳";
});

// ── URL Patterns ─────────────────────────────────────────
function renderPatterns() {
  const list = $("#patternList");
  const patterns = state.urlPatterns || [];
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

function escHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function escAttr(s) {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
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
  const pattern = btn.dataset.pattern;
  const res = await send({ action: "removeUrlPattern", pattern });
  state.urlPatterns = res.patterns;
  renderPatterns();
});

// ── Init ─────────────────────────────────────────────────
(async () => {
  await loadState();
  updateStatus();
  populateCountries();
  renderProxies();
  renderPatterns();
})();
