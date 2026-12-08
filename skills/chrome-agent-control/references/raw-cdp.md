# Raw CDP

Read this reference only when the user-authorized task requires arbitrary Chrome DevTools Protocol commands or original CDP events that high-level tools cannot provide.

## Choose the capture mode

- Use `captureEvents=false` for Raw commands without original event capture. Prefer this mode when a sanitized network projection is sufficient.
- Use `captureEvents=true` only when the task explicitly requires original, unsanitized CDP events.

## Workflow

1. Call `browser_cdp_attach` for the selected tab with the chosen `captureEvents` mode.
2. Call `browser_cdp_send` with the authorized CDP method and JSON params.
3. When capture is enabled, page through `browser_cdp_events` using its cursor.
4. Always call `browser_cdp_detach`, including after errors.

Use `targetSessionId` only after `Target.attachToTarget` returns it or a `Target.attachedToTarget` event exposes it within the same Raw session.

Minimal call shapes:

```text
browser_cdp_attach({tabId, captureEvents:false|true, leaseTtlMs?, ownerLabel?})
browser_cdp_send({sessionId, method, params, targetSessionId?})
browser_cdp_events({sessionId, afterCursor, limit?, timeoutMs?})
browser_cdp_detach({sessionId})
```

## Leases, turn coexistence, and a busy tab

A Raw session holds the tab under an idle lease (default 5 minutes, `leaseTtlMs` 30000–3600000). Every valid send or poll renews it; a waiting long poll or an unfinished command keeps it. Call `browser_debugger_renew({sessionId})` before a long pause. Set `ownerLabel` to a short task name so other tasks can see who holds the tab.

Persistent turn-scoped page-control attachments (`browser_js_execute`, `browser_ax_state`, `browser_ax_action`) also appear in `browser_debugger_sessions` until `browser_end_turn`, `browser_js_reset`, or idle TTL expiry. When your task already holds a Raw or network lease on a tab, pass its `sessionId` as `debuggerSessionId` to `browser_js_execute`, `browser_ax_state`, or `browser_ax_action` to reuse that same root CDP attachment without contention. When handing a tab from page control to an independent Raw session, call `browser_end_turn` first.

`debugger_target_busy` means another session holds the tab; `details.occupant` names it, with `expiresAt`, `inFlight`, and `retryAfterMs`. Retry after `retryAfterMs`: an idle, expired lease is taken over automatically and the result reports it under `reclaimed`. Never call `browser_debugger_recover` on a live lease without explicit user approval, and pass the occupant's ID as `expectedSessionId`. A takeover detaches Chrome, which clears the old holder's pauses, breakpoints, interception, and profilers but not page side effects. After a takeover the old ID fails permanently with `raw_session_detached`; attach again rather than retrying.

For Raw commands plus sanitized network metadata, also read [network-monitoring.md](network-monitoring.md). Attach Raw with `captureEvents=false`, start the network projection with `rawSessionId`, stop the projection, then detach Raw.

## Safety boundary

Raw CDP has no method or field allowlist and does not sanitize command results or captured events. It may expose or modify cookies, credentials, storage, private page content, request and response bodies, WebSocket frames, permissions, and child targets. Buffer and transport size limits are not privacy controls.

- Restrict every command to the selected tab and exact authorized task.
- Do not echo or persist secrets returned by Raw CDP.
- Do not use Raw CDP to bypass confirmation (including before entering credentials or submitting forms).
- Detach immediately after the required work.
