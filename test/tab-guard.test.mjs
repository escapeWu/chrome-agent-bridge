import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  DEFAULT_TAB_GUARD_SETTINGS,
  MANAGED_TABS_SESSION_KEY,
  TAB_GUARD_SETTINGS_KEY,
  createTabGuard,
  normalizeTabGuardSettings,
} from "../extension/tab-guard.js";

globalThis.crypto ??= webcrypto;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeChromeMock(initialTabs = [], { localStore = {}, sessionStore = {} } = {}) {
  const tabs = new Map(initialTabs.map((t) => [t.id, { ...t }]));
  let nextId = Math.max(100, ...initialTabs.map((t) => t.id + 1));
  const created = [];
  const removed = [];
  const updated = [];

  const chromeApi = {
    storage: {
      local: {
        async get(keys) {
          return Object.fromEntries(keys.filter((k) => k in localStore).map((k) => [k, localStore[k]]));
        },
        async set(values) {
          Object.assign(localStore, values);
        },
      },
      session: {
        async get(keys) {
          return Object.fromEntries(keys.filter((k) => k in sessionStore).map((k) => [k, sessionStore[k]]));
        },
        async set(values) {
          Object.assign(sessionStore, values);
        },
      },
    },
    tabs: {
      async get(tabId) {
        const tab = tabs.get(tabId);
        if (!tab) throw new Error(`No tab ${tabId}`);
        return { ...tab };
      },
      async query(filter = {}) {
        return [...tabs.values()]
          .filter((tab) => filter.windowId == null || tab.windowId === filter.windowId)
          .map((tab) => ({ ...tab }));
      },
      async create(props) {
        const id = nextId++;
        const tab = {
          id,
          windowId: props.windowId ?? 1,
          active: props.active !== false,
          title: "",
          url: props.url || "about:blank",
        };
        tabs.set(id, tab);
        created.push(tab);
        return { ...tab };
      },
      async update(tabId, props) {
        const existing = tabs.get(tabId);
        if (!existing) throw new Error(`No tab ${tabId}`);
        const next = { ...existing, ...props };
        tabs.set(tabId, next);
        updated.push({ tabId, props });
        return { ...next };
      },
      async remove(tabId) {
        if (!tabs.has(tabId)) throw new Error(`No tab ${tabId}`);
        tabs.delete(tabId);
        removed.push(tabId);
      },
    },
  };

  return { chromeApi, tabs, localStore, sessionStore, created, removed, updated };
}

test("normalizeTabGuardSettings clamps out-of-range values and preserves defaults", () => {
  assert.deepEqual(normalizeTabGuardSettings(undefined), DEFAULT_TAB_GUARD_SETTINGS);
  assert.deepEqual(
    normalizeTabGuardSettings({ enabled: false, idleTtlMinutes: 1, maxManagedTabs: 999 }),
    { enabled: false, idleTtlMinutes: 5, maxManagedTabs: 50 },
  );
  assert.deepEqual(
    normalizeTabGuardSettings({ enabled: true, idleTtlMinutes: 99999, maxManagedTabs: -4 }),
    { enabled: true, idleTtlMinutes: 1440, maxManagedTabs: 0 },
  );
});

test("bridge-owned tab ownership persists across service-worker restart via storage.session", async () => {
  const localStore = {};
  const sessionStore = {};
  const mock = makeChromeMock(
    [{ id: 1, windowId: 1, active: true, url: "https://user-tab.example/" }],
    { localStore, sessionStore },
  );

  let clock = 1_000_000;
  const guard1 = createTabGuard({ chromeApi: mock.chromeApi, now: () => clock, sweepIntervalMs: 0 });
  const tab = await mock.chromeApi.tabs.create({ url: "https://www.google.com/finance/#research" });
  await guard1.registerTab(tab);
  assert.equal(await guard1.isOwned(tab.id), true);
  assert.equal(await guard1.isOwned(1), false);
  assert.ok(sessionStore[MANAGED_TABS_SESSION_KEY]?.[String(tab.id)]);

  // Simulate MV3 service-worker restart with a fresh TabGuard instance reading storage.session.
  const guard2 = createTabGuard({ chromeApi: mock.chromeApi, now: () => clock + 10_000, sweepIntervalMs: 0 });
  assert.equal(await guard2.isOwned(tab.id), true);
  assert.equal(await guard2.isOwned(1), false);
  const closeResult = await guard2.closeTabSafely(tab.id, { reason: "explicit" });
  assert.equal(closeResult.closed, true);
  assert.deepEqual(mock.removed, [tab.id]);
  assert.equal(await guard2.isOwned(tab.id), false);
});

test("idle reaper closes expired bridge tabs, spares user tabs and active debugger sessions", async () => {
  const mock = makeChromeMock([
    { id: 1, windowId: 1, active: true, url: "https://user-tab.example/" },
  ]);
  const events = [];
  const activeSessions = new Set();
  const reapedHooks = [];
  let clock = 10_000_000;

  const guard = createTabGuard({
    chromeApi: mock.chromeApi,
    now: () => clock,
    hasActiveSession: (id) => activeSessions.has(id),
    onBeforeAutoReap: async (id, reason) => reapedHooks.push({ id, reason }),
    emitEvent: (event, data) => events.push({ event, data }),
    sweepIntervalMs: 0,
  });

  const staleTab = await mock.chromeApi.tabs.create({ url: "https://www.google.com/finance/#research" });
  await guard.registerTab(staleTab);
  const busyTab = await mock.chromeApi.tabs.create({ url: "https://gemini.google.com/app/abc" });
  await guard.registerTab(busyTab);
  activeSessions.add(busyTab.id);

  // Advance 60 minutes (< 120m default): nothing reaped.
  clock += 60 * 60_000;
  assert.equal((await guard.sweepIdleTabs()).swept.length, 0);

  // Touch busyTab, advance another 70 minutes (staleTab idle 130m >= 120m; busyTab still active).
  clock += 70 * 60_000;
  const { swept } = await guard.sweepIdleTabs();
  assert.equal(swept.length, 1);
  assert.equal(swept[0].tabId, staleTab.id);
  assert.equal(swept[0].action, "closed");
  assert.deepEqual(mock.removed, [staleTab.id]);
  assert.equal(mock.tabs.has(1), true, "user-opened tab must never be touched");
  assert.equal(mock.tabs.has(busyTab.id), true, "tab with active session must be spared");
  assert.equal(events.length, 1);
  assert.equal(events[0].event, "tab.auto_closed");
  assert.equal(events[0].data.reason, "idle_timeout");
  assert.deepEqual(reapedHooks, [{ id: staleTab.id, reason: "idle_timeout" }]);
});

test("sole remaining tab in a window is kept alive on explicit close and parked to about:blank on auto-reap", async () => {
  const mock = makeChromeMock([]);
  const events = [];
  let clock = 1_000_000;

  const guard = createTabGuard({
    chromeApi: mock.chromeApi,
    now: () => clock,
    emitEvent: (event, data) => events.push({ event, data }),
    sweepIntervalMs: 0,
  });

  // Scenario A: Auto-reap sole tab -> parks to about:blank instead of closing window.
  const onlyTab = await mock.chromeApi.tabs.create({ windowId: 9, url: "https://www.google.com/finance/#research" });
  await guard.registerTab(onlyTab);
  clock += 130 * 60_000;

  const { swept } = await guard.sweepIdleTabs();
  assert.equal(swept.length, 1);
  assert.equal(swept[0].action, "parked");
  assert.equal(mock.removed.length, 0);
  assert.equal(mock.tabs.get(onlyTab.id).url, "about:blank");
  assert.equal(events[0].event, "tab.auto_parked");

  // Second sweep should not re-park an already parked blank tab.
  clock += 130 * 60_000;
  assert.equal((await guard.sweepIdleTabs()).swept.length, 0);

  // Scenario B: Explicit close on sole tab -> spawns an untracked about:blank replacement first.
  const res = await guard.closeTabSafely(onlyTab.id, { reason: "explicit" });
  assert.equal(res.closed, true);
  assert.equal(res.keptWindowAlive, true);
  assert.equal(mock.tabs.has(onlyTab.id), false);
  const windowTabs = await mock.chromeApi.tabs.query({ windowId: 9 });
  assert.equal(windowTabs.length, 1);
  assert.equal(windowTabs[0].url, "about:blank");
  assert.equal(await guard.isOwned(windowTabs[0].id), false);
});

test("per-profile maxManagedTabs evicts oldest idle bridge tab and fails closed when all tabs are busy", async () => {
  const localStore = {
    [TAB_GUARD_SETTINGS_KEY]: { enabled: true, idleTtlMinutes: 120, maxManagedTabs: 2 },
  };
  const mock = makeChromeMock(
    [{ id: 1, windowId: 1, active: true, url: "https://user-tab.example/" }],
    { localStore },
  );
  const activeSessions = new Set();
  let clock = 5_000_000;

  const guard = createTabGuard({
    chromeApi: mock.chromeApi,
    now: () => clock,
    hasActiveSession: (id) => activeSessions.has(id),
    sweepIntervalMs: 0,
  });

  await guard.ensureSlotBeforeCreate();
  const t1 = await mock.chromeApi.tabs.create({ url: "https://example.com/1" });
  await guard.registerTab(t1);

  clock += 10_000;
  await guard.ensureSlotBeforeCreate();
  const t2 = await mock.chromeApi.tabs.create({ url: "https://example.com/2" });
  await guard.registerTab(t2);

  // Opening a 3rd tab evicts oldest idle tab (t1).
  clock += 10_000;
  const { evicted } = await guard.ensureSlotBeforeCreate();
  assert.equal(evicted.length, 1);
  assert.equal(evicted[0].tabId, t1.id);
  assert.equal(evicted[0].reason, "max_tabs_eviction");
  const t3 = await mock.chromeApi.tabs.create({ url: "https://example.com/3" });
  await guard.registerTab(t3);

  // If all managed tabs hold active sessions, creating another fails closed with managed_tab_limit_reached.
  activeSessions.add(t2.id);
  activeSessions.add(t3.id);
  await assert.rejects(
    () => guard.ensureSlotBeforeCreate(),
    (error) => error?.code === "managed_tab_limit_reached",
  );
});

test("service worker wires tabGuard.get/set messages, status summary, and tabs.create/close lifecycle", async () => {
  const previous = globalThis.chrome;
  const localStore = {};
  const sessionStore = {};
  const mock = makeChromeMock(
    [{ id: 10, windowId: 1, active: true, url: "https://user.example/" }],
    { localStore, sessionStore },
  );

  const event = () => {
    const listeners = [];
    return {
      listeners,
      addListener(fn) { listeners.push(fn); },
      emit(...args) { for (const fn of [...listeners]) fn(...args); },
    };
  };

  const nativeMessages = [];
  const nativeMessage = event();
  const runtimeMessage = event();
  const responseWaiters = new Map();
  const port = {
    onMessage: nativeMessage,
    onDisconnect: event(),
    postMessage(msg) {
      nativeMessages.push(msg);
      if (typeof msg?.id === "string" && responseWaiters.has(msg.id)) {
        const resolve = responseWaiters.get(msg.id);
        responseWaiters.delete(msg.id);
        resolve(msg);
      }
    },
  };

  const tabCreated = event();
  const tabUpdated = event();
  const tabRemoved = event();
  const tabActivated = event();

  globalThis.chrome = {
    runtime: {
      id: "hkedmoboloodflgcaidimhddljdnndcd",
      connectNative: () => port,
      getManifest: () => ({ version: "0.13.1" }),
      onInstalled: event(),
      onStartup: event(),
      onMessage: runtimeMessage,
    },
    action: { onClicked: event() },
    tabs: {
      ...mock.chromeApi.tabs,
      onCreated: tabCreated,
      onUpdated: tabUpdated,
      onRemoved: tabRemoved,
      onActivated: tabActivated,
    },
    storage: mock.chromeApi.storage,
  };

  let reqSeq = 1;
  const rpc = (method, params = {}) => new Promise((resolve) => {
    const id = `req_${reqSeq++}`;
    responseWaiters.set(id, resolve);
    nativeMessage.emit({ type: "request", id, method, params }, port);
  });
  const askPopup = (msg) => new Promise((resolve) => {
    runtimeMessage.listeners.at(-1)(msg, { id: globalThis.chrome.runtime.id }, resolve);
  });

  try {
    await import(`${pathToFileURL(path.join(root, "extension/service-worker.js"))}?tabguard=${Math.random()}`);
    await new Promise((r) => setImmediate(r));

    const opened = await rpc("tabs.create", { url: "https://www.google.com/finance/#research" });
    assert.equal(opened.ok, true);
    const createdId = opened.result.id;

    const status = await rpc("browser.status");
    assert.equal(status.ok, true);
    assert.equal(status.result.tabGuard.enabled, true);
    assert.equal(status.result.tabGuard.managedTabCount, 1);

    const popupSet = await askPopup({
      type: "tabGuard.set",
      settings: { enabled: true, idleTtlMinutes: 60, maxManagedTabs: 4 },
    });
    assert.equal(popupSet.ok, true);
    assert.equal(popupSet.result.settings.idleTtlMinutes, 60);
    assert.equal(popupSet.result.settings.maxManagedTabs, 4);

    // Closing a user tab is still rejected with tab_not_owned.
    const denyUser = await rpc("tabs.close", { tabId: 10 });
    assert.equal(denyUser.ok, false);
    assert.equal(denyUser.error.code, "tab_not_owned");

    // Closing the bridge-created tab succeeds.
    const closed = await rpc("tabs.close", { tabId: createdId });
    assert.equal(closed.ok, true);
    assert.equal(closed.result.closed, true);
  } finally {
    globalThis.chrome = previous;
  }
});
