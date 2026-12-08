// Layer 1: Offscreen document kernel coordinator (`extension/offscreen.html`).
// Listens on `chrome.runtime.onMessage` for `js-kernel:execute`, `js-kernel:cancel`,
// and `js-kernel:reset` requests from `service-worker.js`, manages a Map of
// `scopeId` -> hidden `<iframe src="js-kernel-host.html?scopeId=...">`, and
// serializes executions per `scopeId` while isolating scopes in parallel.
// Pure ES module with zero Node-only imports.

import {
  INTERNAL_MESSAGE_TYPES,
  KERNEL_MESSAGE_TYPES,
  createCodedError,
  createEmptyOutput,
  isKernelMessage,
  isKernelResponse,
  serializeKernelError,
} from "./protocol.js";

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;
const DEFAULT_CANCEL_GRACE_MS = 50;

export function createOffscreenKernelManager({
  windowObj = globalThis.window,
  documentObj = globalThis.document,
  chromeApi = globalThis.chrome,
  MessageChannelCtor = globalThis.MessageChannel,
  hostSrc = "js-kernel-host.html",
  handshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
  cancelGraceMs = DEFAULT_CANCEL_GRACE_MS,
  setTimeoutFn = globalThis.setTimeout,
  clearTimeoutFn = globalThis.clearTimeout,
} = {}) {
  /** @type {Map<string, any>} */
  const scopes = new Map();
  let runtimeListener = null;

  function getTargetOrigin() {
    const origin = windowObj?.location?.origin;
    return origin && origin !== "null" ? origin : "*";
  }

  function makeCancelledResponse(id, code, message, output = createEmptyOutput()) {
    return {
      id,
      ok: false,
      output,
      error: serializeKernelError(createCodedError(code, message), code),
      resetRequired: true,
    };
  }

  function getOrCreateScope(scopeId) {
    let scope = scopes.get(scopeId);
    if (!scope) {
      scope = {
        scopeId,
        iframe: null,
        port: null,
        readyPromise: null,
        cancelHandshake: null,
        pending: new Map(),
        active: null,
        queue: [],
        draining: false,
      };
      scopes.set(scopeId, scope);
    }
    return scope;
  }

  function teardownHostIframe(scope) {
    if (scope.cancelHandshake) {
      const cancelFn = scope.cancelHandshake;
      scope.cancelHandshake = null;
      cancelFn();
    }
    if (scope.port) {
      try {
        scope.port.onmessage = null;
        scope.port.close?.();
      } catch {}
      scope.port = null;
    }
    if (scope.iframe) {
      try {
        scope.iframe.remove?.();
      } catch {}
      scope.iframe = null;
    }
    scope.readyPromise = null;
  }

  function cleanupIdleScope(scope) {
    if (!scope.iframe && !scope.active && scope.queue.length === 0 && scope.pending.size === 0) {
      scopes.delete(scope.scopeId);
    }
  }

  function ensureHostIframe(scope) {
    if (scope.iframe && scope.port && scope.readyPromise) {
      return scope.readyPromise;
    }

    teardownHostIframe(scope);

    const iframe = documentObj.createElement("iframe");
    iframe.style.display = "none";
    iframe.setAttribute("aria-hidden", "true");
    iframe.setAttribute("data-cab-kernel-scope", scope.scopeId);
    iframe.src = `${hostSrc}?scopeId=${encodeURIComponent(scope.scopeId)}`;
    scope.iframe = iframe;

    const targetOrigin = getTargetOrigin();

    scope.readyPromise = new Promise((resolve, reject) => {
      let settled = false;

      const cleanupHandshake = () => {
        clearTimeoutFn(timer);
        windowObj.removeEventListener("message", onHostReady);
        if (scope.cancelHandshake === abortHandshake) {
          scope.cancelHandshake = null;
        }
      };

      const abortHandshake = () => {
        if (settled) return;
        settled = true;
        cleanupHandshake();
        reject(createCodedError("host_disposed", `Kernel host iframe for "${scope.scopeId}" was disposed before ready`));
      };

      const timer = setTimeoutFn(() => {
        if (settled) return;
        settled = true;
        cleanupHandshake();
        if (scope.iframe === iframe) teardownHostIframe(scope);
        reject(createCodedError("host_init_timeout", `Kernel host iframe for "${scope.scopeId}" timed out`));
      }, handshakeTimeoutMs);

      function onHostReady(event) {
        if (settled || scope.iframe !== iframe || event.source !== iframe.contentWindow) return;
        if (targetOrigin !== "*" && event.origin && event.origin !== targetOrigin) return;
        const msg = event?.data;
        if (msg?.type !== INTERNAL_MESSAGE_TYPES.HOST_READY) return;

        settled = true;
        cleanupHandshake();

        const channel = new MessageChannelCtor();
        scope.port = channel.port1;
        scope.port.onmessage = (portEvent) => {
          const response = portEvent?.data;
          if (!response || typeof response.id !== "string") return;
          const waiter = scope.pending.get(response.id);
          if (!waiter) return;
          scope.pending.delete(response.id);
          waiter.resolve(response);
        };
        scope.port.start?.();

        iframe.contentWindow.postMessage(
          { type: INTERNAL_MESSAGE_TYPES.HOST_INIT, scopeId: scope.scopeId },
          targetOrigin,
          [channel.port2],
        );
        resolve();
      }

      scope.cancelHandshake = abortHandshake;
      windowObj.addEventListener("message", onHostReady);

      iframe.onload = () => {
        if (!settled && scope.iframe === iframe) {
          try {
            iframe.contentWindow?.postMessage(
              { type: INTERNAL_MESSAGE_TYPES.HOST_PING, scopeId: scope.scopeId },
              targetOrigin,
            );
          } catch {}
        }
      };

      const mountTarget = documentObj.body || documentObj.documentElement;
      mountTarget.appendChild(iframe);
    });

    return scope.readyPromise;
  }

  async function runQueuedExecution(scope, item) {
    const { message, resolve } = item;
    if (item.cancelled) return;

    scope.active = item;

    try {
      await ensureHostIframe(scope);
    } catch (error) {
      if (scope.active === item) scope.active = null;
      if (!item.settled) {
        item.settled = true;
        resolve({
          id: message.id,
          ok: false,
          output: createEmptyOutput(),
          error: serializeKernelError(error, "host_init_error"),
          resetRequired: true,
        });
      }
      return;
    }

    if (item.cancelled || item.settled || !scope.port) {
      if (scope.active === item) scope.active = null;
      return;
    }

    const response = await new Promise((resolveResponse) => {
      scope.pending.set(message.id, {
        resolve(resp) {
          item.hostResponse = resp;
          resolveResponse(resp);
        },
      });
      try {
        scope.port.postMessage(message);
      } catch (error) {
        scope.pending.delete(message.id);
        const failResp = {
          id: message.id,
          ok: false,
          output: createEmptyOutput(),
          error: serializeKernelError(error, "host_post_error"),
          resetRequired: true,
        };
        item.hostResponse = failResp;
        resolveResponse(failResp);
      }
    });

    if (scope.active === item) scope.active = null;

    if (response?.resetRequired === true) {
      teardownHostIframe(scope);
    }

    if (!item.settled) {
      item.settled = true;
      resolve(
        isKernelResponse(response)
          ? response
          : {
              id: message.id,
              ok: false,
              output: createEmptyOutput(),
              error: serializeKernelError(
                createCodedError("invalid_kernel_response", "Kernel host returned an invalid response"),
                "invalid_kernel_response",
              ),
              resetRequired: true,
            },
      );
    }
  }

  async function drainScopeQueue(scope) {
    if (scope.draining) return;
    scope.draining = true;
    try {
      while (scope.queue.length > 0) {
        const next = scope.queue.shift();
        if (!next || next.cancelled) continue;
        await runQueuedExecution(scope, next);
      }
    } finally {
      scope.draining = false;
      cleanupIdleScope(scope);
    }
  }

  function enqueueExecute(message) {
    const scope = getOrCreateScope(message.scopeId);
    return new Promise((resolve) => {
      scope.queue.push({
        message,
        resolve,
        settled: false,
        cancelled: false,
      });
      void drainScopeQueue(scope);
    });
  }

  async function cancelOrResetScope(message) {
    const isCancel = message.type === KERNEL_MESSAGE_TYPES.CANCEL;
    const code = isCancel ? "kernel_cancelled" : "kernel_reset";
    const reason = isCancel ? "Kernel execution cancelled" : "Kernel scope reset";
    const scope = scopes.get(message.scopeId);

    if (!scope) {
      return {
        id: message.id,
        ok: true,
        output: {
          ...createEmptyOutput(),
          value: isCancel
            ? { cancelled: true, scopeId: message.scopeId }
            : { reset: true, scopeId: message.scopeId },
        },
        resetRequired: isCancel,
      };
    }

    // Cancel every queued execution immediately so nothing starts behind cancel/reset.
    const queued = scope.queue.splice(0, scope.queue.length);
    for (const item of queued) {
      item.cancelled = true;
      if (!item.settled) {
        item.settled = true;
        item.resolve(makeCancelledResponse(item.message.id, code, reason));
      }
    }

    const active = scope.active;

    // Give the host iframe a brief grace window to flush partial output and tear down
    // its sandbox cleanly, then unconditionally destroy the host iframe.
    if (scope.port && active) {
      await new Promise((resolveAck) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeoutFn(graceTimer);
          scope.pending.delete(message.id);
          resolveAck();
        };

        const graceTimer = setTimeoutFn(finish, cancelGraceMs);
        scope.pending.set(message.id, { resolve: finish });
        try {
          scope.port.postMessage(message);
        } catch {
          finish();
        }
      });
    }

    // Resolve any remaining pending waiters before tearing down the iframe.
    for (const [pendingId, waiter] of scope.pending.entries()) {
      scope.pending.delete(pendingId);
      waiter.resolve(makeCancelledResponse(pendingId, code, reason));
    }

    if (active && !active.settled) {
      active.cancelled = true;
      active.settled = true;
      active.resolve(
        active.hostResponse && isKernelResponse(active.hostResponse)
          ? active.hostResponse
          : makeCancelledResponse(active.message.id, code, reason),
      );
    }
    scope.active = null;

    teardownHostIframe(scope);
    scopes.delete(scope.scopeId);

    return {
      id: message.id,
      ok: true,
      output: {
        ...createEmptyOutput(),
        value: isCancel
          ? { cancelled: true, scopeId: message.scopeId }
          : { reset: true, scopeId: message.scopeId },
      },
      resetRequired: isCancel,
    };
  }

  async function handleKernelMessage(message) {
    if (!isKernelMessage(message)) {
      return {
        id: typeof message?.id === "string" && message.id ? message.id : "invalid",
        ok: false,
        output: createEmptyOutput(),
        error: serializeKernelError(
          createCodedError("invalid_kernel_message", "Malformed js-kernel request message"),
          "invalid_kernel_message",
        ),
        resetRequired: false,
      };
    }

    if (message.type === KERNEL_MESSAGE_TYPES.EXECUTE) {
      return enqueueExecute(message);
    }
    if (message.type === KERNEL_MESSAGE_TYPES.CANCEL || message.type === KERNEL_MESSAGE_TYPES.RESET) {
      return cancelOrResetScope(message);
    }

    return {
      id: message.id,
      ok: false,
      output: createEmptyOutput(),
      error: serializeKernelError(
        createCodedError("unsupported_kernel_message", `Unsupported kernel message type: ${message.type}`),
        "unsupported_kernel_message",
      ),
      resetRequired: false,
    };
  }

  function start() {
    if (runtimeListener || !chromeApi?.runtime?.onMessage?.addListener) return;

    runtimeListener = (message, sender, sendResponse) => {
      if (sender?.id && chromeApi.runtime.id && sender.id !== chromeApi.runtime.id) {
        return false;
      }
      if (!isKernelMessage(message)) {
        return false;
      }

      void handleKernelMessage(message)
        .then((response) => sendResponse(response))
        .catch((error) => {
          sendResponse({
            id: message.id,
            ok: false,
            output: createEmptyOutput(),
            error: serializeKernelError(error, "offscreen_kernel_error"),
            resetRequired: true,
          });
        });

      return true;
    };

    chromeApi.runtime.onMessage.addListener(runtimeListener);
  }

  function dispose() {
    if (runtimeListener && chromeApi?.runtime?.onMessage?.removeListener) {
      chromeApi.runtime.onMessage.removeListener(runtimeListener);
    }
    runtimeListener = null;

    for (const scope of scopes.values()) {
      for (const item of scope.queue.splice(0, scope.queue.length)) {
        item.cancelled = true;
        if (!item.settled) {
          item.settled = true;
          item.resolve(makeCancelledResponse(item.message.id, "kernel_disposed", "Offscreen kernel disposed"));
        }
      }
      for (const [pendingId, waiter] of scope.pending.entries()) {
        scope.pending.delete(pendingId);
        waiter.resolve(makeCancelledResponse(pendingId, "kernel_disposed", "Offscreen kernel disposed"));
      }
      teardownHostIframe(scope);
    }
    scopes.clear();
  }

  return {
    start,
    dispose,
    handleKernelMessage,
    hasScope: (scopeId) => scopes.has(scopeId),
    getScopeCount: () => scopes.size,
  };
}

if (
  typeof window !== "undefined" &&
  typeof document !== "undefined" &&
  typeof chrome !== "undefined" &&
  chrome?.runtime?.onMessage
) {
  const manager = createOffscreenKernelManager();
  manager.start();
}
