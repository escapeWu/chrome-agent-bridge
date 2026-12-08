// Clean-room Visual Agent Cursor Overlay & Favicon Status Badge content script.
// Injected on demand as a classic script via chrome.scripting.executeScript.
// Must remain an IIFE with zero top-level import/export syntax and zero Node APIs.
(() => {
  "use strict";

  if (globalThis.__cabAgentOverlayInstalled) return;
  globalThis.__cabAgentOverlayInstalled = true;

  const ROOT_ID = "cab-agent-overlay-root";
  const FAVICON_CREATED_ATTR = "data-cab-favicon-badge";
  const SHORT_MOVE_THRESHOLD = 196;
  const SNAP_THRESHOLD = 0.5;
  const FIXED_DT = 1 / 240;
  const IDLE_SWAY_DURATION_SEC = 1.4;
  const MAX_SUBSTEPS_PER_FRAME = 16;
  const VALID_BADGES = new Set(["active", "deliverable", "handoff"]);
  const MAX_FAVICON_DATA_URL_CHARS = 256 * 1024;

  const SVG_NS = "http://www.w3.org/2000/svg";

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

  function getViewportSize() {
    const width = Number(globalThis.innerWidth)
      || Number(document.documentElement?.clientWidth)
      || 1280;
    const height = Number(globalThis.innerHeight)
      || Number(document.documentElement?.clientHeight)
      || 800;
    return { width: Math.max(1, width), height: Math.max(1, height) };
  }

  function nowMs() {
    if (globalThis.performance && typeof globalThis.performance.now === "function") {
      return globalThis.performance.now();
    }
    return Date.now();
  }

  function scheduleFrame(callback) {
    if (typeof globalThis.requestAnimationFrame === "function") {
      return { kind: "raf", id: globalThis.requestAnimationFrame(callback) };
    }
    return { kind: "timeout", id: setTimeout(() => callback(nowMs()), 16) };
  }

  function cancelFrame(handle) {
    if (!handle) return;
    if (handle.kind === "raf" && typeof globalThis.cancelAnimationFrame === "function") {
      globalThis.cancelAnimationFrame(handle.id);
    } else {
      clearTimeout(handle.id);
    }
  }

  function sendRuntimeMessage(payload, onResponse) {
    const runtime = globalThis.chrome?.runtime;
    if (!runtime || typeof runtime.sendMessage !== "function") return;
    let handled = false;
    const deliver = (response) => {
      if (handled) return;
      handled = true;
      if (typeof onResponse === "function" && response !== undefined) {
        onResponse(response);
      }
    };
    try {
      if (typeof onResponse === "function") {
        const maybePromise = runtime.sendMessage(payload, (response) => {
          void runtime.lastError;
          deliver(response);
        });
        if (maybePromise && typeof maybePromise.then === "function") {
          maybePromise.then(deliver).catch(() => {});
        }
      } else {
        const maybePromise = runtime.sendMessage(payload);
        if (maybePromise && typeof maybePromise.then === "function") {
          maybePromise.catch(() => {});
        }
      }
    } catch {
      // Ignore invalidated extension context errors.
    }
  }

  // --- Physics & Bezier Path Engine ---

  function stepSpring2D(posX, posY, velX, velY, targetX, targetY, dt, response, dampingRatio) {
    const omega = (2 * Math.PI) / Math.max(0.01, response);
    const stiffness = omega * omega;
    const damping = 2 * dampingRatio * omega;
    const ax = stiffness * (targetX - posX) - damping * velX;
    const ay = stiffness * (targetY - posY) - damping * velY;
    const nextVx = velX + ax * dt;
    const nextVy = velY + ay * dt;
    return {
      x: posX + nextVx * dt,
      y: posY + nextVy * dt,
      vx: nextVx,
      vy: nextVy,
    };
  }

  function stepSpring1D(value, velocity, target, dt, response, dampingRatio) {
    const omega = (2 * Math.PI) / Math.max(0.01, response);
    const stiffness = omega * omega;
    const damping = 2 * dampingRatio * omega;
    const acc = stiffness * (target - value) - damping * velocity;
    const nextVelocity = velocity + acc * dt;
    return {
      value: value + nextVelocity * dt,
      velocity: nextVelocity,
    };
  }

  function evaluateCubicBezier(seg, t) {
    const u = clamp(t, 0, 1);
    const inv = 1 - u;
    const inv2 = inv * inv;
    const inv3 = inv2 * inv;
    const u2 = u * u;
    const u3 = u2 * u;

    const { p0, c1, c2, p3 } = seg;
    const x = inv3 * p0.x + 3 * inv2 * u * c1.x + 3 * inv * u2 * c2.x + u3 * p3.x;
    const y = inv3 * p0.y + 3 * inv2 * u * c1.y + 3 * inv * u2 * c2.y + u3 * p3.y;
    const dx = 3 * inv2 * (c1.x - p0.x) + 6 * inv * u * (c2.x - c1.x) + 3 * u2 * (p3.x - c2.x);
    const dy = 3 * inv2 * (c1.y - p0.y) + 6 * inv * u * (c2.y - c1.y) + 3 * u2 * (p3.y - c2.y);
    return { x, y, dx, dy };
  }

  function scoreCandidateSegments(segments, straightDist, bounds, initialVelocity, samplesPerSegment) {
    const points = [];
    let length = 0;
    let outOfBoundsPenalty = 0;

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

        let violation = 0;
        if (pt.x < bounds.minX) violation += bounds.minX - pt.x;
        else if (pt.x > bounds.maxX) violation += pt.x - bounds.maxX;
        if (pt.y < bounds.minY) violation += bounds.minY - pt.y;
        else if (pt.y > bounds.maxY) violation += pt.y - bounds.maxY;
        if (violation > 0.01) {
          outOfBoundsPenalty += 500 + violation * 40 + violation * violation * 0.5;
        }

        points.push({ x: pt.x, y: pt.y, dx: pt.dx, dy: pt.dy, s: length });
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
        turningEnergy += Math.abs(delta);
        curvatureEnergy += (delta * delta) / Math.max(stepLen, 1);
      }
      prevHeading = heading;
    }

    const normalizedCurvature = curvatureEnergy * straightDist;
    const lengthRatio = straightDist > 0 ? length / straightDist : 1;
    const lengthCost = Math.abs(lengthRatio - 1.035) * 8 + Math.max(0, lengthRatio - 1.14) * 24;

    let velocityAlignmentCost = 0;
    if (initialVelocity) {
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

    return { segments, points, length, score };
  }

  function buildBestBezierPath(from, to, initialVelocity) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const distance = Math.hypot(dx, dy);
    const ux = dx / distance;
    const uy = dy / distance;
    const nx = -uy;
    const ny = ux;

    const { width: viewportWidth, height: viewportHeight } = getViewportSize();
    const marginX = Math.min(20, viewportWidth * 0.12);
    const marginY = Math.min(20, viewportHeight * 0.12);
    const bounds = {
      minX: Math.min(marginX, Math.max(0, Math.min(from.x, to.x))),
      maxX: Math.max(viewportWidth - marginX, Math.min(viewportWidth, Math.max(from.x, to.x))),
      minY: Math.min(marginY, Math.max(0, Math.min(from.y, to.y))),
      maxY: Math.max(viewportHeight - marginY, Math.min(viewportHeight, Math.max(from.y, to.y))),
    };

    const candidates = [];

    const oneSegmentSpecs = [
      [0.30, 0.70, 0.10, 0.10],
      [0.28, 0.72, 0.16, 0.16],
      [0.26, 0.76, 0.14, 0.08],
      [0.24, 0.74, 0.08, 0.14],
      [0.32, 0.68, 0.05, 0.05],
    ];
    for (const side of [-1, 1]) {
      for (const [t1, t2, bow1, bow2] of oneSegmentSpecs) {
        candidates.push([
          {
            p0: from,
            c1: {
              x: from.x + dx * t1 + nx * distance * bow1 * side,
              y: from.y + dy * t1 + ny * distance * bow1 * side,
            },
            c2: {
              x: from.x + dx * t2 + nx * distance * bow2 * side,
              y: from.y + dy * t2 + ny * distance * bow2 * side,
            },
            p3: to,
          },
        ]);
      }
    }

    if (initialVelocity) {
      const speed = Math.hypot(initialVelocity.x, initialVelocity.y);
      if (speed > 25) {
        const vxDir = initialVelocity.x / speed;
        const vyDir = initialVelocity.y / speed;
        const handleLen = Math.min(distance * 0.32, 260);
        candidates.push([
          {
            p0: from,
            c1: { x: from.x + vxDir * handleLen, y: from.y + vyDir * handleLen },
            c2: { x: to.x - dx * 0.28, y: to.y - dy * 0.28 },
            p3: to,
          },
        ]);
      }
    }

    const twoSegmentSpecs = [
      { midFrac: 0.50, midOffset: 0.12, handleScale: 0.18, sCurve: false },
      { midFrac: 0.50, midOffset: 0.04, handleScale: 0.19, sCurve: true },
      { midFrac: 0.46, midOffset: 0.08, handleScale: 0.17, sCurve: true },
    ];
    for (const side of [-1, 1]) {
      for (const spec of twoSegmentSpecs) {
        const mid = {
          x: from.x + dx * spec.midFrac + nx * distance * spec.midOffset * side,
          y: from.y + dy * spec.midFrac + ny * distance * spec.midOffset * side,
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

        candidates.push([
          {
            p0: from,
            c1: {
              x: from.x + dx * 0.16 + nx * distance * (spec.sCurve ? 0.11 : 0.08) * side,
              y: from.y + dy * 0.16 + ny * distance * (spec.sCurve ? 0.11 : 0.08) * side,
            },
            c2: seg1C2,
            p3: mid,
          },
          {
            p0: mid,
            c1: seg2C1,
            c2: {
              x: to.x - dx * 0.16 + nx * distance * (spec.sCurve ? -0.09 : 0.08) * side,
              y: to.y - dy * 0.16 + ny * distance * (spec.sCurve ? -0.09 : 0.08) * side,
            },
            p3: to,
          },
        ]);
      }
    }

    candidates.push([
      {
        p0: from,
        c1: {
          x: clamp(from.x + dx * 0.33, bounds.minX, bounds.maxX),
          y: clamp(from.y + dy * 0.33, bounds.minY, bounds.maxY),
        },
        c2: {
          x: clamp(from.x + dx * 0.67, bounds.minX, bounds.maxX),
          y: clamp(from.y + dy * 0.67, bounds.minY, bounds.maxY),
        },
        p3: to,
      },
    ]);

    let best = null;
    for (const segments of candidates) {
      const evaluated = scoreCandidateSegments(segments, distance, bounds, initialVelocity, 24);
      if (!best || evaluated.score < best.score) best = evaluated;
    }

    const { points, length } = best;
    const durationSec = clamp(0.28 + Math.sqrt(distance) * 0.012, 0.34, 0.72);

    function sampleAt(u) {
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
      const segDx = b.x - a.x;
      const segDy = b.y - a.y;
      const segLen = Math.hypot(segDx, segDy);
      if (segLen > 1e-5) {
        return { x, y, tx: segDx / segLen, ty: segDy / segLen };
      }
      return { x, y, tx: ux, ty: uy };
    }

    return { durationSec, sampleAt };
  }

  function easeMinimumJerk(u) {
    const c = clamp(u, 0, 1);
    return c * c * c * (10 - 15 * c + 6 * c * c);
  }

  // --- Closed Shadow DOM Overlay Root & Self-Healing Observer ---

  let overlayHost = null;
  let cursorAnchor = null;
  let cursorVisual = null;
  let reattaching = false;
  let rootObserver = null;

  function buildOverlayDom() {
    if (overlayHost) return overlayHost;

    const host = document.createElement("div");
    host.id = ROOT_ID;
    host.setAttribute("data-cab-agent-overlay-root", "true");
    host.setAttribute("aria-hidden", "true");
    host.style.pointerEvents = "none";
    host.style.position = "fixed";
    host.style.inset = "0";
    host.style.zIndex = "2147483646";
    host.style.overflow = "visible";

    const shadow = host.attachShadow({ mode: "closed" });

    const style = document.createElement("style");
    style.textContent = [
      ":host {",
      "  all: initial !important;",
      "  pointer-events: none !important;",
      "  position: fixed !important;",
      "  inset: 0 !important;",
      "  z-index: 2147483646 !important;",
      "  overflow: visible !important;",
      "  contain: layout style !important;",
      "}",
      ".cab-overlay-stage {",
      "  pointer-events: none;",
      "  position: fixed;",
      "  inset: 0;",
      "  z-index: 2147483646;",
      "  overflow: visible;",
      "}",
      ".cab-cursor-anchor {",
      "  position: fixed;",
      "  top: 0;",
      "  left: 0;",
      "  width: 0;",
      "  height: 0;",
      "  pointer-events: none;",
      "  opacity: 0;",
      "  will-change: transform, opacity;",
      "  transition: opacity 150ms ease-out;",
      "}",
      ".cab-cursor-anchor[data-visible='true'] {",
      "  opacity: 1;",
      "}",
      ".cab-cursor-visual {",
      "  position: absolute;",
      "  top: 0;",
      "  left: 0;",
      "  width: 28px;",
      "  height: 28px;",
      "  pointer-events: none;",
      "  transform-origin: 0 0;",
      "  will-change: transform;",
      "}",
      ".cab-cursor-svg {",
      "  display: block;",
      "  width: 28px;",
      "  height: 28px;",
      "  transform: translate(-3px, -2px);",
      "  filter: drop-shadow(0 0 4px rgba(51, 156, 255, 0.9)) drop-shadow(0 2px 10px rgba(51, 156, 255, 0.5));",
      "}",
      "@media print {",
      "  :host, .cab-overlay-stage {",
      "    display: none !important;",
      "    visibility: hidden !important;",
      "  }",
      "}",
    ].join("\n");

    const stage = document.createElement("div");
    stage.className = "cab-overlay-stage";

    const anchor = document.createElement("div");
    anchor.className = "cab-cursor-anchor";
    anchor.setAttribute("data-visible", "false");

    const visual = document.createElement("div");
    visual.className = "cab-cursor-visual";

    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "cab-cursor-svg");
    svg.setAttribute("width", "28");
    svg.setAttribute("height", "28");
    svg.setAttribute("viewBox", "0 0 28 28");
    svg.setAttribute("fill", "none");

    const pointerPath = document.createElementNS(SVG_NS, "path");
    pointerPath.setAttribute(
      "d",
      "M3 2L3 21.5L8.2 16.6L12.1 24.4L15.1 22.9L11.2 15.1L18.4 15.1L3 2Z",
    );
    pointerPath.setAttribute("fill", "#111827");
    pointerPath.setAttribute("stroke", "#ffffff");
    pointerPath.setAttribute("stroke-width", "1.8");
    pointerPath.setAttribute("stroke-linejoin", "round");
    pointerPath.setAttribute("stroke-linecap", "round");

    svg.appendChild(pointerPath);
    visual.appendChild(svg);
    anchor.appendChild(visual);
    stage.appendChild(anchor);
    shadow.appendChild(style);
    shadow.appendChild(stage);

    overlayHost = host;
    cursorAnchor = anchor;
    cursorVisual = visual;
    return host;
  }

  function ensureOverlayMounted() {
    const docEl = document.documentElement;
    if (!docEl) return false;
    const host = buildOverlayDom();
    if (host.parentNode !== docEl) {
      reattaching = true;
      try {
        docEl.appendChild(host);
      } finally {
        reattaching = false;
      }
    }
    return true;
  }

  function startRootObserver() {
    if (typeof globalThis.MutationObserver !== "function") return;
    if (rootObserver) return;

    const target = document.documentElement || document;
    if (!target) return;

    rootObserver = new MutationObserver(() => {
      if (reattaching) return;
      if (document.documentElement) {
        if (!overlayHost || overlayHost.parentNode !== document.documentElement) {
          ensureOverlayMounted();
        }
        // If we started observing `document` before documentElement existed,
        // re-target the observer directly to documentElement now.
        if (target === document && document.documentElement) {
          try {
            rootObserver.disconnect();
            rootObserver.observe(document.documentElement, { childList: true });
          } catch {
            // Keep existing observation if disconnect/re-observe fails.
          }
        }
      }
    });

    try {
      rootObserver.observe(target, { childList: true });
    } catch {
      // Ignore if environment lacks full MutationObserver support.
    }
  }

  ensureOverlayMounted();
  startRootObserver();

  // --- Cursor Animation State ---

  let hasPosition = false;
  let visible = false;
  let posX = 0;
  let posY = 0;
  let velX = 0;
  let velY = 0;
  let tiltDeg = 0;
  let tiltVel = 0;
  let stretch = 0;
  let stretchVel = 0;

  let activeMotion = null;
  let frameHandle = null;
  let inTick = false;
  let lastFrameMs = 0;
  let accumulatorSec = 0;

  function renderCursor(x, y, angleDeg, stretchAmount, offsetY = 0) {
    if (!cursorAnchor || !cursorVisual) return;
    const rx = Number.isFinite(x) ? x : 0;
    const ry = Number.isFinite(y) ? y + offsetY : 0;
    const deg = Number.isFinite(angleDeg) ? angleDeg : 0;
    const s = clamp(Number.isFinite(stretchAmount) ? stretchAmount : 0, 0, 0.14);
    const scaleX = 1 + s;
    const scaleY = 1 - s * 0.45;
    cursorAnchor.style.transform = `translate3d(${rx.toFixed(2)}px, ${ry.toFixed(2)}px, 0)`;
    cursorVisual.style.transform = `rotate(${deg.toFixed(2)}deg) scale(${scaleX.toFixed(4)}, ${scaleY.toFixed(4)})`;
  }

  function setCursorVisible(isVisible) {
    visible = Boolean(isVisible);
    ensureOverlayMounted();
    if (cursorAnchor) {
      cursorAnchor.setAttribute("data-visible", visible ? "true" : "false");
    }
  }

  function stopAnimationLoop() {
    if (frameHandle) {
      cancelFrame(frameHandle);
      frameHandle = null;
    }
    accumulatorSec = 0;
    lastFrameMs = 0;
  }

  function emitArrival(meta) {
    if (!meta || meta.arrivedSent || meta.suppressArrival) return;
    meta.arrivedSent = true;
    sendRuntimeMessage({
      type: "AGENT_CURSOR_ARRIVED",
      sessionId: meta.sessionId ?? "default",
      turnId: meta.turnId ?? "default",
      moveSequence: meta.moveSequence ?? 0,
    });
  }

  function ensureAnimationLoopRunning() {
    if (inTick || frameHandle || !activeMotion) return;
    lastFrameMs = nowMs();
    frameHandle = scheduleFrame(tickAnimation);
  }

  function finishMotionImmediately(motion, startSway) {
    posX = motion.targetX;
    posY = motion.targetY;
    velX = 0;
    velY = 0;
    tiltDeg = 0;
    tiltVel = 0;
    stretch = 0;
    stretchVel = 0;
    hasPosition = true;
    accumulatorSec = 0;
    emitArrival(motion.meta);

    if (startSway && motion.kind === "bezier" && !document.hidden) {
      activeMotion = {
        kind: "idleSway",
        targetX: motion.targetX,
        targetY: motion.targetY,
        elapsedSec: 0,
      };
      renderCursor(posX, posY, 0, 0, 0);
      ensureAnimationLoopRunning();
      return;
    }

    activeMotion = null;
    stopAnimationLoop();
    renderCursor(posX, posY, 0, 0, 0);
  }

  function stepActiveMotionSubstep() {
    if (!activeMotion) return;

    if (activeMotion.kind === "scoot") {
      activeMotion.elapsedSec += FIXED_DT;
      const next = stepSpring2D(
        posX,
        posY,
        velX,
        velY,
        activeMotion.targetX,
        activeMotion.targetY,
        FIXED_DT,
        0.22,
        0.88,
      );
      posX = next.x;
      posY = next.y;
      velX = next.vx;
      velY = next.vy;

      const speed = Math.hypot(velX, velY);
      const targetTilt = clamp((velX / 1100) * 9 + (velY / 1600) * 3, -10, 10);
      const targetStretch = clamp(speed / 4500, 0, 0.08);
      const nextTilt = stepSpring1D(tiltDeg, tiltVel, targetTilt, FIXED_DT, 0.14, 0.9);
      const nextStretch = stepSpring1D(stretch, stretchVel, targetStretch, FIXED_DT, 0.14, 0.9);
      tiltDeg = nextTilt.value;
      tiltVel = nextTilt.velocity;
      stretch = nextStretch.value;
      stretchVel = nextStretch.velocity;

      const distRem = Math.hypot(activeMotion.targetX - posX, activeMotion.targetY - posY);
      if ((distRem < 0.6 && speed < 8) || activeMotion.elapsedSec >= activeMotion.maxDurationSec) {
        finishMotionImmediately(activeMotion, false);
      }
      return;
    }

    if (activeMotion.kind === "bezier") {
      activeMotion.elapsedSec += FIXED_DT;
      const u = clamp(activeMotion.elapsedSec / activeMotion.path.durationSec, 0, 1);
      const easedU = easeMinimumJerk(u);
      const sample = activeMotion.path.sampleAt(easedU);

      const next = stepSpring2D(
        posX,
        posY,
        velX,
        velY,
        sample.x,
        sample.y,
        FIXED_DT,
        0.085,
        0.95,
      );
      posX = next.x;
      posY = next.y;
      velX = next.vx;
      velY = next.vy;

      const speed = Math.hypot(velX, velY);
      const tangentTilt = Math.atan2(sample.ty, Math.abs(sample.tx) + 0.65) * (180 / Math.PI) * 0.35;
      const velocityTilt = (velX / 1500) * 11;
      const targetTilt = u < 1 ? clamp(tangentTilt + velocityTilt, -16, 16) : 0;
      const targetStretch = clamp(speed / 3800, 0, 0.10);
      const nextTilt = stepSpring1D(tiltDeg, tiltVel, targetTilt, FIXED_DT, 0.12, 0.9);
      const nextStretch = stepSpring1D(stretch, stretchVel, targetStretch, FIXED_DT, 0.12, 0.9);
      tiltDeg = nextTilt.value;
      tiltVel = nextTilt.velocity;
      stretch = nextStretch.value;
      stretchVel = nextStretch.velocity;

      const distRem = Math.hypot(activeMotion.targetX - posX, activeMotion.targetY - posY);
      if (
        (u >= 1 && distRem < 0.65 && speed < 10)
        || activeMotion.elapsedSec >= activeMotion.maxDurationSec
      ) {
        finishMotionImmediately(activeMotion, true);
      }
      return;
    }

    if (activeMotion.kind === "idleSway") {
      activeMotion.elapsedSec += FIXED_DT;
      if (activeMotion.elapsedSec >= IDLE_SWAY_DURATION_SEC) {
        activeMotion = null;
        stopAnimationLoop();
        renderCursor(posX, posY, 0, 0, 0);
      }
    }
  }

  function tickAnimation(now) {
    frameHandle = null;
    if (!activeMotion) return;

    const currentMs = typeof now === "number" && Number.isFinite(now) ? now : nowMs();
    if (lastFrameMs === 0) lastFrameMs = currentMs;
    const frameDt = clamp((currentMs - lastFrameMs) / 1000, 0, 0.05);
    lastFrameMs = currentMs;

    accumulatorSec += frameDt;
    let steps = 0;
    inTick = true;
    try {
      while (accumulatorSec >= FIXED_DT && steps < MAX_SUBSTEPS_PER_FRAME && activeMotion) {
        accumulatorSec -= FIXED_DT;
        stepActiveMotionSubstep();
        steps += 1;
      }

      if (!activeMotion) return;

      if (activeMotion.kind === "idleSway") {
        const progress = clamp(activeMotion.elapsedSec / IDLE_SWAY_DURATION_SEC, 0, 1);
        const decay = (1 - progress) * (1 - progress);
        const phase = (activeMotion.elapsedSec * Math.PI * 2) / 0.7;
        const swayAngle = Math.sin(phase) * 2.4 * decay;
        const swayOffsetY = Math.sin(phase) * 1.4 * decay;
        renderCursor(activeMotion.targetX, activeMotion.targetY, swayAngle, 0, swayOffsetY);
      } else {
        renderCursor(posX, posY, tiltDeg, stretch, 0);
      }
    } finally {
      inTick = false;
    }

    if (activeMotion && !frameHandle) {
      frameHandle = scheduleFrame(tickAnimation);
    }
  }

  function applyCursorState(state, { suppressArrival = false } = {}) {
    if (!state || typeof state !== "object") return;
    ensureOverlayMounted();

    if (state.visible === false) {
      activeMotion = null;
      stopAnimationLoop();
      setCursorVisible(false);
      return;
    }

    const targetX = Number(state.x);
    const targetY = Number(state.y);
    if (!Number.isFinite(targetX) || !Number.isFinite(targetY)) return;

    const meta = {
      sessionId: state.sessionId ?? "default",
      turnId: state.turnId ?? "default",
      moveSequence: typeof state.moveSequence === "number" ? state.moveSequence : 0,
      arrivedSent: false,
      suppressArrival,
    };

    setCursorVisible(true);

    const distance = hasPosition ? Math.hypot(targetX - posX, targetY - posY) : 0;
    const shouldSnap = state.animateMovement === false
      || !hasPosition
      || distance < SNAP_THRESHOLD
      || document.hidden === true;

    if (shouldSnap) {
      activeMotion = null;
      stopAnimationLoop();
      posX = targetX;
      posY = targetY;
      velX = 0;
      velY = 0;
      tiltDeg = 0;
      tiltVel = 0;
      stretch = 0;
      stretchVel = 0;
      hasPosition = true;
      renderCursor(posX, posY, 0, 0, 0);
      emitArrival(meta);
      return;
    }

    if (distance <= SHORT_MOVE_THRESHOLD) {
      activeMotion = {
        kind: "scoot",
        targetX,
        targetY,
        elapsedSec: 0,
        maxDurationSec: 0.75,
        meta,
      };
    } else {
      const path = buildBestBezierPath(
        { x: posX, y: posY },
        { x: targetX, y: targetY },
        { x: velX, y: velY },
      );
      activeMotion = {
        kind: "bezier",
        targetX,
        targetY,
        path,
        elapsedSec: 0,
        maxDurationSec: path.durationSec + 0.45,
        meta,
      };
    }

    accumulatorSec = 0;
    lastFrameMs = nowMs();
    ensureAnimationLoopRunning();
  }

  // --- Favicon Status Badge ---

  let activeBadge = null;
  let capturedOriginalLinks = null;
  let createdIconLink = null;
  let pendingBadgeState = null;

  function buildFaviconBadgeSvg(badge, baseFaviconDataUrl) {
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

  function isPreBadgedSvgDataUrl(dataUrl, badge) {
    if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/svg+xml")) {
      return false;
    }
    try {
      const decoded = decodeURIComponent(dataUrl);
      return decoded.includes(`data-cab-badge="${badge}"`)
        || decoded.includes(`data-cab-badge='${badge}'`);
    } catch {
      return dataUrl.includes(`data-cab-badge%3D%22${badge}%22`);
    }
  }

  function queryExistingIconLinks() {
    if (typeof document.querySelectorAll !== "function") return [];
    const list = Array.from(document.querySelectorAll("link[rel]"));
    return list.filter((link) => {
      if (link.getAttribute?.(FAVICON_CREATED_ATTR) === "true") return false;
      const rel = String(link.getAttribute?.("rel") || "").toLowerCase().split(/\s+/);
      return rel.includes("icon");
    });
  }

  function restoreFavicon() {
    if (Array.isArray(capturedOriginalLinks)) {
      for (const entry of capturedOriginalLinks) {
        const { el, hadHref, href, hadType, type } = entry;
        if (!el) continue;
        if (hadHref) el.setAttribute("href", href);
        else el.removeAttribute("href");
        if (hadType) el.setAttribute("type", type);
        else el.removeAttribute("type");
      }
      capturedOriginalLinks = null;
    }

    if (createdIconLink) {
      if (typeof createdIconLink.remove === "function") {
        createdIconLink.remove();
      } else if (createdIconLink.parentNode) {
        createdIconLink.parentNode.removeChild(createdIconLink);
      }
      createdIconLink = null;
    }

    activeBadge = null;
    pendingBadgeState = null;
  }

  function applyFaviconBadge(badge, faviconDataUrl) {
    const normalizedBadge = badge === undefined || badge === "" ? null : badge;
    if (normalizedBadge === null) {
      restoreFavicon();
      return;
    }
    if (!VALID_BADGES.has(normalizedBadge)) return;

    const container = document.head || document.documentElement;
    if (!container) {
      pendingBadgeState = { badge: normalizedBadge, faviconDataUrl };
      return;
    }
    pendingBadgeState = null;

    if (capturedOriginalLinks === null && !createdIconLink) {
      const existing = queryExistingIconLinks();
      if (existing.length > 0) {
        capturedOriginalLinks = existing.map((el) => ({
          el,
          hadHref: el.hasAttribute("href"),
          href: el.getAttribute("href"),
          hadType: el.hasAttribute("type"),
          type: el.getAttribute("type"),
        }));
      }
    }

    let badgeHref = null;
    if (isPreBadgedSvgDataUrl(faviconDataUrl, normalizedBadge)) {
      badgeHref = faviconDataUrl;
    } else {
      let baseUrl = typeof faviconDataUrl === "string" && faviconDataUrl.startsWith("data:image/")
        ? faviconDataUrl
        : null;
      if (!baseUrl && Array.isArray(capturedOriginalLinks) && capturedOriginalLinks.length > 0) {
        const originalHref = capturedOriginalLinks[0].href;
        if (typeof originalHref === "string" && originalHref.startsWith("data:image/")) {
          baseUrl = originalHref;
        }
      }
      const svg = buildFaviconBadgeSvg(normalizedBadge, baseUrl);
      if (svg) {
        badgeHref = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
      }
    }

    if (!badgeHref) return;

    if (Array.isArray(capturedOriginalLinks) && capturedOriginalLinks.length > 0) {
      for (const entry of capturedOriginalLinks) {
        entry.el.setAttribute("href", badgeHref);
        entry.el.setAttribute("type", "image/svg+xml");
      }
    } else {
      if (!createdIconLink) {
        createdIconLink = document.createElement("link");
        createdIconLink.setAttribute("rel", "icon");
        createdIconLink.setAttribute(FAVICON_CREATED_ATTR, "true");
        container.appendChild(createdIconLink);
      } else if (!createdIconLink.parentNode) {
        container.appendChild(createdIconLink);
      }
      createdIconLink.setAttribute("type", "image/svg+xml");
      createdIconLink.setAttribute("href", badgeHref);
    }

    activeBadge = normalizedBadge;
  }

  // --- Runtime Message Listener & State Hydration ---

  let hasDirectCursorState = false;
  let lastAppliedMoveSequence = -1;
  let hasDirectBadgeState = false;

  function handleRuntimeMessage(message, _sender, sendResponse) {
    if (!message || typeof message !== "object" || typeof message.type !== "string") {
      return false;
    }

    if (message.type === "CONTENT_PING") {
      if (typeof sendResponse === "function") sendResponse({ ok: true });
      return false;
    }

    if (message.type === "AGENT_CURSOR_STATE") {
      hasDirectCursorState = true;
      if (typeof message.moveSequence === "number") {
        lastAppliedMoveSequence = Math.max(lastAppliedMoveSequence, message.moveSequence);
      }
      applyCursorState(message);
      if (typeof sendResponse === "function") sendResponse({ ok: true });
      return false;
    }

    if (message.type === "TAB_FAVICON_BADGE") {
      hasDirectBadgeState = true;
      applyFaviconBadge(message.badge, message.faviconDataUrl);
      if (typeof sendResponse === "function") sendResponse({ ok: true });
      return false;
    }

    return false;
  }

  globalThis.chrome?.runtime?.onMessage?.addListener?.(handleRuntimeMessage);

  function requestInitialState({ force = false } = {}) {
    if (force) {
      hasDirectCursorState = false;
      hasDirectBadgeState = false;
    }
    sendRuntimeMessage({ type: "GET_AGENT_CURSOR_STATE" }, (response) => {
      if (!response || typeof response !== "object") return;
      const incomingSeq = typeof response.moveSequence === "number" ? response.moveSequence : -1;
      const canApplyCursor = !hasDirectCursorState || incomingSeq > lastAppliedMoveSequence;
      if (canApplyCursor) {
        if (incomingSeq >= 0) {
          lastAppliedMoveSequence = Math.max(lastAppliedMoveSequence, incomingSeq);
        }
        if (response.visible === true && Number.isFinite(Number(response.x)) && Number.isFinite(Number(response.y))) {
          applyCursorState({ ...response, animateMovement: false }, { suppressArrival: true });
        } else if (response.visible === false && visible) {
          applyCursorState({ visible: false }, { suppressArrival: true });
        }
      }
      if (!hasDirectBadgeState && response.badge !== undefined && response.badge !== activeBadge) {
        applyFaviconBadge(response.badge, response.faviconDataUrl ?? null);
      }
    });
  }

  if (typeof globalThis.addEventListener === "function") {
    globalThis.addEventListener("pageshow", () => {
      ensureOverlayMounted();
      requestInitialState({ force: true });
    });
  }

  if (typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden && activeMotion) {
        if (activeMotion.kind === "idleSway") {
          activeMotion = null;
          stopAnimationLoop();
          renderCursor(posX, posY, 0, 0, 0);
        } else {
          finishMotionImmediately(activeMotion, false);
        }
      }
    });

    document.addEventListener("DOMContentLoaded", () => {
      ensureOverlayMounted();
      if (pendingBadgeState) {
        applyFaviconBadge(pendingBadgeState.badge, pendingBadgeState.faviconDataUrl);
      }
    });
  }

  requestInitialState();
})();
