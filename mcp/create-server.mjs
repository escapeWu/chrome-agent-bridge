import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { VERSION } from "../lib/version.mjs";
import { BridgeOfflineError, callBridge, callInstance, listBrowserInstances } from "../lib/bridge-client.mjs";
import { launchChromeProfile, listChromeProfiles } from "../lib/profile-launcher.mjs";
import { groupForTool, resolveToolGroups } from "../lib/tool-groups.mjs";
import { clearCdpAnalysisSession, registerCdpAnalysisTools } from "./register-cdp-analysis-tools.mjs";
import { registerLocalAnalysisTools } from "./register-local-analysis-tools.mjs";

/**
 * Build a fully registered Chrome Agent Bridge MCP server.
 *
 * The stdio entry (`server.mjs`) and the URL entry (`http-server.mjs`) share this
 * factory so both transports expose exactly the same tool surface.
 */
/** Tools that address a browser directly rather than through a prefixed session ID. */
const BROWSER_BOUND_TOOLS = new Set([
  "browser_status",
  "browser_list_tabs",
  "browser_open_tab",
  "browser_activate_tab",
  "browser_close_tab",
  "browser_navigate",
  "browser_snapshot",
  "browser_screenshot",
  "browser_act",
  "browser_click",
  "browser_fill",
  "browser_watch_events",
  "browser_network_start",
  "browser_cdp_attach",
  "browser_debugger_sessions",
  "browser_debugger_recover",
]);

const browserSelector = z
  .string()
  .min(1)
  .max(100)
  .optional()
  .describe(
    "Which connected Chrome to use: an instanceId or label from browser_list_instances. Required when more than one browser is connected; session-based tools infer it from their sessionId.",
  );

export function createBridgeServer(options = {}) {
  const enabledGroups = resolveToolGroups(options.toolGroups ?? process.env.CHROME_AGENT_BRIDGE_TOOL_GROUPS);
  const server = new McpServer({
    name: "chrome-agent-bridge",
    version: VERSION,
  });

  function asText(value) {
    return {
      content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
      structuredContent: value,
    };
  }

  function asError(error) {
    const code = error?.code || (error instanceof BridgeOfflineError ? "bridge_offline" : "bridge_error");
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            error: {
              code,
              message: error instanceof Error ? error.message : String(error),
              ...(Array.isArray(error?.instances) ? { instances: error.instances } : {}),
              ...(Array.isArray(error?.profiles) ? { profiles: error.profiles } : {}),
              ...(error?.details && typeof error.details === "object" ? { details: error.details } : {}),
              recovery:
                code === "browser_ambiguous" || code === "browser_not_found"
                  ? "Call browser_list_instances, then retry with the browser parameter set to an instanceId or label."
                  : code === "profile_ambiguous" || code === "profile_not_found"
                  ? "Call browser_list_profiles, then retry browser_launch_profile with a unique profileDirectory, instanceId, or userDataDir."
                  : code === "chrome_not_found"
                  ? "Install Google Chrome/Chromium or set CHROME_AGENT_BRIDGE_CHROME_BIN to the executable path."
                  : code === "display_unavailable"
                  ? "Start an X11/Wayland desktop session or Xvfb and set DISPLAY or WAYLAND_DISPLAY before launching Chrome on Linux."
                  : code === "debugger_target_busy"
                  ? "Another session holds this tab; details.occupant says who. If it is yours, pass its session ID. Otherwise retry after details.retryAfterMs: an idle, expired lease is taken over automatically. Use browser_debugger_recover only with user approval."
                  : code === "debugger_session_mismatch"
                  ? "Pass the session ID that currently holds the tab (see details.occupant), or omit debuggerSessionId when this task holds none."
                  : code === "snapshot_id_required" || code === "stale_ref"
                  ? "Take a fresh browser_snapshot and pass its snapshotId with the ref."
                  : code === "bridge_offline"
                  ? "Ensure the unpacked extension and native host are installed, reload the extension, then retry."
                  : code === "unauthorized"
                    ? "Reload the local token or renew it from the extension popup, then retry."
                    : "Inspect current browser state before retrying.",
            },
          }, null, 2),
        },
      ],
    };
  }

  function tool(name, config, handler) {
    const group = groupForTool(name);
    if (!group) {
      throw new Error(`Tool "${name}" is not assigned to any tool group in lib/tool-groups.mjs`);
    }
    if (!enabledGroups.has(group)) return;
    const registered = BROWSER_BOUND_TOOLS.has(name)
      ? { ...config, inputSchema: { ...config.inputSchema, browser: browserSelector } }
      : config;
    server.registerTool(name, registered, async (input) => {
      try {
        return await handler(input);
      } catch (error) {
        return asError(error);
      }
    });
  }

  tool(
    "browser_status",
    {
      title: "Browser status",
      description: "Check whether the Chrome extension and native host are connected.",
      inputSchema: {},
    },
    async (input) => {
      const route = {};
      const status = await callBridge("browser.status", input, { route });
      return asText({ ...status, ...(route.instanceId ? { browser: route } : {}) });
    },
  );

  tool(
    "browser_list_instances",
    {
      title: "List connected browsers",
      description:
        "List every Chrome (profile or user-data-dir) connected to this machine's bridge, with its instanceId, label, reachability, and tab count. Call this first when more than one browser may be connected, then pass instanceId or label as `browser` to browser tools.",
      inputSchema: {},
    },
    async () => {
      const instances = await listBrowserInstances();
      const rows = await Promise.all(
        instances.map(async (instance) => {
          const base = {
            instanceId: instance.instanceId,
            label: instance.label,
            pid: instance.pid,
            startedAt: instance.startedAt,
            ...(instance.legacy ? { legacy: true } : {}),
          };
          try {
            const [status, tabs] = await Promise.all([
              callInstance(instance, "browser.status", {}, { timeoutMs: 3_000 }),
              callInstance(instance, "tabs.list", {}, { timeoutMs: 3_000 }),
            ]);
            return { ...base, reachable: true, extensionVersion: status.extensionVersion, tabCount: tabs.length };
          } catch (error) {
            return { ...base, reachable: false, error: { code: error?.code || "bridge_error", message: error.message } };
          }
        }),
      );
      return asText({ instances: rows });
    },
  );

  tool(
    "browser_list_profiles",
    {
      title: "List Chrome profiles",
      description:
        "List all discovered Chrome profiles on this machine (including offline profiles when no Chrome is open), with profileDirectory, display name, bridge extension status, running state, and bound instanceId/label. Call this before browser_launch_profile.",
      inputSchema: {
        userDataDir: z
          .string()
          .min(1)
          .max(1_000)
          .optional()
          .describe("Optional Chrome user-data-dir path filter."),
      },
    },
    async (input) => {
      const profiles = await listChromeProfiles();
      const targetDir = input.userDataDir ? path.resolve(input.userDataDir) : null;
      const filtered = targetDir
        ? profiles.filter((item) => path.resolve(item.userDataDir) === targetDir)
        : profiles;
      return asText({ profiles: filtered });
    },
  );

  tool(
    "browser_launch_profile",
    {
      title: "Launch Chrome profile",
      description:
        "Launch a Chrome profile on macOS or Linux (even when no Chrome instance is currently running) and optionally wait for its Chrome Agent Bridge extension to connect. Pass a profileDirectory (such as 'Default' or 'Profile 1'), Chrome profile name, bridge label, or instanceId from browser_list_profiles.",
      inputSchema: {
        profile: z
          .string()
          .min(1)
          .max(200)
          .describe("Target profile selector: profileDirectory, Chrome display name, bridge label, instanceId, or account email."),
        userDataDir: z
          .string()
          .min(1)
          .max(1_000)
          .optional()
          .describe("Optional Chrome user-data-dir when disambiguating across multiple user data directories."),
        url: z
          .string()
          .url()
          .or(z.literal("about:blank"))
          .optional()
          .describe("Optional initial URL to open in the launched profile."),
        waitForConnection: z
          .boolean()
          .optional()
          .default(true)
          .describe("Wait for the profile's Chrome Agent Bridge extension to connect and register."),
        timeoutMs: z
          .number()
          .int()
          .min(500)
          .max(60_000)
          .optional()
          .default(15_000)
          .describe("Maximum time in milliseconds to wait for bridge connection."),
      },
    },
    async (input) => asText(await launchChromeProfile(input)),
  );

  tool(
    "browser_list_tabs",
    {
      title: "List Chrome tabs",
      description: "List current scriptable Chrome tabs. Use before selecting a tab ID.",
      inputSchema: {},
    },
    async (input) => {
      const route = {};
      const tabs = await callBridge("tabs.list", input, { route });
      return asText({ ...(route.instanceId ? { browser: route } : {}), tabs });
    },
  );

  tool(
    "browser_open_tab",
    {
      title: "Open Chrome tab",
      description: "Open an HTTP, HTTPS, file, or about:blank URL in Chrome.",
      inputSchema: {
        url: z.string().url().or(z.literal("about:blank")),
        active: z.boolean().optional().default(true),
      },
    },
    async (input) => asText(await callBridge("tabs.create", input)),
  );

  tool(
    "browser_activate_tab",
    {
      title: "Activate Chrome tab",
      description: "Activate a Chrome tab and focus its window.",
      inputSchema: { tabId: z.number().int().nonnegative() },
    },
    async (input) => asText(await callBridge("tabs.activate", input)),
  );

  tool(
    "browser_close_tab",
    {
      title: "Close bridge-created Chrome tab",
      description: "Close a tab only when it was created by Chrome Agent Bridge in the current extension session.",
      inputSchema: { tabId: z.number().int().nonnegative() },
    },
    async (input) => asText(await callBridge("tabs.close", input)),
  );

  tool(
    "browser_navigate",
    {
      title: "Navigate Chrome tab",
      description: "Navigate an existing tab to an HTTP, HTTPS, file, or about:blank URL.",
      inputSchema: {
        tabId: z.number().int().nonnegative(),
        url: z.string().url().or(z.literal("about:blank")),
      },
    },
    async (input) => asText(await callBridge("tabs.navigate", input)),
  );

  tool(
    "browser_snapshot",
    {
      title: "Snapshot page",
      description:
        "Read visible page text plus semantic interactive elements with short-lived refs. Use a ref with browser_act, then take a fresh snapshot after every action.",
      inputSchema: {
        tabId: z.number().int().nonnegative(),
        maxChars: z.number().int().min(1_000).max(50_000).optional().default(30_000),
      },
    },
    async (input) => asText(await callBridge("page.snapshot", input)),
  );

  tool(
    "browser_screenshot",
    {
      title: "Screenshot page",
      description: "Capture the visible viewport of a Chrome tab. This activates the tab.",
      inputSchema: { tabId: z.number().int().nonnegative() },
    },
    async (input) => {
      const result = await callBridge("page.screenshot", input);
      const match = /^data:image\/png;base64,(.+)$/.exec(result.dataUrl || "");
      if (!match) throw new Error("Extension returned an invalid PNG screenshot");
      return {
        content: [
          { type: "text", text: `Captured Chrome tab ${result.tabId}.` },
          { type: "image", data: match[1], mimeType: "image/png" },
        ],
      };
    },
  );

  tool(
    "browser_act",
    {
      title: "Act on page element",
      description:
        "Perform one atomic high-level action. Prefer a ref plus snapshotId from the latest browser_snapshot. Clicks run a complete CDP mouse sequence inside one request; press supports common navigation keys; select is for native <select> controls.",
      inputSchema: {
        tabId: z.number().int().nonnegative(),
        kind: z.enum(["click", "fill", "press", "select"]),
        ref: z.string().regex(/^e\d+$/).optional().describe("Short-lived ref from the latest browser_snapshot on the same tab."),
        snapshotId: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe("Required with ref: the snapshotId returned by the browser_snapshot that produced the ref."),
        selector: z.string().min(1).max(2_000).optional().describe("Compatibility fallback when no snapshot ref is available."),
        value: z.string().max(100_000).optional().describe("Required for fill; accepted as one value for select."),
        values: z.array(z.string().max(1_000)).min(1).max(100).optional().describe("Values or labels for native select."),
        key: z.string().min(1).max(40).optional().describe("Required for press, for example ArrowDown, Enter, Escape, Tab, or a single character."),
        debuggerSessionId: z
          .string()
          .min(20)
          .max(120)
          .optional()
          .describe("Raw or network session ID this task holds on the tab. Required when the tab has a live debugger lease; omit otherwise."),
        confirmed: z
          .boolean()
          .optional()
          .default(false)
          .describe("Set true only after explicit user confirmation for a potentially submitting click."),
      },
    },
    async (input) => asText(await callBridge("page.act", input)),
  );

  tool(
    "browser_click",
    {
      title: "Click page element",
      description: "Compatibility selector-based click. New workflows should use browser_snapshot refs with browser_act.",
      inputSchema: {
        tabId: z.number().int().nonnegative(),
        selector: z.string().min(1).max(2_000),
        debuggerSessionId: z
          .string()
          .min(20)
          .max(120)
          .optional()
          .describe("Raw or network session ID this task holds on the tab. Required when the tab has a live debugger lease; omit otherwise."),
        confirmed: z
          .boolean()
          .optional()
          .default(false)
          .describe("Set true only after the user explicitly confirms a potentially submitting click."),
      },
    },
    async (input) => asText(await callBridge("page.click", input)),
  );

  tool(
    "browser_fill",
    {
      title: "Fill page field",
      description: "Compatibility selector-based fill. New workflows should use browser_snapshot refs with browser_act.",
      inputSchema: {
        tabId: z.number().int().nonnegative(),
        selector: z.string().min(1).max(2_000),
        value: z.string().max(100_000),
        debuggerSessionId: z
          .string()
          .min(20)
          .max(120)
          .optional()
          .describe("Raw or network session ID this task holds on the tab. Required when the tab has a live debugger lease; omit otherwise."),
      },
    },
    async (input) => asText(await callBridge("page.fill", input)),
  );

  tool(
    "browser_watch_events",
    {
      title: "Watch Chrome tab events",
      description: "Long-poll tab created, updated, removed, and activated events after a cursor.",
      inputSchema: {
        afterSequence: z.number().int().nonnegative().optional().default(0),
        tabId: z.number().int().nonnegative().optional().describe("Return only events for this tab."),
        timeoutMs: z.number().int().min(0).max(25_000).optional().default(10_000),
      },
    },
    async (input) => asText(await callBridge("events.poll", input, { timeoutMs: input.timeoutMs + 5_000 })),
  );

  const networkSessionId = z.string().min(20).max(120);
  const rawSessionId = z.string().min(20).max(120);
  const networkResourceType = z.enum([
    "document",
    "stylesheet",
    "image",
    "media",
    "font",
    "script",
    "xhr",
    "fetch",
    "websocket",
    "other",
  ]);

  tool(
    "browser_network_start",
    {
      title: "Start network monitoring",
      description:
        "Start a tab-scoped, metadata-only Chrome network monitor. Pass rawSessionId to reuse that Raw CDP attachment instead of attaching a second debugger. Headers and bodies are never returned. Without rawSessionId the monitor holds the tab under an idle lease; always stop it.",
      inputSchema: {
        tabId: z.number().int().nonnegative(),
        rawSessionId: rawSessionId.optional(),
        urlMode: z.enum(["origin_path", "full"]).optional().default("origin_path"),
        resourceTypes: z.array(networkResourceType).max(10).optional().default([]),
        urlIncludes: z.array(z.string().max(200)).max(20).optional().default([]),
        maxEvents: z.number().int().min(1).max(1_000).optional().default(500),
        maxBytes: z.number().int().min(65_536).max(4_000_000).optional().default(1_000_000),
        leaseTtlMs: z
          .number()
          .int()
          .min(30_000)
          .max(3_600_000)
          .optional()
          .describe("Idle period after which another task may take over the attachment (default 300000). Any valid call renews it."),
        ownerLabel: z.string().max(64).optional().describe("Diagnostic label shown to other tasks that find the tab busy; not an identity."),
      },
    },
    async (input) => asText(await callBridge("network.start", input)),
  );

  tool(
    "browser_network_poll",
    {
      title: "Poll network events",
      description:
        "Read sanitized request, response, completion, failure, and WebSocket lifecycle metadata after a cursor. Completion and failure events include method, status when known, and durationMs.",
      inputSchema: {
        sessionId: networkSessionId,
        afterCursor: z.number().int().nonnegative().optional().default(0),
        limit: z.number().int().min(1).max(200).optional().default(100),
        timeoutMs: z.number().int().min(0).max(25_000).optional().default(10_000),
      },
    },
    async (input) => asText(
      await callBridge("network.poll", input, { timeoutMs: input.timeoutMs + 5_000 }),
    ),
  );

  tool(
    "browser_network_stop",
    {
      title: "Stop network monitoring",
      description: "Stop a network monitor and release its resources. It detaches Chrome only when the monitor owns the attachment; a reused Raw session remains attached.",
      inputSchema: { sessionId: networkSessionId },
    },
    async (input) => asText(await callBridge("network.stop", input)),
  );

  tool(
    "browser_cdp_attach",
    {
      title: "Attach Raw CDP",
      description:
        "Attach an unrestricted Chrome DevTools Protocol session to one tab. Set captureEvents=false when only commands plus a sanitized network projection are needed; captured Raw events may expose credentials and private data. The session holds the tab under an idle lease that any valid call renews; always detach. If the tab is busy, the error names the holder.",
      inputSchema: {
        tabId: z.number().int().nonnegative(),
        captureEvents: z.boolean().optional().default(true),
        maxEvents: z.number().int().min(1).max(1_000).optional().default(500),
        maxBytes: z.number().int().min(65_536).max(64 * 1024 * 1024).optional().default(1_000_000),
        leaseTtlMs: z
          .number()
          .int()
          .min(30_000)
          .max(3_600_000)
          .optional()
          .describe("Idle period after which another task may take over the attachment (default 300000). Any valid call renews it."),
        ownerLabel: z.string().max(64).optional().describe("Diagnostic label shown to other tasks that find the tab busy; not an identity."),
      },
    },
    async (input) => {
      const result = await callBridge("raw.attach", input);
      if (result?.reclaimed?.sessionId) clearCdpAnalysisSession(result.reclaimed.sessionId);
      return asText(result);
    },
  );

  tool(
    "browser_cdp_send",
    {
      title: "Send Raw CDP command",
      description:
        "Send any CDP method and JSON params without a method allowlist or response sanitization. Use targetSessionId for a child target previously attached within this Raw CDP session.",
      inputSchema: {
        sessionId: rawSessionId,
        method: z.string().min(1).max(200),
        params: z.record(z.unknown()).optional().default({}),
        targetSessionId: z.string().min(1).max(200).optional(),
      },
    },
    async (input) => asText(await callBridge("raw.send", input)),
  );

  tool(
    "browser_cdp_events",
    {
      title: "Poll Raw CDP events",
      description:
        "Read original CDP event methods, source targets, and params without field sanitization. Results may contain secrets or private browsing data.",
      inputSchema: {
        sessionId: rawSessionId,
        afterCursor: z.number().int().nonnegative().optional().default(0),
        limit: z.number().int().min(1).max(200).optional().default(100),
        timeoutMs: z.number().int().min(0).max(25_000).optional().default(10_000),
      },
    },
    async (input) => asText(
      await callBridge("raw.poll", input, { timeoutMs: input.timeoutMs + 5_000 }),
    ),
  );

  tool(
    "browser_cdp_detach",
    {
      title: "Detach Raw CDP",
      description: "Detach an unrestricted CDP session from its tab and release child-target routing state.",
      inputSchema: { sessionId: rawSessionId },
    },
    async (input) => {
      try {
        return asText(await callBridge("raw.detach", input));
      } finally {
        clearCdpAnalysisSession(input.sessionId);
      }
    },
  );

  tool(
    "browser_debugger_sessions",
    {
      title: "List debugger sessions",
      description:
        "List the Raw CDP and network sessions holding tab debugger attachments in one browser, with owner label, lease expiry, in-flight commands, and network projections. Read-only; it does not renew any lease.",
      inputSchema: { tabId: z.number().int().nonnegative().optional().describe("Limit to one tab.") },
    },
    async (input) => asText(await callBridge("debugger.sessions", input)),
  );

  tool(
    "browser_debugger_renew",
    {
      title: "Renew debugger lease",
      description:
        "Renew the idle lease of a Raw CDP or network session this task holds, optionally changing its length. Use during long pauses between calls.",
      inputSchema: {
        sessionId: rawSessionId,
        leaseTtlMs: z.number().int().min(30_000).max(3_600_000).optional(),
      },
    },
    async (input) => asText(await callBridge("debugger.renew", input)),
  );

  tool(
    "browser_debugger_recover",
    {
      title: "Recover debugger attachment",
      description:
        "Release a tab's debugger attachment left by another session. Pass the occupant's sessionId as expectedSessionId; the call fails if the holder changed. An expired, idle lease is released directly; a live one requires confirmed=true after explicit user approval. Detaching does not undo navigation, evaluation, or storage changes the holder made.",
      inputSchema: {
        tabId: z.number().int().nonnegative(),
        expectedSessionId: rawSessionId,
        confirmed: z
          .boolean()
          .optional()
          .default(false)
          .describe("Set true only after the user explicitly approves ending a live session."),
      },
    },
    async (input) => {
      const result = await callBridge("debugger.recover", input);
      if (result?.previous?.sessionId) clearCdpAnalysisSession(result.previous.sessionId);
      return asText(result);
    },
  );

  registerLocalAnalysisTools({ tool, asText });
  registerCdpAnalysisTools({ tool, asText });


  return server;
}
