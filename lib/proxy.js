// Proxy identity and validation, shared by the service worker, the popup and
// the source parsers. No chrome.* here so it runs under node:test.

// ip/port flow into PAC directive strings ("PROXY ip:port"), so anything but
// an octet-accurate IPv4 and a numeric port could smuggle a second directive.
const OCTET = "(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)";
export const IPV4_RE = new RegExp(`^${OCTET}(?:\\.${OCTET}){3}$`);
export const PROTOCOLS = new Set(["http", "https", "socks4", "socks5"]);

export function isValidPort(p) {
  const n = Number(p);
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

export function isValidProxy(p) {
  return !!p && PROTOCOLS.has(p.protocol) && IPV4_RE.test(String(p.ip)) && isValidPort(p.port);
}

// Unique key: the same ip:port can appear with different protocols.
export const pKey = (p) => `${p.protocol}://${p.proxy || `${p.ip}:${p.port}`}`;
