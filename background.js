// ── Proxifly Proxy Switcher – Background Service Worker ──

const PROXY_LIST_URL =
  "https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/all/data.json";

const GEONODE_API_URL =
  "https://proxylist.geonode.com/api/proxy-list";

const DEFAULT_STATE = {
  enabled: false,
  activeProxy: null,
  urlPatterns: [],
  proxies: [],
  lastFetch: 0,
  testUrl: "http://httpbin.org/ip",
  proxySource: "proxifly",
};

// ── helpers ──────────────────────────────────────────────

async function getState() {
  const data = await chrome.storage.local.get("state");
  return { ...DEFAULT_STATE, ...data.state };
}

async function setState(patch) {
  const cur = await getState();
  const next = { ...cur, ...patch };
  await chrome.storage.local.set({ state: next });
  return next;
}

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

// ── fetch proxy list ─────────────────────────────────────

async function fetchProxifly() {
  const res = await fetch(PROXY_LIST_URL);
  const list = await res.json();
  return list.map((p) => ({
    proxy: p.proxy,
    protocol: p.protocol,
    ip: p.ip,
    port: p.port,
    https: p.https,
    anonymity: p.anonymity,
    score: p.score,
    country: p.geolocation?.country || "??",
    city: p.geolocation?.city || "Unknown",
  }));
}

async function fetchGeonode(country, protocols) {
  const protoStr = protocols?.length > 0 ? protocols.join(",") : "http,https,socks4,socks5";
  const params = new URLSearchParams({
    protocols: protoStr,
    filterUpTime: "90",
    limit: "500",
    page: "1",
    sort_by: "lastChecked",
    sort_type: "desc",
  });
  if (country) params.set("country", country.toUpperCase());

  const res = await fetch(`${GEONODE_API_URL}?${params}`);
  if (!res.ok) {
    console.error("[proxy-ext] geonode error:", res.status);
    return [];
  }
  const json = await res.json();
  const proxies = [];
  for (const p of json.data || []) {
    for (const proto of p.protocols || []) {
      proxies.push({
        proxy: `${p.ip}:${p.port}`,
        protocol: proto,
        ip: p.ip,
        port: String(p.port),
        https: proto === "https",
        anonymity: p.anonymityLevel || "",
        score: p.upTime ? Math.round(parseFloat(p.upTime)) : null,
        country: p.country || "??",
        city: p.city || "Unknown",
      });
    }
  }
  return proxies;
}

async function fetchProxies(source, geonodeCountry, geonodeProtocols) {
  const src = source || "proxifly";
  try {
    const proxies = src === "geonode"
      ? await fetchGeonode(geonodeCountry, geonodeProtocols)
      : await fetchProxifly();
    await setState({ proxies, lastFetch: Date.now(), proxySource: src });
    return proxies;
  } catch (e) {
    console.error("[proxy-ext] fetch error:", e);
    await setState({ proxySource: src });
    return [];
  }
}

// ── apply / clear proxy ──────────────────────────────────

function buildPacScript(proxyInfo, patterns) {
  const { ip, port, protocol } = proxyInfo;
  const scheme = pacSchemeFor(protocol);
  const regexArray = patterns
    .map((p) => `new RegExp("^${globToRegex(p).source}$")`)
    .join(",\n    ");

  return `
function FindProxyForURL(url, host) {
  var patterns = [
    ${regexArray}
  ];
  for (var i = 0; i < patterns.length; i++) {
    if (patterns[i].test(url)) {
      return "${scheme} ${ip}:${port}";
    }
  }
  return "DIRECT";
}`.trim();
}

async function applyProxy() {
  const st = await getState();
  if (!st.enabled || !st.activeProxy || st.urlPatterns.length === 0) {
    return clearProxy();
  }
  const pac = buildPacScript(st.activeProxy, st.urlPatterns);
  chrome.proxy.settings.set({
    value: { mode: "pac_script", pacScript: { data: pac } },
    scope: "regular",
  });
}

function clearProxy() {
  chrome.proxy.settings.clear({ scope: "regular" });
}

// ── test tab management ──────────────────────────────────

let _testTabId = null;

async function ensureTestTab() {
  if (_testTabId !== null) {
    try { await chrome.tabs.get(_testTabId); return _testTabId; }
    catch (_) { _testTabId = null; }
  }
  const tab = await chrome.tabs.create({ url: "about:blank", active: false });
  _testTabId = tab.id;
  await new Promise((r) => setTimeout(r, 100));
  return _testTabId;
}

async function closeTestTab() {
  if (_testTabId !== null) {
    try { await chrome.tabs.remove(_testTabId); } catch (_) {}
    _testTabId = null;
  }
}

function waitForTabLoad(tabId, timeoutMs = 12000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.webNavigation?.onErrorOccurred?.removeListener?.(onError);
      clearTimeout(timer);
      resolve(val);
    };

    const timer = setTimeout(() => done({ ok: false, error: "timeout" }), timeoutMs);

    function onUpdated(id, info) {
      if (id === tabId && info.status === "complete") done({ ok: true });
    }
    function onError(details) {
      if (details.tabId === tabId) done({ ok: false, error: details.error || "nav_error" });
    }

    chrome.tabs.onUpdated.addListener(onUpdated);
    try { chrome.webNavigation?.onErrorOccurred?.addListener?.(onError); } catch (_) {}
  });
}

// ── test a single proxy ──────────────────────────────────

async function testProxy(proxyInfo, testUrl) {
  const url = testUrl || "http://httpbin.org/ip";
  const { protocol, ip, port } = proxyInfo;
  const scheme = pacSchemeFor(protocol);

  // Set PAC — no DIRECT fallback
  const testPac = `function FindProxyForURL(u, h) { return "${scheme} ${ip}:${port}"; }`;
  await new Promise((r) =>
    chrome.proxy.settings.set(
      { value: { mode: "pac_script", pacScript: { data: testPac } }, scope: "regular" }, r
    )
  );

  let tabId;
  try { tabId = await ensureTestTab(); }
  catch (err) { await applyProxy(); return { ok: false, ms: -1, error: "tab_create: " + err.message }; }

  const start = Date.now();
  try {
    await chrome.tabs.update(tabId, { url });
    const loadResult = await waitForTabLoad(tabId, 12000);
    const ms = Date.now() - start;

    if (!loadResult.ok) return { ok: false, ms, error: loadResult.error };

    let body = "";
    try {
      const [inj] = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => document.body?.innerText || "",
      });
      body = inj?.result || "";
    } catch (_) {}

    try { await chrome.tabs.update(tabId, { url: "about:blank" }); } catch (_) {}
    return { ok: true, ms, status: 200, body };
  } catch (err) {
    _testTabId = null;
    return { ok: false, ms: Date.now() - start, error: err.message };
  } finally {
    await applyProxy();
  }
}

// ── dynamic icon ─────────────────────────────────────────

async function updateIcon(tabId, tabUrl) {
  const st = await getState();

  let iconKey = "off";
  if (st.enabled && st.activeProxy) {
    iconKey = "on";
    if (tabUrl && st.urlPatterns.length > 0 &&
        st.urlPatterns.some((p) => globToRegex(p).test(tabUrl))) {
      iconKey = "active";
    }
  }

  const path = {
    16: `icons/icon-${iconKey}-16.png`,
    48: `icons/icon-${iconKey}-48.png`,
    128: `icons/icon-${iconKey}-128.png`,
  };

  tabId ? chrome.action.setIcon({ tabId, path }) : chrome.action.setIcon({ path });
}

chrome.tabs.onActivated.addListener(async (info) => {
  try { const tab = await chrome.tabs.get(info.tabId); await updateIcon(info.tabId, tab.url); } catch (_) {}
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.status === "complete") await updateIcon(tabId, tab.url);
});

async function updateAllIcons() {
  try { for (const tab of await chrome.tabs.query({})) await updateIcon(tab.id, tab.url); } catch (_) {}
  await updateIcon(null, null);
}

// ── message handler ──────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    switch (msg.action) {
      case "getState":
        sendResponse(await getState());
        break;

      case "fetchProxies": {
        const proxies = await fetchProxies(msg.source, msg.geonodeCountry, msg.geonodeProtocols);
        sendResponse({ count: proxies.length });
        break;
      }

      case "setEnabled": {
        const st = await setState({ enabled: msg.enabled });
        st.enabled ? await applyProxy() : clearProxy();
        await updateAllIcons();
        sendResponse(st);
        break;
      }

      case "setActiveProxy": {
        await setState({ activeProxy: msg.proxy });
        const st = await getState();
        if (st.enabled) await applyProxy();
        await updateAllIcons();
        sendResponse(st);
        break;
      }

      case "addUrlPattern": {
        const cur = await getState();
        const patterns = [...cur.urlPatterns];
        if (!patterns.includes(msg.pattern)) patterns.push(msg.pattern);
        await setState({ urlPatterns: patterns });
        if (cur.enabled) await applyProxy();
        await updateAllIcons();
        sendResponse({ patterns });
        break;
      }

      case "removeUrlPattern": {
        const cur = await getState();
        const patterns = cur.urlPatterns.filter((p) => p !== msg.pattern);
        await setState({ urlPatterns: patterns });
        if (cur.enabled) await applyProxy();
        await updateAllIcons();
        sendResponse({ patterns });
        break;
      }

      case "testProxy": {
        const result = await testProxy(msg.proxy, msg.testUrl);
        await closeTestTab();
        sendResponse(result);
        break;
      }

      case "abortTestAll":
        await chrome.storage.local.set({ testAllAbort: true });
        await closeTestTab();
        sendResponse({ ok: true });
        break;

      default:
        sendResponse({ error: "unknown action" });
    }
  })();
  return true;
});

// ── auto-refresh every 10 minutes ────────────────────────

chrome.alarms.create("refreshProxies", { periodInMinutes: 10 });
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === "refreshProxies") {
    const st = await getState();
    fetchProxies(st.proxySource);
  }
});

// ── initial fetch on install ─────────────────────────────

chrome.runtime.onInstalled.addListener(() => {
  fetchProxies();
  updateAllIcons();
});
