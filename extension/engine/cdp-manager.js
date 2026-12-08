/**
 * Clean-room Persistent Turn/Session Chrome Debugger Protocol (CDP) Manager.
 *
 * Pure ES module (no Node-only imports). Manages one persistent debugger
 * attachment per tab across a session/turn, optional reuse of an existing
 * Raw/network root debugger session, OOPIF child target tracking, JS dialog
 * tracking, and navigation load event classification.
 */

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

function withTimeout(promise, timeoutMs, code, message) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise;
  }
  return new Promise((resolve, reject) => {
    const timer = unrefTimer(setTimeout(() => {
      reject(codedError(code, message));
    }, timeoutMs));
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function assertValidTabId(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) {
    throw codedError("invalid_tab_id", "tabId must be a non-negative integer");
  }
}

export class CdpManager {
  constructor({
    chromeApi = globalThis.chrome,
    acquireTabAccess = null,
    releaseTabAccess = null,
    getExistingRootSession = null,
    protocolVersion = "1.3",
    defaultIdleTtlMs = 5 * 60_000,
  } = {}) {
    this.chromeApi = chromeApi;
    this.acquireTabAccess = acquireTabAccess;
    this.releaseTabAccess = releaseTabAccess;
    this.getExistingRootSession = getExistingRootSession;
    this.protocolVersion = protocolVersion;
    this.defaultIdleTtlMs = defaultIdleTtlMs;

    /** @type {Map<number, object>} */
    this._attachments = new Map();
    /** @type {Map<number, Promise<object>>} */
    this._pendingAttaches = new Map();
    /** @type {Map<string, Set<number>>} */
    this._sessionTabs = new Map();
    /** @type {Map<string, number>} */
    this._childSessionToTabId = new Map();
    /** @type {Map<number, object>} */
    this._jsDialogs = new Map();
    /** @type {Map<string, Set<Function>>} */
    this._listeners = new Map([
      ["event", new Set()],
      ["tabAttached", new Set()],
      ["tabDetached", new Set()],
    ]);
  }

  on(event, fn) {
    if (typeof fn !== "function") return this;
    let set = this._listeners.get(event);
    if (!set) {
      set = new Set();
      this._listeners.set(event, set);
    }
    set.add(fn);
    return this;
  }

  off(event, fn) {
    const set = this._listeners.get(event);
    if (set) set.delete(fn);
    return this;
  }

  _emit(event, payload) {
    const set = this._listeners.get(event);
    if (!set || set.size === 0) return;
    for (const listener of [...set]) {
      try {
        listener(payload);
      } catch {
        // Isolate listener failures so other subscribers still receive events.
      }
    }
  }

  isTabAttached(tabId) {
    return this._attachments.has(tabId);
  }

  getAttachmentInfo(tabId) {
    const attachment = this._attachments.get(tabId);
    if (!attachment) return null;
    return {
      tabId: attachment.tabId,
      borrowedRoot: Boolean(attachment.borrowedRoot),
      debuggerSessionId: attachment.debuggerSessionId,
      inFlight: attachment.inFlight,
      lastUsedAt: attachment.lastUsedAt,
      sessions: [...attachment.sessions],
      childTargetCount: attachment.childTargets.size,
    };
  }

  getSessionTabs(sessionId = "default") {
    const tabs = this._sessionTabs.get(String(sessionId));
    return tabs ? [...tabs] : [];
  }

  getChildTargets(tabId) {
    const attachment = this._attachments.get(tabId);
    if (!attachment) return [];
    return [...attachment.childTargets.values()].map((child) => ({ ...child }));
  }

  getJsDialog(tabId) {
    const dialog = this._jsDialogs.get(tabId);
    return dialog ? { ...dialog } : null;
  }

  _linkSessionTab(sessionId, tabId) {
    const key = String(sessionId || "default");
    let tabs = this._sessionTabs.get(key);
    if (!tabs) {
      tabs = new Set();
      this._sessionTabs.set(key, tabs);
    }
    tabs.add(tabId);
    const attachment = this._attachments.get(tabId);
    if (attachment) {
      attachment.sessions.add(key);
    }
  }

  _touchAttachment(attachment) {
    if (!attachment) return;
    attachment.lastUsedAt = Date.now();
    this._scheduleIdleTimer(attachment);
  }

  _clearIdleTimer(attachment) {
    if (attachment?.idleTimer) {
      clearTimeout(attachment.idleTimer);
      attachment.idleTimer = null;
    }
  }

  _scheduleIdleTimer(attachment) {
    this._clearIdleTimer(attachment);
    if (!Number.isFinite(this.defaultIdleTtlMs) || this.defaultIdleTtlMs <= 0) {
      return;
    }
    attachment.idleTimer = unrefTimer(setTimeout(() => {
      if (this._attachments.get(attachment.tabId) !== attachment) return;
      if (attachment.inFlight > 0) {
        this._scheduleIdleTimer(attachment);
        return;
      }
      void this.detachTab(attachment.tabId, "idle_timeout");
    }, this.defaultIdleTtlMs));
  }

  _registerChildTarget(tabId, sessionId, targetInfo = {}) {
    if (typeof sessionId !== "string" || !sessionId) return null;
    const attachment = this._attachments.get(tabId);
    if (!attachment) return null;
    const targetId = typeof targetInfo.targetId === "string" ? targetInfo.targetId : sessionId;
    const child = {
      tabId,
      sessionId,
      targetId,
      frameId: typeof targetInfo.frameId === "string" ? targetInfo.frameId : targetId,
      type: typeof targetInfo.type === "string" ? targetInfo.type : "iframe",
      url: typeof targetInfo.url === "string" ? targetInfo.url : "",
    };
    attachment.childTargets.set(sessionId, child);
    this._childSessionToTabId.set(sessionId, tabId);
    return child;
  }

  _unregisterChildTarget(tabId, sessionId) {
    if (typeof sessionId !== "string" || !sessionId) return;
    const resolvedTabId = tabId ?? this._childSessionToTabId.get(sessionId);
    this._childSessionToTabId.delete(sessionId);
    if (resolvedTabId != null) {
      const attachment = this._attachments.get(resolvedTabId);
      attachment?.childTargets.delete(sessionId);
    }
  }

  async _releaseAccess(attachment, reason) {
    if (!attachment || attachment.accessReleased) return;
    attachment.accessReleased = true;
    try {
      if (typeof attachment.releaseAccess === "function") {
        await attachment.releaseAccess(reason);
      }
    } catch {
      // Best-effort cleanup.
    }
    try {
      if (typeof this.releaseTabAccess === "function") {
        await this.releaseTabAccess(attachment.tabId, {
          reason,
          borrowedRoot: attachment.borrowedRoot,
          debuggerSessionId: attachment.debuggerSessionId,
        });
      }
    } catch {
      // Best-effort cleanup.
    }
  }

  async _rawSendCommand(target, method, params = {}, timeoutMs = 15000) {
    const dbg = this.chromeApi?.debugger;
    if (!dbg || typeof dbg.sendCommand !== "function") {
      throw codedError("cdp_not_supported", "Chrome debugger API is unavailable");
    }
    const callPromise = dbg.sendCommand(target, method, params);
    const result = await withTimeout(
      callPromise,
      timeoutMs,
      "cdp_timeout",
      `CDP command ${method} timed out after ${timeoutMs}ms`,
    );
    return result ?? {};
  }

  async _enableDomains(tabId, timeoutMs) {
    const rootTarget = { tabId };
    await this._rawSendCommand(rootTarget, "Page.enable", {}, timeoutMs);
    await this._rawSendCommand(rootTarget, "Page.setLifecycleEventsEnabled", { enabled: true }, timeoutMs);
    try {
      await this._rawSendCommand(rootTarget, "Emulation.setFocusEmulationEnabled", { enabled: true }, timeoutMs);
    } catch {
      // Some restricted targets or older Chromium builds reject focus emulation; continue cleanly.
    }

    try {
      await this._rawSendCommand(
        rootTarget,
        "Target.setAutoAttach",
        { autoAttach: true, flatten: true, waitForDebuggerOnStart: false },
        timeoutMs,
      );
    } catch {
      try {
        await this._rawSendCommand(
          rootTarget,
          "Target.setAutoAttach",
          {
            autoAttach: true,
            flatten: true,
            waitForDebuggerOnStart: false,
            filter: [{ type: "iframe", exclude: false }],
          },
          timeoutMs,
        );
      } catch {
        // OOPIF auto-attach is best-effort if the target/mock does not support Target.setAutoAttach.
      }
    }
  }

  /**
   * Ensure a persistent CDP attachment exists for `tabId` and associate it with `sessionId`.
   */
  async ensureAttached(
    tabId,
    { sessionId = "default", debuggerSessionId = null, timeoutMs = 15000 } = {},
  ) {
    assertValidTabId(tabId);
    const sessionKey = String(sessionId || "default");

    const existingAttachment = this._attachments.get(tabId);
    if (existingAttachment) {
      if (
        debuggerSessionId != null &&
        existingAttachment.borrowedRoot &&
        existingAttachment.debuggerSessionId &&
        existingAttachment.debuggerSessionId !== debuggerSessionId &&
        typeof this.getExistingRootSession === "function"
      ) {
        const matched = await this.getExistingRootSession(tabId, debuggerSessionId);
        if (!matched) {
          throw codedError(
            "debugger_session_mismatch",
            `debuggerSessionId does not hold tab ${tabId}`,
          );
        }
      }
      this._linkSessionTab(sessionKey, tabId);
      this._touchAttachment(existingAttachment);
      return {
        tabId,
        target: { tabId },
        reused: true,
        borrowedRoot: existingAttachment.borrowedRoot,
        sessions: [...existingAttachment.sessions],
      };
    }

    const inflight = this._pendingAttaches.get(tabId);
    if (inflight) {
      await inflight;
      const attached = this._attachments.get(tabId);
      if (!attached) {
        throw codedError("cdp_detached", `Tab ${tabId} detached while attaching`);
      }
      this._linkSessionTab(sessionKey, tabId);
      this._touchAttachment(attached);
      return {
        tabId,
        target: { tabId },
        reused: true,
        borrowedRoot: attached.borrowedRoot,
        sessions: [...attached.sessions],
      };
    }

    const attachPromise = (async () => {
      let borrowedRoot = false;
      let releaseAccess = null;
      let chromeAttached = false;

      if (debuggerSessionId != null && typeof this.getExistingRootSession === "function") {
        const existingRoot = await this.getExistingRootSession(tabId, debuggerSessionId);
        if (!existingRoot) {
          throw codedError(
            "debugger_session_mismatch",
            `debuggerSessionId does not hold tab ${tabId}`,
          );
        }
        borrowedRoot = true;
        if (typeof existingRoot === "function") {
          releaseAccess = existingRoot;
        } else if (typeof existingRoot?.release === "function") {
          releaseAccess = existingRoot.release;
        }
      } else if (typeof this.acquireTabAccess === "function") {
        const access = await this.acquireTabAccess(tabId, {
          sessionId: sessionKey,
          debuggerSessionId,
        });
        if (typeof access === "function") {
          releaseAccess = access;
        } else if (access && typeof access === "object") {
          if (typeof access.release === "function") releaseAccess = access.release;
          if (access.root != null) borrowedRoot = true;
        }
      }

      const attachment = {
        tabId,
        borrowedRoot,
        debuggerSessionId: debuggerSessionId ?? null,
        releaseAccess,
        accessReleased: false,
        sessions: new Set([sessionKey]),
        childTargets: new Map(),
        mainFrameId: null,
        inFlight: 0,
        lastUsedAt: Date.now(),
        idleTimer: null,
      };

      try {
        if (!borrowedRoot) {
          const dbg = this.chromeApi?.debugger;
          if (!dbg || typeof dbg.attach !== "function" || typeof dbg.sendCommand !== "function") {
            throw codedError("cdp_not_supported", "Chrome debugger API is unavailable");
          }
          await withTimeout(
            dbg.attach({ tabId }, this.protocolVersion),
            timeoutMs,
            "cdp_attach_timeout",
            `Attaching debugger to tab ${tabId} timed out after ${timeoutMs}ms`,
          );
          chromeAttached = true;
        }

        // Register before domain setup so events arriving during enable are captured.
        this._attachments.set(tabId, attachment);
        this._linkSessionTab(sessionKey, tabId);

        await this._enableDomains(tabId, timeoutMs);

        // Ensure tab wasn't detached mid-setup.
        if (this._attachments.get(tabId) !== attachment) {
          throw codedError("cdp_detached", `Tab ${tabId} was detached during setup`);
        }

        this._touchAttachment(attachment);
        this._emit("tabAttached", {
          tabId,
          sessionId: sessionKey,
          reused: false,
          borrowedRoot,
        });

        return {
          tabId,
          target: { tabId },
          reused: false,
          borrowedRoot,
          sessions: [...attachment.sessions],
        };
      } catch (error) {
        if (this._attachments.get(tabId) === attachment) {
          this._clearIdleTimer(attachment);
          this._attachments.delete(tabId);
        }
        const sessionSet = this._sessionTabs.get(sessionKey);
        if (sessionSet) {
          sessionSet.delete(tabId);
          if (sessionSet.size === 0) this._sessionTabs.delete(sessionKey);
        }
        if (chromeAttached && this.chromeApi?.debugger?.detach) {
          try {
            await this.chromeApi.debugger.detach({ tabId });
          } catch {
            // Best-effort detach after failed setup.
          }
        }
        await this._releaseAccess(attachment, "attach_failed");
        if (typeof error?.code === "string") throw error;
        throw codedError(
          "cdp_attach_failed",
          error instanceof Error ? error.message : String(error),
        );
      }
    })();

    this._pendingAttaches.set(tabId, attachPromise);
    try {
      return await attachPromise;
    } finally {
      if (this._pendingAttaches.get(tabId) === attachPromise) {
        this._pendingAttaches.delete(tabId);
      }
    }
  }

  _normalizeCommandTarget(target) {
    if (Number.isInteger(target)) {
      return { debuggee: { tabId: target }, tabId: target, sessionId: null };
    }
    if (!target || typeof target !== "object") {
      throw codedError("invalid_target", "CDP target must specify tabId or sessionId");
    }
    const hasSession = typeof target.sessionId === "string" && target.sessionId.length > 0;
    const resolvedTabId = Number.isInteger(target.tabId)
      ? target.tabId
      : (hasSession ? (this._childSessionToTabId.get(target.sessionId) ?? null) : null);

    if (hasSession) {
      const debuggee = resolvedTabId != null
        ? { tabId: resolvedTabId, sessionId: target.sessionId }
        : { sessionId: target.sessionId };
      return { debuggee, tabId: resolvedTabId, sessionId: target.sessionId };
    }
    if (resolvedTabId != null) {
      return { debuggee: { tabId: resolvedTabId }, tabId: resolvedTabId, sessionId: null };
    }
    throw codedError("invalid_target", "CDP target must specify tabId or sessionId");
  }

  async call(tabId, method, params = {}, options = {}) {
    assertValidTabId(tabId);
    const {
      sessionId = "default",
      debuggerSessionId = null,
      timeoutMs = 15000,
      autoAttach = true,
    } = options;
    if (autoAttach !== false && !this._attachments.has(tabId)) {
      await this.ensureAttached(tabId, { sessionId, debuggerSessionId, timeoutMs });
    }
    return this.callTarget({ tabId }, method, params, { timeoutMs });
  }

  async callTarget(target, method, params = {}, options = {}) {
    if (typeof method !== "string" || !method) {
      throw codedError("invalid_request", "CDP method must be a non-empty string");
    }
    const { timeoutMs = 15000 } = options;
    const { debuggee, tabId } = this._normalizeCommandTarget(target);
    const attachment = tabId != null ? this._attachments.get(tabId) : null;

    if (attachment) {
      attachment.inFlight += 1;
      this._touchAttachment(attachment);
    }

    try {
      const result = await this._rawSendCommand(debuggee, method, params ?? {}, timeoutMs);

      if (tabId != null) {
        if (method === "Target.attachToTarget" && typeof result?.sessionId === "string") {
          this._registerChildTarget(tabId, result.sessionId, {
            targetId: params?.targetId ?? result.sessionId,
            frameId: params?.targetId ?? result.sessionId,
            type: "iframe",
          });
        } else if (method === "Target.detachFromTarget" && typeof params?.sessionId === "string") {
          this._unregisterChildTarget(tabId, params.sessionId);
        }
      }

      return result;
    } catch (error) {
      if (typeof error?.code === "string") throw error;
      throw codedError(
        "cdp_command_error",
        error instanceof Error ? error.message : String(error),
        { method },
      );
    } finally {
      if (attachment) {
        attachment.inFlight = Math.max(0, attachment.inFlight - 1);
        this._touchAttachment(attachment);
      }
    }
  }

  /**
   * Resolve the CDP target for a frame ID, attaching to an OOPIF target if needed.
   * Returns `{ tabId, sessionId }` for OOPIFs or `{ tabId }` for same-process frames.
   */
  async targetForFrameOrAttach(tabId, frameId, options = {}) {
    assertValidTabId(tabId);
    const { sessionId = "default", debuggerSessionId = null, timeoutMs = 15000 } = options;
    if (!this._attachments.has(tabId)) {
      await this.ensureAttached(tabId, { sessionId, debuggerSessionId, timeoutMs });
    }
    if (!frameId) return { tabId };

    const attachment = this._attachments.get(tabId);
    if (attachment) {
      for (const child of attachment.childTargets.values()) {
        if (child.frameId === frameId || child.targetId === frameId) {
          return { tabId, sessionId: child.sessionId };
        }
      }
    }

    let targetInfos = [];
    try {
      const res = await this.callTarget({ tabId }, "Target.getTargets", {}, { timeoutMs });
      if (Array.isArray(res?.targetInfos)) {
        targetInfos = res.targetInfos;
      }
    } catch {
      return { tabId };
    }

    const matched = targetInfos.find(
      (info) => info && info.targetId === frameId && (info.type === "iframe" || info.type === "page"),
    );
    if (!matched || matched.type !== "iframe") {
      return { tabId };
    }

    // Re-check map in case Target.attachedToTarget arrived while getTargets was running.
    if (attachment) {
      for (const child of attachment.childTargets.values()) {
        if (child.targetId === matched.targetId) {
          return { tabId, sessionId: child.sessionId };
        }
      }
    }

    try {
      const attached = await this.callTarget(
        { tabId },
        "Target.attachToTarget",
        { targetId: matched.targetId, flatten: true },
        { timeoutMs },
      );
      if (typeof attached?.sessionId === "string" && attached.sessionId) {
        this._registerChildTarget(tabId, attached.sessionId, {
          ...matched,
          frameId,
        });
        return { tabId, sessionId: attached.sessionId };
      }
    } catch {
      // Fall back to main target if OOPIF attach fails (e.g. frame closed).
    }

    return { tabId };
  }

  /**
   * Wait briefly (`classificationTimeoutMs`) to classify whether an action triggers
   * a page navigation. Resolves immediately on same-document navigation or
   * BackForwardCacheRestore; if full navigation starts, waits up to `timeoutMs`
   * for `Page.domContentEventFired` / `Page.loadEventFired`.
   */
  waitForPageLoadEvent(
    targetOrTabId,
    { timeoutMs = 10000, classificationTimeoutMs = 250, finishSignal } = {},
  ) {
    const normalized = this._normalizeCommandTarget(targetOrTabId);
    const targetTabId = normalized.tabId;
    const targetSessionId = normalized.sessionId;

    return new Promise((resolve) => {
      let settled = false;
      let navigationStarted = false;
      let observedFrameId = null;
      let classificationTimer = null;
      let loadTimer = null;

      const isAbortSignal = Boolean(
        finishSignal &&
        typeof finishSignal === "object" &&
        "aborted" in finishSignal &&
        typeof finishSignal.addEventListener === "function",
      );
      const isFinishPromise = Boolean(
        finishSignal && typeof finishSignal.then === "function",
      );

      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (classificationTimer) clearTimeout(classificationTimer);
        if (loadTimer) clearTimeout(loadTimer);
        this.off("event", onEvent);
        this.off("tabDetached", onDetach);
        if (isAbortSignal && typeof finishSignal.removeEventListener === "function") {
          finishSignal.removeEventListener("abort", onAbort);
        }
        resolve(result);
      };

      const startClassificationTimer = () => {
        if (settled || navigationStarted) return;
        if (classificationTimer) clearTimeout(classificationTimer);
        const delay = Math.max(0, Number(classificationTimeoutMs) || 0);
        classificationTimer = unrefTimer(setTimeout(() => {
          if (!navigationStarted) {
            finish({ navigated: false, completed: true, reason: "no_navigation" });
          }
        }, delay));
      };

      const ensureLoadTimer = () => {
        if (settled || loadTimer) return;
        const limit = Math.max(1, Number(timeoutMs) || 10000);
        loadTimer = unrefTimer(setTimeout(() => {
          finish({ navigated: navigationStarted, completed: false, timedOut: true });
        }, limit));
      };

      const onAbort = () => {
        finish({ navigated: navigationStarted, completed: false, reason: "aborted" });
      };

      const onDetach = (payload) => {
        if (targetTabId != null && payload?.tabId === targetTabId) {
          finish({ navigated: navigationStarted, completed: false, detached: true });
        }
      };

      const matchesSource = (event) => {
        if (targetTabId != null && event.tabId !== targetTabId) return false;
        const evSessionId = event.source?.sessionId ?? null;
        if (targetSessionId != null) {
          return evSessionId === targetSessionId;
        }
        return evSessionId == null;
      };

      const onEvent = (event) => {
        if (settled || !matchesSource(event)) return;
        const { method, params = {} } = event;

        if (method === "Page.javascriptDialogOpening") {
          finish({
            navigated: navigationStarted,
            completed: false,
            dialogOpened: true,
            event: method,
          });
          return;
        }

        if (method === "Page.navigatedWithinDocument") {
          finish({
            navigated: true,
            sameDocument: true,
            completed: true,
            event: method,
            url: params.url ?? null,
          });
          return;
        }

        if (method === "Page.lifecycleEvent" && params.name === "BackForwardCacheRestore") {
          finish({
            navigated: true,
            bfcache: true,
            completed: true,
            event: "BackForwardCacheRestore",
          });
          return;
        }

        const attachment = targetTabId != null ? this._attachments.get(targetTabId) : null;
        const knownMainFrameId = attachment?.mainFrameId ?? null;

        if (method === "Page.frameStartedLoading") {
          if (targetSessionId == null && knownMainFrameId && params.frameId && params.frameId !== knownMainFrameId) {
            return;
          }
          navigationStarted = true;
          observedFrameId = params.frameId ?? observedFrameId;
          if (classificationTimer) {
            clearTimeout(classificationTimer);
            classificationTimer = null;
          }
          ensureLoadTimer();
          return;
        }

        if (method === "Page.frameNavigated") {
          if (targetSessionId == null && params.frame?.parentId) {
            return;
          }
          navigationStarted = true;
          observedFrameId = params.frame?.id ?? observedFrameId;
          if (classificationTimer) {
            clearTimeout(classificationTimer);
            classificationTimer = null;
          }
          ensureLoadTimer();
          return;
        }

        if (method === "Page.domContentEventFired" || method === "Page.loadEventFired") {
          finish({
            navigated: true,
            completed: true,
            event: method,
          });
          return;
        }

        if (method === "Page.frameStoppedLoading" && navigationStarted) {
          const expectedFrame = observedFrameId ?? knownMainFrameId;
          if (!expectedFrame || !params.frameId || params.frameId === expectedFrame) {
            finish({
              navigated: true,
              completed: true,
              event: method,
            });
          }
        }
      };

      if (isAbortSignal && finishSignal.aborted) {
        resolve({ navigated: false, completed: false, reason: "aborted" });
        return;
      }

      this.on("event", onEvent);
      this.on("tabDetached", onDetach);

      if (isAbortSignal) {
        finishSignal.addEventListener("abort", onAbort, { once: true });
        startClassificationTimer();
      } else if (isFinishPromise) {
        ensureLoadTimer();
        Promise.resolve(finishSignal).then(
          () => startClassificationTimer(),
          () => startClassificationTimer(),
        );
      } else {
        startClassificationTimer();
      }
    });
  }

  async handleJsDialog(tabId, { accept = true, promptText } = {}) {
    assertValidTabId(tabId);
    const dialog = this._jsDialogs.get(tabId);
    const target = dialog?.target ?? { tabId };
    const params = {
      accept: Boolean(accept),
      ...(promptText !== undefined ? { promptText: String(promptText) } : {}),
    };
    await this.callTarget(target, "Page.handleJavaScriptDialog", params);
    this._jsDialogs.delete(tabId);
    return {
      handled: true,
      tabId,
      accept: params.accept,
      ...(params.promptText !== undefined ? { promptText: params.promptText } : {}),
    };
  }

  /**
   * Forwarded from `chrome.debugger.onEvent`. Returns `true` if handled by a
   * tab tracked by this `CdpManager`.
   */
  handleDebuggerEvent(source, method, params = {}) {
    const sourceSessionId = typeof source?.sessionId === "string" && source.sessionId
      ? source.sessionId
      : null;
    const tabId = Number.isInteger(source?.tabId)
      ? source.tabId
      : (sourceSessionId ? (this._childSessionToTabId.get(sourceSessionId) ?? null) : null);

    if (tabId == null || !this._attachments.has(tabId)) {
      return false;
    }

    const attachment = this._attachments.get(tabId);
    const normalizedSource = sourceSessionId
      ? { tabId, sessionId: sourceSessionId }
      : { tabId };

    if (method === "Target.attachedToTarget" && typeof params?.sessionId === "string") {
      this._registerChildTarget(tabId, params.sessionId, params.targetInfo || {});
    } else if (method === "Target.detachedFromTarget" && typeof params?.sessionId === "string") {
      this._unregisterChildTarget(tabId, params.sessionId);
    } else if (method === "Page.frameNavigated" && !sourceSessionId && params?.frame && !params.frame.parentId) {
      if (typeof params.frame.id === "string") {
        attachment.mainFrameId = params.frame.id;
      }
    } else if (method === "Page.javascriptDialogOpening") {
      this._jsDialogs.set(tabId, {
        tabId,
        target: normalizedSource,
        type: String(params?.type || "alert"),
        message: String(params?.message ?? ""),
        url: String(params?.url ?? ""),
        defaultPrompt: String(params?.defaultPrompt ?? ""),
        hasBrowserHandler: Boolean(params?.hasBrowserHandler),
        openedAt: Date.now(),
      });
    } else if (method === "Page.javascriptDialogClosed") {
      this._jsDialogs.delete(tabId);
    }

    this._emit("event", {
      tabId,
      source: normalizedSource,
      target: normalizedSource,
      method,
      params: params ?? {},
    });
    return true;
  }

  /**
   * Forwarded from `chrome.debugger.onDetach`. Returns `true` if handled by a
   * tab tracked by this `CdpManager`.
   */
  handleDebuggerDetach(source, reason = "detached") {
    const sourceSessionId = typeof source?.sessionId === "string" && source.sessionId
      ? source.sessionId
      : null;
    if (sourceSessionId) {
      const childTabId = Number.isInteger(source?.tabId)
        ? source.tabId
        : (this._childSessionToTabId.get(sourceSessionId) ?? null);
      if (childTabId == null || !this._attachments.has(childTabId)) return false;
      this._unregisterChildTarget(childTabId, sourceSessionId);
      this._emit("event", {
        tabId: childTabId,
        source: { tabId: childTabId },
        target: { tabId: childTabId },
        method: "Target.detachedFromTarget",
        params: { sessionId: sourceSessionId, reason },
      });
      return true;
    }

    const tabId = Number.isInteger(source?.tabId) ? source.tabId : null;
    if (tabId == null) return false;
    const attachment = this._attachments.get(tabId);
    if (!attachment) return false;

    const affectedSessions = [...attachment.sessions];
    this._cleanupAttachment(attachment);
    void this._releaseAccess(attachment, reason || "detached");
    this._emit("tabDetached", {
      tabId,
      reason: reason || "detached",
      sessions: affectedSessions,
    });
    return true;
  }

  _cleanupAttachment(attachment) {
    this._clearIdleTimer(attachment);
    this._attachments.delete(attachment.tabId);
    this._jsDialogs.delete(attachment.tabId);

    for (const childSessionId of attachment.childTargets.keys()) {
      this._childSessionToTabId.delete(childSessionId);
    }
    attachment.childTargets.clear();

    for (const sessionKey of attachment.sessions) {
      const set = this._sessionTabs.get(sessionKey);
      if (set) {
        set.delete(attachment.tabId);
        if (set.size === 0) this._sessionTabs.delete(sessionKey);
      }
    }
    attachment.sessions.clear();
  }

  async detachTab(tabId, reason = "stopped") {
    assertValidTabId(tabId);
    if (!this._attachments.has(tabId) && this._pendingAttaches.has(tabId)) {
      try {
        await this._pendingAttaches.get(tabId);
      } catch {
        // Pending attach failed; nothing left to detach.
      }
    }
    const attachment = this._attachments.get(tabId);
    if (!attachment) {
      return { detached: false, tabId, reason };
    }

    const affectedSessions = [...attachment.sessions];
    this._cleanupAttachment(attachment);

    if (!attachment.borrowedRoot && this.chromeApi?.debugger?.detach) {
      try {
        await this.chromeApi.debugger.detach({ tabId });
      } catch {
        // Tab or debugger may already be closed/detached.
      }
    }

    await this._releaseAccess(attachment, reason);

    this._emit("tabDetached", {
      tabId,
      reason,
      sessions: affectedSessions,
    });
    return { detached: true, tabId, reason };
  }

  async detachSessionTabs(sessionId = "default", reason = "turnEnded") {
    const sessionKey = String(sessionId || "default");
    const tabs = this._sessionTabs.get(sessionKey);
    if (!tabs || tabs.size === 0) {
      this._sessionTabs.delete(sessionKey);
      return { sessionId: sessionKey, detachedTabIds: [] };
    }

    const tabIds = [...tabs];
    this._sessionTabs.delete(sessionKey);

    const detachedTabIds = [];
    for (const tabId of tabIds) {
      const attachment = this._attachments.get(tabId);
      if (!attachment) continue;
      attachment.sessions.delete(sessionKey);
      if (attachment.sessions.size === 0) {
        const res = await this.detachTab(tabId, reason);
        if (res.detached) detachedTabIds.push(tabId);
      }
    }

    return { sessionId: sessionKey, detachedTabIds };
  }
}
