// ── Proxy Switcher – Background Service Worker ───────────

import { fetchFromSource } from "./sources.js";

const REFRESH_PERIOD_MIN = 15;
const CHECK_TIMEOUT_MS = 8000;
const CYCLE_LIMIT = 120; // max proxies re-tested per background cycle
const PING_PERIOD_MIN = 1;
const PING_FAILS_TO_SWITCH = 2;
const MAX_STORED_RESULTS = 3000;

// Endpoints used to check candidates. For https:// URLs Chrome hands the PAC
// script only scheme+host (path/query stripped), so each proxy in a batch is
// routed by a DISTINCT host — that host set caps the batch size. Hosts are
// connectivity-check endpoints real pages never embed, so a few seconds of
// test routing can't hijack user traffic.
const HTTPS_ENDPOINTS = [
  { host: "connectivitycheck.gstatic.com", url: "https://connectivitycheck.gstatic.com/generate_204", status: 204 },
  { host: "captive.apple.com", url: "https://captive.apple.com/hotspot-detect.html", status: 200 },
  { host: "detectportal.firefox.com", url: "https://detectportal.firefox.com/success.txt", status: 200 },
  { host: "cp.cloudflare.com", url: "https://cp.cloudflare.com/generate_204", status: 204 },
  { host: "one.one.one.one", url: "https://one.one.one.one/", status: 200 },
  { host: "clients3.google.com", url: "https://clients3.google.com/generate_204", status: 204 },
];
const BATCH_SIZE = HTTPS_ENDPOINTS.length;

// http:// URLs reach the PAC with the full query, so one host serves every
// slot: ?pxi=<slot> selects the candidate. Measures latency.
const HTTP_CHECK_HOST = "www.gstatic.com";
const httpCheckUrl = (slot) => `http://${HTTP_CHECK_HOST}/generate_204?pxi=${slot}`;

// Fetched DIRECT during every batch: if it fails and every proxy in the batch
// failed too, the network itself is down and the batch verdict is discarded.
const CONTROL = { host: "www.msftconnecttest.com", url: "http://www.msftconnecttest.com/connecttest.txt", status: 200 };

const DEFAULT_STATE = {
  enabled: false,
  activeProxy: null,
  proxyMode: "rules", // "rules" — only matching URL patterns | "all" — every site
  urlPatterns: [],
  proxies: [],
  lastFetch: 0,
  proxySource: "proxifly",
  fetchOpts: {}, // last server-side filter opts (geonode country/protocols)
  bgCheck: false,
  bgCheckIntervalMin: 10,
  autoMode: false,
  autoRules: { countries: [], protocols: [], requireHttps: true, maxMs: 0, onlyFavorites: false },
  pingFails: 0,
  checkStatus: null, // { running, done, total, ok, startedAt, finishedAt, updatedAt }
};

const pKey = (p) => `${p.protocol}://${p.proxy || `${p.ip}:${p.port}`}`;

// ── state helpers ────────────────────────────────────────

async function getState() {
  const data = await chrome.storage.local.get("state");
  const st = { ...DEFAULT_STATE, ...data.state };
  st.autoRules = { ...DEFAULT_STATE.autoRules, ...st.autoRules };
  return st;
}

async function setState(patch) {
  const cur = await getState();
  const next = { ...cur, ...patch };
  await chrome.storage.local.set({ state: next });
  return next;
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
    if (p && p.proxy && p.protocol && p.ip) out[pKey(p)] = p;
  }
  return out;
}

async function patchCheckStatus(patch) {
  const cur = (await getState()).checkStatus || {};
  await setState({ checkStatus: { ...cur, ...patch, updatedAt: Date.now() } });
}

function broadcast(msg) {
  try {
    chrome.runtime.sendMessage(msg).catch(() => {});
  } catch (_) {}
}

// ── PAC script ───────────────────────────────────────────

function globToRegex(pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp("^" + escaped + "$");
}

function pacSchemeFor(protocol) {
  if (protocol === "socks4") return "SOCKS";
  if (protocol === "socks5") return "SOCKS5";
  return "PROXY";
}

const proxyDirective = (p) => `${pacSchemeFor(p.protocol)} ${p.ip}:${p.port}`;

const PAC_BYPASS =
  'if (isPlainHostName(host) || host === "127.0.0.1" || host === "[::1]") return "DIRECT";';

// The user's normal routing, as PAC statements ending in a return.
function buildRoutingSnippet(st) {
  if (!proxyShouldBeActive(st)) return 'return "DIRECT";';

  const proxyReturn = JSON.stringify(proxyDirective(st.activeProxy));
  if (st.proxyMode === "all") return `return ${proxyReturn};`;

  // JSON.stringify escapes backslashes/quotes so patterns can't break the PAC source.
  const regexes = st.urlPatterns
    .map((p) => `new RegExp(${JSON.stringify(globToRegex(p).source)})`)
    .join(",\n    ");

  return `
  var patterns = [
    ${regexes}
  ];
  for (var i = 0; i < patterns.length; i++) {
    if (patterns[i].test(url)) return ${proxyReturn};
  }
  return "DIRECT";`;
}

function buildPacScript(st) {
  return `function FindProxyForURL(url, host) { ${PAC_BYPASS} ${buildRoutingSnippet(st)} }`;
}

// PAC used while a check batch is in flight: test endpoints route through the
// candidates, the control host goes DIRECT, everything else keeps the user's
// normal routing so browsing is not disturbed.
function buildCheckPac(st, batch) {
  const httpRoutes = batch.map(proxyDirective);
  const hostRoutes = {};
  batch.forEach((p, i) => {
    hostRoutes[HTTPS_ENDPOINTS[i].host] = proxyDirective(p);
  });

  return `
function FindProxyForURL(url, host) {
  if (host === ${JSON.stringify(CONTROL.host)}) return "DIRECT";
  if (host === ${JSON.stringify(HTTP_CHECK_HOST)} && url.lastIndexOf("http://", 0) === 0) {
    var httpRoutes = ${JSON.stringify(httpRoutes)};
    var qi = url.indexOf("pxi=");
    if (qi !== -1) {
      var n = parseInt(url.substring(qi + 4), 10);
      if (!isNaN(n) && httpRoutes[n]) return httpRoutes[n];
    }
  }
  var hostRoutes = ${JSON.stringify(hostRoutes)};
  if (Object.prototype.hasOwnProperty.call(hostRoutes, host)) return hostRoutes[host];
  ${PAC_BYPASS}
  ${buildRoutingSnippet(st)}
}`.trim();
}

function proxyShouldBeActive(st) {
  return (
    st.enabled &&
    !!st.activeProxy &&
    (st.proxyMode === "all" || st.urlPatterns.length > 0)
  );
}

async function applyProxy() {
  // While a check run owns the PAC, leave it alone: every batch re-embeds the
  // current routing and the run restores settings when it finishes.
  if (currentRun) return;
  const st = await getState();
  if (!proxyShouldBeActive(st)) return clearProxy();
  await chrome.proxy.settings.set({
    value: { mode: "pac_script", pacScript: { data: buildPacScript(st) } },
    scope: "regular",
  });
}

async function clearProxy() {
  await chrome.proxy.settings.clear({ scope: "regular" });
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

async function fetchProxies(source, opts = {}) {
  const src = source || "proxifly";
  try {
    const proxies = await fetchFromSource(src, opts);
    await setState({ proxies, lastFetch: Date.now(), proxySource: src, fetchOpts: opts });
    return { ok: true, count: proxies.length };
  } catch (e) {
    console.error("[proxy-ext] fetch error:", e);
    await setState({ proxySource: src, fetchOpts: opts });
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

async function runCheckList(list, { quiet = false, bulk = false } = {}) {
  const seen = new Set();
  const queue = [];
  for (const p of list) {
    if (!p || !p.ip || !p.port || !p.protocol) continue;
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
    const total = queue.length;
    const out = {};
    let done = 0;
    let okCount = 0;
    let netDown = false;

    if (!quiet) {
      await patchCheckStatus({ running: true, total, done: 0, ok: 0, startedAt: Date.now(), finishedAt: 0 });
      broadcast({ event: "check:progress", done: 0, total, ok: 0 });
    }

    try {
      for (let i = 0; i < queue.length; i += BATCH_SIZE) {
        if (run.abort) break;
        const batch = queue.slice(i, i + BATCH_SIZE);
        const st = await getState();
        await chrome.proxy.settings.set({
          value: { mode: "pac_script", pacScript: { data: buildCheckPac(st, batch) } },
          scope: "regular",
        });

        const [control, ...rs] = await Promise.all([
          timedFetch(CONTROL.url, CONTROL.status, run),
          ...batch.map((p, k) => checkSlot(p, k, run)),
        ]);
        if (run.abort) break;
        if (!control.ok && rs.every((r) => !r.ok)) {
          netDown = true;
          break;
        }

        const results = await getCheckResults();
        batch.forEach((p, k) => {
          results[pKey(p)] = rs[k];
          out[pKey(p)] = rs[k];
          done++;
          if (rs[k].ok) okCount++;
          broadcast({ event: "check:result", key: pKey(p), result: rs[k] });
        });
        await setCheckResults(results);
        if (!quiet) {
          await patchCheckStatus({ done, ok: okCount });
          broadcast({ event: "check:progress", done, total, ok: okCount });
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
    return { ok: true, done, okCount, netDown, aborted: run.abort, results: out };
  }, bulk);
}

// Which proxies a background cycle re-tests: active proxy and favorites first,
// then known-working, then the least recently checked — so big lists rotate
// through over consecutive cycles instead of re-testing the same head.
async function checkCycle() {
  const st = await getState();
  const favs = await getFavorites();
  const results = await getCheckResults();
  const favSet = new Set(Object.keys(favs));
  const activeKey = st.activeProxy ? pKey(st.activeProxy) : null;

  const merged = new Map();
  for (const p of [...Object.values(favs), ...st.proxies]) merged.set(pKey(p), p);
  if (st.activeProxy) merged.set(activeKey, st.activeProxy);

  let pool = [...merged.values()];
  if (st.autoMode) pool = pool.filter((p) => matchesAutoRules(p, st.autoRules, favSet));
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

  const res = await runCheckList(pool.slice(0, CYCLE_LIMIT), { bulk: true });
  if (res.ok && !res.aborted && !res.netDown && (await getState()).autoMode) {
    await autoPick("cycle");
  }
  return res;
}

// ── auto mode ────────────────────────────────────────────

function matchesAutoRules(p, rules, favSet) {
  if (!rules) return true;
  if (rules.onlyFavorites && !favSet.has(pKey(p))) return false;
  if (rules.countries?.length && !rules.countries.includes(p.country)) return false;
  if (rules.protocols?.length && !rules.protocols.includes(p.protocol)) return false;
  return true;
}

// Pick the fastest usable proxy. The current one is kept unless it is broken
// ("failover"), stopped matching the rules, or the best candidate is clearly
// faster — mild stickiness so auto mode doesn't churn between near-equals.
async function autoPick(reason) {
  const st = await getState();
  if (!st.autoMode) return null;
  const results = await getCheckResults();
  const favs = await getFavorites();
  const favSet = new Set(Object.keys(favs));
  const rules = st.autoRules;

  const usable = (p) => {
    const r = results[pKey(p)];
    if (!r?.ok) return false;
    if (rules.requireHttps !== false && !r.httpsOk) return false;
    if (rules.maxMs > 0 && r.ms > rules.maxMs) return false;
    return matchesAutoRules(p, rules, favSet);
  };

  const merged = new Map();
  for (const p of [...Object.values(favs), ...st.proxies]) merged.set(pKey(p), p);

  const pool = [...merged.values()]
    .filter(usable)
    .sort((a, b) => results[pKey(a)].ms - results[pKey(b)].ms);

  const cur = st.activeProxy;
  const curKey = cur ? pKey(cur) : null;
  const best = pool.find((p) => pKey(p) !== curKey) || null;

  if (cur && usable(cur) && reason !== "failover") {
    const curMs = results[curKey].ms;
    if (!best || curMs <= results[pKey(best)].ms * 1.25 + 100) return null;
  }
  if (!best) {
    // Nothing usable. Keep the current proxy applied (failing visibly beats
    // silently leaking traffic DIRECT) and go look for fresh candidates.
    if (reason === "failover" && !queuedBulk) checkCycle();
    return null;
  }

  await setState({ activeProxy: best, pingFails: 0 });
  await applyProxy();
  await updateAllIcons();
  broadcast({ event: "auto:switched", proxy: best, reason });
  return best;
}

// Ping the active proxy; after PING_FAILS_TO_SWITCH consecutive failures let
// auto mode replace it. Batches whose DIRECT control fetch also failed are
// discarded by the engine, so a dead network doesn't count as proxy failures.
async function healthPing() {
  const st = await getState();
  if (!st.autoMode || !st.enabled || !st.activeProxy) return;
  if (currentRun) return; // a running check refreshes results anyway

  const res = await runCheckList([st.activeProxy], { quiet: true });
  if (!res.ok || res.aborted || res.netDown || res.done === 0) return; // no verdict
  const r = res.results[pKey(st.activeProxy)];
  const healthy = r?.ok && (st.autoRules.requireHttps === false || r.httpsOk);

  if (healthy) {
    if (st.pingFails) await setState({ pingFails: 0 });
    return;
  }
  const fails = (st.pingFails || 0) + 1;
  await setState({ pingFails: fails });
  broadcast({ event: "ping:fail", fails });
  if (fails >= PING_FAILS_TO_SWITCH) await autoPick("failover");
}

// ── dynamic icon ─────────────────────────────────────────

function tabIsProxied(st, tabUrl) {
  if (!tabUrl || !/^https?:/i.test(tabUrl)) return false;
  if (st.proxyMode === "all") return true;
  return st.urlPatterns.some((p) => globToRegex(p).test(tabUrl));
}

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

async function syncAlarms(force = false) {
  const st = await getState();
  const interval = Math.max(1, Math.min(60, Number(st.bgCheckIntervalMin) || 10));
  await syncAlarm("refreshProxies", true, REFRESH_PERIOD_MIN, false);
  await syncAlarm("checkCycle", st.bgCheck || st.autoMode, interval, force);
  await syncAlarm("healthPing", st.autoMode, PING_PERIOD_MIN, force);
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === "refreshProxies") {
    const st = await getState();
    await fetchProxies(st.proxySource, st.fetchOpts);
    if ((st.bgCheck || st.autoMode) && !queuedBulk) checkCycle();
  } else if (alarm.name === "checkCycle") {
    if (!queuedBulk) checkCycle();
  } else if (alarm.name === "healthPing") {
    healthPing();
  }
});

// ── message handler ──────────────────────────────────────

const handlers = {
  async getState() {
    return getState();
  },

  async getCheckResults() {
    return getCheckResults();
  },

  async fetchProxies(msg) {
    return fetchProxies(msg.source, msg.opts || {});
  },

  async setEnabled(msg) {
    const st = await setState({ enabled: msg.enabled, pingFails: 0 });
    await applyProxy();
    await updateAllIcons();
    return st;
  },

  async setActiveProxy(msg) {
    const st = await setState({ activeProxy: msg.proxy, pingFails: 0 });
    if (st.enabled) await applyProxy();
    await updateAllIcons();
    return st;
  },

  async setProxyMode(msg) {
    const mode = msg.mode === "all" ? "all" : "rules";
    const st = await setState({ proxyMode: mode });
    await applyProxy();
    await updateAllIcons();
    return st;
  },

  async addUrlPattern(msg) {
    const cur = await getState();
    const patterns = cur.urlPatterns.includes(msg.pattern)
      ? cur.urlPatterns
      : [...cur.urlPatterns, msg.pattern];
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

  // Bulk test (Test All). Runs in the background; progress via broadcasts.
  async checkProxies(msg) {
    if (queuedBulk) return { started: false, error: "busy" };
    const list = (msg.proxies || []).slice(0, 300);
    if (!list.length) return { started: false, error: "empty" };
    runCheckList(list);
    return { started: true, total: list.length };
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
    return st;
  },

  async setAutoMode(msg) {
    const on = !!msg.enabled;
    const patch = { autoMode: on, pingFails: 0 };
    if (on) patch.enabled = true; // auto mode implies the main switch
    await setState(patch);
    await syncAlarms(true);
    await applyProxy();
    await updateAllIcons();
    if (on) {
      await autoPick("enable"); // instant pick from cached results…
      if (!queuedBulk) checkCycle(); // …then refresh with a real cycle
    }
    return getState();
  },

  async setAutoRules(msg) {
    const cur = await getState();
    const rules = { ...cur.autoRules, ...msg.rules };
    rules.countries = Array.isArray(rules.countries) ? rules.countries : [];
    rules.protocols = Array.isArray(rules.protocols) ? rules.protocols : [];
    rules.maxMs = Number(rules.maxMs) || 0;
    const st = await setState({ autoRules: rules });
    if (st.autoMode) await autoPick("rules");
    return getState();
  },
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.action) return false;
  const handler = handlers[msg.action];
  if (!handler) {
    sendResponse({ error: "unknown action" });
    return false;
  }
  handler(msg)
    .then(sendResponse)
    .catch((e) => sendResponse({ error: e.message }));
  return true;
});

// ── lifecycle ────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(() => {
  fetchProxies();
  updateAllIcons();
  syncAlarms();
});

chrome.runtime.onStartup.addListener(async () => {
  await applyProxy();
  await updateAllIcons();
  syncAlarms();
});
