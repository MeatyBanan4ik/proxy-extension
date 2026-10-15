import { test } from "node:test";
import assert from "node:assert/strict";
import { decideAutoPick, matchesAutoRules } from "../lib/auto.js";
import { pKey } from "../lib/proxy.js";

const mk = (ip, country = "US", protocol = "http") => ({ protocol, ip, port: "80", proxy: `${ip}:80`, country });
const A = mk("1.1.1.1"), B = mk("2.2.2.2", "DE"), C = mk("3.3.3.3", "FR", "socks5");
const ok = (ms, httpsOk = true) => ({ ok: true, httpsOk, ms });

const st = (over = {}) => ({ autoRules: { requireHttps: true, maxMs: 0 }, blocked: {}, activeProxy: null, ...over });

test("picks the fastest usable proxy", () => {
  const results = { [pKey(A)]: ok(900), [pKey(B)]: ok(300), [pKey(C)]: ok(500) };
  const d = decideAutoPick({ st: st(), candidates: [A, B, C], results, favSet: new Set(), reason: "cycle" });
  assert.equal(d.action, "switch");
  assert.equal(d.proxy, B);
});

test("skips blocked, failed, https-broken and too-slow proxies", () => {
  const results = { [pKey(A)]: ok(100, false), [pKey(B)]: { ok: false }, [pKey(C)]: ok(4000) };
  const d = decideAutoPick({
    st: st({ autoRules: { requireHttps: true, maxMs: 3000 } }),
    candidates: [A, B, C],
    results,
    favSet: new Set(),
    reason: "cycle",
  });
  assert.equal(d.action, "stall");
});

test("keeps the current proxy unless the best one is clearly faster", () => {
  const results = { [pKey(A)]: ok(400), [pKey(B)]: ok(350) };
  assert.equal(
    decideAutoPick({ st: st({ activeProxy: A }), candidates: [A, B], results, favSet: new Set(), reason: "cycle" }).action,
    "keep"
  );
  results[pKey(B)] = ok(100);
  assert.equal(
    decideAutoPick({ st: st({ activeProxy: A }), candidates: [A, B], results, favSet: new Set(), reason: "cycle" }).proxy,
    B
  );
});

test("a pinned proxy is kept while it works, replaced on failover", () => {
  const results = { [pKey(A)]: ok(2000), [pKey(B)]: ok(100) };
  const s = st({ activeProxy: A, userPinned: true });
  assert.equal(decideAutoPick({ st: s, candidates: [A, B], results, favSet: new Set(), reason: "cycle" }).action, "keep");
  assert.equal(decideAutoPick({ st: s, candidates: [A, B], results, favSet: new Set(), reason: "failover" }).proxy, B);
});

test("matchesAutoRules honours include, exclude and favorites", () => {
  assert.ok(matchesAutoRules(A, { countries: ["US"] }, new Set()));
  assert.ok(!matchesAutoRules(A, { excludeCountries: ["US"] }, new Set()));
  assert.ok(!matchesAutoRules(C, { protocols: ["http"] }, new Set()));
  assert.ok(!matchesAutoRules(A, { onlyFavorites: true }, new Set()));
  assert.ok(matchesAutoRules(A, { onlyFavorites: true }, new Set([pKey(A)])));
});
