import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  KERNEL_COMMAND_TYPE,
  KERNEL_MESSAGE_TYPES,
  createCodedError,
  isKernelMessage,
  isKernelResponse,
  normalizeImagePayload,
  serializeKernelError,
  toSerializableValue,
} from "../extension/kernel/protocol.js";
import {
  KERNEL_COMMANDS,
  buildWorkerSource,
  createBrowserRuntime,
  createKernelSession,
  createStatefulEvaluator,
  rewriteScriptForReturn,
} from "../extension/kernel/repl-runtime.js";
import { createOffscreenKernelManager } from "../extension/kernel/offscreen.js";
import { createKernelHostController } from "../extension/kernel/kernel-host.js";
import { createSandboxKernelController } from "../extension/kernel/sandbox-kernel.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------
// Synthetic 3-layer browser environment harness (Offscreen -> Host -> Sandbox -> Worker)
// Executes the REAL `buildWorkerSource()` inside an isolated Function-backed
// fake Web Worker with real Node `MessageChannel` instances.
// ---------------------------------------------------------------------------

function createMockWindow(origin, parent = null, search = "") {
  const listeners = new Set();
  const win = {
    location: { origin, search },
    parent,
    addEventListener(type, fn) {
      if (type === "message") listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === "message") listeners.delete(fn);
    },
    postMessage(data, targetOrigin, transfer = []) {
      const event = { data, origin: parent ? win.location.origin : origin, source: null, ports: transfer };
      // Note: sender sets event.source before calling dispatchFrom; fallback keeps self-dispatch working.
      queueMicrotask(() => {
        for (const fn of [...listeners]) fn(event);
      });
    },
    _dispatchFrom(sourceProxy, sourceOrigin, data, ports = []) {
      const event = { data, origin: sourceOrigin, source: sourceProxy, ports };
      queueMicrotask(() => {
        for (const fn of [...listeners]) fn(event);
      });
    },
  };
  return win;
}

function wireParentChildPostMessage(childWin, parentWin) {
  const childProxyInParent = {
    postMessage(data, _targetOrigin, transfer = []) {
      childWin._dispatchFrom(parentProxyInChild, parentWin.location.origin, data, transfer);
    },
  };
  const parentProxyInChild = {
    postMessage(data, _targetOrigin, transfer = []) {
      parentWin._dispatchFrom(childProxyInParent, childWin.location.origin, data, transfer);
    },
  };
  childWin.parent = parentProxyInChild;
  return childProxyInParent;
}

function createFakeWorkerFactory({ failBlob = false, failBlobAsync = false, trackWorkers = null } = {}) {
  const blobRegistry = new Map();
  let nextBlobId = 1;

  class FakeBlob {
    constructor(parts, opts = {}) {
      this.parts = parts;
      this.type = opts.type || "";
    }
    text() {
      return this.parts.join("");
    }
  }

  const FakeURL = {
    createObjectURL(blob) {
      const url = `blob:null/${nextBlobId++}`;
      blobRegistry.set(url, blob.text());
      return url;
    },
    revokeObjectURL(url) {
      blobRegistry.delete(url);
    },
  };

  class FakeWorker {
    constructor(url) {
      this.url = url;
      this.terminated = false;
      this.onmessage = null;
      this.onerror = null;
      this.onmessageerror = null;
      if (trackWorkers) trackWorkers.push(this);

      let source;
      if (url.startsWith("blob:")) {
        if (failBlob) {
          throw new Error("Simulated Blob Worker blocked");
        }
        if (failBlobAsync) {
          this._self = { onmessage: null };
          queueMicrotask(() => {
            if (!this.terminated) {
              this.onerror?.({ message: "Simulated async Blob Worker CSP error" });
            }
          });
          return;
        }
        source = blobRegistry.get(url);
        if (!source) throw new Error(`Unknown blob URL: ${url}`);
      } else if (url.startsWith("data:text/javascript;charset=utf-8,")) {
        source = decodeURIComponent(url.slice("data:text/javascript;charset=utf-8,".length));
      } else {
        throw new Error(`Unsupported fake Worker URL: ${url}`);
      }

      const workerSelf = {
        onmessage: null,
        postMessage: (data) => {
          if (this.terminated) return;
          queueMicrotask(() => {
            if (this.terminated) return;
            this.onmessage?.({ data });
          });
        },
      };
      this._self = workerSelf;
      // Execute the real generated Worker source string!
      new Function("self", source)(workerSelf);
    }

    postMessage(data, transfer = []) {
      if (this.terminated) return;
      queueMicrotask(() => {
        if (this.terminated) return;
        this._self.onmessage?.({ data, ports: transfer });
      });
    }

    terminate() {
      this.terminated = true;
      this._self.onmessage = null;
    }
  }

  return { FakeBlob, FakeURL, FakeWorker };
}

function createThreeLayerHarness({ commandHandler, failBlob = false, failBlobAsync = false } = {}) {
  const extensionOrigin = "chrome-extension://hkedmoboloodflgcaidimhddljdnndcd";
  const offscreenWin = createMockWindow(extensionOrigin);
  const createdHosts = [];
  const createdSandboxes = [];
  const createdWorkers = [];
  const runtimeMessages = [];
  const { FakeBlob, FakeURL, FakeWorker } = createFakeWorkerFactory({
    failBlob,
    failBlobAsync,
    trackWorkers: createdWorkers,
  });

  let offscreenRuntimeListener = null;

  const chromeApi = {
    runtime: {
      id: "hkedmoboloodflgcaidimhddljdnndcd",
      onMessage: {
        addListener(fn) {
          offscreenRuntimeListener = fn;
        },
        removeListener(fn) {
          if (offscreenRuntimeListener === fn) offscreenRuntimeListener = null;
        },
      },
      async sendMessage(msg) {
        runtimeMessages.push(msg);
        if (msg?.type === KERNEL_COMMAND_TYPE && typeof commandHandler === "function") {
          try {
            const result = await commandHandler(msg);
            return { ok: true, result };
          } catch (error) {
            return { ok: false, error: serializeKernelError(error, "command_error") };
          }
        }
        return undefined;
      },
    },
  };

  function makeDocument(onIframeMounted) {
    const children = new Set();
    return {
      body: {
        appendChild(el) {
          children.add(el);
          el._removed = false;
          el.remove = () => {
            if (el._removed) return;
            el._removed = true;
            children.delete(el);
            el._onRemove?.();
          };
          onIframeMounted(el);
        },
      },
      createElement(tag) {
        assert.equal(tag, "iframe");
        const attrs = new Map();
        return {
          tagName: "IFRAME",
          style: {},
          src: "",
          onload: null,
          contentWindow: null,
          setAttribute(k, v) {
            attrs.set(k, v);
          },
          getAttribute(k) {
            return attrs.get(k) ?? null;
          },
          remove() {},
        };
      },
      _children: children,
    };
  }

  const offscreenDoc = makeDocument((hostIframe) => {
    const queryIdx = hostIframe.src.indexOf("?");
    const search = queryIdx >= 0 ? hostIframe.src.slice(queryIdx) : "";
    const hostWin = createMockWindow(extensionOrigin, null, search);
    hostIframe.contentWindow = wireParentChildPostMessage(hostWin, offscreenWin);

    const hostDoc = makeDocument((sandboxIframe) => {
      const sandboxWin = createMockWindow("null");
      sandboxIframe.contentWindow = wireParentChildPostMessage(sandboxWin, hostWin);

      const sandboxController = createSandboxKernelController({
        windowObj: sandboxWin,
        WorkerCtor: FakeWorker,
        BlobCtor: FakeBlob,
        URLObj: FakeURL,
        MessageChannelCtor: MessageChannel,
      });
      createdSandboxes.push(sandboxController);
      sandboxIframe._onRemove = () => sandboxController.dispose();

      queueMicrotask(() => {
        if (!sandboxIframe._removed) {
          sandboxController.start();
          sandboxIframe.onload?.();
        }
      });
    });

    const hostController = createKernelHostController({
      windowObj: hostWin,
      documentObj: hostDoc,
      chromeApi,
      MessageChannelCtor: MessageChannel,
    });
    createdHosts.push(hostController);
    hostIframe._onRemove = () => hostController.dispose();

    queueMicrotask(() => {
      if (!hostIframe._removed) {
        hostController.start();
        hostIframe.onload?.();
      }
    });
  });

  const manager = createOffscreenKernelManager({
    windowObj: offscreenWin,
    documentObj: offscreenDoc,
    chromeApi,
    MessageChannelCtor: MessageChannel,
    cancelGraceMs: 30,
  });
  manager.start();

  function sendToOffscreen(message, sender = { id: chromeApi.runtime.id }) {
    return new Promise((resolve, reject) => {
      if (!offscreenRuntimeListener) {
        reject(new Error("Offscreen runtime listener not attached"));
        return;
      }
      const handled = offscreenRuntimeListener(message, sender, resolve);
      if (!handled) {
        resolve(undefined);
      }
    });
  }

  return {
    manager,
    sendToOffscreen,
    runtimeMessages,
    createdHosts,
    createdSandboxes,
    createdWorkers,
    offscreenDoc,
    dispose() {
      manager.dispose();
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Static hygiene checks: zero Node-only imports in extension/
// ---------------------------------------------------------------------------

test("all extension kernel files have zero Node-only imports", async () => {
  const kernelFiles = [
    "extension/kernel/protocol.js",
    "extension/kernel/repl-runtime.js",
    "extension/kernel/sandbox-kernel.js",
    "extension/kernel/kernel-host.js",
    "extension/kernel/offscreen.js",
  ];
  for (const rel of kernelFiles) {
    const source = await fs.readFile(path.join(root, rel), "utf8");
    assert.equal(/\bfrom\s+["']node:/.test(source), false, `${rel} must not import node:*`);
    assert.equal(/\brequire\s*\(/.test(source), false, `${rel} must not use CommonJS require`);
  }

  const htmlFiles = [
    ["extension/offscreen.html", "kernel/offscreen.js"],
    ["extension/js-kernel-host.html", "kernel/kernel-host.js"],
    ["extension/js-kernel.html", "kernel/sandbox-kernel.js"],
  ];
  for (const [rel, scriptSrc] of htmlFiles) {
    const html = await fs.readFile(path.join(root, rel), "utf8");
    assert.match(html, new RegExp(`<script\\s+type="module"\\s+src="${scriptSrc}"><\\/script>`));
  }
});

// ---------------------------------------------------------------------------
// 2. Protocol validation & serialization helpers
// ---------------------------------------------------------------------------

test("protocol validates kernel requests, responses, errors, and images", () => {
  assert.equal(
    isKernelMessage({
      type: KERNEL_MESSAGE_TYPES.EXECUTE,
      id: "exec-1",
      scopeId: "scope-1",
      script: "1 + 1",
      requestMeta: { tabId: 42 },
    }),
    true,
  );
  assert.equal(
    isKernelMessage({ type: KERNEL_MESSAGE_TYPES.CANCEL, id: "cancel-1", scopeId: "scope-1" }),
    true,
  );
  assert.equal(
    isKernelMessage({ type: KERNEL_MESSAGE_TYPES.RESET, id: "reset-1", scopeId: "scope-1" }),
    true,
  );

  // Invalid kernel messages
  assert.equal(isKernelMessage(null), false);
  assert.equal(isKernelMessage({ type: "other:msg", id: "1", scopeId: "s" }), false);
  assert.equal(isKernelMessage({ type: KERNEL_MESSAGE_TYPES.EXECUTE, id: "1", scopeId: "s" }), false);
  assert.equal(
    isKernelMessage({ type: KERNEL_MESSAGE_TYPES.EXECUTE, id: "", scopeId: "s", script: "1" }),
    false,
  );
  assert.equal(
    isKernelMessage({
      type: KERNEL_MESSAGE_TYPES.EXECUTE,
      id: "1",
      scopeId: "s",
      script: "1",
      requestMeta: "bad",
    }),
    false,
  );

  // Responses
  assert.equal(
    isKernelResponse({
      id: "exec-1",
      ok: true,
      output: { logs: [], displays: [], images: [], value: 2 },
    }),
    true,
  );
  assert.equal(
    isKernelResponse({
      id: "exec-1",
      ok: false,
      output: { logs: [], displays: [], images: [] },
      error: { name: "Error", code: "runtime_error", message: "boom" },
      resetRequired: true,
    }),
    true,
  );
  assert.equal(isKernelResponse({ id: "exec-1", ok: true }), false);
  assert.equal(isKernelResponse({ id: "exec-1", ok: false }), false);

  // Error serialization with circular details
  const circular = { label: "loop" };
  circular.self = circular;
  const coded = createCodedError("ax_target_not_found", "Element [99] not found", circular);
  const serialized = serializeKernelError(coded);
  assert.equal(serialized.code, "ax_target_not_found");
  assert.equal(serialized.message, "Element [99] not found");
  assert.equal(serialized.details.label, "loop");
  assert.equal(serialized.details.self, "[Circular]");

  // General value serialization
  const rich = toSerializableValue({
    num: 42,
    big: 10n,
    date: new Date("2026-01-02T03:04:05.000Z"),
    re: /abc/gi,
    set: new Set([1, 2]),
    map: new Map([["k", "v"]]),
    fn: function myHelper() {},
    bytes: new Uint8Array([1, 2, 3]),
  });
  assert.deepEqual(rich, {
    num: 42,
    big: "10n",
    date: "2026-01-02T03:04:05.000Z",
    re: "/abc/gi",
    set: [1, 2],
    map: { k: "v" },
    fn: "[Function: myHelper]",
    bytes: [1, 2, 3],
  });

  // Image normalization
  assert.deepEqual(normalizeImagePayload({ dataUrl: "data:image/png;base64,iVBORw0KGgoAAA==", tabId: 5 }), {
    data: "iVBORw0KGgoAAA==",
    mimeType: "image/png",
    tabId: 5,
  });
  assert.deepEqual(normalizeImagePayload("/9j/4AAQSkZJRg=="), {
    data: "/9j/4AAQSkZJRg==",
    mimeType: "image/jpeg",
  });
});

// ---------------------------------------------------------------------------
// 3. Stateful REPL Evaluator: lexical scope persistence, return/final expr, outputs
// ---------------------------------------------------------------------------

test("createStatefulEvaluator persists const/let/var/function/class across turns", async () => {
  const evaluator = createStatefulEvaluator();

  const t1 = await evaluator.evaluate(`
    const base = 10;
    let counter = 1;
    var legacy = "ok";
    function addBase(n) { return base + n; }
    async function asyncDouble(n) { return n * 2; }
    class Accumulator {
      constructor(start) { this.total = start; }
      add(v) { this.total += v; return this.total; }
    }
    const acc = new Accumulator(base);
  `);
  assert.equal(t1.ok, true);
  assert.equal(t1.output.value, undefined);

  const t2 = await evaluator.evaluate(`
    counter += addBase(5);
    const doubled = await asyncDouble(counter);
    acc.add(doubled);
    return { base, counter, legacy, doubled, total: acc.total };
  `);
  assert.equal(t2.ok, true);
  assert.deepEqual(t2.output.value, {
    base: 10,
    counter: 16,
    legacy: "ok",
    doubled: 32,
    total: 42,
  });

  // Final expression without explicit `return`, plus shadowing `const base`
  const t3 = await evaluator.evaluate(`
    const base = 99;
    { shadowed: base, prevCounter: counter, total: acc.add(8) }
  `);
  assert.equal(t3.ok, true);
  assert.deepEqual(t3.output.value, {
    shadowed: 99,
    prevCounter: 16,
    total: 50,
  });

  // Early return still preserves declarations made in that turn
  const t4 = await evaluator.evaluate(`
    const kept = "still-here";
    if (counter > 10) return kept;
    "fallback"
  `);
  assert.equal(t4.ok, true);
  assert.equal(t4.output.value, "still-here");

  const t5 = await evaluator.evaluate("kept");
  assert.equal(t5.ok, true);
  assert.equal(t5.output.value, "still-here");

  // Runtime error preserves earlier scope and captures logs/displays emitted before throw
  const t6 = await evaluator.evaluate(`
    const doomed = 123;
    console.log("before-throw", counter);
    display({ step: 1 });
    throw new Error("kaboom");
  `);
  assert.equal(t6.ok, false);
  assert.equal(t6.error.message, "kaboom");
  assert.equal(t6.output.logs.length, 1);
  assert.equal(t6.output.logs[0].text, "before-throw 16");
  assert.deepEqual(t6.output.displays, [{ step: 1 }]);

  const t7 = await evaluator.evaluate(`({ kept, counter, doomedType: typeof doomed })`);
  assert.equal(t7.ok, true);
  assert.deepEqual(t7.output.value, {
    kept: "still-here",
    counter: 16,
    doomedType: "undefined",
  });

  // Reset clears lexical scope completely
  evaluator.reset();
  const t8 = await evaluator.evaluate(`typeof kept`);
  assert.equal(t8.ok, true);
  assert.equal(t8.output.value, "undefined");
});

test("rewriteScriptForReturn handles tricky JS syntax cleanly", async () => {
  const evaluator = createStatefulEvaluator();

  // Regex containing semicolons and slashes inside character class
  let res = await evaluator.evaluate(`
    const re = /[;/]+/g;
    "a;b/c".replace(re, "-") // trailing comment
  `);
  assert.equal(res.ok, true);
  assert.equal(res.output.value, "a-b-c");

  // Division operators (not regex)
  res = await evaluator.evaluate(`
    const num = 100;
    num / 5 / 2;
  `);
  assert.equal(res.ok, true);
  assert.equal(res.output.value, 10);

  // Template literal with nested braces and semicolons
  res = await evaluator.evaluate(`
    const who = "bridge";
    \`hello \${(() => { const up = who.toUpperCase(); return up; })()}!\`
  `);
  assert.equal(res.ok, true);
  assert.equal(res.output.value, "hello BRIDGE!");

  // Multiline continuation with + must NOT split `+ 20` off from `const sum = 10`
  res = await evaluator.evaluate(`
    const sum = 10
      + 20
      + 30
    sum
  `);
  assert.equal(res.ok, true);
  assert.equal(res.output.value, 60);

  // Control flow block ending without expression returns undefined
  res = await evaluator.evaluate(`
    let acc = 0;
    for (let i = 1; i <= 4; i++) {
      acc += i;
    }
  `);
  assert.equal(res.ok, true);
  assert.equal(res.output.value, undefined);

  res = await evaluator.evaluate("acc");
  assert.equal(res.ok, true);
  assert.equal(res.output.value, 10);

  // Syntax error surfaces cleanly without wrapping failure
  assert.equal(typeof rewriteScriptForReturn("const = ;"), "string");
  res = await evaluator.evaluate("const = ;");
  assert.equal(res.ok, false);
  assert.equal(res.error.name, "SyntaxError");
  assert.equal(res.error.code, "syntax_error");
});

test("console, display, and nodeRepl.write capture all outputs cleanly", async () => {
  const evaluator = createStatefulEvaluator();
  const res = await evaluator.evaluate(`
    console.log("alpha", 1);
    console.warn("careful");
    console.error("bad", { code: 500 });
    display("hello display");
    nodeRepl.write({ structured: true });
    "final-value"
  `);

  assert.equal(res.ok, true);
  assert.equal(res.output.value, "final-value");
  assert.deepEqual(
    res.output.logs.map((l) => [l.level, l.text]),
    [
      ["log", "alpha 1"],
      ["warn", "careful"],
      ["error", 'bad {"code":500}'],
    ],
  );
  assert.deepEqual(res.output.displays, ["hello display", { structured: true }]);
});

// ---------------------------------------------------------------------------
// 4. Browser Runtime API: multi-step AX batching, locator chaining, CUA, CDP
// ---------------------------------------------------------------------------

test("createBrowserRuntime supports full browser, tabs, AX batching, locator chaining, CUA, and CDP APIs", async () => {
  const calls = [];
  const samplePng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

  const executeCommand = async (command, params) => {
    calls.push({ command, params });
    switch (command) {
      case KERNEL_COMMANDS.BROWSER_STATUS:
        return { connected: true, extensionVersion: "0.12.0" };
      case KERNEL_COMMANDS.TABS_LIST:
        return [
          { id: 10, active: false, title: "Docs", url: "https://docs.example.com" },
          { id: 11, active: true, title: "App", url: "https://app.example.com" },
        ];
      case KERNEL_COMMANDS.TABS_CREATE:
        return { id: 12, active: params.active, url: params.url };
      case KERNEL_COMMANDS.TABS_GET:
        return { id: params.tabId, title: "App", url: "https://app.example.com" };
      case KERNEL_COMMANDS.AX_GET:
        return {
          tabId: params.tabId,
          title: "App",
          url: "https://app.example.com",
          state: params.content !== "screenshot" ? 'Browser tab: 11\n[1] textbox "Search"\n[2] button "Go"' : undefined,
          data: params.content !== "axState" ? samplePng : undefined,
          mimeType: params.content !== "axState" ? "image/png" : undefined,
        };
      case KERNEL_COMMANDS.TAB_SCREENSHOT:
        return { tabId: params.tabId, data: samplePng, mimeType: "image/png" };
      case KERNEL_COMMANDS.LOCATOR_QUERY:
        if (params.op === "count") return 3;
        if (params.op === "textContent") return "Submit";
        if (params.op === "isVisible") return true;
        return { ok: true, op: params.op };
      default:
        return { ok: true, command };
    }
  };

  const session = createKernelSession({ executeCommand, defaultTabId: 11 });

  // Multi-step AX batching + write() emitting state & image
  const axBatch = await session.execute(`
    const status = await browser.status();
    const active = await browser.activeTab();
    const opened = await browser.open("https://new.example.com", { active: true });
    await tab.ax.click(1, { mouseButton: "left", clickCount: 1, confirmed: true });
    await tab.ax.setValue(1, "query text");
    await tab.ax.typeText(1, " more");
    await tab.ax.paste(1, " pasted", { format: "text" });
    await tab.ax.pressKey(1, "Return", { duration: 20 });
    await tab.ax.scroll(1, "down", 2);
    await tab.ax.drag(1, [200, 300]);
    await tab.ax.selectText(1, "query", { selection_type: "text" });
    await tab.ax.performSecondaryAction(2, "Expand");
    const axResult = await tab.ax.write("both", { disableDiffing: true, fullPage: true });
    await tab.writeScreenshot({ format: "png", label: "after-submit" });
    await tab.waitForTimeout(1);
    return { statusConnected: status.connected, activeId: active.id, openedId: opened.id, hasState: Boolean(axResult.state) };
  `);

  assert.equal(axBatch.ok, true, axBatch.error?.message);
  assert.deepEqual(axBatch.output.value, {
    statusConnected: true,
    activeId: 11,
    openedId: 12,
    hasState: true,
  });
  assert.equal(axBatch.output.displays.length, 1);
  assert.match(axBatch.output.displays[0], /\[1\] textbox "Search"/);
  assert.equal(axBatch.output.images.length, 2);
  assert.equal(axBatch.output.images[0].mimeType, "image/png");
  assert.equal(axBatch.output.images[1].label, "after-submit");

  // Verify AX command payloads
  const axGetCall = calls.find((c) => c.command === "ax.get");
  assert.deepEqual(axGetCall.params, {
    tabId: 11,
    content: "axStateAndScreenshot",
    disableDiffing: true,
    fullPage: true,
  });

  const axActionKinds = calls
    .filter((c) => c.command === "ax.action")
    .map((c) => c.params.action.kind);
  assert.deepEqual(axActionKinds, [
    "click",
    "set_value",
    "type_text",
    "paste",
    "press_key",
    "scroll",
    "drag",
    "select_text",
    "perform_secondary_action",
  ]);

  // Locator chaining, actions, queries, CUA, CDP, and TabHandle methods
  calls.length = 0;
  const locAndCua = await session.execute(`
    const btn = tab.locator("form.search").locator("button").nth(1).first().last();
    await btn.click({ force: true });
    await btn.dblclick();
    await btn.fill("abc");
    await btn.press("Enter");
    await btn.pressSequentially("xyz", { delayMs: 10 });
    await btn.selectOption("opt1");
    await btn.setChecked(true);
    await btn.waitFor("visible");
    const count = await btn.count();
    const text = await btn.textContent();
    await btn.innerText();
    await btn.allTextContents();
    await btn.getAttribute("data-id");
    const visible = await btn.isVisible();
    await btn.isEnabled();
    await btn.evaluate((el, suffix) => el.textContent + suffix, "!");
    await btn.domSnapshot();
    await btn.screenshot();

    await tab.cua.click(10, 20);
    await tab.cua.doubleClick(30, 40);
    await tab.cua.move(50, 60);
    await tab.cua.drag([[10, 10], [80, 90]]);
    await tab.cua.scroll(50, 60, 0, 120);
    await tab.cua.type("hello");
    await tab.cua.keypress(["Control", "a"]);

    await tab.cdp.call("Runtime.evaluate", { expression: "1+1" });
    await tab.evaluate((x) => x * 2, 21);
    await tab.navigate("https://done.example.com");
    await tab.back();
    await tab.forward();
    await tab.reload();
    await tab.waitForLoadState("load");
    await tab.markDeliverable();
    await tab.markHandoff();
    await browser.endTurn({ deliverableTabIds: [tab.id] });

    return { selector: btn.selector, count, text, visible };
  `);

  assert.equal(locAndCua.ok, true, locAndCua.error?.message);
  assert.deepEqual(locAndCua.output.value, {
    selector: "form.search >> button >> nth=1 >> first >> last",
    count: 3,
    text: "Submit",
    visible: true,
  });

  const evalCall = calls.find((c) => c.command === "tab.evaluate");
  assert.equal(evalCall.params.isFunction, true);
  assert.match(evalCall.params.expression, /\(x\) => x \* 2/);
  assert.equal(evalCall.params.arg, 21);

  const locEvalCall = calls.find((c) => c.command === "locator.query" && c.params.op === "evaluate");
  assert.equal(locEvalCall.params.isFunction, true);
  assert.equal(locEvalCall.params.arg, "!");

  const dblCuaCall = calls.find((c) => c.command === "cua.click" && c.params.clickCount === 2);
  assert.deepEqual(dblCuaCall.params, { tabId: 11, x: 30, y: 40, clickCount: 2 });

  const cdpCall = calls.find((c) => c.command === "cdp.call");
  assert.deepEqual(cdpCall.params, {
    tabId: 11,
    method: "Runtime.evaluate",
    params: { expression: "1+1" },
  });
});

test("createBrowserRuntime standalone validates invalid inputs and supports tabs namespace", async () => {
  const seen = [];
  const runtime = createBrowserRuntime({
    executeCommand: async (command, params) => {
      seen.push([command, params]);
      if (command === "tabs.create") return { id: 99, url: params.url };
      return { ok: true };
    },
    defaultTabId: null,
  });

  assert.equal(runtime.tab, null);
  await runtime.tabs.list();
  await runtime.tabs.get(5);
  await runtime.tabs.open("https://example.com");
  await runtime.tabs.activate(5);
  await runtime.tabs.close(5);

  assert.deepEqual(seen, [
    ["tabs.list", {}],
    ["tabs.get", { tabId: 5 }],
    ["tabs.create", { url: "https://example.com", active: false }],
    ["tabs.activate", { tabId: 5 }],
    ["tabs.close", { tabId: 5 }],
  ]);

  assert.throws(() => runtime.browser.tab("bad"), TypeError);
  assert.throws(() => runtime.browser.tab(1).ax.get("invalid"), RangeError);
  assert.throws(() => runtime.browser.tab(1).locator(""), TypeError);
});

// ---------------------------------------------------------------------------
// 5. Full 3-layer MV3 architecture: Offscreen -> Host -> Sandbox -> Worker
// ---------------------------------------------------------------------------

test("3-layer MV3 harness persists scope state, bridges cab:kernel-command, and isolates scopes", async () => {
  const harness = createThreeLayerHarness({
    commandHandler: async ({ scopeId, requestMeta, command, params }) => {
      if (command === "browser.status") {
        return { connected: true, scopeId, traceId: requestMeta?.traceId };
      }
      if (command === "ax.get") {
        return {
          tabId: params.tabId,
          title: "Checkout",
          url: "https://shop.example.com",
          state: '[1] button "Pay Now"',
          data: "iVBORw0KGgoAAA==",
          mimeType: "image/png",
        };
      }
      if (command === "ax.action") {
        if (params.action?.element_index === 999) {
          throw createCodedError("ax_target_not_found", "Element [999] not found");
        }
        return { clicked: true, elementIndex: params.action?.element_index };
      }
      return { ok: true };
    },
  });

  try {
    // Turn 1 on scope-a: declare variables, call browser APIs, emit logs/displays/images
    const r1 = await harness.sendToOffscreen({
      type: KERNEL_MESSAGE_TYPES.EXECUTE,
      id: "exec-a-1",
      scopeId: "scope-a",
      requestMeta: { tabId: 7, traceId: "tr_1" },
      script: `
        const savedTab = tab;
        let stepCount = 1;
        console.log("starting turn 1");
        const st = await browser.status();
        await savedTab.ax.click(1);
        await savedTab.ax.write("both");
        return { st, stepCount, tabId: savedTab.id };
      `,
    });

    assert.equal(isKernelResponse(r1), true);
    assert.equal(r1.ok, true, r1.error?.message);
    assert.deepEqual(r1.output.value, {
      st: { connected: true, scopeId: "scope-a", traceId: "tr_1" },
      stepCount: 1,
      tabId: 7,
    });
    assert.equal(r1.output.logs[0].text, "starting turn 1");
    assert.deepEqual(r1.output.displays, ['[1] button "Pay Now"']);
    assert.equal(r1.output.images.length, 1);
    assert.equal(r1.output.images[0].mimeType, "image/png");

    // Turn 2 on scope-a: lexical state persists AND new requestMeta.tabId updates `tab`
    // AND coded errors propagate across Worker <-> Host <-> ServiceWorker!
    const r2 = await harness.sendToOffscreen({
      type: KERNEL_MESSAGE_TYPES.EXECUTE,
      id: "exec-a-2",
      scopeId: "scope-a",
      requestMeta: { tabId: 9, traceId: "tr_2" },
      script: `
        stepCount += 1;
        let caughtCode = null;
        try {
          await tab.ax.click(999);
        } catch (err) {
          caughtCode = err.code;
        }
        return { stepCount, savedTabId: savedTab.id, currentTabId: tab.id, caughtCode };
      `,
    });

    assert.equal(r2.ok, true, r2.error?.message);
    assert.deepEqual(r2.output.value, {
      stepCount: 2,
      savedTabId: 7,
      currentTabId: 9,
      caughtCode: "ax_target_not_found",
    });

    // Separate scope-b does NOT see scope-a's variables
    const rB = await harness.sendToOffscreen({
      type: KERNEL_MESSAGE_TYPES.EXECUTE,
      id: "exec-b-1",
      scopeId: "scope-b",
      requestMeta: {},
      script: `({ hasStepCount: typeof stepCount !== "undefined", tabIsNull: tab === null })`,
    });

    assert.equal(rB.ok, true);
    assert.deepEqual(rB.output.value, { hasStepCount: false, tabIsNull: true });
    assert.equal(harness.manager.getScopeCount(), 2);

    // Non-kernel runtime messages are ignored (return undefined from sendToOffscreen)
    const ignored = await harness.sendToOffscreen({ type: "timezone.get" });
    assert.equal(ignored, undefined);
  } finally {
    harness.dispose();
  }
});

test("sandbox falls back to data URL Worker on both sync and async Blob failures, and recovers from worker crash", async () => {
  // Sync Blob failure
  const syncHarness = createThreeLayerHarness({ failBlob: true });
  try {
    const res = await syncHarness.sendToOffscreen({
      type: KERNEL_MESSAGE_TYPES.EXECUTE,
      id: "data-url-sync",
      scopeId: "scope-data-sync",
      script: `const x = 21; x * 2`,
    });
    assert.equal(res.ok, true, res.error?.message);
    assert.equal(res.output.value, 42);
    assert.ok(
      syncHarness.createdWorkers.some((w) => w.url.startsWith("data:text/javascript;charset=utf-8,")),
      "expected fallback to data URL Worker on sync Blob error",
    );
  } finally {
    syncHarness.dispose();
  }

  // Async Blob onerror failure + mid-execution crash recovery
  const asyncHarness = createThreeLayerHarness({
    failBlobAsync: true,
    commandHandler: async ({ command }) => {
      if (command === "browser.status") {
        // Trigger an unexpected Worker crash mid-flight
        const activeWorker = asyncHarness.createdWorkers.at(-1);
        queueMicrotask(() => activeWorker?.onerror?.({ message: "Out of memory" }));
        await new Promise(() => {});
      }
      return { ok: true };
    },
  });
  try {
    const res = await asyncHarness.sendToOffscreen({
      type: KERNEL_MESSAGE_TYPES.EXECUTE,
      id: "data-url-async",
      scopeId: "scope-data-async",
      script: `const v = 5; v + 3`,
    });
    assert.equal(res.ok, true, res.error?.message);
    assert.equal(res.output.value, 8);
    assert.ok(
      asyncHarness.createdWorkers.some((w) => w.url.startsWith("data:text/javascript;charset=utf-8,")),
      "expected fallback to data URL Worker on async Blob error",
    );

    const crashed = await asyncHarness.sendToOffscreen({
      type: KERNEL_MESSAGE_TYPES.EXECUTE,
      id: "crash-1",
      scopeId: "scope-data-async",
      script: `
        display("before-crash");
        await browser.status();
      `,
    });
    assert.equal(crashed.ok, false);
    assert.equal(crashed.error.code, "worker_crash");
    assert.equal(crashed.resetRequired, true);
    assert.deepEqual(crashed.output.displays, ["before-crash"]);

    // Subsequent turn recreates cleanly
    const recovered = await asyncHarness.sendToOffscreen({
      type: KERNEL_MESSAGE_TYPES.EXECUTE,
      id: "recover-1",
      scopeId: "scope-data-async",
      script: `({ vType: typeof v, recovered: true })`,
    });
    assert.equal(recovered.ok, true);
    assert.deepEqual(recovered.output.value, { vType: "undefined", recovered: true });
  } finally {
    asyncHarness.dispose();
  }
});

test("offscreen serializes concurrent executions per scopeId and enforces timeout with resetRequired", async () => {
  const executionOrder = [];
  const harness = createThreeLayerHarness({
    commandHandler: async ({ command, params }) => {
      if (command === "cdp.call" && params.method === "Test.delay") {
        executionOrder.push(`start:${params.params.label}`);
        await new Promise((r) => setTimeout(r, params.params.ms));
        executionOrder.push(`end:${params.params.label}`);
        return { label: params.params.label };
      }
      return { ok: true };
    },
  });

  try {
    // Launch two executions concurrently on the SAME scopeId
    const p1 = harness.sendToOffscreen({
      type: KERNEL_MESSAGE_TYPES.EXECUTE,
      id: "serial-1",
      scopeId: "scope-serial",
      requestMeta: { tabId: 1 },
      script: `
        let seq = 1;
        await tab.cdp.call("Test.delay", { label: "first", ms: 40 });
        seq
      `,
    });
    const p2 = harness.sendToOffscreen({
      type: KERNEL_MESSAGE_TYPES.EXECUTE,
      id: "serial-2",
      scopeId: "scope-serial",
      requestMeta: { tabId: 1 },
      script: `
        seq += 1;
        await tab.cdp.call("Test.delay", { label: "second", ms: 10 });
        seq
      `,
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, true);
    assert.equal(r1.output.value, 1);
    assert.equal(r2.ok, true);
    assert.equal(r2.output.value, 2);
    assert.deepEqual(executionOrder, ["start:first", "end:first", "start:second", "end:second"]);

    // Timeout enforcement kills worker, preserves prior logs/displays/images, sets resetRequired: true
    const timedOut = await harness.sendToOffscreen({
      type: KERNEL_MESSAGE_TYPES.EXECUTE,
      id: "timeout-1",
      scopeId: "scope-serial",
      requestMeta: { tabId: 1, timeoutMs: 40 },
      script: `
        console.log("about-to-hang");
        display({ partial: true });
        nodeRepl.writeImage("iVBORw0KGgoAAA==");
        await new Promise(() => {});
      `,
    });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.error.code, "kernel_timeout");
    assert.equal(timedOut.resetRequired, true);
    assert.equal(timedOut.output.logs[0]?.text, "about-to-hang");
    assert.deepEqual(timedOut.output.displays, [{ partial: true }]);
    assert.equal(timedOut.output.images[0]?.mimeType, "image/png");

    // Next execution after timeout starts fresh with clean lexical scope
    const afterTimeout = await harness.sendToOffscreen({
      type: KERNEL_MESSAGE_TYPES.EXECUTE,
      id: "after-timeout",
      scopeId: "scope-serial",
      script: `typeof seq`,
    });
    assert.equal(afterTimeout.ok, true);
    assert.equal(afterTimeout.output.value, "undefined");
  } finally {
    harness.dispose();
  }
});

test("offscreen cancel and reset dispose iframes/workers cleanly and return resetRequired", async () => {
  let releaseCommand = null;
  const commandStarted = new Promise((resolve) => {
    releaseCommand = resolve;
  });

  const harness = createThreeLayerHarness({
    commandHandler: async ({ command }) => {
      if (command === "browser.status") {
        releaseCommand();
        await new Promise(() => {}); // Never resolves until cancelled
      }
      return { ok: true };
    },
  });

  try {
    // Seed state in scope-cancel
    const seed = await harness.sendToOffscreen({
      type: KERNEL_MESSAGE_TYPES.EXECUTE,
      id: "seed-1",
      scopeId: "scope-cancel",
      script: `const secret = "alive"; secret`,
    });
    assert.equal(seed.ok, true);
    assert.equal(seed.output.value, "alive");

    // Start a long-running execution + queue a second execution behind it
    const activePromise = harness.sendToOffscreen({
      type: KERNEL_MESSAGE_TYPES.EXECUTE,
      id: "hang-1",
      scopeId: "scope-cancel",
      script: `
        console.log("before-cancel");
        await browser.status();
      `,
    });
    const queuedPromise = harness.sendToOffscreen({
      type: KERNEL_MESSAGE_TYPES.EXECUTE,
      id: "queued-2",
      scopeId: "scope-cancel",
      script: `"never-runs"`,
    });

    await commandStarted;

    // Issue cancel while active execution is blocked on browser.status()
    const cancelRes = await harness.sendToOffscreen({
      type: KERNEL_MESSAGE_TYPES.CANCEL,
      id: "cancel-1",
      scopeId: "scope-cancel",
    });
    const [activeRes, queuedRes] = await Promise.all([activePromise, queuedPromise]);

    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.resetRequired, true);
    assert.equal(activeRes.ok, false);
    assert.equal(activeRes.error.code, "kernel_cancelled");
    assert.equal(activeRes.resetRequired, true);
    assert.equal(activeRes.output.logs[0]?.text, "before-cancel");
    assert.equal(queuedRes.ok, false);
    assert.equal(queuedRes.error.code, "kernel_cancelled");
    assert.equal(queuedRes.resetRequired, true);
    assert.equal(harness.manager.hasScope("scope-cancel"), false);
    assert.equal(harness.createdWorkers.every((w) => w.terminated), true);

    // After cancel, scope recreates fresh without prior `secret`
    const freshRes = await harness.sendToOffscreen({
      type: KERNEL_MESSAGE_TYPES.EXECUTE,
      id: "fresh-1",
      scopeId: "scope-cancel",
      script: `const fresh = 7; ({ secretType: typeof secret, fresh })`,
    });
    assert.equal(freshRes.ok, true);
    assert.deepEqual(freshRes.output.value, { secretType: "undefined", fresh: 7 });

    // Explicit reset clears scope cleanly
    const resetRes = await harness.sendToOffscreen({
      type: KERNEL_MESSAGE_TYPES.RESET,
      id: "reset-1",
      scopeId: "scope-cancel",
    });
    assert.equal(resetRes.ok, true);
    assert.equal(resetRes.resetRequired, false);
    assert.equal(harness.manager.hasScope("scope-cancel"), false);

    const postReset = await harness.sendToOffscreen({
      type: KERNEL_MESSAGE_TYPES.EXECUTE,
      id: "post-reset-1",
      scopeId: "scope-cancel",
      script: `typeof fresh`,
    });
    assert.equal(postReset.ok, true);
    assert.equal(postReset.output.value, "undefined");
  } finally {
    harness.dispose();
  }
});

test("buildWorkerSource generates valid standalone JavaScript syntax and handles circular values & primitive throws", async () => {
  const source = buildWorkerSource();
  assert.equal(typeof source, "string");
  assert.ok(source.length > 1000);
  // Compile check via Function constructor (no execution)
  assert.doesNotThrow(() => new Function("self", source));

  const evaluator = createStatefulEvaluator();
  const circularRes = await evaluator.evaluate(`
    const c = { ok: true };
    c.self = c;
    display(c);
    c
  `);
  assert.equal(circularRes.ok, true);
  assert.deepEqual(circularRes.output.value, { ok: true, self: "[Circular]" });
  assert.deepEqual(circularRes.output.displays, [{ ok: true, self: "[Circular]" }]);

  const primitiveThrow = await evaluator.evaluate(`throw "plain string error";`);
  assert.equal(primitiveThrow.ok, false);
  assert.equal(primitiveThrow.error.message, "plain string error");
  assert.equal(primitiveThrow.error.code, "runtime_error");
});
