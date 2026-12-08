# Clean-room browser capability map

This document records externally observable behavior and public Chrome API equivalents used to guide independent implementation. It does not reproduce or redistribute proprietary extension source code.

## Evidence boundary

The analysis used the locally installed, production-built ChatGPT Chrome extension package only to identify externally observable capability boundaries and interaction patterns (persistent turn-scoped CDP, incremental Accessibility Tree diffing, isolated-world locators, sandboxed JS REPL batching, background screenshots, and visual cursor/favicon cues). The package contains minified JavaScript rather than original source, source maps, comments, or internal design documents. No cookies, browser storage, credentials, OAuth tokens, page contents, or user history were read during analysis.

Every subsystem in this repository is independently written under the MIT license against public Chrome Extension MV3, Chrome DevTools Protocol (CDP), Offscreen Document / Sandbox, Native Messaging, and MCP APIs.

Earlier releases (v0.7) also drew semantic snapshot/ref ideas from the MIT-licensed [OpenClaw Browser plugin](https://github.com/openclaw/openclaw/tree/3d707a9b963b91134d01b204638f87841a50787b/extensions/browser). That legacy DOM snapshot/ref surface (`browser_snapshot`, `browser_screenshot`, `browser_act`, `browser_click`, `browser_fill`) has been deprecated and removed in favor of the clean-room persistent CDP, Accessibility Tree diff, isolated-world locator, and sandboxed JS REPL architecture described below—without adding OpenClaw or Playwright as runtime dependencies.

## Observed architecture shape

Modern browser-automation extensions run a Manifest V3 service worker bridged to a local Native Messaging host over JSON-RPC, combining Chrome tab APIs, persistent `chrome.debugger` sessions, isolated content overlays, and sandboxed execution contexts.

Chrome Agent Bridge does not emulate any private handshake, replace an official native host, bypass ChatGPT OAuth, or expose an API from any third-party extension. It supplies its own unpacked extension (using `offscreen` and `sandbox: { pages: ["js-kernel.html"] }`, while keeping `cookies` and `history` permissions absent), native host, local bearer token, and MCP tool contract.

## Capability mapping

| Capability | Public platform primitive | Migration status |
| --- | --- | --- |
| Tab list, create, activate, navigate, close | `chrome.tabs`, `chrome.windows` | Implemented |
| Local Chrome profile discovery and launch | `Local State` + `--profile-directory` | Implemented |
| Persistent turn-scoped CDP with focus emulation & OOPIF | `chrome.debugger`, `Emulation.setFocusEmulationEnabled`, `Target.setAutoAttach` | Implemented |
| Multi-frame Accessibility Tree & incremental diffing | `Accessibility.getFullAXTree`, `DOMSnapshot.captureSnapshot`, `Page.getFrameTree` | Implemented (replaces removed legacy `browser_snapshot`) |
| Multi-layer AX, isolated-world locator, and CUA actions | CDP `Input`, `DOM`, `Page.createIsolatedWorld`, `Runtime.callFunctionOn` | Implemented (replaces removed legacy `browser_act`/`click`/`fill`) |
| Background CDP screenshots (no focus steal) | `Page.startScreencast` fast-frame + `Page.captureScreenshot` (JPEG/PNG, `fullPage`, `clip`) | Implemented (replaces removed legacy `browser_screenshot`) |
| Persistent sandboxed stateful JS REPL (`js-kernel`) | MV3 `chrome.offscreen` + `sandbox: { pages: ["js-kernel.html"] }` + Blob/data-URL Worker | Implemented (`browser_js_execute`, `browser_js_reset`) |
| Visual agent cursor overlay & favicon status badges | On-demand content script + Closed Shadow DOM + SVG data-URL favicon | Implemented |
| Tab lifecycle monitoring | `chrome.tabs` events | Implemented |
| Request lifecycle metadata | `chrome.debugger` + CDP `Network` domain | Implemented |
| Window and tab-group management | `chrome.windows`, `chrome.tabGroups` | Planned |
| Download lifecycle metadata | `chrome.downloads` events | Planned |
| Generic Raw CDP, original results and events | `chrome.debugger.sendCommand` | Implemented as an explicit high-risk surface |
| Script collection, search, debugger, watches, and blackboxing | Public CDP `Debugger` and `Runtime` domains | Implemented over the existing Raw session |
| Source-map discovery, lookup, reconstruction, and diffing | CDP metadata + Source Map v3-compatible mappings | Implemented; v4 scope fields are metadata, not full ECMA-426 semantics |
| Metrics, coverage, CPU/heap profiling, heap snapshots, and tracing | Public CDP performance/profiler domains | Implemented with bounded private artifacts |
| Unsanitized bodies, HAR, auth projection, and Fetch interception | Public CDP `Network` and `Fetch` domains | Implemented as explicit high-risk tools; HAR/auth require confirmation |
| Local JS/AST, binary, protocol, and WASM analysis | Public language and wire-format specifications | Implemented without a browser or external service |
| History, bookmarks, top sites, cookies permission | privileged Chrome APIs (`cookies`, `history`) | Not planned by default due to privacy impact |
| ChatGPT/Codex side-panel and cloud features | product-private runtime | Out of scope |

## High-level page-control contract

The legacy DOM page-control tools (`browser_snapshot`, `browser_screenshot`, `browser_act`, `browser_click`, `browser_fill`) are deprecated and removed. Everyday page control now exposes 5 clean-room tools—`browser_js_execute`, `browser_js_reset`, `browser_ax_state`, `browser_ax_action`, and `browser_end_turn`—backed by five modular extension subsystems:

### Persistent turn-scoped CDP and lease coexistence

- One persistent `chrome.debugger` attachment per active tab per turn/scope avoids per-action attach/detach latency, enables `Emulation.setFocusEmulationEnabled` so background tabs behave as focused, attaches OOPIF child iframes via `Target.setAutoAttach`, and tracks native JavaScript dialogs (`alert`, `confirm`, `prompt`).
- Turn attachments participate in the extension's debugger lease model alongside Raw CDP and sanitized Network sessions. When an Agent already holds a Raw or network lease on a tab, passing `debuggerSessionId` reuses that root CDP session seamlessly without contention.
- Calling `browser_end_turn` (or `browser_js_reset`, or hitting the idle TTL) detaches turn-owned debuggers cleanly without disturbing an external Raw/network session that was only borrowed.

### Multi-frame Accessibility Tree, settling, and incremental diffing

- Captures combine `Page.getFrameTree`, `DOMSnapshot.captureSnapshot`, recursive OOPIF traversal, and `Accessibility.getFullAXTree`, pruning wrapper/ignored roles into compact 1-based indexed text. Active JS dialogs take a fast path and expose synthetic `prompt`, `accept`, and `dismiss` controls.
- Before rendering, captures settle through **Navigation → FirstPaint → AX-Quiet** (bounded quiet window). Batched clicks register deferred page loads (`deferPageLoadWait`) so consecutive actions do not stall until the subsequent state read settles.
- A pure-JS diff engine compares against the previous revision per `(scopeId, tabId)` in `auto` mode and emits compact incremental deltas (`~` modified lines, `+` added lines, compacted `Removed element IDs:` ranges, or a no-change notice), falling back to `full` tree output automatically when a diff does not save enough bytes or when `disableDiffing: true` is passed.

### Sandboxed stateful JavaScript REPL (`js-kernel`)

- `browser_js_execute` runs scripts inside a three-layer MV3 isolation boundary: an offscreen document (`offscreen.html`, requiring the `offscreen` permission) hosts per-scope extension-origin iframes (`js-kernel-host.html`), each embedding an opaque-origin sandboxed page (`sandbox: { pages: ["js-kernel.html"] }`) that spawns a Blob/data-URL Web Worker. The Worker has zero direct access to Chrome extension APIs or page DOM and communicates only over a `MessageChannel` command bridge.
- A chained-closure async evaluator preserves `const`, `let`, `var`, `function`, and `class` declarations across calls within a `scopeId`, captures `console.*`, `display()`, `nodeRepl.write()`, final expressions, and native MCP image blocks, and hard-terminates hung workers on timeout (`resetRequired: true`, recovered via `browser_js_reset`).
- Pre-bound globals expose `browser`, `tabs`, `tab` (when `tabId` is passed), `tab.ax.{get, write, click, setValue, typeText, paste, pressKey, scroll, drag, selectText, performSecondaryAction}`, chainable `tab.locator(selector)`, coordinate `tab.cua.*`, `tab.cdp.call`, and `tab.screenshot`/`tab.writeScreenshot`.

### Isolated-world locators and multi-layer actions

- `tab.locator(selector)` runs in cached `Page.createIsolatedWorld` contexts per `(target, frameId)` (invalidated on navigation/detach) supporting CSS, `text=`, `role=`, `label=`, `placeholder=`, `testid=`, `xpath=`, `>>` chaining, `.first()`/`.last()`/`.nth()`, and actionability polling (`visible`, `hidden`, `enabled`, `editable`, `attached`, `detached`).
- `browser_ax_action` and `tab.ax.*` support all 9 actions (`click`, `set_value`, `type_text`, `paste`, `press_key`, `scroll`, `drag`, `select_text`, `perform_secondary_action`) with OOPIF parent-frame coordinate projection, hit-test occlusion detection, native `<option>` selection, platform-aware xdotool/Playwright key combos (`ControlOrMeta`), and `confirmation_required` submit guards.
- Password inputs are no longer artificially blocked by `set_value` or `fill`; Agents must still obtain explicit user confirmation before entering credentials or submitting forms.

### Background CDP screenshots, visual cursor overlay, and favicon badges

- Screenshots attach via CDP without activating the tab or stealing OS window focus, using a single-frame `Page.startScreencast` fast path with automatic fallback to `Page.captureScreenshot` (supporting `jpeg`/`png`, `quality`, `fullPage`, and `clip` beyond the viewport).
- On-demand content injection mounts a non-interactive Closed Shadow DOM cursor overlay (`pointer-events: none`, hidden in `@media print`) animated with 240Hz fixed-step spring physics and viewport-bounded cubic Bezier arcs. Background or minimized tabs skip animation in 0ms; foreground animation is non-blocking by default with optional `waitForCursorArrival`.
- Tab favicon badges distinguish `active`, `deliverable`, and `handoff` tabs; `browser_end_turn` hides the cursor overlay and finalizes or restores tab favicons (`deliverableTabIds`, `handoffTabIds`).

## Network-monitoring contract

Each monitoring session belongs to one existing HTTP, HTTPS, or file tab. Starting the session attaches Chrome debugging and enables the CDP `Network` domain. Polling returns bounded request, response, completion, failure, and WebSocket lifecycle metadata. Stopping disables the domain and detaches the debugger.

The sanitization boundary is inside the extension service worker:

- URL userinfo and fragments are always removed. Query strings are removed by default and preserved only by the explicit `urlMode="full"` projection option.
- Request and response headers are never copied into bridge events.
- Request bodies, response bodies, WebSocket frames, cookies, security details, and raw CDP request IDs are never copied.
- Raw request IDs are replaced with session-local correlation IDs.
- Events from other tabs are ignored.
- Event count and serialized byte limits evict oldest events and increment `dropped`.

This boundary keeps sensitive data out of Native Messaging, the loopback RPC server, MCP results, logs, and Agent context.

## Raw CDP contract

Raw CDP is a separate, explicit session type. It accepts arbitrary CDP method names and JSON params, returns command results without field sanitization, and buffers original CDP event methods, source targets, and params. `Target.attachToTarget` results and `Target.attachedToTarget` events register child session IDs so later commands can address those targets.

Raw CDP can expose cookies, authorization headers, browser storage, page contents, request and response bodies, WebSocket frames, security details, and any other data returned by the chosen CDP command or event. The local authentication token must therefore be treated as a full browser-control credential.

A sanitized network session can reuse an active Raw attachment on the same tab. Agents that only need Raw commands can set `captureEvents=false`, preventing original events from entering the Raw buffer, while the projected stream records only approved metadata. Similarly, page-control tools (`browser_js_execute`, `browser_ax_state`, `browser_ax_action`) can share an active Raw or network attachment via `debuggerSessionId`. Each Raw session remains tab-scoped, explicitly detached, cursor-paged, and bounded to 1,000 events and a caller-selected total of at most 64 MiB. Individual events and poll pages are capped at 2.5 MB, command results at 3 MB, and Native Messaging frames at 4 MiB. These are transport and lifecycle limits, not CDP method or field allowlists.

The high-level analysis tools do not create another Chrome attachment. They send public CDP commands through the selected Raw session and share one serialized event cursor inside the MCP process. Target IDs scope scripts, pauses, requests, traces, and heap chunks so child targets do not overwrite one another. Detaching Raw deletes the corresponding in-memory analysis state.

Trace, heap snapshot, and confirmed HAR exports are bounded private artifacts under the user's bridge directory. HAR and authentication extraction require explicit confirmation. Source-map reconstruction returns safe relative paths as data and never writes recovered trees automatically.

## Migration principles

1. Implement behavior from public API documentation, not copied proprietary code.
2. Prefer high-level page control and sandboxed REPL batching by default; use the explicit Raw CDP tunnel only when its unrestricted behavior is required.
3. Keep every capability tab-scoped, isolate untrusted script evaluation in an opaque-origin sandboxed Worker, and omit `cookies` and `history` permissions.
4. Preserve strict sanitization at the extension boundary for network metadata, document that Raw CDP preserves original fields, and require explicit user confirmation before entering credentials or performing consequential actions.
5. Require explicit turn/session cleanup (`browser_end_turn`, `browser_js_reset`, `browser_network_stop`, `browser_cdp_detach`) and bounded buffers.
6. Add privileged capabilities in separate releases with tests and documentation.

The detailed clean-room analysis inventory, including capabilities deliberately excluded because they require external services or privileged runtimes, is in [analysis-tools.md](./analysis-tools.md).
