# Page control

Read this reference for tab management, stateful JS REPL automation, Accessibility Tree state/actions, background CDP screenshots, navigation, and tab lifecycle events.

## Tools

- `browser_list_tabs` / `browser_open_tab` / `browser_activate_tab` / `browser_close_tab` / `browser_navigate` / `browser_watch_events`: Tab lifecycle, safe navigation, and cursor-paged tab events (`close_tab` closes only bridge-created tabs); use `browser_list_profiles` / `browser_launch_profile` to discover or launch a Chrome profile when none is running.
- `browser_js_execute`: Run JavaScript in a persistent per-scope sandboxed REPL (`js-kernel`, MV3 offscreen + sandboxed Worker; `scopeId`, optional `tabId`, `timeoutMs`, `debuggerSessionId`, `waitForCursorArrival`). Variables persist across calls; returns structured output plus native MCP image blocks.
- `browser_js_reset`: Terminate and reset a REPL `scopeId`, detaching its turn debuggers and clearing overlays.
- `browser_ax_state`: One-shot Accessibility Tree (`content: "state" | "screenshot" | "both"`, `disableDiffing`, `format`, `quality`, `fullPage`, `clip`) with automatic incremental `~`/`+`/removed-range diffing and background CDP capture (no focus steal).
- `browser_ax_action`: One-shot AX/CDP action (`click`, `set_value`, `type_text`, `paste`, `press_key`, `scroll`, `drag`, `select_text`, `perform_secondary_action`) targeting an integer `element_index` or `[x, y]`.
- `browser_end_turn`: Explicitly end a turn/scope (`scopeId`, `deliverableTabIds`, `handoffTabIds`), detaching persistent turn debuggers, hiding the visual cursor overlay, and finalizing/restoring tab favicon badges.

## Preferred workflow: stateful JS REPL batching

Prefer `browser_js_execute` over repeated single-action tool calls. Batch related actions and finish the script with `await tab.ax.write()` in **one** MCP call:

- Batched clicks defer page-load waiting until the next `tab.ax.get()`/`write()` settles Navigation → FirstPaint → AX-Quiet.
- Subsequent AX reads automatically emit compact incremental diffs (`~` changed, `+` added, compacted `Removed element IDs:`); pass `{ disableDiffing: true }` only when you need the full tree.
- Persistent turn-scoped CDP stays attached across steps in the scope (with focus emulation and OOPIF auto-attach), avoiding attach/detach thrash.

Pre-bound globals inside `browser_js_execute`:
- `browser`: `.status()`, `.tabs()`, `.tab(id)`, `.open(url, opts?)`, `.activeTab()`, `.endTurn(opts?)`
- `tabs`: `.list()`, `.get(id)`, `.open(url, opts?)`, `.close(id)`, `.activate(id)`
- `tab` (bound when `tabId` is passed): `.id`, `.info()`, `.navigate(url)`, `.back()`, `.forward()`, `.reload()`, `.waitForLoadState()`, `.evaluate(fn, arg?)`, `.screenshot(opts?)`, `.writeScreenshot(opts?)`, `.markDeliverable()`, `.markHandoff()`
- Output helpers: `display(val)` / `nodeRepl.write(val)`, `console.log(...)`, and final expression / `return` value.

Choose the lightest interaction layer on `tab`:
1. **Accessibility Tree (default)**: `tab.ax.get(content, opts)` / `tab.ax.write("state"|"screenshot"|"both", opts)` (auto-emits AX text and/or MCP image block), plus `tab.ax.{click, setValue, typeText, paste, pressKey, scroll, drag, selectText, performSecondaryAction}`.
2. **Playwright-style locators (structured/repetitive DOM tasks)**: `tab.locator(selector)` supporting CSS, `text=`, `role=`, `label=`, `placeholder=`, `testid=`, `xpath=`, `>>` chaining, `.first()`/`.last()`/`.nth(i)` with isolated-world actionability checks (`.click()`, `.dblclick()`, `.fill()`, `.press()`, `.pressSequentially()`, `.selectOption()`, `.setChecked()`, `.waitFor()`, `.count()`, `.textContent()`, `.innerText()`, `.allTextContents()`, `.getAttribute()`, `.isVisible()`, `.isEnabled()`, `.evaluate()`, `.screenshot()`).
3. **Coordinates & CDP (visual/canvas precision)**: `await tab.ax.write("screenshot")` or `await tab.writeScreenshot({ fullPage, clip, format })` paired with `tab.cua.{click, doubleClick, move, drag, scroll, type, keypress}` or `tab.cdp.call(method, params)`.

Example batched turn:

```js
// browser_js_execute({ tabId, scopeId: "task-1", script: ... })
await tab.ax.setValue(12, "quarterly report");
await tab.ax.click(15);
await tab.ax.write("state");
```

## One-shot tools and turn cleanup

Use `browser_ax_state` and `browser_ax_action` for quick single-step inspection or actions without maintaining REPL state:

```text
browser_ax_state({ tabId, content: "state" | "screenshot" | "both", disableDiffing?, format?, fullPage?, clip? })
browser_ax_action({ tabId, action: { kind: "click", element_index: 12, confirmed?: false } })
browser_ax_action({ tabId, action: { kind: "set_value", element_index: 4, value: "text" } })
browser_ax_action({ tabId, action: { kind: "press_key", element_index?: 7, key: "ControlOrMeta+Enter" } })
browser_end_turn({ scopeId?, deliverableTabIds?, handoffTabIds? })
```

Always call `browser_end_turn` when finished (even after errors) so turn-scoped debuggers detach, the visual cursor hides, and tab favicon badges update or restore. Leave pre-existing user tabs open; always close tabs opened by your task with `browser_close_tab` once results are extracted (or on fallback/abort) so heavy pages do not accumulate in the browser profile. As a safety net, the extension also auto-closes idle bridge-created tabs (default 120 minutes) and caps concurrent bridge-created tabs per profile (default 6, evicting the oldest idle bridge tab while keeping user tabs and active debugger sessions untouched).

## Boundaries and recovery

- Supported URLs: `http:`, `https:`, `file:`, and `about:blank` (no `chrome://` or internal pages).
- Native JS dialogs (`alert`/`confirm`/`prompt`) surface as synthetic AX controls (`prompt`/`accept`/`dismiss`) and respond directly to `set_value`, `click`, or `press_key` (`Enter`/`Escape`).
- Password inputs are supported by `set_value`/`fill`; always obtain explicit user confirmation before entering credentials or submitting forms.
- `tab_not_found`: refresh with `browser_list_tabs` and select again.
- `ax_target_not_found`: element index is stale or absent; capture fresh state with `tab.ax.write()` or `browser_ax_state`.
- `action_target_obscured`: target is covered by another element; inspect fresh AX state or a screenshot before retrying.
- `confirmation_required`: stop and obtain explicit user approval before retrying that exact action with `confirmed: true`.
- `kernel_timeout` or `resetRequired: true`: call `browser_js_reset({ scopeId })` to recreate a clean sandbox worker.
- `debugger_target_busy` / `debugger_session_mismatch`: pass your own Raw/network `sessionId` as `debuggerSessionId` to share the attachment seamlessly; otherwise follow [raw-cdp.md](raw-cdp.md).
- `restricted_page`: ask the user to open a normal web page.
