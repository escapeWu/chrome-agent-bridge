/**
 * Clean-room Accessibility Capture, Lifecycle Settling & Revision Engine.
 *
 * Pure ES module (no Node-only imports). Tracks per-(sessionId, tabId) frame
 * trees, navigation/paint/AX-quiet settling, deferred page loads from batched
 * clicks, OOPIF traversal, JS dialog synthetic fallback, and incremental AX
 * revisions via `ax-diff.js`.
 */

import { buildAxRevision, normalizeAxSnapshot } from "./ax-diff.js";

function codedError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details !== undefined) error.details = details;
  return error;
}

function unrefTimer(timer) {
  if (timer && typeof timer.unref === "function") {
    timer.unref();
  }
  return timer;
}

function stateKey(sessionId, tabId) {
  return `${String(sessionId || "default")}::${tabId}`;
}

function targetKeyOf(target) {
  if (!target) return "unknown";
  return target.sessionId ? `${target.tabId ?? ""}:${target.sessionId}` : `${target.tabId ?? ""}:root`;
}

function parseDomSnapshot(snapshotResult) {
  const metadataByFrameId = new Map();
  const ownerByChildFrameId = new Map();

  if (!snapshotResult || !Array.isArray(snapshotResult.documents)) {
    return { metadataByFrameId, ownerByChildFrameId };
  }

  const strings = Array.isArray(snapshotResult.strings) ? snapshotResult.strings : [];
  const str = (idx) => (Number.isInteger(idx) && idx >= 0 && idx < strings.length ? strings[idx] : "");

  for (const doc of snapshotResult.documents) {
    if (!doc || typeof doc !== "object") continue;
    const frameId = str(doc.frameId);
    if (!frameId) continue;

    const layoutByNodeIndex = new Map();
    const layout = doc.layout;
    if (layout && Array.isArray(layout.nodeIndex)) {
      const stylesList = Array.isArray(layout.styles) ? layout.styles : [];
      const boundsList = Array.isArray(layout.bounds) ? layout.bounds : [];
      for (let i = 0; i < layout.nodeIndex.length; i += 1) {
        const nodeIdx = layout.nodeIndex[i];
        const styleEntry = Array.isArray(stylesList[i]) ? stylesList[i] : null;
        const boundEntry = Array.isArray(boundsList[i]) ? boundsList[i] : null;
        layoutByNodeIndex.set(nodeIdx, {
          opacity: styleEntry && styleEntry.length > 0 ? str(styleEntry[0]) : undefined,
          overlay: styleEntry && styleEntry.length > 1 ? str(styleEntry[1]) : undefined,
          bounds: boundEntry && boundEntry.length >= 4
            ? { x: boundEntry[0], y: boundEntry[1], width: boundEntry[2], height: boundEntry[3] }
            : null,
        });
      }
    }

    const metaMap = new Map();
    const nodes = doc.nodes || {};
    const backendIds = Array.isArray(nodes.backendNodeId) ? nodes.backendNodeId : [];
    const nodeNames = Array.isArray(nodes.nodeName) ? nodes.nodeName : [];
    const attributesList = Array.isArray(nodes.attributes) ? nodes.attributes : [];

    for (let ni = 0; ni < backendIds.length; ni += 1) {
      const backendNodeId = backendIds[ni];
      if (!Number.isInteger(backendNodeId)) continue;
      const tagName = str(nodeNames[ni]).toLowerCase();
      const rawAttrs = Array.isArray(attributesList[ni]) ? attributesList[ni] : [];
      const attributes = {};
      for (let ai = 0; ai + 1 < rawAttrs.length; ai += 2) {
        const attrName = str(rawAttrs[ai]).toLowerCase();
        if (attrName) attributes[attrName] = str(rawAttrs[ai + 1]);
      }
      const layoutInfo = layoutByNodeIndex.get(ni);
      metaMap.set(backendNodeId, {
        tagName,
        bounds: layoutInfo?.bounds ?? null,
        attributes,
        opacity: layoutInfo?.opacity,
        overlay: layoutInfo?.overlay,
      });
    }

    metadataByFrameId.set(frameId, metaMap);

    const contentDoc = nodes.contentDocumentIndex;
    if (contentDoc && Array.isArray(contentDoc.index) && Array.isArray(contentDoc.value)) {
      for (let ci = 0; ci < contentDoc.index.length; ci += 1) {
        const ownerNodeIdx = contentDoc.index[ci];
        const childDocIdx = contentDoc.value[ci];
        const ownerBackendNodeId = backendIds[ownerNodeIdx];
        const childDoc = snapshotResult.documents[childDocIdx];
        const childFrameId = childDoc ? str(childDoc.frameId) : "";
        if (childFrameId && Number.isInteger(ownerBackendNodeId)) {
          const layoutInfo = layoutByNodeIndex.get(ownerNodeIdx);
          ownerByChildFrameId.set(childFrameId, {
            parentFrameId: frameId,
            ownerBackendNodeId,
            size: layoutInfo?.bounds
              ? { width: layoutInfo.bounds.width, height: layoutInfo.bounds.height }
              : null,
          });
        }
      }
    }
  }

  return { metadataByFrameId, ownerByChildFrameId };
}

export class AxEngine {
  constructor({
    cdp,
    getTab,
    captureScreenshot = null,
    axQuietWindowMs = 60,
    axQuietMaxMs = 750,
    navigationTimeoutMs = 10000,
    firstPaintTimeoutMs = 1500,
  } = {}) {
    this.cdp = cdp;
    this.getTab = getTab;
    this.captureScreenshot = captureScreenshot;
    this.axQuietWindowMs = axQuietWindowMs;
    this.axQuietMaxMs = axQuietMaxMs;
    this.navigationTimeoutMs = navigationTimeoutMs;
    this.firstPaintTimeoutMs = firstPaintTimeoutMs;

    /** @type {Map<string, object>} */
    this._states = new Map();
    /** @type {Map<number, object>} */
    this._tabLive = new Map();
    /** @type {Map<number, Set<Function>>} */
    this._waitersByTab = new Map();

    this._onCdpEvent = (event) => this._handleCdpEvent(event);
    this._onTabDetached = (event) => this._handleTabDetached(event);

    this.cdp?.on?.("event", this._onCdpEvent);
    this.cdp?.on?.("tabDetached", this._onTabDetached);
  }

  dispose() {
    this.cdp?.off?.("event", this._onCdpEvent);
    this.cdp?.off?.("tabDetached", this._onTabDetached);
    for (const [tabId] of [...this._waitersByTab]) {
      this._notifyWaiters(tabId, { type: "disposed" });
    }
    this._waitersByTab.clear();
  }

  _getTabLive(tabId) {
    let live = this._tabLive.get(tabId);
    if (!live) {
      live = {
        mainFrameId: null,
        loaderId: null,
        url: null,
        loading: false,
        committed: false,
        painted: false,
        awaitingFirstPaint: false,
        lastAXUpdateMs: 0,
      };
      this._tabLive.set(tabId, live);
    }
    return live;
  }

  _getState(tabId, sessionId = "default") {
    const sessionKey = String(sessionId || "default");
    const key = stateKey(sessionKey, tabId);
    let state = this._states.get(key);
    if (!state) {
      const live = this._tabLive.get(tabId);
      state = {
        sessionId: sessionKey,
        tabId,
        mainFrameId: live?.mainFrameId ?? null,
        loaderId: live?.loaderId ?? null,
        url: live?.url ?? null,
        loading: live?.loading ?? false,
        committed: live?.committed ?? false,
        painted: live?.painted ?? false,
        awaitingFirstPaint: live?.awaitingFirstPaint ?? false,
        lastAXUpdateMs: live?.lastAXUpdateMs ?? 0,
        frames: new Map(),
        targets: new Map(),
        accessibilityRevision: null,
        snapshotId: null,
        pendingDeferredLoads: new Set(),
      };
      this._states.set(key, state);
    }
    return state;
  }

  _statesForTab(tabId) {
    const matched = [];
    for (const state of this._states.values()) {
      if (state.tabId === tabId) matched.push(state);
    }
    return matched;
  }

  _addWaiter(tabId, fn) {
    let set = this._waitersByTab.get(tabId);
    if (!set) {
      set = new Set();
      this._waitersByTab.set(tabId, set);
    }
    set.add(fn);
    return () => {
      const current = this._waitersByTab.get(tabId);
      if (current) {
        current.delete(fn);
        if (current.size === 0) this._waitersByTab.delete(tabId);
      }
    };
  }

  _notifyWaiters(tabId, info) {
    const set = this._waitersByTab.get(tabId);
    if (!set || set.size === 0) return;
    for (const fn of [...set]) {
      try {
        fn(info);
      } catch {
        // Isolate waiter callbacks.
      }
    }
  }

  _applyLifecycleUpdate(tabId, updater) {
    const live = this._getTabLive(tabId);
    updater(live);
    for (const state of this._statesForTab(tabId)) {
      updater(state);
    }
  }

  _handleCdpEvent(event) {
    if (!event || !Number.isInteger(event.tabId)) return;
    const { tabId, source = { tabId }, method, params = {} } = event;
    const isRootSource = !source?.sessionId;
    const now = Date.now();

    switch (method) {
      case "Accessibility.loadComplete":
      case "Accessibility.nodesUpdated": {
        this._applyLifecycleUpdate(tabId, (targetState) => {
          targetState.lastAXUpdateMs = now;
        });
        const tKey = targetKeyOf(source);
        for (const state of this._statesForTab(tabId)) {
          const entry = state.targets.get(tKey);
          if (entry && method === "Accessibility.loadComplete") {
            entry.axLoaded = true;
          }
        }
        this._notifyWaiters(tabId, { type: "ax", method, timestamp: now });
        break;
      }

      case "Page.frameStartedLoading": {
        const live = this._getTabLive(tabId);
        if (isRootSource && (!live.mainFrameId || !params.frameId || params.frameId === live.mainFrameId)) {
          this._applyLifecycleUpdate(tabId, (targetState) => {
            targetState.loading = true;
            targetState.committed = false;
            targetState.painted = false;
            targetState.awaitingFirstPaint = true;
          });
          this._notifyWaiters(tabId, { type: "navigation", method });
        }
        break;
      }

      case "Page.frameNavigated": {
        const frame = params.frame;
        if (!frame) break;
        if (isRootSource && !frame.parentId) {
          this._applyLifecycleUpdate(tabId, (targetState) => {
            const loaderChanged = Boolean(
              frame.loaderId && targetState.loaderId && frame.loaderId !== targetState.loaderId,
            );
            targetState.mainFrameId = frame.id ?? targetState.mainFrameId;
            targetState.loaderId = frame.loaderId ?? targetState.loaderId;
            targetState.url = frame.url ?? targetState.url;
            targetState.committed = true;
            if (loaderChanged) {
              targetState.painted = false;
              targetState.awaitingFirstPaint = true;
              if ("accessibilityRevision" in targetState) {
                targetState.accessibilityRevision = null;
                targetState.snapshotId = null;
              }
            }
          });
          this._notifyWaiters(tabId, { type: "navigation", method });
        }
        for (const state of this._statesForTab(tabId)) {
          if (frame.id) {
            const existing = state.frames.get(frame.id) || {};
            state.frames.set(frame.id, {
              ...existing,
              frameId: frame.id,
              parentFrameId: frame.parentId ?? existing.parentFrameId ?? null,
              target: source,
              loaderId: frame.loaderId ?? existing.loaderId ?? null,
              url: frame.url ?? existing.url ?? "",
              name: frame.name ?? existing.name ?? "",
            });
          }
        }
        break;
      }

      case "Page.navigatedWithinDocument": {
        const live = this._getTabLive(tabId);
        if (isRootSource && (!live.mainFrameId || !params.frameId || params.frameId === live.mainFrameId)) {
          this._applyLifecycleUpdate(tabId, (targetState) => {
            if (params.url) targetState.url = params.url;
            targetState.loading = false;
            targetState.committed = true;
            targetState.painted = true;
            targetState.awaitingFirstPaint = false;
          });
          this._notifyWaiters(tabId, { type: "navigation", method });
          this._notifyWaiters(tabId, { type: "paint", method });
        }
        break;
      }

      case "Page.frameDetached": {
        if (params.frameId) {
          for (const state of this._statesForTab(tabId)) {
            state.frames.delete(params.frameId);
          }
        }
        break;
      }

      case "Page.lifecycleEvent": {
        const live = this._getTabLive(tabId);
        const isMain = isRootSource && (!live.mainFrameId || !params.frameId || params.frameId === live.mainFrameId);
        if (!isMain) break;
        const name = params.name;
        if (name === "commit") {
          this._applyLifecycleUpdate(tabId, (targetState) => {
            targetState.committed = true;
          });
          this._notifyWaiters(tabId, { type: "navigation", method, name });
        } else if (name === "firstPaint" || name === "firstContentfulPaint" || name === "firstMeaningfulPaint") {
          this._applyLifecycleUpdate(tabId, (targetState) => {
            targetState.painted = true;
            targetState.awaitingFirstPaint = false;
          });
          this._notifyWaiters(tabId, { type: "paint", method, name });
        } else if (name === "DOMContentLoaded" || name === "load" || name === "networkAlmostIdle" || name === "networkIdle") {
          this._applyLifecycleUpdate(tabId, (targetState) => {
            targetState.loading = false;
            targetState.committed = true;
          });
          this._notifyWaiters(tabId, { type: "navigation", method, name });
        } else if (name === "BackForwardCacheRestore") {
          this._applyLifecycleUpdate(tabId, (targetState) => {
            targetState.loading = false;
            targetState.committed = true;
            targetState.painted = true;
            targetState.awaitingFirstPaint = false;
          });
          this._notifyWaiters(tabId, { type: "navigation", method, name });
          this._notifyWaiters(tabId, { type: "paint", method, name });
        }
        break;
      }

      case "Page.domContentEventFired":
      case "Page.loadEventFired":
      case "Page.frameStoppedLoading": {
        const live = this._getTabLive(tabId);
        if (
          isRootSource &&
          (method !== "Page.frameStoppedLoading" || !live.mainFrameId || !params.frameId || params.frameId === live.mainFrameId)
        ) {
          this._applyLifecycleUpdate(tabId, (targetState) => {
            targetState.loading = false;
            targetState.committed = true;
          });
          this._notifyWaiters(tabId, { type: "navigation", method });
        }
        break;
      }

      case "Page.javascriptDialogOpening": {
        this._notifyWaiters(tabId, { type: "dialog", method });
        break;
      }

      case "Page.javascriptDialogClosed": {
        this._applyLifecycleUpdate(tabId, (targetState) => {
          targetState.lastAXUpdateMs = now;
        });
        this._notifyWaiters(tabId, { type: "dialogClosed", method });
        break;
      }

      case "Target.detachedFromTarget": {
        const detachedSessionId = params.sessionId;
        if (typeof detachedSessionId === "string" && detachedSessionId) {
          const tKey = `${tabId}:${detachedSessionId}`;
          for (const state of this._statesForTab(tabId)) {
            state.targets.delete(tKey);
            for (const [fId, info] of [...state.frames.entries()]) {
              if (info.target?.sessionId === detachedSessionId) {
                state.frames.delete(fId);
              }
            }
          }
        }
        break;
      }

      default:
        break;
    }
  }

  _handleTabDetached(event) {
    const tabId = event?.tabId;
    if (!Number.isInteger(tabId)) return;
    this._tabLive.delete(tabId);
    for (const state of this._statesForTab(tabId)) {
      state.loading = false;
      state.awaitingFirstPaint = false;
      state.targets.clear();
      state.frames.clear();
      state.pendingDeferredLoads.clear();
      state.accessibilityRevision = null;
      state.snapshotId = null;
    }
    this._notifyWaiters(tabId, { type: "detached" });
  }

  /**
   * Register a deferred navigation promise (e.g. from batched clicks) that
   * will be awaited before the next `capture()` on `(sessionId, tabId)`.
   */
  trackDeferredPageLoad(tabId, promise, sessionId = "default") {
    if (!promise || typeof promise.then !== "function") return;
    const state = this._getState(tabId, sessionId);
    const tracked = Promise.resolve(promise).catch(() => {});
    state.pendingDeferredLoads.add(tracked);
    tracked.finally(() => {
      state.pendingDeferredLoads.delete(tracked);
    });
  }

  async _awaitDeferredLoads(state) {
    if (state.pendingDeferredLoads.size === 0) return;
    const pending = [...state.pendingDeferredLoads];
    state.pendingDeferredLoads.clear();
    await Promise.allSettled(pending);
  }

  async _waitForNavigation(tabId, state) {
    if (!state.loading || this.cdp?.getJsDialog?.(tabId)) return;
    await new Promise((resolve) => {
      let done = false;
      let timer = null;
      let unsubscribe = () => {};
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        unsubscribe();
        resolve();
      };
      unsubscribe = this._addWaiter(tabId, (info) => {
        if (
          !state.loading ||
          info.type === "dialog" ||
          info.type === "detached" ||
          info.type === "disposed"
        ) {
          finish();
        }
      });
      timer = unrefTimer(setTimeout(finish, this.navigationTimeoutMs));
      if (!state.loading || this.cdp?.getJsDialog?.(tabId)) finish();
    });
  }

  async _waitForFirstPaint(tabId, state) {
    if (!state.awaitingFirstPaint || state.painted || this.cdp?.getJsDialog?.(tabId)) {
      return;
    }
    await new Promise((resolve) => {
      let done = false;
      let timer = null;
      let unsubscribe = () => {};
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        unsubscribe();
        state.awaitingFirstPaint = false;
        resolve();
      };
      unsubscribe = this._addWaiter(tabId, (info) => {
        if (
          state.painted ||
          info.type === "paint" ||
          info.type === "dialog" ||
          info.type === "detached" ||
          info.type === "disposed"
        ) {
          finish();
        }
      });
      timer = unrefTimer(setTimeout(finish, this.firstPaintTimeoutMs));
      if (state.painted || !state.awaitingFirstPaint || this.cdp?.getJsDialog?.(tabId)) finish();
    });
  }

  async _waitForAXQuiet(tabId, state, { justEnabledAx = false } = {}) {
    if (this.cdp?.getJsDialog?.(tabId)) return;
    const quietMs = Math.max(0, Number(this.axQuietWindowMs) || 0);
    const maxMs = Math.max(quietMs, Number(this.axQuietMaxMs) || 750);
    if (quietMs === 0) return;

    const now = Date.now();
    const recentlyActive = state.lastAXUpdateMs > 0 && (now - state.lastAXUpdateMs) < quietMs;
    if (!recentlyActive && !justEnabledAx) return;

    await new Promise((resolve) => {
      let done = false;
      let quietTimer = null;
      let maxTimer = null;
      let unsubscribe = () => {};

      const finish = () => {
        if (done) return;
        done = true;
        if (quietTimer) clearTimeout(quietTimer);
        if (maxTimer) clearTimeout(maxTimer);
        unsubscribe();
        resolve();
      };

      const armQuietTimer = (delay) => {
        if (done) return;
        if (quietTimer) clearTimeout(quietTimer);
        quietTimer = unrefTimer(setTimeout(finish, Math.max(0, delay)));
      };

      unsubscribe = this._addWaiter(tabId, (info) => {
        if (info.type === "dialog" || info.type === "detached" || info.type === "disposed") {
          finish();
          return;
        }
        if (info.type === "ax") {
          armQuietTimer(quietMs);
        }
      });

      maxTimer = unrefTimer(setTimeout(finish, maxMs));
      const initialDelay = recentlyActive
        ? Math.max(0, quietMs - (now - state.lastAXUpdateMs))
        : quietMs;
      armQuietTimer(initialDelay);
    });
  }

  async _ensureAccessibilityEnabled(state, target) {
    const key = targetKeyOf(target);
    let entry = state.targets.get(key);
    if (entry?.axEnabled) {
      return false;
    }
    await this.cdp.callTarget(target, "Accessibility.enable", {});
    entry = { target, axEnabled: true, axLoaded: false };
    state.targets.set(key, entry);
    return true;
  }

  async _invokeScreenshot(tabId, options) {
    if (typeof this.captureScreenshot !== "function") {
      return { unavailable: true };
    }
    try {
      const result = this.captureScreenshot.name === "captureTabScreenshot"
        ? await this.captureScreenshot(this.cdp, tabId, options)
        : await this.captureScreenshot(tabId, options);
      if (result && typeof result.data === "string" && result.data.length > 0) {
        return {
          unavailable: false,
          data: result.data,
          mimeType: result.mimeType || (options.format === "png" ? "image/png" : "image/jpeg"),
        };
      }
      return { unavailable: true };
    } catch {
      return { unavailable: true };
    }
  }

  async _collectDocuments(tabId, state) {
    const warnings = [];
    const collectedFrames = [];
    const metadataByFrameId = new Map();
    const visitedTargets = new Set();
    const seenFrameIds = new Set();

    const childTargetsByFrameId = new Map();
    const knownChildTargets = typeof this.cdp.getChildTargets === "function"
      ? this.cdp.getChildTargets(tabId)
      : [];
    for (const child of knownChildTargets) {
      if (child.frameId) childTargetsByFrameId.set(child.frameId, child);
      if (child.targetId) childTargetsByFrameId.set(child.targetId, child);
    }

    const resolveOwner = async (parentTarget, childFrameId, ownerByChildFrameId) => {
      const fromSnapshot = ownerByChildFrameId.get(childFrameId);
      if (fromSnapshot) return fromSnapshot;
      try {
        const res = await this.cdp.callTarget(parentTarget, "DOM.getFrameOwner", { frameId: childFrameId });
        if (Number.isInteger(res?.backendNodeId)) {
          return { ownerBackendNodeId: res.backendNodeId, size: null };
        }
      } catch {
        // Not all targets/frames allow DOM.getFrameOwner.
      }
      return { ownerBackendNodeId: null, size: null };
    };

    const collectTarget = async (target, hostParentFrameId, hostOwnerBackendNodeId, hostOwnerSize) => {
      const tKey = targetKeyOf(target);
      if (visitedTargets.has(tKey)) return;
      visitedTargets.add(tKey);

      const isRootTarget = !target.sessionId;
      let frameTreeResult;
      try {
        frameTreeResult = await this.cdp.callTarget(target, "Page.getFrameTree", {});
      } catch (error) {
        if (isRootTarget) throw error;
        warnings.push(`Failed to read frame tree for child target ${target.sessionId}: ${error?.message || error}`);
        return;
      }

      const rootTree = frameTreeResult?.frameTree;
      if (!rootTree?.frame) return;

      let snapshotParsed = { metadataByFrameId: new Map(), ownerByChildFrameId: new Map() };
      try {
        const domSnapshot = await this.cdp.callTarget(target, "DOMSnapshot.captureSnapshot", {
          computedStyles: ["opacity", "overlay"],
          includePaintOrder: false,
          includeDOMRects: false,
        });
        snapshotParsed = parseDomSnapshot(domSnapshot);
        for (const [fId, meta] of snapshotParsed.metadataByFrameId.entries()) {
          metadataByFrameId.set(fId, meta);
        }
      } catch (error) {
        warnings.push(`DOMSnapshot unavailable for ${isRootTarget ? "main frame" : target.sessionId}: ${error?.message || error}`);
      }

      if (!isRootTarget) {
        try {
          await this._ensureAccessibilityEnabled(state, target);
        } catch {
          // Best-effort enable on OOPIF target.
        }
      }

      if (isRootTarget) {
        state.mainFrameId = rootTree.frame.id ?? state.mainFrameId;
        state.loaderId = rootTree.frame.loaderId ?? state.loaderId;
        if (rootTree.frame.url) state.url = rootTree.frame.url;
        const live = this._getTabLive(tabId);
        live.mainFrameId = state.mainFrameId;
        live.loaderId = state.loaderId;
        live.url = state.url;
      }

      const walkFrameTree = async (node, parentFrameId, isTargetRoot) => {
        const f = node?.frame;
        if (!f?.id) return;

        // If this child frame belongs to a separately attached OOPIF target, traverse that target instead.
        if (!isTargetRoot) {
          const oopif = childTargetsByFrameId.get(f.id);
          if (oopif && oopif.sessionId && oopif.sessionId !== target.sessionId) {
            const ownerInfo = await resolveOwner(target, f.id, snapshotParsed.ownerByChildFrameId);
            await collectTarget(
              { tabId, sessionId: oopif.sessionId },
              parentFrameId,
              ownerInfo.ownerBackendNodeId,
              ownerInfo.size,
            );
            return;
          }
        }

        let ownerBackendNodeId = null;
        let size = null;
        if (isTargetRoot && !isRootTarget) {
          ownerBackendNodeId = hostOwnerBackendNodeId;
          size = hostOwnerSize;
        } else if (!isTargetRoot) {
          const ownerInfo = await resolveOwner(target, f.id, snapshotParsed.ownerByChildFrameId);
          ownerBackendNodeId = ownerInfo.ownerBackendNodeId;
          size = ownerInfo.size;
        }

        if (!seenFrameIds.has(f.id)) {
          seenFrameIds.add(f.id);
          collectedFrames.push({
            frameId: f.id,
            parentFrameId: parentFrameId ?? f.parentId ?? null,
            target,
            loaderId: f.loaderId ?? null,
            ownerBackendNodeId,
            size,
            url: f.url ?? "",
            name: f.name ?? "",
          });
        }

        if (Array.isArray(node.childFrames)) {
          for (const childNode of node.childFrames) {
            await walkFrameTree(childNode, f.id, false);
          }
        }
      };

      await walkFrameTree(
        rootTree,
        isRootTarget ? null : (rootTree.frame.parentId ?? hostParentFrameId ?? state.mainFrameId),
        true,
      );
    };

    await collectTarget({ tabId }, null, null, null);

    // Traverse any attached OOPIF child targets that were not listed inside parent Page.getFrameTree.
    for (const child of knownChildTargets) {
      if (!child.sessionId || child.type !== "iframe") continue;
      const childTarget = { tabId, sessionId: child.sessionId };
      if (visitedTargets.has(targetKeyOf(childTarget))) continue;
      let ownerBackendNodeId = null;
      try {
        const res = await this.cdp.callTarget({ tabId }, "DOM.getFrameOwner", {
          frameId: child.frameId || child.targetId,
        });
        if (Number.isInteger(res?.backendNodeId)) {
          ownerBackendNodeId = res.backendNodeId;
        }
      } catch {
        // Owner lookup is best-effort.
      }
      await collectTarget(childTarget, state.mainFrameId, ownerBackendNodeId, null);
    }

    // Fetch AX tree for every collected frame.
    const documents = [];
    const nextFramesMap = new Map();

    for (const frameInfo of collectedFrames) {
      let activeTarget = frameInfo.target;
      let nodes = null;

      try {
        const axRes = await this.cdp.callTarget(activeTarget, "Accessibility.getFullAXTree", {
          frameId: frameInfo.frameId,
        });
        nodes = Array.isArray(axRes?.nodes) ? axRes.nodes : [];
      } catch (firstError) {
        // Child frame may have migrated to an OOPIF; attempt lookup/attach.
        if (frameInfo.parentFrameId && typeof this.cdp.targetForFrameOrAttach === "function") {
          try {
            const oopifTarget = await this.cdp.targetForFrameOrAttach(tabId, frameInfo.frameId);
            if (oopifTarget?.sessionId && oopifTarget.sessionId !== activeTarget.sessionId) {
              activeTarget = oopifTarget;
              frameInfo.target = oopifTarget;
              try {
                await this._ensureAccessibilityEnabled(state, oopifTarget);
              } catch {
                // Continue even if enable fails.
              }
              const retryRes = await this.cdp.callTarget(oopifTarget, "Accessibility.getFullAXTree", {
                frameId: frameInfo.frameId,
              });
              nodes = Array.isArray(retryRes?.nodes) ? retryRes.nodes : [];
            }
          } catch {
            // Fall through to fallback/warning below.
          }
        }

        // Main frame fallback without explicit frameId for compatibility with older targets.
        if (nodes === null && !frameInfo.parentFrameId) {
          try {
            const fallbackRes = await this.cdp.callTarget(activeTarget, "Accessibility.getFullAXTree", {});
            nodes = Array.isArray(fallbackRes?.nodes) ? fallbackRes.nodes : [];
          } catch {
            throw firstError;
          }
        }

        if (nodes === null) {
          warnings.push(`Skipped frame ${frameInfo.frameId}: ${firstError?.message || firstError}`);
          continue;
        }
      }

      nextFramesMap.set(frameInfo.frameId, frameInfo);
      documents.push({
        frame: frameInfo,
        nodes,
        metadata: metadataByFrameId.get(frameInfo.frameId) ?? new Map(),
      });
    }

    state.frames = nextFramesMap;
    return { documents, warnings };
  }

  async capture(
    tabId,
    {
      content = "axState",
      disableDiffing = false,
      fullPage = false,
      clip = null,
      format = "jpeg",
      quality = 80,
      sessionId = "default",
      debuggerSessionId = null,
    } = {},
  ) {
    if (!["axState", "screenshot", "axStateAndScreenshot"].includes(content)) {
      throw codedError(
        "invalid_request",
        "content must be axState, screenshot, or axStateAndScreenshot",
      );
    }

    const wantsAx = content === "axState" || content === "axStateAndScreenshot";
    const wantsScreenshot = content === "screenshot" || content === "axStateAndScreenshot";
    const state = this._getState(tabId, sessionId);

    const hadDeferredLoads = state.pendingDeferredLoads.size > 0;
    await this._awaitDeferredLoads(state);
    await this.cdp.ensureAttached(tabId, { sessionId, debuggerSessionId });

    const tabMeta = typeof this.getTab === "function"
      ? await this.getTab(tabId)
      : { id: tabId, title: "", url: state.url || "" };
    const tab = {
      id: tabId,
      title: String(tabMeta?.title ?? ""),
      url: String(tabMeta?.url ?? state.url ?? ""),
    };

    const buildDialogResponse = async (jsDialog) => {
      const response = {
        tabId,
        title: tab.title,
        url: tab.url,
      };

      const axWork = wantsAx
        ? Promise.resolve().then(() => {
          const snapshot = normalizeAxSnapshot({
            tab,
            documents: [{
              frame: {
                frameId: state.mainFrameId || "main",
                parentFrameId: null,
                target: { tabId },
                loaderId: state.loaderId,
                ownerBackendNodeId: null,
                size: null,
              },
              nodes: [],
              metadata: new Map(),
            }],
            jsDialog,
          });
          const revision = buildAxRevision(
            state.accessibilityRevision,
            snapshot,
            { mode: disableDiffing ? "full" : "auto" },
          );
          state.accessibilityRevision = revision;
          state.snapshotId = revision.id;
          return revision;
        })
        : Promise.resolve(null);

      const shotWork = wantsScreenshot
        ? this._invokeScreenshot(tabId, {
          fullPage,
          clip,
          format,
          quality,
          sessionId,
          debuggerSessionId,
          timeoutMs: 1200,
        })
        : Promise.resolve(null);

      const [revision, shot] = await Promise.all([axWork, shotWork]);
      if (revision) {
        response.state = revision.text;
        response.snapshotId = revision.id;
        response.isDiff = revision.isDiff;
        response.elementCount = revision.elementCount;
      }
      if (wantsScreenshot) {
        if (shot && !shot.unavailable) {
          response.data = shot.data;
          response.mimeType = shot.mimeType;
        } else {
          response.screenshotUnavailable = true;
        }
      }
      return response;
    };

    // Fast-path when a modal JS dialog is already open (avoids CDP renderer freeze).
    const initialDialog = this.cdp?.getJsDialog?.(tabId);
    if (initialDialog) {
      return buildDialogResponse(initialDialog);
    }

    let justEnabledAx = false;
    if (wantsAx) {
      justEnabledAx = await this._ensureAccessibilityEnabled(state, { tabId });
    }

    const neededSettleWait = hadDeferredLoads || state.loading || state.awaitingFirstPaint;
    await this._waitForNavigation(tabId, state);
    await this._waitForFirstPaint(tabId, state);
    if (wantsAx) {
      await this._waitForAXQuiet(tabId, state, { justEnabledAx });
    }

    // Re-check dialog in case one opened while waiting for navigation/paint.
    const postSettleDialog = this.cdp?.getJsDialog?.(tabId);
    if (postSettleDialog) {
      return buildDialogResponse(postSettleDialog);
    }

    // Refresh tab metadata if navigation or deferred loads may have updated title/url.
    let finalTab = tab;
    if (neededSettleWait && typeof this.getTab === "function") {
      try {
        const refreshed = await this.getTab(tabId);
        if (refreshed) {
          finalTab = {
            id: tabId,
            title: String(refreshed.title ?? tab.title),
            url: String(refreshed.url ?? state.url ?? tab.url),
          };
        }
      } catch {
        // Keep initial tab metadata if lookup fails.
      }
    }

    const axPromise = wantsAx
      ? this._collectDocuments(tabId, state).then(({ documents, warnings }) => {
        const snapshot = normalizeAxSnapshot({
          tab: finalTab,
          documents,
          warnings,
          jsDialog: null,
        });
        const revision = buildAxRevision(
          state.accessibilityRevision,
          snapshot,
          { mode: disableDiffing ? "full" : "auto" },
        );
        state.accessibilityRevision = revision;
        state.snapshotId = revision.id;
        return revision;
      })
      : Promise.resolve(null);

    const screenshotPromise = wantsScreenshot
      ? this._invokeScreenshot(tabId, {
        fullPage,
        clip,
        format,
        quality,
        sessionId,
        debuggerSessionId,
      })
      : Promise.resolve(null);

    const [revision, shot] = await Promise.all([axPromise, screenshotPromise]);

    const response = {
      tabId,
      title: finalTab.title,
      url: finalTab.url,
    };

    if (revision) {
      response.state = revision.text;
      response.snapshotId = revision.id;
      response.isDiff = revision.isDiff;
      response.elementCount = revision.elementCount;
    }

    if (wantsScreenshot) {
      if (shot && !shot.unavailable) {
        response.data = shot.data;
        response.mimeType = shot.mimeType;
      } else {
        response.screenshotUnavailable = true;
      }
    }

    return response;
  }

  targetForElement(tabId, elementIndex, sessionId = "default") {
    const key = stateKey(sessionId, tabId);
    const state = this._states.get(key);
    const identity = state?.accessibilityRevision?.identityForElement(elementIndex) ?? null;
    if (!identity) {
      throw codedError(
        "ax_target_not_found",
        `Accessibility element [${elementIndex}] was not found in tab ${tabId}`,
        { tabId, elementIndex, sessionId: String(sessionId || "default") },
      );
    }
    return identity;
  }

  frameForId(tabId, frameId, sessionId = "default") {
    const key = stateKey(sessionId, tabId);
    const state = this._states.get(key);
    const frame = state?.frames.get(frameId);
    return frame ? { ...frame } : null;
  }

  clearTab(tabId) {
    this._tabLive.delete(tabId);
    for (const [key, state] of [...this._states.entries()]) {
      if (state.tabId === tabId) {
        state.pendingDeferredLoads.clear();
        this._states.delete(key);
      }
    }
    this._notifyWaiters(tabId, { type: "cleared" });
  }

  clearSession(sessionId = "default") {
    const sessionKey = String(sessionId || "default");
    for (const [key, state] of [...this._states.entries()]) {
      if (state.sessionId === sessionKey) {
        state.pendingDeferredLoads.clear();
        this._states.delete(key);
      }
    }
  }
}
