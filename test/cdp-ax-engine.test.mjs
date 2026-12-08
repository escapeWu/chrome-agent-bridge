import assert from "node:assert/strict";
import test from "node:test";

import { AxEngine } from "../extension/engine/ax-engine.js";
import { CdpManager } from "../extension/engine/cdp-manager.js";

// Keep the event loop alive: the engines unref() their timers (harmless in a
// browser), and Node 18/20 would otherwise exit while a test awaits them.
const keepAlive = setInterval(() => {}, 1000);
test.after(() => clearInterval(keepAlive));

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockChrome({ onSendCommand = null, onAttach = null, onDetach = null } = {}) {
  const calls = [];
  const chromeApi = {
    debugger: {
      async attach(target, version) {
        calls.push({ op: "attach", target: { ...target }, version });
        if (onAttach) return onAttach(target, version);
      },
      async detach(target) {
        calls.push({ op: "detach", target: { ...target } });
        if (onDetach) return onDetach(target);
      },
      async sendCommand(target, method, params = {}) {
        calls.push({ op: "sendCommand", target: { ...target }, method, params });
        if (onSendCommand) return onSendCommand(target, method, params);
        return {};
      },
    },
  };
  return { chromeApi, calls };
}

function axNode(nodeId, role, { name, backendDOMNodeId, childIds = [], properties = [], value } = {}) {
  return {
    nodeId: String(nodeId),
    ignored: false,
    role: { type: "role", value: role },
    ...(name !== undefined ? { name: { type: "computedString", value: name } } : {}),
    ...(value !== undefined ? { value: { type: "string", value } } : {}),
    ...(backendDOMNodeId !== undefined ? { backendDOMNodeId } : {}),
    childIds: childIds.map(String),
    properties: properties.map(([k, v]) => ({ name: k, value: { type: typeof v, value: v } })),
  };
}

test("CdpManager attaches once per tab, serializes concurrent attaches, enables domains with OOPIF filter fallback", async () => {
  const attachGate = deferred();
  let autoAttachAttempts = 0;

  const { chromeApi, calls } = createMockChrome({
    async onAttach() {
      await attachGate.promise;
    },
    async onSendCommand(_target, method, params) {
      if (method === "Target.setAutoAttach") {
        autoAttachAttempts += 1;
        if (autoAttachAttempts === 1 && !params.filter) {
          throw new Error("Target.setAutoAttach without filter unsupported");
        }
      }
      return {};
    },
  });

  let acquireCount = 0;
  let releaseCount = 0;
  const cdp = new CdpManager({
    chromeApi,
    acquireTabAccess: async () => {
      acquireCount += 1;
      return {
        release() {
          releaseCount += 1;
        },
      };
    },
    defaultIdleTtlMs: 0,
  });

  const events = [];
  cdp.on("tabAttached", (ev) => events.push(["attached", ev]));
  cdp.on("tabDetached", (ev) => events.push(["detached", ev]));

  // Launch two concurrent attaches for the same tab
  const p1 = cdp.ensureAttached(10, { sessionId: "turn-1" });
  const p2 = cdp.ensureAttached(10, { sessionId: "turn-2" });
  attachGate.resolve();
  const [r1, r2] = await Promise.all([p1, p2]);

  assert.equal(r1.reused, false);
  assert.equal(r2.reused, true);
  assert.equal(acquireCount, 1);
  assert.equal(cdp.isTabAttached(10), true);
  assert.deepEqual(cdp.getSessionTabs("turn-1"), [10]);
  assert.deepEqual(cdp.getSessionTabs("turn-2"), [10]);

  const attachCalls = calls.filter((c) => c.op === "attach");
  assert.equal(attachCalls.length, 1);
  assert.equal(attachCalls[0].version, "1.3");

  const methods = calls.filter((c) => c.op === "sendCommand").map((c) => c.method);
  assert.deepEqual(methods, [
    "Page.enable",
    "Page.setLifecycleEventsEnabled",
    "Emulation.setFocusEmulationEnabled",
    "Target.setAutoAttach",
    "Target.setAutoAttach",
  ]);
  const fallbackAutoAttach = calls.filter((c) => c.method === "Target.setAutoAttach")[1];
  assert.deepEqual(fallbackAutoAttach.params.filter, [{ type: "iframe", exclude: false }]);

  // Detaching turn-1 keeps tab attached because turn-2 still references it
  const d1 = await cdp.detachSessionTabs("turn-1", "turnEnded");
  assert.deepEqual(d1.detachedTabIds, []);
  assert.equal(cdp.isTabAttached(10), true);

  // Detaching turn-2 detaches the tab and invokes release
  const d2 = await cdp.detachSessionTabs("turn-2", "turnEnded");
  assert.deepEqual(d2.detachedTabIds, [10]);
  assert.equal(cdp.isTabAttached(10), false);
  assert.equal(releaseCount, 1);
  assert.equal(calls.filter((c) => c.op === "detach").length, 1);
  assert.equal(events.length, 2);
  assert.equal(events[0][0], "attached");
  assert.equal(events[1][0], "detached");
});

test("CdpManager reuses existing Raw/network root session without double-attaching or detaching Chrome", async () => {
  const { chromeApi, calls } = createMockChrome();
  let borrowedReleased = 0;

  const cdp = new CdpManager({
    chromeApi,
    getExistingRootSession(tabId, debuggerSessionId) {
      if (tabId === 21 && debuggerSessionId === "raw_abc") {
        return {
          id: "raw_abc",
          release() {
            borrowedReleased += 1;
          },
        };
      }
      return null;
    },
    defaultIdleTtlMs: 0,
  });

  await assert.rejects(
    () => cdp.ensureAttached(21, { debuggerSessionId: "raw_wrong" }),
    (err) => err?.code === "debugger_session_mismatch",
  );

  const attached = await cdp.ensureAttached(21, { sessionId: "s1", debuggerSessionId: "raw_abc" });
  assert.equal(attached.borrowedRoot, true);
  assert.equal(calls.filter((c) => c.op === "attach").length, 0);

  await cdp.detachTab(21, "turnEnded");
  assert.equal(calls.filter((c) => c.op === "detach").length, 0);
  assert.equal(borrowedReleased, 1);
});

test("CdpManager resolves OOPIF targets via attached map or Target.getTargets and handles JS dialogs", async () => {
  const { chromeApi, calls } = createMockChrome({
    async onSendCommand(_target, method, params) {
      if (method === "Target.getTargets") {
        return {
          targetInfos: [
            { targetId: "frame-oopif-2", type: "iframe", url: "https://embed.test/" },
          ],
        };
      }
      if (method === "Target.attachToTarget" && params.targetId === "frame-oopif-2") {
        return { sessionId: "child-sess-2" };
      }
      return {};
    },
  });

  const cdp = new CdpManager({ chromeApi, defaultIdleTtlMs: 0 });
  await cdp.ensureAttached(5);

  // 1. Pre-attached OOPIF via Target.attachedToTarget event
  cdp.handleDebuggerEvent({ tabId: 5 }, "Target.attachedToTarget", {
    sessionId: "child-sess-1",
    targetInfo: { targetId: "frame-oopif-1", type: "iframe", url: "https://a.test/" },
  });
  const t1 = await cdp.targetForFrameOrAttach(5, "frame-oopif-1");
  assert.deepEqual(t1, { tabId: 5, sessionId: "child-sess-1" });

  // 2. Unattached OOPIF discovered & attached via Target.getTargets
  const t2 = await cdp.targetForFrameOrAttach(5, "frame-oopif-2");
  assert.deepEqual(t2, { tabId: 5, sessionId: "child-sess-2" });

  // 3. Same-process frame resolves to main tab target
  const tSame = await cdp.targetForFrameOrAttach(5, "frame-in-process");
  assert.deepEqual(tSame, { tabId: 5 });

  // 4. callTarget accepts { sessionId } and enriches with tabId for Chrome DebuggerSession
  await cdp.callTarget({ sessionId: "child-sess-2" }, "DOM.getDocument", {});
  const domCall = calls.find((c) => c.method === "DOM.getDocument");
  assert.deepEqual(domCall.target, { tabId: 5, sessionId: "child-sess-2" });

  // 5. JS dialog open -> getJsDialog -> handleJsDialog -> cleared
  cdp.handleDebuggerEvent({ tabId: 5 }, "Page.javascriptDialogOpening", {
    type: "prompt",
    message: "Your name?",
    defaultPrompt: "Ada",
    url: "https://example.com/",
  });
  const dialog = cdp.getJsDialog(5);
  assert.equal(dialog.type, "prompt");
  assert.equal(dialog.message, "Your name?");

  const handled = await cdp.handleJsDialog(5, { accept: true, promptText: "Grace" });
  assert.equal(handled.handled, true);
  assert.equal(cdp.getJsDialog(5), null);
  const dialogCall = calls.find((c) => c.method === "Page.handleJavaScriptDialog");
  assert.deepEqual(dialogCall.params, { accept: true, promptText: "Grace" });

  // 6. External debugger detach cleans up state and emits tabDetached
  let detachedReason = null;
  cdp.on("tabDetached", (ev) => { detachedReason = ev.reason; });
  assert.equal(cdp.handleDebuggerDetach({ tabId: 5 }, "canceled_by_user"), true);
  assert.equal(cdp.isTabAttached(5), false);
  assert.equal(detachedReason, "canceled_by_user");
});

test("CdpManager.waitForPageLoadEvent classifies no-nav, same-document, bfcache, full load, and dialog", async () => {
  const { chromeApi } = createMockChrome();
  const cdp = new CdpManager({ chromeApi, defaultIdleTtlMs: 0 });
  await cdp.ensureAttached(11);

  // No navigation -> resolves after short classification window
  const noNav = await cdp.waitForPageLoadEvent(11, {
    timeoutMs: 2000,
    classificationTimeoutMs: 25,
  });
  assert.equal(noNav.navigated, false);
  assert.equal(noNav.reason, "no_navigation");

  // Same-document navigation -> resolves immediately
  const sameDocP = cdp.waitForPageLoadEvent(11, { timeoutMs: 2000, classificationTimeoutMs: 500 });
  cdp.handleDebuggerEvent({ tabId: 11 }, "Page.navigatedWithinDocument", {
    frameId: "main",
    url: "https://example.com/#section-2",
  });
  const sameDoc = await sameDocP;
  assert.equal(sameDoc.navigated, true);
  assert.equal(sameDoc.sameDocument, true);

  // BackForwardCacheRestore -> resolves immediately
  const bfcP = cdp.waitForPageLoadEvent(11, { timeoutMs: 2000, classificationTimeoutMs: 500 });
  cdp.handleDebuggerEvent({ tabId: 11 }, "Page.lifecycleEvent", {
    frameId: "main",
    name: "BackForwardCacheRestore",
  });
  const bfc = await bfcP;
  assert.equal(bfc.bfcache, true);

  // Full navigation: starts within classification window, finishes after it
  const fullP = cdp.waitForPageLoadEvent(11, { timeoutMs: 2000, classificationTimeoutMs: 30 });
  cdp.handleDebuggerEvent({ tabId: 11 }, "Page.frameStartedLoading", { frameId: "main" });
  await sleep(50);
  cdp.handleDebuggerEvent({ tabId: 11 }, "Page.domContentEventFired", {});
  const fullRes = await fullP;
  assert.equal(fullRes.navigated, true);
  assert.equal(fullRes.completed, true);
  assert.equal(fullRes.event, "Page.domContentEventFired");

  // JS dialog interrupts wait immediately
  const dlgP = cdp.waitForPageLoadEvent(11, { timeoutMs: 2000, classificationTimeoutMs: 500 });
  cdp.handleDebuggerEvent({ tabId: 11 }, "Page.javascriptDialogOpening", { type: "alert", message: "Hi" });
  const dlgRes = await dlgP;
  assert.equal(dlgRes.dialogOpened, true);

  // finishSignal as Promise defers classification timer until the action settles
  const actionDone = deferred();
  const deferredNavP = cdp.waitForPageLoadEvent(11, {
    timeoutMs: 2000,
    classificationTimeoutMs: 25,
    finishSignal: actionDone.promise,
  });
  await sleep(40);
  // Navigation starts only after 40ms (when click finishes) and still gets caught!
  cdp.handleDebuggerEvent({ tabId: 11 }, "Page.frameStartedLoading", { frameId: "main" });
  actionDone.resolve();
  await sleep(40);
  cdp.handleDebuggerEvent({ tabId: 11 }, "Page.loadEventFired", {});
  const deferredNavRes = await deferredNavP;
  assert.equal(deferredNavRes.navigated, true);
  assert.equal(deferredNavRes.event, "Page.loadEventFired");

  // finishSignal as AbortSignal cancels cleanly
  const controller = new AbortController();
  const abortP = cdp.waitForPageLoadEvent(11, {
    timeoutMs: 2000,
    classificationTimeoutMs: 500,
    finishSignal: controller.signal,
  });
  controller.abort();
  const abortRes = await abortP;
  assert.equal(abortRes.reason, "aborted");
});

test("CdpManager auto-detaches idle tabs, keeps child detaches isolated, and ignores untracked tabs", async () => {
  const { chromeApi } = createMockChrome();
  const cdp = new CdpManager({ chromeApi, defaultIdleTtlMs: 40 });

  assert.equal(cdp.handleDebuggerEvent({ tabId: 999 }, "Page.loadEventFired", {}), false);
  assert.equal(cdp.handleDebuggerDetach({ tabId: 999 }, "target_closed"), false);

  await cdp.call(33, "Runtime.evaluate", { expression: "1+1" });
  assert.equal(cdp.isTabAttached(33), true);

  // Child OOPIF detach must NOT detach the root tab
  cdp.handleDebuggerEvent({ tabId: 33 }, "Target.attachedToTarget", {
    sessionId: "sub-1",
    targetInfo: { targetId: "frame-sub", type: "iframe" },
  });
  assert.equal(cdp.handleDebuggerDetach({ tabId: 33, sessionId: "sub-1" }, "target_closed"), true);
  assert.equal(cdp.isTabAttached(33), true);
  assert.deepEqual(cdp.getChildTargets(33), []);

  // Wait for idle timeout to auto-detach
  const detached = deferred();
  cdp.on("tabDetached", (ev) => {
    if (ev.tabId === 33) detached.resolve(ev);
  });
  const detachEvent = await detached.promise;
  assert.equal(detachEvent.reason, "idle_timeout");
  assert.equal(cdp.isTabAttached(33), false);
});

test("AxEngine handles same-process iframe via DOMSnapshot contentDocumentIndex, AX quiet max cap, frameDetached, and tabDetached re-attach", async () => {
  let axEnableCount = 0;

  const { chromeApi } = createMockChrome({
    async onSendCommand(_target, method, params) {
      if (method === "Accessibility.enable") {
        axEnableCount += 1;
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root-f", loaderId: "L1", url: "https://same.test/" },
            childFrames: [
              { frame: { id: "sub-f", parentId: "root-f", loaderId: "L2", url: "https://same.test/inner" } },
            ],
          },
        };
      }
      if (method === "DOMSnapshot.captureSnapshot") {
        return {
          strings: ["root-f", "IFRAME", "sub-f", "BUTTON", "1", "none"],
          documents: [
            {
              frameId: 0,
              nodes: {
                backendNodeId: [400],
                nodeName: [1],
                attributes: [[]],
                contentDocumentIndex: { index: [0], value: [1] },
              },
              layout: { nodeIndex: [0], styles: [[4, 5]], bounds: [[10, 20, 300, 150]] },
            },
            {
              frameId: 2,
              nodes: { backendNodeId: [401], nodeName: [3], attributes: [[]] },
              layout: { nodeIndex: [0], styles: [[4, 5]] },
            },
          ],
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        if (params.frameId === "sub-f") {
          return {
            nodes: [
              axNode("sr", "RootWebArea", { childIds: ["sb"] }),
              axNode("sb", "button", { name: "Inner Button", backendDOMNodeId: 401 }),
            ],
          };
        }
        return {
          nodes: [
            axNode("rr", "RootWebArea", { childIds: ["if"] }),
            axNode("if", "Iframe", { name: "Inner Frame", backendDOMNodeId: 400 }),
          ],
        };
      }
      return {};
    },
  });

  const cdp = new CdpManager({ chromeApi, defaultIdleTtlMs: 0 });
  const engine = new AxEngine({
    cdp,
    getTab: async (tabId) => ({ id: tabId, title: "Same Origin", url: "https://same.test/" }),
    axQuietWindowMs: 30,
    axQuietMaxMs: 90,
  });

  const cap = await engine.capture(77, { sessionId: "s1" });
  assert.equal(axEnableCount, 1);
  assert.match(cap.state, /\[1\] iframe "Inner Frame"\n  \[2\] button "Inner Button"/);
  const subFrame = engine.frameForId(77, "sub-f", "s1");
  assert.equal(subFrame.ownerBackendNodeId, 400);
  assert.deepEqual(subFrame.size, { width: 300, height: 150 });

  // Page.frameDetached removes frame immediately
  cdp.handleDebuggerEvent({ tabId: 77 }, "Page.frameDetached", { frameId: "sub-f" });
  assert.equal(engine.frameForId(77, "sub-f", "s1"), null);

  // Continuous Accessibility.nodesUpdated is capped by axQuietMaxMs instead of hanging
  const spamTimer = setInterval(() => {
    cdp.handleDebuggerEvent({ tabId: 77 }, "Accessibility.nodesUpdated", {});
  }, 10);
  try {
    cdp.handleDebuggerEvent({ tabId: 77 }, "Accessibility.nodesUpdated", {});
    const start = Date.now();
    const cappedCap = await engine.capture(77, { sessionId: "s1" });
    const elapsed = Date.now() - start;
    assert.ok(cappedCap.snapshotId);
    assert.ok(elapsed >= 70 && elapsed < 500, `expected quiet cap near 90ms, got ${elapsed}ms`);
  } finally {
    clearInterval(spamTimer);
  }

  // tabDetached invalidates revision & target state; next capture re-enables Accessibility
  await cdp.detachTab(77, "stopped");
  assert.throws(
    () => engine.targetForElement(77, 1, "s1"),
    (err) => err?.code === "ax_target_not_found",
  );
  const reattached = await engine.capture(77, { sessionId: "s1" });
  assert.equal(axEnableCount, 2);
  assert.equal(reattached.isDiff, false);
  engine.dispose();
});

test("AxEngine captures multi-frame/OOPIF AX trees, diffs revisions, settles navigation/paint/AX quiet, and handles deferred loads & dialogs", async () => {
  let buttonCount = 16;
  let renamedIdx = null;
  let frameTreeCalls = 0;

  const { chromeApi } = createMockChrome({
    async onSendCommand(target, method, params) {
      const isOopif = target.sessionId === "oopif-1";
      if (method === "Page.getFrameTree") {
        frameTreeCalls += 1;
        if (isOopif) {
          return {
            frameTree: {
              frame: { id: "frame-child", parentId: "frame-main", loaderId: "L-child", url: "https://embed.test/" },
              childFrames: [],
            },
          };
        }
        return {
          frameTree: {
            frame: { id: "frame-main", loaderId: "L-main", url: "https://app.test/home" },
            childFrames: [
              { frame: { id: "frame-child", parentId: "frame-main", loaderId: "L-child", url: "https://embed.test/" } },
            ],
          },
        };
      }
      if (method === "DOMSnapshot.captureSnapshot") {
        if (isOopif) {
          return {
            strings: ["frame-child", "BUTTON", "1", "none"],
            documents: [{
              frameId: 0,
              nodes: { backendNodeId: [601], nodeName: [1], attributes: [[]] },
              layout: { nodeIndex: [0], styles: [[2, 3]] },
            }],
          };
        }
        return {
          strings: ["frame-main", "IFRAME", "1", "none", "OPTION"],
          documents: [{
            frameId: 0,
            nodes: { backendNodeId: [500, 101], nodeName: [1, 4], attributes: [[], []] },
            layout: { nodeIndex: [0], styles: [[2, 3]] },
          }],
        };
      }
      if (method === "DOM.getFrameOwner" && params.frameId === "frame-child") {
        return { backendNodeId: 500 };
      }
      if (method === "Accessibility.getFullAXTree") {
        if (isOopif) {
          return {
            nodes: [
              axNode("cr", "RootWebArea", { childIds: ["cb1"] }),
              axNode("cb1", "button", { name: "Embedded Action", backendDOMNodeId: 601 }),
            ],
          };
        }
        const btnIds = [];
        const btnNodes = [];
        for (let i = 1; i <= buttonCount; i += 1) {
          btnIds.push(`b${i}`);
          btnNodes.push(axNode(`b${i}`, "button", {
            name: renamedIdx === i ? `Renamed Button ${i}` : `Control button item ${i} with full text`,
            backendDOMNodeId: 100 + i,
          }));
        }
        return {
          nodes: [
            axNode("r", "RootWebArea", { childIds: ["m", "if"] }),
            axNode("m", "main", { backendDOMNodeId: 10, childIds: btnIds }),
            ...btnNodes,
            axNode("if", "Iframe", { name: "Widget", backendDOMNodeId: 500 }),
          ],
        };
      }
      return {};
    },
  });

  const cdp = new CdpManager({ chromeApi, defaultIdleTtlMs: 0 });
  let screenshotCalls = 0;
  let failScreenshot = false;

  const engine = new AxEngine({
    cdp,
    getTab: async (tabId) => ({ id: tabId, title: "App Home", url: "https://app.test/home" }),
    captureScreenshot: async (_tabId, opts) => {
      screenshotCalls += 1;
      if (failScreenshot) throw new Error("screenshot_failed");
      return {
        data: "base64-image-bytes",
        mimeType: opts.format === "png" ? "image/png" : "image/jpeg",
      };
    },
    axQuietWindowMs: 25,
    axQuietMaxMs: 120,
    navigationTimeoutMs: 1000,
    firstPaintTimeoutMs: 200,
  });

  await cdp.ensureAttached(1);
  // Register OOPIF child session
  cdp.handleDebuggerEvent({ tabId: 1 }, "Target.attachedToTarget", {
    sessionId: "oopif-1",
    targetInfo: { targetId: "frame-child", type: "iframe", url: "https://embed.test/" },
  });

  // 1. Initial capture with parallel screenshot
  const cap1 = await engine.capture(1, { content: "axStateAndScreenshot", sessionId: "s1" });
  assert.equal(cap1.tabId, 1);
  assert.equal(cap1.isDiff, false);
  assert.equal(cap1.data, "base64-image-bytes");
  assert.equal(cap1.mimeType, "image/jpeg");
  assert.equal(screenshotCalls, 1);
  assert.match(cap1.state, /iframe "Widget"\n  \[\d+\] button "Embedded Action"/);

  // Verify OOPIF element target & frameForId lookup
  const embedMatch = cap1.state.match(/\[(\d+)\] button "Embedded Action"/);
  assert.ok(embedMatch);
  const embedIdx = Number(embedMatch[1]);
  const embedTarget = engine.targetForElement(1, embedIdx, "s1");
  assert.equal(embedTarget.frameId, "frame-child");
  assert.deepEqual(embedTarget.target, { tabId: 1, sessionId: "oopif-1" });
  assert.equal(embedTarget.backendNodeId, 601);

  const childFrame = engine.frameForId(1, "frame-child", "s1");
  assert.equal(childFrame.parentFrameId, "frame-main");
  assert.equal(childFrame.ownerBackendNodeId, 500);
  assert.deepEqual(childFrame.target, { tabId: 1, sessionId: "oopif-1" });

  // Missing element throws coded error `ax_target_not_found`
  assert.throws(
    () => engine.targetForElement(1, 9999, "s1"),
    (err) => err?.code === "ax_target_not_found",
  );

  // 2. Second capture with small mutation returns incremental diff (`isDiff: true`)
  renamedIdx = 2;
  const cap2 = await engine.capture(1, { content: "axState", sessionId: "s1" });
  assert.equal(cap2.isDiff, true);
  assert.match(cap2.state, /~   \[3\] button "Renamed Button 2"/);

  // 3. disableDiffing forces full tree (`isDiff: false`)
  const capFull = await engine.capture(1, { content: "axState", disableDiffing: true, sessionId: "s1" });
  assert.equal(capFull.isDiff, false);
  assert.match(capFull.state, /\[2\] button "Control button item 1 with full text"/);

  // 4. Deferred page load is awaited before next capture
  let deferredResolved = false;
  const gate = deferred();
  engine.trackDeferredPageLoad(1, gate.promise.then(() => { deferredResolved = true; }), "s1");
  const capDeferredPromise = engine.capture(1, { content: "axState", sessionId: "s1" });
  await sleep(15);
  assert.equal(deferredResolved, false);
  gate.resolve();
  const capDeferred = await capDeferredPromise;
  assert.equal(deferredResolved, true);
  assert.equal(capDeferred.isDiff, true);
  assert.match(capDeferred.state, /There has been no change in the accessibility tree\./);

  // 5. Settling pipeline waits for navigation -> firstPaint -> AX quiet
  const callsBeforeSettle = frameTreeCalls;
  cdp.handleDebuggerEvent({ tabId: 1 }, "Page.frameStartedLoading", { frameId: "frame-main" });
  const settleCapPromise = engine.capture(1, { content: "axState", sessionId: "s1" });
  await sleep(20);
  assert.equal(frameTreeCalls, callsBeforeSettle, "capture must wait while navigation is in progress");

  cdp.handleDebuggerEvent({ tabId: 1 }, "Page.frameNavigated", {
    frame: { id: "frame-main", loaderId: "L-main", url: "https://app.test/home" },
  });
  cdp.handleDebuggerEvent({ tabId: 1 }, "Page.loadEventFired", {});
  cdp.handleDebuggerEvent({ tabId: 1 }, "Page.lifecycleEvent", {
    frameId: "frame-main",
    name: "firstContentfulPaint",
  });
  cdp.handleDebuggerEvent({ tabId: 1 }, "Accessibility.nodesUpdated", {});
  const settledCap = await settleCapPromise;
  assert.ok(settledCap.snapshotId);
  assert.ok(frameTreeCalls > callsBeforeSettle);

  // 6. JS Dialog open -> synthetic dialog snapshot without hanging on Page.getFrameTree
  const callsBeforeDialog = frameTreeCalls;
  cdp.handleDebuggerEvent({ tabId: 1 }, "Page.javascriptDialogOpening", {
    type: "confirm",
    message: "Delete this item?",
  });
  failScreenshot = true;
  const dialogCap = await engine.capture(1, { content: "axStateAndScreenshot", sessionId: "s1" });
  assert.equal(frameTreeCalls, callsBeforeDialog, "must not query frozen renderer when JS dialog is open");
  assert.equal(dialogCap.screenshotUnavailable, true);
  assert.match(dialogCap.state, /alertdialog "JavaScript confirm" modal/);
  assert.match(dialogCap.state, /button "OK"/);
  assert.match(dialogCap.state, /button "Cancel"/);

  const okMatch = dialogCap.state.match(/\[(\d+)\] button "OK"/);
  const okTarget = engine.targetForElement(1, Number(okMatch[1]), "s1");
  assert.equal(okTarget.javaScriptDialog?.action, "accept");

  // 7. Screenshot-only mode works without querying AX tree
  cdp.handleDebuggerEvent({ tabId: 1 }, "Page.javascriptDialogClosed", { result: true });
  failScreenshot = false;
  const callsBeforeShotOnly = frameTreeCalls;
  const shotOnly = await engine.capture(1, { content: "screenshot", format: "png", sessionId: "s1" });
  assert.equal(frameTreeCalls, callsBeforeShotOnly);
  assert.equal(shotOnly.data, "base64-image-bytes");
  assert.equal(shotOnly.mimeType, "image/png");
  assert.equal(shotOnly.state, undefined);

  // 8. clearSession / clearTab remove stored revisions
  engine.clearSession("s1");
  assert.throws(
    () => engine.targetForElement(1, 1, "s1"),
    (err) => err?.code === "ax_target_not_found",
  );

  engine.dispose();
});
