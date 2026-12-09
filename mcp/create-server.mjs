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
  "browser_js_execute",
  "browser_js_reset",
  "browser_ax_state",
  "browser_ax_action",
  "browser_end_turn",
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
                  : code === "ax_target_not_found"
                  ? "Capture a fresh accessibility tree with browser_ax_state (or tab.ax.write() in browser_js_execute) and retry with a current element_index."
                  : code === "ax_value_not_settable"
                  ? "This element does not support set_value. Use click, type_text, or a locator action instead."
                  : code === "ax_secondary_action_unavailable"
                  ? "Inspect actions=[...] for this element in browser_ax_state and retry with an available secondary action."
                  : code === "kernel_timeout"
                  ? "The JS REPL script timed out and its sandboxed worker was terminated (variables in this scope were reset). Reduce script work or increase timeoutMs and retry."
                  : code === "kernel_busy"
                  ? "Wait for the active browser_js_execute call on this scopeId to finish, use another scopeId, or call browser_js_reset."
                  : code === "locator_timeout"
                  ? "Verify the selector against browser_ax_state or increase timeoutMs."
                  : code === "managed_tab_limit_reached"
                  ? "Too many bridge-created tabs are open in this profile and all hold active sessions. Close finished tabs with browser_close_tab or call browser_end_turn first."
                  : code === "tab_not_owned"
                  ? "Only tabs opened by Chrome Agent Bridge can be closed via browser_close_tab. Leave user-opened tabs intact."
                  : code === "confirmation_required"
                  ? "Obtain explicit user confirmation, then retry with confirmed=true."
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
      description:
        "Close a tab created by Chrome Agent Bridge (ownership persists across service-worker restarts; keeps the Chrome window alive if it is the sole tab).",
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

  const scopeIdSchema = z
    .string()
    .min(1)
    .max(100)
    .optional()
    .default("default")
    .describe("Persistent turn/REPL scope identifier; variables, incremental AX diff state, and turn debugger attachments persist per scopeId.");

  const optionalDebuggerSessionId = z
    .string()
    .min(20)
    .max(120)
    .optional()
    .describe("Raw CDP or network session ID this task holds on the tab. Pass to reuse that attachment without detaching it; omit otherwise.");

  const screenshotClipSchema = z
    .object({
      x: z.number(),
      y: z.number(),
      width: z.number().positive(),
      height: z.number().positive(),
      scale: z.number().positive().optional(),
    })
    .optional()
    .describe("Optional CSS pixel clip rectangle to capture (supports captureBeyondViewport).");

  const axActionSchema = z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("click"),
      element_index: z.number().int().positive().optional().describe("1-based AX element index from browser_ax_state."),
      point: z.tuple([z.number(), z.number()]).optional().describe("Viewport [x, y] coordinates when not targeting an element_index."),
      mouse_button: z.enum(["left", "right", "middle", "back", "forward"]).optional(),
      click_count: z.number().int().min(1).max(10).optional(),
      key: z.union([z.string().min(1).max(100), z.array(z.string().min(1).max(100)).min(1)]).optional().describe("Modifier key(s) held during click."),
      durationMs: z.number().min(0).max(10_000).optional(),
      force: z.boolean().optional(),
      confirmed: z.boolean().optional(),
    }),
    z.object({
      kind: z.literal("set_value"),
      element_index: z.number().int().positive().describe("1-based AX element index of an editable/selectable control."),
      value: z.union([z.string().max(100_000), z.number(), z.boolean()]),
    }),
    z.object({
      kind: z.literal("type_text"),
      element_index: z.number().int().positive().optional().describe("Optional 1-based AX element index to focus before typing."),
      text: z.string().max(100_000),
    }),
    z.object({
      kind: z.literal("paste"),
      element_index: z.number().int().positive().optional().describe("Optional 1-based AX element index to focus before pasting."),
      text: z.string().max(100_000),
      format: z.enum(["text", "md", "html"]).optional().default("text"),
    }),
    z.object({
      kind: z.literal("press_key"),
      element_index: z.number().int().positive().optional().describe("Optional 1-based AX element index to focus before pressing."),
      key: z.union([z.string().min(1).max(100), z.array(z.string().min(1).max(100)).min(1)]).describe("Key or chord (e.g. 'Enter', 'ControlOrMeta+a', 'Shift+Tab')."),
      durationMs: z.number().min(0).max(10_000).optional(),
    }),
    z.object({
      kind: z.literal("scroll"),
      element_index: z.number().int().positive().optional().describe("Optional 1-based AX element index to scroll over."),
      point: z.tuple([z.number(), z.number()]).optional().describe("Optional [x, y] viewport point to scroll over."),
      direction: z.enum(["up", "down", "left", "right"]),
      pages: z.number().positive().max(20).optional().default(1),
    }),
    z.object({
      kind: z.literal("drag"),
      from: z.union([z.number().int().positive(), z.tuple([z.number(), z.number()])]).describe("Start element_index or [x, y] viewport coordinate."),
      to: z.union([z.number().int().positive(), z.tuple([z.number(), z.number()])]).describe("End element_index or [x, y] viewport coordinate."),
      steps: z.number().int().min(1).max(64).optional(),
      stepDelayMs: z.number().min(0).max(1_000).optional(),
    }),
    z.object({
      kind: z.literal("select_text"),
      element_index: z.number().int().positive().optional().describe("Optional 1-based AX element index scoping the text search."),
      text: z.string().min(1).max(10_000),
      prefix: z.string().max(1_000).optional(),
      suffix: z.string().max(1_000).optional(),
      selection_type: z.enum(["text", "cursor_before", "cursor_after"]).optional().default("text"),
    }),
    z.object({
      kind: z.literal("perform_secondary_action"),
      element_index: z.number().int().positive(),
      action: z.string().min(1).max(100).describe("Secondary AX action name from actions=[...] (e.g. 'Expand' or 'Collapse')."),
    }),
  ]);

  tool(
    "browser_js_execute",
    {
      title: "Execute stateful browser JS",
      description:
        "Execute JavaScript in a persistent per-scope sandboxed REPL (js-kernel, MV3 offscreen + sandboxed Web Worker). Variables persist across calls in the same scopeId. Pre-bound globals: `browser`, `tabs`, `tab` (when tabId is passed), `tab.ax.{get,write,click,setValue,typeText,paste,pressKey,scroll,drag,selectText,performSecondaryAction}`, chainable Playwright-style `tab.locator(selector)`, coordinate `tab.cua.*`, `tab.cdp.call`, `tab.screenshot`/`tab.writeScreenshot`, `display`/`nodeRepl.write`. Prefer batching multi-step actions + `await tab.ax.write()` in one call. Any emitted screenshots are returned as native MCP image blocks.",
      inputSchema: {
        script: z.string().min(1).max(200_000).describe("Async JavaScript snippet to evaluate in the persistent REPL scope."),
        scopeId: scopeIdSchema,
        tabId: z.number().int().nonnegative().optional().describe("Optional default tab ID bound to the `tab` global for this call."),
        timeoutMs: z
          .number()
          .int()
          .min(100)
          .max(115_000)
          .optional()
          .default(60_000)
          .describe("Maximum execution duration in milliseconds before the sandboxed worker is terminated."),
        debuggerSessionId: optionalDebuggerSessionId,
        waitForCursorArrival: z
          .boolean()
          .optional()
          .default(false)
          .describe("When true, waits for the visual agent cursor animation to arrive on observed foreground tabs before dispatching clicks/scrolls."),
      },
    },
    async (input) => {
      const result = await callBridge("kernel.execute", input, {
        timeoutMs: Math.min(125_000, (input.timeoutMs ?? 60_000) + 5_000),
      });
      const images = Array.isArray(result?.images) ? result.images : [];
      const summary = {
        scopeId: result.scopeId,
        ok: result.ok === true,
        ...(result.value !== undefined ? { value: result.value } : {}),
        logs: Array.isArray(result.logs) ? result.logs : [],
        displays: Array.isArray(result.displays) ? result.displays : [],
        images: images.map(({ data, ...meta }) => ({
          ...meta,
          mimeType: meta.mimeType || "image/jpeg",
          bytes: typeof data === "string" ? Math.floor((data.length * 3) / 4) : 0,
        })),
      };
      if (images.length === 0) {
        return asText(summary);
      }
      return {
        content: [
          { type: "text", text: JSON.stringify(summary, null, 2) },
          ...images
            .filter((img) => typeof img?.data === "string" && img.data.length > 0)
            .map((img) => ({
              type: "image",
              data: img.data,
              mimeType: img.mimeType || "image/jpeg",
            })),
        ],
        structuredContent: summary,
      };
    },
  );

  tool(
    "browser_js_reset",
    {
      title: "Reset browser JS REPL scope",
      description:
        "Terminate and reset a persistent JS REPL scope (scopeId), clearing its JS variables, detaching its turn-scoped CDP debugger attachments, clearing AX diff state, and hiding overlays.",
      inputSchema: {
        scopeId: scopeIdSchema,
      },
    },
    async (input) => asText(await callBridge("kernel.reset", input)),
  );

  tool(
    "browser_ax_state",
    {
      title: "Get accessibility state and/or screenshot",
      description:
        "Capture a compact indexed Accessibility Tree (with automatic incremental diffing per scopeId + tabId) and/or a background CDP screenshot without stealing tab or window focus.",
      inputSchema: {
        tabId: z.number().int().nonnegative(),
        content: z.enum(["state", "screenshot", "both"]).optional().default("state"),
        disableDiffing: z.boolean().optional().default(false).describe("Force a full Accessibility Tree render instead of an incremental diff."),
        format: z.enum(["jpeg", "png"]).optional().default("jpeg"),
        quality: z.number().int().min(1).max(100).optional().default(80),
        fullPage: z.boolean().optional().default(false),
        clip: screenshotClipSchema,
        scopeId: scopeIdSchema,
        debuggerSessionId: optionalDebuggerSessionId,
      },
    },
    async (input) => {
      const result = await callBridge("ax.state", input);
      if (typeof result?.data === "string" && result.data.length > 0) {
        const { data, ...meta } = result;
        const mimeType = meta.mimeType || (input.format === "png" ? "image/png" : "image/jpeg");
        const structured = { ...meta, mimeType, hasScreenshot: true };
        return {
          content: [
            { type: "text", text: JSON.stringify(structured, null, 2) },
            { type: "image", data, mimeType },
          ],
          structuredContent: structured,
        };
      }
      return asText(result);
    },
  );

  tool(
    "browser_ax_action",
    {
      title: "Perform accessibility action",
      description:
        "Perform one semantic Accessibility Tree / CDP action (click, set_value, type_text, paste, press_key, scroll, drag, select_text, or perform_secondary_action) targeting an element_index from browser_ax_state or [x, y] viewport coordinates.",
      inputSchema: {
        tabId: z.number().int().nonnegative(),
        action: axActionSchema,
        scopeId: scopeIdSchema,
        debuggerSessionId: optionalDebuggerSessionId,
        confirmed: z
          .boolean()
          .optional()
          .default(false)
          .describe("Set true only after explicit user confirmation for a potentially submitting click."),
        waitForCursorArrival: z
          .boolean()
          .optional()
          .default(false)
          .describe("Wait for visual agent cursor arrival on observed foreground tabs before dispatching pointer input."),
      },
    },
    async (input) => asText(await callBridge("ax.action", input)),
  );

  tool(
    "browser_end_turn",
    {
      title: "End browser turn",
      description:
        "Explicitly end a browser turn/scope: detach persistent turn-scoped CDP debugger attachments, clear AX diff state, hide the visual agent cursor overlay, and finalize or restore tab favicon status badges.",
      inputSchema: {
        scopeId: scopeIdSchema,
        deliverableTabIds: z
          .array(z.number().int().nonnegative())
          .optional()
          .default([])
          .describe("Tab IDs to keep marked with a green deliverable favicon badge."),
        handoffTabIds: z
          .array(z.number().int().nonnegative())
          .optional()
          .default([])
          .describe("Tab IDs to mark with an amber handoff favicon badge for user follow-up."),
      },
    },
    async (input) => asText(await callBridge("turn.end", input)),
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
