import { test } from "node:test";
import assert from "node:assert/strict";
import { registrableDomain, hostToRule, groupFailures } from "../lib/domains.js";

test("registrableDomain keeps ccTLD second levels", () => {
  assert.equal(registrableDomain("a.b.example.com"), "example.com");
  assert.equal(registrableDomain("www.bbc.co.uk"), "bbc.co.uk");
  assert.equal(registrableDomain("example.com"), "example.com");
});

test("hostToRule returns a domain rule, or the IP", () => {
  assert.equal(hostToRule("CDN.Example.com."), "example.com");
  assert.equal(hostToRule("10.1.2.3"), "10.1.2.3");
});

test("groupFailures merges hosts per rule, skips covered hosts, sorts by count", () => {
  const groups = groupFailures(
    [
      { host: "img.example.com", error: "net::ERR_CONNECTION_RESET", count: 2 },
      { host: "api.example.com", error: "net::ERR_TIMED_OUT", count: 3 },
      { host: "tracker.io", error: "net::ERR_NAME_NOT_RESOLVED", count: 9 },
      { host: "covered.net", error: "x", count: 50 },
    ],
    (h) => h === "covered.net"
  );
  assert.deepEqual(groups.map((g) => [g.rule, g.count]), [["tracker.io", 9], ["example.com", 5]]);
  assert.deepEqual(groups[1].hosts, ["img.example.com", "api.example.com"]);
  assert.equal(groups[1].errors.length, 2);
});
