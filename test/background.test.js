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
  assert.deepEqual(await bg.send({ action: "nope" }), { error: "unknown action" });
});
