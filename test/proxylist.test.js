import { test } from "node:test";
import assert from "node:assert/strict";
import { packProxies, unpackProxies, filterProxies, sortForDisplay, countriesOf } from "../lib/proxylist.js";
import { pKey } from "../lib/proxy.js";

const mk = (i, over = {}) => ({
  protocol: ["http", "https", "socks4", "socks5"][i % 4],
  ip: `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`,
  port: String(1000 + (i % 50000)),
  proxy: "",
  country: ["US", "DE", "??"][i % 3],
  city: i % 5 ? "" : "Berlin",
  anonymity: "elite",
  score: i % 100,
  source: "proxifly",
  ...over,
});
const fix = (p) => ({ ...p, proxy: `${p.ip}:${p.port}` });

test("pack/unpack round-trips and drops invalid entries", () => {
  const list = [fix(mk(1)), fix(mk(2)), { protocol: "http", ip: "bad", port: "1" }];
  const back = unpackProxies(packProxies(list));
  assert.equal(back.length, 2);
  assert.deepEqual(back[0], list[0]);
  assert.deepEqual(back[1], list[1]);
});

test("unpack ignores unknown formats", () => {
  assert.deepEqual(unpackProxies(undefined), []);
  assert.deepEqual(unpackProxies({ v: 99, rows: [] }), []);
  assert.deepEqual(unpackProxies([{ ip: "1.1.1.1" }]), []);
});

test("a 70k list packs well under chrome.storage.local's 10 MB quota", () => {
  const list = Array.from({ length: 70000 }, (_, i) => fix(mk(i)));
  const plain = JSON.stringify(list).length;
  const packed = JSON.stringify(packProxies(list)).length;
  assert.ok(packed < 5_000_000, `packed ${packed} bytes`);
  assert.ok(packed < plain / 2, `packed ${packed} vs plain ${plain}`);
});

test("filterProxies by country, protocol and search", () => {
  const list = [0, 1, 2, 3, 4, 5].map((i) => fix(mk(i)));
  assert.equal(filterProxies(list, { countries: ["US"] }).length, 2);
  assert.equal(filterProxies(list, { protocols: ["socks5"] }).length, 1);
  assert.equal(filterProxies(list, { search: "berlin" }).length, 2);
  assert.equal(filterProxies(list, { search: list[3].ip }).length, 1);
});

test("sortForDisplay: working https first by speed, blocked last", () => {
  const [a, b, c, d] = [0, 1, 2, 3].map((i) => fix(mk(i)));
  const results = {
    [pKey(a)]: { ok: true, httpsOk: false, ms: 100 },
    [pKey(b)]: { ok: true, httpsOk: true, ms: 900 },
    [pKey(c)]: { ok: false },
    [pKey(d)]: { ok: true, httpsOk: true, ms: 200 },
  };
  const blocked = { [pKey(d)]: 1 };
  assert.deepEqual(sortForDisplay([a, b, c, d], { results, blocked }), [b, a, c, d]);
});

test("countriesOf returns sorted unique codes", () => {
  assert.deepEqual(countriesOf([fix(mk(0)), fix(mk(1)), fix(mk(3))]), ["DE", "US"]);
});
