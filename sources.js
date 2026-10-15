// ── Proxy source registry ────────────────────────────────

// Shared by background.js (fetching) and popup.js (labels/metadata).
// Every fetcher returns proxies normalized to:
//   { proxy: "ip:port", protocol, ip, port, anonymity, score, country, city, source }

import { IPV4_RE, PROTOCOLS, isValidPort } from "./lib/proxy.js";

const IP_PORT_RE = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{2,5})$/;
const PROTO_IP_PORT_RE = /^(https?|socks[45]):\/\/(\d{1,3}(?:\.\d{1,3}){3}):(\d{2,5})$/;

// Returns a clean proxy object, or null if it can't be safely represented.
export function normalize({ ip, port, protocol, anonymity = "", score = null, country = "??", city = "", source }) {
  const ipS = String(ip);
  const portS = String(port);
  if (!IPV4_RE.test(ipS) || !isValidPort(portS) || !PROTOCOLS.has(protocol)) return null;
  return {
    proxy: `${ipS}:${portS}`,
    protocol,
    ip: ipS,
    port: portS,
    anonymity: typeof anonymity === "string" ? anonymity : "",
    score,
    country: /^[A-Za-z]{2}$/.test(country) ? country.toUpperCase() : "??",
    city: typeof city === "string" ? city : "",
    source,
  };
}

// Every source is a third-party list without an SLA: bound how long a fetch
// may take and how much it may return, so one hung or bloated source can't
// stall the refresh or blow the storage budget. Mutable for tests.
export const LIMITS = {
  timeoutMs: 45000, // proxifly's JSON is ~18 MB (2026-10)
  maxBytes: 30 * 1024 * 1024,
  maxPerSource: 100000,
};

async function fetchText(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), LIMITS.timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    const declared = Number(res.headers.get("content-length"));
    if (declared > LIMITS.maxBytes) throw new Error(`response too large (${declared} bytes) for ${url}`);
    const text = await res.text();
    if (text.length > LIMITS.maxBytes) throw new Error(`response too large for ${url}`);
    return text;
  } catch (e) {
    if (ctrl.signal.aborted) throw new Error(`timed out after ${LIMITS.timeoutMs} ms: ${url}`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url) {
  return JSON.parse(await fetchText(url));
}

// Parse plain "ip:port" lines, one per line.
export function parseIpPortList(text, protocol, source) {
  const out = [];
  for (const line of text.split("\n")) {
    const m = line.trim().match(IP_PORT_RE);
    if (!m) continue;
    const n = normalize({ ip: m[1], port: m[2], protocol, source });
    if (n) out.push(n);
  }
  return out;
}

// Parse "protocol://ip:port" lines.
export function parseProtoIpPortList(text, source) {
  const out = [];
  for (const line of text.split("\n")) {
    const m = line.trim().match(PROTO_IP_PORT_RE);
    if (!m) continue;
    const n = normalize({ protocol: m[1], ip: m[2], port: m[3], source });
    if (n) out.push(n);
  }
  return out;
}

// Fetch several per-protocol text files, tolerating individual failures.
async function fetchProtocolFiles(files, source) {
  const results = await Promise.allSettled(
    files.map(async ({ url, protocol }) => parseIpPortList(await fetchText(url), protocol, source))
  );
  // If every file failed, surface the error instead of returning an empty list
  // that would silently replace the stored one.
  if (results.every((r) => r.status === "rejected")) throw results[0].reason;
  return results.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
}

// ── Individual sources ───────────────────────────────────

async function fetchProxifly() {
  const list = await fetchJson(
    "https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/all/data.json"
  );
  return list
    .map((p) =>
      normalize({
        ip: p.ip,
        port: p.port,
        protocol: p.protocol,
        anonymity: p.anonymity || "",
        score: p.score ?? null,
        country: p.geolocation?.country || "??",
        city: p.geolocation?.city && p.geolocation.city !== "Unknown" ? p.geolocation.city : "",
        source: "proxifly",
      })
    )
    .filter(Boolean);
}

async function fetchGeonode({ country, protocols } = {}) {
  const params = new URLSearchParams({
    protocols: protocols?.length ? protocols.join(",") : "http,https,socks4,socks5",
    filterUpTime: "90",
    limit: "500",
    page: "1",
    sort_by: "lastChecked",
    sort_type: "desc",
  });
  if (country) params.set("country", country.toUpperCase());

  const json = await fetchJson(`https://proxylist.geonode.com/api/proxy-list?${params}`);
  const out = [];
  for (const p of json.data || []) {
    for (const proto of p.protocols || []) {
      const n = normalize({
        ip: p.ip,
        port: p.port,
        protocol: proto,
        anonymity: p.anonymityLevel || "",
        score: p.upTime != null ? Math.round(parseFloat(p.upTime)) : null,
        country: p.country || "??",
        city: p.city && p.city !== "Unknown" ? p.city : "",
        source: "geonode",
      });
      if (n) out.push(n);
    }
  }
  return out;
}

async function fetchProxyScrape() {
  const json = await fetchJson(
    "https://api.proxyscrape.com/v4/free-proxy-list/get?request=displayproxies&format=json&limit=1000"
  );
  return (json.proxies || [])
    .map((p) =>
      normalize({
        ip: p.ip,
        port: p.port,
        protocol: p.protocol,
        anonymity: p.anonymity || "",
        score: p.uptime != null ? Math.round(p.uptime) : null,
        country: p.ip_data?.countryCode || "??",
        city: p.ip_data?.city || "",
        source: "proxyscrape",
      })
    )
    .filter(Boolean);
}

async function fetchMonosans() {
  const text = await fetchText(
    "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/all.txt"
  );
  return parseProtoIpPortList(text, "monosans");
}

const SPEEDX_BASE = "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master";

async function fetchSpeedX() {
  return fetchProtocolFiles(
    [
      { url: `${SPEEDX_BASE}/http.txt`, protocol: "http" },
      { url: `${SPEEDX_BASE}/socks4.txt`, protocol: "socks4" },
      { url: `${SPEEDX_BASE}/socks5.txt`, protocol: "socks5" },
    ],
    "speedx"
  );
}

const ROOSTERKID_BASE = "https://raw.githubusercontent.com/roosterkid/openproxylist/main";

async function fetchOpenProxyList() {
  return fetchProtocolFiles(
    [
      { url: `${ROOSTERKID_BASE}/HTTPS_RAW.txt`, protocol: "https" },
      { url: `${ROOSTERKID_BASE}/SOCKS4_RAW.txt`, protocol: "socks4" },
      { url: `${ROOSTERKID_BASE}/SOCKS5_RAW.txt`, protocol: "socks5" },
    ],
    "openproxylist"
  );
}

const VAKHOV_BASE = "https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master";

async function fetchVakhov() {
  return fetchProtocolFiles(
    [
      { url: `${VAKHOV_BASE}/http.txt`, protocol: "http" },
      { url: `${VAKHOV_BASE}/https.txt`, protocol: "https" },
      { url: `${VAKHOV_BASE}/socks4.txt`, protocol: "socks4" },
      { url: `${VAKHOV_BASE}/socks5.txt`, protocol: "socks5" },
    ],
    "vakhov"
  );
}

// ── Registry ─────────────────────────────────────────────
// geo:          source provides country/city data
// serverFilter: country/protocol filters are applied by the API (refetch on change)

export const SOURCES = {
  proxifly: { label: "Proxifly", geo: true, serverFilter: false, fetch: fetchProxifly },
  geonode: { label: "Geonode", geo: true, serverFilter: true, fetch: fetchGeonode },
  proxyscrape: { label: "ProxyScrape", geo: true, serverFilter: false, fetch: fetchProxyScrape },
  monosans: { label: "Monosans", geo: false, serverFilter: false, fetch: fetchMonosans },
  speedx: { label: "TheSpeedX", geo: false, serverFilter: false, fetch: fetchSpeedX },
  openproxylist: { label: "OpenProxyList", geo: false, serverFilter: false, fetch: fetchOpenProxyList },
  vakhov: { label: "Vakhov", geo: false, serverFilter: false, fetch: fetchVakhov },
};

export const ALL_SOURCES_ID = "all";

// Fetch one source, or merge every source when id === "all".
// Duplicate proxies (same protocol + ip:port) keep the first hit;
// geo-aware sources are fetched first so their entries win.
export async function fetchFromSource(id, opts = {}) {
  const capped = async (sid) => (await SOURCES[sid].fetch(opts)).slice(0, LIMITS.maxPerSource);
  if (id !== ALL_SOURCES_ID) {
    if (!SOURCES[id]) throw new Error(`Unknown source: ${id}`);
    return capped(id);
  }

  const ids = Object.keys(SOURCES).sort(
    (a, b) => Number(SOURCES[b].geo) - Number(SOURCES[a].geo)
  );
  const results = await Promise.allSettled(ids.map(capped));

  const seen = new Set();
  const merged = [];
  for (const r of results) {
    if (r.status !== "fulfilled") continue;
    for (const p of r.value) {
      const key = `${p.protocol}://${p.proxy}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(p);
    }
  }
  if (merged.length === 0 && results.every((r) => r.status === "rejected")) {
    throw new Error("All sources failed");
  }
  return merged;
}
