import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import {
  CURSOR_SHORT_MOVE_THRESHOLD,
  FIXED_SPRING_DT,
  IDLE_SWAY_DURATION_SEC,
  OVERLAY_CONTENT_SCRIPT,
  OverlayController,
  buildFaviconBadgeSvg,
  computeCursorPath,
  isScriptableUrl,
  stepSpring,
  svgToDataUrl,
} from "../extension/engine/overlay-controller.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const contentScriptPath = path.join(root, "extension/content/agent-overlay.js");
const controllerPath = path.join(root, "extension/engine/overlay-controller.js");

function createChromeEvent() {
  const listeners = new Set();
  return {
    addListener(fn) { listeners.add(fn); },
    removeListener(fn) { listeners.delete(fn); },
    emit(...args) {
      for (const fn of [...listeners]) fn(...args);
    },
    size() { return listeners.size; },
  };
}

function createChromeMock({
  tabs = [],
  windows = [],
  pingResponder = null,
  executeScriptImpl = null,
  messageResponder = null,
} = {}) {
  const tabMap = new Map(tabs.map((t) => [t.id, { ...t }]));
  const windowMap = new Map(windows.map((w) => [w.id, { ...w }]));
  const sentMessages = [];
  const executeScriptCalls = [];

  const events = {
    tabsOnActivated: createChromeEvent(),
    tabsOnCreated: createChromeEvent(),
    tabsOnRemoved: createChromeEvent(),
    windowsOnFocusChanged: createChromeEvent(),
    windowsOnRemoved: createChromeEvent(),
  };

  const chromeApi = {
    tabs: {
      onActivated: events.tabsOnActivated,
      onCreated: events.tabsOnCreated,
      onRemoved: events.tabsOnRemoved,
      async query(filter = {}) {
        const result = [];
        for (const tab of tabMap.values()) {
          if (filter.active !== undefined && Boolean(tab.active) !== Boolean(filter.active)) continue;
          if (filter.windowId !== undefined && tab.windowId !== filter.windowId) continue;
          result.push({ ...tab });
        }
        return result;
      },
      async get(tabId) {
        const tab = tabMap.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        return { ...tab };
      },
      async sendMessage(tabId, message) {
        sentMessages.push({ tabId, message });
        if (message?.type === "CONTENT_PING" && typeof pingResponder === "function") {
          return pingResponder(tabId, message);
        }
        if (typeof messageResponder === "function") {
          return messageResponder(tabId, message);
        }
        return { ok: true };
      },
    },
    windows: {
      WINDOW_ID_NONE: -1,
      onFocusChanged: events.windowsOnFocusChanged,
      onRemoved: events.windowsOnRemoved,
      async get(windowId) {
        const win = windowMap.get(windowId);
        if (!win) throw new Error(`No window with id: ${windowId}`);
        return { ...win };
      },
      async getLastFocused() {
        for (const win of windowMap.values()) {
          if (win.focused) return { ...win };
        }
        return windowMap.values().next().value || null;
      },
    },
    scripting: {
      async executeScript(injection) {
        executeScriptCalls.push(injection);
        if (typeof executeScriptImpl === "function") {
          return executeScriptImpl(injection);
        }
        return [{ result: undefined }];
      },
    },
  };

  return {
    chromeApi,
    tabMap,
    windowMap,
    events,
    sentMessages,
    executeScriptCalls,
  };
}

// Lightweight browser DOM + Closed Shadow DOM + MutationObserver + RAF sandbox
// for executing extension/content/agent-overlay.js cleanly in Node.
function createBrowserSandbox({
  viewportWidth = 1280,
  viewportHeight = 800,
  initialHeadLinks = [],
  onRuntimeMessageSent = null,
} = {}) {
  const shadowRootsByHost = new WeakMap();
  const observers = [];
  const windowListeners = new Map();
  const docListeners = new Map();
  const runtimeListeners = [];
  const runtimeSent = [];
  let rafSeq = 1;
  const rafQueue = new Map();
  let currentNow = 1000;

  function notifyMutations(target) {
    for (const obs of observers) {
      if (obs.target === target && obs.options?.childList) {
        obs.callback([{ type: "childList", target }], obs);
      }
    }
  }

  class MockElement {
    constructor(tagName, ns = null) {
      this.tagName = String(tagName).toUpperCase();
      this.namespaceURI = ns;
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this.style = {};
      this._textContent = "";
    }
    get id() { return this.attributes.get("id") || ""; }
    set id(val) { this.attributes.set("id", String(val)); }
    get className() { return this.attributes.get("class") || ""; }
    set className(val) { this.attributes.set("class", String(val)); }
    get textContent() { return this._textContent; }
    set textContent(val) { this._textContent = String(val); }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
    hasAttribute(name) { return this.attributes.has(name); }
    removeAttribute(name) { this.attributes.delete(name); }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      notifyMutations(this);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
        notifyMutations(this);
      }
      return child;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    attachShadow({ mode }) {
      const rootNode = new MockElement("#shadow-root");
      rootNode.mode = mode;
      rootNode.host = this;
      // Only expose .shadowRoot on the element for mode: "open" (per DOM spec).
      if (mode === "open") this.shadowRoot = rootNode;
      shadowRootsByHost.set(this, rootNode);
      return rootNode;
    }
    querySelectorAll(selector) {
      const matches = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (selector === "link[rel]") {
            if (child.tagName === "LINK" && child.hasAttribute("rel")) matches.push(child);
          } else if (selector.startsWith(".")) {
            const cls = selector.slice(1);
            if (child.className.split(/\s+/).includes(cls)) matches.push(child);
          } else if (child.tagName === selector.toUpperCase()) {
            matches.push(child);
          }
          walk(child);
        }
      };
      walk(this);
      return matches;
    }
  }

  const documentElement = new MockElement("html");
  const head = new MockElement("head");
  const body = new MockElement("body");
  documentElement.appendChild(head);
  documentElement.appendChild(body);

  for (const linkDef of initialHeadLinks) {
    const link = new MockElement("link");
    for (const [k, v] of Object.entries(linkDef)) {
      link.setAttribute(k, v);
    }
    head.appendChild(link);
  }

  const document = {
    documentElement,
    head,
    body,
    hidden: false,
    createElement: (tag) => new MockElement(tag),
    createElementNS: (ns, tag) => new MockElement(tag, ns),
    querySelectorAll: (sel) => documentElement.querySelectorAll(sel),
    getElementById: (id) => {
      const walk = (node) => {
        for (const child of node.children) {
          if (child.id === id) return child;
          const found = walk(child);
          if (found) return found;
        }
        return null;
      };
      return walk(documentElement);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    dispatchEvent(type) {
      for (const fn of docListeners.get(type) || []) fn({ type });
    },
  };

  class MockMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.target = null;
      this.options = null;
    }
    observe(target, options) {
      this.target = target;
      this.options = options;
      if (!observers.includes(this)) observers.push(this);
    }
    disconnect() {
      const idx = observers.indexOf(this);
      if (idx >= 0) observers.splice(idx, 1);
    }
  }

  function cloneFromRealm(value) {
    if (value === null || typeof value !== "object") return value;
    return JSON.parse(JSON.stringify(value));
  }

  const sandbox = {
    document,
    MutationObserver: MockMutationObserver,
    innerWidth: viewportWidth,
    innerHeight: viewportHeight,
    performance: { now: () => currentNow },
    requestAnimationFrame(cb) {
      const id = rafSeq++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      rafQueue.delete(id);
    },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    setTimeout,
    clearTimeout,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    Promise,
    encodeURIComponent,
    decodeURIComponent,
    chrome: {
      runtime: {
        lastError: null,
        onMessage: {
          addListener(fn) { runtimeListeners.push(fn); },
        },
        sendMessage(payload, callback) {
          const normalized = cloneFromRealm(payload);
          runtimeSent.push(normalized);
          if (typeof onRuntimeMessageSent === "function") {
            const resp = onRuntimeMessageSent(normalized);
            if (resp && typeof resp.then === "function") {
              if (typeof callback === "function") {
                resp.then((val) => callback(val));
                return undefined;
              }
              return resp;
            }
            if (typeof callback === "function") {
              callback(resp);
              return undefined;
            }
            return Promise.resolve(resp);
          }
          if (typeof callback === "function") {
            callback(undefined);
            return undefined;
          }
          return Promise.resolve(undefined);
        },
      },
    },
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;

  const context = vm.createContext(sandbox);

  function dispatchRuntimeMessage(message) {
    let response;
    let responded = false;
    for (const fn of runtimeListeners) {
      fn(message, {}, (res) => {
        responded = true;
        response = cloneFromRealm(res);
      });
    }
    return { responded, response };
  }

  function stepFrames(count, stepMs = 16.6667) {
    for (let i = 0; i < count; i += 1) {
      currentNow += stepMs;
      const pending = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of pending) {
        cb(currentNow);
      }
    }
  }

  function dispatchWindowEvent(type) {
    for (const fn of windowListeners.get(type) || []) fn({ type });
  }

  return {
    context,
    sandbox,
    document,
    shadowRootsByHost,
    runtimeListeners,
    runtimeSent,
    rafQueue,
    dispatchRuntimeMessage,
    dispatchWindowEvent,
    stepFrames,
  };
}

// --- Static Hygiene & Contract Tests ---

test("extension overlay files contain zero Node-only imports and agent-overlay is a classic IIFE", async () => {
  const [contentSource, controllerSource] = await Promise.all([
    fs.readFile(contentScriptPath, "utf8"),
    fs.readFile(controllerPath, "utf8"),
  ]);

  assert.equal(/\bnode:[a-z]+/.test(contentSource), false);
  assert.equal(/\bnode:[a-z]+/.test(controllerSource), false);
  assert.equal(/^\s*(import|export)\b/m.test(contentSource), false);
  assert.match(contentSource, /__cabAgentOverlayInstalled/);
  assert.match(contentSource, /attachShadow\(\{\s*mode:\s*"closed"\s*\}\)/);
});

// --- Pure Physics, Path Planning, and SVG Badge Helper Tests ---

test("stepSpring integrates smoothly at 240Hz and converges in 1D and 2D", () => {
  let s1 = { value: 0, velocity: 0 };
  for (let i = 0; i < 240; i += 1) {
    s1 = stepSpring(s1, 100, FIXED_SPRING_DT, { response: 0.22, dampingRatio: 0.88 });
    assert.ok(Number.isFinite(s1.value) && Number.isFinite(s1.velocity));
  }
  assert.ok(Math.abs(s1.value - 100) < 0.05, `expected 1D convergence near 100, got ${s1.value}`);
  assert.ok(Math.abs(s1.velocity) < 0.5);

  let s2 = { x: 10, y: 20, vx: 0, vy: 0 };
  for (let i = 0; i < 240; i += 1) {
    s2 = stepSpring(s2, { x: 170, y: 120 }, FIXED_SPRING_DT, { response: 0.22, dampingRatio: 0.88 });
  }
  assert.ok(Math.hypot(s2.x - 170, s2.y - 120) < 0.1);
});

test("computeCursorPath distinguishes snap, short scoot, and long Bezier arcs within viewport bounds", () => {
  const snap = computeCursorPath({ x: 100, y: 100 }, { x: 100.2, y: 100.1 });
  assert.equal(snap.kind, "snap");
  assert.equal(snap.durationSec, 0);

  const scoot = computeCursorPath({ x: 100, y: 100 }, { x: 240, y: 200 });
  assert.equal(scoot.kind, "scoot");
  assert.ok(scoot.distance <= CURSOR_SHORT_MOVE_THRESHOLD);

  const longPath = computeCursorPath(
    { x: 100, y: 120 },
    { x: 980, y: 620 },
    { viewportWidth: 1280, viewportHeight: 800, margin: 20 },
  );
  assert.equal(longPath.kind, "bezier");
  assert.ok(longPath.distance > CURSOR_SHORT_MOVE_THRESHOLD);
  assert.ok(longPath.candidatesEvaluated >= 16);
  assert.equal(longPath.inBounds, true);
  assert.ok(longPath.segmentCount === 1 || longPath.segmentCount === 2);
  assert.ok(longPath.length >= longPath.distance);

  const startPt = longPath.sampleAt(0);
  const endPt = longPath.sampleAt(1);
  assert.ok(Math.hypot(startPt.x - 100, startPt.y - 120) < 0.5);
  assert.ok(Math.hypot(endPt.x - 980, endPt.y - 620) < 0.5);

  // Near top edge of viewport: winning curve must stay inside bounds margin (y >= 20).
  const edgePath = computeCursorPath(
    { x: 100, y: 24 },
    { x: 1100, y: 24 },
    { viewportWidth: 1280, viewportHeight: 800, margin: 20 },
  );
  assert.equal(edgePath.kind, "bezier");
  assert.equal(edgePath.inBounds, true);
  for (let i = 0; i <= 40; i += 1) {
    const pt = edgePath.sampleAt(i / 40);
    assert.ok(pt.y >= 19.9, `expected curve to bend inward away from top edge, got y=${pt.y}`);
    assert.ok(pt.x >= 19.9 && pt.x <= 1260.1);
  }
});

test("buildFaviconBadgeSvg generates active, deliverable, and handoff SVGs safely", () => {
  const activeSvg = buildFaviconBadgeSvg("active");
  assert.match(activeSvg, /data-cab-badge="active"/);
  assert.match(activeSvg, /#339cff/);
  assert.match(activeSvg, /<path /);

  const deliverableSvg = buildFaviconBadgeSvg("deliverable", "data:image/png;base64,AAAA");
  assert.match(deliverableSvg, /data-cab-badge="deliverable"/);
  assert.match(deliverableSvg, /#22c55e/);
  assert.match(deliverableSvg, /<image href="data:image\/png;base64,AAAA"/);

  const handoffSvg = buildFaviconBadgeSvg("handoff", "javascript:alert(1)");
  assert.match(handoffSvg, /data-cab-badge="handoff"/);
  assert.match(handoffSvg, /#facc15/);
  assert.equal(handoffSvg.includes("javascript:"), false);

  assert.equal(buildFaviconBadgeSvg(null), null);
  assert.equal(buildFaviconBadgeSvg("unknown"), null);
  assert.match(svgToDataUrl(deliverableSvg), /^data:image\/svg\+xml;charset=utf-8,/);
});

test("isScriptableUrl accepts standard web/file URLs and rejects restricted URLs", () => {
  assert.equal(isScriptableUrl("https://example.com/path"), true);
  assert.equal(isScriptableUrl("http://localhost:3000/app"), true);
  assert.equal(isScriptableUrl("file:///tmp/demo.html"), true);
  assert.equal(isScriptableUrl("chrome://settings"), false);
  assert.equal(isScriptableUrl("chrome-extension://abcdef/popup.html"), false);
  assert.equal(isScriptableUrl("about:blank"), false);
  assert.equal(isScriptableUrl("devtools://devtools/bundled/inspector.html"), false);
  assert.equal(isScriptableUrl("https://chromewebstore.google.com/detail/foo"), false);
  assert.equal(isScriptableUrl("https://chrome.google.com/webstore/category/extensions"), false);
  assert.equal(isScriptableUrl(""), false);
});

// --- OverlayController Tests ---

test("OverlayController tracks observed tabs across windows and checks user visibility", async () => {
  const mock = createChromeMock({
    windows: [
      { id: 1, type: "normal", state: "normal", focused: true },
      { id: 2, type: "normal", state: "minimized", focused: false },
      { id: 3, type: "popup", state: "normal", focused: false },
    ],
    tabs: [
      { id: 10, windowId: 1, active: true, url: "https://example.com" },
      { id: 11, windowId: 1, active: false, url: "https://example.com/bg" },
      { id: 20, windowId: 2, active: true, url: "https://example.com/min" },
      { id: 30, windowId: 3, active: true, url: "https://example.com/popup" },
    ],
  });

  const controller = new OverlayController({ chromeApi: mock.chromeApi });
  await controller.initialize();

  assert.equal(controller.isObserved(10), true);
  assert.equal(controller.isObserved(11), false);
  assert.equal(controller.isObserved(20), true);
  assert.equal(controller.isObserved(30), true);

  assert.equal(await controller.isTabVisibleToUser(10), true);
  assert.equal(await controller.isTabVisibleToUser(11), false);
  assert.equal(await controller.isTabVisibleToUser(20), false);
  assert.equal(await controller.isTabVisibleToUser(30), false);
  assert.equal(await controller.isTabVisibleToUser(999), false);

  // Switch active tab in window 1 from 10 -> 11.
  mock.events.tabsOnActivated.emit({ tabId: 11, windowId: 1 });
  assert.equal(controller.isObserved(10), false);
  assert.equal(controller.isObserved(11), true);

  // New active tab created in window 1.
  mock.events.tabsOnCreated.emit({ id: 12, windowId: 1, active: true });
  assert.equal(controller.isObserved(11), false);
  assert.equal(controller.isObserved(12), true);

  // Closing window 2 clears its observed tab.
  mock.events.windowsOnRemoved.emit(2);
  assert.equal(controller.isObserved(20), false);

  // Removing tab 12 clears it.
  mock.events.tabsOnRemoved.emit(12, { windowId: 1, isWindowClosing: false });
  assert.equal(controller.isObserved(12), false);

  controller.dispose();
});

test("ensureOverlayInjected respects CONTENT_PING, injects when absent, and ignores non-scriptable URLs", async () => {
  let injectedTabs = new Set([10]);
  const mock = createChromeMock({
    tabs: [
      { id: 10, windowId: 1, active: true, url: "https://already-injected.example" },
      { id: 11, windowId: 1, active: true, url: "https://fresh-page.example" },
      { id: 12, windowId: 1, active: true, url: "chrome://extensions" },
      { id: 13, windowId: 1, active: true, url: "https://chromewebstore.google.com/detail/xyz" },
    ],
    pingResponder: (tabId) => {
      if (injectedTabs.has(tabId)) return { ok: true };
      throw new Error("Could not establish connection. Receiving end does not exist.");
    },
    executeScriptImpl: (injection) => {
      injectedTabs.add(injection.target.tabId);
      return [{ result: undefined }];
    },
  });

  const controller = new OverlayController({ chromeApi: mock.chromeApi, pingTimeoutMs: 50 });

  // Tab 10 already responds to CONTENT_PING -> no executeScript call.
  assert.equal(await controller.ensureOverlayInjected(10), true);
  assert.equal(mock.executeScriptCalls.length, 0);

  // Tab 11 fails ping -> injects content/agent-overlay.js with injectImmediately: true.
  assert.equal(await controller.ensureOverlayInjected(11), true);
  assert.equal(mock.executeScriptCalls.length, 1);
  assert.deepEqual(mock.executeScriptCalls[0], {
    target: { tabId: 11 },
    files: [OVERLAY_CONTENT_SCRIPT],
    injectImmediately: true,
  });

  // Subsequent check on tab 11 hits ping and does not re-inject.
  assert.equal(await controller.ensureOverlayInjected(11), true);
  assert.equal(mock.executeScriptCalls.length, 1);

  // Non-scriptable URLs are ignored gracefully without calling executeScript.
  assert.equal(await controller.ensureOverlayInjected(12), false);
  assert.equal(await controller.ensureOverlayInjected(13), false);
  assert.equal(mock.executeScriptCalls.length, 1);

  // Bounded ping timeout falls back to executeScript without hanging or unhandled rejections.
  const hangMock = createChromeMock({
    tabs: [{ id: 14, windowId: 1, active: true, url: "https://slow-ping.example" }],
    pingResponder: () => new Promise((_resolve, reject) => {
      setTimeout(() => reject(new Error("late disconnect")), 60);
    }),
  });
  const hangController = new OverlayController({ chromeApi: hangMock.chromeApi, pingTimeoutMs: 20 });
  assert.equal(await hangController.ensureOverlayInjected(14), true);
  assert.equal(hangMock.executeScriptCalls.length, 1);
  await new Promise((r) => setTimeout(r, 80));
});

test("moveMouse enforces 0ms wait on background/minimized tabs, non-blocking animation, and arrival wait/timeout", async () => {
  const mock = createChromeMock({
    windows: [
      { id: 1, type: "normal", state: "normal", focused: true },
      { id: 2, type: "normal", state: "minimized", focused: false },
    ],
    tabs: [
      { id: 10, windowId: 1, active: true, url: "https://fg.example" },
      { id: 11, windowId: 1, active: false, url: "https://bg.example" },
      { id: 20, windowId: 2, active: true, url: "https://min.example" },
    ],
    pingResponder: () => ({ ok: true }),
  });

  const controller = new OverlayController({
    chromeApi: mock.chromeApi,
    arrivalTimeoutMs: 80,
    defaultWaitForArrival: false,
  });
  await controller.initialize();

  // 1. Background tab (unobserved): animateMovement=false, 0ms wait even if waitForArrival=true.
  const t0 = Date.now();
  const bgRes = await controller.moveMouse({
    sessionId: "s1",
    turnId: "t1",
    tabId: 11,
    x: 200,
    y: 300,
    waitForArrival: true,
  });
  assert.ok(Date.now() - t0 < 50);
  assert.equal(bgRes.animateMovement, false);
  assert.equal(bgRes.waited, false);
  assert.equal(controller.getPendingWaiterCount(), 0);
  const bgMsg = mock.sentMessages.findLast((m) => m.message.type === "AGENT_CURSOR_STATE");
  assert.equal(bgMsg.message.animateMovement, false);

  // 2. Minimized window observed tab: animateMovement=false, 0ms wait even if waitForArrival=true.
  const t1 = Date.now();
  const minRes = await controller.moveMouse({
    sessionId: "s1",
    turnId: "t1",
    tabId: 20,
    x: 250,
    y: 350,
    waitForArrival: true,
  });
  assert.ok(Date.now() - t1 < 50);
  assert.equal(minRes.observed, true);
  assert.equal(minRes.visibleToUser, false);
  assert.equal(minRes.animateMovement, false);
  assert.equal(minRes.waited, false);
  assert.equal(controller.getPendingWaiterCount(), 0);

  // 3. Foreground observed tab with waitForArrival=false: animateMovement=true, non-blocking!
  const fgNoWait = await controller.moveMouse({
    sessionId: "s1",
    turnId: "t1",
    tabId: 10,
    x: 400,
    y: 300,
    waitForArrival: false,
  });
  assert.equal(fgNoWait.animateMovement, true);
  assert.equal(fgNoWait.waited, false);
  assert.equal(controller.getPendingWaiterCount(), 0);
  const fgMsg1 = mock.sentMessages.findLast((m) => m.message.type === "AGENT_CURSOR_STATE");
  assert.equal(fgMsg1.message.animateMovement, true);

  // 4. Foreground observed tab with waitForArrival=true: awaits AGENT_CURSOR_ARRIVED.
  const movePromise = controller.moveMouse({
    sessionId: "s1",
    turnId: "t1",
    tabId: 10,
    x: 700,
    y: 500,
    waitForArrival: true,
  });

  // Wait a microtask/tick for sendMessage & waiter creation, then deliver arrival.
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(controller.getPendingWaiterCount(10), 1);
  const fgMsg2 = mock.sentMessages.findLast((m) => m.message.type === "AGENT_CURSOR_STATE");

  let arrivalResp = null;
  const handled = controller.handleRuntimeMessage(
    {
      type: "AGENT_CURSOR_ARRIVED",
      sessionId: "s1",
      turnId: "t1",
      moveSequence: fgMsg2.message.moveSequence,
    },
    { tab: { id: 10 } },
    (res) => { arrivalResp = res; },
  );
  assert.equal(handled, true);
  assert.deepEqual(arrivalResp, { ok: true, matched: 1 });

  const fgWaitRes = await movePromise;
  assert.equal(fgWaitRes.waited, true);
  assert.equal(fgWaitRes.arrived, true);
  assert.equal(fgWaitRes.timedOut, false);
  assert.equal(controller.getPendingWaiterCount(10), 0);

  // 5. Foreground observed tab with waitForArrival=true caps at arrivalTimeoutMs.
  const timeoutRes = await controller.moveMouse({
    sessionId: "s1",
    turnId: "t1",
    tabId: 10,
    x: 800,
    y: 520,
    waitForArrival: true,
  });
  assert.equal(timeoutRes.waited, true);
  assert.equal(timeoutRes.arrived, false);
  assert.equal(timeoutRes.timedOut, true);
  assert.equal(controller.getPendingWaiterCount(), 0);

  controller.dispose();
});

test("setTabBadge caches fetched favicons, falls back safely, and endTurn updates/restores badges & waiters", async () => {
  const fetchCalls = [];
  const fakePngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const fetchImpl = async (url) => {
    fetchCalls.push(url);
    if (url.includes("broken")) throw new Error("network error");
    return {
      ok: true,
      headers: new Map([["content-type", "image/png"]]),
      async arrayBuffer() { return fakePngBytes.buffer; },
    };
  };

  const mock = createChromeMock({
    windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
    tabs: [
      { id: 1, windowId: 1, active: true, url: "https://a.example", favIconUrl: "https://a.example/favicon.png" },
      { id: 2, windowId: 1, active: false, url: "https://b.example", favIconUrl: "https://b.example/broken.png" },
      { id: 3, windowId: 1, active: false, url: "https://c.example" },
    ],
    pingResponder: () => ({ ok: true }),
  });

  const controller = new OverlayController({
    chromeApi: mock.chromeApi,
    arrivalTimeoutMs: 1000,
    fetchImpl,
  });
  await controller.initialize();
  await controller.startSession("sess-1", "turn-1");
  await controller.trackTab("sess-1", 1);
  await controller.trackTab("sess-1", 2);
  await controller.trackTab("sess-1", 3);

  // Repeat badge on tab 1 should use cached favicon (no second fetch).
  const cachedRes = await controller.setTabBadge(1, "active");
  assert.equal(cachedRes.ok, true);
  assert.equal(fetchCalls.filter((u) => u === "https://a.example/favicon.png").length, 1);
  assert.match(decodeURIComponent(cachedRes.faviconDataUrl), /data:image\/png;base64,/);

  // Broken favicon on tab 2 falls back cleanly without throwing.
  const fallbackRes = await controller.setTabBadge(2, "active");
  assert.equal(fallbackRes.ok, true);
  assert.match(decodeURIComponent(fallbackRes.faviconDataUrl), /data-cab-badge="active"/);

  // Start a blocking foreground move on tab 1 and verify endTurn cancels its waiter cleanly.
  const pendingMove = controller.moveMouse({
    sessionId: "sess-1",
    turnId: "turn-1",
    tabId: 1,
    x: 320,
    y: 240,
    waitForArrival: true,
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(controller.getPendingWaiterCount(1), 1);

  const endRes = await controller.endTurn("sess-1", "turn-1", {
    deliverableTabIds: [1],
    handoffTabIds: [2],
  });
  const cancelledOutcome = await pendingMove;
  assert.equal(cancelledOutcome.arrived, false);
  assert.equal(cancelledOutcome.timedOut, false);
  assert.equal(controller.getPendingWaiterCount(), 0);

  assert.deepEqual(endRes.deliverableTabIds, [1]);
  assert.deepEqual(endRes.handoffTabIds, [2]);
  assert.deepEqual(endRes.restoredTabIds, [3]);

  assert.equal(controller.getTabState(1).visible, false);
  assert.equal(controller.getTabState(1).badge, "deliverable");
  assert.equal(controller.getTabState(2).badge, "handoff");
  assert.equal(controller.getTabState(3).badge, null);

  // GET_AGENT_CURSOR_STATE returns current tab state & returns true; unknown returns false.
  let stateResp = null;
  assert.equal(
    controller.handleRuntimeMessage(
      { type: "GET_AGENT_CURSOR_STATE" },
      { tab: { id: 1 } },
      (res) => { stateResp = res; },
    ),
    true,
  );
  assert.equal(stateResp.ok, true);
  assert.equal(stateResp.visible, false);
  assert.equal(stateResp.badge, "deliverable");
  assert.equal(stateResp.animateMovement, false);

  let untouched = false;
  assert.equal(
    controller.handleRuntimeMessage({ type: "UNRELATED_MSG" }, {}, () => { untouched = true; }),
    false,
  );
  assert.equal(untouched, false);

  // handleTabRemoved clears tab state cleanly.
  controller.handleTabRemoved(1);
  assert.equal(controller.getTabState(1), null);
  assert.equal(controller.isObserved(1), false);

  controller.dispose();
});

// --- Content Script (extension/content/agent-overlay.js) End-to-End Tests ---

test("agent-overlay.js mounts closed Shadow DOM, self-heals on removal, guards re-injection, and hydrates on load & pageshow", async () => {
  const scriptSource = await fs.readFile(contentScriptPath, "utf8");
  let hydratedCalls = 0;

  const env = createBrowserSandbox({
    onRuntimeMessageSent: (payload) => {
      if (payload.type === "GET_AGENT_CURSOR_STATE") {
        hydratedCalls += 1;
        return {
          ok: true,
          visible: true,
          x: 222,
          y: 333,
          sessionId: "s-init",
          turnId: "t-init",
          moveSequence: 7,
          animateMovement: false,
          badge: "active",
          faviconDataUrl: null,
        };
      }
      return { ok: true };
    },
  });

  vm.runInContext(scriptSource, env.context);
  assert.equal(env.sandbox.__cabAgentOverlayInstalled, true);

  // Root element mounted on documentElement with CLOSED shadow DOM.
  const host = env.document.getElementById("cab-agent-overlay-root");
  assert.ok(host);
  assert.equal(host.parentNode, env.document.documentElement);
  assert.equal(host.getAttribute("data-cab-agent-overlay-root"), "true");
  assert.equal(host.shadowRoot, undefined, "Shadow DOM must be closed (host.shadowRoot is undefined)");

  const closedShadow = env.shadowRootsByHost.get(host);
  assert.ok(closedShadow);
  assert.equal(closedShadow.mode, "closed");
  const styleText = closedShadow.querySelectorAll("style")[0].textContent;
  assert.match(styleText, /pointer-events:\s*none/);
  assert.match(styleText, /z-index:\s*2147483646/);
  assert.match(styleText, /@media print/);
  assert.match(styleText, /51,\s*156,\s*255/);

  const svgs = closedShadow.querySelectorAll("svg");
  assert.equal(svgs.length, 1);

  // Re-injection is an idempotent no-op (no duplicate listeners or roots).
  const listenerCountBefore = env.runtimeListeners.length;
  vm.runInContext(scriptSource, env.context);
  assert.equal(env.runtimeListeners.length, listenerCountBefore);
  assert.equal(
    env.document.documentElement.children.filter((el) => el.id === "cab-agent-overlay-root").length,
    1,
  );

  // Removing the root triggers MutationObserver self-healing re-attach!
  env.document.documentElement.removeChild(host);
  assert.equal(host.parentNode, env.document.documentElement);

  // Hydrated initial state on load without emitting spurious AGENT_CURSOR_ARRIVED.
  assert.equal(hydratedCalls, 1);
  assert.equal(env.runtimeSent.some((m) => m.type === "AGENT_CURSOR_ARRIVED"), false);
  const anchor = closedShadow.querySelectorAll(".cab-cursor-anchor")[0];
  assert.equal(anchor.getAttribute("data-visible"), "true");
  assert.match(anchor.style.transform, /222\.00px,\s*333\.00px/);

  // pageshow triggers another GET_AGENT_CURSOR_STATE hydration.
  env.dispatchWindowEvent("pageshow");
  assert.equal(hydratedCalls, 2);

  // CONTENT_PING responds { ok: true }.
  const ping = env.dispatchRuntimeMessage({ type: "CONTENT_PING" });
  assert.equal(ping.responded, true);
  assert.deepEqual(ping.response, { ok: true });
});

test("agent-overlay.js handles snap, short spring scoot, long Bezier + 1.4s idle sway, and arrival reporting", async () => {
  const scriptSource = await fs.readFile(contentScriptPath, "utf8");
  const env = createBrowserSandbox();
  vm.runInContext(scriptSource, env.context);

  const host = env.document.getElementById("cab-agent-overlay-root");
  const closedShadow = env.shadowRootsByHost.get(host);
  const anchor = closedShadow.querySelectorAll(".cab-cursor-anchor")[0];
  const visual = closedShadow.querySelectorAll(".cab-cursor-visual")[0];

  // 1. Immediate snap (animateMovement: false) -> arrives immediately.
  const snapReply = env.dispatchRuntimeMessage({
    type: "AGENT_CURSOR_STATE",
    sessionId: "s1",
    turnId: "t1",
    moveSequence: 1,
    visible: true,
    x: 100,
    y: 100,
    animateMovement: false,
  });
  assert.deepEqual(snapReply.response, { ok: true });
  assert.match(anchor.style.transform, /100\.00px,\s*100\.00px/);
  assert.deepEqual(
    env.runtimeSent.filter((m) => m.type === "AGENT_CURSOR_ARRIVED"),
    [{ type: "AGENT_CURSOR_ARRIVED", sessionId: "s1", turnId: "t1", moveSequence: 1 }],
  );

  // 2. Micro-move (distance < 0.5px) -> snaps immediately even with animateMovement: true.
  env.dispatchRuntimeMessage({
    type: "AGENT_CURSOR_STATE",
    sessionId: "s1",
    turnId: "t1",
    moveSequence: 2,
    visible: true,
    x: 100.2,
    y: 100.1,
    animateMovement: true,
  });
  assert.equal(env.rafQueue.size, 0);
  assert.equal(env.runtimeSent.filter((m) => m.type === "AGENT_CURSOR_ARRIVED").length, 2);

  // 3. Short move (distance <= 196px) -> spring scoot over frames then arrival.
  env.dispatchRuntimeMessage({
    type: "AGENT_CURSOR_STATE",
    sessionId: "s1",
    turnId: "t1",
    moveSequence: 3,
    visible: true,
    x: 200,
    y: 160,
    animateMovement: true,
  });
  assert.equal(env.rafQueue.size, 1);
  // Step 5 frames (~83ms): should be mid-motion (not arrived yet).
  env.stepFrames(5, 16);
  assert.equal(env.runtimeSent.filter((m) => m.type === "AGENT_CURSOR_ARRIVED").length, 2);
  // Step remaining frames (~700ms total): should settle at (200, 160) and report arrival.
  env.stepFrames(45, 16);
  const arrivalsAfterScoot = env.runtimeSent.filter((m) => m.type === "AGENT_CURSOR_ARRIVED");
  assert.equal(arrivalsAfterScoot.length, 3);
  assert.deepEqual(arrivalsAfterScoot[2], {
    type: "AGENT_CURSOR_ARRIVED",
    sessionId: "s1",
    turnId: "t1",
    moveSequence: 3,
  });
  assert.match(anchor.style.transform, /200\.00px,\s*160\.00px/);
  assert.equal(env.rafQueue.size, 0);

  // 4. Long move (distance > 196px) -> Bezier arc + arrival + 1.4s sinusoidal idle sway.
  env.dispatchRuntimeMessage({
    type: "AGENT_CURSOR_STATE",
    sessionId: "s1",
    turnId: "t1",
    moveSequence: 4,
    visible: true,
    x: 920,
    y: 540,
    animateMovement: true,
  });
  assert.equal(env.rafQueue.size, 1);
  // Mid-flight (~200ms): should be moving with non-zero stretch/tilt and not yet arrived.
  env.stepFrames(12, 16);
  assert.equal(env.runtimeSent.filter((m) => m.type === "AGENT_CURSOR_ARRIVED").length, 3);
  assert.notEqual(visual.style.transform, "rotate(0.00deg) scale(1.0000, 1.0000)");

  // Step through arc arrival (~900ms more) -> arrival emitted, idle sway still running!
  env.stepFrames(58, 16);
  const arrivalsAfterBezier = env.runtimeSent.filter((m) => m.type === "AGENT_CURSOR_ARRIVED");
  assert.equal(arrivalsAfterBezier.length, 4);
  assert.deepEqual(arrivalsAfterBezier[3], {
    type: "AGENT_CURSOR_ARRIVED",
    sessionId: "s1",
    turnId: "t1",
    moveSequence: 4,
  });
  // During the 1.4s idle sway window, RAF remains active until 1.4s elapses.
  assert.ok(env.rafQueue.size === 1, "expected 1.4s idle sway animation after long Bezier arrival");

  // Advance past IDLE_SWAY_DURATION_SEC (1.4s -> ~95 frames at 16ms).
  env.stepFrames(Math.ceil((IDLE_SWAY_DURATION_SEC * 1000) / 16) + 5, 16);
  assert.equal(env.rafQueue.size, 0, "idle sway should stop RAF cleanly after 1.4s");
  assert.match(anchor.style.transform, /920\.00px,\s*540\.00px/);
  assert.equal(visual.style.transform, "rotate(0.00deg) scale(1.0000, 1.0000)");
});

test("agent-overlay.js applies and cleanly restores favicon badges with and without existing <link rel='icon'>", async () => {
  const scriptSource = await fs.readFile(contentScriptPath, "utf8");

  // Case A: page already has an original <link rel="icon">.
  const envWithIcon = createBrowserSandbox({
    initialHeadLinks: [{ rel: "icon", type: "image/x-icon", href: "/original-favicon.ico" }],
  });
  vm.runInContext(scriptSource, envWithIcon.context);

  const origLink = envWithIcon.document.querySelectorAll("link[rel]")[0];
  envWithIcon.dispatchRuntimeMessage({
    type: "TAB_FAVICON_BADGE",
    badge: "active",
    faviconDataUrl: "data:image/png;base64,iVBORw0KGgo=",
  });
  assert.match(decodeURIComponent(origLink.getAttribute("href")), /data-cab-badge="active"/);
  assert.match(decodeURIComponent(origLink.getAttribute("href")), /data:image\/png;base64,iVBORw0KGgo=/);

  envWithIcon.dispatchRuntimeMessage({
    type: "TAB_FAVICON_BADGE",
    badge: "deliverable",
    faviconDataUrl: null,
  });
  assert.match(decodeURIComponent(origLink.getAttribute("href")), /#22c55e/);

  envWithIcon.dispatchRuntimeMessage({
    type: "TAB_FAVICON_BADGE",
    badge: "handoff",
    faviconDataUrl: null,
  });
  assert.match(decodeURIComponent(origLink.getAttribute("href")), /#facc15/);

  // Restoring with null restores exact original href and type!
  envWithIcon.dispatchRuntimeMessage({
    type: "TAB_FAVICON_BADGE",
    badge: null,
    faviconDataUrl: null,
  });
  assert.equal(origLink.getAttribute("href"), "/original-favicon.ico");
  assert.equal(origLink.getAttribute("type"), "image/x-icon");

  // Case B: page has NO original <link rel="icon"> -> creates one and removes it on null.
  const envNoIcon = createBrowserSandbox({ initialHeadLinks: [] });
  vm.runInContext(scriptSource, envNoIcon.context);

  assert.equal(envNoIcon.document.querySelectorAll("link[rel]").length, 0);
  envNoIcon.dispatchRuntimeMessage({
    type: "TAB_FAVICON_BADGE",
    badge: "deliverable",
    faviconDataUrl: null,
  });
  const createdLinks = envNoIcon.document.querySelectorAll("link[rel]");
  assert.equal(createdLinks.length, 1);
  assert.equal(createdLinks[0].getAttribute("data-cab-favicon-badge"), "true");
  assert.match(decodeURIComponent(createdLinks[0].getAttribute("href")), /#22c55e/);

  envNoIcon.dispatchRuntimeMessage({
    type: "TAB_FAVICON_BADGE",
    badge: null,
    faviconDataUrl: null,
  });
  assert.equal(envNoIcon.document.querySelectorAll("link[rel]").length, 0);
});

test("integrated OverlayController + agent-overlay.js roundtrip resolves waitForArrival on physics completion", async () => {
  const scriptSource = await fs.readFile(contentScriptPath, "utf8");
  let controller = null;
  let contentEnv = null;

  const mock = createChromeMock({
    windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
    tabs: [{ id: 42, windowId: 1, active: true, url: "https://app.example" }],
    pingResponder: () => {
      if (!contentEnv) throw new Error("Not injected yet");
      return contentEnv.dispatchRuntimeMessage({ type: "CONTENT_PING" }).response;
    },
    executeScriptImpl: () => {
      contentEnv = createBrowserSandbox({
        onRuntimeMessageSent: (payload) => {
          let resp;
          controller.handleRuntimeMessage(payload, { tab: { id: 42 } }, (r) => { resp = r; });
          return resp;
        },
      });
      vm.runInContext(scriptSource, contentEnv.context);
      return [{ result: undefined }];
    },
    messageResponder: (_tabId, message) => {
      return contentEnv.dispatchRuntimeMessage(message).response;
    },
  });

  controller = new OverlayController({
    chromeApi: mock.chromeApi,
    arrivalTimeoutMs: 1500,
    defaultWaitForArrival: false,
  });
  await controller.initialize();

  // First move injects content script and snaps initial cursor placement.
  const firstMove = await controller.moveMouse({
    sessionId: "live",
    turnId: "t1",
    tabId: 42,
    x: 120,
    y: 120,
    waitForArrival: true,
  });
  assert.equal(firstMove.arrived, true);
  assert.equal(firstMove.timedOut, false);
  assert.equal(mock.executeScriptCalls.length, 1);

  // Second move across screen (distance > 196px) animates along Bezier and resolves on arrival!
  const secondMovePromise = controller.moveMouse({
    sessionId: "live",
    turnId: "t1",
    tabId: 42,
    x: 840,
    y: 520,
    waitForArrival: true,
  });

  // Drive virtual animation frames until physics completes.
  await new Promise((r) => setTimeout(r, 5));
  contentEnv.stepFrames(80, 16);

  const secondMove = await secondMovePromise;
  assert.equal(secondMove.ok, true);
  assert.equal(secondMove.waited, true);
  assert.equal(secondMove.arrived, true);
  assert.equal(secondMove.timedOut, false);

  controller.dispose();
});

test("agent-overlay.js handles mid-flight retargeting and visibilitychange snap cleanly", async () => {
  const scriptSource = await fs.readFile(contentScriptPath, "utf8");
  const env = createBrowserSandbox();
  vm.runInContext(scriptSource, env.context);

  // Place cursor initially at (80, 80).
  env.dispatchRuntimeMessage({
    type: "AGENT_CURSOR_STATE",
    sessionId: "s2",
    turnId: "t1",
    moveSequence: 1,
    visible: true,
    x: 80,
    y: 80,
    animateMovement: false,
  });

  // Start long move 2, then retarget mid-flight to move 3.
  env.dispatchRuntimeMessage({
    type: "AGENT_CURSOR_STATE",
    sessionId: "s2",
    turnId: "t1",
    moveSequence: 2,
    visible: true,
    x: 900,
    y: 120,
    animateMovement: true,
  });
  env.stepFrames(8, 16);

  env.dispatchRuntimeMessage({
    type: "AGENT_CURSOR_STATE",
    sessionId: "s2",
    turnId: "t1",
    moveSequence: 3,
    visible: true,
    x: 420,
    y: 620,
    animateMovement: true,
  });
  env.stepFrames(80, 16);

  const arrivals = env.runtimeSent.filter((m) => m.type === "AGENT_CURSOR_ARRIVED");
  assert.equal(arrivals.some((a) => a.moveSequence === 2), false, "superseded move 2 should not emit arrival");
  assert.equal(arrivals.some((a) => a.moveSequence === 3), true, "retargeted move 3 should emit arrival");

  // Start long move 4 and background the page mid-flight -> visibilitychange snaps and reports arrival.
  env.dispatchRuntimeMessage({
    type: "AGENT_CURSOR_STATE",
    sessionId: "s2",
    turnId: "t1",
    moveSequence: 4,
    visible: true,
    x: 1100,
    y: 200,
    animateMovement: true,
  });
  env.stepFrames(5, 16);
  env.document.hidden = true;
  env.document.dispatchEvent("visibilitychange");

  const finalArrivals = env.runtimeSent.filter((m) => m.type === "AGENT_CURSOR_ARRIVED");
  assert.equal(finalArrivals.at(-1).moveSequence, 4);
  assert.equal(env.rafQueue.size, 0);
});

test("OverlayController handles sendMessage failures, invalid badges, and windows.onFocusChanged seeding", async () => {
  const mock = createChromeMock({
    windows: [
      { id: 1, type: "normal", state: "normal", focused: true },
      { id: 9, type: "normal", state: "normal", focused: false },
    ],
    tabs: [
      { id: 10, windowId: 1, active: true, url: "https://fail-send.example" },
      { id: 90, windowId: 9, active: true, url: "https://late-win.example" },
    ],
    pingResponder: () => ({ ok: true }),
    messageResponder: (tabId, message) => {
      if (tabId === 10 && message.type === "AGENT_CURSOR_STATE") {
        throw new Error("Tab navigated away");
      }
      return { ok: true };
    },
  });

  const controller = new OverlayController({ chromeApi: mock.chromeApi, arrivalTimeoutMs: 500 });
  await controller.initialize();

  // Removing window 9 then focusing it later should re-query active tab.
  mock.events.windowsOnRemoved.emit(9);
  assert.equal(controller.isObserved(90), false);
  mock.events.windowsOnFocusChanged.emit(9);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(controller.isObserved(90), true);

  // sendMessage failure during waitForArrival must not leak waiter or hang.
  const failedMove = await controller.moveMouse({
    sessionId: "s-err",
    turnId: "t1",
    tabId: 10,
    x: 200,
    y: 200,
    waitForArrival: true,
  });
  assert.equal(failedMove.ok, false);
  assert.equal(controller.getPendingWaiterCount(), 0);

  // Invalid badge throws RangeError.
  await assert.rejects(() => controller.setTabBadge(10, "invalid-badge"), RangeError);

  controller.dispose();
});
