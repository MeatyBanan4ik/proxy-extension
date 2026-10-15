// Compact storage format for the fetched proxy list, plus the filtering and
// ordering the popup asks the service worker for.
//
// A source can return 60k+ proxies (proxifly ≈ 66k on 2026-10-16). As plain
// objects that is ~11.5 MB of JSON, over chrome.storage.local's 10 MB quota.
// Rows of positional fields cut it to roughly a third and keep it out of the
// small, frequently rewritten "state" blob.

import { isValidProxy, pKey } from "./proxy.js";

export const PROXY_LIST_VERSION = 1;
const FIELDS = ["protocol", "ip", "port", "country", "city", "anonymity", "score", "source"];

export function packProxies(list) {
  const rows = [];
  for (const p of list) {
    if (!isValidProxy(p)) continue;
    rows.push([
      p.protocol,
      p.ip,
      Number(p.port),
      p.country && p.country !== "??" ? p.country : "",
      p.city || "",
      p.anonymity || "",
      p.score ?? null,
      p.source || "",
    ]);
  }
  return { v: PROXY_LIST_VERSION, rows };
}

export function unpackProxies(packed) {
  if (!packed || packed.v !== PROXY_LIST_VERSION || !Array.isArray(packed.rows)) return [];
  const out = [];
  for (const r of packed.rows) {
    const p = {};
    FIELDS.forEach((f, i) => (p[f] = r[i]));
    p.port = String(p.port);
    p.country = p.country || "??";
    p.proxy = `${p.ip}:${p.port}`;
    if (isValidProxy(p)) out.push(p);
  }
  return out;
}

export function countriesOf(list) {
  return [...new Set(list.map((p) => p.country))].sort();
}

// countries/protocols are skipped when the source already filtered server-side.
export function filterProxies(list, { countries = [], protocols = [], search = "" } = {}) {
  let out = list;
  if (countries.length) {
    const s = new Set(countries);
    out = out.filter((p) => s.has(p.country));
  }
  if (protocols.length) {
    const s = new Set(protocols);
    out = out.filter((p) => s.has(p.protocol));
  }
  const q = search.trim().toLowerCase();
  if (q) {
    out = out.filter(
      (p) => p.proxy.includes(q) || p.country.toLowerCase().includes(q) || (p.city && p.city.toLowerCase().includes(q))
    );
  }
  return out;
}

// Blocked last; then working (HTTPS-clean, then fastest), then untested (best
// source score first), then failed.
export function sortForDisplay(list, { results = {}, blocked = {} } = {}) {
  return list.slice().sort((a, b) => {
    const ka = pKey(a), kb = pKey(b);
    const aBl = blocked[ka] ? 1 : 0, bBl = blocked[kb] ? 1 : 0;
    if (aBl !== bBl) return aBl - bBl;
    const ra = results[ka], rb = results[kb];
    const aOk = ra?.ok ? 1 : 0, bOk = rb?.ok ? 1 : 0;
    if (aOk !== bOk) return bOk - aOk;
    if (aOk && bOk) {
      const aS = ra.httpsOk ? 1 : 0, bS = rb.httpsOk ? 1 : 0;
      if (aS !== bS) return bS - aS;
      return (ra.ms || 9999) - (rb.ms || 9999);
    }
    const aT = ra ? 1 : 0, bT = rb ? 1 : 0;
    if (aT !== bT) return aT - bT;
    return (b.score || 0) - (a.score || 0);
  });
}
