// Shared protocol constants, message validation, and structured-clone-safe
// serialization helpers for the Chrome MV3 3-layer js-kernel.
// Pure ES module with zero Node-only imports.

export const KERNEL_MESSAGE_TYPES = Object.freeze({
  EXECUTE: "js-kernel:execute",
  CANCEL: "js-kernel:cancel",
  RESET: "js-kernel:reset",
});

export const KERNEL_COMMAND_TYPE = "cab:kernel-command";

export const INTERNAL_MESSAGE_TYPES = Object.freeze({
  HOST_READY: "cab:js-kernel:host-ready",
  HOST_PING: "cab:js-kernel:host-ping",
  HOST_INIT: "cab:js-kernel:host-init",
  SANDBOX_READY: "cab:js-kernel:sandbox-ready",
  SANDBOX_PING: "cab:js-kernel:sandbox-ping",
  SANDBOX_INIT: "cab:js-kernel:sandbox-init",
  SANDBOX_RESET: "cab:js-kernel:sandbox-reset",
  SANDBOX_CANCEL: "cab:js-kernel:sandbox-cancel",
  SANDBOX_ACK: "cab:js-kernel:sandbox-ack",
  WORKER_INIT: "cab:js-kernel:worker-init",
  WORKER_READY: "cab:js-kernel:worker-ready",
  WORKER_EXEC: "cab:js-kernel:worker-exec",
  WORKER_EMIT: "cab:js-kernel:worker-emit",
  WORKER_RESULT: "cab:js-kernel:worker-result",
  WORKER_CMD_REQUEST: "cab:js-kernel:worker-cmd-request",
  WORKER_CMD_RESPONSE: "cab:js-kernel:worker-cmd-response",
});

const VALID_KERNEL_TYPES = new Set(Object.values(KERNEL_MESSAGE_TYPES));

/**
 * Self-contained factory for pure serialization helpers so both ES module
 * consumers and the sandboxed Blob/data-URL Web Worker run identical logic
 * without duplicating code or relying on cross-origin imports.
 */
export function initProtocolHelpers() {
  const DEFAULT_MAX_DEPTH = 8;
  const DEFAULT_MAX_ITEMS = 200;
  const DEFAULT_MAX_STRING_LENGTH = 100_000;

  function truncateString(text, maxLen) {
    if (text.length <= maxLen) return text;
    const omitted = text.length - maxLen;
    return `${text.slice(0, maxLen)}… [truncated ${omitted} chars]`;
  }

  function toSerializableValue(value, options = {}, _seen = new WeakSet(), _depth = 0) {
    const maxDepth = Number.isInteger(options.maxDepth) ? options.maxDepth : DEFAULT_MAX_DEPTH;
    const maxItems = Number.isInteger(options.maxItems) ? options.maxItems : DEFAULT_MAX_ITEMS;
    const maxStringLength = Number.isInteger(options.maxStringLength)
      ? options.maxStringLength
      : DEFAULT_MAX_STRING_LENGTH;

    if (value === undefined || value === null) return value;
    const kind = typeof value;
    if (kind === "boolean") return value;
    if (kind === "number") {
      if (Number.isFinite(value)) return value;
      return String(value);
    }
    if (kind === "string") return truncateString(value, maxStringLength);
    if (kind === "bigint") return `${value.toString()}n`;
    if (kind === "symbol") return String(value);
    if (kind === "function") return `[Function: ${value.name || "anonymous"}]`;

    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
    }
    if (value instanceof RegExp) return value.toString();
    if (value instanceof URL) return value.toString();
    if (value instanceof Error) {
      return serializeKernelError(value, typeof value.code === "string" ? value.code : "error");
    }

    if (ArrayBuffer.isView(value)) {
      if (value instanceof DataView) {
        return `[DataView(${value.byteLength})]`;
      }
      const limit = Math.min(value.length, maxItems);
      const out = [];
      for (let i = 0; i < limit; i += 1) out.push(Number(value[i]));
      if (value.length > limit) out.push(`… (+${value.length - limit} items)`);
      return out;
    }
    if (value instanceof ArrayBuffer) {
      return `[ArrayBuffer(${value.byteLength})]`;
    }

    if (_seen.has(value)) return "[Circular]";
    if (_depth >= maxDepth) {
      if (Array.isArray(value)) return `[Array(${value.length})]`;
      const ctorName = value?.constructor?.name;
      return ctorName && ctorName !== "Object" ? `[${ctorName}]` : "[Object]";
    }

    _seen.add(value);
    try {
      if (Array.isArray(value)) {
        const limit = Math.min(value.length, maxItems);
        const result = [];
        for (let i = 0; i < limit; i += 1) {
          result.push(toSerializableValue(value[i], options, _seen, _depth + 1));
        }
        if (value.length > limit) {
          result.push(`… (+${value.length - limit} items)`);
        }
        return result;
      }

      if (value instanceof Set) {
        const result = [];
        let count = 0;
        for (const item of value) {
          if (count >= maxItems) {
            result.push(`… (+${value.size - count} items)`);
            break;
          }
          result.push(toSerializableValue(item, options, _seen, _depth + 1));
          count += 1;
        }
        return result;
      }

      if (value instanceof Map) {
        const entries = {};
        let count = 0;
        for (const [k, v] of value.entries()) {
          if (count >= maxItems) {
            entries["…"] = `(+${value.size - count} entries)`;
            break;
          }
          entries[String(k)] = toSerializableValue(v, options, _seen, _depth + 1);
          count += 1;
        }
        return entries;
      }

      const out = {};
      const keys = Object.keys(value);
      const limit = Math.min(keys.length, maxItems);
      for (let i = 0; i < limit; i += 1) {
        const key = keys[i];
        let propVal;
        try {
          propVal = value[key];
        } catch (err) {
          propVal = `[Unreadable: ${err instanceof Error ? err.message : String(err)}]`;
        }
        if (propVal !== undefined) {
          out[key] = toSerializableValue(propVal, options, _seen, _depth + 1);
        }
      }
      if (keys.length > limit) {
        out["…"] = `(+${keys.length - limit} keys)`;
      }
      return out;
    } finally {
      _seen.delete(value);
    }
  }

  function serializeKernelError(error, fallbackCode = "kernel_error") {
    if (error && typeof error === "object") {
      const name = typeof error.name === "string" && error.name.length > 0
        ? error.name
        : error instanceof Error
          ? error.constructor?.name || "Error"
          : "Error";
      const code = typeof error.code === "string" && error.code.length > 0
        ? error.code
        : fallbackCode;
      const message = typeof error.message === "string" && error.message.length > 0
        ? error.message
        : error instanceof Error
          ? error.toString()
          : String(error);
      const serialized = { name, code, message };
      if (typeof error.stack === "string" && error.stack.length > 0) {
        serialized.stack = truncateString(error.stack, 16_000);
      }
      if (error.details !== undefined) {
        serialized.details = toSerializableValue(error.details);
      }
      return serialized;
    }
    if (typeof error === "string") {
      return { name: "Error", code: fallbackCode, message: error };
    }
    return {
      name: "Error",
      code: fallbackCode,
      message: error === undefined || error === null ? "Unknown kernel error" : String(error),
    };
  }

  function deserializeKernelError(payload, fallbackCode = "kernel_error") {
    const normalized = serializeKernelError(payload, fallbackCode);
    const err = new Error(normalized.message);
    err.name = normalized.name;
    err.code = normalized.code;
    if (normalized.details !== undefined) err.details = normalized.details;
    if (normalized.stack) err.remoteStack = normalized.stack;
    return err;
  }

  function inferImageMimeType(base64) {
    if (typeof base64 !== "string") return "image/jpeg";
    if (base64.startsWith("iVBORw0KGgo")) return "image/png";
    if (base64.startsWith("/9j/")) return "image/jpeg";
    if (base64.startsWith("UklGR")) return "image/webp";
    if (base64.startsWith("R0lGOD")) return "image/gif";
    return "image/jpeg";
  }

  function normalizeImagePayload(input) {
    if (typeof input === "string") {
      const dataUrlMatch = /^data:([^;]+);base64,(.+)$/s.exec(input);
      if (dataUrlMatch) {
        return {
          mimeType: dataUrlMatch[1],
          data: dataUrlMatch[2],
        };
      }
      if (input.length === 0) {
        throw new TypeError("Image data must be a non-empty base64 string or data URL");
      }
      return {
        mimeType: inferImageMimeType(input),
        data: input,
      };
    }

    if (!input || typeof input !== "object") {
      throw new TypeError("Image payload must be a string or object with data/dataUrl");
    }

    let data = typeof input.data === "string" ? input.data : null;
    let mimeType = typeof input.mimeType === "string" && input.mimeType.length > 0
      ? input.mimeType
      : null;

    if (!data && typeof input.dataUrl === "string") {
      const match = /^data:([^;]+);base64,(.+)$/s.exec(input.dataUrl);
      if (match) {
        mimeType = mimeType || match[1];
        data = match[2];
      }
    }

    if (!data) {
      throw new TypeError("Image payload must contain non-empty base64 `data` or `dataUrl`");
    }

    const normalized = {
      data,
      mimeType: mimeType || inferImageMimeType(data),
    };
    if (Number.isInteger(input.tabId)) normalized.tabId = input.tabId;
    if (typeof input.label === "string" && input.label.length > 0) normalized.label = input.label;
    if (typeof input.title === "string" && input.title.length > 0) normalized.title = input.title;
    if (typeof input.url === "string" && input.url.length > 0) normalized.url = input.url;
    if (Number.isFinite(input.width)) normalized.width = input.width;
    if (Number.isFinite(input.height)) normalized.height = input.height;
    return normalized;
  }

  function formatSingleArg(arg) {
    if (typeof arg === "string") return arg;
    if (arg === undefined) return "undefined";
    if (arg === null) return "null";
    if (typeof arg === "number" || typeof arg === "boolean" || typeof arg === "bigint") {
      return String(arg);
    }
    if (arg instanceof Error) {
      return arg.stack || `${arg.name}: ${arg.message}`;
    }
    try {
      return JSON.stringify(toSerializableValue(arg));
    } catch {
      return String(arg);
    }
  }

  function formatConsoleArgs(args) {
    return Array.from(args, formatSingleArg).join(" ");
  }

  function createEmptyOutput() {
    return {
      logs: [],
      displays: [],
      images: [],
      value: undefined,
    };
  }

  return {
    toSerializableValue,
    serializeKernelError,
    deserializeKernelError,
    normalizeImagePayload,
    formatConsoleArgs,
    createEmptyOutput,
  };
}

const protocolHelpers = initProtocolHelpers();

export const {
  toSerializableValue,
  serializeKernelError,
  deserializeKernelError,
  normalizeImagePayload,
  formatConsoleArgs,
  createEmptyOutput,
} = protocolHelpers;

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isPlainRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Validate a kernel request sent from service-worker -> offscreen -> kernel-host.
 */
export function isKernelMessage(message) {
  if (!isPlainRecord(message)) return false;
  if (!VALID_KERNEL_TYPES.has(message.type)) return false;
  if (!isNonEmptyString(message.id)) return false;
  if (!isNonEmptyString(message.scopeId)) return false;
  if (message.requestMeta !== undefined && message.requestMeta !== null && !isPlainRecord(message.requestMeta)) {
    return false;
  }
  if (message.type === KERNEL_MESSAGE_TYPES.EXECUTE) {
    if (typeof message.script !== "string") return false;
  } else if (message.script !== undefined && typeof message.script !== "string") {
    return false;
  }
  return true;
}

/**
 * Validate a kernel response returned from kernel-host / offscreen -> service-worker.
 */
export function isKernelResponse(response) {
  if (!isPlainRecord(response)) return false;
  if (!isNonEmptyString(response.id)) return false;
  if (typeof response.ok !== "boolean") return false;
  if (response.resetRequired !== undefined && typeof response.resetRequired !== "boolean") {
    return false;
  }

  const hasValidOutput = (out) =>
    isPlainRecord(out) &&
    Array.isArray(out.logs) &&
    Array.isArray(out.displays) &&
    Array.isArray(out.images);

  if (response.ok) {
    return hasValidOutput(response.output);
  }

  if (!isPlainRecord(response.error) || typeof response.error.message !== "string") {
    return false;
  }
  if (response.output !== undefined && !hasValidOutput(response.output)) {
    return false;
  }
  return true;
}

export function createCodedError(code, message, details) {
  const err = new Error(message);
  err.code = code;
  if (details !== undefined) err.details = details;
  return err;
}
