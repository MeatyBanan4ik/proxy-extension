import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalize,
  parseIpPortList,
  parseProtoIpPortList,
  fetchFromSource,
  SOURCES,
} from "../sources.js";

test("normalize accepts a clean proxy and uppercases the country", () => {
  const p = normalize({ ip: "1.2.3.4", port: 8080, protocol: "http", country: "us", source: "x" });
  assert.equal(p.proxy, "1.2.3.4:8080");
  assert.equal(p.country, "US");
  assert.equal(p.port, "8080");
});

test("normalize rejects anything that could smuggle a PAC directive", () => {
  assert.equal(normalize({ ip: "1.2.3.4; DIRECT", port: 80, protocol: "http" }), null);
  assert.equal(normalize({ ip: "999.1.1.1", port: 80, protocol: "http" }), null);
  assert.equal(normalize({ ip: "1.2.3.4", port: "80 DIRECT", protocol: "http" }), null);
  assert.equal(normalize({ ip: "1.2.3.4", port: 0, protocol: "http" }), null);
  assert.equal(normalize({ ip: "1.2.3.4", port: 80, protocol: "ftp" }), null);
});

test("normalize replaces a malformed country with ??", () => {
  assert.equal(normalize({ ip: "1.2.3.4", port: 80, protocol: "http", country: "USA" }).country, "??");
});

test("parseIpPortList skips junk lines", () => {
  const out = parseIpPortList("1.1.1.1:80\n# comment\n\n 2.2.2.2:3128 \nbad:line\n300.1.1.1:80", "http", "s");
  assert.deepEqual(out.map((p) => p.proxy), ["1.1.1.1:80", "2.2.2.2:3128"]);
});

test("parseProtoIpPortList reads the protocol from each line", () => {
  const out = parseProtoIpPortList("socks5://1.1.1.1:1080\nhttp://2.2.2.2:80\nftp://3.3.3.3:21", "s");
  assert.deepEqual(out.map((p) => `${p.protocol}://${p.proxy}`), ["socks5://1.1.1.1:1080", "http://2.2.2.2:80"]);
});

test("fetchFromSource('all') merges, dedupes and survives a failing source", async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = realFetch));
  globalThis.fetch = async (url) => {
    if (url.includes("proxifly")) {
      return new Response(JSON.stringify([{ ip: "1.1.1.1", port: 80, protocol: "http", geolocation: { country: "DE" } }]));
    }
    if (url.includes("monosans")) return new Response("http://1.1.1.1:80\nsocks5://2.2.2.2:1080\n");
    return new Response("nope", { status: 500 });
  };
  const out = await fetchFromSource("all");
  const keys = out.map((p) => `${p.protocol}://${p.proxy}`).sort();
  assert.deepEqual(keys, ["http://1.1.1.1:80", "socks5://2.2.2.2:1080"]);
  // the geo-aware source wins the duplicate
  assert.equal(out.find((p) => p.proxy === "1.1.1.1:80").country, "DE");
});

test("fetchFromSource throws when every source fails", async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = realFetch));
  globalThis.fetch = async () => new Response("", { status: 503 });
  await assert.rejects(fetchFromSource("all"), /All sources failed/);
});

test("every registered source has a label and a fetcher", () => {
  for (const [id, s] of Object.entries(SOURCES)) {
    assert.ok(s.label, id);
    assert.equal(typeof s.fetch, "function", id);
  }
});

import { LIMITS } from "../sources.js";

test("a hung source times out instead of stalling the refresh", async (t) => {
  const realFetch = globalThis.fetch;
  const saved = { ...LIMITS };
  t.after(() => {
    globalThis.fetch = realFetch;
    Object.assign(LIMITS, saved);
  });
  LIMITS.timeoutMs = 30;
  globalThis.fetch = (_url, { signal }) =>
    new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
  await assert.rejects(fetchFromSource("monosans"), /timed out/);
});

test("oversized responses and lists are rejected or capped", async (t) => {
  const realFetch = globalThis.fetch;
  const saved = { ...LIMITS };
  t.after(() => {
    globalThis.fetch = realFetch;
    Object.assign(LIMITS, saved);
  });
  globalThis.fetch = async () =>
    new Response("http://1.1.1.1:80\nhttp://1.1.1.2:80\nhttp://1.1.1.3:80\n");
  LIMITS.maxPerSource = 2;
  assert.equal((await fetchFromSource("monosans")).length, 2);
  LIMITS.maxBytes = 10;
  await assert.rejects(fetchFromSource("monosans"), /too large/);
});
