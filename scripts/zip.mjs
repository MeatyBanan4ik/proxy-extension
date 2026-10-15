// Packs the extension into dist/proxy-extension-<version>.zip (upload this to
// the Chrome Web Store, or load it unpacked after extracting). Signing a .crx
// is done by Chrome itself — see README.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const { version } = JSON.parse(readFileSync(path.join(root, "manifest.json"), "utf8"));
const out = path.join(root, "dist", `proxy-extension-${version}.zip`);

const FILES = [
  "manifest.json",
  "background.js",
  "popup.html",
  "popup.css",
  "popup.js",
  "multiselect.js",
  "sources.js",
  "lib",
  "icons",
];

mkdirSync(path.dirname(out), { recursive: true });
rmSync(out, { force: true });
execFileSync("zip", ["-qr", out, ...FILES], { cwd: root, stdio: "inherit" });
console.log(out);
