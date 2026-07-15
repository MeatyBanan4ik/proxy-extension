// ── Proxy Switcher – Background Service Worker ───────────

import { fetchFromSource } from "./sources.js";

const TEST_TIMEOUT_MS = 10000;
const REFRESH_PERIOD_MIN = 15;

const DEFAULT_STATE = {
  enabled: false,
  activeProxy: null,
  proxyMode: "rules", // "rules" — only matching URL patterns | "all" — every site
  urlPatterns: [],
  proxies: [],
  lastFetch: 0,
  testUrl: "http://httpbin.org/ip",
  proxySource: "proxifly",
  fetchOpts: {}, // last server-side filter opts (geonode country/protocols)
};

// ── state helpers ────────────────────────────────────────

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

function buildPacScript(st) {
  const { ip, port, protocol } = st.activeProxy;
  const proxyReturn = JSON.stringify(`${pacSchemeFor(protocol)} ${ip}:${port}`);
  const bypass =
    'if (isPlainHostName(host) || host === "127.0.0.1" || host === "[::1]") return "DIRECT";';

  if (st.proxyMode === "all") {
    return `function FindProxyForURL(url, host) { ${bypass} return ${proxyReturn}; }`;
  }

  // JSON.stringify escapes backslashes/quotes so patterns can't break the PAC source.
  const regexes = st.urlPatterns
    .map((p) => `new RegExp(${JSON.stringify(globToRegex(p).source)})`)
    .join(",\n    ");

  return `
function FindProxyForURL(url, host) {
  ${bypass}
  var patterns = [
    ${regexes}
  ];
  for (var i = 0; i < patterns.length; i++) {
    if (patterns[i].test(url)) return ${proxyReturn};
  }
  return "DIRECT";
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

// ── test tab management ──────────────────────────────────

let _testTabId = null;

async function ensureTestTab() {
  if (_testTabId !== null) {
    try {
      await chrome.tabs.get(_testTabId);
      return _testTabId;
    } catch (_) {
      _testTabId = null;
    }
  }
  const tab = await chrome.tabs.create({ url: "about:blank", active: false });
  _testTabId = tab.id;
  return _testTabId;
}

async function closeTestTab() {
  if (_testTabId !== null) {
    const id = _testTabId;
    _testTabId = null;
    try { await chrome.tabs.remove(id); } catch (_) {}
  }
}

function waitForTabLoad(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      try { chrome.webNavigation.onErrorOccurred.removeListener(onError); } catch (_) {}
      clearTimeout(timer);
      resolve(val);
    };

    const timer = setTimeout(() => done({ ok: false, error: "timeout" }), timeoutMs);

    function onUpdated(id, info) {
      if (id === tabId && info.status === "complete") done({ ok: true });
    }
    function onError(details) {
      if (details.tabId === tabId && details.frameId === 0) {
        done({ ok: false, error: details.error || "nav_error" });
      }
    }

    chrome.tabs.onUpdated.addListener(onUpdated);
    try { chrome.webNavigation.onErrorOccurred.addListener(onError); } catch (_) {}
  });
}

// Route the whole browser through the candidate proxy (no DIRECT fallback),
// load the test URL in a hidden tab, then restore the user's proxy settings.
async function testProxy(proxyInfo, testUrl) {
  const url = testUrl || DEFAULT_STATE.testUrl;
  const { protocol, ip, port } = proxyInfo;
  const testPac = `function FindProxyForURL(u, h) { return "${pacSchemeFor(protocol)} ${ip}:${port}"; }`;

  await chrome.proxy.settings.set({
    value: { mode: "pac_script", pacScript: { data: testPac } },
    scope: "regular",
  });

  let tabId;
  try {
    tabId = await ensureTestTab();
  } catch (err) {
    await applyProxy();
    return { ok: false, ms: -1, error: "tab_create: " + err.message };
  }

  const start = Date.now();
  try {
    await chrome.tabs.update(tabId, { url });
    const loadResult = await waitForTabLoad(tabId, TEST_TIMEOUT_MS);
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
    return { ok: true, ms, body };
  } catch (err) {
    _testTabId = null;
    return { ok: false, ms: Date.now() - start, error: err.message };
  } finally {
    await applyProxy();
  }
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

// ── message handler ──────────────────────────────────────

const handlers = {
  async getState() {
    return getState();
  },

  async fetchProxies(msg) {
    return fetchProxies(msg.source, msg.opts || {});
  },

  async setEnabled(msg) {
    const st = await setState({ enabled: msg.enabled });
    await applyProxy();
    await updateAllIcons();
    return st;
  },

  async setActiveProxy(msg) {
    const st = await setState({ activeProxy: msg.proxy });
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

  async testProxy(msg) {
    const result = await testProxy(msg.proxy, msg.testUrl);
    await closeTestTab();
    return result;
  },

  async abortTest() {
    await closeTestTab();
    return { ok: true };
  },
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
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

// ── auto-refresh & lifecycle ─────────────────────────────

chrome.alarms.create("refreshProxies", { periodInMinutes: REFRESH_PERIOD_MIN });

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== "refreshProxies") return;
  const st = await getState();
  fetchProxies(st.proxySource, st.fetchOpts);
});

chrome.runtime.onInstalled.addListener(() => {
  fetchProxies();
  updateAllIcons();
});

chrome.runtime.onStartup.addListener(async () => {
  await applyProxy();
  await updateAllIcons();
});
