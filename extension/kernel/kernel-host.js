// Layer 2: Kernel Host iframe controller (`extension/js-kernel-host.html`).
// Runs in the extension origin with access to `chrome.runtime.sendMessage`.
// Hosts a hidden sandboxed `<iframe src="js-kernel.html">`, bridges the
// sandboxed Worker's `MessageChannel` agent port to `cab:kernel-command`, and
// collects all `console`, `display`, and `image` emissions during execution.
// Pure ES module with zero Node-only imports.

import {
  INTERNAL_MESSAGE_TYPES,
  KERNEL_COMMAND_TYPE,
  KERNEL_MESSAGE_TYPES,
  createCodedError,
  createEmptyOutput,
  serializeKernelError,
} from "./protocol.js";

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;

function readScopeIdFromWindow(windowObj) {
  try {
    const search = windowObj?.location?.search || "";
    const params = new URLSearchParams(search);
    const value = params.get("scopeId");
    return value && value.trim().length > 0 ? value.trim() : "default";
  } catch {
    return "default";
  }
}

export function createKernelHostController({
  scopeId = null,
  windowObj = globalThis.window,
  documentObj = globalThis.document,
  chromeApi = globalThis.chrome,
  MessageChannelCtor = globalThis.MessageChannel,
  sandboxSrc = "js-kernel.html",
  handshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
  setTimeoutFn = globalThis.setTimeout,
  clearTimeoutFn = globalThis.clearTimeout,
} = {}) {
  const resolvedScopeId = scopeId || readScopeIdFromWindow(windowObj);

  let hostPort = null;
  let sandboxIframe = null;
  let controlPort = null;
  let agentPort = null;
  let sandboxReadyPromise = null;
  let cancelSandboxHandshake = null;
  let activeExecution = null;
  let disposed = false;

  function sendHostResponse(payload) {
    try {
      hostPort?.postMessage(payload);
    } catch {}
  }

  function disposeSandbox() {
    if (cancelSandboxHandshake) {
      const cancelFn = cancelSandboxHandshake;
      cancelSandboxHandshake = null;
      cancelFn();
    }
    if (controlPort) {
      try {
        controlPort.onmessage = null;
        controlPort.close?.();
      } catch {}
      controlPort = null;
    }
    if (agentPort) {
      try {
        agentPort.onmessage = null;
        agentPort.close?.();
      } catch {}
      agentPort = null;
    }
    if (sandboxIframe) {
      try {
        sandboxIframe.remove?.();
      } catch {}
      sandboxIframe = null;
    }
    sandboxReadyPromise = null;
  }

  async function bridgeKernelCommand(port, msg) {
    const { requestId, executionId, command, params } = msg;

    if (!activeExecution || activeExecution.id !== executionId) {
      if (port === agentPort) {
        port.postMessage({
          type: INTERNAL_MESSAGE_TYPES.WORKER_CMD_RESPONSE,
          requestId,
          ok: false,
          error: serializeKernelError(
            createCodedError("kernel_execution_inactive", "Kernel execution is no longer active"),
            "kernel_execution_inactive",
          ),
        });
      }
      return;
    }

    if (typeof chromeApi?.runtime?.sendMessage !== "function") {
      if (port === agentPort) {
        port.postMessage({
          type: INTERNAL_MESSAGE_TYPES.WORKER_CMD_RESPONSE,
          requestId,
          ok: false,
          error: serializeKernelError(
            createCodedError("kernel_bridge_unavailable", "chrome.runtime.sendMessage is unavailable"),
            "kernel_bridge_unavailable",
          ),
        });
      }
      return;
    }

    try {
      const response = await chromeApi.runtime.sendMessage({
        type: KERNEL_COMMAND_TYPE,
        scopeId: resolvedScopeId,
        requestMeta: activeExecution.requestMeta,
        command,
        params: params && typeof params === "object" ? params : {},
      });

      if (port !== agentPort) return;

      if (response && typeof response === "object" && response.ok === true) {
        port.postMessage({
          type: INTERNAL_MESSAGE_TYPES.WORKER_CMD_RESPONSE,
          requestId,
          ok: true,
          result: response.result,
        });
        return;
      }

      if (response && typeof response === "object" && response.ok === false) {
        port.postMessage({
          type: INTERNAL_MESSAGE_TYPES.WORKER_CMD_RESPONSE,
          requestId,
          ok: false,
          error: serializeKernelError(response.error, "command_error"),
        });
        return;
      }

      port.postMessage({
        type: INTERNAL_MESSAGE_TYPES.WORKER_CMD_RESPONSE,
        requestId,
        ok: false,
        error: serializeKernelError(
          createCodedError(
            "kernel_bridge_no_response",
            `Extension service worker returned no response for command "${String(command)}"`,
          ),
          "kernel_bridge_no_response",
        ),
      });
    } catch (error) {
      if (port !== agentPort) return;
      port.postMessage({
        type: INTERNAL_MESSAGE_TYPES.WORKER_CMD_RESPONSE,
        requestId,
        ok: false,
        error: serializeKernelError(error, "kernel_bridge_error"),
      });
    }
  }

  function recordEmission(msg) {
    if (!activeExecution || msg.executionId !== activeExecution.id) return;
    if (msg.kind === "log") {
      activeExecution.output.logs.push(msg.payload);
    } else if (msg.kind === "display") {
      activeExecution.output.displays.push(msg.payload);
    } else if (msg.kind === "image") {
      activeExecution.output.images.push(msg.payload);
    }
  }

  function handleAgentPortMessage(port, event) {
    const msg = event?.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === INTERNAL_MESSAGE_TYPES.WORKER_EMIT) {
      recordEmission(msg);
      return;
    }
    if (msg.type !== INTERNAL_MESSAGE_TYPES.WORKER_CMD_REQUEST) return;
    void bridgeKernelCommand(port, msg);
  }

  function handleControlPortMessage(event) {
    const msg = event?.data;
    if (!msg || typeof msg !== "object") return;

    if (msg.type === INTERNAL_MESSAGE_TYPES.WORKER_EMIT) {
      recordEmission(msg);
      return;
    }

    if (msg.type === INTERNAL_MESSAGE_TYPES.WORKER_RESULT) {
      if (!activeExecution || msg.id !== activeExecution.id) return;
      const finished = activeExecution;
      activeExecution = null;
      const finalOutput =
        msg.output &&
        typeof msg.output === "object" &&
        Array.isArray(msg.output.logs) &&
        Array.isArray(msg.output.displays) &&
        Array.isArray(msg.output.images)
          ? msg.output
          : finished.output;

      if (msg.ok) {
        finalOutput.value = msg.value;
        sendHostResponse({
          id: finished.id,
          ok: true,
          output: finalOutput,
        });
      } else {
        const resetRequired = msg.resetRequired === true;
        if (resetRequired) {
          disposeSandbox();
        }
        sendHostResponse({
          id: finished.id,
          ok: false,
          output: finalOutput,
          error: serializeKernelError(msg.error, "kernel_error"),
          ...(resetRequired ? { resetRequired: true } : {}),
        });
      }
    }
  }

  function ensureSandbox() {
    if (sandboxIframe && controlPort && agentPort && sandboxReadyPromise) {
      return sandboxReadyPromise;
    }

    disposeSandbox();

    const iframe = documentObj.createElement("iframe");
    iframe.style.display = "none";
    iframe.setAttribute("aria-hidden", "true");
    iframe.setAttribute("data-cab-kernel-sandbox", resolvedScopeId);
    iframe.src = sandboxSrc;

    sandboxIframe = iframe;

    sandboxReadyPromise = new Promise((resolve, reject) => {
      let settled = false;

      const cleanupHandshake = () => {
        clearTimeoutFn(timer);
        windowObj.removeEventListener("message", onSandboxReady);
        if (cancelSandboxHandshake === abortHandshake) {
          cancelSandboxHandshake = null;
        }
      };

      const abortHandshake = () => {
        if (settled) return;
        settled = true;
        cleanupHandshake();
        reject(createCodedError("sandbox_disposed", "Sandboxed js-kernel iframe was disposed before ready"));
      };

      const timer = setTimeoutFn(() => {
        if (settled) return;
        settled = true;
        cleanupHandshake();
        disposeSandbox();
        reject(createCodedError("sandbox_init_timeout", "Sandboxed js-kernel iframe handshake timed out"));
      }, handshakeTimeoutMs);

      function onSandboxReady(event) {
        if (settled || !sandboxIframe || event.source !== sandboxIframe.contentWindow) return;
        const msg = event?.data;
        if (msg?.type !== INTERNAL_MESSAGE_TYPES.SANDBOX_READY) return;

        settled = true;
        cleanupHandshake();

        const controlChannel = new MessageChannelCtor();
        const agentChannel = new MessageChannelCtor();
        controlPort = controlChannel.port1;
        agentPort = agentChannel.port1;

        controlPort.onmessage = handleControlPortMessage;
        controlPort.start?.();

        const currentAgentPort = agentPort;
        currentAgentPort.onmessage = (portEvent) => handleAgentPortMessage(currentAgentPort, portEvent);
        currentAgentPort.start?.();

        sandboxIframe.contentWindow.postMessage(
          { type: INTERNAL_MESSAGE_TYPES.SANDBOX_INIT },
          "*",
          [controlChannel.port2, agentChannel.port2],
        );
        resolve();
      }

      cancelSandboxHandshake = abortHandshake;
      windowObj.addEventListener("message", onSandboxReady);

      iframe.onload = () => {
        if (!settled && sandboxIframe === iframe) {
          try {
            iframe.contentWindow?.postMessage({ type: INTERNAL_MESSAGE_TYPES.SANDBOX_PING }, "*");
          } catch {}
        }
      };

      const mountTarget = documentObj.body || documentObj.documentElement;
      mountTarget.appendChild(iframe);
    });

    return sandboxReadyPromise;
  }

  async function handleExecute(msg) {
    if (activeExecution) {
      sendHostResponse({
        id: msg.id,
        ok: false,
        output: createEmptyOutput(),
        error: serializeKernelError(
          createCodedError("kernel_busy", `Scope "${resolvedScopeId}" already has an active execution`),
          "kernel_busy",
        ),
        resetRequired: false,
      });
      return;
    }

    const execution = {
      id: msg.id,
      requestMeta: msg.requestMeta && typeof msg.requestMeta === "object" ? msg.requestMeta : {},
      output: createEmptyOutput(),
    };
    activeExecution = execution;

    try {
      await ensureSandbox();
    } catch (error) {
      if (activeExecution === execution) activeExecution = null;
      sendHostResponse({
        id: msg.id,
        ok: false,
        output: execution.output,
        error: serializeKernelError(error, "sandbox_init_error"),
        resetRequired: true,
      });
      return;
    }

    if (activeExecution !== execution || disposed || !controlPort) return;

    try {
      controlPort.postMessage({
        type: INTERNAL_MESSAGE_TYPES.WORKER_EXEC,
        id: msg.id,
        script: msg.script,
        requestMeta: execution.requestMeta,
      });
    } catch (error) {
      if (activeExecution === execution) activeExecution = null;
      disposeSandbox();
      sendHostResponse({
        id: msg.id,
        ok: false,
        output: execution.output,
        error: serializeKernelError(error, "sandbox_post_error"),
        resetRequired: true,
      });
    }
  }

  function handleCancelOrReset(msg) {
    const isCancel = msg.type === KERNEL_MESSAGE_TYPES.CANCEL;
    const prev = activeExecution;
    activeExecution = null;

    if (controlPort) {
      try {
        controlPort.postMessage({
          type: isCancel ? INTERNAL_MESSAGE_TYPES.SANDBOX_CANCEL : INTERNAL_MESSAGE_TYPES.SANDBOX_RESET,
          id: msg.id,
        });
      } catch {}
    }

    disposeSandbox();

    if (prev) {
      sendHostResponse({
        id: prev.id,
        ok: false,
        output: prev.output,
        error: serializeKernelError(
          createCodedError(
            isCancel ? "kernel_cancelled" : "kernel_reset",
            isCancel ? "Kernel execution cancelled" : "Kernel scope reset",
          ),
          isCancel ? "kernel_cancelled" : "kernel_reset",
        ),
        resetRequired: true,
      });
    }

    sendHostResponse({
      id: msg.id,
      ok: true,
      output: {
        ...createEmptyOutput(),
        value: isCancel
          ? { cancelled: true, scopeId: resolvedScopeId }
          : { reset: true, scopeId: resolvedScopeId },
      },
      resetRequired: isCancel,
    });
  }

  function handleHostPortMessage(event) {
    const msg = event?.data;
    if (!msg || typeof msg !== "object") return;

    if (msg.type === KERNEL_MESSAGE_TYPES.EXECUTE) {
      void handleExecute(msg);
      return;
    }
    if (msg.type === KERNEL_MESSAGE_TYPES.CANCEL || msg.type === KERNEL_MESSAGE_TYPES.RESET) {
      handleCancelOrReset(msg);
    }
  }

  function attachHostPort(port) {
    if (hostPort && hostPort !== port) {
      try {
        hostPort.onmessage = null;
        hostPort.close?.();
      } catch {}
    }
    hostPort = port;
    if (hostPort) {
      hostPort.onmessage = handleHostPortMessage;
      hostPort.start?.();
    }
  }

  function handleParentMessage(event) {
    if (disposed) return;
    if (windowObj?.parent && event.source !== windowObj.parent) return;
    const expectedOrigin = windowObj?.location?.origin;
    if (expectedOrigin && expectedOrigin !== "null" && event.origin && event.origin !== expectedOrigin) {
      return;
    }

    const msg = event?.data;
    if (!msg || typeof msg !== "object") return;

    if (msg.type === INTERNAL_MESSAGE_TYPES.HOST_PING) {
      windowObj.parent?.postMessage(
        { type: INTERNAL_MESSAGE_TYPES.HOST_READY, scopeId: resolvedScopeId },
        expectedOrigin || "*",
      );
      return;
    }

    if (msg.type === INTERNAL_MESSAGE_TYPES.HOST_INIT) {
      const port = event.ports?.[0] || msg.hostPort || null;
      if (port) attachHostPort(port);
    }
  }

  function start() {
    windowObj?.addEventListener("message", handleParentMessage);
    const targetOrigin =
      windowObj?.location?.origin && windowObj.location.origin !== "null"
        ? windowObj.location.origin
        : "*";
    windowObj?.parent?.postMessage(
      { type: INTERNAL_MESSAGE_TYPES.HOST_READY, scopeId: resolvedScopeId },
      targetOrigin,
    );
  }

  function dispose() {
    disposed = true;
    activeExecution = null;
    disposeSandbox();
    windowObj?.removeEventListener("message", handleParentMessage);
    try {
      hostPort?.close?.();
    } catch {}
    hostPort = null;
  }

  return {
    scopeId: resolvedScopeId,
    start,
    dispose,
    attachHostPort,
    ensureSandbox,
    disposeSandbox,
    hasSandbox: () => sandboxIframe !== null,
  };
}

if (
  typeof window !== "undefined" &&
  typeof document !== "undefined" &&
  window.parent &&
  window.parent !== window
) {
  const controller = createKernelHostController();
  controller.start();
}
