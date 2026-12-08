# Chrome Agent Bridge

<p align="center">
  <img src="./assets/chrome-agent-bridge-icon-512.png" width="160" alt="Chrome Agent Bridge icon">
</p>

## Project overview

Chrome Agent Bridge connects MCP-compatible Agents to the user's existing Google Chrome session. It runs locally as a Chrome extension, Native Messaging host, and stdio MCP server; it does not launch a remote browser or send browser state through a hosted bridge.

The project provides:

- persistent turn-scoped CDP page control with incremental Accessibility Tree diffing, Playwright-style isolated-world locators, multi-layer AX/coordinate actions, and a sandboxed stateful JS REPL (`js-kernel`) for multi-step batching;
- background CDP screenshots (without stealing window focus), visual agent cursor overlays, favicon status badges, tab navigation, profile launching, and lifecycle monitoring;
- sanitized network monitoring plus an explicit unrestricted Raw CDP channel;
- script collection, debugging, source-map, performance, and opt-in deep-network analysis;
- local JavaScript, binary, protocol, and WebAssembly analysis that does not require Chrome.

The user approves the unpacked extension once in Chrome. Local Agents then authenticate with a long-lived token stored under `~/.chrome-agent-bridge/`. ChatGPT OAuth and the official ChatGPT Chrome extension are not required.

This is a clean-room, MIT-licensed implementation. It does not contain or redistribute OpenAI's proprietary Chrome extension, browser client, native host, or authentication code.

## Architecture

```text
Agent → MCP server → authenticated loopback RPC → Native Messaging host
      → Chrome extension → offscreen sandboxed JS REPL (js-kernel)
                         → persistent turn CDP (AX diff, locators, actions, background screenshots, cursor overlay)
                         → tabs / sanitized network tools / Raw CDP
```

The browser MCP surface has two levels. The default `browser` tools manage profiles, instances, tabs, navigation, lifecycle events, and ChatGPT-pattern page control: a persistent per-scope sandboxed JavaScript REPL (`browser_js_execute` / `browser_js_reset`) for batching multi-step workflows, direct Accessibility Tree and background CDP screenshot capture (`browser_ax_state`), direct AX/CDP actions (`browser_ax_action`), and explicit turn teardown (`browser_end_turn`). The explicit Raw CDP tools attach to one tab and forward arbitrary CDP methods, params, results, target sessions, and events without field sanitization. Persistent turn debuggers and sanitized network projections can coexist with and reuse an active Raw attachment on the same tab.

Version 0.8 also provides clean-room local JavaScript, binary, protocol, source-map, and WASM analysis plus high-level script, debugger, profiler, trace, and opt-in deep-network projections over the existing Raw connection. These additions require no proxy, second browser, privileged service, ADB, Frida, native reverse-engineering suite, WABT, or Binaryen. See the [analysis tool catalog](./docs/analysis-tools.md).

**Raw CDP is equivalent to granting the local bearer token full developer control of an attached tab.** Depending on the commands sent, it can execute JavaScript, read or modify page content, inspect cookies and storage, capture request or response bodies, intercept traffic, and control child targets. Do not expose the loopback service or token to another user or machine.

## Reference projects and specifications

- [OpenClaw Browser plugin](https://github.com/openclaw/openclaw/tree/3d707a9b963b91134d01b204638f87841a50787b/extensions/browser) — informed earlier v0.7 semantic actionability ideas (since superseded by the clean-room persistent CDP / AX diff / locator / JS REPL engine). OpenClaw is MIT-licensed, and is not bundled, forked, or required at runtime.
- [JSHookMCP](https://github.com/vmoranv/jshookmcp) — its public tool catalog was reviewed to identify useful analysis capabilities that could run without its browser, proxy, daemon, ADB, Frida, or native reverse-engineering services. The selected capabilities were independently reimplemented from public language and protocol specifications. JSHookMCP is AGPL-licensed; none of its source code is copied or bundled here.
- [Model Context Protocol TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) — provides the MCP server transport and tool registration API used by the local Agent bridge.
- [Chrome Extensions](https://developer.chrome.com/docs/extensions/) and the [Chrome DevTools Protocol](https://chromedevtools.github.io/devtools-protocol/) — define the public browser, Native Messaging, debugger, page, network, runtime, and profiler contracts used by the implementation.

The locally installed production ChatGPT Chrome extension was used only to understand externally observable capability boundaries. It was not treated as source code or a reusable implementation. Detailed provenance and clean-room boundaries are recorded in [docs/clean-room-browser-capabilities.md](./docs/clean-room-browser-capabilities.md) and [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).

## Requirements

- Node.js 18 or newer
- Google Chrome on macOS or Linux
- An MCP-compatible agent

Windows native-host installation is not implemented in the initial release.

## Install

For an Agent-executable checklist, MCP configuration, verification steps, upgrades, and recovery guidance, see [Install Chrome Agent Bridge for an Agent](./docs/agent-installation.md).

### Install the released extension ZIP

1. Download `chrome-agent-bridge-extension-vX.Y.Z.zip` from [GitHub Releases](https://github.com/escapeWu/chrome-agent-bridge/releases).
2. Extract the ZIP to a permanent local directory.
3. Open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**, and select the extracted directory.

The release manifest carries a public development key, so every unpacked release uses the stable extension ID `hkedmoboloodflgcaidimhddljdnndcd`. The ZIP is not directly installable: Chrome requires it to be extracted before **Load unpacked**.

### Install the local Agent bridge

```bash
git clone https://github.com/escapeWu/chrome-agent-bridge.git
cd chrome-agent-bridge
npm ci
npm run install-host
```

Reload the extension on `chrome://extensions`. The extension and native host reconnect automatically. For a custom development build with a different ID, pass `--extension-id ID` explicitly.

### Install the paired Agent Skill

Installing only the Extension ZIP and MCP server is incomplete for Agent use. Also install `skills/chrome-agent-control` so the Agent follows the required connection, tab-scoping, network-listening, Raw CDP, cleanup, and confirmation workflows.

The Codex plugin bundle installs the MCP registration and Skill together. When configuring `mcp/server.mjs` as a standalone MCP server, install the Skill separately. See the exact Agent checklist in [docs/agent-installation.md](./docs/agent-installation.md).

### Pairing token

Click the extension toolbar icon to open its local pairing window. The window shows a masked, long-lived authentication token with controls to reveal, copy, or renew it. Renew requires two clicks and invalidates the previous token immediately.

The token is generated by the native host and stored only in `~/.chrome-agent-bridge/auth.json` with user-only permissions. It is not stored in Chrome Sync, the extension package, Git, or GitHub Releases. Local agents discover it automatically. A separately configured local agent can receive the copied value through `CHROME_AGENT_BRIDGE_TOKEN`.

## Agent quick start

Agents can use this section as an installation and connection checklist:

1. Verify Node.js 18+ and Google Chrome are installed.
2. Run `npm ci` and `npm run install-host` in the repository root. The released extension ID is built in.
3. Ask the user to download and extract the Extension ZIP, then load its extracted directory from `chrome://extensions` with **Developer mode** enabled. This is the only required user-visible approval step.
4. Ask the user to reload **Chrome Agent Bridge** after source, manifest, or native-host installation changes.
5. Add `mcp/server.mjs` to the Agent's MCP configuration using an absolute filesystem path, or install this repository as a Codex plugin. Copy the ready-to-use configuration from [docs/agent-installation.md](./docs/agent-installation.md).
6. Install and enable the paired `chrome-agent-control` Skill. Do not treat MCP configuration alone as a complete Agent installation.
7. Call `browser_status`, then `browser_list_tabs`. Do not begin browser actions until the bridge reports connected.

For page interaction, prefer `browser_js_execute` with a persistent `scopeId` and `tabId` to batch multiple actions and finish with `await tab.ax.write()` in one call—taking advantage of stateful variables across turns, deferred page-load settling, and automatic incremental `~`/`+`/removed-range Accessibility Tree diffs. Inside the REPL, use `tab.ax.*` by default, `tab.locator(selector)` for repetitive structured DOM tasks, or `tab.ax.write("screenshot")` + `tab.cua.*` / `tab.cdp.call` when visual or coordinate precision is needed. Use `browser_ax_state` and `browser_ax_action` for quick one-shot inspection or actions, call `browser_js_reset` if a scope needs a clean worker, and always call `browser_end_turn` when finished to detach persistent turn debuggers, hide the cursor overlay, and finalize tab favicon badges. For tab monitoring, call `browser_watch_events` with the previous cursor and, when useful, a specific `tabId`. Start sanitized request monitoring before the intended UI action, page through `browser_network_poll`, and always finish with `browser_network_stop`. When Raw commands and a safe network summary are both required, attach Raw with `captureEvents=false` and pass its session ID to `browser_network_start` as `rawSessionId`; this shares one Chrome debugger attachment. Do not fall back to Resource Timing or page-level fetch/XHR hooks merely because the page's performance buffer is full.

Raw, network, and persistent turn-scoped page-control sessions hold their tab under an idle lease (default 5 minutes, configurable per Raw/network session with `leaseTtlMs`). Valid calls renew it, and in-flight commands or waiting long polls keep it. An expired, idle lease is taken over only when another request needs the tab, so a task that exits without detaching no longer blocks others indefinitely. A `debugger_target_busy` error names the current holder, its expiry, and a retry delay. `browser_debugger_sessions` lists holders, `browser_debugger_renew` extends a lease, and `browser_debugger_recover` releases a stuck attachment, guarded by `expectedSessionId` and, for a live lease, `confirmed=true`. When a task already holds a Raw or network lease on a tab, pass its `sessionId` as `debuggerSessionId` to `browser_js_execute`, `browser_ax_state`, or `browser_ax_action` to reuse that attachment seamlessly; they never borrow another task's attachment.

Never enter credentials, submit forms, purchase, publish, delete, send messages, or change permissions without the user's explicit approval. Password fields are not artificially blocked by `set_value` or `fill`, so explicit user confirmation is required before entering credentials; Raw CDP likewise has unrestricted tab access and may expose cookies, storage, credentials, and private page content.

## Connect an MCP agent

Use an absolute path when configuring a standalone MCP client:

```json
{
  "mcpServers": {
    "chrome-agent-bridge": {
      "command": "node",
      "args": ["/absolute/path/to/chrome-agent-bridge/mcp/server.mjs"]
    }
  }
}
```

The local Agent reads `~/.chrome-agent-bridge/auth.json` automatically. Set `CHROME_AGENT_BRIDGE_TOKEN` only when configuring a separate local process with a token copied from the extension popup.

### URL (Streamable HTTP) transport

`mcp/server.mjs` is the local stdio entry. `mcp/http-server.mjs` exposes the identical tool surface over Streamable HTTP so a client that cannot spawn a local process (another machine, a container, a hosted client) can connect with a URL instead.

Start it with:

```bash
npm run start:http
```

| Variable | Default | Purpose |
| --- | --- | --- |
| `CHROME_AGENT_BRIDGE_MCP_HOST` | `127.0.0.1` | Bind address(es), comma separated; `0.0.0.0` or `::` binds all |
| `CHROME_AGENT_BRIDGE_MCP_PORT` | `43118` | Bind port |
| `CHROME_AGENT_BRIDGE_MCP_PATH` | `/mcp` | Endpoint path |
| `CHROME_AGENT_BRIDGE_MCP_TOKEN` | unset | Optional fixed token that replaces the shared one (see below) |

Every MCP request must send `Authorization: Bearer <token>`; `/health` is the only unauthenticated endpoint.

**One token.** By default the URL entry accepts exactly the bridge token shown in the extension popup (`auth.json`), and uses the same one for its own call to the native host. It reads the file on every request, so **Renew** in the popup takes effect at once for MCP clients and the internal leg alike, with no restart and no second copy to keep in sync. Clients holding the previous token get `401` and must be given the new one. Setting `CHROME_AGENT_BRIDGE_MCP_TOKEN` pins a separate client-facing token instead; it does not follow Renew. The URL entry is stateless and serves one fresh server per request. Multiple addresses share one port:

```bash
CHROME_AGENT_BRIDGE_MCP_HOST=127.0.0.1,192.0.2.10 npm run start:http
```

Call a tool from the shell without an MCP client:

```bash
export CHROME_AGENT_BRIDGE_MCP_URL=http://127.0.0.1:43118/mcp
export CHROME_AGENT_BRIDGE_MCP_TOKEN=cab_...
npm run mcp:call -- browser_status
npm run mcp:call -- browser_list_tabs
npm run mcp:call -- tools/list
```

#### Run as a systemd user service

```bash
npm run install-mcp-http -- --host 127.0.0.1,192.0.2.10 --port 43118
```

The installer writes the listen address to a private `~/.chrome-agent-bridge/mcp-http.env` (mode 0600) and, unlike earlier versions, no token (pass `--token` only to pin a separate one), generates `~/.config/systemd/user/chrome-agent-bridge-mcp.service` with `Restart=always`, enables it, and turns on linger so it starts at boot. Preview without writing with `--dry-run`. Remove it with `npm run uninstall-mcp-http` (add `--purge` to also delete the env file). The token is never written into this repository.

Client configuration:

```json
{
  "mcpServers": {
    "chrome-agent-bridge": {
      "transport": "streamable-http",
      "url": "http://192.0.2.10:43118/mcp",
      "headers": { "Authorization": "Bearer cab_..." }
    }
  }
}
```

When binding a non-loopback address, the token is the only access control; restrict the address to a trusted network and rotate the token from the extension popup if it leaks.

### Multiple browsers

One MCP entry can drive several Chrome profiles or `--user-data-dir` instances on the same machine. Each browser registers itself as `~/.chrome-agent-bridge/instances/<instanceId>.json` when its extension connects. The ID is generated once per profile and stored in `chrome.storage.local`; the display name defaults to `Chrome-xxxx` and can be edited in the extension popup.

```text
browser_list_instances        → [{ instanceId: "inst_3f9a…", label: "Work", reachable, tabCount }, …]
browser_list_tabs  { browser: "Work" }
browser_ax_state   { browser: "inst_3f9a…", tabId }
browser_js_execute { browser: "inst_3f9a…", tabId, script: "await tab.ax.write()" }
browser_cdp_attach { browser: "Work", tabId }  → sessionId "inst_3f9a…~raw_…"
browser_cdp_send   { sessionId, … }            → no browser needed; the session names it
```

A browser is chosen in this order: the tool's `browser` argument (instance ID or label), the instance in a prefixed `sessionId`, `CHROME_AGENT_BRIDGE_INSTANCE`, then the only connected browser. With several browsers and no selector the call fails with `browser_ambiguous` instead of guessing, so an action never lands in the wrong signed-in account. With one browser nothing needs to be configured.

To add a Chrome started with its own `--user-data-dir`, install the native host manifest there too (repeat the flag for each directory), then load the extension in that Chrome:

```bash
npm run install-host -- --user-data-dir ~/chrome-work --user-data-dir ~/chrome-test
npm run uninstall-host -- --user-data-dir ~/chrome-work
```

Several profiles inside one Chrome share a manifest and need no extra flag. Hosts use ephemeral ports by default. For predictable ports, give each host a range (`CHROME_AGENT_BRIDGE_PORT_RANGE=42360-42379` or `"portRange": [42360, 42379]` in `network.json`); each host takes the first free port. A copied profile directory carries the same ID; the second browser detects the clash and generates a new identity.

For a browser on another machine, run `npm run start:http` there: one URL then reaches every browser on that machine through the same `browser` argument. Without it, a remote client sees a single endpoint (see below).

### Launching Chrome profiles (macOS & Linux)

Even when no Chrome window is open, the MCP server can discover installed Chrome profiles from Chrome's `Local State` (default macOS/Linux user-data-dir plus any `--user-data-dir` registered via `install-host` or `~/.chrome-agent-bridge/profiles.json`) and launch a specific profile on demand:

```text
browser_list_profiles                                → [{ profileDirectory: "Default", name, hasBridgeExtension, running, instanceId, label }, …]
browser_launch_profile { profile: "Profile 1" }      → launches Chrome with --profile-directory and waits for extension connection
browser_launch_profile { profile: "Work", url: "…" } → idempotent if already running; opens tab when url is provided
```

Set `CHROME_AGENT_BRIDGE_CHROME_BIN` (or `chromeBinary` in `~/.chrome-agent-bridge/profiles.json`) to override Chrome/Chromium binary detection. On Linux, launching Chrome requires a GUI display (`DISPLAY` or `WAYLAND_DISPLAY`).

### MCP tool groups

Tools are organized into 6 functional groups so clients can expose only the capability surface they need (default: `all`):

- `browser`: everyday browser control, tabs, page interaction, and profile/instance lifecycle (15 tools)
- `network`: sanitized network monitoring plus Raw CDP response-body, HAR, auth, and interception tools (8 tools)
- `cdp-debug`: Raw CDP transport, debugger leases, breakpoints, stepping, and blackboxing (26 tools)
- `js-reverse`: script collection, Webpack enumeration, source maps, JS deobfuscation, AST transforms, and crypto/security analysis (27 tools)
- `proto-wasm`: local binary, Protobuf, HTTP/2, gRPC, protocol inference, and WASM analysis (19 tools)
- `perf`: performance metrics, coverage, heap snapshots, traces, CPU/heap profilers, and console exceptions (7 tools)

Aliases: `all` (`*`), `basic` (`ordinary` → `browser`), `reverse` (`network,cdp-debug,js-reverse,proto-wasm`).

Configure via environment variable, stdio CLI flag, or per-request HTTP query:

```bash
CHROME_AGENT_BRIDGE_TOOL_GROUPS=browser,network npm start
node mcp/server.mjs --groups browser
# URL MCP per-request override:
# POST http://127.0.0.1:43118/mcp?groups=browser
```

### Optional LAN access

The native host binds `127.0.0.1` by default. An operator can additionally bind one or more explicit local addresses so a client on another machine (or a container/host pair) can reach the same authenticated RPC endpoint. The bearer token is still required for every request.

Configure bind addresses with any of these mechanisms:

1. A `network.json` file in the bridge directory (no reinstall required):

```json
{ "bindHosts": ["127.0.0.1", "192.0.2.10"] }
```

2. The installer, which bakes the value into the private launcher:

```bash
npm run install-host -- --bind-hosts 127.0.0.1,192.0.2.10
```

3. `CHROME_AGENT_BRIDGE_BIND_HOSTS` in the host process environment (highest priority).

Every bind address shares one port. The native host records the reachable set in `runtime.json` as `hosts`, keeping `host` as the loopback address when available. Binding `0.0.0.0` or `::` is expanded to the machine's concrete addresses.

By default the port is ephemeral and changes on every host restart. Set a fixed port so a client on another machine can reach the bridge without copying `runtime.json`:

```json
{ "bindHosts": ["127.0.0.1", "192.0.2.10"], "port": 42359 }
```

`CHROME_AGENT_BRIDGE_PORT` overrides the file. `npm run install-host -- --bind-hosts 127.0.0.1,192.0.2.10` bakes only the hosts into the launcher; add the port to `network.json` or the launcher environment.

A client selects a non-loopback address with `CHROME_AGENT_BRIDGE_CONNECT_HOST`. The client trusts an address only when the native host declared it in `runtime.json`; a hand-edited runtime file cannot silently redirect a client, and any address carrying a scheme, path, port, or credentials is rejected.

A client with no `runtime.json` at all can pin the endpoint explicitly. This requires all three values, so nothing is guessed:

```bash
export CHROME_AGENT_BRIDGE_CONNECT_HOST=192.0.2.10
export CHROME_AGENT_BRIDGE_PORT=42359
export CHROME_AGENT_BRIDGE_TOKEN=cab_...   # from the extension popup
```

Security note: binding a non-loopback address makes the full browser-control RPC reachable on that interface. Raw CDP can read cookies, storage, request and response bodies, and credentials for the attached tab. Restrict the address to a trusted LAN or tunnel, keep the token private, and prefer a firewall or SSH tunnel over a public or untrusted network.

The repository is also a Codex plugin: `.codex-plugin/plugin.json` registers the MCP server and the `chrome-agent-control` skill.

**Standalone MCP clients must install the paired Skill separately.** The Extension ZIP contains only the Chrome extension, and an MCP configuration exposes tools without teaching the Agent the required workflow. Follow [Install Chrome Agent Bridge for an Agent](./docs/agent-installation.md).

## Optional time zone override

The extension popup has an optional **Time zone override** (off by default; an agent cannot enable it). When on, a main-world script runs at `document_start` on every `http(s)` page and frame, and `Date` getters/formatters and `Intl.DateTimeFormat` report the chosen zone (UTC, US, Europe, and Asia-Pacific zones, with daylight saving). Reload open tabs to apply a change.

It is a JavaScript-level override only. It does not change the operating system or Chrome profile time zone, language, cookies, or IP address; `Date` setters and the local-time `Date` constructor, and Web Workers, keep using the system zone. To change the real zone of a whole Chrome instance, start it with the `TZ` environment variable instead.

## Tools

The server exposes 102 tools: 25 browser primitives and 77 analysis tools grouped across the six functional tool groups. The full names, prerequisites, exclusions, and recommended call chains for analysis tools are in [docs/analysis-tools.md](./docs/analysis-tools.md).

Browser primitives:

- `browser_status`
- `browser_list_instances`
- `browser_list_profiles`
- `browser_launch_profile`
- `browser_list_tabs`
- `browser_open_tab`
- `browser_activate_tab`
- `browser_close_tab`
- `browser_navigate`
- `browser_js_execute`
- `browser_js_reset`
- `browser_ax_state`
- `browser_ax_action`
- `browser_end_turn`
- `browser_watch_events`
- `browser_network_start`
- `browser_network_poll`
- `browser_network_stop`
- `browser_cdp_attach`
- `browser_cdp_send`
- `browser_cdp_events`
- `browser_cdp_detach`
- `browser_debugger_sessions`
- `browser_debugger_renew`
- `browser_debugger_recover`

Prefer `browser_js_execute` to batch multi-step interactions and `await tab.ax.write()` captures in one turn, use `browser_ax_state` / `browser_ax_action` for quick one-shot inspection or actions, and call `browser_end_turn` when finished. The legacy DOM page-control tools (`browser_snapshot`, `browser_screenshot`, `browser_act`, `browser_click`, `browser_fill`) are deprecated and removed.

Analysis groups:

- Local JavaScript inspection, deobfuscation, AST transforms, and bounded crypto test vectors
- Local binary, Protobuf, HTTP/2, gRPC, protocol inference, and WASM inspection
- Raw-backed script collection, source maps, debugger, coverage, CPU/heap profiling, tracing, exceptions, and explicitly sensitive deep-network inspection

Local analysis does not require Chrome. Raw-backed analysis starts from `browser_cdp_attach({captureEvents:true})` and must end with `browser_cdp_detach`; detaching also clears that session's MCP-side analysis cache.

## Security model

- Native Messaging only accepts the extension ID placed in the installed host manifest.
- The installer generates a private launcher containing absolute Node.js and host paths, so Chrome does not depend on the terminal's `PATH`.
- The native host binds `127.0.0.1` by default and optionally an explicit operator-configured address list, and requires a long-lived random bearer token for every RPC request. A non-loopback bind is never implicit.
- The token is stored in `~/.chrome-agent-bridge/auth.json` with user-only permissions. It has no automatic expiry and remains valid until the user selects **Renew** in the extension popup.
- Runtime connection data is stored separately in `~/.chrome-agent-bridge/runtime.json`; it does not contain the token. It records the reachable `hosts` list so a client can only target an operator-declared address.
- Renewing the token atomically replaces the local credential and immediately rejects the previous token.
- The extension manifest requests `offscreen` and declares `sandbox: { pages: ["js-kernel.html"] }` so `browser_js_execute` evaluates scripts inside an opaque-origin sandboxed Web Worker isolated from extension APIs and page DOM; `cookies` and `history` permissions remain absent.
- Password inputs are no longer artificially blocked by `set_value` or `fill`; Agents must require explicit user confirmation before entering credentials, submitting forms, purchasing, publishing, deleting, sending messages, or changing permissions.
- Browser-internal URLs cannot be inspected or scripted.
- Persistent turn-scoped CDP attachments enable focus emulation and OOPIF auto-attach while a turn is active, coexist with Raw/network leases, and detach automatically on `browser_end_turn`, `browser_js_reset`, or idle TTL expiry. The visual cursor overlay mounts on demand inside a Closed Shadow DOM (`pointer-events: none`, skipped on background/minimized tabs and print media) and hides on `browser_end_turn`.
- The default high-level tools do not read browser cookies, saved passwords, local storage, or session storage unless explicitly scripted via page evaluation or Raw CDP. Raw CDP can access any data exposed by Chrome's CDP implementation.
- Network monitoring uses Chrome's user-visible `debugger` permission and attaches only to the selected tab for the lifetime of a network session.
- Network events contain lifecycle metadata only. Userinfo, URL fragments, headers, request bodies, response bodies, security details, and raw CDP request IDs are not returned. Query strings are removed by default and preserved only with explicit `urlMode="full"` because they may contain tokens or signatures.
- Network sessions have bounded event and byte buffers, monotonically increasing cursors, tab isolation, and explicit stop/detach behavior.
- Raw CDP accepts any method and JSON params and returns original results and events, including sensitive fields. Per-session event storage is caller-bounded up to 64 MiB and 1,000 events; individual events and poll pages are capped at 2.5 MB, and command results at 3 MB, below the 4 MiB Native Messaging envelope.
- Set `captureEvents=false` when Raw is needed for commands but original events are not required. A sanitized network session can reuse that Raw attachment through `rawSessionId`; stopping the projection leaves Raw attached, while detaching Raw terminates its active projection.
- Raw-backed analysis retains bounded scripts, debugger values, and request metadata only in the MCP process for the attached session. `browser_cdp_detach` clears that in-memory state. Trace, heap, and confirmed HAR exports are private local artifacts under `~/.chrome-agent-bridge/artifacts/` and remain until removed.
- `network_export_har` and `network_extract_auth` require explicit `confirmed=true`. The latter returns live secrets; never include them in logs, commits, or normal Agent summaries.
- Agents should require user confirmation before submitting, purchasing, publishing, deleting, sending, or changing permissions.

The clean-room capability analysis and migration boundaries are documented in [docs/clean-room-browser-capabilities.md](./docs/clean-room-browser-capabilities.md).

This is an early developer release. Review the requested tab and action before allowing an agent to operate a signed-in site.

## Development

```bash
npm test
npm run check
npm run build:extension
```

Validate the Codex plugin and Skill with the corresponding Codex creator validators before publishing changes.

### Releasing

Releases are built and published by GitHub Actions; nothing is built locally.

1. Open **Actions → Release extension ZIP → Run workflow**, keep branch `main`, and set `bump` to `patch`, `minor`, `major`, or an explicit `X.Y.Z`.
2. The run tests the code, updates the version in `package.json`, `package-lock.json`, `extension/manifest.json`, and `.codex-plugin/plugin.json`, commits `Release vX.Y.Z` to `main`, tags it, builds the allowlisted Extension ZIP, and attaches it with `SHA256SUMS.txt` to a new GitHub Release.

Source code reads its version from `package.json` (`lib/version.mjs`), so those four files are the only places a version lives. Locally, `node scripts/bump-version.mjs <patch|minor|major|X.Y.Z>` makes the same edits. Pushing a `vX.Y.Z` tag whose versions already match, or running the workflow with `tag` set to an existing tag, also publishes that tag.

The bump run pushes straight to `main`; if branch protection later requires pull requests, allow `github-actions[bot]` to bypass it or the push step will fail.

## Uninstall the native host

```bash
npm run uninstall-host
```

Then remove the unpacked extension from `chrome://extensions`.

## License

MIT. See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for third-party attributions.
