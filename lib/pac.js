// PAC script generation and URL-rule matching. Pure functions: the generated
// scripts are exercised in node:vm by test/pac.test.js.

import { isValidProxy } from "./proxy.js";

// Endpoints used to check candidates. For https:// URLs Chrome hands the PAC
// script only scheme+host (path/query stripped), so each proxy in a batch is
// routed by a DISTINCT host — that host set caps the batch size. Hosts are
// connectivity-check endpoints real pages never embed, so a check window can't
// meaningfully hijack user traffic.
export const HTTPS_ENDPOINTS = [
  { host: "connectivitycheck.gstatic.com", url: "https://connectivitycheck.gstatic.com/generate_204", status: 204 },
  { host: "captive.apple.com", url: "https://captive.apple.com/hotspot-detect.html", status: 200 },
  { host: "detectportal.firefox.com", url: "https://detectportal.firefox.com/success.txt", status: 200 },
  { host: "cp.cloudflare.com", url: "https://cp.cloudflare.com/generate_204", status: 204 },
  { host: "clients3.google.com", url: "https://clients3.google.com/generate_204", status: 204 },
];

// http:// URLs reach the PAC with the full query, so one host serves every
// slot: ?pxi=<slot> selects the candidate. Kept out of HTTPS_ENDPOINTS on
// purpose: real pages fetch https://www.gstatic.com heavily, and only the http
// probe (which users never request) should ride candidates.
export const HTTP_CHECK_HOST = "www.gstatic.com";
export const httpCheckUrl = (slot) => `http://${HTTP_CHECK_HOST}/generate_204?pxi=${slot}`;

// Fetched DIRECT only when a whole batch failed, to tell "network is down" from
// "these proxies are dead".
export const CONTROL = { host: "www.msftconnecttest.com", url: "http://www.msftconnecttest.com/connecttest.txt", status: 200 };

export function globToRegex(pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp("^" + escaped + "$");
}

// ── URL rules ──
// A rule is either a domain ("example.com" — the domain and all subdomains,
// matched against the host) or a glob over the URL ("*://example.com/path*").
// Note Chrome hands the PAC only scheme+host for https URLs, so glob paths only
// work for plain http.

const DOMAIN_RULE_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/i;

export function isDomainRule(rule) {
  return DOMAIN_RULE_RE.test(rule);
}

// Canonical form for user input: "*.Example.com" / ".example.com" → "example.com".
export function normalizeRule(rule) {
  const r = String(rule).trim();
  const d = r.replace(/^\*?\./, "").toLowerCase();
  return isDomainRule(d) ? d : r;
}

export function hostMatchesDomain(host, domain) {
  const h = host.toLowerCase();
  return h === domain || (h.length > domain.length && h.endsWith("." + domain));
}

// What Chrome passes as `url` to FindProxyForURL.
export function pacVisibleUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol === "https:" || u.protocol === "wss:") return `${u.protocol}//${u.host}/`;
  } catch (_) {}
  return url;
}

export function ruleMatches(rule, url) {
  if (isDomainRule(rule)) {
    let host;
    try {
      host = new URL(url).hostname;
    } catch (_) {
      return false;
    }
    return hostMatchesDomain(host, rule.toLowerCase());
  }
  return globToRegex(rule).test(pacVisibleUrl(url));
}

// Old versions stored "Add current site" as "*://*.example.com/*" (missed the
// bare domain) and failed-domain rules as "*example.com*" (also matched
// notexample.com). Both meant "this domain", so convert them.
export function migrateRule(rule) {
  const m = /^\*:\/\/\*\.([a-z0-9.-]+)\/\*$/i.exec(rule) || /^\*([a-z0-9.-]+)\*$/i.exec(rule);
  if (m && isDomainRule(m[1])) return m[1].toLowerCase();
  return rule;
}

export function pacSchemeFor(protocol) {
  if (protocol === "socks4") return "SOCKS";
  if (protocol === "socks5") return "SOCKS5";
  return "PROXY";
}

// Only ever called with proxies that passed isValidProxy.
export const proxyDirective = (p) => `${pacSchemeFor(p.protocol)} ${p.ip}:${p.port}`;

const PAC_BYPASS =
  'if (isPlainHostName(host) || host === "127.0.0.1" || host === "[::1]") return "DIRECT";';

export function proxyShouldBeActive(st) {
  return (
    !!st.enabled &&
    isValidProxy(st.activeProxy) &&
    (st.proxyMode === "all" || st.urlPatterns.length > 0)
  );
}

// The user's normal routing, as PAC statements ending in a return.
export function buildRoutingSnippet(st) {
  if (!proxyShouldBeActive(st)) return 'return "DIRECT";';

  const proxyReturn = JSON.stringify(proxyDirective(st.activeProxy));
  // "HTTPS only": an untrusted proxy only ever carries encrypted traffic; plain
  // http goes direct instead of through a server that can read and alter it.
  const httpsGate = st.httpsOnly
    ? 'if (url.lastIndexOf("https://", 0) !== 0 && url.lastIndexOf("wss://", 0) !== 0) return "DIRECT";\n  '
    : "";
  if (st.proxyMode === "all") return `${httpsGate}return ${proxyReturn};`;

  // JSON.stringify escapes backslashes/quotes so rules can't break the PAC source.
  const domains = st.urlPatterns.filter(isDomainRule).map((d) => d.toLowerCase());
  const regexes = st.urlPatterns
    .filter((p) => !isDomainRule(p))
    .map((p) => `new RegExp(${JSON.stringify(globToRegex(p).source)})`)
    .join(",\n    ");

  return `
  ${httpsGate}var h = host.toLowerCase();
  var domains = ${JSON.stringify(domains)};
  for (var d = 0; d < domains.length; d++) {
    var dom = domains[d];
    if (h === dom || (h.length > dom.length && h.substring(h.length - dom.length - 1) === "." + dom)) return ${proxyReturn};
  }
  var patterns = [
    ${regexes}
  ];
  for (var i = 0; i < patterns.length; i++) {
    if (patterns[i].test(url)) return ${proxyReturn};
  }
  return "DIRECT";`;
}

export function buildPacScript(st) {
  return `function FindProxyForURL(url, host) { ${PAC_BYPASS} ${buildRoutingSnippet(st)} }`;
}

// PAC used while a check batch is in flight: test endpoints route through the
// candidates, the control host goes DIRECT, everything else keeps the user's
// normal routing so browsing is not disturbed. The https cert probe needs a
// distinct host per candidate, so hostRoutes is only populated for full checks.
export function buildCheckPac(st, batch, withHttps) {
  const httpRoutes = batch.map(proxyDirective);
  const hostRoutes = {};
  if (withHttps) {
    batch.forEach((p, i) => {
      if (i < HTTPS_ENDPOINTS.length) hostRoutes[HTTPS_ENDPOINTS[i].host] = proxyDirective(p);
    });
  }

  return `
function FindProxyForURL(url, host) {
  if (host === ${JSON.stringify(CONTROL.host)}) return "DIRECT";
  if (host === ${JSON.stringify(HTTP_CHECK_HOST)} && url.lastIndexOf("http://", 0) === 0) {
    var httpRoutes = ${JSON.stringify(httpRoutes)};
    var qi = url.indexOf("pxi=");
    if (qi !== -1) {
      var n = parseInt(url.substring(qi + 4), 10);
      if (!isNaN(n) && httpRoutes[n]) return httpRoutes[n];
    }
  }
  var hostRoutes = ${JSON.stringify(hostRoutes)};
  if (url.lastIndexOf("https://", 0) === 0 && Object.prototype.hasOwnProperty.call(hostRoutes, host)) {
    return hostRoutes[host];
  }
  ${PAC_BYPASS}
  ${buildRoutingSnippet(st)}
}`.trim();
}

// Whether the user's rules send this tab's URL through the proxy (icon state).
export function tabIsProxied(st, tabUrl) {
  if (!tabUrl || !/^https?:/i.test(tabUrl)) return false;
  if (st.httpsOnly && !/^https:/i.test(tabUrl)) return false;
  if (st.proxyMode === "all") return true;
  return st.urlPatterns.some((p) => ruleMatches(p, tabUrl));
}
