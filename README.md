# Free Proxy Switcher

A Chrome (Manifest V3) extension that pulls free public proxy lists, checks them in the background and routes your browser through one of them. It can route every site or only the domains you choose. Auto mode keeps the fastest working proxy applied and replaces it when it stops responding.

## Read this first: what a free proxy can do to you

Free proxies are run by people you don't know. Treat each one as hostile.

- **It sees every site you visit** through it, by hostname.
- **It can read and change plain-HTTP pages**: inject scripts and ads, steal cookies, rewrite downloads. HTTPS pages stay encrypted. The "No certificate errors" auto-mode condition rejects proxies that break HTTPS on the test hosts.
- **It can log your traffic** and correlate it with your logins. Don't sign in to anything important while "All sites" is on.

The extension limits the damage where it can:

| Protection | Where |
|---|---|
| "Proxy HTTPS only" sends plain `http://` DIRECT, so a proxy never carries unencrypted traffic | Rules tab → Protection |
| "Block WebRTC IP leaks" stops WebRTC from revealing your real IP while the proxy is on. It asks for the optional `privacy` permission | Rules tab → Protection |
| A dead proxy never falls back to DIRECT. Pages fail instead of silently leaking your IP | always |
| Proxy addresses from the lists are validated strictly before they reach the PAC script, so a malicious list can't inject PAC code | always |

What it does **not** protect against: DNS for `http` and `socks4` proxies is resolved locally, browser fingerprinting, and anything outside Chrome.

While a check runs, the extension also sends requests DIRECT from your real IP to `www.msftconnecttest.com`. This happens only when a whole batch fails, to tell "network down" from "proxies dead". Connectivity-check hosts such as `connectivitycheck.gstatic.com` and `captive.apple.com` are briefly routed through the candidates being tested.

## Install

### From source (unpacked)

1. Clone the repo.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and pick the repo folder.

No build step is needed. The repo root is the extension.

### From a release zip

Run `npm run zip`, or download the `extension-zip` artifact from a CI run. Unzip it and load the folder as above, or upload the zip to the Chrome Web Store.

## Building a signed .crx

Chrome signs a `.crx` with a private key. The key fixes the extension ID, so the same key must be used for every release, and losing it changes the ID.

```sh
npm run zip                         # dist/proxy-extension-<version>.zip
# pack the unpacked folder with the existing key:
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --pack-extension="$PWD" --pack-extension-key="$HOME/.secrets/proxy-extension.pem"
```

**Keep the `.pem` out of the repo and out of shared project folders.** Store it in a password manager or a private directory with `chmod 600`, and keep a backup. `*.pem` and `*.crx` are git-ignored as a safety net.

## Using it

- **Proxies tab.** Pick a source and filter by country, protocol or text. Click a card to apply that proxy. **Test** checks one proxy, and **Test All** checks every match, up to 3000. ★ adds to favorites, 🚫 blocks it from auto mode.
- **Auto tab.** Background checking re-tests on a schedule. Auto mode applies the fastest proxy that meets your conditions: include or exclude countries and protocols, max response time, HTTPS must work, favorites only. Blocked proxies are listed here.
- **Rules tab.** Choose **Only URL rules** or **All sites**. A rule like `example.com` covers the domain and all its subdomains. Wildcard URL patterns (`*://example.com/path/*`) also work, but Chrome hides the path of `https://` URLs from proxy scripts, so path patterns only affect plain `http://`. **Add domains that failed to load** lists the domains whose requests failed on the current page and adds the ones you tick.

## Permissions

| Permission | Why |
|---|---|
| `proxy` | apply the PAC script |
| `storage`, `unlimitedStorage` | settings, check results and the proxy list. One source alone can hold 60k+ proxies |
| `alarms` | list refresh, background checks and health pings |
| `webRequest` + `<all_urls>` | record failed requests per tab for "Add domains that failed to load", read tab URLs for the toolbar icon, and fetch the proxy lists |
| `privacy` (optional) | only when you turn on "Block WebRTC IP leaks" |

## How it works

| File | Role |
|---|---|
| `background.js` | Service worker. Holds state, the check engine (two-phase: an HTTP screen in batches of 80, then HTTPS verification in batches of 5 using a distinct host per candidate), auto mode, alarms and message handlers |
| `sources.js` | Fetchers and parsers for the 7 list sources, with timeouts and size caps |
| `lib/pac.js` | PAC generation and rule matching |
| `lib/proxylist.js` | Compact storage format and list filtering and sorting |
| `lib/auto.js` | Auto-mode selection |
| `lib/proxy.js`, `lib/domains.js`, `lib/html.js` | Validation, host-to-rule conversion, HTML escaping and DOM sinks |
| `popup.*`, `multiselect.js` | The popup UI. It asks the worker for a filtered slice of the list |

Storage keys: `state` holds small settings, `proxyList` holds the compact list, `checkResults` and `checkStatus` hold checks, `_favorites` and `_ui` hold popup data.

## Development

```sh
npm ci
npm run lint     # ESLint, including no-unsanitized for the popup
npm test         # node:test, no browser needed
npm run check    # both
npm run zip
```

The tests run without a browser:

- generated PAC scripts are executed in `node:vm`, mimicking Chrome's stripping of https URLs (`test/helpers/pac-vm.js`);
- `background.js` is loaded against an in-memory `chrome.*` fake (`test/helpers/fake-chrome.js`) to test message handlers, storage layout, migrations and alarms;
- pure modules in `lib/` and `sources.js` are tested directly with a stubbed `fetch`.

CI (`.github/workflows/ci.yml`) runs lint, tests and the zip on every push and pull request.

The popup UI and real proxy traffic are not covered by automated tests. Check them by loading the extension unpacked.
