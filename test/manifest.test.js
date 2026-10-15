import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";

const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));

test("manifest asks only for the permissions the code uses", () => {
  // tabs: tab URLs come from the <all_urls> host permission.
  // clipboardWrite: navigator.clipboard.writeText on a click needs nothing.
  for (const p of ["tabs", "clipboardWrite"]) assert.ok(!manifest.permissions.includes(p), p);
});

test("manifest version matches package.json", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.version, pkg.version);
});

test("every file the manifest references exists", () => {
  const files = [
    manifest.background.service_worker,
    manifest.action.default_popup,
    ...Object.values(manifest.icons),
    ...Object.values(manifest.action.default_icon),
  ];
  for (const f of files) assert.ok(existsSync(new URL(`../${f}`, import.meta.url)), f);
});
