// ── Proxy Switcher – Background Service Worker ───────────

import { fetchFromSource } from "./sources.js";
import { isValidProxy, pKey } from "./lib/proxy.js";
import {
  HTTPS_ENDPOINTS,
  httpCheckUrl,
  CONTROL,
  buildPacScript,
  buildCheckPac,
  proxyShouldBeActive,
  tabIsProxied,
  normalizeRule,
  migrateRule,
} from "./lib/pac.js";
import { matchesAutoRules, decideAutoPick } from "./lib/auto.js";
import { packProxies, unpackProxies, filterProxies, sortForDisplay, countriesOf } from "./lib/proxylist.js";

const REFRESH_PERIOD_MIN = 15;
const CHECK_TIMEOUT_MS = 8000;
// A background cycle screens the whole matching pool over HTTP (phase 1), then
// only HTTPS-verifies the survivors (phase 2). SCREEN_LIMIT caps one cycle so a
// pathologically huge list can't overrun the service-worker lifetime; anything
// above it rotates in over later cycles (least-recently-checked first).
const SCREEN_LIMIT = 3000;
const HTTP_SCREEN_BATCH = 80; // phase-1 concurrency (one host, query-param routing)
const PING_PERIOD_MIN = 0.5; // ~30s (Chrome clamps sub-minute alarms up to ≤60s on older builds)
const PING_ATTEMPTS = 3; // back-to-back probes of the active proxy before switching
const MAX_STORED_RESULTS = 3000;
const STATUS_STALE_MS = 90000;

const DEFAULT_STATE = {
  enabled: false,
  activeProxy: null,
  proxyMode: "rules", // "rules" — only matching URL patterns | "all" — every site
  urlPatterns: [],
  lastFetch: 0,
  proxySource: "proxifly",
  fetchOpts: {}, // last server-side filter opts (geonode country/protocols)
  bgCheck: false,
  bgCheckIntervalMin: 10,
  autoMode: false,
  autoRules: { countries: [], protocols: [], excludeCountries: [], excludeProtocols: [], requireHttps: true, maxMs: 0, onlyFavorites: false },
  blocked: {}, // pKey → ts; never auto-selected
  pingFails: 0,
  userPinned: false, // user hand-picked the active proxy; auto keeps it unless it dies
  autoStalled: false, // auto mode wants a proxy but none is usable
  httpsOnly: false, // plain http bypasses the proxy (goes DIRECT)
  webrtcProtect: false, // keep WebRTC from exposing the real IP (needs "privacy")
};

// ── state helpers ────────────────────────────────────────

function mergeState(raw) {
  const st = { ...DEFAULT_STATE, ...raw };
  st.autoRules = { ...DEFAULT_STATE.autoRules, ...st.autoRules };
  st.blocked = st.blocked || {};
  return st;
}

async function getState() {
  const data = await chrome.storage.local.get("state");
  return mergeState(data.state);
}

// ── proxy list ───────────────────────────────────────────
// Stored compactly under its own key (see lib/proxylist.js) so the small state
// blob stays cheap to read on every tab event. Unpacked once per worker life.

let proxyCache = null;

async function getProxyList() {
  if (!proxyCache) {
    const data = await chrome.storage.local.get("proxyList");
    proxyCache = unpackProxies(data.proxyList);
  }
  return proxyCache;
}

async function setProxyList(list) {
  const packed = packProxies(list);
  await chrome.storage.local.set({ proxyList: packed });
  proxyCache = unpackProxies(packed);
}

// Pre-2.2 versions kept the list inside "state" as plain objects. Runs inside
// the state chain so no concurrent setState can re-persist the old field.
async function migrateStorage() {
  const run = stateChain.then(async () => {
    const raw = (await chrome.storage.local.get("state")).state;
    if (!raw) return null;
    let changed = false;
    const legacy = Array.isArray(raw.proxies) ? raw.proxies : null;
    if (legacy) {
      delete raw.proxies;
      changed = true;
    }
    if (Array.isArray(raw.urlPatterns)) {
      const migrated = [...new Set(raw.urlPatterns.map(migrateRule))];
      if (migrated.join("\n") !== raw.urlPatterns.join("\n")) {
        raw.urlPatterns = migrated;
        changed = true;
      }
    }
    if (changed) await chrome.storage.local.set({ state: raw });
    return legacy;
  });
  stateChain = run.then(() => {}, () => {});
  const legacy = await run;
  if (legacy?.length && !(await chrome.storage.local.get("proxyList")).proxyList) {
    await setProxyList(legacy);
  }

  // Pre-2.0 popup keys → _ui.
  const old = await chrome.storage.local.get(["_ui", "_proxySource", "_filters"]);
  if ("_proxySource" in old || "_filters" in old) {
    if (!old._ui) {
      await chrome.storage.local.set({
        _ui: { source: old._proxySource || "proxifly", filters: old._filters || {} },
      });
    }
    await chrome.storage.local.remove(["_proxySource", "_filters"]);
  }
}

// Serialized read-modify-write so concurrent handlers/alarms can't clobber each
// other's fields (last-writer-wins on the whole blob otherwise).
let stateChain = Promise.resolve();

function setState(patch) {
  const run = stateChain.then(async () => {
    const data = await chrome.storage.local.get("state");
    const next = mergeState({ ...data.state, ...patch });
    await chrome.storage.local.set({ state: next });
    return next;
  });
  stateChain = run.then(() => {}, () => {});
  return run;
}

// checkStatus lives in its own key: it's rewritten at every batch boundary, and
// keeping it out of the big state blob avoids racing the low-frequency writers
// (and re-persisting the whole proxy list each time).
let statusChain = Promise.resolve();

async function getCheckStatus() {
  const data = await chrome.storage.local.get("checkStatus");
  return data.checkStatus || null;
}

function patchCheckStatus(patch) {
  const run = statusChain.then(async () => {
    const data = await chrome.storage.local.get("checkStatus");
    const next = { ...(data.checkStatus || {}), ...patch, updatedAt: Date.now() };
    await chrome.storage.local.set({ checkStatus: next });
    return next;
  });
  statusChain = run.then(() => {}, () => {});
  return run;
}

async function getCheckResults() {
  const data = await chrome.storage.local.get("checkResults");
  return data.checkResults || {};
}

async function setCheckResults(map) {
  const keys = Object.keys(map);
  if (keys.length > MAX_STORED_RESULTS) {
    keys.sort((a, b) => (map[a].ts || 0) - (map[b].ts || 0));
    for (const k of keys.slice(0, keys.length - MAX_STORED_RESULTS)) delete map[k];
  }
  await chrome.storage.local.set({ checkResults: map });
}

async function getFavorites() {
  const data = await chrome.storage.local.get("_favorites");
  const out = {};
  for (const p of Object.values(data._favorites || {})) {
    if (isValidProxy(p)) out[pKey(p)] = p;
  }
  return out;
}

function broadcast(msg) {
  try {
    chrome.runtime.sendMessage(msg).catch(() => {});
  } catch (_) {}
}

// ── PAC script ───────────────────────────────────────────

async function applyProxy() {
  // While a check run owns the PAC, leave it alone: every batch re-embeds the
  // current routing and the run restores settings when it finishes.
  if (currentRun) return;
  const st = await getState();
  await applyWebRtcPolicy();
  if (!proxyShouldBeActive(st)) return clearProxy();
  // Another extension or a policy owns the setting: set() would throw. The
  // popup reports this via proxyControl in getState.
  if (!(await canControlProxy())) return;
  await chrome.proxy.settings.set({
    value: { mode: "pac_script", pacScript: { data: buildPacScript(st) } },
    scope: "regular",
  });
}

async function proxyControlLevel() {
  try {
    return (await chrome.proxy.settings.get({})).levelOfControl;
  } catch (_) {
    return "unknown";
  }
}

async function clearProxy() {
  await chrome.proxy.settings.clear({ scope: "regular" });
}

// WebRTC can reveal the real IP over UDP even when HTTP goes through the proxy.
// "disable_non_proxied_udp" forces it through the proxy or off. The privacy
// permission is optional and requested by the popup, so chrome.privacy may be
// missing.
async function applyWebRtcPolicy() {
  const setting = chrome.privacy?.network?.webRTCIPHandlingPolicy;
  if (!setting) return;
  const st = await getState();
  try {
    if (st.webrtcProtect && proxyShouldBeActive(st)) {
      await setting.set({ value: "disable_non_proxied_udp", scope: "regular" });
    } else {
      await setting.clear({ scope: "regular" });
    }
  } catch (e) {
    console.error("[proxy-ext] WebRTC policy:", e);
  }
}

async function canControlProxy() {
  try {
    const { levelOfControl } = await chrome.proxy.settings.get({});
    return (
      levelOfControl === "controllable_by_this_extension" ||
      levelOfControl === "controlled_by_this_extension"
    );
  } catch (_) {
    return false;
  }
}

// ── fetch proxy list ─────────────────────────────────────

// Without an explicit source, refetch whatever the user last picked.
async function fetchProxies(source, opts) {
  let src = source;
  if (!src) {
    const st = await getState();
    src = st.proxySource || "proxifly";
    opts = opts ?? st.fetchOpts;
  }
  opts = opts || {};
  try {
    const proxies = await fetchFromSource(src, opts);
    await setProxyList(proxies);
    await setState({ lastFetch: Date.now(), proxySource: src, fetchOpts: opts, lastFetchError: "" });
    return { ok: true, count: proxies.length };
  } catch (e) {
    console.error("[proxy-ext] fetch error:", e);
    await setState({ proxySource: src, fetchOpts: opts, lastFetchError: e.message });
    return { ok: false, count: 0, error: e.message };
  }
}

// ── check engine ─────────────────────────────────────────
// Checks run one at a time (single global PAC), queued FIFO. Each candidate
// gets two parallel fetches: an http one (latency) and an https one — a
// successful https fetch means Chrome validated the certificate chain through
// the proxy, so httpsOk === "no certificate errors".

let currentRun = null; // { abort, controllers: Set<AbortController> }
let checkChain = Promise.resolve();
let queuedBulk = 0; // cycles / Test All runs; quick single checks don't count

function enqueueCheck(fn, bulk) {
  if (bulk) queuedBulk++;
  const run = checkChain.then(fn, fn);
  checkChain = run.then(() => {}, () => {}).then(() => {
    if (bulk) queuedBulk--;
  });
  return run;
}

async function timedFetch(url, expectStatus, run) {
  const ctrl = new AbortController();
  run?.controllers.add(ctrl);
  const timer = setTimeout(() => ctrl.abort(), CHECK_TIMEOUT_MS);
  const start = Date.now();
  try {
    const res = await fetch(url, {
      cache: "no-store",
      credentials: "omit",
      redirect: "manual",
      signal: ctrl.signal,
    });
    const ms = Date.now() - start;
    if (res.status === expectStatus) return { ok: true, ms };
    return { ok: false, ms, error: `status ${res.status}` };
  } catch (_) {
    return {
      ok: false,
      ms: Date.now() - start,
      error: ctrl.signal.aborted ? "timeout" : "unreachable",
    };
  } finally {
    clearTimeout(timer);
    run?.controllers.delete(ctrl);
  }
}

// Full check: http latency + https cert validation (needs a distinct host per
// slot, so slot < HTTPS_ENDPOINTS.length).
async function checkSlot(p, slot, run) {
  const ep = HTTPS_ENDPOINTS[slot];
  const [h, s] = await Promise.all([
    timedFetch(httpCheckUrl(slot), 204, run),
    timedFetch(ep.url, ep.status, run),
  ]);
  const ok = h.ok || s.ok;
  return {
    ok,
    httpsOk: s.ok,
    ms: h.ok ? h.ms : s.ok ? s.ms : Math.min(h.ms, s.ms),
    error: ok ? null : h.error || s.error || "failed",
    ts: Date.now(),
  };
}

// Phase-1 screen: http reachability only (one host, query-param routing → high
// concurrency). httpsOk is left false; phase 2 fills it in for survivors.
async function checkHttpOnly(slot, run) {
  const h = await timedFetch(httpCheckUrl(slot), 204, run);
  return {
    ok: h.ok,
    httpsOk: false,
    ms: h.ms,
    error: h.ok ? null : h.error,
    ts: Date.now(),
    screened: true, // http-only verdict, not yet HTTPS-verified
  };
}

// Set the check PAC for a batch and probe every candidate. Returns the per-slot
// results, or null if the network looks down (whole batch failed AND the DIRECT
// control host also failed).
async function probeBatch(batch, run, withHttps) {
  const st = await getState();
  await chrome.proxy.settings.set({
    value: { mode: "pac_script", pacScript: { data: buildCheckPac(st, batch, withHttps) } },
    scope: "regular",
  });
  const rs = await Promise.all(
    batch.map((p, k) => (withHttps ? checkSlot(p, k, run) : checkHttpOnly(k, run)))
  );
  if (run.abort) return { rs, netDown: false };
  if (rs.every((r) => !r.ok)) {
    const control = await timedFetch(CONTROL.url, CONTROL.status, run);
    if (!control.ok) return { rs, netDown: true };
  }
  return { rs, netDown: false };
}

async function persistResults(batch, rs, out) {
  const results = await getCheckResults();
  batch.forEach((p, k) => {
    results[pKey(p)] = rs[k];
    out[pKey(p)] = rs[k];
  });
  await setCheckResults(results);
  batch.forEach((p, k) => broadcast({ event: "check:result", key: pKey(p), result: rs[k] }));
}

// screen=false → single full pass (used by the Test button / health ping).
// screen=true  → phase 1 screens the whole list over http, phase 2 HTTPS-verifies
//                only the survivors. Lets one cycle cover thousands of proxies.
async function runCheckList(list, { quiet = false, bulk = false, screen = false } = {}) {
  const seen = new Set();
  const queue = [];
  for (const p of list) {
    if (!isValidProxy(p)) continue;
    const k = pKey(p);
    if (!seen.has(k)) {
      seen.add(k);
      queue.push(p);
    }
  }

  return enqueueCheck(async () => {
    if (!(await canControlProxy())) {
      const error = "another extension controls the proxy settings";
      if (!quiet) {
        await patchCheckStatus({ running: false, finishedAt: Date.now() });
        broadcast({ event: "check:done", error });
      }
      return { ok: false, error, results: {} };
    }

    const run = { abort: false, controllers: new Set() };
    currentRun = run;
    const out = {};
    let okCount = 0;
    let netDown = false;

    const report = async (phase, done, total) => {
      if (quiet) return;
      await patchCheckStatus({ running: true, phase, done, total, ok: okCount });
      broadcast({ event: "check:progress", phase, done, total, ok: okCount });
    };

    if (!quiet) {
      await patchCheckStatus({ running: true, phase: screen ? "screen" : "verify", done: 0, total: queue.length, ok: 0, startedAt: Date.now(), finishedAt: 0 });
      broadcast({ event: "check:progress", phase: screen ? "screen" : "verify", done: 0, total: queue.length, ok: 0 });
    }

    try {
      let survivors = queue;

      if (screen) {
        // ── Phase 1: http reachability screen of the whole pool ──
        survivors = [];
        let done = 0;
        for (let i = 0; i < queue.length; i += HTTP_SCREEN_BATCH) {
          if (run.abort) break;
          const batch = queue.slice(i, i + HTTP_SCREEN_BATCH);
          const { rs, netDown: nd } = await probeBatch(batch, run, false);
          if (run.abort) break;
          if (nd) {
            netDown = true;
            break;
          }
          await persistResults(batch, rs, out);
          batch.forEach((p, k) => {
            done++;
            if (rs[k].ok) {
              okCount++;
              survivors.push(p);
            }
          });
          await report("screen", done, queue.length);
        }
      }

      // ── Phase 2: full HTTPS check (verifies survivors, or the whole list) ──
      if (!netDown && !run.abort) {
        okCount = 0;
        let done = 0;
        for (let i = 0; i < survivors.length; i += HTTPS_ENDPOINTS.length) {
          if (run.abort) break;
          const batch = survivors.slice(i, i + HTTPS_ENDPOINTS.length);
          const { rs, netDown: nd } = await probeBatch(batch, run, true);
          if (run.abort) break;
          if (nd) {
            netDown = true;
            break;
          }
          await persistResults(batch, rs, out);
          batch.forEach((p, k) => {
            done++;
            if (rs[k].ok) okCount++;
          });
          await report("verify", done, survivors.length);
        }
      }
    } finally {
      const aborted = run.abort;
      currentRun = null;
      try {
        await applyProxy();
      } catch (_) {}
      if (!quiet) {
        await patchCheckStatus({ running: false, finishedAt: Date.now() });
        broadcast({ event: "check:done", netDown, aborted });
      }
    }
    return { ok: true, okCount, netDown, aborted: run.abort, results: out };
  }, bulk);
}

// A background cycle screens the whole matching pool (phase 1) and HTTPS-verifies
// the survivors (phase 2). Ranking puts active proxy and favorites first, then
// known-working, then the least recently checked, so if the pool exceeds
// SCREEN_LIMIT the remainder rotates in over later cycles.
async function checkCycle() {
  const st = await getState();
  const favs = await getFavorites();
  const results = await getCheckResults();
  const favSet = new Set(Object.keys(favs));
  const activeKey = st.activeProxy ? pKey(st.activeProxy) : null;

  const merged = new Map();
  for (const p of [...Object.values(favs), ...(await getProxyList())]) merged.set(pKey(p), p);
  if (st.activeProxy) merged.set(activeKey, st.activeProxy);

  let pool = [...merged.values()];
  if (st.autoMode) {
    pool = pool.filter((p) => matchesAutoRules(p, st.autoRules, favSet) && !st.blocked[pKey(p)]);
  }
  // Keep monitoring the active proxy even if it no longer matches the rules.
  if (st.activeProxy && !pool.some((p) => pKey(p) === activeKey)) pool.unshift(st.activeProxy);

  const rank = (p) => {
    const k = pKey(p);
    if (k === activeKey) return 0;
    if (favSet.has(k)) return 1;
    if (results[k]?.ok) return 2;
    return 3;
  };
  pool.sort((a, b) => {
    const r = rank(a) - rank(b);
    if (r) return r;
    const t = (results[pKey(a)]?.ts || 0) - (results[pKey(b)]?.ts || 0);
    if (t) return t;
    return (b.score || 0) - (a.score || 0);
  });

  if (pool.length > SCREEN_LIMIT) {
    console.log(`[proxy-ext] cycle: ${pool.length} match, screening ${SCREEN_LIMIT} this pass (rest rotates in)`);
  }
  const res = await runCheckList(pool.slice(0, SCREEN_LIMIT), { bulk: true, screen: true });
  if (res.ok && !res.aborted && !res.netDown) {
    const fresh = await getState();
    if (fresh.autoMode && fresh.enabled) await autoPick("cycle");
  }
  return res;
}

// ── auto mode ────────────────────────────────────────────

async function setAutoStalled(stalled) {
  const cur = await getState();
  if (!!cur.autoStalled === stalled) return;
  await setState({ autoStalled: stalled });
  if (stalled) broadcast({ event: "auto:stalled" });
}

// Pick the fastest usable proxy. The current one is kept unless it is broken
// ("failover"), the user pinned it, or the best candidate is clearly faster —
// mild stickiness so auto mode doesn't churn between near-equals.
async function autoPick(reason) {
  const st = await getState();
  if (!st.autoMode || !st.enabled) return null;
  const results = await getCheckResults();
  const favs = await getFavorites();

  const merged = new Map();
  for (const p of [...Object.values(favs), ...(await getProxyList())]) merged.set(pKey(p), p);

  const decision = decideAutoPick({
    st,
    candidates: [...merged.values()],
    results,
    favSet: new Set(Object.keys(favs)),
    reason,
  });

  if (decision.action === "keep") {
    await setAutoStalled(false);
    return null;
  }
  if (decision.action === "stall") {
    // Nothing usable. Keep the current proxy applied (failing visibly beats
    // silently leaking traffic DIRECT) and go look for fresh candidates.
    await setAutoStalled(true);
    if (reason === "failover" && !queuedBulk) checkCycle();
    return null;
  }

  const best = decision.proxy;
  await setState({ activeProxy: best, pingFails: 0, userPinned: false, autoStalled: false });
  await applyProxy();
  await updateAllIcons();
  broadcast({ event: "auto:switched", proxy: best, reason });
  return best;
}

// One probe of the active proxy. Returns "healthy" | "unhealthy" | "skip"
// ("skip" = network down / aborted / active proxy changed mid-probe → no verdict).
async function pingAttempt(target, requireHttps) {
  const res = await runCheckList([target], { quiet: true });
  if (!res.ok || res.aborted || res.netDown) return "skip";
  const r = res.results[pKey(target)];
  if (!r) return "skip";

  // The probe took seconds; bail if the active proxy has since changed so we
  // don't attribute the verdict to the wrong one.
  const cur = await getState();
  if (!cur.autoMode || !cur.enabled || !cur.activeProxy) return "skip";
  if (pKey(cur.activeProxy) !== pKey(target)) return "skip";

  return r.ok && (requireHttps === false || r.httpsOk) ? "healthy" : "unhealthy";
}

// Runs on the healthPing alarm (~30-60s). Probes the active proxy; on failure it
// retries back-to-back up to PING_ATTEMPTS times and, if none succeed, hands off
// to auto mode to switch immediately. A dead network yields "skip" (no switch).
let healthPinging = false;

async function healthPing() {
  if (healthPinging) return;
  const st = await getState();
  if (!st.autoMode || !st.enabled || !st.activeProxy) return;
  if (currentRun) return; // a running cycle already refreshes results

  healthPinging = true;
  try {
    const target = st.activeProxy;
    const requireHttps = st.autoRules.requireHttps !== false;

    let failed = 0;
    for (let i = 0; i < PING_ATTEMPTS; i++) {
      const verdict = await pingAttempt(target, requireHttps);
      if (verdict === "skip") return; // no reliable decision this tick
      if (verdict === "healthy") {
        if ((await getState()).pingFails) await setState({ pingFails: 0 });
        return;
      }
      failed = i + 1;
      broadcast({ event: "ping:fail", fails: failed, attempts: PING_ATTEMPTS, proxy: target });
    }

    // Every attempt failed → replace the proxy now.
    await setState({ pingFails: failed });
    await autoPick("failover");
  } finally {
    healthPinging = false;
  }
}

// ── failed-request tracking ──────────────────────────────
// Records requests that errored out per tab, so the popup can turn the domains
// that didn't load into proxy rules. In-memory: enough for analyzing a page
// right after it loads (the SW stays warm under request traffic); resets if the
// worker is recycled, in which case a reload repopulates it.

const failedByTab = new Map(); // tabId → Map<host, { error, count }>

// Aborted/client-blocked aren't "couldn't reach it" — skip them so ad-blocked
// trackers and cancelled requests don't become proxy rules.
const SKIP_ERRORS = new Set([
  "net::ERR_ABORTED",
  "net::ERR_BLOCKED_BY_CLIENT",
  "net::ERR_BLOCKED_BY_ADMINISTRATOR",
]);

function recordFailure(details) {
  if (details.tabId < 0 || !/^https?:/i.test(details.url)) return;
  if (SKIP_ERRORS.has(details.error)) return;
  let host;
  try {
    host = new URL(details.url).hostname;
  } catch (_) {
    return;
  }
  if (!host) return;
  let m = failedByTab.get(details.tabId);
  if (!m) {
    m = new Map();
    failedByTab.set(details.tabId, m);
  }
  const cur = m.get(host) || { error: details.error, count: 0 };
  cur.count++;
  cur.error = details.error;
  m.set(host, cur);
}

try {
  chrome.webRequest.onErrorOccurred.addListener(recordFailure, { urls: ["<all_urls>"] });
} catch (_) {}

chrome.tabs.onRemoved.addListener((tabId) => failedByTab.delete(tabId));

// ── dynamic icon ─────────────────────────────────────────

async function updateIcon(tabId, tabUrl) {
  const st = await getState();

  let iconKey = "off";
  if (proxyShouldBeActive(st)) {
    iconKey = tabIsProxied(st, tabUrl) ? "active" : "on";
  }

  const path = {
    16: `icons/icon-${iconKey}-16.png`,
    48: `icons/icon-${iconKey}-48.png`,
    128: `icons/icon-${iconKey}-128.png`,
  };

  try {
    tabId ? await chrome.action.setIcon({ tabId, path }) : await chrome.action.setIcon({ path });
  } catch (_) {}
}

async function updateAllIcons() {
  try {
    for (const tab of await chrome.tabs.query({})) await updateIcon(tab.id, tab.url);
  } catch (_) {}
  await updateIcon(null, null);
}

chrome.tabs.onActivated.addListener(async (info) => {
  try {
    const tab = await chrome.tabs.get(info.tabId);
    await updateIcon(info.tabId, tab.url);
  } catch (_) {}
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  // A new main-frame URL starts a fresh page — drop the previous page's failures.
  if (changeInfo.url) failedByTab.delete(tabId);
  if (changeInfo.url || changeInfo.status === "complete") await updateIcon(tabId, tab.url);
});

// ── alarms ───────────────────────────────────────────────

async function syncAlarm(name, wanted, periodInMinutes, force) {
  const existing = await chrome.alarms.get(name).catch(() => null);
  if (!wanted) {
    if (existing) await chrome.alarms.clear(name);
    return;
  }
  // Recreating an alarm resets its schedule, so only do it when needed.
  if (!existing || force || existing.periodInMinutes !== periodInMinutes) {
    await chrome.alarms.create(name, { periodInMinutes, delayInMinutes: periodInMinutes });
  }
}

// Lists are only refreshed in the background while the extension is in use;
// otherwise the popup refreshes a stale list when it opens.
function refreshWanted(st) {
  return !!(st.enabled || st.bgCheck || st.autoMode);
}

function cycleWanted(st) {
  return st.bgCheck || (st.autoMode && st.enabled);
}

async function syncAlarms(force = false) {
  const st = await getState();
  const interval = Math.max(1, Math.min(60, Number(st.bgCheckIntervalMin) || 10));
  await syncAlarm("refreshProxies", refreshWanted(st), REFRESH_PERIOD_MIN, false);
  await syncAlarm("checkCycle", cycleWanted(st), interval, force);
  await syncAlarm("healthPing", st.autoMode && st.enabled, PING_PERIOD_MIN, force);
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === "refreshProxies") {
    const st = await getState();
    if (!refreshWanted(st)) return;
    await fetchProxies(st.proxySource, st.fetchOpts);
    if (cycleWanted(st) && !queuedBulk) checkCycle();
  } else if (alarm.name === "checkCycle") {
    const st = await getState();
    if (cycleWanted(st) && !queuedBulk) checkCycle();
  } else if (alarm.name === "healthPing") {
    healthPing();
  }
});

// ── message handler ──────────────────────────────────────

// State as the popup sees it: plus check progress and who controls the proxy.
async function popupState(st) {
  const out = st || (await getState());
  out.checkStatus = await getCheckStatus();
  out.proxyControl = await proxyControlLevel();
  return out;
}

const handlers = {
  async getState() {
    return popupState();
  },

  async getCheckResults() {
    return getCheckResults();
  },

  // The popup's list view: filtered and ordered here so the popup never
  // receives the whole (possibly 60k+) list.
  async getProxies(msg) {
    const [list, st, results] = await Promise.all([getProxyList(), getState(), getCheckResults()]);
    const filtered = filterProxies(list, {
      countries: msg.serverFiltered ? [] : msg.countries || [],
      protocols: msg.serverFiltered ? [] : msg.protocols || [],
      search: msg.search || "",
    });
    const sorted = sortForDisplay(filtered, { results, blocked: st.blocked });
    const limit = Math.max(1, Math.min(Number(msg.limit) || 200, 1000));
    return {
      proxies: sorted.slice(0, limit),
      matched: sorted.length,
      total: list.length,
      countries: countriesOf(list),
      lastFetch: st.lastFetch,
      source: st.proxySource,
    };
  },

  async fetchProxies(msg) {
    return fetchProxies(msg.source, msg.opts || {});
  },

  async setEnabled(msg) {
    await setState({ enabled: msg.enabled, pingFails: 0 });
    await syncAlarms(true);
    await applyProxy();
    await updateAllIcons();
    return popupState();
  },

  async setActiveProxy(msg) {
    // A manual pick under auto mode is respected (userPinned) until it dies.
    const st = await setState({ activeProxy: msg.proxy, pingFails: 0, userPinned: true, autoStalled: false });
    if (st.enabled) await applyProxy();
    await updateAllIcons();
    return popupState();
  },

  async setProxyMode(msg) {
    const mode = msg.mode === "all" ? "all" : "rules";
    await setState({ proxyMode: mode });
    await applyProxy();
    await updateAllIcons();
    return popupState();
  },

  async setProtection(msg) {
    const patch = {};
    if ("httpsOnly" in msg) patch.httpsOnly = !!msg.httpsOnly;
    if ("webrtcProtect" in msg) patch.webrtcProtect = !!msg.webrtcProtect;
    await setState(patch);
    await applyProxy();
    await updateAllIcons();
    return popupState();
  },

  async addUrlPattern(msg) {
    const cur = await getState();
    const added = [].concat(msg.patterns || msg.pattern || []).map(normalizeRule).filter(Boolean);
    const patterns = [...new Set([...cur.urlPatterns, ...added])];
    await setState({ urlPatterns: patterns });
    await applyProxy();
    await updateAllIcons();
    return { patterns };
  },

  async removeUrlPattern(msg) {
    const cur = await getState();
    const patterns = cur.urlPatterns.filter((p) => p !== msg.pattern);
    await setState({ urlPatterns: patterns });
    await applyProxy();
    await updateAllIcons();
    return { patterns };
  },

  // Single-proxy test (Test button). Queued behind any running check.
  async checkProxy(msg) {
    const res = await runCheckList([msg.proxy], { quiet: true });
    if (!res.ok) return { ok: false, ms: -1, error: res.error };
    const r = res.results[pKey(msg.proxy)];
    if (r) return r;
    return { ok: false, ms: -1, error: res.netDown ? "network offline" : "aborted", ts: Date.now() };
  },

  // Bulk test (Test All). Two-phase, runs in the background; progress via broadcasts.
  // Bulk test (Test All). With `filter` (the popup's list query) it tests every
  // matching proxy, not just the rendered slice. Two-phase, runs in the
  // background; progress via broadcasts.
  async checkProxies(msg) {
    if (queuedBulk) return { started: false, error: "busy" };
    let list = msg.proxies || [];
    if (msg.filter) {
      const [all, st, results] = await Promise.all([getProxyList(), getState(), getCheckResults()]);
      const f = msg.filter;
      list = sortForDisplay(
        filterProxies(all, {
          countries: f.serverFiltered ? [] : f.countries || [],
          protocols: f.serverFiltered ? [] : f.protocols || [],
          search: f.search || "",
        }),
        { results, blocked: st.blocked }
      );
    }
    const matched = list.length;
    list = list.slice(0, SCREEN_LIMIT);
    if (!list.length) return { started: false, error: "empty" };
    runCheckList(list, { bulk: true, screen: true });
    return { started: true, total: list.length, matched };
  },

  async runCheckNow() {
    if (queuedBulk) return { started: false, error: "busy" };
    checkCycle();
    return { started: true };
  },

  async abortCheck() {
    if (currentRun) {
      currentRun.abort = true;
      for (const c of currentRun.controllers) {
        try {
          c.abort();
        } catch (_) {}
      }
      return { ok: true };
    }
    // No in-memory run (the service worker likely restarted). Clear a stale
    // "running" status so an open popup un-sticks.
    if (!queuedBulk) {
      const cs = await getCheckStatus();
      if (cs && cs.running) {
        await patchCheckStatus({ running: false, finishedAt: Date.now() });
        broadcast({ event: "check:done", aborted: true });
      }
    }
    return { ok: true };
  },

  async setBgCheck(msg) {
    const patch = { bgCheck: !!msg.enabled };
    if (msg.intervalMin) {
      patch.bgCheckIntervalMin = Math.max(1, Math.min(60, Number(msg.intervalMin) || 10));
    }
    const st = await setState(patch);
    await syncAlarms(true);
    if (st.bgCheck && !queuedBulk) checkCycle();
    return popupState();
  },

  async setAutoMode(msg) {
    const on = !!msg.enabled;
    const patch = { autoMode: on, pingFails: 0, userPinned: false, autoStalled: false };
    if (on) patch.enabled = true; // auto mode implies the main switch
    await setState(patch);
    await syncAlarms(true);
    await applyProxy();
    await updateAllIcons();
    if (on) {
      await autoPick("enable"); // instant pick from cached results…
      if (!queuedBulk) checkCycle(); // …then refresh with a real cycle
    }
    return popupState();
  },

  async setAutoRules(msg) {
    const cur = await getState();
    const rules = { ...cur.autoRules, ...msg.rules };
    rules.countries = Array.isArray(rules.countries) ? rules.countries : [];
    rules.protocols = Array.isArray(rules.protocols) ? rules.protocols : [];
    rules.excludeCountries = Array.isArray(rules.excludeCountries) ? rules.excludeCountries : [];
    rules.excludeProtocols = Array.isArray(rules.excludeProtocols) ? rules.excludeProtocols : [];
    rules.maxMs = Number(rules.maxMs) || 0;
    // Rules changed → the pin no longer reflects an informed choice.
    const st = await setState({ autoRules: rules, userPinned: false });
    if (st.autoMode) await autoPick("rules");
    return popupState();
  },

  async blockProxy(msg) {
    if (!msg.proxy) return { blocked: {} };
    const cur = await getState();
    const blocked = { ...cur.blocked, [pKey(msg.proxy)]: Date.now() };
    await setState({ blocked });
    // If the just-blocked proxy is the active one under auto mode, move off it now.
    if (
      cur.autoMode &&
      cur.enabled &&
      cur.activeProxy &&
      pKey(cur.activeProxy) === pKey(msg.proxy)
    ) {
      await autoPick("failover");
    }
    return { blocked };
  },

  async unblockProxy(msg) {
    const cur = await getState();
    const blocked = { ...cur.blocked };
    if (msg.all) for (const k of Object.keys(blocked)) delete blocked[k];
    else delete blocked[msg.key || pKey(msg.proxy)];
    await setState({ blocked });
    // Freshly eligible again — let auto mode reconsider (esp. if it was stalled).
    if (cur.autoMode && cur.enabled) await autoPick(cur.autoStalled ? "failover" : "rules");
    return { blocked };
  },

  async getFailures(msg) {
    const m = failedByTab.get(msg.tabId);
    if (!m) return { failures: [] };
    const failures = [...m.entries()]
      .map(([host, v]) => ({ host, error: v.error, count: v.count }))
      .sort((a, b) => b.count - a.count);
    return { failures };
  },
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.action) return false;
  const handler = handlers[msg.action];
  // Handler failures are reported as { __error } so the popup can tell them
  // apart from normal replies that carry their own `error` field.
  if (!handler) {
    sendResponse({ __error: `unknown action: ${msg.action}` });
    return false;
  }
  handler(msg)
    .then(sendResponse)
    .catch((e) => {
      console.error("[proxy-ext] handler failed:", msg.action, e);
      sendResponse({ __error: e.message || String(e) });
    });
  return true;
});

// ── lifecycle ────────────────────────────────────────────

// Each step is isolated so one failure (e.g. another extension owning the
// proxy setting) doesn't skip the rest.
async function safely(label, fn) {
  try {
    return await fn();
  } catch (e) {
    console.error(`[proxy-ext] ${label} failed:`, e);
  }
}

chrome.runtime.onInstalled.addListener(async () => {
  await safely("migrate", migrateStorage);
  await safely("applyProxy", applyProxy);
  safely("fetchProxies", () => fetchProxies()); // keeps the saved source/filters on update
  safely("icons", updateAllIcons);
  safely("alarms", () => syncAlarms(true));
});

chrome.runtime.onStartup.addListener(async () => {
  await safely("applyProxy", applyProxy);
  await safely("icons", updateAllIcons);
  safely("alarms", () => syncAlarms(true));
});

// Every service-worker boot: no check run can be in flight (currentRun lives in
// memory), so a stale check PAC left by a killed run must be replaced with the
// user's normal routing, and a stuck "running" status cleared.
(async () => {
  try {
    await migrateStorage();
  } catch (e) {
    console.error("[proxy-ext] migration failed:", e);
  }
  try {
    const cs = await getCheckStatus();
    if (cs && cs.running && Date.now() - (cs.updatedAt || 0) > STATUS_STALE_MS) {
      await patchCheckStatus({ running: false, finishedAt: Date.now() });
    }
  } catch (_) {}
  try {
    await applyProxy();
  } catch (_) {}
})();
