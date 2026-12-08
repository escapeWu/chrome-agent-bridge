import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { KERNEL_COMMAND_TYPE, KERNEL_MESSAGE_TYPES } from "../extension/kernel/protocol.js";
import { createKernelSession } from "../extension/kernel/repl-runtime.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
globalThis.crypto ??= webcrypto;

function event() {
  return {
    listeners: [],
    get listener() {
      return this.listeners[this.listeners.length - 1] ?? null;
    },
    addListener(fn) {
      this.listeners.push(fn);
    },
    removeListener(fn) {
      const idx = this.listeners.indexOf(fn);
      if (idx >= 0) this.listeners.splice(idx, 1);
    },
    emit(...args) {
      let ret;
      for (const fn of [...this.listeners]) {
        ret = fn(...args);
      }
      return ret;
    },
  };
}

async function flush(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function defaultAxNodes() {
  return [
    { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["btn1", "input1", "submit1", "details1"] },
    {
      nodeId: "btn1",
      parentId: "root",
      backendDOMNodeId: 101,
      role: { value: "button" },
      name: { value: "1 minute" },
      properties: [{ name: "expanded", value: { value: false } }],
      childIds: [],
    },
    {
      nodeId: "input1",
      parentId: "root",
      backendDOMNodeId: 102,
      role: { value: "textbox" },
      name: { value: "Password" },
      value: { value: "" },
      properties: [{ name: "editable", value: { value: "plaintext" } }],
      childIds: [],
    },
    {
      nodeId: "submit1",
      parentId: "root",
      backendDOMNodeId: 103,
      role: { value: "button" },
      name: { value: "Submit Order" },
      properties: [],
      childIds: [],
    },
    {
      nodeId: "details1",
      parentId: "root",
      backendDOMNodeId: 104,
      role: { value: "button" },
      name: { value: "More Info" },
      properties: [{ name: "expanded", value: { value: false } }],
      childIds: [],
    },
  ];
}

function chromeHarness({
  axNodes = defaultAxNodes,
  withOffscreen = false,
  screenshotData = "/9j/fakejpegbase64",
} = {}) {
  const nativeMessages = [];
  const debuggerCalls = [];
  const tabMessages = [];
  const offscreenDocs = [];
  const activatedTabs = [];
  const nativeMessage = event();
  const runtimeMessage = event();
  const debuggerEvent = event();
  const debuggerDetach = event();
  const tabRemoved = event();
  const tabActivated = event();
  const tabCreated = event();
  const tabUpdated = event();
  const windowsFocusChanged = event();
  const windowsRemoved = event();

  const responseWaiters = new Map();
  const port = {
    onMessage: nativeMessage,
    onDisconnect: event(),
    postMessage(message) {
      nativeMessages.push(message);
      if (typeof message?.id === "string" && responseWaiters.has(message.id)) {
        const resolve = responseWaiters.get(message.id);
        responseWaiters.delete(message.id);
        resolve(message);
      }
    },
  };

  const tabStore = new Map([
    [42, { id: 42, windowId: 7, active: false, title: "Menu", url: "https://example.com/menu" }],
  ]);

  let nextEvalObjId = 1;
  const resolvedObjects = new Map();
  let offscreenSessions = new Map();

  function createOffscreenHandler() {
    return async (msg) => {
      if (msg?.type === KERNEL_MESSAGE_TYPES.RESET || msg?.type === KERNEL_MESSAGE_TYPES.CANCEL) {
        offscreenSessions.delete(msg.scopeId);
        return {
          id: msg.id,
          ok: true,
          output: { logs: [], displays: [], images: [], value: { reset: true, scopeId: msg.scopeId } },
          resetRequired: msg.type === KERNEL_MESSAGE_TYPES.CANCEL,
        };
      }
      if (msg?.type === KERNEL_MESSAGE_TYPES.EXECUTE) {
        let entry = offscreenSessions.get(msg.scopeId);
        if (!entry) {
          entry = { activeMeta: {}, session: null };
          entry.session = createKernelSession({
            executeCommand: (command, params) =>
              new Promise((resolve, reject) => {
                runtimeMessage.emit(
                  {
                    type: KERNEL_COMMAND_TYPE,
                    scopeId: msg.scopeId,
                    requestMeta: entry.activeMeta,
                    command,
                    params,
                  },
                  { id: chrome.runtime.id },
                  (resp) => {
                    if (resp?.ok) resolve(resp.result);
                    else {
                      const err = new Error(resp?.error?.message || "command failed");
                      err.code = resp?.error?.code || "command_error";
                      if (resp?.error?.details) err.details = resp.error.details;
                      reject(err);
                    }
                  },
                );
              }),
          });
          offscreenSessions.set(msg.scopeId, entry);
        }
        entry.activeMeta = msg.requestMeta || {};
        const res = await entry.session.execute(msg.script, msg.requestMeta || {});
        return {
          id: msg.id,
          ok: res.ok,
          output: res.output,
          ...(res.error ? { error: res.error } : {}),
        };
      }
      return undefined;
    };
  }

  const offscreenHandler = createOffscreenHandler();
  const offscreenSendLog = [];

  const chrome = {
    runtime: {
      id: "hkedmoboloodflgcaidimhddljdnndcd",
      connectNative: () => port,
      getManifest: () => ({ version: "0.12.0" }),
      getURL: (p) => `chrome-extension://hkedmoboloodflgcaidimhddljdnndcd/${p}`,
      getContexts: async () => offscreenDocs.map((doc) => ({ documentUrl: chrome.runtime.getURL(doc.url) })),
      onInstalled: event(),
      onStartup: event(),
      onMessage: runtimeMessage,
      ...(withOffscreen
        ? {
            sendMessage: async (msg) => {
              offscreenSendLog.push(msg);
              return offscreenHandler(msg);
            },
          }
        : {}),
    },
    ...(withOffscreen
      ? {
          offscreen: {
            createDocument: async (spec) => {
              offscreenDocs.push(spec);
            },
          },
        }
      : {}),
    action: { onClicked: event() },
    windows: {
      update: async () => ({}),
      get: async (id) => ({ id, type: "normal", state: "normal", focused: true }),
      getLastFocused: async () => ({ id: 7, focused: true }),
      onFocusChanged: windowsFocusChanged,
      onRemoved: windowsRemoved,
    },
    tabs: {
      get: async (tabId) => {
        const tab = tabStore.get(tabId);
        if (!tab) throw new Error(`No tab ${tabId}`);
        return { ...tab };
      },
      query: async () => [...tabStore.values()],
      update: async (tabId, props) => {
        const current = tabStore.get(tabId);
        if (!current) throw new Error(`No tab ${tabId}`);
        if (props.active) activatedTabs.push(tabId);
        const updated = { ...current, ...props };
        tabStore.set(tabId, updated);
        return updated;
      },
      create: async (props) => {
        const id = 100 + tabStore.size;
        const created = { id, windowId: 7, active: Boolean(props.active), title: "New", url: props.url || "about:blank" };
        tabStore.set(id, created);
        return created;
      },
      remove: async (tabId) => {
        tabStore.delete(tabId);
      },
      sendMessage: async (tabId, msg) => {
        tabMessages.push({ tabId, msg });
        if (msg?.type === "CONTENT_PING") return { ok: true };
        return { ok: true };
      },
      onCreated: tabCreated,
      onUpdated: tabUpdated,
      onRemoved: tabRemoved,
      onActivated: tabActivated,
    },
    scripting: {
      executeScript: async () => [{ result: null }],
    },
    debugger: {
      attach: async (target, version) => {
        debuggerCalls.push(["attach", target, version]);
      },
      detach: async (target) => {
        debuggerCalls.push(["detach", target]);
      },
      sendCommand: async (target, method, params = {}) => {
        debuggerCalls.push(["command", target, method, params]);
        if (method === "Page.getFrameTree") {
          const tab = tabStore.get(target.tabId);
          return {
            frameTree: {
              frame: { id: "MAIN_FRAME", loaderId: "LOADER_1", url: tab?.url || "https://example.com/" },
              childFrames: [],
            },
          };
        }
        if (method === "DOMSnapshot.captureSnapshot") {
          return { documents: [], strings: [] };
        }
        if (method === "Accessibility.getFullAXTree") {
          const nodes = typeof axNodes === "function" ? axNodes() : axNodes;
          return { nodes };
        }
        if (method === "Page.getLayoutMetrics") {
          return {
            cssLayoutViewport: { clientWidth: 1280, clientHeight: 720 },
            cssContentSize: { width: 1280, height: 1800 },
          };
        }
        if (method === "Page.startScreencast") {
          // Immediately deliver one screencast frame so fast-path succeeds.
          queueMicrotask(() => {
            debuggerEvent.emit(
              { tabId: target.tabId },
              "Page.screencastFrame",
              { data: screenshotData, sessionId: 99 },
            );
          });
          return {};
        }
        if (method === "Page.captureScreenshot") {
          return { data: screenshotData };
        }
        if (method === "DOM.getContentQuads") {
          const y = params.backendNodeId === 103 ? 180 : 60;
          return { quads: [[100, y, 200, y, 200, y + 30, 100, y + 30]] };
        }
        if (method === "DOM.resolveNode") {
          const objectId = `obj_${nextEvalObjId++}`;
          resolvedObjects.set(objectId, params.backendNodeId);
          return { object: { objectId } };
        }
        if (method === "Runtime.callFunctionOn") {
          const backendNodeId = resolvedObjects.get(params.objectId);
          const fnSrc = String(params.functionDeclaration || "");
          if (fnSrc.includes("isSubmit")) {
            return {
              result: {
                value: {
                  tag: "button",
                  isOption: false,
                  isSubmit: backendNodeId === 103,
                  hitOk: true,
                  obscuredBy: null,
                },
              },
            };
          }
          if (fnSrc.includes("needsCdpInsert")) {
            const val = params.arguments?.[0]?.value ?? "";
            return { result: { value: { ok: true, method: "native_setter", value: String(val) } } };
          }
          if (fnSrc.includes("wantExpand")) {
            return { result: { value: { handled: true, alreadyInState: false } } };
          }
          return { result: { value: { ok: true } } };
        }
        if (method === "Page.createIsolatedWorld") {
          return { executionContextId: 77 };
        }
        if (method === "Runtime.evaluate") {
          if (params.expression === "Number(window.devicePixelRatio) || 1") {
            return { result: { value: 2 } };
          }
          if (params.expression === "document.readyState") {
            return { result: { value: "complete" } };
          }
          if (String(params.expression).includes('"op":"count"')) {
            return { result: { value: { ok: true, count: 3 } } };
          }
          if (String(params.expression).includes("document.title")) {
            return { result: { value: "Menu" } };
          }
          return { result: { value: "eval-ok" } };
        }
        return {};
      },
      onEvent: debuggerEvent,
      onDetach: debuggerDetach,
    },
  };

  return {
    chrome,
    debuggerCalls,
    tabMessages,
    offscreenDocs,
    offscreenSendLog,
    activatedTabs,
    nativeMessage,
    nativeMessages,
    responseWaiters,
    runtimeMessage,
    debuggerEvent,
    debuggerDetach,
    tabRemoved,
    port,
    tabStore,
  };
}

async function request(harness, id, method, params, timeoutMs = 5_000) {
  const responsePromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      harness.responseWaiters.delete(id);
      reject(new Error(`Timed out waiting for response to ${method} (${id})`));
    }, timeoutMs);
    harness.responseWaiters.set(id, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
  });
  harness.nativeMessage.emit({ type: "request", id, method, params }, harness.port);
  return responsePromise;
}

async function loadHarness(options) {
  const harness = chromeHarness(options);
  const previousChrome = globalThis.chrome;
  globalThis.chrome = harness.chrome;
  await import(`${pathToFileURL(path.join(root, "extension/service-worker.js"))}?page=${crypto.randomUUID()}`);
  return {
    harness,
    restore: () => {
      globalThis.chrome = previousChrome;
    },
  };
}

test("deprecated legacy page.* methods are removed and password inputs are not artificially blocked", async () => {
  const source = await readFile(path.join(root, "extension/service-worker.js"), "utf8");
  for (const forbidden of [
    "snapshotPage",
    "prepareActionTarget",
    "inspectPreparedTarget",
    "performPreparedDomAction",
    "cleanupPreparedTarget",
    "snapshotTab",
    "actionLocator",
    "withPageDebugger",
    "keyDescriptor",
    "pageAction",
    "pageSnapshotsByTabId",
    "pageActionChains",
    "password_field_rejected",
  ]) {
    assert.equal(source.includes(forbidden), false, `legacy symbol ${forbidden} still present`);
  }

  const { harness, restore } = await loadHarness();
  try {
    for (const oldMethod of ["page.snapshot", "page.screenshot", "page.click", "page.fill", "page.act"]) {
      const res = await request(harness, `old-${oldMethod}`, oldMethod, { tabId: 42 });
      assert.equal(res.ok, false);
      assert.equal(res.error.code, "method_not_found");
    }
  } finally {
    restore();
  }
});

test("ax.state uses persistent CDP, computes incremental AX diffs, captures background screenshots without focus steal, and detaches on turn.end", async () => {
  let buttonLabel = "1 minute";
  const { harness, restore } = await loadHarness({
    axNodes: () => {
      const nodes = defaultAxNodes();
      nodes[1].name = { value: buttonLabel };
      return nodes;
    },
  });
  try {
    const first = await request(harness, "ax-1", "ax.state", { tabId: 42, content: "both", scopeId: "turn-a" });
    assert.equal(first.ok, true);
    assert.equal(first.result.isDiff, false);
    assert.match(first.result.state, /\[1\] button "1 minute"/);
    assert.match(first.result.state, /\[2\] textbox "Password"/);
    assert.equal(first.result.data, "/9j/fakejpegbase64");
    assert.equal(first.result.mimeType, "image/jpeg");
    // Background screenshot must NOT activate the tab or steal focus.
    assert.deepEqual(harness.activatedTabs, []);
    assert.equal(harness.debuggerCalls.filter((c) => c[0] === "attach").length, 1);

    // Second capture without changes returns compact no-change diff and reuses the persistent attachment.
    const second = await request(harness, "ax-2", "ax.state", { tabId: 42, content: "state", scopeId: "turn-a" });
    assert.equal(second.ok, true);
    assert.equal(second.result.isDiff, true);
    assert.match(second.result.state, /There has been no change/);
    assert.equal(harness.debuggerCalls.filter((c) => c[0] === "attach").length, 1);

    // disableDiffing forces a full AX tree render.
    buttonLabel = "15 minutes";
    const full = await request(harness, "ax-3", "ax.state", {
      tabId: 42,
      content: "state",
      disableDiffing: true,
      scopeId: "turn-a",
    });
    assert.equal(full.ok, true);
    assert.equal(full.result.isDiff, false);
    assert.match(full.result.state, /\[1\] button "15 minutes"/);

    // Ending the turn detaches the persistent debugger and finalizes tab badges.
    const ended = await request(harness, "end-a", "turn.end", {
      scopeId: "turn-a",
      deliverableTabIds: [42],
    });
    assert.equal(ended.ok, true);
    assert.deepEqual(ended.result.detachedTabIds, [42]);
    assert.deepEqual(ended.result.deliverableTabIds, [42]);
    assert.equal(harness.debuggerCalls.filter((c) => c[0] === "detach").length, 1);
    assert.ok(
      harness.tabMessages.some((entry) => entry.tabId === 42 && entry.msg.type === "TAB_FAVICON_BADGE" && entry.msg.badge === "deliverable"),
    );
  } finally {
    restore();
  }
});

test("ax.action performs click, set_value (including passwords), secondary actions, submit confirmation, and reports ax_target_not_found", async () => {
  const { harness, restore } = await loadHarness();
  try {
    const state = await request(harness, "ax-init", "ax.state", { tabId: 42, scopeId: "act-scope" });
    assert.equal(state.ok, true);

    // Click element [1] ("1 minute")
    const clicked = await request(harness, "ax-click", "ax.action", {
      tabId: 42,
      scopeId: "act-scope",
      action: { kind: "click", element_index: 1 },
    });
    assert.equal(clicked.ok, true);
    assert.equal(clicked.result.clicked, true);
    assert.deepEqual(
      harness.debuggerCalls.filter((c) => c[2] === "Input.dispatchMouseEvent").map((c) => c[3].type),
      ["mouseMoved", "mousePressed", "mouseReleased"],
    );

    // Set value on element [2] (Password textbox) — never rejected.
    const filled = await request(harness, "ax-set", "ax.action", {
      tabId: 42,
      scopeId: "act-scope",
      action: { kind: "set_value", element_index: 2, value: "s3cr3t!" },
    });
    assert.equal(filled.ok, true);
    assert.equal(filled.result.valueSet, true);
    assert.equal(filled.result.value, "s3cr3t!");

    // Submit button [3] requires explicit confirmation.
    const unconfirmed = await request(harness, "ax-submit-deny", "ax.action", {
      tabId: 42,
      scopeId: "act-scope",
      action: { kind: "click", element_index: 3 },
    });
    assert.equal(unconfirmed.ok, false);
    assert.equal(unconfirmed.error.code, "confirmation_required");

    const confirmed = await request(harness, "ax-submit-ok", "ax.action", {
      tabId: 42,
      scopeId: "act-scope",
      confirmed: true,
      action: { kind: "click", element_index: 3 },
    });
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.result.clicked, true);

    // Secondary action "Expand" on [4]
    const expanded = await request(harness, "ax-expand", "ax.action", {
      tabId: 42,
      scopeId: "act-scope",
      action: { kind: "perform_secondary_action", element_index: 4, action: "Expand" },
    });
    assert.equal(expanded.ok, true);
    assert.equal(expanded.result.performed, true);
    assert.equal(expanded.result.action, "Expand");

    // Unknown element index yields ax_target_not_found
    const missing = await request(harness, "ax-missing", "ax.action", {
      tabId: 42,
      scopeId: "act-scope",
      action: { kind: "click", element_index: 999 },
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.error.code, "ax_target_not_found");

    // Still only 1 persistent attach across all 6 operations!
    assert.equal(harness.debuggerCalls.filter((c) => c[0] === "attach").length, 1);

    await request(harness, "end-act", "turn.end", { scopeId: "act-scope" });
  } finally {
    restore();
  }
});

test("ax.state and ax.action reuse an existing Raw CDP lease only with its debuggerSessionId and never borrow another task's lease", async () => {
  const { harness, restore } = await loadHarness();
  try {
    const raw = await request(harness, "raw-owner", "raw.attach", {
      tabId: 42,
      captureEvents: false,
      ownerLabel: "task-raw",
    });
    assert.equal(raw.ok, true);

    // Without debuggerSessionId, ax.state is rejected with debugger_target_busy.
    const blocked = await request(harness, "ax-blocked", "ax.state", { tabId: 42, scopeId: "other-task" });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error.code, "debugger_target_busy");
    assert.equal(blocked.error.details.occupant.sessionId, raw.result.sessionId);
    assert.equal(blocked.error.details.occupant.ownerLabel, "task-raw");

    // Wrong debuggerSessionId is rejected with debugger_session_mismatch.
    const wrong = await request(harness, "ax-wrong", "ax.state", {
      tabId: 42,
      scopeId: "other-task",
      debuggerSessionId: "raw_00000000-0000-0000-0000-000000000000",
    });
    assert.equal(wrong.ok, false);
    assert.equal(wrong.error.code, "debugger_session_mismatch");

    // Passing the owning raw session ID reuses the attachment cleanly without double-attaching.
    const reused = await request(harness, "ax-reused", "ax.state", {
      tabId: 42,
      scopeId: "raw-task",
      debuggerSessionId: raw.result.sessionId,
    });
    assert.equal(reused.ok, true);
    assert.equal(harness.debuggerCalls.filter((c) => c[0] === "attach").length, 1);

    // Even after raw-task borrowed the tab, another caller WITHOUT debuggerSessionId is STILL blocked!
    const stillBlocked = await request(harness, "ax-still-blocked", "ax.action", {
      tabId: 42,
      scopeId: "intruder",
      action: { kind: "press_key", key: "Enter" },
    });
    assert.equal(stillBlocked.ok, false);
    assert.equal(stillBlocked.error.code, "debugger_target_busy");

    // Action with owning debuggerSessionId succeeds and reuses the Raw attachment.
    const pressed = await request(harness, "ax-press", "ax.action", {
      tabId: 42,
      scopeId: "raw-task",
      debuggerSessionId: raw.result.sessionId,
      action: { kind: "press_key", key: "ArrowDown" },
    });
    assert.equal(pressed.ok, true);
    assert.equal(pressed.result.pressed, true);

    // Ending the turn does NOT detach the borrowed Raw CDP attachment.
    await request(harness, "end-borrowed", "turn.end", { scopeId: "raw-task" });
    assert.equal(harness.debuggerCalls.filter((c) => c[0] === "detach").length, 0);

    // Explicit raw.detach detaches Chrome cleanly once.
    await request(harness, "raw-detach", "raw.detach", { sessionId: raw.result.sessionId });
    assert.equal(harness.debuggerCalls.filter((c) => c[0] === "detach").length, 1);
  } finally {
    restore();
  }
});

test("kernel.execute and kernel.reset bridge through offscreen.html, persist scope state, dispatch cab:kernel-command, and handle overlay runtime messages", async () => {
  const { harness, restore } = await loadHarness({ withOffscreen: true });
  try {
    const run1 = await request(harness, "k-1", "kernel.execute", {
      scopeId: "repl-1",
      tabId: 42,
      script: `
        const counter = 41;
        const ax = await tab.ax.write("both");
        await tab.ax.click(1);
        const itemCount = await tab.locator("li").count();
        const pageTitle = await tab.evaluate("document.title");
        await tab.markDeliverable();
        ({ counter, itemCount, pageTitle, hasState: ax.state.includes("[1] button") })
      `,
    });
    assert.equal(run1.ok, true);
    assert.deepEqual(run1.result.value, {
      counter: 41,
      itemCount: 3,
      pageTitle: "Menu",
      hasState: true,
    });
    assert.equal(run1.result.displays.length, 1);
    assert.equal(run1.result.images.length, 1);
    assert.equal(run1.result.images[0].data, "/9j/fakejpegbase64");

    // Verified offscreen document was created with the exact MV3 reasons.
    assert.equal(harness.offscreenDocs.length, 1);
    assert.equal(harness.offscreenDocs[0].url, "offscreen.html");
    assert.deepEqual(harness.offscreenDocs[0].reasons, ["IFRAME_SCRIPTING", "WORKERS"]);

    // State persists across calls in the same scopeId.
    const run2 = await request(harness, "k-2", "kernel.execute", {
      scopeId: "repl-1",
      tabId: 42,
      script: "counter + 1",
    });
    assert.equal(run2.ok, true);
    assert.equal(run2.result.value, 42);

    // Overlay runtime messages are handled by service-worker.js -> overlayController.
    let cursorStateResponse;
    const handled = harness.runtimeMessage.emit(
      { type: "GET_AGENT_CURSOR_STATE" },
      { id: harness.chrome.runtime.id, tab: { id: 42 } },
      (resp) => { cursorStateResponse = resp; },
    );
    assert.equal(handled, true);
    assert.equal(cursorStateResponse.ok, true);
    assert.equal(cursorStateResponse.badge, "deliverable");

    // kernel.reset sends js-kernel:reset, resets REPL variables, and detaches turn debuggers.
    const reset = await request(harness, "k-reset", "kernel.reset", { scopeId: "repl-1" });
    assert.equal(reset.ok, true);
    assert.equal(reset.result.reset, true);
    assert.deepEqual(reset.result.detachedTabIds, [42]);
    assert.ok(harness.offscreenSendLog.some((m) => m.type === KERNEL_MESSAGE_TYPES.RESET && m.scopeId === "repl-1"));

    // After reset, previous `counter` is gone.
    const afterReset = await request(harness, "k-after", "kernel.execute", {
      scopeId: "repl-1",
      script: "typeof counter",
    });
    assert.equal(afterReset.ok, true);
    assert.equal(afterReset.result.value, "undefined");
  } finally {
    restore();
  }
});
