// Auto-mode selection logic, free of chrome.* so it can be unit-tested.

import { isValidProxy, pKey } from "./proxy.js";

export function matchesAutoRules(p, rules, favSet) {
  if (!rules) return true;
  if (rules.onlyFavorites && !favSet.has(pKey(p))) return false;
  if (rules.countries?.length && !rules.countries.includes(p.country)) return false;
  if (rules.protocols?.length && !rules.protocols.includes(p.protocol)) return false;
  if (rules.excludeCountries?.length && rules.excludeCountries.includes(p.country)) return false;
  if (rules.excludeProtocols?.length && rules.excludeProtocols.includes(p.protocol)) return false;
  return true;
}

// Decide what auto mode should do. The current proxy is kept unless it is
// broken (reason "failover"), or the best candidate is clearly faster — mild
// stickiness so auto mode doesn't churn between near-equals. A hand-picked
// (userPinned) proxy is kept until it dies.
//
// Returns { action: "keep" } | { action: "switch", proxy } | { action: "stall" }.
export function decideAutoPick({ st, candidates, results, favSet, reason }) {
  const rules = st.autoRules || {};
  const blocked = st.blocked || {};

  const usable = (p) => {
    if (!isValidProxy(p) || blocked[pKey(p)]) return false;
    const r = results[pKey(p)];
    if (!r?.ok) return false;
    if (rules.requireHttps !== false && !r.httpsOk) return false;
    if (rules.maxMs > 0 && r.ms > rules.maxMs) return false;
    return matchesAutoRules(p, rules, favSet);
  };

  const pool = candidates.filter(usable).sort((a, b) => results[pKey(a)].ms - results[pKey(b)].ms);

  const cur = st.activeProxy;
  const curKey = cur ? pKey(cur) : null;
  const best = pool.find((p) => pKey(p) !== curKey) || null;

  if (cur && usable(cur) && reason !== "failover") {
    if (st.userPinned) return { action: "keep" };
    const curMs = results[curKey].ms;
    if (!best || curMs <= results[pKey(best)].ms * 1.25 + 100) return { action: "keep" };
  }
  if (!best) return { action: "stall" };
  return { action: "switch", proxy: best };
}
