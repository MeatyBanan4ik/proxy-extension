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

const IPV4_HOST_RE = /^\d{1,3}(\.\d{1,3}){3}$/;

// The domain rule that covers a host: its registrable domain (so one rule
// covers the CDN subdomains a site uses), or the IP itself.
export function hostToRule(host) {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (IPV4_HOST_RE.test(h)) return h;
  return registrableDomain(h);
}

// Group a tab's failed requests into candidate rules, most failures first,
// skipping hosts already covered by an existing rule.
export function groupFailures(failures, isCovered = () => false) {
  const groups = new Map();
  for (const f of failures) {
    if (isCovered(f.host)) continue;
    const rule = hostToRule(f.host);
    const g = groups.get(rule) || { rule, hosts: [], count: 0, errors: new Set() };
    if (!g.hosts.includes(f.host)) g.hosts.push(f.host);
    g.count += f.count || 1;
    if (f.error) g.errors.add(f.error);
    groups.set(rule, g);
  }
  return [...groups.values()]
    .map((g) => ({ ...g, errors: [...g.errors] }))
    .sort((a, b) => b.count - a.count || a.rule.localeCompare(b.rule));
}
