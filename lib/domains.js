// Turning hostnames into proxy rules.

// Common second-level labels under a 2-letter ccTLD (e.g. co.uk, com.ua), so we
// keep 3 labels there instead of collapsing to the public suffix.
const SECOND_LEVEL = new Set(["co", "com", "org", "net", "gov", "edu", "ac", "gob", "go"]);

export function registrableDomain(host) {
  const labels = host.split(".").filter(Boolean);
  if (labels.length <= 2) return host;
  const last = labels[labels.length - 1];
  const sll = labels[labels.length - 2];
  if (last.length === 2 && SECOND_LEVEL.has(sll)) return labels.slice(-3).join(".");
  return labels.slice(-2).join(".");
}

// One rule per registrable domain (covers all its subdomains via the leading/
// trailing wildcards); IPs matched the same way.
export function hostToPattern(host) {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return `*${host}*`;
  return `*${registrableDomain(host)}*`;
}
