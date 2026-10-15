// Minimal in-memory chrome.* for loading background.js under node:test.
// Only what the service worker touches is implemented.

function event() {
  const listeners = [];
  return {
    addListener: (fn) => listeners.push(fn),
    removeListener: (fn) => listeners.splice(listeners.indexOf(fn) >>> 0, 1),
    hasListeners: () => listeners.length > 0,
    listeners,
    fire: (...args) => Promise.all(listeners.map((fn) => fn(...args))),
  };
}

export function createFakeChrome({ levelOfControl = "controllable_by_this_extension", tabs = [], seed = {} } = {}) {
  const store = structuredClone(seed);
  const clone = (v) => (v === undefined ? undefined : structuredClone(v));
  const proxyState = { value: { mode: "system" }, levelOfControl, setCalls: 0 };
  const alarms = new Map();
  const broadcasts = [];
  const privacy = {};

  const chrome = {
    storage: {
      local: {
        async get(keys) {
          if (keys == null) return clone(store);
          const list = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
          const out = {};
          for (const k of list) if (k in store) out[k] = clone(store[k]);
          return out;
        },
        async set(obj) {
          for (const [k, v] of Object.entries(obj)) store[k] = clone(v);
        },
        async remove(keys) {
          for (const k of [].concat(keys)) delete store[k];
        },
      },
    },
    proxy: {
      settings: {
        async get() {
          return { value: proxyState.value, levelOfControl: proxyState.levelOfControl };
        },
        async set({ value }) {
          if (!proxyState.levelOfControl.endsWith("this_extension")) throw new Error("not controllable");
          proxyState.setCalls++;
          proxyState.value = value;
          proxyState.levelOfControl = "controlled_by_this_extension";
        },
        async clear() {
          proxyState.value = { mode: "system" };
          if (proxyState.levelOfControl === "controlled_by_this_extension") {
            proxyState.levelOfControl = "controllable_by_this_extension";
          }
        },
      },
    },
    privacy: {
      network: {
        webRTCIPHandlingPolicy: {
          async set({ value }) {
            privacy.webRTC = value;
          },
          async clear() {
            delete privacy.webRTC;
          },
        },
      },
    },
    alarms: {
      async get(name) {
        return alarms.get(name);
      },
      async create(name, info) {
        alarms.set(name, { name, ...info });
      },
      async clear(name) {
        return alarms.delete(name);
      },
      onAlarm: event(),
    },
    tabs: {
      async query() {
        return tabs;
      },
      async get(id) {
        return tabs.find((t) => t.id === id);
      },
      onRemoved: event(),
      onActivated: event(),
      onUpdated: event(),
    },
    action: { async setIcon() {} },
    webRequest: { onErrorOccurred: event() },
    runtime: {
      onMessage: event(),
      onInstalled: event(),
      onStartup: event(),
      async sendMessage(msg) {
        broadcasts.push(msg);
      },
    },
  };

  // Send a popup-style message and resolve with the handler's response.
  const send = (msg) =>
    new Promise((resolve) => {
      const l = chrome.runtime.onMessage.listeners[0];
      const async = l(msg, {}, resolve);
      if (!async) resolve(undefined);
    });

  return { chrome, store, proxyState, alarms, broadcasts, privacy, send };
}

let n = 0;
// Fresh copy of background.js against a fresh fake chrome.
export async function loadBackground(opts) {
  const fake = createFakeChrome(opts);
  globalThis.chrome = fake.chrome;
  await import(`../../background.js?i=${n++}`);
  await new Promise((r) => setTimeout(r, 10)); // let the boot IIFE settle
  return fake;
}
