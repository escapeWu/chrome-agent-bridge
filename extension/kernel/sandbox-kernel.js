// Layer 3: Sandboxed iframe controller (`extension/js-kernel.html`).
// Runs inside Chrome's MV3 sandboxed page (opaque origin, zero chrome.* access),
// spawns a Blob Web Worker (falling back to a data URL Worker) containing the
// stateful REPL loop, enforces execution timeouts, and bridges the agent
// MessagePort cleanly across Worker resets.
// Pure ES module with zero Node-only imports.

import {
  INTERNAL_MESSAGE_TYPES,
  createCodedError,
  serializeKernelError,
} from "./protocol.js";
import { buildWorkerSource } from "./repl-runtime.js";

const DEFAULT_WORKER_READY_TIMEOUT_MS = 5_000;

export function createSandboxKernelController({
  windowObj = globalThis.window,
  WorkerCtor = globalThis.Worker,
  BlobCtor = globalThis.Blob,
  URLObj = globalThis.URL,
  MessageChannelCtor = globalThis.MessageChannel,
  buildWorkerSourceFn = buildWorkerSource,
  workerReadyTimeoutMs = DEFAULT_WORKER_READY_TIMEOUT_MS,
  setTimeoutFn = globalThis.setTimeout,
  clearTimeoutFn = globalThis.clearTimeout,
} = {}) {
  let controlPort = null;
  let hostAgentPort = null;
  let worker = null;
  let workerBlobUrl = null;
  let workerAgentBridgePort = null;
  let workerReadyPromise = null;
  let activeExec = null;
  let disposed = false;

  function clearActiveTimer() {
    if (activeExec?.timer != null) {
      clearTimeoutFn(activeExec.timer);
      activeExec.timer = null;
    }
  }

  function revokeBlobUrl() {
    if (workerBlobUrl && typeof URLObj?.revokeObjectURL === "function") {
      try {
        URLObj.revokeObjectURL(workerBlobUrl);
      } catch {}
    }
    workerBlobUrl = null;
  }

  function terminateWorker() {
    clearActiveTimer();
    if (workerAgentBridgePort) {
      try {
        workerAgentBridgePort.onmessage = null;
        workerAgentBridgePort.close?.();
      } catch {}
      workerAgentBridgePort = null;
    }
    if (worker) {
      try {
        worker.onmessage = null;
        worker.onerror = null;
        worker.onmessageerror = null;
        worker.terminate?.();
      } catch {}
      worker = null;
    }
    revokeBlobUrl();
    workerReadyPromise = null;
  }

  function createWorkerInstance(source, { preferBlob = true } = {}) {
    if (typeof WorkerCtor !== "function") {
      throw createCodedError("worker_unavailable", "Web Worker API is unavailable in sandbox context");
    }

    if (preferBlob && typeof BlobCtor === "function" && typeof URLObj?.createObjectURL === "function") {
      try {
        const blob = new BlobCtor([source], { type: "text/javascript" });
        const url = URLObj.createObjectURL(blob);
        try {
          const instance = new WorkerCtor(url);
          return { worker: instance, blobUrl: url, transport: "blob" };
        } catch (error) {
          try {
            URLObj.revokeObjectURL(url);
          } catch {}
          throw error;
        }
      } catch {
        // Fall through to data URL Worker below.
      }
    }

    const dataUrl = `data:text/javascript;charset=utf-8,${encodeURIComponent(source)}`;
    const instance = new WorkerCtor(dataUrl);
    return { worker: instance, blobUrl: null, transport: "data" };
  }

  function handleWorkerMessage(event) {
    const msg = event?.data;
    if (!msg || typeof msg !== "object") return;

    if (msg.type === INTERNAL_MESSAGE_TYPES.WORKER_EMIT) {
      if (activeExec && msg.executionId === activeExec.id) {
        controlPort?.postMessage(msg);
      }
      return;
    }

    if (msg.type === INTERNAL_MESSAGE_TYPES.WORKER_RESULT) {
      if (activeExec && msg.id === activeExec.id) {
        clearActiveTimer();
        activeExec = null;
        controlPort?.postMessage(msg);
      }
    }
  }

  function handleWorkerRuntimeError(event) {
    const message = event?.message || event?.error?.message || "Sandboxed kernel worker crashed";
    const err = serializeKernelError(
      event?.error || createCodedError("worker_crash", message),
      "worker_crash",
    );
    const failedExec = activeExec;
    activeExec = null;
    terminateWorker();
    if (failedExec) {
      controlPort?.postMessage({
        type: INTERNAL_MESSAGE_TYPES.WORKER_RESULT,
        id: failedExec.id,
        ok: false,
        error: err,
        resetRequired: true,
      });
    }
  }

  function spawnAndHandshake(source, preferBlob) {
    return new Promise((resolve, reject) => {
      let created;
      try {
        created = createWorkerInstance(source, { preferBlob });
      } catch (error) {
        reject(error);
        return;
      }

      const candidate = created.worker;
      const candidateBlobUrl = created.blobUrl;
      const channel = new MessageChannelCtor();
      const bridgePort = channel.port1;
      const workerPort = channel.port2;
      let settled = false;

      const readyTimer = setTimeoutFn(() => {
        if (settled) return;
        settled = true;
        try {
          bridgePort.close?.();
          candidate.terminate?.();
          if (candidateBlobUrl) URLObj?.revokeObjectURL?.(candidateBlobUrl);
        } catch {}
        reject(createCodedError("worker_init_timeout", "Sandboxed REPL Worker did not become ready in time"));
      }, workerReadyTimeoutMs);

      function cleanupInitHandlers() {
        clearTimeoutFn(readyTimer);
      }

      candidate.onmessage = (event) => {
        const msg = event?.data;
        if (!settled && msg?.type === INTERNAL_MESSAGE_TYPES.WORKER_READY) {
          settled = true;
          cleanupInitHandlers();
          worker = candidate;
          workerBlobUrl = candidateBlobUrl;
          workerAgentBridgePort = bridgePort;
          revokeBlobUrl();

          bridgePort.onmessage = (portEvent) => {
            hostAgentPort?.postMessage(portEvent.data);
          };
          bridgePort.start?.();

          candidate.onmessage = handleWorkerMessage;
          candidate.onerror = handleWorkerRuntimeError;
          candidate.onmessageerror = handleWorkerRuntimeError;
          resolve({ worker: candidate, transport: created.transport });
          return;
        }
        handleWorkerMessage(event);
      };

      candidate.onerror = (event) => {
        if (!settled) {
          settled = true;
          cleanupInitHandlers();
          try {
            bridgePort.close?.();
            candidate.terminate?.();
            if (candidateBlobUrl) URLObj?.revokeObjectURL?.(candidateBlobUrl);
          } catch {}
          reject(
            event?.error ||
              createCodedError("worker_start_failed", event?.message || "Failed to start REPL Worker"),
          );
          return;
        }
        handleWorkerRuntimeError(event);
      };

      try {
        candidate.postMessage({ type: INTERNAL_MESSAGE_TYPES.WORKER_INIT }, [workerPort]);
      } catch (error) {
        settled = true;
        cleanupInitHandlers();
        try {
          bridgePort.close?.();
          candidate.terminate?.();
          if (candidateBlobUrl) URLObj?.revokeObjectURL?.(candidateBlobUrl);
        } catch {}
        reject(error);
      }
    });
  }

  async function ensureWorker() {
    if (worker && workerReadyPromise) return workerReadyPromise;
    const source = buildWorkerSourceFn();
    workerReadyPromise = (async () => {
      try {
        return await spawnAndHandshake(source, true);
      } catch {
        // Retry with data URL Worker when Blob Worker construction or startup fails.
        return await spawnAndHandshake(source, false);
      }
    })();

    try {
      return await workerReadyPromise;
    } catch (error) {
      workerReadyPromise = null;
      throw error;
    }
  }

  async function executeScript(msg) {
    const execId = msg.id;
    const requestMeta = msg.requestMeta && typeof msg.requestMeta === "object" ? msg.requestMeta : {};

    if (activeExec) {
      controlPort?.postMessage({
        type: INTERNAL_MESSAGE_TYPES.WORKER_RESULT,
        id: execId,
        ok: false,
        error: serializeKernelError(
          createCodedError("kernel_busy", "Another script execution is already running in this sandbox"),
          "kernel_busy",
        ),
        resetRequired: false,
      });
      return;
    }

    const execRecord = { id: execId, timer: null };
    activeExec = execRecord;

    try {
      await ensureWorker();
    } catch (error) {
      if (activeExec === execRecord) activeExec = null;
      terminateWorker();
      controlPort?.postMessage({
        type: INTERNAL_MESSAGE_TYPES.WORKER_RESULT,
        id: execId,
        ok: false,
        error: serializeKernelError(error, "worker_start_failed"),
        resetRequired: true,
      });
      return;
    }

    // Check if cancelled while Worker was starting up.
    if (activeExec !== execRecord || disposed || !worker) return;

    const timeoutMs = Number(requestMeta.timeoutMs);
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      execRecord.timer = setTimeoutFn(() => {
        if (activeExec !== execRecord) return;
        activeExec = null;
        terminateWorker();
        controlPort?.postMessage({
          type: INTERNAL_MESSAGE_TYPES.WORKER_RESULT,
          id: execId,
          ok: false,
          error: serializeKernelError(
            createCodedError("kernel_timeout", `Kernel script timed out after ${timeoutMs}ms`),
            "kernel_timeout",
          ),
          resetRequired: true,
        });
      }, timeoutMs);
    }

    try {
      worker.postMessage({
        type: INTERNAL_MESSAGE_TYPES.WORKER_EXEC,
        id: execId,
        script: msg.script,
        requestMeta,
      });
    } catch (error) {
      if (activeExec === execRecord) {
        clearActiveTimer();
        activeExec = null;
      }
      terminateWorker();
      controlPort?.postMessage({
        type: INTERNAL_MESSAGE_TYPES.WORKER_RESULT,
        id: execId,
        ok: false,
        error: serializeKernelError(error, "worker_post_failed"),
        resetRequired: true,
      });
    }
  }

  function handleControlMessage(event) {
    const msg = event?.data;
    if (!msg || typeof msg !== "object") return;

    if (msg.type === INTERNAL_MESSAGE_TYPES.WORKER_EXEC) {
      void executeScript(msg);
      return;
    }

    if (
      msg.type === INTERNAL_MESSAGE_TYPES.SANDBOX_CANCEL ||
      msg.type === INTERNAL_MESSAGE_TYPES.SANDBOX_RESET
    ) {
      const isCancel = msg.type === INTERNAL_MESSAGE_TYPES.SANDBOX_CANCEL;
      const prevExec = activeExec;
      activeExec = null;
      terminateWorker();

      if (prevExec) {
        controlPort?.postMessage({
          type: INTERNAL_MESSAGE_TYPES.WORKER_RESULT,
          id: prevExec.id,
          ok: false,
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

      controlPort?.postMessage({
        type: INTERNAL_MESSAGE_TYPES.SANDBOX_ACK,
        id: msg.id,
        resetRequired: isCancel,
      });
    }
  }

  function attachPorts(nextControlPort, nextAgentPort) {
    if (controlPort) {
      try {
        controlPort.onmessage = null;
        controlPort.close?.();
      } catch {}
    }
    if (hostAgentPort) {
      try {
        hostAgentPort.onmessage = null;
        hostAgentPort.close?.();
      } catch {}
    }

    controlPort = nextControlPort;
    hostAgentPort = nextAgentPort;

    if (controlPort) {
      controlPort.onmessage = handleControlMessage;
      controlPort.start?.();
    }
    if (hostAgentPort) {
      hostAgentPort.onmessage = (event) => {
        workerAgentBridgePort?.postMessage(event.data);
      };
      hostAgentPort.start?.();
    }
  }

  function handleWindowMessage(event) {
    if (disposed) return;
    if (windowObj?.parent && event.source !== windowObj.parent) return;
    const msg = event?.data;
    if (!msg || typeof msg !== "object") return;

    if (msg.type === INTERNAL_MESSAGE_TYPES.SANDBOX_PING) {
      windowObj.parent?.postMessage({ type: INTERNAL_MESSAGE_TYPES.SANDBOX_READY }, "*");
      return;
    }

    if (msg.type === INTERNAL_MESSAGE_TYPES.SANDBOX_INIT) {
      const nextControl = event.ports?.[0] || msg.controlPort || null;
      const nextAgent = event.ports?.[1] || msg.agentPort || null;
      attachPorts(nextControl, nextAgent);
    }
  }

  function start() {
    windowObj?.addEventListener("message", handleWindowMessage);
    windowObj?.parent?.postMessage({ type: INTERNAL_MESSAGE_TYPES.SANDBOX_READY }, "*");
  }

  function dispose() {
    disposed = true;
    activeExec = null;
    terminateWorker();
    windowObj?.removeEventListener("message", handleWindowMessage);
    try {
      controlPort?.close?.();
      hostAgentPort?.close?.();
    } catch {}
    controlPort = null;
    hostAgentPort = null;
  }

  return {
    start,
    dispose,
    attachPorts,
    ensureWorker,
    terminateWorker,
    hasWorker: () => worker !== null,
  };
}

if (
  typeof window !== "undefined" &&
  typeof document !== "undefined" &&
  window.parent &&
  window.parent !== window
) {
  const controller = createSandboxKernelController();
  controller.start();
}
