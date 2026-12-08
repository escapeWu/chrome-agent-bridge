import assert from "node:assert/strict";
import test from "node:test";

import { captureTabScreenshot } from "../extension/engine/screenshot-engine.js";
import {
  LocatorEngine,
  parseSelectorChain,
  parseSelectorSegment,
  runLocatorScript,
  splitSelectorChain,
} from "../extension/engine/locator-engine.js";
import {
  ActionEngine,
  resolveKeyDescriptor,
  resolveModifiersMask,
} from "../extension/engine/action-engine.js";

/**
 * Create a lightweight mock CDP client matching the duck-typed CdpManager contract.
 */
function createMockCdp({
  handler = null,
  eventStyle = "tuple", // "tuple" => (source, method, params), "object" => ({ source, method, params })
} = {}) {
  const calls = [];
  const listeners = new Map();
  let activeDialog = null;
  let loadWaiters = [];

  const emit = (ev, ...args) => {
    const fns = listeners.get(ev);
    if (!fns) return;
    for (const fn of Array.from(fns)) fn(...args);
  };

  const emitCdpEvent = (source, method, params = {}) => {
    if (eventStyle === "object") {
      emit("event", { source, tabId: source?.tabId, sessionId: source?.sessionId, method, params });
    } else {
      emit("event", source, method, params);
    }
  };

  const cdp = {
    calls,
    emit,
    emitCdpEvent,
    setJsDialog(dlg) {
      activeDialog = dlg;
    },
    getLoadWaiters() {
      return loadWaiters;
    },
    async ensureAttached(tabId, opts = {}) {
      calls.push({ kind: "ensureAttached", tabId, opts });
      return { tabId };
    },
    async call(tabId, method, params = {}, opts = {}) {
      return cdp.callTarget({ tabId }, method, params, opts);
    },
    async callTarget(target, method, params = {}, opts = {}) {
      calls.push({ kind: "call", target, method, params, opts });
      if (handler) {
        const res = await handler({ target, method, params, opts, cdp });
        if (res !== undefined) return res;
      }
      return {};
    },
    waitForPageLoadEvent(targetOrTabId, opts = {}) {
      const entry = { targetOrTabId, opts, resolved: false };
      let resolveFn;
      const promise = new Promise((resolve) => {
        resolveFn = () => {
          entry.resolved = true;
          resolve({ navigated: false });
        };
      });
      entry.resolve = resolveFn;
      entry.promise = promise;
      loadWaiters.push(entry);
      calls.push({ kind: "waitForPageLoadEvent", targetOrTabId, opts });
      if (opts.autoResolve !== false) {
        if (opts.finishSignal && typeof opts.finishSignal.then === "function") {
          opts.finishSignal.then(() => resolveFn());
        } else {
          queueMicrotask(() => resolveFn());
        }
      }
      return promise;
    },
    getJsDialog(tabId) {
      return activeDialog && activeDialog.tabId === tabId ? activeDialog : null;
    },
    async handleJsDialog(tabId, opts = {}) {
      calls.push({ kind: "handleJsDialog", tabId, opts });
      activeDialog = null;
      return { handled: true, tabId, ...opts };
    },
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
    },
    off(ev, fn) {
      listeners.get(ev)?.delete(fn);
    },
  };
  return cdp;
}

/**
 * Minimal in-memory DOM implementation for exercising `runLocatorScript`
 * directly against real selector matching and actionability logic.
 */
function createFakeDom() {
  const byId = new Map();

  class FakeElement {
    constructor(tag, { id = "", attrs = {}, text = "", rect = { left: 10, top: 20, width: 100, height: 30 }, style = {}, props = {} } = {}) {
      this.nodeType = 1;
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.isConnected = true;
      this.hidden = false;
      this.disabled = false;
      this.readOnly = false;
      this.checked = false;
      this.multiple = false;
      this.open = false;
      this.value = props.value ?? "";
      this.type = attrs.type ?? props.type ?? "";
      this.isContentEditable = Boolean(props.isContentEditable);
      this.parentElement = null;
      this.children = [];
      this.childNodes = [];
      this._attrs = new Map(Object.entries(attrs));
      if (id) this._attrs.set("id", id);
      this._rect = rect;
      this.style = { display: "block", visibility: "visible", opacity: "1", ...style };
      this._events = [];
      this.focused = false;
      this.scrolledIntoView = false;
      Object.assign(this, props);

      if (text) {
        this.childNodes.push({ nodeType: 3, nodeValue: text });
      }
      if (id) byId.set(id, this);
    }

    get attributes() {
      return Array.from(this._attrs.entries()).map(([name, value]) => ({ name, value }));
    }

    getAttribute(name) {
      return this._attrs.has(name) ? String(this._attrs.get(name)) : null;
    }

    setAttribute(name, value) {
      this._attrs.set(name, String(value));
      if (name === "id") {
        this.id = String(value);
        byId.set(this.id, this);
      }
    }

    appendChild(child) {
      if (child.nodeType === 1) {
        child.parentElement = this;
        this.children.push(child);
      }
      this.childNodes.push(child);
      return child;
    }

    get textContent() {
      let out = "";
      for (const node of this.childNodes) {
        if (node.nodeType === 3) out += node.nodeValue || "";
        else if (node.nodeType === 1) out += node.textContent;
      }
      return out;
    }

    set textContent(val) {
      this.childNodes = [{ nodeType: 3, nodeValue: String(val) }];
      this.children = [];
    }

    get innerText() {
      return this.textContent;
    }

    get options() {
      return this.children.filter((c) => c.tagName === "OPTION");
    }

    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }

    getBoundingClientRect() {
      return {
        left: this._rect.left,
        top: this._rect.top,
        width: this._rect.width,
        height: this._rect.height,
        right: this._rect.left + this._rect.width,
        bottom: this._rect.top + this._rect.height,
      };
    }

    getClientRects() {
      return this._rect.width > 0 || this._rect.height > 0 ? [this.getBoundingClientRect()] : [];
    }

    scrollIntoView() {
      this.scrolledIntoView = true;
    }

    focus() {
      this.focused = true;
      doc.activeElement = this;
    }

    dispatchEvent(ev) {
      this._events.push(ev.type);
      return true;
    }

    querySelectorAll(sel) {
      return querySimpleCss(this, sel);
    }

    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
  }

  function matchesSimpleSelector(el, sel) {
    const trimmed = sel.trim();
    if (trimmed === "*") return true;
    if (trimmed.startsWith("#")) return el.id === trimmed.slice(1);
    if (trimmed.startsWith(".")) {
      const cls = (el.getAttribute("class") || "").split(/\s+/);
      return cls.includes(trimmed.slice(1));
    }
    const attrMatch = /^([a-zA-Z0-9_-]*)\[([a-zA-Z0-9_-]+)(?:=["']?([^"'\]]+)["']?)?\]$/.exec(trimmed);
    if (attrMatch) {
      const [, tag, attr, val] = attrMatch;
      if (tag && el.tagName.toLowerCase() !== tag.toLowerCase()) return false;
      const actual = el.getAttribute(attr);
      if (actual === null) return false;
      return val === undefined ? true : actual === val;
    }
    const tagClass = /^([a-zA-Z0-9_-]+)\.([a-zA-Z0-9_-]+)$/.exec(trimmed);
    if (tagClass) {
      const cls = (el.getAttribute("class") || "").split(/\s+/);
      return el.tagName.toLowerCase() === tagClass[1].toLowerCase() && cls.includes(tagClass[2]);
    }
    return el.tagName.toLowerCase() === trimmed.toLowerCase();
  }

  function querySimpleCss(root, sel) {
    const results = [];
    const walk = (node) => {
      for (const child of node.children || []) {
        if (matchesSimpleSelector(child, sel)) results.push(child);
        walk(child);
      }
    };
    walk(root === doc ? doc.documentElement : root);
    return results;
  }

  const html = new FakeElement("html", { rect: { left: 0, top: 0, width: 1280, height: 800 } });
  const body = new FakeElement("body", { rect: { left: 0, top: 0, width: 1280, height: 800 } });
  html.appendChild(body);

  let hitElementOverride = null;

  const doc = {
    documentElement: html,
    body,
    activeElement: null,
    getElementById: (id) => byId.get(id) || null,
    querySelectorAll: (sel) => querySimpleCss(doc, sel),
    querySelector: (sel) => querySimpleCss(doc, sel)[0] || null,
    elementFromPoint(x, y) {
      if (hitElementOverride) return hitElementOverride(x, y);
      // Deepest visible element whose rect contains (x, y)
      let hit = body;
      const walk = (node) => {
        for (const child of node.children || []) {
          if (child.style.display === "none" || child.style.visibility === "hidden") continue;
          const r = child.getBoundingClientRect();
          if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
            hit = child;
            walk(child);
          }
        }
      };
      walk(body);
      return hit;
    },
    evaluate(expr, root) {
      // Minimal xpath evaluator supporting //tag[@attr='val'] and //tag for unit tests
      const list = [];
      const m = /^\/\/([a-zA-Z0-9_-]+)(?:\[@([a-zA-Z0-9_-]+)=["']([^"']+)["']\])?$/.exec(expr.trim());
      if (m) {
        const [, tag, attr, val] = m;
        const walk = (node) => {
          for (const child of node.children || []) {
            if (child.tagName.toLowerCase() === tag.toLowerCase()) {
              if (!attr || child.getAttribute(attr) === val) list.push(child);
            }
            walk(child);
          }
        };
        walk(root === doc ? doc.documentElement : root);
      }
      return {
        snapshotLength: list.length,
        snapshotItem: (i) => list[i] || null,
      };
    },
  };

  const win = {
    innerWidth: 1280,
    innerHeight: 720,
    scrollX: 0,
    scrollY: 100,
    getComputedStyle: (el) => el.style,
    Event: class FakeEvent {
      constructor(type, opts = {}) {
        this.type = type;
        this.bubbles = Boolean(opts.bubbles);
      }
    },
    InputEvent: class FakeInputEvent {
      constructor(type, opts = {}) {
        this.type = type;
        this.bubbles = Boolean(opts.bubbles);
        this.data = opts.data;
      }
    },
    XPathResult: { ORDERED_NODE_SNAPSHOT_TYPE: 7 },
  };

  return {
    FakeElement,
    doc,
    win,
    body,
    setHitOverride(fn) {
      hitElementOverride = fn;
    },
  };
}

// ============================================================================
// 1. SCREENSHOT ENGINE TESTS
// ============================================================================

test("screenshot-engine: fast 1-frame screencast capture scales by DPR, acks, stops, and never steals focus", async () => {
  const cdp = createMockCdp({
    handler: async ({ method, params, cdp: client }) => {
      if (method === "Page.getLayoutMetrics") {
        return {
          cssLayoutViewport: { clientWidth: 1000, clientHeight: 600 },
          cssContentSize: { width: 1000, height: 2400 },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: 2 } };
      }
      if (method === "Page.startScreencast") {
        queueMicrotask(() => {
          client.emitCdpEvent({ tabId: 42 }, "Page.screencastFrame", {
            data: "U0NSRUVOQ0FTVA==",
            sessionId: 99,
          });
        });
        return {};
      }
      if (method === "Page.screencastFrameAck" || method === "Page.stopScreencast") {
        return {};
      }
      return {};
    },
  });

  const shot = await captureTabScreenshot(cdp, 42, { format: "jpeg", quality: 85 });

  assert.deepEqual(shot, {
    data: "U0NSRUVOQ0FTVA==",
    mimeType: "image/jpeg",
    format: "jpeg",
    screencast: true,
    tabId: 42,
  });

  const startCall = cdp.calls.find((c) => c.method === "Page.startScreencast");
  assert.ok(startCall);
  assert.equal(startCall.params.format, "jpeg");
  assert.equal(startCall.params.quality, 85);
  assert.equal(startCall.params.maxWidth, 2000);
  assert.equal(startCall.params.maxHeight, 1200);

  const ackCall = cdp.calls.find((c) => c.method === "Page.screencastFrameAck");
  assert.equal(ackCall?.params?.sessionId, 99);

  const stopCall = cdp.calls.find((c) => c.method === "Page.stopScreencast");
  assert.ok(stopCall);

  const directCall = cdp.calls.find((c) => c.method === "Page.captureScreenshot");
  assert.equal(directCall, undefined);
});

test("screenshot-engine: falls back seamlessly to Page.captureScreenshot when screencast times out", async () => {
  const cdp = createMockCdp({
    eventStyle: "object",
    handler: async ({ method }) => {
      if (method === "Page.getLayoutMetrics") {
        return { cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } };
      }
      if (method === "Runtime.evaluate") return { result: { value: 1 } };
      if (method === "Page.startScreencast") return {}; // Never emits a frame
      if (method === "Page.captureScreenshot") return { data: "RkFMTEJBQ0s=" };
      return {};
    },
  });

  const shot = await captureTabScreenshot(cdp, 7, {
    format: "jpeg",
    quality: 75,
    screencastTimeoutMs: 160,
    timeoutMs: 2000,
  });

  assert.deepEqual(shot, {
    data: "RkFMTEJBQ0s=",
    mimeType: "image/jpeg",
    format: "jpeg",
    screencast: false,
    tabId: 7,
  });
  assert.ok(cdp.calls.some((c) => c.method === "Page.stopScreencast"));
  assert.ok(cdp.calls.some((c) => c.method === "Page.captureScreenshot"));
});

test("screenshot-engine: fullPage and clip bypass screencast and pass captureBeyondViewport", async () => {
  const cdp = createMockCdp({
    handler: async ({ method }) => {
      if (method === "Page.getLayoutMetrics") {
        return {
          cssLayoutViewport: { clientWidth: 1200, clientHeight: 800 },
          cssContentSize: { width: 1200, height: 3200 },
        };
      }
      if (method === "Runtime.evaluate") return { result: { value: 1 } };
      if (method === "Page.captureScreenshot") return { data: "UE5HREFUQQ==" };
      return {};
    },
  });

  const fullShot = await captureTabScreenshot(cdp, 11, { fullPage: true, format: "png" });
  assert.equal(fullShot.screencast, false);
  assert.equal(fullShot.mimeType, "image/png");
  assert.equal(cdp.calls.some((c) => c.method === "Page.startScreencast"), false);

  const fullCall = cdp.calls.find((c) => c.method === "Page.captureScreenshot");
  assert.equal(fullCall.params.captureBeyondViewport, true);
  assert.equal(fullCall.params.quality, undefined);
  assert.deepEqual(fullCall.params.clip, { x: 0, y: 0, width: 1200, height: 3200, scale: 1 });

  const clipShot = await captureTabScreenshot(cdp, 11, {
    clip: { x: 10, y: 20, width: 300, height: 150 },
    format: "jpeg",
    quality: 90,
  });
  assert.equal(clipShot.screencast, false);
  const clipCall = cdp.calls.filter((c) => c.method === "Page.captureScreenshot")[1];
  assert.equal(clipCall.params.captureBeyondViewport, true);
  assert.deepEqual(clipCall.params.clip, { x: 10, y: 20, width: 300, height: 150, scale: 1 });
  assert.equal(clipCall.params.quality, 90);
});

// ============================================================================
// 2. LOCATOR ENGINE TESTS
// ============================================================================

test("locator-engine: selector parser handles CSS, text, role, label, placeholder, testid, xpath, >> chaining, and nth/first/last", () => {
  assert.deepEqual(
    splitSelectorChain('role=dialog[name="Settings >> Auth"] >> label=Email >> first'),
    ['role=dialog[name="Settings >> Auth"]', "label=Email", "first"],
  );
  assert.deepEqual(
    splitSelectorChain("xpath=/html/body/div >> text=\"Save\" >> nth=-1"),
    ["xpath=/html/body/div", 'text="Save"', "nth=-1"],
  );

  assert.deepEqual(parseSelectorSegment('text="Exact Match"'), {
    engine: "text",
    matcher: { mode: "exact", value: "Exact Match", caseSensitive: true },
  });
  assert.deepEqual(parseSelectorSegment("text=partial"), {
    engine: "text",
    matcher: { mode: "substring", value: "partial", caseSensitive: false },
  });
  assert.deepEqual(parseSelectorSegment('role=button[name="Submit"][disabled=false]'), {
    engine: "role",
    role: "button",
    name: { mode: "exact", value: "Submit", caseSensitive: true },
    disabled: false,
  });
  assert.deepEqual(parseSelectorSegment("testid=checkout-btn"), {
    engine: "testid",
    value: "checkout-btn",
  });
  assert.deepEqual(parseSelectorSegment("xpath=//button[@id='go']"), {
    engine: "xpath",
    expression: "//button[@id='go']",
  });
  assert.deepEqual(parseSelectorSegment("last"), { engine: "nth", index: -1 });
});

test("locator-engine: runLocatorScript resolves all selector engines, chaining, and actionability including password inputs", () => {
  const { FakeElement, doc, win, body } = createFakeDom();

  const dialog = new FakeElement("div", {
    attrs: { role: "dialog", "aria-label": "Login" },
    rect: { left: 0, top: 0, width: 500, height: 400 },
  });
  const emailLabel = new FakeElement("label", { attrs: { for: "email" }, text: "Work Email" });
  const emailInput = new FakeElement("input", {
    id: "email",
    attrs: { type: "email", placeholder: "you@example.com", "data-testid": "email-field" },
    rect: { left: 20, top: 50, width: 200, height: 32 },
  });
  const passInput = new FakeElement("input", {
    id: "pwd",
    attrs: { type: "password", placeholder: "Enter password", "data-testid": "pwd-field" },
    rect: { left: 20, top: 100, width: 200, height: 32 },
  });
  const btn1 = new FakeElement("button", {
    id: "save-btn",
    attrs: { class: "action" },
    text: "Sign In",
    rect: { left: 20, top: 150, width: 100, height: 36 },
  });
  const btn2 = new FakeElement("button", {
    id: "disabled-btn",
    attrs: { class: "action" },
    text: "Sign In Later",
    props: { disabled: true },
    rect: { left: 140, top: 150, width: 100, height: 36 },
  });
  const hiddenSpan = new FakeElement("span", {
    id: "hidden-note",
    text: "Secret",
    style: { display: "none" },
    rect: { left: 0, top: 0, width: 0, height: 0 },
  });

  dialog.appendChild(emailLabel);
  dialog.appendChild(emailInput);
  dialog.appendChild(passInput);
  dialog.appendChild(btn1);
  dialog.appendChild(btn2);
  dialog.appendChild(hiddenSpan);
  body.appendChild(dialog);

  const evalOp = (selector, op, extra = {}) =>
    runLocatorScript({ op, steps: parseSelectorChain(selector), ...extra }, { document: doc, window: win });

  // Chained role + label
  assert.equal(evalOp('role=dialog[name="Login"] >> label=Work Email', "getAttribute", { name: "id" }).value, "email");
  // Placeholder & testid & xpath
  assert.equal(evalOp("placeholder=Enter password", "getAttribute", { name: "id" }).value, "pwd");
  assert.equal(evalOp("testid=email-field", "getAttribute", { name: "id" }).value, "email");
  assert.equal(evalOp("xpath=//button[@id='save-btn']", "textContent").value, "Sign In");
  // Text exact vs substring + leaf-most pruning
  assert.equal(evalOp('text="Sign In"', "count").count, 1);
  assert.equal(evalOp("text=sign in", "count").count, 2);
  // nth / first / last
  assert.equal(evalOp("button.action >> first", "getAttribute", { name: "id" }).value, "save-btn");
  assert.equal(evalOp("button.action >> last", "getAttribute", { name: "id" }).value, "disabled-btn");
  assert.equal(evalOp("button.action >> nth=1", "getAttribute", { name: "id" }).value, "disabled-btn");
  // Actionability
  assert.equal(evalOp("#hidden-note", "isVisible").value, false);
  assert.equal(evalOp("#disabled-btn", "isEnabled").value, false);
  assert.equal(evalOp("#pwd", "checkState", { state: "editable" }).ok, true);
  // Password fill via native setter works and is NOT rejected
  const fillRes = evalOp("#pwd", "fill", { value: "s3cr3t!", replace: true });
  assert.equal(fillRes.ok, true);
  assert.equal(passInput.value, "s3cr3t!");
  assert.ok(passInput._events.includes("input"));
  assert.ok(passInput._events.includes("change"));
  // Click preparation computes center coordinates
  const clickPrep = evalOp('role=button[name="Sign In"]', "prepareClick", { force: false });
  assert.equal(clickPrep.ok, true);
  assert.equal(clickPrep.x, 70);
  assert.equal(clickPrep.y, 168);
});

test("locator-engine: isolated world caching, invalidation on navigation/destroy, click delegation, fill fallback, query ops, and focusNode", async () => {
  let nextCtxId = 100;
  let waitPollCount = 0;
  const actionClicks = [];
  const actionKeys = [];
  const actionTyped = [];
  const capturedClips = [];

  const mockActionEngine = {
    async clickPoint(tabId, opts) {
      actionClicks.push({ tabId, opts });
      return { clicked: true, ...opts };
    },
    async dispatchKeyPress(tabId, opts) {
      actionKeys.push({ tabId, opts });
      return { pressed: true, ...opts };
    },
    async typeText(tabId, opts) {
      actionTyped.push({ tabId, opts });
      return { typed: true, ...opts };
    },
  };

  const cdp = createMockCdp({
    handler: async ({ method, params }) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "frame-main" } } };
      }
      if (method === "Page.createIsolatedWorld") {
        return { executionContextId: ++nextCtxId };
      }
      if (method === "Runtime.evaluate") {
        if (params.returnByValue === false) {
          return { result: { objectId: "obj-el-1" } };
        }
        // Inspect serialized payload inside expression
        if (params.expression.includes('"op":"checkState"')) {
          waitPollCount += 1;
          return { result: { value: waitPollCount >= 2 ? { ok: true, reason: "visible" } : { ok: false, reason: "not_visible" } } };
        }
        if (params.expression.includes('"op":"prepareClick"')) {
          return { result: { value: { ok: true, x: 120, y: 240, tag: "button" } } };
        }
        if (params.expression.includes('"op":"fill"')) {
          return { result: { value: { ok: true, method: "cdp_fallback", needsCdpInsert: true, replace: true } } };
        }
        if (params.expression.includes('"op":"count"')) {
          return { result: { value: { ok: true, count: 3 } } };
        }
        if (params.expression.includes('"op":"allTextContents"')) {
          return { result: { value: { ok: true, value: ["A", "B", "C"] } } };
        }
        if (params.expression.includes('"op":"prepareScreenshotClip"')) {
          return { result: { value: { ok: true, clip: { x: 10, y: 20, width: 80, height: 40, scale: 1 } } } };
        }
        if (params.expression.includes('"op":"inspectCheckable"')) {
          return { result: { value: { ok: true, checked: false, hitOk: true, x: 55, y: 65 } } };
        }
        if (params.expression.includes('"op":"focus"')) {
          return { result: { value: { ok: true, tag: "input", editable: true } } };
        }
        if (params.expression.includes('"op":"selectOption"')) {
          return { result: { value: { ok: true, values: ["us"] } } };
        }
        return { result: { value: { ok: true, value: "hello" } } };
      }
      if (method === "Runtime.callFunctionOn") {
        if (params.objectId === "obj-el-1") {
          return { result: { value: "evaluated-42" } };
        }
        if (params.objectId === "obj-focus-9") {
          return { result: { value: { ok: true, focused: false, tag: "input", role: "textbox", editable: true } } };
        }
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "obj-focus-9" } };
      }
      return {};
    },
  });

  const locator = new LocatorEngine({
    cdp,
    actionEngine: mockActionEngine,
    pollIntervalMs: 5,
    captureScreenshot: async (_cdp, tabId, opts) => {
      capturedClips.push({ tabId, opts });
      return { data: "Q0xJUA==", mimeType: "image/jpeg", format: "jpeg", screencast: false, tabId };
    },
  });

  // First query creates isolated world (ctx 101); second reuses it!
  const c1 = await locator.query(5, { selector: "li", op: "count" });
  assert.equal(c1.count, 3);
  const c2 = await locator.query(5, { selector: "li", op: "allTextContents" });
  assert.deepEqual(c2.value, ["A", "B", "C"]);
  assert.equal(cdp.calls.filter((c) => c.method === "Page.createIsolatedWorld").length, 1);

  // Navigation invalidates cached world -> next call creates ctx 102
  cdp.emitCdpEvent({ tabId: 5 }, "Page.frameNavigated", { frame: { id: "frame-main" } });
  await locator.waitFor(5, { selector: "#ready", state: "visible", timeoutMs: 500 });
  assert.equal(waitPollCount, 2);
  assert.equal(cdp.calls.filter((c) => c.method === "Page.createIsolatedWorld").length, 2);

  // Context destruction invalidates cached world -> next call creates ctx 103
  cdp.emitCdpEvent({ tabId: 5 }, "Runtime.executionContextDestroyed", { executionContextId: 102 });
  await locator.clickLocator(5, {
    selector: "#buy",
    button: "left",
    clickCount: 2,
    modifiers: ["Shift"],
    sessionId: "s1",
    turnId: "t1",
    waitForArrival: true,
  });
  assert.equal(cdp.calls.filter((c) => c.method === "Page.createIsolatedWorld").length, 3);
  assert.equal(actionClicks.length, 1);
  assert.equal(actionClicks[0].opts.x, 120);
  assert.equal(actionClicks[0].opts.y, 240);
  assert.equal(actionClicks[0].opts.clickCount, 2);
  assert.equal(actionClicks[0].opts.waitForArrival, true);

  // fillLocator CDP fallback triggers select-all + backspace + typeText
  const filled = await locator.fillLocator(5, { selector: "[contenteditable]", value: "Hello World", replace: true });
  assert.equal(filled.method, "cdp_insert_text");
  assert.equal(actionKeys.some((k) => k.opts.keys === "ControlOrMeta+a"), true);
  assert.equal(actionKeys.some((k) => k.opts.keys === "Backspace"), true);
  assert.equal(actionTyped[0].opts.text, "Hello World");

  // setChecked clicks when current state differs
  const checkedRes = await locator.setChecked(5, { selector: "#agree", checked: true });
  assert.equal(checkedRes.changed, true);
  assert.equal(actionClicks.length, 2);

  // evaluate uses Runtime.callFunctionOn and releases object
  const evalRes = await locator.query(5, { selector: "#item", op: "evaluate", script: "(el) => el.dataset.v" });
  assert.equal(evalRes.value, "evaluated-42");
  assert.ok(cdp.calls.some((c) => c.method === "Runtime.releaseObject" && c.params.objectId === "obj-el-1"));

  // elementScreenshot delegates with clip
  const shotRes = await locator.query(5, { selector: "#card", op: "elementScreenshot" });
  assert.equal(shotRes.data, "Q0xJUA==");
  assert.deepEqual(capturedClips[0].opts.clip, { x: 10, y: 20, width: 80, height: 40, scale: 1 });

  // focusNode resolves backendNodeId, calls DOM.focus fallback when document.activeElement !== this, releases object
  const focused = await locator.focusNode(
    { backendNodeId: 77, target: { tabId: 5 } },
    { requireEditable: true },
  );
  assert.equal(focused.focused, true);
  assert.ok(cdp.calls.some((c) => c.method === "DOM.resolveNode" && c.params.backendNodeId === 77));
  assert.ok(cdp.calls.some((c) => c.method === "DOM.focus" && c.params.backendNodeId === 77));
  assert.ok(cdp.calls.some((c) => c.method === "Runtime.releaseObject" && c.params.objectId === "obj-focus-9"));

  locator.dispose();
});

// ============================================================================
// 3. KEY MAPPING & ACTION ENGINE TESTS
// ============================================================================

test("action-engine: resolveKeyDescriptor and resolveModifiersMask support full xdotool & Playwright mappings", () => {
  assert.equal(resolveKeyDescriptor("Return").key, "Enter");
  assert.equal(resolveKeyDescriptor("Return").windowsVirtualKeyCode, 13);
  assert.equal(resolveKeyDescriptor("Esc").key, "Escape");
  assert.equal(resolveKeyDescriptor("BackSpace").key, "Backspace");
  assert.equal(resolveKeyDescriptor("Page_Up").key, "PageUp");
  assert.equal(resolveKeyDescriptor("Page_Down").key, "PageDown");
  assert.equal(resolveKeyDescriptor("Up").key, "ArrowUp");
  assert.equal(resolveKeyDescriptor("F12").windowsVirtualKeyCode, 123);

  const kp7 = resolveKeyDescriptor("KP_7");
  assert.equal(kp7.key, "7");
  assert.equal(kp7.code, "Numpad7");
  assert.equal(kp7.windowsVirtualKeyCode, 103);
  assert.equal(kp7.location, 3);

  const superC = resolveKeyDescriptor("super+c", { platform: "darwin" });
  assert.equal(superC.modifiers, 4);
  assert.equal(superC.key, "c");
  assert.equal(superC.code, "KeyC");
  assert.equal(superC.text, undefined);
  assert.deepEqual(superC.commands, ["copy"]);

  const macPaste = resolveKeyDescriptor("ControlOrMeta+v", { platform: "darwin" });
  assert.equal(macPaste.modifiers, 4);
  assert.deepEqual(macPaste.commands, ["paste"]);

  const linuxPaste = resolveKeyDescriptor("ControlOrMeta+v", { platform: "linux" });
  assert.equal(linuxPaste.modifiers, 2);
  assert.equal(linuxPaste.commands, undefined);

  const shiftTab = resolveKeyDescriptor("Shift+Tab");
  assert.equal(shiftTab.modifiers, 8);
  assert.equal(shiftTab.key, "Tab");

  const altLeft = resolveKeyDescriptor("Alt+Left");
  assert.equal(altLeft.modifiers, 1);
  assert.equal(altLeft.key, "ArrowLeft");

  assert.equal(resolveModifiersMask(["Shift", "ControlOrMeta"], "darwin"), 12);
  assert.equal(resolveModifiersMask(["Shift", "ControlOrMeta"], "linux"), 10);
  assert.equal(resolveModifiersMask("Control+Alt+a"), 3);
});

test("action-engine: clickPoint starts page load watcher before click, defers cleanly, and releases mouse in finally on failure", async () => {
  const order = [];
  const overlayMoves = [];
  let deferredPromise = null;

  const cdp = createMockCdp({
    handler: async ({ method, params }) => {
      if (method === "Input.dispatchMouseEvent") {
        order.push(`mouse:${params.type}`);
      }
      return {};
    },
  });
  const origWait = cdp.waitForPageLoadEvent.bind(cdp);
  cdp.waitForPageLoadEvent = (t, opts) => {
    order.push("waitForPageLoadEvent");
    // Keep it pending until resolved externally to prove deferPageLoadWait doesn't block!
    return origWait(t, { ...opts, autoResolve: false });
  };

  const overlayController = {
    async moveMouse(opts) {
      order.push(`overlay:${opts.x},${opts.y}`);
      overlayMoves.push(opts);
    },
  };

  const engine = new ActionEngine({ cdp, overlayController, platform: "darwin" });
  const res = await engine.clickPoint(9, {
    x: 200,
    y: 300,
    clickCount: 2,
    deferPageLoadWait: (p) => { deferredPromise = p; },
    sessionId: "s1",
    turnId: "t1",
    waitForArrival: true,
  });

  assert.equal(res.deferredPageLoad, true);
  assert.ok(deferredPromise instanceof Promise);
  // waitForPageLoadEvent MUST start before overlay and before mouse events
  assert.deepEqual(order.slice(0, 6), [
    "waitForPageLoadEvent",
    "overlay:200,300",
    "mouse:mouseMoved",
    "mouse:mousePressed",
    "mouse:mouseReleased",
    "mouse:mousePressed",
  ]);
  assert.equal(cdp.getLoadWaiters()[0].resolved, false);
  cdp.getLoadWaiters()[0].resolve();
  await deferredPromise;

  // Verify finally releases mouse if a hold/error occurs while button is down
  let failOnce = true;
  const cdpFail = createMockCdp({
    handler: async ({ method, params }) => {
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && failOnce) {
        failOnce = false;
        throw new Error("simulated release glitch");
      }
      return {};
    },
  });
  const engineFail = new ActionEngine({ cdp: cdpFail });
  await assert.rejects(() => engineFail.clickPoint(9, { x: 10, y: 10 }), /simulated release glitch/);
  const releases = cdpFail.calls.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseReleased");
  // Initial throwing release + safety release in finally
  assert.equal(releases.length, 2);
});

test("action-engine: dragPath uses waitForArrival:false on intermediate points and releases mouse if aborted", async () => {
  const overlayCalls = [];
  let moveCount = 0;

  const cdp = createMockCdp({
    handler: async ({ method, params }) => {
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseMoved") {
        moveCount += 1;
        if (moveCount === 3) throw new Error("drag aborted mid-path");
      }
      return {};
    },
  });

  const engine = new ActionEngine({
    cdp,
    overlayController: {
      async moveMouse(opts) {
        overlayCalls.push(opts);
      },
    },
  });

  await assert.rejects(
    () => engine.dragPath(3, {
      path: [{ x: 0, y: 0 }, { x: 50, y: 50 }, { x: 100, y: 100 }, { x: 150, y: 150 }],
      stepDelayMs: 0,
      waitForArrival: true,
    }),
    /drag aborted mid-path/,
  );

  // Start point receives waitForArrival: true; intermediate points receive waitForArrival: false
  assert.equal(overlayCalls[0].waitForArrival, true);
  assert.equal(overlayCalls[1].waitForArrival, false);
  assert.equal(overlayCalls[2].waitForArrival, false);

  // Mouse must be released in finally even though drag aborted
  const releases = cdp.calls.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseReleased");
  assert.equal(releases.length, 1);
});

test("action-engine: scrollPoint uses synthesizeScrollGesture with negated distance and falls back to mouseWheel", async () => {
  const cdp = createMockCdp({
    handler: async ({ method }) => {
      if (method === "Input.synthesizeScrollGesture") return {};
      return {};
    },
  });
  const engine = new ActionEngine({ cdp });
  const r1 = await engine.scrollPoint(4, { x: 300, y: 400, scrollX: 20, scrollY: 500 });
  assert.equal(r1.method, "synthesizeScrollGesture");
  const synth = cdp.calls.find((c) => c.method === "Input.synthesizeScrollGesture");
  assert.equal(synth.params.xDistance, -20);
  assert.equal(synth.params.yDistance, -500);

  // Fallback to mouseWheel when synthesizeScrollGesture rejects
  const cdpFallback = createMockCdp({
    handler: async ({ method }) => {
      if (method === "Input.synthesizeScrollGesture") throw new Error("unsupported");
      return {};
    },
  });
  const engineFallback = new ActionEngine({ cdp: cdpFallback });
  const r2 = await engineFallback.scrollPoint(4, { x: 300, y: 400, scrollX: 0, scrollY: 400 });
  assert.equal(r2.method, "mouseWheel");
  const wheel = cdpFallback.calls.find((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseWheel");
  assert.equal(wheel.params.deltaY, 400);
});

test("action-engine: typeText splits newlines with Enter and dispatchKeyPress holds/releases modifiers cleanly", async () => {
  const cdp = createMockCdp();
  const engine = new ActionEngine({ cdp, platform: "darwin" });

  await engine.typeText(8, { text: "line1\nline2\r\nline3" });
  const seq = cdp.calls
    .filter((c) => c.method === "Input.insertText" || c.method === "Input.dispatchKeyEvent")
    .map((c) => (c.method === "Input.insertText" ? `text:${c.params.text}` : `${c.params.type}:${c.params.key}`));
  assert.deepEqual(seq, [
    "text:line1",
    "keyDown:Enter",
    "keyUp:Enter",
    "text:line2",
    "keyDown:Enter",
    "keyUp:Enter",
    "text:line3",
  ]);

  cdp.calls.length = 0;
  await engine.dispatchKeyPress(8, { keys: "ControlOrMeta+Shift+z", durationMs: 5 });
  const keyEvents = cdp.calls
    .filter((c) => c.method === "Input.dispatchKeyEvent")
    .map((c) => `${c.params.type}:${c.params.key}:${c.params.modifiers}`);
  assert.deepEqual(keyEvents, [
    "rawKeyDown:Meta:4",
    "rawKeyDown:Shift:12",
    "rawKeyDown:Z:12",
    "keyUp:Z:12",
    "keyUp:Shift:4",
    "keyUp:Meta:0",
  ]);
});

test("action-engine: performAxAction handles OOPIF projection, deferred loads, submit confirmation, native <option>, and JS dialogs", async () => {
  const overlayMoves = [];
  const deferredLoads = [];
  const frames = new Map([
    ["root-frame", { frameId: "root-frame", parentFrameId: null, target: { tabId: 12 } }],
    ["oopif-frame", { frameId: "oopif-frame", parentFrameId: "root-frame", target: { tabId: 12, sessionId: "child-oopif" }, ownerBackendNodeId: 500 }],
  ]);
  const nodes = new Map([
    [1, { id: 1, backendNodeId: 101, frameId: "oopif-frame", target: { tabId: 12, sessionId: "child-oopif" }, role: "button", name: "Pay Now" }],
    [2, { id: 2, backendNodeId: 102, frameId: "root-frame", target: { tabId: 12 }, role: "option", name: "USD", isOptionElement: true }],
    [3, { id: 3, backendNodeId: 103, frameId: "root-frame", target: { tabId: 12 }, role: "button", name: "Submit Order" }],
    [4, { id: 4, backendNodeId: null, frameId: "root-frame", target: { tabId: 12 }, role: "textbox", name: "Prompt", javaScriptDialog: { action: "prompt" } }],
    [5, { id: 5, backendNodeId: null, frameId: "root-frame", target: { tabId: 12 }, role: "button", name: "OK", javaScriptDialog: { action: "accept" } }],
    [6, { id: 6, backendNodeId: null, frameId: "root-frame", target: { tabId: 12 }, role: "button", name: "Cancel", javaScriptDialog: { action: "dismiss" } }],
  ]);

  const axEngine = {
    targetForElement: (_tabId, idx) => nodes.get(idx),
    frameForId: (_tabId, frameId) => frames.get(frameId),
    trackDeferredPageLoad: (tabId, promise, sessionId) => deferredLoads.push({ tabId, promise, sessionId }),
  };

  const cdp = createMockCdp({
    handler: async ({ target, method, params }) => {
      if (method === "DOM.getContentQuads" && params.backendNodeId === 101) {
        // Local coords inside OOPIF: center = (50, 30)
        return { quads: [[10, 10, 90, 10, 90, 50, 10, 50]] };
      }
      if (method === "DOM.getContentQuads" && params.backendNodeId === 500) {
        // Parent iframe box inside root-frame: origin = (200, 150)
        return { quads: [[200, 150, 600, 150, 600, 450, 200, 450]] };
      }
      if (method === "DOM.getContentQuads" && params.backendNodeId === 103) {
        return { quads: [[100, 200, 200, 200, 200, 240, 100, 240]] };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: `obj-${params.backendNodeId}` } };
      }
      if (method === "Runtime.callFunctionOn") {
        if (params.objectId === "obj-101") {
          return { result: { value: { tag: "button", isOption: false, isSubmit: false, hitOk: true } } };
        }
        if (params.objectId === "obj-102") {
          return { result: { value: { ok: true, value: "USD", label: "US Dollar" } } };
        }
        if (params.objectId === "obj-103") {
          return { result: { value: { tag: "button", isOption: false, isSubmit: true, hitOk: true } } };
        }
      }
      return {};
    },
  });

  const engine = new ActionEngine({
    cdp,
    axEngine,
    overlayController: { async moveMouse(opts) { overlayMoves.push(opts); } },
    requireSubmitConfirmation: true,
  });

  // 1. OOPIF click: overlay gets projected top-level (250, 180), CDP mouse events go to child-oopif at local (50, 30)!
  const oopifRes = await engine.performAxAction(12, { kind: "click", element_index: 1 }, { sessionId: "s1", turnId: "t1" });
  assert.equal(oopifRes.x, 250);
  assert.equal(oopifRes.y, 180);
  assert.equal(overlayMoves[0].x, 250);
  assert.equal(overlayMoves[0].y, 180);
  const oopifPress = cdp.calls.find((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mousePressed");
  assert.deepEqual(oopifPress.target, { tabId: 12, sessionId: "child-oopif" });
  assert.equal(oopifPress.params.x, 50);
  assert.equal(oopifPress.params.y, 30);
  assert.equal(deferredLoads.length, 1);

  // 2. Native <option> shortcut selects option without dispatching mouse click
  const optRes = await engine.performAxAction(12, { kind: "click", element_index: 2 });
  assert.equal(optRes.optionSelected, true);
  assert.equal(optRes.value, "USD");

  // 3. Submit button confirmation guard
  await assert.rejects(
    () => engine.performAxAction(12, { kind: "click", element_index: 3 }),
    (err) => err.code === "confirmation_required",
  );
  const confirmedRes = await engine.performAxAction(12, { kind: "click", element_index: 3 }, { confirmed: true });
  assert.equal(confirmedRes.clicked, true);

  // 4. JS dialog synthetic controls: stage prompt via set_value, accept via click, dismiss via click
  await engine.performAxAction(12, { kind: "set_value", element_index: 4, value: "Alice" });
  const acceptRes = await engine.performAxAction(12, { kind: "click", element_index: 5 });
  assert.equal(acceptRes.dialog, true);
  assert.equal(acceptRes.accept, true);
  assert.equal(acceptRes.promptText, "Alice");
  const dlgCall = cdp.calls.find((c) => c.kind === "handleJsDialog");
  assert.deepEqual(dlgCall.opts, { accept: true, promptText: "Alice" });

  const dismissRes = await engine.performAxAction(12, { kind: "click", element_index: 6 });
  assert.equal(dismissRes.dialog, true);
  assert.equal(dismissRes.accept, false);
});

test("action-engine: performAxAction supports remaining 8 AX action kinds (set_value, type_text, paste, press_key, scroll, drag, select_text, perform_secondary_action)", async () => {
  const focusCalls = [];
  let pasteIntercepted = false;

  const nodes = new Map([
    [10, { id: 10, backendNodeId: 210, frameId: "root", target: { tabId: 20 }, role: "textbox", name: "Name", isValueSettable: true }],
    [11, { id: 11, backendNodeId: 211, frameId: "root", target: { tabId: 20 }, role: "button", name: "ReadOnly", isValueSettable: false }],
    [12, { id: 12, backendNodeId: 212, frameId: "root", target: { tabId: 20 }, role: "tab", name: "Billing", isValueSettable: true }],
    [13, { id: 13, backendNodeId: 213, frameId: "root", target: { tabId: 20 }, role: "region", name: "Feed" }],
    [14, { id: 14, backendNodeId: 214, frameId: "root", target: { tabId: 20 }, role: "listitem", name: "Card A" }],
    [15, { id: 15, backendNodeId: 215, frameId: "root", target: { tabId: 20 }, role: "listitem", name: "Card B" }],
    [16, { id: 16, backendNodeId: 216, frameId: "root", target: { tabId: 20 }, role: "treeitem", name: "Folder", actionDescriptions: ["Expand"] }],
  ]);

  const axEngine = {
    targetForElement: (_tabId, idx) => nodes.get(idx),
    frameForId: () => ({ frameId: "root", parentFrameId: null, target: { tabId: 20 } }),
  };

  const locatorEngine = {
    async focusNode(node, opts) {
      focusCalls.push({ backendNodeId: node.backendNodeId, opts });
      return { focused: true };
    },
  };

  const cdp = createMockCdp({
    handler: async ({ method, params }) => {
      if (method === "DOM.resolveNode") {
        return { object: { objectId: `obj-${params.backendNodeId}` } };
      }
      if (method === "DOM.getContentQuads") {
        if (params.backendNodeId === 212) return { quads: [[10, 10, 90, 10, 90, 40, 10, 40]] };
        if (params.backendNodeId === 213) return { quads: [[0, 0, 800, 0, 800, 600, 0, 600]] };
        if (params.backendNodeId === 214) return { quads: [[10, 10, 50, 10, 50, 50, 10, 50]] };
        if (params.backendNodeId === 215) return { quads: [[210, 170, 250, 170, 250, 210, 210, 210]] };
        if (params.backendNodeId === 216) return { quads: [[30, 30, 130, 30, 130, 60, 30, 60]] };
      }
      if (method === "Page.getLayoutMetrics") {
        return { cssLayoutViewport: { clientWidth: 1000, clientHeight: 800 } };
      }
      if (method === "Runtime.callFunctionOn") {
        if (params.objectId === "obj-210" && params.functionDeclaration.includes("native_setter")) {
          return { result: { value: { ok: true, method: "native_setter", value: "Ada" } } };
        }
        if (params.objectId === "obj-210" && params.functionDeclaration.includes("ClipboardEvent")) {
          return { result: { value: { handledByEvent: pasteIntercepted, insertedHtml: false } } };
        }
        if (params.objectId === "obj-210" && params.functionDeclaration.includes("createTreeWalker")) {
          const [targetText, prefixText, , selType] = params.arguments.map((a) => a.value);
          if (targetText === "missing") return { result: { value: { ok: false, reason: "text_not_found" } } };
          const start = prefixText.length;
          const end = start + targetText.length;
          return {
            result: {
              value: {
                ok: true,
                startOffset: selType === "cursor_after" ? end : start,
                endOffset: selType === "cursor_before" ? start : end,
              },
            },
          };
        }
        if (params.objectId === "obj-212") {
          return { result: { value: { tag: "button", isOption: false, isSubmit: false, hitOk: true } } };
        }
        if (params.objectId === "obj-216" && params.functionDeclaration.includes("wantExpand")) {
          return { result: { value: { handled: true, alreadyInState: false } } };
        }
      }
      return {};
    },
  });

  const engine = new ActionEngine({ cdp, axEngine, locatorEngine, platform: "linux" });

  // 2. set_value (success, non-settable error, and ARIA tab click fallback)
  const sv = await engine.performAxAction(20, { kind: "set_value", element_index: 10, value: "Ada" });
  assert.equal(sv.valueSet, true);
  assert.equal(sv.value, "Ada");

  await assert.rejects(
    () => engine.performAxAction(20, { kind: "set_value", element_index: 11, value: "x" }),
    (err) => err.code === "ax_value_not_settable",
  );

  const tabSet = await engine.performAxAction(20, { kind: "set_value", element_index: 12, value: "true" });
  assert.equal(tabSet.clickedTab, true);

  // 3. type_text focuses via locatorEngine.focusNode then uses Input.insertText
  await engine.performAxAction(20, { kind: "type_text", element_index: 10, text: "Hello!" });
  assert.equal(focusCalls[0].backendNodeId, 210);
  assert.equal(focusCalls[0].opts.requireEditable, true);
  assert.ok(cdp.calls.some((c) => c.method === "Input.insertText" && c.params.text === "Hello!"));

  // 4. paste: unhandled falls back to Input.insertText; intercepted skips Input.insertText
  cdp.calls.length = 0;
  pasteIntercepted = false;
  const p1 = await engine.performAxAction(20, { kind: "paste", element_index: 10, text: "**bold**", format: "md" });
  assert.equal(p1.pasted, true);
  assert.equal(p1.handledByEvent, false);
  assert.ok(cdp.calls.some((c) => c.method === "Input.insertText" && c.params.text === "**bold**"));

  cdp.calls.length = 0;
  pasteIntercepted = true;
  const p2 = await engine.performAxAction(20, { kind: "paste", element_index: 10, text: "<b>Hi</b>", format: "html" });
  assert.equal(p2.handledByEvent, true);
  assert.equal(cdp.calls.some((c) => c.method === "Input.insertText"), false);

  // 5. press_key focuses optional element_index and dispatches key with duration
  const pk = await engine.performAxAction(20, { kind: "press_key", element_index: 10, key: "Control+a", duration: 5 });
  assert.equal(pk.pressed, true);
  assert.equal(pk.modifiers, 2);

  // 6. scroll with element_index, direction alias "d", pages: 2
  const sc = await engine.performAxAction(20, { kind: "scroll", element_index: 13, direction: "d", pages: 2 });
  assert.equal(sc.direction, "down");
  assert.equal(sc.scrollY, Math.round(600 * 0.85 * 2));

  // 7. drag between two element indices interpolates 8 steps (9 points)
  cdp.calls.length = 0;
  const dr = await engine.performAxAction(20, { kind: "drag", from: 14, to: 15, stepDelayMs: 0 });
  assert.equal(dr.steps, 8);
  assert.equal(dr.points, 9);
  assert.deepEqual(dr.from, { x: 30, y: 30 });
  assert.deepEqual(dr.to, { x: 230, y: 190 });
  const dragMoves = cdp.calls.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseMoved");
  // 1 initial move + 8 interpolated drag moves
  assert.equal(dragMoves.length, 9);

  // 8. select_text supports prefix/suffix + selection_type modes + text_not_found
  const selText = await engine.performAxAction(20, {
    kind: "select_text",
    element_index: 10,
    text: "world",
    prefix: "hello ",
    suffix: "!",
    selection_type: "cursor_after",
  });
  assert.equal(selText.startOffset, 11);
  assert.equal(selText.endOffset, 11);

  await assert.rejects(
    () => engine.performAxAction(20, { kind: "select_text", element_index: 10, text: "missing" }),
    (err) => err.code === "text_not_found",
  );

  // 9. perform_secondary_action validates against actionDescriptions
  const expRes = await engine.performAxAction(20, { kind: "perform_secondary_action", element_index: 16, action: "Expand" });
  assert.equal(expRes.performed, true);
  assert.equal(expRes.action, "Expand");

  await assert.rejects(
    () => engine.performAxAction(20, { kind: "perform_secondary_action", element_index: 16, action: "Collapse" }),
    (err) => err.code === "ax_secondary_action_unavailable",
  );
});

test("locator-engine & action-engine: edge cases (pressLocator, pressSequentially, selectOption, waitFor timeout, modifier cleanup, boxModel fallback, dialog Escape)", async () => {
  const pressedKeys = [];
  const cdp = createMockCdp({
    handler: async ({ method, params }) => {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "f1" } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 501 };
      if (method === "Runtime.evaluate") {
        if (params.expression.includes('"op":"checkState"')) {
          return { result: { value: { ok: false, reason: "not_found" } } };
        }
        if (params.expression.includes('"op":"focus"')) {
          return { result: { value: { ok: true, tag: "input", editable: true } } };
        }
        if (params.expression.includes('"op":"selectOption"')) {
          return { result: { value: { ok: true, values: ["ca", "us"] } } };
        }
        if (params.expression.includes('"op":"domSnapshot"')) {
          return { result: { value: { ok: true, value: { tag: "div", id: "box", role: "region", text: "Hi" } } } };
        }
        return { result: { value: { ok: true, value: "ok" } } };
      }
      if (method === "DOM.getContentQuads") {
        return { quads: [] }; // Force fallback to DOM.getBoxModel
      }
      if (method === "DOM.getBoxModel") {
        return { model: { content: [40, 60, 140, 60, 140, 100, 40, 100] } };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "obj-box" } };
      }
      if (method === "Runtime.callFunctionOn") {
        return { result: { value: { tag: "button", isOption: false, isSubmit: false, hitOk: true } } };
      }
      if (method === "Input.dispatchKeyEvent") {
        pressedKeys.push(`${params.type}:${params.key}:${params.modifiers}`);
        if (params.type === "rawKeyDown" && params.key === "K") {
          throw new Error("simulated key error");
        }
      }
      return {};
    },
  });

  const axEngine = {
    targetForElement: () => ({ id: 1, backendNodeId: 301, frameId: "f1", target: { tabId: 30 }, role: "button", name: "Box" }),
    frameForId: () => ({ frameId: "f1", parentFrameId: null, target: { tabId: 30 } }),
  };

  const actionEngine = new ActionEngine({ cdp, axEngine, platform: "linux" });
  const locatorEngine = new LocatorEngine({ cdp, actionEngine, pollIntervalMs: 5 });
  actionEngine.setLocatorEngine(locatorEngine);

  // pressLocator & pressSequentially (newline + tab + chars)
  await locatorEngine.pressLocator(30, { selector: "#in", key: "Enter" });
  pressedKeys.length = 0;
  await locatorEngine.pressSequentially(30, { selector: "#in", text: "a\tb\nc", delayMs: 0 });
  assert.ok(pressedKeys.includes("keyDown:a:0"));
  assert.ok(pressedKeys.includes("rawKeyDown:Tab:0"));
  assert.ok(pressedKeys.includes("keyDown:Enter:0"));

  // selectOption & domSnapshot
  const sel = await locatorEngine.selectOption(30, { selector: "#country", values: ["ca", "us"] });
  assert.deepEqual(sel.values, ["ca", "us"]);
  const snap = await locatorEngine.query(30, { selector: "#box", op: "domSnapshot" });
  assert.equal(snap.value.id, "box");

  // waitFor timeout throws coded locator_timeout
  await assert.rejects(
    () => locatorEngine.waitFor(30, { selector: "#missing", state: "visible", timeoutMs: 25 }),
    (err) => err.code === "locator_timeout",
  );

  // Modifier cleanup in finally when main key throws
  pressedKeys.length = 0;
  await assert.rejects(
    () => actionEngine.dispatchKeyPress(30, { keys: "Control+Shift+k" }),
    /simulated key error/,
  );
  assert.deepEqual(pressedKeys, [
    "rawKeyDown:Control:2",
    "rawKeyDown:Shift:10",
    "rawKeyDown:K:10",
    "keyUp:Shift:2",
    "keyUp:Control:0",
  ]);

  // DOM.getBoxModel fallback when DOM.getContentQuads returns empty
  const clickBox = await actionEngine.performAxAction(30, { kind: "click", element_index: 1 });
  assert.equal(clickBox.x, 90);
  assert.equal(clickBox.y, 80);

  // press_key Escape with active JS dialog dismisses via handleJsDialog
  cdp.setJsDialog({ tabId: 30, type: "confirm", message: "Leave?" });
  const escRes = await actionEngine.performAxAction(30, { kind: "press_key", key: "Escape" });
  assert.equal(escRes.dialog, true);
  assert.equal(escRes.accept, false);

  locatorEngine.dispose();
});
