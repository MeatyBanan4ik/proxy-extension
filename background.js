// ── Proxifly Proxy Switcher – Background Service Worker ──

const PROXY_LIST_URL =
  "https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/all/data.json";

const DEFAULT_STATE = {
  enabled: false,          // global on/off
  activeProxy: null,       // { proxy, protocol, ip, port, country, ... }
  urlPatterns: [],         // ["*://example.com/*", ...]
  proxies: [],             // full fetched list
  lastFetch: 0,
  testUrl: "http://httpbin.org/ip",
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

// ── fetch proxy list ─────────────────────────────────────

async function fetchProxies() {
  try {
    const res = await fetch(PROXY_LIST_URL);
    const list = await res.json();
    // normalise
    const proxies = list.map((p) => ({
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
    await setState({ proxies, lastFetch: Date.now() });
    return proxies;
  } catch (e) {
    console.error("[proxy-ext] fetch error:", e);
    return [];
  }
}

// ── apply / clear proxy ──────────────────────────────────

function buildPacScript(proxyInfo, patterns) {
  const { protocol, ip, port } = proxyInfo;

  // Map protocol names to PAC-compatible scheme strings
  let pacScheme;
  switch (protocol) {
    case "socks4":
      pacScheme = "SOCKS";
      break;
    case "socks5":
      pacScheme = "SOCKS5";
      break;
    case "http":
    case "https":
    default:
      pacScheme = "PROXY";
      break;
  }

  // Convert glob patterns like *://example.com/* → regex
  const regexes = patterns.map((p) => {
    const escaped = p
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".");
    return escaped;
  });

  const regexArray = regexes.map((r) => `new RegExp("^${r}$")`).join(",\n    ");

  return `
function FindProxyForURL(url, host) {
  var patterns = [
    ${regexArray}
  ];
  for (var i = 0; i < patterns.length; i++) {
    if (patterns[i].test(url)) {
      return "${pacScheme} ${ip}:${port}";
    }
  }
  return "DIRECT";
}`.trim();
}

async function applyProxy() {
  const state = await getState();
  if (!state.enabled || !state.activeProxy || state.urlPatterns.length === 0) {
    await clearProxy();
    return;
  }

  const pac = buildPacScript(state.activeProxy, state.urlPatterns);

  chrome.proxy.settings.set(
    {
      value: {
        mode: "pac_script",
        pacScript: { data: pac },
      },
      scope: "regular",
    },
    () => {
      console.log("[proxy-ext] proxy applied:", state.activeProxy.proxy);
    }
  );
}

async function clearProxy() {
  chrome.proxy.settings.clear({ scope: "regular" }, () => {
    console.log("[proxy-ext] proxy cleared");
  });
}

// ── test tab management ──────────────────────────────────
//
// Navigation-based testing: we navigate an actual tab to the test URL
// through chrome.proxy.  Tab navigation ALWAYS respects proxy settings,
// unlike fetch() from about:blank or extension contexts.
//
// Flow per test:
//   1. Set PAC → all traffic goes through test proxy (no DIRECT fallback)
//   2. Navigate tab to https://httpbin.org/ip (or custom test URL)
//   3. Wait for "complete" status or timeout → success / failure
//   4. Optionally read body with executeScript
//   5. Navigate back to about:blank to reset for next test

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
  await new Promise((r) => setTimeout(r, 100));
  return _testTabId;
}

async function closeTestTab() {
  if (_testTabId !== null) {
    try { await chrome.tabs.remove(_testTabId); } catch (_) {}
    _testTabId = null;
  }
}

// ── wait for a tab to finish loading with timeout ────────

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
      if (id !== tabId) return;
      if (info.status === "complete") {
        done({ ok: true });
      }
    }

    function onError(details) {
      if (details.tabId !== tabId) return;
      done({ ok: false, error: details.error || "nav_error" });
    }

    chrome.tabs.onUpdated.addListener(onUpdated);
    // webNavigation.onErrorOccurred fires on net errors (proxy refused, etc.)
    try {
      chrome.webNavigation?.onErrorOccurred?.addListener?.(onError);
    } catch (_) {}
  });
}

// ── test a single proxy ──────────────────────────────────

async function testProxy(proxyInfo, testUrl) {
  const url = testUrl || "http://httpbin.org/ip";
  const { protocol, ip, port } = proxyInfo;
  const pacScheme =
    protocol === "socks4" ? "SOCKS" :
    protocol === "socks5" ? "SOCKS5" : "PROXY";

  // 1. Set PAC — no DIRECT fallback, dead proxy = net error
  const testPac = `function FindProxyForURL(u, h) { return "${pacScheme} ${ip}:${port}"; }`;

  await new Promise((resolve) =>
    chrome.proxy.settings.set(
      { value: { mode: "pac_script", pacScript: { data: testPac } }, scope: "regular" },
      resolve
    )
  );

  let tabId;
  try {
    tabId = await ensureTestTab();
  } catch (err) {
    await applyProxy();
    return { ok: false, ms: -1, error: "tab_create: " + err.message };
  }

  const start = Date.now();
  try {
    // 2. Navigate the tab to the test URL (navigation goes through proxy)
    await chrome.tabs.update(tabId, { url });

    // 3. Wait for the page to finish loading or error out
    const loadResult = await waitForTabLoad(tabId, 12000);
    const ms = Date.now() - start;

    if (!loadResult.ok) {
      return { ok: false, ms, error: loadResult.error };
    }

    // 4. Read the response body to verify proxy actually worked
    let body = "";
    try {
      const [injection] = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => document.body?.innerText || "",
      });
      body = injection?.result || "";
    } catch (_) {}

    // 5. Navigate back to about:blank so next test starts clean
    try { await chrome.tabs.update(tabId, { url: "about:blank" }); } catch (_) {}

    return { ok: true, ms, status: 200, body };
  } catch (err) {
    // If tab was closed mid-test, reset
    _testTabId = null;
    return { ok: false, ms: Date.now() - start, error: err.message };
  } finally {
    // 6. Always restore previous proxy state
    await applyProxy();
  }
}

// ── dynamic icon ─────────────────────────────────────────

function globToRegex(pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp("^" + escaped + "$");
}

function urlMatchesPatterns(url, patterns) {
  return patterns.some((p) => globToRegex(p).test(url));
}

async function updateIcon(tabId, tabUrl) {
  const state = await getState();

  let iconKey = "off"; // grey
  if (state.enabled && state.activeProxy) {
    iconKey = "on"; // red — proxy enabled
    if (tabUrl && state.urlPatterns.length > 0 && urlMatchesPatterns(tabUrl, state.urlPatterns)) {
      iconKey = "active"; // green — proxy active on this site
    }
  }

  const path = {
    16: `icons/icon-${iconKey}-16.png`,
    48: `icons/icon-${iconKey}-48.png`,
    128: `icons/icon-${iconKey}-128.png`,
  };

  if (tabId) {
    chrome.action.setIcon({ tabId, path });
  } else {
    chrome.action.setIcon({ path });
  }
}

// Update icon when tab changes or navigates
chrome.tabs.onActivated.addListener(async (info) => {
  try {
    const tab = await chrome.tabs.get(info.tabId);
    await updateIcon(info.tabId, tab.url);
  } catch (_) {}
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.status === "complete") {
    await updateIcon(tabId, tab.url);
  }
});

// Refresh all tabs' icons after proxy state changes
async function updateAllIcons() {
  try {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      await updateIcon(tab.id, tab.url);
    }
  } catch (_) {}
  // Also set default icon
  await updateIcon(null, null);
}

// ── message handler ──────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    switch (msg.action) {
      case "getState": {
        sendResponse(await getState());
        break;
      }

      case "fetchProxies": {
        const proxies = await fetchProxies();
        sendResponse({ count: proxies.length });
        break;
      }

      case "setEnabled": {
        const state = await setState({ enabled: msg.enabled });
        if (state.enabled) await applyProxy();
        else await clearProxy();
        await updateAllIcons();
        sendResponse(state);
        break;
      }

      case "setActiveProxy": {
        await setState({ activeProxy: msg.proxy });
        const state = await getState();
        if (state.enabled) await applyProxy();
        await updateAllIcons();
        sendResponse(state);
        break;
      }

      case "setUrlPatterns": {
        await setState({ urlPatterns: msg.patterns });
        const state = await getState();
        if (state.enabled) await applyProxy();
        await updateAllIcons();
        sendResponse(state);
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
        const cur2 = await getState();
        const pats = cur2.urlPatterns.filter((p) => p !== msg.pattern);
        await setState({ urlPatterns: pats });
        if (cur2.enabled) await applyProxy();
        await updateAllIcons();
        sendResponse({ patterns: pats });
        break;
      }

      case "testProxy": {
        const result = await testProxy(msg.proxy, msg.testUrl);
        // Close persistent tab after single test (not in batch)
        await closeTestTab();
        sendResponse(result);
        break;
      }

      case "abortTestAll": {
        await chrome.storage.local.set({ testAllAbort: true });
        await closeTestTab();
        sendResponse({ ok: true });
        break;
      }

      case "testAllProxies": {
        // msg.proxies = array of proxy objects to test sequentially
        const results = [];
        const testList = msg.proxies || [];
        for (const p of testList) {
          // Check if abort was requested
          const abortData = await chrome.storage.local.get("testAllAbort");
          if (abortData.testAllAbort) break;

          const r = await testProxy(p, msg.testUrl);
          results.push({ proxy: p.proxy, ...r });
          // Send progress update via storage so popup can poll
          await chrome.storage.local.set({
            testAllProgress: {
              total: testList.length,
              done: results.length,
              results,
            },
          });
        }
        // Close the persistent test tab when batch is done
        await closeTestTab();
        // Clean up
        await chrome.storage.local.remove(["testAllProgress", "testAllAbort"]);
        sendResponse({ results });
        break;
      }

      default:
        sendResponse({ error: "unknown action" });
    }
  })();
  return true; // keep channel open for async
});

// ── auto-refresh every 10 minutes ────────────────────────

chrome.alarms.create("refreshProxies", { periodInMinutes: 10 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "refreshProxies") fetchProxies();
});

// ── initial fetch on install ─────────────────────────────
chrome.runtime.onInstalled.addListener(() => {
  fetchProxies();
  updateAllIcons();
});
