import { test } from "node:test";
import assert from "node:assert/strict";
import { loadBackground } from "./helpers/fake-chrome.js";
import { compilePac } from "./helpers/pac-vm.js";

const P = { protocol: "http", ip: "10.0.0.1", port: "8080", proxy: "10.0.0.1:8080", country: "US" };

test("service worker boots and answers getState", async () => {
  const bg = await loadBackground();
  const st = await bg.send({ action: "getState" });
  assert.equal(st.enabled, false);
  assert.equal(st.proxyMode, "rules");
});

test("enabling with an active proxy in all-sites mode applies a PAC", async () => {
  const bg = await loadBackground();
  await bg.send({ action: "setActiveProxy", proxy: P });
  await bg.send({ action: "setProxyMode", mode: "all" });
  await bg.send({ action: "setEnabled", enabled: true });
  assert.equal(bg.proxyState.value.mode, "pac_script");
  const pac = compilePac(bg.proxyState.value.pacScript.data);
  assert.equal(pac("https://example.com/"), "PROXY 10.0.0.1:8080");

  await bg.send({ action: "setEnabled", enabled: false });
  assert.equal(bg.proxyState.value.mode, "system");
});

test("unknown actions get an error response", async () => {
  const bg = await loadBackground();
  assert.deepEqual(await bg.send({ action: "nope" }), { __error: "unknown action: nope" });
});

function mockProxifly(t, entries) {
  const realFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = realFetch));
  globalThis.fetch = async (url) => {
    if (String(url).includes("proxifly")) return new Response(JSON.stringify(entries));
    throw new Error(`unexpected fetch ${url}`);
  };
}

const sample = [
  { ip: "1.1.1.1", port: 80, protocol: "http", geolocation: { country: "US", city: "NYC" }, score: 5 },
  { ip: "2.2.2.2", port: 1080, protocol: "socks5", geolocation: { country: "DE" }, score: 9 },
  { ip: "3.3.3.3", port: 3128, protocol: "http", geolocation: { country: "DE" }, score: 1 },
];

test("fetched proxies go to the compact proxyList key, not into state", async (t) => {
  mockProxifly(t, sample);
  const bg = await loadBackground();
  const res = await bg.send({ action: "fetchProxies", source: "proxifly" });
  assert.deepEqual(res, { ok: true, count: 3 });
  assert.equal(bg.store.proxyList.v, 1);
  assert.equal(bg.store.proxyList.rows.length, 3);
  assert.equal(bg.store.state.proxies, undefined);
  const st = await bg.send({ action: "getState" });
  assert.equal(st.proxies, undefined);
});

test("getProxies filters and orders on the worker side", async (t) => {
  mockProxifly(t, sample);
  const bg = await loadBackground();
  await bg.send({ action: "fetchProxies", source: "proxifly" });
  const de = await bg.send({ action: "getProxies", countries: ["DE"], limit: 1 });
  assert.equal(de.matched, 2);
  assert.equal(de.total, 3);
  assert.equal(de.proxies.length, 1);
  assert.equal(de.proxies[0].ip, "2.2.2.2"); // higher score first among untested
  assert.deepEqual(de.countries, ["DE", "US"]);
  const all = await bg.send({ action: "getProxies", countries: ["DE"], serverFiltered: true });
  assert.equal(all.matched, 3);
});

test("a pre-2.2 state with an embedded list is migrated on boot", async () => {
  const legacy = [{ protocol: "http", ip: "4.4.4.4", port: "8080", proxy: "4.4.4.4:8080", country: "FR" }];
  const bg = await loadBackground({ seed: { state: { enabled: false, proxies: legacy, urlPatterns: ["a"] } } });
  assert.equal(bg.store.state.proxies, undefined);
  assert.deepEqual(bg.store.state.urlPatterns, ["a"]);
  assert.equal(bg.store.proxyList.rows[0][1], "4.4.4.4");
});

test("addUrlPattern normalizes input and old rules are migrated on boot", async () => {
  const bg = await loadBackground({
    seed: { state: { urlPatterns: ["*://*.google.com/*", "*example.com*", "*://x.org/a/*"] } },
  });
  assert.deepEqual(bg.store.state.urlPatterns, ["google.com", "example.com", "*://x.org/a/*"]);
  const res = await bg.send({ action: "addUrlPattern", pattern: "*.Site.io" });
  assert.deepEqual(res.patterns, ["google.com", "example.com", "*://x.org/a/*", "site.io"]);
});

test("an extension update refetches the saved source instead of resetting it", async (t) => {
  const urls = [];
  const realFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = realFetch));
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return new Response(JSON.stringify({ data: [{ ip: "5.5.5.5", port: "80", protocols: ["http"], country: "JP" }] }));
  };
  const bg = await loadBackground({
    seed: { state: { proxySource: "geonode", fetchOpts: { country: "JP" } } },
  });
  await bg.chrome.runtime.onInstalled.fire({ reason: "update" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(bg.store.state.proxySource, "geonode");
  assert.deepEqual(bg.store.state.fetchOpts, { country: "JP" });
  assert.ok(urls.length && urls.every((u) => u.includes("geonode") && u.includes("country=JP")), urls.join());
});

test("another extension owning the proxy is reported, not thrown", async () => {
  const bg = await loadBackground({ levelOfControl: "controlled_by_other_extensions" });
  await bg.send({ action: "setActiveProxy", proxy: P });
  await bg.send({ action: "setProxyMode", mode: "all" });
  const st = await bg.send({ action: "setEnabled", enabled: true });
  assert.equal(st.__error, undefined);
  assert.equal(st.proxyControl, "controlled_by_other_extensions");
  assert.equal(bg.proxyState.setCalls, 0);
});

test("handler exceptions come back as __error", async () => {
  const bg = await loadBackground();
  bg.chrome.storage.local.get = async () => {
    throw new Error("disk on fire");
  };
  assert.deepEqual(await bg.send({ action: "getCheckResults" }), { __error: "disk on fire" });
});

test("a failed fetch records lastFetchError", async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = realFetch));
  globalThis.fetch = async () => new Response("", { status: 503 });
  const bg = await loadBackground();
  const res = await bg.send({ action: "fetchProxies", source: "proxifly" });
  assert.equal(res.ok, false);
  assert.match(bg.store.state.lastFetchError, /503/);
});

test("the list refresh alarm only exists while the extension is in use", async () => {
  const bg = await loadBackground();
  await bg.chrome.runtime.onStartup.fire();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(bg.alarms.has("refreshProxies"), false);
  await bg.send({ action: "setEnabled", enabled: true });
  assert.equal(bg.alarms.has("refreshProxies"), true);
  await bg.send({ action: "setEnabled", enabled: false });
  assert.equal(bg.alarms.has("refreshProxies"), false);
});

test("WebRTC protection follows the proxy state", async () => {
  const bg = await loadBackground();
  await bg.send({ action: "setActiveProxy", proxy: P });
  await bg.send({ action: "setProxyMode", mode: "all" });
  await bg.send({ action: "setProtection", webrtcProtect: true });
  assert.equal(bg.privacy.webRTC, undefined); // proxy still off
  await bg.send({ action: "setEnabled", enabled: true });
  assert.equal(bg.privacy.webRTC, "disable_non_proxied_udp");
  await bg.send({ action: "setEnabled", enabled: false });
  assert.equal(bg.privacy.webRTC, undefined);
});

test("WebRTC protection is skipped without the optional privacy permission", async () => {
  const bg = await loadBackground();
  delete bg.chrome.privacy;
  await bg.send({ action: "setActiveProxy", proxy: P });
  await bg.send({ action: "setProxyMode", mode: "all" });
  await bg.send({ action: "setProtection", webrtcProtect: true });
  const st = await bg.send({ action: "setEnabled", enabled: true });
  assert.equal(st.__error, undefined);
  assert.equal(bg.proxyState.value.mode, "pac_script");
});

test("Test All with a filter checks every match, not just the rendered slice", async (t) => {
  mockProxifly(t, sample);
  const bg = await loadBackground();
  await bg.send({ action: "fetchProxies", source: "proxifly" });
  const res = await bg.send({ action: "checkProxies", filter: { countries: ["DE"] } });
  assert.deepEqual(res, { started: true, total: 2, matched: 2 });
  await bg.send({ action: "abortCheck" });
});

test("blocked proxies can be unblocked by key or all at once", async () => {
  const bg = await loadBackground();
  const Q = { ...P, ip: "10.0.0.9", proxy: "10.0.0.9:8080" };
  await bg.send({ action: "blockProxy", proxy: P });
  await bg.send({ action: "blockProxy", proxy: Q });
  let res = await bg.send({ action: "unblockProxy", key: "http://10.0.0.1:8080" });
  assert.deepEqual(Object.keys(res.blocked), ["http://10.0.0.9:8080"]);
  res = await bg.send({ action: "unblockProxy", all: true });
  assert.deepEqual(res.blocked, {});
});

test("pre-2.0 popup keys are migrated to _ui and removed", async () => {
  const bg = await loadBackground({ seed: { _proxySource: "speedx", _filters: { speedx: { countries: [], protocols: ["http"] } } } });
  assert.deepEqual(bg.store._ui, { source: "speedx", filters: { speedx: { countries: [], protocols: ["http"] } } });
  assert.equal("_proxySource" in bg.store, false);
  assert.equal("_filters" in bg.store, false);
});
