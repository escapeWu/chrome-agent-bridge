// Clean-room Visual Agent Cursor Overlay & Favicon Status Badge controller.
// Pure ES module with zero Node-only imports, runnable directly in Chrome MV3
// service workers and Node unit tests.

export const OVERLAY_CONTENT_SCRIPT = "content/agent-overlay.js";
export const CURSOR_SHORT_MOVE_THRESHOLD = 196;
export const CURSOR_SNAP_THRESHOLD = 0.5;
export const FIXED_SPRING_DT = 1 / 240;
export const IDLE_SWAY_DURATION_SEC = 1.4;

export const VALID_BADGES = new Set(["active", "deliverable", "handoff"]);

const MAX_FAVICON_CACHE_ENTRIES = 128;
const MAX_FAVICON_BYTES = 128 * 1024;
const MAX_FAVICON_DATA_URL_CHARS = 256 * 1024;
const DEFAULT_PING_TIMEOUT_MS = 400;
const DEFAULT_FAVICON_FETCH_TIMEOUT_MS = 1500;
const CHROME_WEBSTORE_HOSTS = new Set([
  "chrome.google.com",
  "chromewebstore.google.com",
]);

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

function escapeXmlAttribute(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&apos;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function bytesToBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/**
 * Checks whether a tab URL can be scripted by `chrome.scripting.executeScript`.
 * Returns true if url is absent/empty (caller may still let executeScript try)
 * or is a normal http/https/file page outside restricted browser stores.
 */
export function isScriptableUrl(url) {
  if (typeof url !== "string" || url.trim() === "") return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol === "file:") return true;
  if (protocol !== "http:" && protocol !== "https:") return false;
  if (CHROME_WEBSTORE_HOSTS.has(parsed.hostname.toLowerCase())) {
    if (parsed.hostname.toLowerCase() === "chromewebstore.google.com") return false;
    if (parsed.pathname.startsWith("/webstore")) return false;
  }
  return true;
}

/**
 * Advances a 1D or 2D damped spring by one fixed sub-step `dt` (default 1/240s)
 * using semi-implicit Euler integration parameterized by response period and
 * damping ratio.
 *
 * - 2D form: `stepSpring({ x, y, vx, vy }, { x, y }, dt, opts)`
 * - 1D form: `stepSpring({ value, velocity }, targetNumber, dt, opts)`
 */
export function stepSpring(state, target, dt = FIXED_SPRING_DT, options = {}) {
  const response = Math.max(0.01, Number.isFinite(options.response) ? options.response : 0.22);
  const dampingRatio = Math.max(0.05, Number.isFinite(options.dampingRatio) ? options.dampingRatio : 0.88);
  const stepDt = Number.isFinite(dt) && dt > 0 ? dt : FIXED_SPRING_DT;

  const omega = (2 * Math.PI) / response;
  const stiffness = omega * omega;
  const damping = 2 * dampingRatio * omega;

  if (state && typeof state === "object" && "x" in state && "y" in state) {
    const tx = typeof target === "object" && target !== null ? Number(target.x) : 0;
    const ty = typeof target === "object" && target !== null ? Number(target.y) : 0;
    const vx0 = Number(state.vx) || 0;
    const vy0 = Number(state.vy) || 0;
    const x0 = Number(state.x) || 0;
    const y0 = Number(state.y) || 0;

    const ax = stiffness * (tx - x0) - damping * vx0;
    const ay = stiffness * (ty - y0) - damping * vy0;
    const vx = vx0 + ax * stepDt;
    const vy = vy0 + ay * stepDt;
    return {
      x: x0 + vx * stepDt,
      y: y0 + vy * stepDt,
      vx,
      vy,
    };
  }

  const v0 = Number(state?.velocity) || 0;
  const p0 = Number(state?.value) || 0;
  const t = Number(target) || 0;
  const acc = stiffness * (t - p0) - damping * v0;
  const velocity = v0 + acc * stepDt;
  return {
    value: p0 + velocity * stepDt,
    velocity,
  };
}

/**
 * Evaluates a cubic Bezier segment and its first derivative at parameter `t` in [0, 1].
 */
export function evaluateCubicBezier(segment, t) {
  const u = clamp(t, 0, 1);
  const inv = 1 - u;
  const inv2 = inv * inv;
  const inv3 = inv2 * inv;
  const u2 = u * u;
  const u3 = u2 * u;

  const { p0, c1, c2, p3 } = segment;
  const x = inv3 * p0.x + 3 * inv2 * u * c1.x + 3 * inv * u2 * c2.x + u3 * p3.x;
  const y = inv3 * p0.y + 3 * inv2 * u * c1.y + 3 * inv * u2 * c2.y + u3 * p3.y;

  const dx = 3 * inv2 * (c1.x - p0.x) + 6 * inv * u * (c2.x - c1.x) + 3 * u2 * (p3.x - c2.x);
  const dy = 3 * inv2 * (c1.y - p0.y) + 6 * inv * u * (c2.y - c1.y) + 3 * u2 * (p3.y - c2.y);

  return { x, y, dx, dy };
}

function scoreCandidateSegments(segments, from, to, straightDist, bounds, initialVelocity, samplesPerSegment) {
  const points = [];
  let length = 0;
  let outOfBoundsPenalty = 0;
  let outOfBoundsCount = 0;

  for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
    const seg = segments[segIdx];
    const startStep = segIdx === 0 ? 0 : 1;
    for (let i = startStep; i <= samplesPerSegment; i += 1) {
      const t = i / samplesPerSegment;
      const pt = evaluateCubicBezier(seg, t);
      if (points.length > 0) {
        const prev = points[points.length - 1];
        length += Math.hypot(pt.x - prev.x, pt.y - prev.y);
      }

      // Check viewport bounds margin violation.
      let violation = 0;
      if (pt.x < bounds.minX) violation += bounds.minX - pt.x;
      else if (pt.x > bounds.maxX) violation += pt.x - bounds.maxX;
      if (pt.y < bounds.minY) violation += bounds.minY - pt.y;
      else if (pt.y > bounds.maxY) violation += pt.y - bounds.maxY;
      if (violation > 0.01) {
        outOfBoundsCount += 1;
        outOfBoundsPenalty += 500 + violation * 40 + violation * violation * 0.5;
      }

      points.push({
        x: pt.x,
        y: pt.y,
        dx: pt.dx,
        dy: pt.dy,
        s: length,
        segIdx,
        t,
      });
    }
  }

  let curvatureEnergy = 0;
  let turningEnergy = 0;
  let prevHeading = null;
  for (let i = 1; i < points.length; i += 1) {
    const prev = points[i - 1];
    const curr = points[i];
    const stepX = curr.x - prev.x;
    const stepY = curr.y - prev.y;
    const stepLen = Math.hypot(stepX, stepY);
    if (stepLen < 1e-4) continue;
    const heading = Math.atan2(stepY, stepX);
    if (prevHeading !== null) {
      let delta = heading - prevHeading;
      while (delta > Math.PI) delta -= 2 * Math.PI;
      while (delta < -Math.PI) delta += 2 * Math.PI;
      const absDelta = Math.abs(delta);
      turningEnergy += absDelta;
      curvatureEnergy += (delta * delta) / Math.max(stepLen, 1);
    }
    prevHeading = heading;
  }

  const normalizedCurvature = curvatureEnergy * straightDist;
  const lengthRatio = straightDist > 0 ? length / straightDist : 1;
  // Prefer a subtle natural bow (~3.5% longer than chord) over a dead-straight
  // line or wide detour.
  const lengthCost = Math.abs(lengthRatio - 1.035) * 8 + Math.max(0, lengthRatio - 1.14) * 24;

  let velocityAlignmentCost = 0;
  if (initialVelocity && Number.isFinite(initialVelocity.x) && Number.isFinite(initialVelocity.y)) {
    const speed = Math.hypot(initialVelocity.x, initialVelocity.y);
    if (speed > 25 && points.length > 1) {
      const startDx = points[1].x - points[0].x;
      const startDy = points[1].y - points[0].y;
      const startLen = Math.hypot(startDx, startDy);
      if (startLen > 1e-4) {
        const dot = (startDx * initialVelocity.x + startDy * initialVelocity.y) / (startLen * speed);
        velocityAlignmentCost = (1 - clamp(dot, -1, 1)) * 2.5;
      }
    }
  }

  const segmentPenalty = segments.length > 1 ? 0.08 : 0;
  const score = outOfBoundsPenalty
    + lengthCost
    + normalizedCurvature * 0.45
    + turningEnergy * 0.65
    + velocityAlignmentCost
    + segmentPenalty;

  return {
    segments,
    points,
    length,
    curvatureEnergy: normalizedCurvature,
    turningEnergy,
    outOfBoundsCount,
    outOfBoundsPenalty,
    score,
  };
}

function buildArcLengthSampler(evaluated, fallbackFrom, fallbackTo) {
  const { points, length } = evaluated;
  if (!points.length || length <= 1e-4) {
    return () => ({ x: fallbackTo.x, y: fallbackTo.y, tx: 1, ty: 0 });
  }
  const chordDx = fallbackTo.x - fallbackFrom.x;
  const chordDy = fallbackTo.y - fallbackFrom.y;
  const chordLen = Math.hypot(chordDx, chordDy) || 1;
  const fallbackTx = chordDx / chordLen;
  const fallbackTy = chordDy / chordLen;

  return (u) => {
    const clampedU = clamp(u, 0, 1);
    const targetS = clampedU * length;
    let lo = 0;
    let hi = points.length - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (points[mid].s <= targetS) lo = mid;
      else hi = mid;
    }
    const a = points[lo];
    const b = points[hi];
    const span = b.s - a.s;
    const alpha = span > 1e-6 ? clamp((targetS - a.s) / span, 0, 1) : 0;
    const x = a.x + (b.x - a.x) * alpha;
    const y = a.y + (b.y - a.y) * alpha;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len > 1e-5) {
      return { x, y, tx: dx / len, ty: dy / len };
    }
    const dLen = Math.hypot(a.dx, a.dy);
    if (dLen > 1e-5) {
      return { x, y, tx: a.dx / dLen, ty: a.dy / dLen };
    }
    return { x, y, tx: fallbackTx, ty: fallbackTy };
  };
}

/**
 * Computes a cursor motion plan between `from` and `to`.
 *
 * - distance < 0.5px: `kind: "snap"`
 * - distance <= 196px: `kind: "scoot"` (spring motion)
 * - distance > 196px: `kind: "bezier"` — generates candidate 1-segment and
 *   2-segment C1-continuous cubic Bezier curves inside the viewport bounds
 *   margin, scores them by arc length, curvature energy, turning energy, and
 *   bounds compliance, and returns the winning curve with an arc-length sampler.
 */
export function computeCursorPath(from, to, options = {}) {
  const fx = Number(from?.x) || 0;
  const fy = Number(from?.y) || 0;
  const tx = Number(to?.x) || 0;
  const ty = Number(to?.y) || 0;
  const start = { x: fx, y: fy };
  const end = { x: tx, y: ty };

  const dx = tx - fx;
  const dy = ty - fy;
  const distance = Math.hypot(dx, dy);
  const shortMoveThreshold = Number.isFinite(options.shortMoveThreshold)
    ? options.shortMoveThreshold
    : CURSOR_SHORT_MOVE_THRESHOLD;
  const snapThreshold = Number.isFinite(options.snapThreshold)
    ? options.snapThreshold
    : CURSOR_SNAP_THRESHOLD;

  if (distance < snapThreshold) {
    return {
      kind: "snap",
      distance,
      length: distance,
      segmentCount: 0,
      segments: [],
      durationSec: 0,
      score: 0,
      inBounds: true,
      candidatesEvaluated: 0,
      sampleAt: () => ({ x: tx, y: ty, tx: 1, ty: 0 }),
    };
  }

  const ux = dx / distance;
  const uy = dy / distance;

  if (distance <= shortMoveThreshold) {
    const durationSec = clamp(0.14 + distance / 900, 0.14, 0.34);
    return {
      kind: "scoot",
      distance,
      length: distance,
      segmentCount: 0,
      segments: [],
      durationSec,
      score: 0,
      inBounds: true,
      candidatesEvaluated: 0,
      sampleAt: (u) => {
        const c = clamp(u, 0, 1);
        return {
          x: fx + dx * c,
          y: fy + dy * c,
          tx: ux,
          ty: uy,
        };
      },
    };
  }

  const viewportWidth = Math.max(1, Number.isFinite(options.viewportWidth) ? options.viewportWidth : 1280);
  const viewportHeight = Math.max(1, Number.isFinite(options.viewportHeight) ? options.viewportHeight : 800);
  const rawMargin = Number.isFinite(options.margin) ? Math.max(0, options.margin) : 20;
  const marginX = Math.min(rawMargin, viewportWidth * 0.12);
  const marginY = Math.min(rawMargin, viewportHeight * 0.12);

  // Relax bounds only along an edge where an endpoint itself sits closer than
  // the margin so valid paths near screen borders aren't rejected.
  const bounds = {
    minX: Math.min(marginX, Math.max(0, Math.min(fx, tx))),
    maxX: Math.max(viewportWidth - marginX, Math.min(viewportWidth, Math.max(fx, tx))),
    minY: Math.min(marginY, Math.max(0, Math.min(fy, ty))),
    maxY: Math.max(viewportHeight - marginY, Math.min(viewportHeight, Math.max(fy, ty))),
  };

  const nx = -uy;
  const ny = ux;
  const samplesPerSegment = Math.max(8, Math.floor(options.samplesPerSegment || 24));
  const initialVelocity = options.initialVelocity || null;

  const candidateSegmentLists = [];

  // 1-segment cubic Bezier candidates across both sides and bow profiles.
  const oneSegmentSpecs = [
    [0.30, 0.70, 0.10, 0.10],
    [0.28, 0.72, 0.16, 0.16],
    [0.26, 0.76, 0.14, 0.08],
    [0.24, 0.74, 0.08, 0.14],
    [0.32, 0.68, 0.05, 0.05],
  ];
  for (const side of [-1, 1]) {
    for (const [t1, t2, bow1, bow2] of oneSegmentSpecs) {
      candidateSegmentLists.push([
        {
          p0: start,
          c1: {
            x: fx + dx * t1 + nx * distance * bow1 * side,
            y: fy + dy * t1 + ny * distance * bow1 * side,
          },
          c2: {
            x: fx + dx * t2 + nx * distance * bow2 * side,
            y: fy + dy * t2 + ny * distance * bow2 * side,
          },
          p3: end,
        },
      ]);
    }
  }

  // Momentum-aligned 1-segment candidate if the cursor is already moving.
  if (initialVelocity && Number.isFinite(initialVelocity.x) && Number.isFinite(initialVelocity.y)) {
    const speed = Math.hypot(initialVelocity.x, initialVelocity.y);
    if (speed > 25) {
      const vxDir = initialVelocity.x / speed;
      const vyDir = initialVelocity.y / speed;
      const handleLen = Math.min(distance * 0.32, 260);
      candidateSegmentLists.push([
        {
          p0: start,
          c1: { x: fx + vxDir * handleLen, y: fy + vyDir * handleLen },
          c2: { x: tx - dx * 0.28, y: ty - dy * 0.28 },
          p3: end,
        },
      ]);
    }
  }

  // 2-segment C1-continuous cubic Bezier candidates (swept arcs & gentle S-curves).
  const twoSegmentSpecs = [
    { midFrac: 0.50, midOffset: 0.12, handleScale: 0.18, sCurve: false },
    { midFrac: 0.50, midOffset: 0.04, handleScale: 0.19, sCurve: true },
    { midFrac: 0.46, midOffset: 0.08, handleScale: 0.17, sCurve: true },
  ];
  for (const side of [-1, 1]) {
    for (const spec of twoSegmentSpecs) {
      const mid = {
        x: fx + dx * spec.midFrac + nx * distance * spec.midOffset * side,
        y: fy + dy * spec.midFrac + ny * distance * spec.midOffset * side,
      };
      let midTanX = ux;
      let midTanY = uy;
      if (spec.sCurve) {
        const rawX = ux * 0.94 - nx * side * 0.34;
        const rawY = uy * 0.94 - ny * side * 0.34;
        const rawLen = Math.hypot(rawX, rawY) || 1;
        midTanX = rawX / rawLen;
        midTanY = rawY / rawLen;
      }
      const handle = distance * spec.handleScale;
      const seg1C2 = { x: mid.x - midTanX * handle, y: mid.y - midTanY * handle };
      const seg2C1 = { x: mid.x + midTanX * handle, y: mid.y + midTanY * handle };

      candidateSegmentLists.push([
        {
          p0: start,
          c1: {
            x: fx + dx * 0.16 + nx * distance * (spec.sCurve ? 0.11 : 0.08) * side,
            y: fy + dy * 0.16 + ny * distance * (spec.sCurve ? 0.11 : 0.08) * side,
          },
          c2: seg1C2,
          p3: mid,
        },
        {
          p0: mid,
          c1: seg2C1,
          c2: {
            x: tx - dx * 0.16 + nx * distance * (spec.sCurve ? -0.09 : 0.08) * side,
            y: ty - dy * 0.16 + ny * distance * (spec.sCurve ? -0.09 : 0.08) * side,
          },
          p3: end,
        },
      ]);
    }
  }

  // Always include a clamped fallback 1-segment candidate strictly inside bounds.
  candidateSegmentLists.push([
    {
      p0: start,
      c1: {
        x: clamp(fx + dx * 0.33, bounds.minX, bounds.maxX),
        y: clamp(fy + dy * 0.33, bounds.minY, bounds.maxY),
      },
      c2: {
        x: clamp(fx + dx * 0.67, bounds.minX, bounds.maxX),
        y: clamp(fy + dy * 0.67, bounds.minY, bounds.maxY),
      },
      p3: end,
    },
  ]);

  let best = null;
  for (const segments of candidateSegmentLists) {
    const evaluated = scoreCandidateSegments(
      segments,
      start,
      end,
      distance,
      bounds,
      initialVelocity,
      samplesPerSegment,
    );
    if (!best || evaluated.score < best.score) {
      best = evaluated;
    }
  }

  const durationSec = clamp(0.28 + Math.sqrt(distance) * 0.012, 0.34, 0.72);
  return {
    kind: "bezier",
    distance,
    length: best.length,
    segmentCount: best.segments.length,
    segments: best.segments,
    durationSec,
    score: best.score,
    curvatureEnergy: best.curvatureEnergy,
    turningEnergy: best.turningEnergy,
    inBounds: best.outOfBoundsCount === 0,
    candidatesEvaluated: candidateSegmentLists.length,
    sampleAt: buildArcLengthSampler(best, start, end),
  };
}

/**
 * Builds a clean-room 32x32 inline SVG string combining an optional base
 * favicon data URL (or fallback vector globe icon) with a status badge:
 * - `"active"`: small dark/white pointer cursor overlay with `#339cff` halo
 * - `"deliverable"`: green status dot (`#22c55e`)
 * - `"handoff"`: amber status dot (`#facc15`)
 */
export function buildFaviconBadgeSvg(badge, baseFaviconDataUrl = null) {
  if (!VALID_BADGES.has(badge)) return null;

  const safeBaseUrl = typeof baseFaviconDataUrl === "string"
    && baseFaviconDataUrl.startsWith("data:image/")
    && baseFaviconDataUrl.length <= MAX_FAVICON_DATA_URL_CHARS
    ? escapeXmlAttribute(baseFaviconDataUrl)
    : null;

  const baseLayer = safeBaseUrl
    ? `<image href="${safeBaseUrl}" x="0" y="0" width="32" height="32" preserveAspectRatio="xMidYMid meet"/>`
    : [
        "<rect x=\"2\" y=\"2\" width=\"28\" height=\"28\" rx=\"7\" fill=\"#1e293b\" stroke=\"#475569\" stroke-width=\"1.5\"/>",
        "<circle cx=\"16\" cy=\"16\" r=\"7.5\" fill=\"none\" stroke=\"#cbd5e1\" stroke-width=\"1.5\"/>",
        "<ellipse cx=\"16\" cy=\"16\" rx=\"3.6\" ry=\"7.5\" fill=\"none\" stroke=\"#cbd5e1\" stroke-width=\"1.3\"/>",
        "<line x1=\"8.5\" y1=\"16\" x2=\"23.5\" y2=\"16\" stroke=\"#cbd5e1\" stroke-width=\"1.3\"/>",
      ].join("");

  let badgeLayer = "";
  if (badge === "active") {
    badgeLayer = [
      "<g filter=\"drop-shadow(0 0 2px #339cff)\">",
      "<path d=\"M16.5 13.5L16.5 29.5L20.6 25.7L23.5 31L26.1 29.7L23.2 24.4L28.8 24.4L16.5 13.5Z\" fill=\"#0f172a\" stroke=\"#ffffff\" stroke-width=\"1.8\" stroke-linejoin=\"round\" stroke-linecap=\"round\"/>",
      "</g>",
    ].join("");
  } else if (badge === "deliverable") {
    badgeLayer = "<circle cx=\"24\" cy=\"24\" r=\"6.5\" fill=\"#22c55e\" stroke=\"#ffffff\" stroke-width=\"2.2\"/>";
  } else if (badge === "handoff") {
    badgeLayer = [
      "<circle cx=\"24\" cy=\"24\" r=\"6.8\" fill=\"#ffffff\"/>",
      "<circle cx=\"24\" cy=\"24\" r=\"5.4\" fill=\"#facc15\" stroke=\"#111827\" stroke-width=\"1.1\"/>",
    ].join("");
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32" data-cab-badge="${badge}">${baseLayer}${badgeLayer}</svg>`;
}

export function svgToDataUrl(svg) {
  if (typeof svg !== "string" || !svg) return null;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export class OverlayController {
  #chromeApi;
  #arrivalTimeoutMs;
  #defaultWaitForArrival;
  #pingTimeoutMs;
  #fetchImpl;
  #initialized = false;
  #moveSequence = 0;

  // windowId -> active tabId
  #observedTabByWindow = new Map();
  // tabId -> windowId
  #windowByTab = new Map();
  #focusedWindowId = null;

  // sessionId -> { sessionId, turnId, tabIds: Set<number>, active: boolean }
  #sessions = new Map();
  // tabId -> { sessionId, turnId, visible, x, y, moveSequence, animateMovement, badge, faviconDataUrl }
  #tabStates = new Map();
  // tabId -> Set<{ id, tabId, sessionId, turnId, moveSequence, resolve, timer }>
  #pendingWaiters = new Map();
  // favIconUrl -> base data URL or null (bounded LRU)
  #faviconCache = new Map();
  // tabId -> Promise<boolean>
  #injectInFlight = new Map();
  #nextWaiterId = 1;
  #listeners = null;

  constructor({
    chromeApi = globalThis.chrome,
    arrivalTimeoutMs = 1500,
    defaultWaitForArrival = false,
    pingTimeoutMs = DEFAULT_PING_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
  } = {}) {
    this.#chromeApi = chromeApi;
    this.#arrivalTimeoutMs = Number.isFinite(arrivalTimeoutMs) && arrivalTimeoutMs >= 0
      ? arrivalTimeoutMs
      : 1500;
    this.#defaultWaitForArrival = Boolean(defaultWaitForArrival);
    this.#pingTimeoutMs = Number.isFinite(pingTimeoutMs) && pingTimeoutMs > 0
      ? pingTimeoutMs
      : DEFAULT_PING_TIMEOUT_MS;
    this.#fetchImpl = typeof fetchImpl === "function" ? fetchImpl : null;
  }

  async initialize({ attachTabListeners = true } = {}) {
    if (this.#initialized) return;
    this.#initialized = true;

    const onTabActivated = (activeInfo) => this.handleTabActivated(activeInfo);
    const onTabCreated = (tab) => this.handleTabCreated(tab);
    const onTabRemoved = (tabId, removeInfo) => {
      this.handleTabRemoved(tabId, removeInfo);
    };

    const onWindowFocusChanged = (windowId) => {
      const noneId = this.#chromeApi?.windows?.WINDOW_ID_NONE ?? -1;
      if (typeof windowId !== "number" || windowId === noneId || windowId < 0) {
        this.#focusedWindowId = null;
        return;
      }
      this.#focusedWindowId = windowId;
      if (!this.#observedTabByWindow.has(windowId) && typeof this.#chromeApi?.tabs?.query === "function") {
        Promise.resolve(this.#chromeApi.tabs.query({ windowId, active: true }))
          .then((tabs) => {
            if (!Array.isArray(tabs)) return;
            for (const tab of tabs) {
              if (tab && typeof tab.id === "number" && typeof tab.windowId === "number") {
                this.#markTabObserved(tab.windowId, tab.id);
              }
            }
          })
          .catch(() => {});
      }
    };

    const onWindowRemoved = (windowId) => {
      if (typeof windowId !== "number") return;
      this.#observedTabByWindow.delete(windowId);
      for (const [tabId, winId] of this.#windowByTab.entries()) {
        if (winId === windowId) this.#windowByTab.delete(tabId);
      }
      if (this.#focusedWindowId === windowId) {
        this.#focusedWindowId = null;
      }
    };

    this.#listeners = {
      attachTabListeners,
      onTabActivated,
      onTabCreated,
      onTabRemoved,
      onWindowFocusChanged,
      onWindowRemoved,
    };

    if (attachTabListeners) {
      this.#chromeApi?.tabs?.onActivated?.addListener?.(onTabActivated);
      this.#chromeApi?.tabs?.onCreated?.addListener?.(onTabCreated);
      this.#chromeApi?.tabs?.onRemoved?.addListener?.(onTabRemoved);
    }
    this.#chromeApi?.windows?.onFocusChanged?.addListener?.(onWindowFocusChanged);
    this.#chromeApi?.windows?.onRemoved?.addListener?.(onWindowRemoved);

    // Seed initial observed active tabs across all windows.
    try {
      const activeTabs = await this.#chromeApi?.tabs?.query?.({ active: true });
      if (Array.isArray(activeTabs)) {
        for (const tab of activeTabs) {
          if (tab && typeof tab.id === "number" && typeof tab.windowId === "number") {
            this.#markTabObserved(tab.windowId, tab.id);
          }
        }
      }
    } catch {
      // Ignore query failures during startup.
    }

    try {
      const lastFocused = await this.#chromeApi?.windows?.getLastFocused?.();
      if (lastFocused && typeof lastFocused.id === "number" && lastFocused.focused !== false) {
        this.#focusedWindowId = lastFocused.id;
      }
    } catch {
      // Ignore optional windows.getLastFocused failures.
    }
  }

  dispose() {
    if (this.#listeners) {
      if (this.#listeners.attachTabListeners) {
        this.#chromeApi?.tabs?.onActivated?.removeListener?.(this.#listeners.onTabActivated);
        this.#chromeApi?.tabs?.onCreated?.removeListener?.(this.#listeners.onTabCreated);
        this.#chromeApi?.tabs?.onRemoved?.removeListener?.(this.#listeners.onTabRemoved);
      }
      this.#chromeApi?.windows?.onFocusChanged?.removeListener?.(this.#listeners.onWindowFocusChanged);
      this.#chromeApi?.windows?.onRemoved?.removeListener?.(this.#listeners.onWindowRemoved);
      this.#listeners = null;
    }
    for (const tabId of [...this.#pendingWaiters.keys()]) {
      this.#cancelWaitersForTab(tabId, "disposed");
    }
    this.#initialized = false;
  }

  handleTabActivated(activeInfo) {
    if (!activeInfo || typeof activeInfo.tabId !== "number" || typeof activeInfo.windowId !== "number") {
      return;
    }
    this.#markTabObserved(activeInfo.windowId, activeInfo.tabId);
  }

  handleTabCreated(tab) {
    if (!tab || typeof tab.id !== "number") return;
    if (typeof tab.windowId === "number") {
      this.#windowByTab.set(tab.id, tab.windowId);
      if (tab.active === true) {
        this.#markTabObserved(tab.windowId, tab.id);
      }
    }
  }

  #markTabObserved(windowId, tabId) {
    for (const [winId, activeTabId] of this.#observedTabByWindow.entries()) {
      if (activeTabId === tabId && winId !== windowId) {
        this.#observedTabByWindow.delete(winId);
      }
    }
    this.#observedTabByWindow.set(windowId, tabId);
    this.#windowByTab.set(tabId, windowId);
  }

  isObserved(tabId) {
    if (typeof tabId !== "number") return false;
    for (const activeTabId of this.#observedTabByWindow.values()) {
      if (activeTabId === tabId) return true;
    }
    return false;
  }

  async isTabVisibleToUser(tabId) {
    if (typeof tabId !== "number") return false;
    try {
      const tab = await this.#chromeApi?.tabs?.get?.(tabId);
      if (!tab || tab.active !== true) return false;
      if (typeof tab.windowId !== "number") return false;
      const win = await this.#chromeApi?.windows?.get?.(tab.windowId);
      if (!win) return false;
      return win.type === "normal" && win.state !== "minimized";
    } catch {
      return false;
    }
  }

  async #pingTab(tabId) {
    if (typeof this.#chromeApi?.tabs?.sendMessage !== "function") return false;
    let timer = null;
    try {
      const pingPromise = Promise.resolve()
        .then(() => this.#chromeApi.tabs.sendMessage(tabId, { type: "CONTENT_PING" }))
        .catch(() => null);
      const response = await Promise.race([
        pingPromise,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), this.#pingTimeoutMs);
        }),
      ]);
      return Boolean(response && response.ok === true);
    } catch {
      return false;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  async ensureOverlayInjected(tabId) {
    if (typeof tabId !== "number") return false;

    const existing = this.#injectInFlight.get(tabId);
    if (existing) return existing;

    const task = (async () => {
      // Check tab URL scriptability first when tabs.get is available.
      if (typeof this.#chromeApi?.tabs?.get === "function") {
        let tab;
        try {
          tab = await this.#chromeApi.tabs.get(tabId);
        } catch {
          return false;
        }
        if (!tab) return false;
        const url = tab.url ?? tab.pendingUrl;
        if (typeof url === "string" && url.length > 0 && !isScriptableUrl(url)) {
          return false;
        }
      }

      if (await this.#pingTab(tabId)) {
        return true;
      }

      if (typeof this.#chromeApi?.scripting?.executeScript !== "function") {
        return false;
      }

      try {
        await this.#chromeApi.scripting.executeScript({
          target: { tabId },
          files: [OVERLAY_CONTENT_SCRIPT],
          injectImmediately: true,
        });
        return true;
      } catch {
        return false;
      }
    })().finally(() => {
      if (this.#injectInFlight.get(tabId) === task) {
        this.#injectInFlight.delete(tabId);
      }
    });

    this.#injectInFlight.set(tabId, task);
    return task;
  }

  #getOrCreateSession(sessionId, turnId = "default") {
    const sid = typeof sessionId === "string" && sessionId ? sessionId : "default";
    let session = this.#sessions.get(sid);
    if (!session) {
      session = {
        sessionId: sid,
        turnId: typeof turnId === "string" && turnId ? turnId : "default",
        tabIds: new Set(),
        active: true,
      };
      this.#sessions.set(sid, session);
    } else if (typeof turnId === "string" && turnId) {
      session.turnId = turnId;
      session.active = true;
    }
    return session;
  }

  async startSession(sessionId = "default", turnId = "default") {
    const sid = typeof sessionId === "string" && sessionId ? sessionId : "default";
    const tid = typeof turnId === "string" && turnId ? turnId : "default";
    const existing = this.#sessions.get(sid);
    if (existing && existing.turnId !== tid) {
      this.#cancelWaitersForSession(sid, "new_turn");
    }
    const session = this.#getOrCreateSession(sid, tid);
    session.active = true;
    return {
      sessionId: session.sessionId,
      turnId: session.turnId,
      tabIds: [...session.tabIds],
    };
  }

  async trackTab(sessionId = "default", tabId) {
    if (typeof tabId !== "number") {
      return { tracked: false, injected: false, tabId, sessionId };
    }
    const session = this.#getOrCreateSession(sessionId);
    session.tabIds.add(tabId);

    const prevState = this.#tabStates.get(tabId) || {};
    this.#tabStates.set(tabId, {
      visible: false,
      x: 0,
      y: 0,
      moveSequence: 0,
      animateMovement: false,
      badge: null,
      faviconDataUrl: null,
      ...prevState,
      sessionId: session.sessionId,
      turnId: session.turnId,
    });

    const injected = await this.ensureOverlayInjected(tabId);
    if (injected) {
      await this.setTabBadge(tabId, "active");
    }
    return {
      tracked: true,
      injected,
      tabId,
      sessionId: session.sessionId,
      turnId: session.turnId,
    };
  }

  #createArrivalWaiter({ tabId, sessionId, turnId, moveSequence }) {
    // Supersede any older arrival waiter on this tab so only the latest move blocks.
    this.#cancelWaitersForTab(tabId, "superseded");

    let resolveFn;
    const promise = new Promise((resolve) => {
      resolveFn = resolve;
    });

    const waiter = {
      id: this.#nextWaiterId++,
      tabId,
      sessionId,
      turnId,
      moveSequence,
      settled: false,
      timer: null,
      resolve(outcome) {
        if (this.settled) return;
        this.settled = true;
        if (this.timer !== null) {
          clearTimeout(this.timer);
          this.timer = null;
        }
        resolveFn(outcome);
      },
    };

    let tabWaiters = this.#pendingWaiters.get(tabId);
    if (!tabWaiters) {
      tabWaiters = new Set();
      this.#pendingWaiters.set(tabId, tabWaiters);
    }
    tabWaiters.add(waiter);

    waiter.timer = setTimeout(() => {
      this.#removeWaiter(waiter);
      waiter.resolve({ arrived: false, timedOut: true, reason: "timeout" });
    }, this.#arrivalTimeoutMs);

    return { waiter, promise };
  }

  #removeWaiter(waiter) {
    const tabWaiters = this.#pendingWaiters.get(waiter.tabId);
    if (!tabWaiters) return;
    tabWaiters.delete(waiter);
    if (tabWaiters.size === 0) {
      this.#pendingWaiters.delete(waiter.tabId);
    }
  }

  #cancelWaitersForTab(tabId, reason = "cancelled") {
    const tabWaiters = this.#pendingWaiters.get(tabId);
    if (!tabWaiters) return;
    this.#pendingWaiters.delete(tabId);
    for (const waiter of tabWaiters) {
      waiter.resolve({ arrived: false, timedOut: false, reason });
    }
  }

  #cancelWaitersForSession(sessionId, reason = "cancelled") {
    for (const [tabId, tabWaiters] of [...this.#pendingWaiters.entries()]) {
      for (const waiter of [...tabWaiters]) {
        if (waiter.sessionId === sessionId) {
          tabWaiters.delete(waiter);
          waiter.resolve({ arrived: false, timedOut: false, reason });
        }
      }
      if (tabWaiters.size === 0) {
        this.#pendingWaiters.delete(tabId);
      }
    }
  }

  async moveMouse({
    sessionId = "default",
    turnId = "default",
    tabId,
    x,
    y,
    waitForArrival = this.#defaultWaitForArrival,
  } = {}) {
    const moveSequence = ++this.#moveSequence;
    if (typeof tabId !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) {
      return {
        ok: false,
        tabId,
        sessionId,
        turnId,
        moveSequence,
        observed: false,
        visibleToUser: false,
        animateMovement: false,
        waited: false,
        arrived: false,
        timedOut: false,
      };
    }

    const session = this.#getOrCreateSession(sessionId, turnId);
    session.tabIds.add(tabId);

    const observed = this.isObserved(tabId);
    const visibleToUser = observed ? await this.isTabVisibleToUser(tabId) : false;
    const animateMovement = observed && visibleToUser;
    const shouldAnimateAndWait = waitForArrival === true && observed && visibleToUser;

    const prevState = this.#tabStates.get(tabId) || {};
    this.#tabStates.set(tabId, {
      badge: null,
      faviconDataUrl: null,
      ...prevState,
      sessionId: session.sessionId,
      turnId: session.turnId,
      visible: true,
      x,
      y,
      moveSequence,
      animateMovement,
    });

    const injected = await this.ensureOverlayInjected(tabId);
    if (!injected) {
      return {
        ok: false,
        injected: false,
        tabId,
        sessionId: session.sessionId,
        turnId: session.turnId,
        moveSequence,
        observed,
        visibleToUser,
        animateMovement: false,
        waited: false,
        arrived: false,
        timedOut: false,
      };
    }

    let waiterHandle = null;
    if (shouldAnimateAndWait) {
      waiterHandle = this.#createArrivalWaiter({
        tabId,
        sessionId: session.sessionId,
        turnId: session.turnId,
        moveSequence,
      });
    } else {
      // No waiter created for background/minimized tabs or waitForArrival === false.
      this.#cancelWaitersForTab(tabId, "superseded");
    }

    const payload = {
      type: "AGENT_CURSOR_STATE",
      sessionId: session.sessionId,
      turnId: session.turnId,
      moveSequence,
      visible: true,
      x,
      y,
      animateMovement,
    };

    try {
      await this.#chromeApi?.tabs?.sendMessage?.(tabId, payload);
    } catch {
      if (waiterHandle) {
        this.#removeWaiter(waiterHandle.waiter);
        waiterHandle.waiter.resolve({ arrived: false, timedOut: false, reason: "send_failed" });
      }
      return {
        ok: false,
        injected: true,
        tabId,
        sessionId: session.sessionId,
        turnId: session.turnId,
        moveSequence,
        observed,
        visibleToUser,
        animateMovement,
        waited: false,
        arrived: false,
        timedOut: false,
      };
    }

    if (!waiterHandle) {
      return {
        ok: true,
        injected: true,
        tabId,
        sessionId: session.sessionId,
        turnId: session.turnId,
        moveSequence,
        observed,
        visibleToUser,
        animateMovement,
        waited: false,
        arrived: false,
        timedOut: false,
      };
    }

    const outcome = await waiterHandle.promise;
    return {
      ok: true,
      injected: true,
      tabId,
      sessionId: session.sessionId,
      turnId: session.turnId,
      moveSequence,
      observed,
      visibleToUser,
      animateMovement,
      waited: true,
      arrived: Boolean(outcome.arrived),
      timedOut: Boolean(outcome.timedOut),
      ...(outcome.reason ? { reason: outcome.reason } : {}),
    };
  }

  #cacheFavicon(key, value) {
    if (this.#faviconCache.has(key)) {
      this.#faviconCache.delete(key);
    } else if (this.#faviconCache.size >= MAX_FAVICON_CACHE_ENTRIES) {
      const oldestKey = this.#faviconCache.keys().next().value;
      if (oldestKey !== undefined) this.#faviconCache.delete(oldestKey);
    }
    this.#faviconCache.set(key, value);
  }

  async #resolveBaseFaviconDataUrl(tabId) {
    let favIconUrl = "";
    try {
      const tab = await this.#chromeApi?.tabs?.get?.(tabId);
      if (typeof tab?.favIconUrl === "string") {
        favIconUrl = tab.favIconUrl.trim();
      }
    } catch {
      return null;
    }

    if (!favIconUrl) return null;
    if (favIconUrl.startsWith("data:image/")) {
      return favIconUrl.length <= MAX_FAVICON_DATA_URL_CHARS ? favIconUrl : null;
    }

    if (this.#faviconCache.has(favIconUrl)) {
      const cached = this.#faviconCache.get(favIconUrl);
      this.#cacheFavicon(favIconUrl, cached);
      return cached;
    }

    let parsed;
    try {
      parsed = new URL(favIconUrl);
    } catch {
      return null;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (!this.#fetchImpl) return null;

    let timer = null;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    try {
      if (controller) {
        timer = setTimeout(() => controller.abort(), DEFAULT_FAVICON_FETCH_TIMEOUT_MS);
      }
      const response = await this.#fetchImpl(favIconUrl, controller ? { signal: controller.signal } : undefined);
      if (!response || !response.ok) {
        this.#cacheFavicon(favIconUrl, null);
        return null;
      }
      const contentTypeHeader = typeof response.headers?.get === "function"
        ? (response.headers.get("content-type") || "")
        : "";
      const rawMime = contentTypeHeader.split(";")[0].trim().toLowerCase();
      const mimeType = rawMime.startsWith("image/") ? rawMime : "image/png";
      const buffer = await response.arrayBuffer();
      if (!buffer || buffer.byteLength === 0 || buffer.byteLength > MAX_FAVICON_BYTES) {
        this.#cacheFavicon(favIconUrl, null);
        return null;
      }
      const dataUrl = `data:${mimeType};base64,${bytesToBase64(new Uint8Array(buffer))}`;
      this.#cacheFavicon(favIconUrl, dataUrl);
      return dataUrl;
    } catch {
      this.#cacheFavicon(favIconUrl, null);
      return null;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  async setTabBadge(tabId, badge) {
    if (typeof tabId !== "number") {
      return { ok: false, tabId, badge: null, faviconDataUrl: null };
    }
    const normalizedBadge = badge === undefined || badge === "" ? null : badge;
    if (normalizedBadge !== null && !VALID_BADGES.has(normalizedBadge)) {
      throw new RangeError(`Unsupported tab badge: ${String(badge)}`);
    }

    const prevState = this.#tabStates.get(tabId) || {
      sessionId: null,
      turnId: null,
      visible: false,
      x: 0,
      y: 0,
      moveSequence: 0,
      animateMovement: false,
      badge: null,
      faviconDataUrl: null,
    };

    if (normalizedBadge === null) {
      this.#tabStates.set(tabId, {
        ...prevState,
        badge: null,
        faviconDataUrl: null,
      });
      try {
        await this.#chromeApi?.tabs?.sendMessage?.(tabId, {
          type: "TAB_FAVICON_BADGE",
          badge: null,
          faviconDataUrl: null,
        });
        return { ok: true, tabId, badge: null, faviconDataUrl: null };
      } catch {
        return { ok: false, tabId, badge: null, faviconDataUrl: null };
      }
    }

    const injected = await this.ensureOverlayInjected(tabId);
    if (!injected) {
      this.#tabStates.set(tabId, {
        ...prevState,
        badge: normalizedBadge,
        faviconDataUrl: null,
      });
      return { ok: false, tabId, badge: normalizedBadge, faviconDataUrl: null };
    }

    const baseDataUrl = await this.#resolveBaseFaviconDataUrl(tabId);
    const badgedSvg = buildFaviconBadgeSvg(normalizedBadge, baseDataUrl);
    const faviconDataUrl = svgToDataUrl(badgedSvg);

    this.#tabStates.set(tabId, {
      ...prevState,
      badge: normalizedBadge,
      faviconDataUrl,
    });

    try {
      await this.#chromeApi?.tabs?.sendMessage?.(tabId, {
        type: "TAB_FAVICON_BADGE",
        badge: normalizedBadge,
        faviconDataUrl,
      });
      return { ok: true, tabId, badge: normalizedBadge, faviconDataUrl };
    } catch {
      return { ok: false, tabId, badge: normalizedBadge, faviconDataUrl };
    }
  }

  async endTurn(
    sessionId = "default",
    turnId = null,
    { deliverableTabIds = [], handoffTabIds = [] } = {},
  ) {
    const sid = typeof sessionId === "string" && sessionId ? sessionId : "default";
    const session = this.#sessions.get(sid);
    const effectiveTurnId = typeof turnId === "string" && turnId
      ? turnId
      : (session?.turnId ?? "default");

    const deliverableSet = new Set(deliverableTabIds.filter((id) => typeof id === "number"));
    const handoffSet = new Set(handoffTabIds.filter((id) => typeof id === "number"));

    const affectedTabIds = new Set();
    if (session) {
      for (const tabId of session.tabIds) affectedTabIds.add(tabId);
    }
    for (const [tabId, state] of this.#tabStates.entries()) {
      if (state.sessionId === sid) affectedTabIds.add(tabId);
    }
    for (const tabId of deliverableSet) affectedTabIds.add(tabId);
    for (const tabId of handoffSet) affectedTabIds.add(tabId);

    this.#cancelWaitersForSession(sid, "turn_ended");
    for (const tabId of affectedTabIds) {
      this.#cancelWaitersForTab(tabId, "turn_ended");
    }

    const hiddenTabIds = [];
    const restoredTabIds = [];

    for (const tabId of affectedTabIds) {
      const prevState = this.#tabStates.get(tabId) || {
        sessionId: sid,
        turnId: effectiveTurnId,
        visible: false,
        x: 0,
        y: 0,
        moveSequence: 0,
        animateMovement: false,
        badge: null,
        faviconDataUrl: null,
      };
      const moveSequence = ++this.#moveSequence;
      this.#tabStates.set(tabId, {
        ...prevState,
        sessionId: sid,
        turnId: effectiveTurnId,
        visible: false,
        animateMovement: false,
        moveSequence,
      });

      try {
        await this.#chromeApi?.tabs?.sendMessage?.(tabId, {
          type: "AGENT_CURSOR_STATE",
          sessionId: sid,
          turnId: effectiveTurnId,
          moveSequence,
          visible: false,
          x: prevState.x ?? 0,
          y: prevState.y ?? 0,
          animateMovement: false,
        });
        hiddenTabIds.push(tabId);
      } catch {
        // Tab may be closed or non-scriptable.
      }

      if (handoffSet.has(tabId)) {
        await this.setTabBadge(tabId, "handoff");
      } else if (deliverableSet.has(tabId)) {
        await this.setTabBadge(tabId, "deliverable");
      } else {
        await this.setTabBadge(tabId, null);
        restoredTabIds.push(tabId);
        session?.tabIds.delete(tabId);
      }
    }

    if (session) {
      session.active = false;
    }

    return {
      ok: true,
      sessionId: sid,
      turnId: effectiveTurnId,
      hiddenTabIds,
      deliverableTabIds: [...deliverableSet],
      handoffTabIds: [...handoffSet],
      restoredTabIds,
    };
  }

  handleRuntimeMessage(message, sender, sendResponse) {
    if (!message || typeof message !== "object" || typeof message.type !== "string") {
      return false;
    }

    if (message.type === "GET_AGENT_CURSOR_STATE") {
      const tabId = typeof sender?.tab?.id === "number"
        ? sender.tab.id
        : (typeof message.tabId === "number" ? message.tabId : null);
      const state = tabId !== null ? this.#tabStates.get(tabId) : null;
      const response = state
        ? {
            ok: true,
            visible: Boolean(state.visible),
            x: state.x ?? 0,
            y: state.y ?? 0,
            sessionId: state.sessionId ?? null,
            turnId: state.turnId ?? null,
            moveSequence: state.moveSequence ?? 0,
            animateMovement: false,
            badge: state.badge ?? null,
            faviconDataUrl: state.faviconDataUrl ?? null,
          }
        : {
            ok: true,
            visible: false,
            x: 0,
            y: 0,
            sessionId: null,
            turnId: null,
            moveSequence: 0,
            animateMovement: false,
            badge: null,
            faviconDataUrl: null,
          };
      if (typeof sendResponse === "function") sendResponse(response);
      return true;
    }

    if (message.type === "AGENT_CURSOR_ARRIVED") {
      const senderTabId = typeof sender?.tab?.id === "number"
        ? sender.tab.id
        : (typeof message.tabId === "number" ? message.tabId : null);
      const { sessionId, turnId, moveSequence } = message;
      let matched = 0;

      const candidateTabIds = senderTabId !== null
        ? [senderTabId]
        : [...this.#pendingWaiters.keys()];

      for (const tabId of candidateTabIds) {
        const tabWaiters = this.#pendingWaiters.get(tabId);
        if (!tabWaiters) continue;
        for (const waiter of [...tabWaiters]) {
          const seqMatches = typeof moveSequence === "number"
            ? moveSequence >= waiter.moveSequence
            : true;
          const sessionMatches = sessionId == null || waiter.sessionId === sessionId;
          const turnMatches = turnId == null || waiter.turnId === turnId;
          if (seqMatches && sessionMatches && turnMatches) {
            tabWaiters.delete(waiter);
            waiter.resolve({ arrived: true, timedOut: false, moveSequence });
            matched += 1;
          }
        }
        if (tabWaiters.size === 0) {
          this.#pendingWaiters.delete(tabId);
        }
      }

      if (typeof sendResponse === "function") sendResponse({ ok: true, matched });
      return true;
    }

    return false;
  }

  handleTabRemoved(tabId) {
    if (typeof tabId !== "number") return;

    const knownWindowId = this.#windowByTab.get(tabId);
    if (knownWindowId !== undefined) {
      if (this.#observedTabByWindow.get(knownWindowId) === tabId) {
        this.#observedTabByWindow.delete(knownWindowId);
      }
      this.#windowByTab.delete(tabId);
    } else {
      for (const [winId, activeTabId] of this.#observedTabByWindow.entries()) {
        if (activeTabId === tabId) {
          this.#observedTabByWindow.delete(winId);
        }
      }
    }

    this.#cancelWaitersForTab(tabId, "tab_removed");
    this.#tabStates.delete(tabId);
    this.#injectInFlight.delete(tabId);
    for (const session of this.#sessions.values()) {
      session.tabIds.delete(tabId);
    }
  }

  // Read-only diagnostic snapshots useful for tests and telemetry.
  getTabState(tabId) {
    const state = this.#tabStates.get(tabId);
    return state ? { ...state } : null;
  }

  getPendingWaiterCount(tabId = null) {
    if (typeof tabId === "number") {
      return this.#pendingWaiters.get(tabId)?.size ?? 0;
    }
    let total = 0;
    for (const set of this.#pendingWaiters.values()) total += set.size;
    return total;
  }
}
