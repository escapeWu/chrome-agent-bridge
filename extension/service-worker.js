import { handleTimezoneMessage, syncTimezone } from "./timezone.js";
import { createTabGuard } from "./tab-guard.js";
import { CdpManager } from "./engine/cdp-manager.js";
import { AxEngine } from "./engine/ax-engine.js";
import { captureTabScreenshot } from "./engine/screenshot-engine.js";
import { LocatorEngine } from "./engine/locator-engine.js";
import { ActionEngine } from "./engine/action-engine.js";
import { OverlayController } from "./engine/overlay-controller.js";
import {
  KERNEL_COMMAND_TYPE,
  KERNEL_MESSAGE_TYPES,
  isKernelResponse,
} from "./kernel/protocol.js";

const HOST_NAME = "com.escape_wu.chrome_agent_bridge";
const AUTH_REQUEST_TIMEOUT_MS = 5_000;
const CDP_PROTOCOL_VERSION = "1.3";
const DEFAULT_KERNEL_TIMEOUT_MS = 60_000;
const MAX_KERNEL_TIMEOUT_MS = 115_000;
const MAX_KERNEL_SCRIPT_CHARS = 200_000;
const OFFSCREEN_DOCUMENT_PATH = "offscreen.html";
const DEFAULT_NETWORK_MAX_EVENTS = 500;
const DEFAULT_NETWORK_MAX_BYTES = 1_000_000;
const MAX_NETWORK_EVENTS = 1_000;
const MAX_NETWORK_BYTES = 4_000_000;
const MAX_NETWORK_POLL_LIMIT = 200;
const DEFAULT_RAW_MAX_EVENTS = 500;
const DEFAULT_RAW_MAX_BYTES = 1_000_000;
const MAX_RAW_EVENTS = 1_000;
const MAX_RAW_BYTES = 64 * 1024 * 1024;
const MAX_RAW_POLL_LIMIT = 200;
const MAX_RAW_RESULT_BYTES = 3_000_000;
const MAX_RAW_EVENT_BYTES = 2_500_000;
const MAX_RAW_POLL_BYTES = 2_500_000;
const INSTANCE_ID_PATTERN = /^[A-Za-z0-9_-]{4,64}$/;
const MAX_LABEL_LENGTH = 64;
// A debugger lease is the idle period after which another task may take over a
// tab's attachment. Expiry only permits a takeover; it does not prove the
// holder is gone, so nothing is torn down until another task asks for the tab.
const DEFAULT_LEASE_TTL_MS = 5 * 60_000;
const MIN_LEASE_TTL_MS = 30_000;
const MAX_LEASE_TTL_MS = 60 * 60_000;
const ACTIVE_RETRY_AFTER_MS = 2_000;
let nativePort = null;
let instance = null;
let instanceLoad = null;
let reconnectTimer = null;
let reconnectDelayMs = 1_000;
let nextAuthRequestId = 1;
let nextKernelRequestId = 1;
let offscreenCreating = null;
const pendingAuthRequests = new Map();
const networkSessions = new Map();
const networkSessionByTabId = new Map();
const rawSessions = new Map();
const rawSessionByTabId = new Map();
const rawSessionByChildSessionId = new Map();
const turnSessions = new Map();
const turnSessionByTabId = new Map();
const pendingTurnAttachByTabId = new Map();
const scopeBadgeMarks = new Map();
// Only populated in headless Node test harnesses where neither chrome.offscreen
// nor chrome.runtime.sendMessage is available. Never used in Chrome MV3.
const fallbackKernelSessions = new Map();
// Tabs whose debugger ownership is changing (attach, takeover, or teardown in
// progress). Set synchronously before any await so two requests can never both
// pass the ownership check for one tab.
const tabClaims = new Map();

function errorPayload(error, fallbackCode = "extension_error") {
  return {
    code: typeof error?.code === "string" ? error.code : fallbackCode,
    message: error instanceof Error ? error.message : String(error),
    ...(error?.details && typeof error.details === "object" ? { details: error.details } : {}),
  };
}

function codedError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details) error.details = details;
  return error;
}

function rejectPendingAuthRequests(message) {
  for (const { reject, timeout } of pendingAuthRequests.values()) {
    clearTimeout(timeout);
    reject(codedError("bridge_offline", message));
  }
  pendingAuthRequests.clear();
}

function newInstanceId() {
  return `inst_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
}

function defaultLabel(instanceId) {
  return `Chrome-${instanceId.replace(/^inst_/, "").slice(-4)}`;
}

function cleanLabel(value, instanceId) {
  const cleaned = typeof value === "string"
    ? value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_LABEL_LENGTH)
    : "";
  return cleaned || defaultLabel(instanceId);
}

// Identifies this browser profile to the local bridge. chrome.storage.local is
// per profile and never synced, so each profile keeps its own stable identity.
function loadInstance({ regenerate = false } = {}) {
  if (!regenerate && instance) return Promise.resolve(instance);
  if (!regenerate && instanceLoad) return instanceLoad;
  instanceLoad = (async () => {
    const stored = await chrome.storage.local.get(["instanceId", "instanceLabel"]);
    const reuse = !regenerate && INSTANCE_ID_PATTERN.test(stored.instanceId || "");
    const instanceId = reuse ? stored.instanceId : newInstanceId();
    const label = reuse ? cleanLabel(stored.instanceLabel, instanceId) : defaultLabel(instanceId);
    await chrome.storage.local.set({ instanceId, instanceLabel: label });
    instance = { instanceId, label };
    return instance;
  })().finally(() => {
    instanceLoad = null;
  });
  return instanceLoad;
}

async function renameInstance(value) {
  const current = await loadInstance();
  const label = cleanLabel(value, current.instanceId);
  await chrome.storage.local.set({ instanceLabel: label });
  instance = { ...current, label };
  nativePort?.postMessage({ type: "instance.update", label });
  return instance;
}

async function sendHello(port, { regenerate = false } = {}) {
  const identity = await loadInstance({ regenerate });
  if (nativePort !== port) return;
  port.postMessage({
    type: "hello",
    extensionVersion: chrome.runtime.getManifest().version,
    instanceId: identity.instanceId,
    label: identity.label,
  });
}

function connect() {
  if (nativePort) return;
  try {
    const port = chrome.runtime.connectNative(HOST_NAME);
    nativePort = port;
    reconnectDelayMs = 1_000;
    port.onMessage.addListener((message) => void handleNativeMessage(message, port));
    port.onDisconnect.addListener(() => {
      nativePort = null;
      rejectPendingAuthRequests("Native host disconnected");
      scheduleReconnect();
    });
    void sendHello(port).catch(() => {});
  } catch {
    nativePort = null;
    scheduleReconnect();
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, reconnectDelayMs);
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, 30_000);
}

async function handleNativeMessage(message, port) {
  if (message?.type === "instance.conflict") {
    // Another live browser already registered this ID (for example a copied
    // profile directory). Take a fresh identity and register again.
    await sendHello(port, { regenerate: true }).catch(() => {});
    return;
  }
  if (message?.type === "auth.response" && typeof message.id === "string") {
    const request = pendingAuthRequests.get(message.id);
    if (!request) return;
    pendingAuthRequests.delete(message.id);
    clearTimeout(request.timeout);
    if (message.ok === true) request.resolve(message.result);
    else request.reject(codedError(message?.error?.code || "auth_error", message?.error?.message || "Authentication request failed"));
    return;
  }
  if (message?.type !== "request" || typeof message.id !== "string") return;
  try {
    const result = await dispatch(message.method, message.params ?? {});
    port.postMessage({ type: "response", id: message.id, ok: true, result });
  } catch (error) {
    port.postMessage({
      type: "response",
      id: message.id,
      ok: false,
      error: errorPayload(error),
    });
  }
}

function requestAuth(action) {
  connect();
  if (!nativePort) {
    return Promise.reject(codedError("bridge_offline", "Native host is not available"));
  }
  const id = `auth-${nextAuthRequestId++}`;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pendingAuthRequests.delete(id);
      reject(codedError("auth_timeout", "Authentication request timed out"));
    }, AUTH_REQUEST_TIMEOUT_MS);
    pendingAuthRequests.set(id, { resolve, reject, timeout });
    try {
      nativePort.postMessage({ type: "auth.request", id, action });
    } catch (error) {
      clearTimeout(timeout);
      pendingAuthRequests.delete(id);
      reject(codedError("bridge_offline", error instanceof Error ? error.message : String(error)));
    }
  });
}

function emitBrowserEvent(event, data) {
  if (!nativePort) return;
  try {
    nativePort.postMessage({ type: "event", event, data });
  } catch {
    // The disconnect handler schedules reconnection.
  }
}

function safeUrl(value) {
  const url = new URL(value);
  const allowed = ["http:", "https:", "file:"];
  if (value === "about:blank") return value;
  if (!allowed.includes(url.protocol)) {
    throw codedError("unsafe_url", `Unsupported URL scheme: ${url.protocol}`);
  }
  return url.href;
}

function publicTab(tab) {
  return {
    id: tab.id,
    windowId: tab.windowId,
    active: Boolean(tab.active),
    title: tab.title || "",
    url: tab.url || "",
  };
}

async function requireTab(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) {
    throw codedError("invalid_tab_id", "tabId must be a non-negative integer");
  }
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    throw codedError("tab_not_found", `Chrome tab ${tabId} was not found`);
  }
}

function assertScriptable(tab) {
  const url = tab.url || "";
  if (!(url.startsWith("http://") || url.startsWith("https://") || url.startsWith("file://"))) {
    throw codedError("restricted_page", `Cannot inspect or modify this page: ${url || "unknown URL"}`);
  }
}

async function activateTab(tabId) {
  const tab = await requireTab(tabId);
  await chrome.windows.update(tab.windowId, { focused: true });
  return publicTab(await chrome.tabs.update(tabId, { active: true }));
}

function normalizeScopeId(value) {
  if (value == null || value === "") return "default";
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 100) {
    throw codedError("invalid_request", "scopeId must be a non-empty string of at most 100 characters");
  }
  return value.trim();
}

function normalizeAxContentParam(value) {
  const raw = value == null ? "state" : String(value);
  if (raw === "state" || raw === "axState") return "axState";
  if (raw === "screenshot") return "screenshot";
  if (raw === "both" || raw === "axStateAndScreenshot") return "axStateAndScreenshot";
  throw codedError("invalid_request", "content must be state, screenshot, or both");
}

function recordScopeBadgeMark(scopeId, tabId, kind) {
  let marks = scopeBadgeMarks.get(scopeId);
  if (!marks) {
    marks = { deliverable: new Set(), handoff: new Set() };
    scopeBadgeMarks.set(scopeId, marks);
  }
  if (kind === "deliverable") {
    marks.handoff.delete(tabId);
    marks.deliverable.add(tabId);
  } else if (kind === "handoff") {
    marks.deliverable.delete(tabId);
    marks.handoff.add(tabId);
  } else {
    marks.deliverable.delete(tabId);
    marks.handoff.delete(tabId);
  }
}

function syncTurnSessionMetrics(session) {
  if (!session || session.kind !== "turn") return;
  const info = cdpManager.getAttachmentInfo(session.tabId);
  if (!info) return;
  session.inFlight = info.inFlight;
  if (info.lastUsedAt > session.lastUsedAt) {
    session.lastUsedAt = info.lastUsedAt;
  }
}

function finishTurnSession(session, state, endReason) {
  if (!session) return;
  session.state = state;
  if (endReason) session.endReason = endReason;
  if (turnSessionByTabId.get(session.tabId) === session.id) {
    turnSessionByTabId.delete(session.tabId);
  }
}

function requireTurnSession(sessionId) {
  if (typeof sessionId !== "string" || sessionId.length < 20 || sessionId.length > 120) {
    throw codedError("invalid_request", "sessionId is invalid");
  }
  const session = turnSessions.get(sessionId);
  if (!session) throw codedError("debugger_session_not_found", "Turn debugger session was not found");
  syncTurnSessionMetrics(session);
  return session;
}

async function assertTabLeaseAccess(tabId, debuggerSessionId) {
  const root = rootSessionFor(tabId);
  if (debuggerSessionId != null) {
    if (typeof debuggerSessionId !== "string" || debuggerSessionId.length === 0) {
      throw codedError("invalid_request", "debuggerSessionId must be a string");
    }
    if (!root || !sessionHoldsRoot(debuggerSessionId, root)) {
      throw codedError(
        "debugger_session_mismatch",
        `debuggerSessionId does not hold tab ${tabId}`,
        occupancyDetails(tabId),
      );
    }
    touchLease(root);
    return;
  }
  if (root && root.kind !== "turn") {
    if (!leaseReclaimable(root)) {
      throw codedError(
        "debugger_target_busy",
        `A debugger session holds tab ${tabId}; pass its debuggerSessionId if it is yours`,
        occupancyDetails(tabId),
      );
    }
    // Expired, idle non-turn root: drop any stale borrowed wrapper before takeover.
    if (cdpManager.getAttachmentInfo(tabId)?.borrowedRoot) {
      await cdpManager.detachTab(tabId, "lease_expired");
    }
  }
}

const cdpManager = new CdpManager({
  chromeApi: chrome,
  protocolVersion: CDP_PROTOCOL_VERSION,
  defaultIdleTtlMs: DEFAULT_LEASE_TTL_MS,
  async getExistingRootSession(tabId, debuggerSessionId) {
    if (typeof debuggerSessionId !== "string" || debuggerSessionId.length === 0) {
      throw codedError("invalid_request", "debuggerSessionId must be a string");
    }
    const root = rootSessionFor(tabId);
    if (!root || !sessionHoldsRoot(debuggerSessionId, root)) {
      throw codedError(
        "debugger_session_mismatch",
        `debuggerSessionId does not hold tab ${tabId}`,
        occupancyDetails(tabId),
      );
    }
    touchLease(root);
    return {
      root,
      release() {
        touchLease(root);
      },
    };
  },
  async acquireTabAccess(tabId, { sessionId } = {}) {
    const access = await acquireTab(tabId, "turn", {
      busyMessage: `A debugger session holds tab ${tabId}; pass its debuggerSessionId if it is yours`,
    });
    const scopeId = normalizeScopeId(sessionId);
    const turnSession = {
      id: `turn_${crypto.randomUUID()}`,
      kind: "turn",
      tabId,
      scopeId,
      state: "starting",
      createdAt: new Date().toISOString(),
      waiters: new Set(),
      childSessionIds: new Set(),
    };
    initLease(turnSession, {
      leaseTtlMs: DEFAULT_LEASE_TTL_MS,
      ownerLabel: `turn:${scopeId}`.slice(0, MAX_LABEL_LENGTH),
    });
    const pending = {
      turnSession,
      releaseClaim: access.release,
      claimReleased: false,
    };
    pendingTurnAttachByTabId.set(tabId, pending);
    return {
      reclaimed: access.reclaimed,
      release(reason) {
        if (pendingTurnAttachByTabId.get(tabId) === pending) {
          pendingTurnAttachByTabId.delete(tabId);
        }
        if (!pending.claimReleased) {
          pending.claimReleased = true;
          pending.releaseClaim();
        }
        if (turnSession.state === "running" || turnSession.state === "starting") {
          const finalState = reason === "lease_expired" || reason === "recovered"
            ? "reclaimed"
            : reason === "turnEnded" || reason === "stopped" || reason === "kernelReset"
              ? "stopped"
              : "detached";
          finishTurnSession(turnSession, finalState, reason);
        }
      },
    };
  },
});

cdpManager.on("tabAttached", ({ tabId, borrowedRoot }) => {
  if (borrowedRoot) return;
  const pending = pendingTurnAttachByTabId.get(tabId);
  if (!pending) return;
  pendingTurnAttachByTabId.delete(tabId);
  const { turnSession } = pending;
  turnSession.state = "running";
  turnSession.lastUsedAt = Date.now();
  turnSessions.set(turnSession.id, turnSession);
  turnSessionByTabId.set(tabId, turnSession.id);
  if (!pending.claimReleased) {
    pending.claimReleased = true;
    pending.releaseClaim();
  }
});

const overlayController = new OverlayController({
  chromeApi: chrome,
  defaultWaitForArrival: false,
});

const axEngine = new AxEngine({
  cdp: cdpManager,
  getTab: async (tabId) => {
    try {
      return await chrome.tabs.get(tabId);
    } catch {
      return { id: tabId, title: "", url: "" };
    }
  },
  captureScreenshot: captureTabScreenshot,
});

const locatorEngine = new LocatorEngine({
  cdp: cdpManager,
  captureScreenshot: captureTabScreenshot,
});

const actionEngine = new ActionEngine({
  cdp: cdpManager,
  axEngine,
  locatorEngine,
  overlayController,
  requireSubmitConfirmation: true,
});

locatorEngine.setActionEngine(actionEngine);

async function ensureOffscreenDocument() {
  if (!chrome.offscreen?.createDocument) return false;
  if (offscreenCreating) {
    await offscreenCreating;
    return true;
  }

  if (typeof chrome.runtime?.getContexts === "function") {
    try {
      const url = typeof chrome.runtime.getURL === "function"
        ? chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH)
        : OFFSCREEN_DOCUMENT_PATH;
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ["OFFSCREEN_DOCUMENT"],
        documentUrls: [url],
      });
      if (Array.isArray(contexts) && contexts.length > 0) return true;
    } catch {
      // Fall through to hasDocument / createDocument check.
    }
  } else if (typeof chrome.offscreen.hasDocument === "function") {
    try {
      if (await chrome.offscreen.hasDocument()) return true;
    } catch {
      // Proceed to createDocument.
    }
  }

  offscreenCreating = (async () => {
    try {
      await chrome.offscreen.createDocument({
        url: OFFSCREEN_DOCUMENT_PATH,
        reasons: ["IFRAME_SCRIPTING", "WORKERS"],
        justification: "Host isolated sandboxed JavaScript REPL workers for browser automation scripts",
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!/single offscreen document/i.test(msg)) {
        throw codedError("offscreen_create_failed", msg);
      }
    }
  })().finally(() => {
    offscreenCreating = null;
  });

  await offscreenCreating;
  return true;
}

async function runInFallbackKernel(message) {
  const { createKernelSession } = await import("./kernel/repl-runtime.js");
  const { scopeId, type } = message;

  if (type === KERNEL_MESSAGE_TYPES.RESET || type === KERNEL_MESSAGE_TYPES.CANCEL) {
    const existing = fallbackKernelSessions.get(scopeId);
    if (existing) {
      existing.reset();
      fallbackKernelSessions.delete(scopeId);
    }
    return {
      id: message.id,
      ok: true,
      output: {
        logs: [],
        displays: [],
        images: [],
        value: type === KERNEL_MESSAGE_TYPES.CANCEL
          ? { cancelled: true, scopeId }
          : { reset: true, scopeId },
      },
      resetRequired: type === KERNEL_MESSAGE_TYPES.CANCEL,
    };
  }

  let entry = fallbackKernelSessions.get(scopeId);
  if (!entry) {
    entry = {
      activeRequestMeta: {},
      session: null,
    };
    entry.session = createKernelSession({
      executeCommand: (command, params) =>
        dispatchKernelCommand(command, params, {
          scopeId,
          requestMeta: entry.activeRequestMeta,
        }),
    });
    fallbackKernelSessions.set(scopeId, entry);
  }

  entry.activeRequestMeta = message.requestMeta || {};
  const timeoutMs = Number(message.requestMeta?.timeoutMs);

  let timer = null;
  try {
    const execPromise = entry.session.execute(message.script, message.requestMeta || {});
    const result = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? await Promise.race([
          execPromise,
          new Promise((resolve) => {
            timer = setTimeout(() => {
              fallbackKernelSessions.delete(scopeId);
              resolve({
                ok: false,
                output: { logs: [], displays: [], images: [], value: undefined },
                error: {
                  name: "Error",
                  code: "kernel_timeout",
                  message: `Kernel script timed out after ${timeoutMs}ms`,
                },
                resetRequired: true,
              });
            }, timeoutMs);
            timer.unref?.();
          }),
        ])
      : await execPromise;

    return {
      id: message.id,
      ok: result.ok,
      output: result.output,
      ...(result.error ? { error: result.error } : {}),
      ...(result.resetRequired ? { resetRequired: true } : {}),
    };
  } finally {
    if (timer != null) clearTimeout(timer);
  }
}

async function sendKernelRequest(message) {
  if (chrome.offscreen?.createDocument) {
    await ensureOffscreenDocument();
    return chrome.runtime.sendMessage(message);
  }
  if (typeof chrome.runtime?.sendMessage === "function") {
    return chrome.runtime.sendMessage(message);
  }
  return runInFallbackKernel(message);
}

async function waitForTabLoadState(tabId, { state = "load", timeoutMs = 10_000, scopeId = "default", debuggerSessionId = null } = {}) {
  await assertTabLeaseAccess(tabId, debuggerSessionId);
  await cdpManager.ensureAttached(tabId, { sessionId: scopeId, debuggerSessionId });
  const targetState = ["domcontentloaded", "load", "networkidle"].includes(String(state))
    ? String(state)
    : "load";
  const effectiveTimeout = Math.max(100, Math.min(60_000, Number(timeoutMs) || 10_000));

  const readReadyState = async () => {
    try {
      const res = await cdpManager.call(
        tabId,
        "Runtime.evaluate",
        { expression: "document.readyState", returnByValue: true },
        { sessionId: scopeId, debuggerSessionId, timeoutMs: Math.min(effectiveTimeout, 3_000) },
      );
      return typeof res?.result?.value === "string" ? res.result.value : "";
    } catch {
      return "";
    }
  };

  const isReady = (readyState) => {
    if (targetState === "domcontentloaded") {
      return readyState === "interactive" || readyState === "complete";
    }
    return readyState === "complete";
  };

  let readyState = await readReadyState();
  if (isReady(readyState)) {
    return { loaded: true, tabId, state: targetState, readyState };
  }

  await cdpManager.waitForPageLoadEvent(tabId, {
    timeoutMs: effectiveTimeout,
    classificationTimeoutMs: Math.min(effectiveTimeout, 1_000),
  });
  readyState = await readReadyState();
  return { loaded: isReady(readyState), tabId, state: targetState, readyState };
}

async function navigateHistoryStep(tabId, delta, { scopeId = "default", debuggerSessionId = null } = {}) {
  await requireTab(tabId);
  if (delta < 0 && typeof chrome.tabs?.goBack === "function") {
    await chrome.tabs.goBack(tabId);
    return publicTab(await requireTab(tabId));
  }
  if (delta > 0 && typeof chrome.tabs?.goForward === "function") {
    await chrome.tabs.goForward(tabId);
    return publicTab(await requireTab(tabId));
  }
  await assertTabLeaseAccess(tabId, debuggerSessionId);
  const history = await cdpManager.call(tabId, "Page.getNavigationHistory", {}, { sessionId: scopeId, debuggerSessionId });
  const nextIndex = (history?.currentIndex ?? 0) + delta;
  const entry = Array.isArray(history?.entries) ? history.entries[nextIndex] : null;
  if (entry && Number.isInteger(entry.id)) {
    await cdpManager.call(
      tabId,
      "Page.navigateToHistoryEntry",
      { entryId: entry.id },
      { sessionId: scopeId, debuggerSessionId },
    );
  }
  return publicTab(await requireTab(tabId));
}

async function captureAxStateRpc(params) {
  const tab = await requireTab(params.tabId);
  assertScriptable(tab);
  const scopeId = normalizeScopeId(params.scopeId);
  const debuggerSessionId = params.debuggerSessionId ?? null;
  await assertTabLeaseAccess(tab.id, debuggerSessionId);
  const content = normalizeAxContentParam(params.content);
  void overlayController.trackTab(scopeId, tab.id).catch(() => {});
  const result = await axEngine.capture(tab.id, {
    content,
    disableDiffing: Boolean(params.disableDiffing),
    fullPage: Boolean(params.fullPage),
    clip: params.clip ?? null,
    format: params.format ?? "jpeg",
    quality: params.quality ?? 80,
    sessionId: scopeId,
    debuggerSessionId,
  });
  return { ...result, scopeId };
}

async function performAxActionRpc(params) {
  const tab = await requireTab(params.tabId);
  assertScriptable(tab);
  const scopeId = normalizeScopeId(params.scopeId);
  const debuggerSessionId = params.debuggerSessionId ?? null;
  await assertTabLeaseAccess(tab.id, debuggerSessionId);
  void overlayController.trackTab(scopeId, tab.id).catch(() => {});
  const result = await actionEngine.performAxAction(tab.id, params.action, {
    sessionId: scopeId,
    turnId: scopeId,
    debuggerSessionId,
    confirmed: Boolean(params.confirmed ?? params.action?.confirmed),
    waitForArrival: params.waitForCursorArrival ?? params.waitForArrival,
  });
  return { ...result, tabId: tab.id, scopeId };
}

async function endTurnRpc(params = {}) {
  const scopeId = normalizeScopeId(params.scopeId);
  const explicitDeliverables = Array.isArray(params.deliverableTabIds) ? params.deliverableTabIds : [];
  const explicitHandoffs = Array.isArray(params.handoffTabIds) ? params.handoffTabIds : [];
  const marks = scopeBadgeMarks.get(scopeId);
  scopeBadgeMarks.delete(scopeId);

  const deliverableSet = new Set(explicitDeliverables.filter((id) => Number.isInteger(id) && id >= 0));
  const handoffSet = new Set(explicitHandoffs.filter((id) => Number.isInteger(id) && id >= 0));
  if (marks) {
    for (const id of marks.deliverable) {
      if (!handoffSet.has(id)) deliverableSet.add(id);
    }
    for (const id of marks.handoff) {
      if (!deliverableSet.has(id)) handoffSet.add(id);
    }
  }

  const detached = await cdpManager.detachSessionTabs(scopeId, "turnEnded");
  axEngine.clearSession(scopeId);
  const overlay = await overlayController.endTurn(scopeId, null, {
    deliverableTabIds: [...deliverableSet],
    handoffTabIds: [...handoffSet],
  });
  return {
    ended: true,
    scopeId,
    detachedTabIds: detached.detachedTabIds,
    hiddenTabIds: overlay.hiddenTabIds,
    deliverableTabIds: overlay.deliverableTabIds,
    handoffTabIds: overlay.handoffTabIds,
    restoredTabIds: overlay.restoredTabIds,
  };
}

async function executeKernelRpc(params = {}) {
  if (typeof params.script !== "string" || params.script.length === 0 || params.script.length > MAX_KERNEL_SCRIPT_CHARS) {
    throw codedError("invalid_request", `script must be a non-empty string of at most ${MAX_KERNEL_SCRIPT_CHARS} characters`);
  }
  const scopeId = normalizeScopeId(params.scopeId);
  const tabId = params.tabId == null
    ? undefined
    : integerParameter(params.tabId, "tabId", { defaultValue: 0, min: 0, max: Number.MAX_SAFE_INTEGER });
  const timeoutMs = integerParameter(params.timeoutMs, "timeoutMs", {
    defaultValue: DEFAULT_KERNEL_TIMEOUT_MS,
    min: 100,
    max: MAX_KERNEL_TIMEOUT_MS,
  });
  if (params.debuggerSessionId != null && (typeof params.debuggerSessionId !== "string" || params.debuggerSessionId.length === 0)) {
    throw codedError("invalid_request", "debuggerSessionId must be a non-empty string");
  }

  void overlayController.startSession(scopeId, scopeId).catch(() => {});

  const requestId = `kern_${nextKernelRequestId++}`;
  const response = await sendKernelRequest({
    type: KERNEL_MESSAGE_TYPES.EXECUTE,
    id: requestId,
    scopeId,
    script: params.script,
    requestMeta: {
      scopeId,
      ...(tabId !== undefined ? { tabId } : {}),
      timeoutMs,
      ...(params.debuggerSessionId ? { debuggerSessionId: params.debuggerSessionId } : {}),
      ...(params.waitForCursorArrival !== undefined ? { waitForCursorArrival: Boolean(params.waitForCursorArrival) } : {}),
    },
  });

  if (!isKernelResponse(response)) {
    throw codedError("kernel_bridge_error", "Offscreen JS kernel returned an invalid response");
  }

  if (response.ok) {
    return {
      scopeId,
      ok: true,
      value: response.output.value,
      logs: response.output.logs,
      displays: response.output.displays,
      images: response.output.images,
    };
  }

  const errCode = response.error?.code || "kernel_error";
  const errMessage = response.error?.message || "Kernel execution failed";
  const errorDetails = response.error?.details && typeof response.error.details === "object" && !Array.isArray(response.error.details)
    ? response.error.details
    : {};
  throw codedError(errCode, errMessage, {
    ...errorDetails,
    scopeId,
    ...(response.error?.name ? { name: response.error.name } : {}),
    ...(response.error?.stack ? { stack: response.error.stack } : {}),
    ...(response.resetRequired ? { resetRequired: true } : {}),
    logs: response.output?.logs || [],
    displays: response.output?.displays || [],
    imageCount: response.output?.images?.length || 0,
  });
}

async function resetKernelRpc(params = {}) {
  const scopeId = normalizeScopeId(params.scopeId);
  const requestId = `kern_${nextKernelRequestId++}`;
  try {
    await sendKernelRequest({
      type: KERNEL_MESSAGE_TYPES.RESET,
      id: requestId,
      scopeId,
      requestMeta: { scopeId },
    });
  } catch {
    // Continue detaching turn debuggers and clearing overlays even if offscreen doc wasn't open.
  }
  scopeBadgeMarks.delete(scopeId);
  const detached = await cdpManager.detachSessionTabs(scopeId, "kernelReset");
  axEngine.clearSession(scopeId);
  await overlayController.endTurn(scopeId, null, { deliverableTabIds: [], handoffTabIds: [] });
  return {
    reset: true,
    scopeId,
    detachedTabIds: detached.detachedTabIds,
  };
}

async function dispatchKernelCommand(command, params = {}, { scopeId = "default", requestMeta = {} } = {}) {
  const effectiveScopeId = normalizeScopeId(params.scopeId ?? scopeId);
  const debuggerSessionId = params.debuggerSessionId ?? requestMeta?.debuggerSessionId ?? null;
  const waitForArrival = params.waitForArrival ?? params.waitForCursorArrival ?? requestMeta?.waitForCursorArrival;

  switch (command) {
    case "browser.status":
      return dispatch("browser.status", {});
    case "tabs.list":
      return dispatch("tabs.list", {});
    case "tabs.get":
      return publicTab(await requireTab(params.tabId));
    case "tabs.create":
      return dispatch("tabs.create", params);
    case "tabs.close":
      return dispatch("tabs.close", params);
    case "tabs.activate":
      return dispatch("tabs.activate", params);
    case "tabs.navigate":
      return dispatch("tabs.navigate", params);
    case "tab.back":
      return navigateHistoryStep(params.tabId, -1, { scopeId: effectiveScopeId, debuggerSessionId });
    case "tab.forward":
      return navigateHistoryStep(params.tabId, 1, { scopeId: effectiveScopeId, debuggerSessionId });
    case "tab.reload": {
      await requireTab(params.tabId);
      if (typeof chrome.tabs?.reload === "function") {
        await chrome.tabs.reload(params.tabId, { bypassCache: Boolean(params.bypassCache) });
      } else {
        await assertTabLeaseAccess(params.tabId, debuggerSessionId);
        await cdpManager.call(
          params.tabId,
          "Page.reload",
          { ignoreCache: Boolean(params.bypassCache) },
          { sessionId: effectiveScopeId, debuggerSessionId },
        );
      }
      return publicTab(await requireTab(params.tabId));
    }
    case "tab.waitForLoadState":
      return waitForTabLoadState(params.tabId, {
        state: params.state,
        timeoutMs: params.timeoutMs,
        scopeId: effectiveScopeId,
        debuggerSessionId,
      });
    case "tab.evaluate": {
      const tab = await requireTab(params.tabId);
      assertScriptable(tab);
      await assertTabLeaseAccess(tab.id, debuggerSessionId);
      if (typeof params.expression !== "string" || params.expression.trim().length === 0) {
        throw codedError("invalid_request", "tab.evaluate requires a non-empty expression");
      }
      const evalExpr = params.isFunction
        ? `(${params.expression})(${"arg" in params ? JSON.stringify(params.arg) : ""})`
        : params.expression;
      const evaluated = await cdpManager.call(
        tab.id,
        "Runtime.evaluate",
        { expression: evalExpr, returnByValue: true, awaitPromise: true },
        { sessionId: effectiveScopeId, debuggerSessionId },
      );
      if (evaluated?.exceptionDetails) {
        throw codedError(
          "evaluate_error",
          evaluated.exceptionDetails.exception?.description
            || evaluated.exceptionDetails.text
            || "Page evaluation threw an exception",
        );
      }
      return evaluated?.result?.value;
    }
    case "tab.markDeliverable": {
      const tab = await requireTab(params.tabId);
      recordScopeBadgeMark(effectiveScopeId, tab.id, "deliverable");
      return overlayController.setTabBadge(tab.id, "deliverable");
    }
    case "tab.markHandoff": {
      const tab = await requireTab(params.tabId);
      recordScopeBadgeMark(effectiveScopeId, tab.id, "handoff");
      return overlayController.setTabBadge(tab.id, "handoff");
    }
    case "tab.markBadge": {
      const tab = await requireTab(params.tabId);
      recordScopeBadgeMark(effectiveScopeId, tab.id, params.badge ?? null);
      return overlayController.setTabBadge(tab.id, params.badge ?? null);
    }
    case "tab.screenshot": {
      const tab = await requireTab(params.tabId);
      assertScriptable(tab);
      await assertTabLeaseAccess(tab.id, debuggerSessionId);
      return captureTabScreenshot(cdpManager, tab.id, {
        format: params.format,
        quality: params.quality,
        fullPage: params.fullPage,
        clip: params.clip,
        preferDirectCapture: params.preferDirectCapture,
        sessionId: effectiveScopeId,
        debuggerSessionId,
        timeoutMs: params.timeoutMs,
      });
    }
    case "turn.end":
      return endTurnRpc({ ...params, scopeId: effectiveScopeId });
    case "ax.get":
      return captureAxStateRpc({ ...params, scopeId: effectiveScopeId, debuggerSessionId });
    case "ax.action":
      return performAxActionRpc({
        ...params,
        scopeId: effectiveScopeId,
        debuggerSessionId,
        waitForArrival,
      });
    case "locator.click": {
      const tab = await requireTab(params.tabId);
      assertScriptable(tab);
      await assertTabLeaseAccess(tab.id, debuggerSessionId);
      void overlayController.trackTab(effectiveScopeId, tab.id).catch(() => {});
      return locatorEngine.clickLocator(tab.id, {
        ...params,
        sessionId: effectiveScopeId,
        turnId: effectiveScopeId,
        debuggerSessionId,
        waitForArrival,
      });
    }
    case "locator.fill": {
      const tab = await requireTab(params.tabId);
      assertScriptable(tab);
      await assertTabLeaseAccess(tab.id, debuggerSessionId);
      void overlayController.trackTab(effectiveScopeId, tab.id).catch(() => {});
      return locatorEngine.fillLocator(tab.id, {
        ...params,
        sessionId: effectiveScopeId,
        turnId: effectiveScopeId,
        debuggerSessionId,
      });
    }
    case "locator.press": {
      const tab = await requireTab(params.tabId);
      assertScriptable(tab);
      await assertTabLeaseAccess(tab.id, debuggerSessionId);
      return locatorEngine.pressLocator(tab.id, {
        ...params,
        sessionId: effectiveScopeId,
        debuggerSessionId,
      });
    }
    case "locator.pressSequentially": {
      const tab = await requireTab(params.tabId);
      assertScriptable(tab);
      await assertTabLeaseAccess(tab.id, debuggerSessionId);
      return locatorEngine.pressSequentially(tab.id, {
        ...params,
        sessionId: effectiveScopeId,
        debuggerSessionId,
      });
    }
    case "locator.selectOption": {
      const tab = await requireTab(params.tabId);
      assertScriptable(tab);
      await assertTabLeaseAccess(tab.id, debuggerSessionId);
      return locatorEngine.selectOption(tab.id, {
        ...params,
        sessionId: effectiveScopeId,
        debuggerSessionId,
      });
    }
    case "locator.setChecked": {
      const tab = await requireTab(params.tabId);
      assertScriptable(tab);
      await assertTabLeaseAccess(tab.id, debuggerSessionId);
      void overlayController.trackTab(effectiveScopeId, tab.id).catch(() => {});
      return locatorEngine.setChecked(tab.id, {
        ...params,
        sessionId: effectiveScopeId,
        turnId: effectiveScopeId,
        debuggerSessionId,
        waitForArrival,
      });
    }
    case "locator.waitFor": {
      const tab = await requireTab(params.tabId);
      assertScriptable(tab);
      await assertTabLeaseAccess(tab.id, debuggerSessionId);
      return locatorEngine.waitFor(tab.id, {
        ...params,
        sessionId: effectiveScopeId,
        debuggerSessionId,
      });
    }
    case "locator.query": {
      const tab = await requireTab(params.tabId);
      assertScriptable(tab);
      await assertTabLeaseAccess(tab.id, debuggerSessionId);
      const queried = await locatorEngine.query(tab.id, {
        ...params,
        sessionId: effectiveScopeId,
        debuggerSessionId,
      });
      return queried.value;
    }
    case "cua.click": {
      const tab = await requireTab(params.tabId);
      assertScriptable(tab);
      await assertTabLeaseAccess(tab.id, debuggerSessionId);
      void overlayController.trackTab(effectiveScopeId, tab.id).catch(() => {});
      return actionEngine.clickPoint(tab.id, {
        ...params,
        deferPageLoadWait: (promise) => axEngine.trackDeferredPageLoad(tab.id, promise, effectiveScopeId),
        sessionId: effectiveScopeId,
        turnId: effectiveScopeId,
        debuggerSessionId,
        waitForArrival,
      });
    }
    case "cua.move": {
      const tab = await requireTab(params.tabId);
      assertScriptable(tab);
      await assertTabLeaseAccess(tab.id, debuggerSessionId);
      void overlayController.trackTab(effectiveScopeId, tab.id).catch(() => {});
      return actionEngine.moveMouse(tab.id, {
        ...params,
        sessionId: effectiveScopeId,
        turnId: effectiveScopeId,
        debuggerSessionId,
        waitForArrival,
      });
    }
    case "cua.drag": {
      const tab = await requireTab(params.tabId);
      assertScriptable(tab);
      await assertTabLeaseAccess(tab.id, debuggerSessionId);
      void overlayController.trackTab(effectiveScopeId, tab.id).catch(() => {});
      return actionEngine.dragPath(tab.id, {
        ...params,
        sessionId: effectiveScopeId,
        turnId: effectiveScopeId,
        debuggerSessionId,
        waitForArrival,
      });
    }
    case "cua.scroll": {
      const tab = await requireTab(params.tabId);
      assertScriptable(tab);
      await assertTabLeaseAccess(tab.id, debuggerSessionId);
      void overlayController.trackTab(effectiveScopeId, tab.id).catch(() => {});
      return actionEngine.scrollPoint(tab.id, {
        ...params,
        sessionId: effectiveScopeId,
        turnId: effectiveScopeId,
        debuggerSessionId,
        waitForArrival,
      });
    }
    case "cua.type": {
      const tab = await requireTab(params.tabId);
      assertScriptable(tab);
      await assertTabLeaseAccess(tab.id, debuggerSessionId);
      return actionEngine.typeText(tab.id, {
        ...params,
        sessionId: effectiveScopeId,
        debuggerSessionId,
      });
    }
    case "cua.keypress": {
      const tab = await requireTab(params.tabId);
      assertScriptable(tab);
      await assertTabLeaseAccess(tab.id, debuggerSessionId);
      return actionEngine.dispatchKeyPress(tab.id, {
        ...params,
        sessionId: effectiveScopeId,
        debuggerSessionId,
      });
    }
    case "cdp.call": {
      const tab = await requireTab(params.tabId);
      await assertTabLeaseAccess(tab.id, debuggerSessionId);
      return cdpManager.call(
        tab.id,
        params.method,
        params.params ?? {},
        {
          sessionId: effectiveScopeId,
          debuggerSessionId,
          timeoutMs: params.timeoutMs,
        },
      );
    }
    default:
      throw codedError("method_not_found", `Unsupported kernel command: ${String(command)}`);
  }
}

function integerParameter(value, name, { defaultValue, min, max }) {
  const parsed = value == null ? defaultValue : Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw codedError("invalid_request", `${name} must be an integer from ${min} to ${max}`);
  }
  return parsed;
}

function sanitizeNetworkUrl(value, urlMode = "origin_path") {
  try {
    const url = new URL(String(value));
    if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) return `${url.protocol}`;
    url.username = "";
    url.password = "";
    if (urlMode !== "full") url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return "[unparseable-url]";
  }
}

function networkDurationMs(startedAt, endedAt) {
  if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt) || endedAt < startedAt) return undefined;
  return Number(((endedAt - startedAt) * 1_000).toFixed(3));
}

function publicRequestId(session, requestId) {
  const key = String(requestId ?? "");
  let publicId = session.requestIds.get(key);
  if (!publicId) {
    publicId = `request-${session.nextPublicRequestId++}`;
    session.requestIds.set(key, publicId);
  }
  return publicId;
}

function networkEventFor(session, method, params, source) {
  const sourceKey = typeof source?.sessionId === "string" ? source.sessionId : "root";
  const requestKey = `${sourceKey}:${String(params?.requestId ?? "")}`;
  const known = session.requestMetadata.get(requestKey) || {};
  switch (method) {
    case "Network.requestWillBeSent": {
      const url = sanitizeNetworkUrl(params?.request?.url, session.urlMode);
      const resourceType = String(params?.type || "Other").toLowerCase();
      const method = String(params?.request?.method || "GET").slice(0, 32);
      const startedAt = Number.isFinite(params?.timestamp) ? params.timestamp : undefined;
      session.requestMetadata.set(requestKey, { url, resourceType, method, startedAt });
      return {
        kind: "request",
        requestId: publicRequestId(session, requestKey),
        url,
        method,
        resourceType,
        initiator: {
          type: String(params?.initiator?.type || "other").slice(0, 32),
          ...(params?.initiator?.url ? { url: sanitizeNetworkUrl(params.initiator.url, session.urlMode) } : {}),
        },
      };
    }
    case "Network.responseReceived": {
      const url = sanitizeNetworkUrl(params?.response?.url, session.urlMode);
      const resourceType = String(params?.type || known.resourceType || "Other").toLowerCase();
      const status = Number.isFinite(params?.response?.status) ? params.response.status : undefined;
      session.requestMetadata.set(requestKey, { ...known, url, resourceType, status });
      return {
        kind: "response",
        requestId: publicRequestId(session, requestKey),
        url,
        method: known.method,
        status,
        mimeType: String(params?.response?.mimeType || "").slice(0, 160),
        protocol: String(params?.response?.protocol || "").slice(0, 40),
        resourceType,
        fromDiskCache: Boolean(params?.response?.fromDiskCache),
        fromServiceWorker: Boolean(params?.response?.fromServiceWorker),
      };
    }
    case "Network.loadingFinished": {
      const requestId = publicRequestId(session, requestKey);
      const event = {
        kind: "finished",
        requestId,
        url: known.url,
        method: known.method,
        status: known.status,
        resourceType: known.resourceType || "other",
        durationMs: networkDurationMs(known.startedAt, params?.timestamp),
        encodedDataLength: Number.isFinite(params?.encodedDataLength)
          ? Math.max(0, params.encodedDataLength)
          : undefined,
      };
      session.requestMetadata.delete(requestKey);
      session.requestIds.delete(requestKey);
      return event;
    }
    case "Network.loadingFailed": {
      const requestId = publicRequestId(session, requestKey);
      const event = {
        kind: "failed",
        requestId,
        url: known.url,
        method: known.method,
        status: known.status,
        resourceType: known.resourceType || "other",
        durationMs: networkDurationMs(known.startedAt, params?.timestamp),
        errorText: String(params?.errorText || "Network request failed").slice(0, 240),
        canceled: Boolean(params?.canceled),
        blockedReason: params?.blockedReason
          ? String(params.blockedReason).slice(0, 80)
          : undefined,
      };
      session.requestMetadata.delete(requestKey);
      session.requestIds.delete(requestKey);
      return event;
    }
    case "Network.webSocketCreated": {
      const url = sanitizeNetworkUrl(params?.url, session.urlMode);
      session.requestMetadata.set(requestKey, { url, resourceType: "websocket" });
      return {
        kind: "websocket-created",
        requestId: publicRequestId(session, requestKey),
        url,
        resourceType: "websocket",
      };
    }
    case "Network.webSocketClosed": {
      const requestId = publicRequestId(session, requestKey);
      const event = {
        kind: "websocket-closed",
        requestId,
        url: known.url,
        resourceType: "websocket",
      };
      session.requestMetadata.delete(requestKey);
      session.requestIds.delete(requestKey);
      return event;
    }
    default:
      return null;
  }
}

function networkEventMatches(session, event) {
  if (session.resourceTypes.size > 0 && !session.resourceTypes.has(event.resourceType || "other")) {
    return false;
  }
  if (session.urlIncludes.length > 0) {
    return typeof event.url === "string" && session.urlIncludes.some((value) => event.url.includes(value));
  }
  return true;
}

function publicNetworkEvent(event) {
  const { byteLength, ...value } = event;
  return value;
}

function networkPollResult(session, afterCursor, limit) {
  const earliestCursor = session.events[0]?.cursor ?? session.latestCursor + 1;
  const matching = session.events.filter((event) => event.cursor > afterCursor);
  const selected = matching.slice(0, limit);
  return {
    sessionId: session.id,
    tabId: session.tabId,
    state: session.state,
    cursor: selected.at(-1)?.cursor ?? afterCursor,
    latestCursor: session.latestCursor,
    events: selected.map(publicNetworkEvent),
    hasMore: matching.length > selected.length,
    truncated: afterCursor < earliestCursor - 1,
    dropped: session.dropped,
  };
}

function resolveNetworkWaiters(session) {
  for (const waiter of [...session.waiters]) {
    const result = networkPollResult(session, waiter.afterCursor, waiter.limit);
    if (result.events.length === 0 && session.state === "running") continue;
    session.waiters.delete(waiter);
    clearTimeout(waiter.timeout);
    waiter.resolve(result);
  }
}

function recordNetworkEvent(session, event) {
  if (!event || !networkEventMatches(session, event)) return;
  const stored = {
    ...event,
    cursor: ++session.latestCursor,
    observedAt: new Date().toISOString(),
  };
  stored.byteLength = new TextEncoder().encode(JSON.stringify(stored)).byteLength;
  if (stored.byteLength > session.maxBytes) {
    session.dropped += 1;
    resolveNetworkWaiters(session);
    return;
  }
  session.events.push(stored);
  session.totalBytes += stored.byteLength;
  while (session.events.length > session.maxEvents || session.totalBytes > session.maxBytes) {
    const removed = session.events.shift();
    session.totalBytes -= removed.byteLength;
    session.dropped += 1;
  }
  resolveNetworkWaiters(session);
}

function requireNetworkSession(sessionId) {
  if (typeof sessionId !== "string" || sessionId.length < 20 || sessionId.length > 120) {
    throw codedError("invalid_request", "sessionId is invalid");
  }
  const session = networkSessions.get(sessionId);
  if (!session) throw codedError("network_session_not_found", "Network session was not found");
  return session;
}

function leaseOptions(params) {
  const leaseTtlMs = integerParameter(params.leaseTtlMs, "leaseTtlMs", {
    defaultValue: DEFAULT_LEASE_TTL_MS,
    min: MIN_LEASE_TTL_MS,
    max: MAX_LEASE_TTL_MS,
  });
  if (params.ownerLabel != null && typeof params.ownerLabel !== "string") {
    throw codedError("invalid_request", "ownerLabel must be a string");
  }
  const ownerLabel = typeof params.ownerLabel === "string"
    ? params.ownerLabel.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_LABEL_LENGTH)
    : "";
  return { leaseTtlMs, ownerLabel: ownerLabel || null };
}

function initLease(session, { leaseTtlMs, ownerLabel }) {
  session.leaseTtlMs = leaseTtlMs;
  session.ownerLabel = ownerLabel;
  session.lastUsedAt = Date.now();
  session.inFlight = 0;
}

/** The session holding the tab's Chrome attachment, if the bridge holds one. */
function rootSessionFor(tabId) {
  const raw = rawSessions.get(rawSessionByTabId.get(tabId));
  if (raw?.state === "running") return raw;
  const network = networkSessions.get(networkSessionByTabId.get(tabId));
  if (network?.state === "running" && network.attachmentOwner === "network") return network;
  const turn = turnSessions.get(turnSessionByTabId.get(tabId));
  if (turn?.state === "running") {
    syncTurnSessionMetrics(turn);
    return turn;
  }
  return null;
}

/** A network projection's lease is its Raw root's lease. */
function rootOf(session) {
  if (session.kind === "network" && session.attachmentOwner === "raw") {
    return rawSessions.get(session.rawSessionId) ?? null;
  }
  return session;
}

function projectionsOf(root) {
  if (root.kind !== "raw") return [];
  const network = networkSessions.get(networkSessionByTabId.get(root.tabId));
  return network?.state === "running" && network.rawSessionId === root.id ? [network] : [];
}

function sessionHoldsRoot(sessionId, root) {
  return sessionId === root.id || projectionsOf(root).some((projection) => projection.id === sessionId);
}

function touchLease(session) {
  const now = Date.now();
  session.lastUsedAt = now;
  const root = rootOf(session);
  if (root) root.lastUsedAt = now;
  if (Number.isInteger(session?.tabId)) tabGuard.touchTab(session.tabId);
}

function leaseExpiresAt(root) {
  return root.lastUsedAt + root.leaseTtlMs;
}

/** Commands still awaiting Chrome, or a long poll still waiting, keep a lease. */
function leaseActive(root) {
  if (root.kind === "turn") syncTurnSessionMetrics(root);
  return root.inFlight > 0 ||
    root.waiters.size > 0 ||
    projectionsOf(root).some((projection) => projection.waiters.size > 0);
}

function leaseReclaimable(root, now = Date.now()) {
  if (root.kind === "turn") syncTurnSessionMetrics(root);
  return !leaseActive(root) && now >= leaseExpiresAt(root);
}

function describeSession(session, now = Date.now()) {
  if (session.kind === "turn") syncTurnSessionMetrics(session);
  const described = {
    sessionId: session.id,
    kind: session.kind,
    tabId: session.tabId,
    state: session.state,
    ...(session.endReason ? { endReason: session.endReason } : {}),
    createdAt: session.createdAt,
    lastUsedAt: new Date(session.lastUsedAt).toISOString(),
    ownerLabel: session.ownerLabel ?? null,
    ...(session.kind === "turn" ? { scopeId: session.scopeId } : {}),
  };
  if (session.kind === "network") {
    described.attachmentOwner = session.attachmentOwner;
    if (session.rawSessionId) described.rawSessionId = session.rawSessionId;
  }
  if (rootOf(session) !== session) return described;
  const turnInfo = session.kind === "turn" ? cdpManager.getAttachmentInfo(session.tabId) : null;
  return {
    ...described,
    leaseTtlMs: session.leaseTtlMs,
    expiresAt: new Date(leaseExpiresAt(session)).toISOString(),
    expired: now >= leaseExpiresAt(session),
    inFlight: session.inFlight,
    waiting: session.waiters.size,
    active: leaseActive(session),
    ...(session.kind === "raw" ? { childTargets: session.childSessionIds.size } : {}),
    ...(session.kind === "turn" ? { childTargets: turnInfo?.childTargetCount ?? 0 } : {}),
  };
}

function describeRoot(root, now = Date.now()) {
  return {
    ...describeSession(root, now),
    projections: projectionsOf(root).map((projection) => describeSession(projection, now)),
  };
}

/** Bounded, ID-bearing details explaining who holds a tab and when to retry. */
function occupancyDetails(tabId, now = Date.now()) {
  const claim = tabClaims.get(tabId);
  if (claim) {
    return {
      tabId,
      occupant: { kind: claim.kind, state: "changing", since: new Date(claim.since).toISOString() },
      retryAfterMs: ACTIVE_RETRY_AFTER_MS,
    };
  }
  const root = rootSessionFor(tabId);
  if (!root) return { tabId, occupant: null };
  return {
    tabId,
    occupant: describeRoot(root, now),
    retryAfterMs: leaseActive(root)
      ? ACTIVE_RETRY_AFTER_MS
      : Math.max(0, leaseExpiresAt(root) - now),
  };
}

function claimTab(tabId, kind) {
  const claim = { kind, since: Date.now() };
  tabClaims.set(tabId, claim);
  return () => {
    if (tabClaims.get(tabId) === claim) tabClaims.delete(tabId);
  };
}

/**
 * Reserve a tab for a new attachment. A live lease makes the request busy; an
 * expired, idle lease is closed first (lazy takeover on contention). The check
 * and the claim happen before any await, so concurrent requests cannot both win.
 */
async function acquireTab(tabId, kind, { busyMessage } = {}) {
  const now = Date.now();
  const root = rootSessionFor(tabId);
  if (tabClaims.has(tabId) || (root && !leaseReclaimable(root, now))) {
    throw codedError(
      "debugger_target_busy",
      busyMessage || `A debugger session already owns tab ${tabId}`,
      occupancyDetails(tabId, now),
    );
  }
  const release = claimTab(tabId, kind);
  if (!root) return { reclaimed: null, release };
  try {
    const reclaimed = describeRoot(root, now);
    const cleanupError = await closeRootSession(root, "reclaimed", "lease_expired");
    return { reclaimed: { ...reclaimed, ...(cleanupError ? { cleanupError } : {}) }, release };
  } catch (error) {
    release();
    throw error;
  }
}

function finishNetworkSession(session, state, endReason) {
  session.state = state;
  if (endReason) session.endReason = endReason;
  if (networkSessionByTabId.get(session.tabId) === session.id) networkSessionByTabId.delete(session.tabId);
  resolveNetworkWaiters(session);
}

function finishRawSession(session, state, endReason) {
  const projections = projectionsOf(session);
  session.state = state;
  if (endReason) session.endReason = endReason;
  for (const projection of projections) finishNetworkSession(projection, "detached", endReason || state);
  if (rawSessionByTabId.get(session.tabId) === session.id) rawSessionByTabId.delete(session.tabId);
  for (const childSessionId of session.childSessionIds) {
    unregisterRawChildSession(session, childSessionId);
  }
  resolveRawWaiters(session);
}

/**
 * Release the Chrome attachment held by a root session. Only the session that
 * currently owns the tab's index is ever detached, so a stale ID cannot tear
 * down a newer owner. Chrome's detach also clears this client's Debugger
 * pauses, breakpoints, Fetch interception, and profilers. Returns a cleanup
 * error message when Chrome reported one.
 */
async function closeRootSession(root, finalState, endReason) {
  if (root.state !== "running") return null;
  if (root.kind === "turn") {
    root.state = "stopping";
    const release = tabClaims.has(root.tabId) ? () => {} : claimTab(root.tabId, "stopping");
    let cleanupError = null;
    try {
      await cdpManager.detachTab(root.tabId, endReason || finalState);
    } catch (error) {
      cleanupError = error instanceof Error ? error.message : String(error);
    } finally {
      finishTurnSession(root, finalState, endReason);
      release();
    }
    return cleanupError;
  }
  const projections = projectionsOf(root);
  root.state = "stopping";
  for (const projection of projections) finishNetworkSession(projection, "detached", endReason || finalState);
  const release = tabClaims.has(root.tabId) ? () => {} : claimTab(root.tabId, "stopping");
  let cleanupError = null;
  try {
    if (root.kind === "network") {
      try {
        await chrome.debugger.sendCommand({ tabId: root.tabId }, "Network.disable");
      } catch {
        // The tab or debugger may already be gone.
      }
    }
    try {
      await chrome.debugger.detach({ tabId: root.tabId });
    } catch (error) {
      // Usually the target is already detached or closed. A real failure
      // surfaces again as a refused attach for the next owner.
      cleanupError = error instanceof Error ? error.message : String(error);
    }
  } finally {
    if (cdpManager.getAttachmentInfo(root.tabId)?.borrowedRoot) {
      cdpManager.handleDebuggerDetach({ tabId: root.tabId }, endReason || finalState);
    }
    if (root.kind === "raw") finishRawSession(root, finalState, endReason);
    else finishNetworkSession(root, finalState, endReason);
    release();
  }
  return cleanupError;
}

function findDebuggerSession(sessionId) {
  if (typeof sessionId === "string" && sessionId.startsWith("net_")) return requireNetworkSession(sessionId);
  if (typeof sessionId === "string" && sessionId.startsWith("turn_")) return requireTurnSession(sessionId);
  return requireRawSession(sessionId);
}

function listDebuggerSessions(params) {
  const tabId = params.tabId == null ? null : integerParameter(params.tabId, "tabId", {
    defaultValue: 0,
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
  });
  const now = Date.now();
  const tabIds = new Set([
    ...rawSessionByTabId.keys(),
    ...networkSessionByTabId.keys(),
    ...turnSessionByTabId.keys(),
    ...tabClaims.keys(),
  ]);
  const sessions = [];
  const claims = [];
  for (const id of [...tabIds].sort((a, b) => a - b)) {
    if (tabId != null && id !== tabId) continue;
    const root = rootSessionFor(id);
    if (root) sessions.push(describeRoot(root, now));
    const claim = tabClaims.get(id);
    if (claim) claims.push({ tabId: id, kind: claim.kind, since: new Date(claim.since).toISOString() });
  }
  return { now: new Date(now).toISOString(), sessions, claims };
}

function renewDebuggerSession(params) {
  const session = findDebuggerSession(params.sessionId);
  const root = rootOf(session);
  if (session.state !== "running" || root?.state !== "running") {
    throw codedError("debugger_session_ended", `Debugger session is ${session.state}`, {
      session: describeSession(session),
    });
  }
  if (params.leaseTtlMs != null) {
    root.leaseTtlMs = integerParameter(params.leaseTtlMs, "leaseTtlMs", {
      defaultValue: DEFAULT_LEASE_TTL_MS,
      min: MIN_LEASE_TTL_MS,
      max: MAX_LEASE_TTL_MS,
    });
  }
  touchLease(session);
  return { renewed: true, lease: describeRoot(root) };
}

/**
 * Manually release a tab's attachment. expectedSessionId guards against the
 * holder changing between inspection and recovery; a lease that is still live
 * (unexpired or with work in flight) is released only with confirmed=true.
 * Detaching never rolls back navigation, evaluation, or storage side effects.
 */
async function recoverDebuggerSession(params) {
  const tab = await requireTab(params.tabId);
  if (typeof params.expectedSessionId !== "string" || params.expectedSessionId.length === 0) {
    throw codedError("invalid_request", "expectedSessionId is required");
  }
  const now = Date.now();
  if (tabClaims.has(tab.id)) {
    throw codedError("debugger_target_busy", `Tab ${tab.id} is changing debugger ownership`, occupancyDetails(tab.id, now));
  }
  const root = rootSessionFor(tab.id);
  if (!root) {
    throw codedError("debugger_session_not_found", `No debugger session holds tab ${tab.id}`, { tabId: tab.id, occupant: null });
  }
  if (root.id !== params.expectedSessionId) {
    throw codedError(
      "debugger_session_changed",
      "The tab is held by a different session than expectedSessionId; inspect it again",
      occupancyDetails(tab.id, now),
    );
  }
  const reclaimable = leaseReclaimable(root, now);
  if (!reclaimable && params.confirmed !== true) {
    throw codedError(
      "confirmation_required",
      "The lease is still live; release it only with confirmed=true after the user approves",
      occupancyDetails(tab.id, now),
    );
  }
  const previous = describeRoot(root, now);
  const release = claimTab(tab.id, "recover");
  try {
    const cleanupError = await closeRootSession(root, "reclaimed", reclaimable ? "lease_expired" : "recovered");
    return {
      recovered: true,
      tabId: tab.id,
      previous,
      abandonedInFlight: previous.inFlight,
      ...(cleanupError ? { cleanupError } : {}),
    };
  } finally {
    release();
  }
}

async function startNetworkSession(params) {
  const tab = await requireTab(params.tabId);
  assertScriptable(tab);
  if (!chrome.debugger?.attach || !chrome.debugger?.sendCommand) {
    throw codedError("network_not_supported", "Chrome debugger API is unavailable");
  }
  let rawSession = null;
  if (params.rawSessionId != null) {
    rawSession = requireRawSession(params.rawSessionId);
    if (rawSession.state !== "running") {
      throw codedError("raw_session_detached", `Raw CDP session is ${rawSession.state}`);
    }
    if (rawSession.tabId !== params.tabId) {
      throw codedError("raw_target_not_found", "rawSessionId is attached to a different tab");
    }
    if (projectionsOf(rawSession).length > 0) {
      throw codedError("network_session_exists", `A network session is already running for tab ${params.tabId}`);
    }
  }
  const lease = rawSession ? null : leaseOptions(params);

  const maxEvents = integerParameter(params.maxEvents, "maxEvents", {
    defaultValue: DEFAULT_NETWORK_MAX_EVENTS,
    min: 1,
    max: MAX_NETWORK_EVENTS,
  });
  const maxBytes = integerParameter(params.maxBytes, "maxBytes", {
    defaultValue: DEFAULT_NETWORK_MAX_BYTES,
    min: 65_536,
    max: MAX_NETWORK_BYTES,
  });
  const allowedTypes = new Set([
    "document", "stylesheet", "image", "media", "font", "script",
    "xhr", "fetch", "websocket", "other",
  ]);
  if (params.resourceTypes != null && !Array.isArray(params.resourceTypes)) {
    throw codedError("invalid_request", "resourceTypes must be an array");
  }
  const resourceTypes = new Set((params.resourceTypes || []).map((value) => String(value).toLowerCase()));
  if ([...resourceTypes].some((value) => !allowedTypes.has(value))) {
    throw codedError("invalid_request", "resourceTypes contains an unsupported value");
  }
  const urlIncludes = Array.isArray(params.urlIncludes) ? params.urlIncludes : [];
  if (urlIncludes.length > 20 || urlIncludes.some((value) => typeof value !== "string" || value.length > 200)) {
    throw codedError("invalid_request", "urlIncludes must contain at most 20 strings of 200 characters or fewer");
  }
  const urlMode = params.urlMode == null ? "origin_path" : params.urlMode;
  if (!["origin_path", "full"].includes(urlMode)) {
    throw codedError("invalid_request", "urlMode must be origin_path or full");
  }

  const session = {
    id: `net_${crypto.randomUUID()}`,
    kind: "network",
    tabId: params.tabId,
    state: "starting",
    createdAt: new Date().toISOString(),
    maxEvents,
    maxBytes,
    resourceTypes,
    urlIncludes,
    urlMode,
    attachmentOwner: rawSession ? "raw" : "network",
    rawSessionId: rawSession?.id,
    events: [],
    totalBytes: 0,
    latestCursor: 0,
    dropped: 0,
    requestIds: new Map(),
    requestMetadata: new Map(),
    nextPublicRequestId: 1,
    waiters: new Set(),
  };
  if (lease) initLease(session, lease);
  else session.lastUsedAt = Date.now();
  // A Raw-backed projection rides the Raw attachment and its lease; otherwise
  // this session takes the tab, possibly taking over an expired lease.
  const access = rawSession ? null : await acquireTab(params.tabId, "network");
  if (rawSession) {
    rawSession.inFlight += 1;
    touchLease(rawSession);
  }
  let attached = false;
  try {
    try {
      if (!rawSession) {
        await chrome.debugger.attach({ tabId: params.tabId }, CDP_PROTOCOL_VERSION);
        attached = true;
      }
      await chrome.debugger.sendCommand({ tabId: params.tabId }, "Network.enable", {
        maxTotalBufferSize: maxBytes,
        maxResourceBufferSize: Math.min(maxBytes, 1_000_000),
      });
    } catch (error) {
      if (attached) {
        try {
          await chrome.debugger.detach({ tabId: params.tabId });
        } catch {
          // Ignore cleanup failure after an enable error.
        }
      }
      throw codedError(
        "network_permission_denied",
        error instanceof Error ? error.message : "Chrome refused the network debugging session",
      );
    }
    if (rawSession && rawSession.state !== "running") {
      throw codedError("raw_session_detached", `Raw CDP session is ${rawSession.state}`);
    }
    session.state = "running";
    networkSessions.set(session.id, session);
    networkSessionByTabId.set(session.tabId, session.id);
  } finally {
    if (rawSession) {
      rawSession.inFlight -= 1;
      touchLease(rawSession);
    }
    access?.release();
  }
  return {
    sessionId: session.id,
    tabId: session.tabId,
    state: session.state,
    cursor: 0,
    createdAt: session.createdAt,
    limits: { maxEvents, maxBytes },
    urlMode,
    attachmentOwner: session.attachmentOwner,
    ...(session.rawSessionId ? { rawSessionId: session.rawSessionId } : {}),
    lease: describeRoot(rootOf(session)),
    ...(access?.reclaimed ? { reclaimed: access.reclaimed } : {}),
  };
}

function pollNetworkSession(params) {
  const session = requireNetworkSession(params.sessionId);
  const afterCursor = integerParameter(params.afterCursor, "afterCursor", {
    defaultValue: 0,
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
  });
  const limit = integerParameter(params.limit, "limit", {
    defaultValue: 100,
    min: 1,
    max: MAX_NETWORK_POLL_LIMIT,
  });
  const timeoutMs = integerParameter(params.timeoutMs, "timeoutMs", {
    defaultValue: 10_000,
    min: 0,
    max: 25_000,
  });
  touchLease(session);
  const current = networkPollResult(session, afterCursor, limit);
  if (current.events.length > 0 || timeoutMs === 0 || session.state !== "running") {
    return Promise.resolve(current);
  }
  // A waiting long poll keeps the lease live and renews it when it returns.
  return new Promise((resolve) => {
    const waiter = {
      afterCursor,
      limit,
      resolve(result) {
        touchLease(session);
        resolve(result);
      },
    };
    waiter.timeout = setTimeout(() => {
      session.waiters.delete(waiter);
      waiter.resolve(networkPollResult(session, afterCursor, limit));
    }, timeoutMs);
    session.waiters.add(waiter);
  });
}

async function stopNetworkSession(params) {
  const session = requireNetworkSession(params.sessionId);
  // Stopping an already ended session only reports it; it never touches the
  // tab's current owner. A Raw-backed projection never detaches its Raw root.
  if (session.state === "running") {
    if (session.attachmentOwner === "network") await closeRootSession(session, "stopped");
    else finishNetworkSession(session, "stopped");
  }
  return {
    sessionId: session.id,
    tabId: session.tabId,
    state: session.state,
    finalCursor: session.latestCursor,
    dropped: session.dropped,
    stoppedAt: new Date().toISOString(),
  };
}

function markNetworkSessionDetached(tabId, endReason) {
  const sessionId = networkSessionByTabId.get(tabId);
  const session = sessionId ? networkSessions.get(sessionId) : null;
  if (!session || session.state !== "running") return;
  finishNetworkSession(session, "detached", endReason);
}

function handleDebuggerEvent(source, method, params) {
  cdpManager.handleDebuggerEvent(source, method, params);
  handleRawDebuggerEvent(source, method, params);
  if (!Number.isInteger(source?.tabId)) return;
  const sessionId = networkSessionByTabId.get(source.tabId);
  const session = sessionId ? networkSessions.get(sessionId) : null;
  if (!session || session.state !== "running") return;
  recordNetworkEvent(session, networkEventFor(session, method, params ?? {}, source));
}

function handleDebuggerDetach(source, reason) {
  cdpManager.handleDebuggerDetach(source, reason);
  const handledRaw = handleRawDebuggerDetach(source, reason);
  if (!Number.isInteger(source?.tabId)) return;
  if (!handledRaw) markNetworkSessionDetached(source.tabId, reason || "chrome_detached");
}

function requireRawSession(sessionId) {
  if (typeof sessionId !== "string" || sessionId.length < 20 || sessionId.length > 120) {
    throw codedError("raw_invalid_request", "sessionId is invalid");
  }
  const session = rawSessions.get(sessionId);
  if (!session) throw codedError("raw_session_not_found", "Raw CDP session was not found");
  return session;
}

function rawPollResult(session, afterCursor, limit) {
  const earliestCursor = session.events[0]?.cursor ?? session.latestCursor + 1;
  const matching = session.events.filter((event) => event.cursor > afterCursor);
  const selected = [];
  let selectedBytes = 0;
  for (const event of matching) {
    if (selected.length >= limit) break;
    if (selected.length > 0 && selectedBytes + event.byteLength > MAX_RAW_POLL_BYTES) break;
    selected.push(event);
    selectedBytes += event.byteLength;
  }
  return {
    sessionId: session.id,
    tabId: session.tabId,
    state: session.state,
    cursor: selected.at(-1)?.cursor ?? afterCursor,
    latestCursor: session.latestCursor,
    events: selected.map(publicNetworkEvent),
    hasMore: matching.length > selected.length,
    truncated: afterCursor < earliestCursor - 1,
    dropped: session.dropped,
    captureEvents: session.captureEvents,
  };
}

function resolveRawWaiters(session) {
  for (const waiter of [...session.waiters]) {
    const result = rawPollResult(session, waiter.afterCursor, waiter.limit);
    if (result.events.length === 0 && session.state === "running") continue;
    session.waiters.delete(waiter);
    clearTimeout(waiter.timeout);
    waiter.resolve(result);
  }
}

function recordRawEvent(session, source, method, params) {
  const stored = {
    cursor: ++session.latestCursor,
    observedAt: new Date().toISOString(),
    source,
    method,
    params,
  };
  stored.byteLength = new TextEncoder().encode(JSON.stringify(stored)).byteLength;
  if (stored.byteLength > session.maxBytes || stored.byteLength > MAX_RAW_EVENT_BYTES) {
    session.dropped += 1;
    resolveRawWaiters(session);
    return;
  }
  session.events.push(stored);
  session.totalBytes += stored.byteLength;
  while (session.events.length > session.maxEvents || session.totalBytes > session.maxBytes) {
    const removed = session.events.shift();
    session.totalBytes -= removed.byteLength;
    session.dropped += 1;
  }
  resolveRawWaiters(session);
}

function registerRawChildSession(session, childSessionId) {
  if (typeof childSessionId !== "string" || childSessionId.length === 0) return;
  session.childSessionIds.add(childSessionId);
  rawSessionByChildSessionId.set(childSessionId, session.id);
}

function unregisterRawChildSession(session, childSessionId) {
  if (typeof childSessionId !== "string" || childSessionId.length === 0) return;
  session.childSessionIds.delete(childSessionId);
  if (rawSessionByChildSessionId.get(childSessionId) === session.id) {
    rawSessionByChildSessionId.delete(childSessionId);
  }
}

async function attachRawSession(params) {
  const tab = await requireTab(params.tabId);
  if (!chrome.debugger?.attach || !chrome.debugger?.sendCommand) {
    throw codedError("raw_cdp_not_supported", "Chrome debugger API is unavailable");
  }
  const maxEvents = integerParameter(params.maxEvents, "maxEvents", {
    defaultValue: DEFAULT_RAW_MAX_EVENTS,
    min: 1,
    max: MAX_RAW_EVENTS,
  });
  const maxBytes = integerParameter(params.maxBytes, "maxBytes", {
    defaultValue: DEFAULT_RAW_MAX_BYTES,
    min: 65_536,
    max: MAX_RAW_BYTES,
  });
  const captureEvents = params.captureEvents !== false;
  const lease = leaseOptions(params);
  const session = {
    id: `raw_${crypto.randomUUID()}`,
    kind: "raw",
    tabId: tab.id,
    state: "starting",
    createdAt: new Date().toISOString(),
    maxEvents,
    maxBytes,
    events: [],
    totalBytes: 0,
    latestCursor: 0,
    dropped: 0,
    waiters: new Set(),
    childSessionIds: new Set(),
    captureEvents,
  };
  initLease(session, lease);
  const access = await acquireTab(session.tabId, "raw");
  try {
    try {
      await chrome.debugger.attach({ tabId: session.tabId }, CDP_PROTOCOL_VERSION);
    } catch (error) {
      throw codedError(
        "raw_permission_denied",
        error instanceof Error ? error.message : "Chrome refused the Raw CDP session",
      );
    }
    session.state = "running";
    session.lastUsedAt = Date.now();
    rawSessions.set(session.id, session);
    rawSessionByTabId.set(session.tabId, session.id);
  } finally {
    access.release();
  }
  return {
    sessionId: session.id,
    tabId: session.tabId,
    state: session.state,
    cursor: 0,
    createdAt: session.createdAt,
    limits: {
      maxEvents,
      maxBytes,
      maxEventBytes: MAX_RAW_EVENT_BYTES,
      maxPollBytes: MAX_RAW_POLL_BYTES,
      maxResultBytes: MAX_RAW_RESULT_BYTES,
    },
    captureEvents,
    lease: describeRoot(session),
    ...(access.reclaimed ? { reclaimed: access.reclaimed } : {}),
  };
}

async function sendRawCommand(params) {
  const session = requireRawSession(params.sessionId);
  if (session.state !== "running") {
    throw codedError("raw_session_detached", `Raw CDP session is ${session.state}`);
  }
  if (typeof params.method !== "string" || params.method.length === 0 || params.method.length > 200) {
    throw codedError("raw_invalid_request", "method must be a string from 1 to 200 characters");
  }
  if (params.params != null && (typeof params.params !== "object" || Array.isArray(params.params))) {
    throw codedError("raw_invalid_request", "params must be a JSON object when provided");
  }
  const targetSessionId = params.targetSessionId;
  if (targetSessionId != null) {
    if (typeof targetSessionId !== "string" || !session.childSessionIds.has(targetSessionId)) {
      throw codedError("raw_target_not_found", "targetSessionId is not attached to this Raw CDP session");
    }
  }
  const target = targetSessionId ? { sessionId: targetSessionId } : { tabId: session.tabId };
  // In-flight work keeps the lease from being taken over. A transport timeout
  // upstream does not end the Chrome command, so the count drops only when
  // Chrome settles it.
  session.inFlight += 1;
  touchLease(session);
  try {
    const result = await chrome.debugger.sendCommand(target, params.method, params.params ?? {});
    if (params.method === "Target.attachToTarget" && typeof result?.sessionId === "string") {
      registerRawChildSession(session, result.sessionId);
    } else if (params.method === "Target.detachFromTarget") {
      unregisterRawChildSession(session, params.params?.sessionId);
    }
    const response = { result: result ?? null };
    const byteLength = new TextEncoder().encode(JSON.stringify(response)).byteLength;
    if (byteLength > MAX_RAW_RESULT_BYTES) {
      throw codedError(
        "raw_result_too_large",
        `Raw CDP result exceeds the ${MAX_RAW_RESULT_BYTES}-byte transport limit`,
      );
    }
    return response;
  } catch (error) {
    if (typeof error?.code === "string" && error.code.startsWith("raw_")) throw error;
    throw codedError("raw_cdp_error", error instanceof Error ? error.message : String(error));
  } finally {
    session.inFlight -= 1;
    touchLease(session);
  }
}

function pollRawSession(params) {
  const session = requireRawSession(params.sessionId);
  const afterCursor = integerParameter(params.afterCursor, "afterCursor", {
    defaultValue: 0,
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
  });
  const limit = integerParameter(params.limit, "limit", {
    defaultValue: 100,
    min: 1,
    max: MAX_RAW_POLL_LIMIT,
  });
  const timeoutMs = integerParameter(params.timeoutMs, "timeoutMs", {
    defaultValue: 10_000,
    min: 0,
    max: 25_000,
  });
  touchLease(session);
  const current = rawPollResult(session, afterCursor, limit);
  if (current.events.length > 0 || timeoutMs === 0 || session.state !== "running") {
    return Promise.resolve(current);
  }
  return new Promise((resolve) => {
    const waiter = {
      afterCursor,
      limit,
      resolve(result) {
        touchLease(session);
        resolve(result);
      },
    };
    waiter.timeout = setTimeout(() => {
      session.waiters.delete(waiter);
      waiter.resolve(rawPollResult(session, afterCursor, limit));
    }, timeoutMs);
    session.waiters.add(waiter);
  });
}

async function detachRawSession(params) {
  const session = requireRawSession(params.sessionId);
  // Detaching an already ended (for example reclaimed) session only reports it;
  // it never touches the tab's current owner or that owner's projection.
  if (session.state === "running") await closeRootSession(session, "stopped");
  return {
    sessionId: session.id,
    tabId: session.tabId,
    state: session.state,
    finalCursor: session.latestCursor,
    dropped: session.dropped,
    detachedAt: new Date().toISOString(),
  };
}

function rawSessionForSource(source) {
  const rootSessionId = Number.isInteger(source?.tabId)
    ? rawSessionByTabId.get(source.tabId)
    : undefined;
  const childSessionId = typeof source?.sessionId === "string"
    ? rawSessionByChildSessionId.get(source.sessionId)
    : undefined;
  return rawSessions.get(rootSessionId || childSessionId);
}

function handleRawDebuggerEvent(source, method, params) {
  const session = rawSessionForSource(source);
  if (!session || session.state !== "running") return false;
  if (method === "Target.attachedToTarget") registerRawChildSession(session, params?.sessionId);
  if (method === "Target.detachedFromTarget") unregisterRawChildSession(session, params?.sessionId);
  if (session.captureEvents) recordRawEvent(session, source, method, params ?? {});
  return true;
}

function handleRawDebuggerDetach(source, reason) {
  const session = rawSessionForSource(source);
  if (!session) return false;
  if (typeof source?.sessionId === "string") {
    unregisterRawChildSession(session, source.sessionId);
    return true;
  }
  // Chrome detached the target itself (DevTools took over, the user cancelled
  // the debugging infobar, or the target closed).
  finishRawSession(session, "detached", reason || "chrome_detached");
  return true;
}

function hasActiveTabSession(tabId) {
  if (tabClaims.has(tabId) || pendingTurnAttachByTabId.has(tabId)) return true;
  const root = rootSessionFor(tabId);
  if (!root) return false;
  return !leaseReclaimable(root);
}

const tabGuard = createTabGuard({
  chromeApi: chrome,
  hasActiveSession: hasActiveTabSession,
  async onBeforeAutoReap(tabId, reason) {
    const root = rootSessionFor(tabId);
    if (root && leaseReclaimable(root)) {
      await closeRootSession(root, "reclaimed", reason);
    }
  },
  emitEvent: emitBrowserEvent,
});

async function dispatch(method, params) {
  if (Number.isInteger(params?.tabId) && method !== "tabs.close") {
    tabGuard.touchTab(params.tabId);
  }
  switch (method) {
    case "browser.status": {
      const guard = await tabGuard.describe();
      return {
        connected: true,
        extensionVersion: chrome.runtime.getManifest().version,
        ...(await loadInstance()),
        tabGuard: {
          ...guard.settings,
          managedTabCount: guard.managedTabCount,
        },
      };
    }
    case "tabs.list": {
      const tabs = await chrome.tabs.query({});
      return tabs
        .filter((tab) => tab.url && /^(https?:|file:|about:blank)/.test(tab.url))
        .map(publicTab);
    }
    case "tabs.create": {
      await tabGuard.ensureSlotBeforeCreate();
      const tab = await chrome.tabs.create({ url: safeUrl(params.url || "about:blank"), active: params.active !== false });
      await tabGuard.registerTab(tab);
      return publicTab(tab);
    }
    case "tabs.close": {
      await requireTab(params.tabId);
      if (!(await tabGuard.isOwned(params.tabId))) {
        throw codedError("tab_not_owned", "Only tabs created by Chrome Agent Bridge can be closed");
      }
      const outcome = await tabGuard.closeTabSafely(params.tabId, { reason: "explicit" });
      return {
        closed: true,
        tabId: params.tabId,
        ...(outcome.keptWindowAlive ? { keptWindowAlive: true } : {}),
      };
    }
    case "tabs.activate":
      return activateTab(params.tabId);
    case "tabs.navigate": {
      await requireTab(params.tabId);
      const targetUrl = safeUrl(params.url);
      const updated = publicTab(await chrome.tabs.update(params.tabId, { url: targetUrl }));
      tabGuard.touchTab(params.tabId, updated.url || targetUrl);
      if (params.waitForLoad === true) {
        await waitForTabLoadState(params.tabId, {
          state: params.waitUntil || "load",
          timeoutMs: params.timeoutMs,
          scopeId: normalizeScopeId(params.scopeId),
          debuggerSessionId: params.debuggerSessionId ?? null,
        });
        const settled = publicTab(await requireTab(params.tabId));
        tabGuard.touchTab(params.tabId, settled.url);
        return settled;
      }
      return updated;
    }
    case "kernel.execute":
      return executeKernelRpc(params);
    case "kernel.reset":
      return resetKernelRpc(params);
    case "ax.state":
      return captureAxStateRpc(params);
    case "ax.action":
      return performAxActionRpc(params);
    case "turn.end":
      return endTurnRpc(params);
    case "network.start":
      return startNetworkSession(params);
    case "network.poll":
      return pollNetworkSession(params);
    case "network.stop":
      return stopNetworkSession(params);
    case "raw.attach":
      return attachRawSession(params);
    case "raw.send":
      return sendRawCommand(params);
    case "raw.poll":
      return pollRawSession(params);
    case "raw.detach":
      return detachRawSession(params);
    case "debugger.sessions":
      return listDebuggerSessions(params);
    case "debugger.renew":
      return renewDebuggerSession(params);
    case "debugger.recover":
      return recoverDebuggerSession(params);
    default:
      throw codedError("method_not_found", `Unsupported method: ${method}`);
  }
}

chrome.runtime.onInstalled.addListener(connect);
chrome.runtime.onStartup.addListener(connect);
// Re-apply the stored time-zone override on install, update and browser start so
// Chrome's registrations always match it, including after an update changes the files.
chrome.runtime.onInstalled.addListener(() => void syncTimezone().catch(() => {}));
chrome.runtime.onStartup.addListener(() => void syncTimezone().catch(() => {}));
chrome.action.onClicked.addListener(connect);
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender?.id !== chrome.runtime.id) return false;
  if (overlayController.handleRuntimeMessage(message, sender, sendResponse)) {
    return true;
  }
  if (message?.type === KERNEL_COMMAND_TYPE) {
    const scopeId = typeof message.scopeId === "string" && message.scopeId.trim()
      ? message.scopeId.trim()
      : "default";
    void dispatchKernelCommand(message.command, message.params ?? {}, {
      scopeId,
      requestMeta: message.requestMeta ?? {},
    }).then(
      (result) => sendResponse({ ok: true, result }),
      (error) => sendResponse({ ok: false, error: errorPayload(error, "command_error") }),
    );
    return true;
  }
  if (typeof message?.type === "string" && message.type.startsWith("timezone.")) {
    void handleTimezoneMessage(message).then(
      (result) => sendResponse({ ok: true, result }),
      (error) => sendResponse({ ok: false, error: errorPayload(error, "timezone_error") }),
    );
    return true;
  }
  if (typeof message?.type === "string" && message.type.startsWith("tabGuard.")) {
    void tabGuard.handleMessage(message).then(
      (result) => sendResponse({ ok: true, result }),
      (error) => sendResponse({ ok: false, error: errorPayload(error, "tab_guard_error") }),
    );
    return true;
  }
  if (message?.type === "instance.get" || message?.type === "instance.rename") {
    const pendingInstance = message.type === "instance.get"
      ? loadInstance()
      : renameInstance(message.label);
    void pendingInstance.then(
      (result) => sendResponse({ ok: true, result }),
      (error) => sendResponse({ ok: false, error: errorPayload(error, "instance_error") }),
    );
    return true;
  }
  const action = message?.type === "auth.get"
    ? "get"
    : message?.type === "auth.renew"
      ? "renew"
      : null;
  if (!action) return false;
  void requestAuth(action).then(
    (result) => sendResponse({ ok: true, result }),
    (error) => sendResponse({ ok: false, error: errorPayload(error, "auth_error") }),
  );
  return true;
});
chrome.tabs.onCreated.addListener((tab) => {
  overlayController.handleTabCreated(tab);
  emitBrowserEvent("tab.created", publicTab(tab));
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (typeof changeInfo?.url === "string") {
    tabGuard.syncTabUrl(tabId, changeInfo.url);
  }
  emitBrowserEvent("tab.updated", {
    tabId,
    changeInfo: {
      status: changeInfo.status,
      title: changeInfo.title,
      url: changeInfo.url,
    },
    tab: publicTab(tab),
  });
});
chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
  tabGuard.forgetTab(tabId);
  axEngine.clearTab(tabId);
  void cdpManager.detachTab(tabId, "tab_closed").catch(() => {});
  overlayController.handleTabRemoved(tabId);
  const rawSession = rawSessions.get(rawSessionByTabId.get(tabId));
  if (rawSession) finishRawSession(rawSession, "detached", "tab_closed");
  markNetworkSessionDetached(tabId, "tab_closed");
  emitBrowserEvent("tab.removed", { tabId, ...removeInfo });
});
chrome.tabs.onActivated.addListener((activeInfo) => {
  if (Number.isInteger(activeInfo?.tabId)) tabGuard.touchTab(activeInfo.tabId);
  overlayController.handleTabActivated(activeInfo);
  emitBrowserEvent("tab.activated", activeInfo);
});
chrome.debugger?.onEvent?.addListener(handleDebuggerEvent);
chrome.debugger?.onDetach?.addListener(handleDebuggerDetach);
void overlayController.initialize({ attachTabListeners: false }).catch(() => {});
tabGuard.start();
connect();
