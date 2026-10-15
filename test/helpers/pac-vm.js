// Runs a generated PAC script in an isolated V8 context, the way Chrome's PAC
// resolver does: for https:// (and wss://) URLs Chrome strips path and query
// before calling FindProxyForURL, so we do the same.
import vm from "node:vm";

const PAC_GLOBALS = {
  isPlainHostName: (h) => !h.includes("."),
  dnsDomainIs: (h, d) => h.length >= d.length && h.slice(-d.length) === d,
};

export function compilePac(script) {
  const ctx = vm.createContext({ ...PAC_GLOBALS });
  vm.runInContext(script, ctx, { timeout: 1000 });
  return (url) => {
    const u = new URL(url);
    const seen = /^(https|wss):$/.test(u.protocol) ? `${u.protocol}//${u.host}/` : url;
    return ctx.FindProxyForURL(seen, u.hostname);
  };
}
