/**
 * Clean-room CDP Screenshot Engine for Chrome Agent Bridge.
 *
 * Uses public Chrome DevTools Protocol (`Page.getLayoutMetrics`,
 * `Page.startScreencast`, `Page.screencastFrameAck`, `Page.stopScreencast`,
 * and `Page.captureScreenshot`) without activating tabs or stealing focus.
 */

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_SCREENCAST_TIMEOUT_MS = 1_200;
const MIN_SCREENCAST_TIMEOUT_MS = 150;
const DEFAULT_QUALITY = 80;

function codedError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details !== undefined) error.details = details;
  return error;
}

function normalizeFormat(format) {
  const raw = String(format ?? "jpeg").trim().toLowerCase();
  if (raw === "jpeg" || raw === "jpg") return "jpeg";
  if (raw === "png") return "png";
  throw codedError("invalid_request", `Unsupported screenshot format: ${format}`);
}

function normalizeQuality(quality) {
  if (quality == null) return DEFAULT_QUALITY;
  const parsed = Math.round(Number(quality));
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 100) {
    throw codedError("invalid_request", "quality must be a number between 1 and 100");
  }
  return parsed;
}

function normalizeClip(clip) {
  if (clip == null) return null;
  if (typeof clip !== "object") {
    throw codedError("invalid_request", "clip must be an object with x, y, width, height");
  }
  const x = Number(clip.x ?? 0);
  const y = Number(clip.y ?? 0);
  const width = Number(clip.width);
  const height = Number(clip.height);
  const scale = clip.scale == null ? 1 : Number(clip.scale);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw codedError("invalid_request", "clip.x and clip.y must be finite numbers");
  }
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    throw codedError("invalid_request", "clip.width and clip.height must be positive numbers");
  }
  if (!Number.isFinite(scale) || scale <= 0) {
    throw codedError("invalid_request", "clip.scale must be a positive number");
  }
  return { x, y, width, height, scale };
}

function normalizeCdpEventArgs(arg1, arg2, arg3) {
  if (typeof arg2 === "string") {
    const source = arg1 && typeof arg1 === "object" ? arg1 : {};
    return {
      source,
      tabId: source.tabId,
      sessionId: source.sessionId,
      method: arg2,
      params: arg3 && typeof arg3 === "object" ? arg3 : {},
    };
  }
  const ev = arg1 && typeof arg1 === "object" ? arg1 : {};
  const source = ev.source && typeof ev.source === "object"
    ? ev.source
    : { tabId: ev.tabId, sessionId: ev.sessionId };
  return {
    source,
    tabId: ev.tabId ?? source.tabId,
    sessionId: ev.sessionId ?? source.sessionId,
    method: ev.method,
    params: ev.params && typeof ev.params === "object" ? ev.params : {},
  };
}

function normalizeDetachedTabId(arg1) {
  if (typeof arg1 === "number") return arg1;
  if (arg1 && typeof arg1 === "object") {
    if (typeof arg1.tabId === "number") return arg1.tabId;
    if (typeof arg1.source?.tabId === "number") return arg1.source.tabId;
  }
  return null;
}

async function readLayoutAndScale(cdp, tabId, timeoutMs) {
  let layoutMetrics = null;
  try {
    layoutMetrics = await cdp.call(tabId, "Page.getLayoutMetrics", {}, { timeoutMs });
  } catch {
    layoutMetrics = null;
  }

  let devicePixelRatio = 1;
  try {
    const evalResult = await cdp.call(
      tabId,
      "Runtime.evaluate",
      {
        expression: "Number(window.devicePixelRatio) || 1",
        returnByValue: true,
      },
      { timeoutMs: Math.min(timeoutMs, 1_500) },
    );
    const val = Number(evalResult?.result?.value);
    if (Number.isFinite(val) && val > 0) {
      devicePixelRatio = Math.min(4, Math.max(0.5, val));
    }
  } catch {
    devicePixelRatio = 1;
  }

  const viewport = layoutMetrics?.cssLayoutViewport
    || layoutMetrics?.layoutViewport
    || layoutMetrics?.cssVisualViewport
    || layoutMetrics?.visualViewport
    || null;
  const contentSize = layoutMetrics?.cssContentSize
    || layoutMetrics?.contentSize
    || null;

  return { layoutMetrics, viewport, contentSize, devicePixelRatio };
}

async function tryCaptureViaScreencast(
  cdp,
  tabId,
  { format, quality, viewport, devicePixelRatio, screencastTimeoutMs },
) {
  if (typeof cdp.on !== "function" || typeof cdp.off !== "function") {
    return null;
  }

  const params = {
    format,
    everyNthFrame: 1,
    ...(format === "jpeg" ? { quality } : {}),
  };

  const vpWidth = Number(viewport?.clientWidth ?? viewport?.width);
  const vpHeight = Number(viewport?.clientHeight ?? viewport?.height);
  if (Number.isFinite(vpWidth) && vpWidth > 0) {
    params.maxWidth = Math.max(1, Math.round(vpWidth * devicePixelRatio));
  }
  if (Number.isFinite(vpHeight) && vpHeight > 0) {
    params.maxHeight = Math.max(1, Math.round(vpHeight * devicePixelRatio));
  }

  let settled = false;
  let timer = null;
  let frameHandler = null;
  let detachHandler = null;
  let started = false;

  const framePromise = new Promise((resolve) => {
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer != null) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(value);
    };

    frameHandler = (arg1, arg2, arg3) => {
      const ev = normalizeCdpEventArgs(arg1, arg2, arg3);
      if (ev.method !== "Page.screencastFrame") return;
      if (ev.tabId != null && ev.tabId !== tabId) return;
      if (ev.sessionId) return;
      finish({
        data: typeof ev.params?.data === "string" ? ev.params.data : "",
        frameSessionId: ev.params?.sessionId,
      });
    };

    detachHandler = (arg1) => {
      const detachedTabId = normalizeDetachedTabId(arg1);
      if (detachedTabId === tabId) finish(null);
    };

    cdp.on("event", frameHandler);
    cdp.on("tabDetached", detachHandler);
    timer = setTimeout(() => finish(null), screencastTimeoutMs);
  });

  try {
    await cdp.call(tabId, "Page.startScreencast", params, { timeoutMs: screencastTimeoutMs });
    started = true;
    const frame = await framePromise;
    if (!frame || !frame.data) return null;

    if (frame.frameSessionId != null) {
      try {
        await cdp.call(
          tabId,
          "Page.screencastFrameAck",
          { sessionId: frame.frameSessionId },
          { timeoutMs: Math.min(1_000, screencastTimeoutMs) },
        );
      } catch {
        // Best-effort ack; do not discard a captured frame if ack races with stop.
      }
    }

    return frame.data;
  } catch {
    return null;
  } finally {
    if (timer != null) clearTimeout(timer);
    if (frameHandler) cdp.off("event", frameHandler);
    if (detachHandler) cdp.off("tabDetached", detachHandler);
    if (started) {
      try {
        await cdp.call(tabId, "Page.stopScreencast", {}, { timeoutMs: 1_000 });
      } catch {
        // Best-effort cleanup.
      }
    }
  }
}

/**
 * Capture a tab screenshot over CDP without changing active tab or window focus.
 *
 * @param {object} cdp
 * @param {number} tabId
 * @param {object} [options]
 * @returns {Promise<{ data: string, mimeType: string, format: "jpeg"|"png", screencast: boolean, tabId: number }>}
 */
export async function captureTabScreenshot(
  cdp,
  tabId,
  {
    format = "jpeg",
    quality = DEFAULT_QUALITY,
    fullPage = false,
    clip = null,
    preferDirectCapture = false,
    sessionId = "default",
    debuggerSessionId = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    screencastTimeoutMs = DEFAULT_SCREENCAST_TIMEOUT_MS,
  } = {},
) {
  if (!cdp || typeof cdp.call !== "function" || typeof cdp.ensureAttached !== "function") {
    throw codedError("invalid_cdp", "captureTabScreenshot requires a CDP client with ensureAttached and call");
  }
  if (!Number.isInteger(tabId) || tabId < 0) {
    throw codedError("invalid_request", "tabId must be a non-negative integer");
  }

  const normalizedFormat = normalizeFormat(format);
  const normalizedQuality = normalizeQuality(quality);
  const normalizedClip = normalizeClip(clip);
  const effectiveTimeoutMs = Math.max(200, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
  const effectiveScreencastTimeoutMs = Math.max(
    MIN_SCREENCAST_TIMEOUT_MS,
    Math.min(effectiveTimeoutMs, Number(screencastTimeoutMs) || DEFAULT_SCREENCAST_TIMEOUT_MS),
  );
  const mimeType = normalizedFormat === "png" ? "image/png" : "image/jpeg";

  await cdp.ensureAttached(tabId, {
    sessionId,
    debuggerSessionId,
    timeoutMs: effectiveTimeoutMs,
  });

  const { viewport, contentSize, devicePixelRatio } = await readLayoutAndScale(
    cdp,
    tabId,
    effectiveTimeoutMs,
  );

  if (!preferDirectCapture && !fullPage && !normalizedClip) {
    const frameData = await tryCaptureViaScreencast(cdp, tabId, {
      format: normalizedFormat,
      quality: normalizedQuality,
      viewport,
      devicePixelRatio,
      screencastTimeoutMs: effectiveScreencastTimeoutMs,
    });
    if (frameData) {
      return {
        data: frameData,
        mimeType,
        format: normalizedFormat,
        screencast: true,
        tabId,
      };
    }
  }

  const captureParams = {
    format: normalizedFormat,
    ...(normalizedFormat === "jpeg" ? { quality: normalizedQuality } : {}),
  };

  if (normalizedClip) {
    captureParams.clip = normalizedClip;
    captureParams.captureBeyondViewport = true;
  } else if (fullPage) {
    captureParams.captureBeyondViewport = true;
    const width = Number(contentSize?.width);
    const height = Number(contentSize?.height);
    if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
      captureParams.clip = {
        x: 0,
        y: 0,
        width: Math.ceil(width),
        height: Math.ceil(height),
        scale: 1,
      };
    }
  }

  const captured = await cdp.call(tabId, "Page.captureScreenshot", captureParams, {
    timeoutMs: effectiveTimeoutMs,
  });

  if (!captured || typeof captured.data !== "string" || captured.data.length === 0) {
    throw codedError("screenshot_failed", "Page.captureScreenshot returned empty image data", { tabId });
  }

  return {
    data: captured.data,
    mimeType,
    format: normalizedFormat,
    screencast: false,
    tabId,
  };
}
