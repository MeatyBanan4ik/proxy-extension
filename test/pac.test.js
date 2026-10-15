import { test } from "node:test";
import assert from "node:assert/strict";
import { compilePac } from "./helpers/pac-vm.js";
import {
  buildPacScript,
  buildCheckPac,
  proxyShouldBeActive,
  globToRegex,
  httpCheckUrl,
  HTTPS_ENDPOINTS,
  CONTROL,
} from "../lib/pac.js";

const P1 = { protocol: "http", ip: "10.0.0.1", port: "8080", proxy: "10.0.0.1:8080" };
const P2 = { protocol: "socks5", ip: "10.0.0.2", port: "1080", proxy: "10.0.0.2:1080" };
const P3 = { protocol: "socks4", ip: "10.0.0.3", port: "1081", proxy: "10.0.0.3:1081" };

const base = { enabled: true, activeProxy: P1, proxyMode: "all", urlPatterns: [] };

test("disabled → everything DIRECT", () => {
  const pac = compilePac(buildPacScript({ ...base, enabled: false }));
  assert.equal(pac("https://example.com/x"), "DIRECT");
});

test("all sites → proxy, but localhost and plain hosts stay DIRECT", () => {
  const pac = compilePac(buildPacScript(base));
  assert.equal(pac("https://example.com/x"), "PROXY 10.0.0.1:8080");
  assert.equal(pac("http://127.0.0.1:3000/"), "DIRECT");
  assert.equal(pac("http://intranet/"), "DIRECT");
});

test("socks protocols map to SOCKS / SOCKS5 directives", () => {
  assert.equal(compilePac(buildPacScript({ ...base, activeProxy: P2 }))("https://a.com/"), "SOCKS5 10.0.0.2:1080");
  assert.equal(compilePac(buildPacScript({ ...base, activeProxy: P3 }))("https://a.com/"), "SOCKS 10.0.0.3:1081");
});

test("a dead proxy never falls back to DIRECT", () => {
  const pac = compilePac(buildPacScript(base));
  assert.ok(!pac("https://example.com/").includes("DIRECT"));
});

test("rules mode routes only matching URLs", () => {
  const pac = compilePac(buildPacScript({ ...base, proxyMode: "rules", urlPatterns: ["*://*.example.com/*"] }));
  assert.equal(pac("https://www.example.com/page"), "PROXY 10.0.0.1:8080");
  assert.equal(pac("https://other.com/"), "DIRECT");
});

test("rules mode with no rules is inactive", () => {
  assert.equal(proxyShouldBeActive({ ...base, proxyMode: "rules" }), false);
});

test("an invalid active proxy is never written into the PAC", () => {
  const evil = { protocol: "http", ip: '1.2.3.4"; return "DIRECT', port: "80" };
  assert.equal(proxyShouldBeActive({ ...base, activeProxy: evil }), false);
  assert.equal(compilePac(buildPacScript({ ...base, activeProxy: evil }))("https://a.com/"), "DIRECT");
});

test("patterns with quotes or backslashes cannot break out of the PAC source", () => {
  const st = { ...base, proxyMode: "rules", urlPatterns: ['*"); return "DIRECT"; //*', "*\\*"] };
  const pac = compilePac(buildPacScript(st));
  assert.equal(pac("https://example.com/"), "DIRECT");
});

test("globToRegex escapes regex metacharacters", () => {
  assert.ok(globToRegex("*://a.b/*").test("https://a.b/"));
  assert.ok(!globToRegex("*://a.b/*").test("https://aXb/"));
});

test("check PAC routes each http slot and each https host to its candidate", () => {
  const pac = compilePac(buildCheckPac({ ...base, enabled: false }, [P1, P2, P3], true));
  assert.equal(pac(httpCheckUrl(0)), "PROXY 10.0.0.1:8080");
  assert.equal(pac(httpCheckUrl(2)), "SOCKS 10.0.0.3:1081");
  assert.equal(pac(HTTPS_ENDPOINTS[1].url), "SOCKS5 10.0.0.2:1080");
  assert.equal(pac(CONTROL.url), "DIRECT");
  // user traffic keeps the normal routing (here: disabled → DIRECT)
  assert.equal(pac("https://example.com/"), "DIRECT");
  // https to the http-probe host is not hijacked
  assert.equal(pac("https://www.gstatic.com/x.js"), "DIRECT");
});

test("check PAC without https leaves the https endpoints on normal routing", () => {
  const pac = compilePac(buildCheckPac(base, [P2], false));
  assert.equal(pac(httpCheckUrl(0)), "SOCKS5 10.0.0.2:1080");
  assert.equal(pac(HTTPS_ENDPOINTS[0].url), "PROXY 10.0.0.1:8080");
});
