import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("MCP server exposes the browser and analysis tool surface", async (context) => {
  const bridgeDir = await fs.mkdtemp(path.join(os.tmpdir(), "chrome-agent-bridge-test-"));
  context.after(() => fs.rm(bridgeDir, { recursive: true, force: true }));

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, "mcp", "server.mjs")],
    cwd: root,
    env: {
      PATH: process.env.PATH || "",
      CHROME_AGENT_BRIDGE_DIR: bridgeDir,
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "chrome-agent-bridge-test", version: "1.0.0" });
  context.after(() => client.close());
  await client.connect(transport);

  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    [
      "analysis_ast_match",
      "analysis_data_flow",
      "analysis_decode_string_array",
      "analysis_deflat_control_flow",
      "analysis_security_scan",
      "ast_transform_apply",
      "ast_transform_chain",
      "ast_transform_preview",
      "binary_decode",
      "binary_detect_format",
      "binary_encode",
      "binary_entropy_analysis",
      "blackbox_add",
      "blackbox_add_common",
      "blackbox_list",
      "breakpoint",
      "browser_activate_tab",
      "browser_ax_action",
      "browser_ax_state",
      "browser_cdp_attach",
      "browser_cdp_detach",
      "browser_cdp_events",
      "browser_cdp_send",
      "browser_close_tab",
      "browser_debugger_recover",
      "browser_debugger_renew",
      "browser_debugger_sessions",
      "browser_end_turn",
      "browser_js_execute",
      "browser_js_reset",
      "browser_launch_profile",
      "browser_list_instances",
      "browser_list_profiles",
      "browser_list_tabs",
      "browser_navigate",
      "browser_network_poll",
      "browser_network_start",
      "browser_network_stop",
      "browser_open_tab",
      "browser_status",
      "browser_watch_events",
      "collect_code",
      "console_get_exceptions",
      "crypto_compare",
      "crypto_test_harness",
      "debugger_capture_hit",
      "debugger_disassemble",
      "debugger_evaluate",
      "debugger_get_paused_state",
      "debugger_lifecycle",
      "debugger_pause",
      "debugger_resume",
      "debugger_run_to_location",
      "debugger_session",
      "debugger_step",
      "debugger_wait_for_paused",
      "detect_crypto",
      "detect_obfuscation",
      "extract_function_tree",
      "get_call_stack",
      "get_object_properties",
      "get_scope_variables_enhanced",
      "grpc_frame_build",
      "grpc_frame_parse",
      "http2_frame_parse",
      "js_deobfuscate_pipeline",
      "js_solve_constraints",
      "network_export_har",
      "network_extract_auth",
      "network_get_response_body",
      "network_get_stats",
      "network_http2_fingerprint",
      "network_intercept",
      "performance_coverage",
      "performance_get_metrics",
      "performance_take_heap_snapshot",
      "performance_trace",
      "profiler_cpu",
      "profiler_heap_sampling",
      "proto_auto_detect",
      "proto_dissect_dns",
      "proto_dissect_http",
      "proto_export_schema",
      "proto_fingerprint",
      "proto_infer_fields",
      "proto_infer_state_machine",
      "proto_visualize_state",
      "protobuf_decode_raw",
      "search_in_scripts",
      "sourcemap_coverage",
      "sourcemap_diff",
      "sourcemap_discover",
      "sourcemap_fetch_and_parse",
      "sourcemap_lookup",
      "sourcemap_parse_v4",
      "sourcemap_reconstruct_tree",
      "transform_workbench",
      "understand_code",
      "wasm_inspect",
      "wasm_string_extract",
      "watch",
      "webpack_enumerate",
    ],
  );

  const networkStart = tools.find((tool) => tool.name === "browser_network_start");
  assert.equal(networkStart.inputSchema.properties.rawSessionId.type, "string");
  assert.equal(networkStart.inputSchema.properties.urlMode.default, "origin_path");
  assert.deepEqual(networkStart.inputSchema.properties.urlMode.enum, ["origin_path", "full"]);

  const rawAttach = tools.find((tool) => tool.name === "browser_cdp_attach");
  assert.equal(rawAttach.inputSchema.properties.captureEvents.default, true);
  assert.equal(rawAttach.inputSchema.properties.maxBytes.maximum, 64 * 1024 * 1024);

  assert.equal(rawAttach.inputSchema.properties.leaseTtlMs.minimum, 30_000);
  assert.equal(rawAttach.inputSchema.properties.leaseTtlMs.maximum, 3_600_000);
  assert.equal(rawAttach.inputSchema.properties.ownerLabel.type, "string");
  assert.equal(networkStart.inputSchema.properties.leaseTtlMs.type, "integer");

  const jsExecute = tools.find((tool) => tool.name === "browser_js_execute");
  assert.equal(jsExecute.inputSchema.properties.script.type, "string");
  assert.equal(jsExecute.inputSchema.properties.scopeId.default, "default");
  assert.equal(jsExecute.inputSchema.properties.timeoutMs.default, 60_000);
  assert.equal(jsExecute.inputSchema.properties.timeoutMs.maximum, 115_000);
  assert.equal(jsExecute.inputSchema.properties.debuggerSessionId.type, "string");
  assert.equal(jsExecute.inputSchema.properties.waitForCursorArrival.default, false);
  assert.equal(jsExecute.inputSchema.properties.browser.type, "string");

  const axState = tools.find((tool) => tool.name === "browser_ax_state");
  assert.deepEqual(axState.inputSchema.properties.content.enum, ["state", "screenshot", "both"]);
  assert.equal(axState.inputSchema.properties.content.default, "state");
  assert.equal(axState.inputSchema.properties.disableDiffing.default, false);
  assert.deepEqual(axState.inputSchema.properties.format.enum, ["jpeg", "png"]);
  assert.equal(axState.inputSchema.properties.quality.default, 80);
  assert.equal(axState.inputSchema.properties.fullPage.default, false);
  assert.equal(axState.inputSchema.properties.browser.type, "string");

  const axAction = tools.find((tool) => tool.name === "browser_ax_action");
  const actionVariants = axAction.inputSchema.properties.action.anyOf || axAction.inputSchema.properties.action.oneOf || [];
  assert.deepEqual(
    actionVariants.map((variant) => variant.properties.kind.const).sort(),
    [
      "click",
      "drag",
      "paste",
      "perform_secondary_action",
      "press_key",
      "scroll",
      "select_text",
      "set_value",
      "type_text",
    ],
  );
  assert.equal(axAction.inputSchema.properties.debuggerSessionId.type, "string");
  assert.equal(axAction.inputSchema.properties.confirmed.default, false);

  const endTurn = tools.find((tool) => tool.name === "browser_end_turn");
  assert.equal(endTurn.inputSchema.properties.scopeId.default, "default");
  assert.equal(endTurn.inputSchema.properties.deliverableTabIds.type, "array");
  assert.equal(endTurn.inputSchema.properties.handoffTabIds.type, "array");

  const recover = tools.find((tool) => tool.name === "browser_debugger_recover");
  assert.deepEqual(recover.inputSchema.required.sort(), ["expectedSessionId", "tabId"]);
  assert.equal(recover.inputSchema.properties.confirmed.default, false);
  assert.equal(recover.inputSchema.properties.browser.type, "string");
  const sessions = tools.find((tool) => tool.name === "browser_debugger_sessions");
  assert.equal(sessions.inputSchema.properties.browser.type, "string");

  const collectCode = tools.find((tool) => tool.name === "collect_code");
  assert.equal(collectCode.inputSchema.required.includes("sessionId"), true);
  assert.equal(collectCode.inputSchema.properties.includeSource.default, true);

  const authExtract = tools.find((tool) => tool.name === "network_extract_auth");
  assert.equal(authExtract.inputSchema.properties.confirmed.default, false);

  const astPreview = tools.find((tool) => tool.name === "ast_transform_preview");
  assert.deepEqual(astPreview.inputSchema.properties.transforms.items.enum, [
    "constant_fold",
    "dead_code_remove",
    "decode_string_array",
    "deflat_control_flow",
    "strip_debugger",
    "unescape_strings",
  ]);

  const status = await client.callTool({ name: "browser_status", arguments: {} });
  assert.equal(status.isError, true);
  assert.match(status.content[0].text, /bridge_offline/);

  const authWithoutConfirmation = await client.callTool({
    name: "network_extract_auth",
    arguments: { sessionId: "raw_12345678901234567890" },
  });
  assert.equal(authWithoutConfirmation.isError, true);
  assert.match(authWithoutConfirmation.content[0].text, /confirmation_required/);
});

test("MCP server filters exposed tools by --groups flag", async (context) => {
  const bridgeDir = await fs.mkdtemp(path.join(os.tmpdir(), "chrome-agent-bridge-groups-"));
  context.after(() => fs.rm(bridgeDir, { recursive: true, force: true }));

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, "mcp", "server.mjs"), "--groups", "browser"],
    cwd: root,
    env: {
      PATH: process.env.PATH || "",
      CHROME_AGENT_BRIDGE_DIR: bridgeDir,
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "chrome-agent-bridge-groups-test", version: "1.0.0" });
  context.after(() => client.close());
  await client.connect(transport);

  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    [
      "browser_activate_tab",
      "browser_ax_action",
      "browser_ax_state",
      "browser_close_tab",
      "browser_end_turn",
      "browser_js_execute",
      "browser_js_reset",
      "browser_launch_profile",
      "browser_list_instances",
      "browser_list_profiles",
      "browser_list_tabs",
      "browser_navigate",
      "browser_open_tab",
      "browser_status",
      "browser_watch_events",
    ],
  );
});

test("MCP browser_ax_state, browser_js_execute, and error hints return native image blocks and recovery hints", async (context) => {
  const http = await import("node:http");
  const bridgeDir = await fs.mkdtemp(path.join(os.tmpdir(), "chrome-agent-bridge-mcp-images-"));
  context.after(() => fs.rm(bridgeDir, { recursive: true, force: true }));

  const token = `cab_${"a".repeat(43)}`;
  await fs.writeFile(
    path.join(bridgeDir, "auth.json"),
    JSON.stringify({ schemaVersion: 1, token, createdAt: "2026-01-01T00:00:00.000Z", rotatedAt: "2026-01-01T00:00:00.000Z" }),
    { mode: 0o600 },
  );

  const calls = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const { method, params } = JSON.parse(body);
      calls.push({ method, params });
      res.setHeader("content-type", "application/json");
      if (method === "ax.state") {
        res.end(JSON.stringify({
          ok: true,
          result: {
            tabId: params.tabId,
            title: "Demo",
            url: "https://example.com/",
            state: "Browser tab: 7, Title: \"Demo\", URL: \"https://example.com/\".\n[1] button \"Go\"",
            snapshotId: "axrev_1",
            isDiff: false,
            elementCount: 1,
            scopeId: params.scopeId,
            data: "/9j/4AAQSkZJRg==",
            mimeType: "image/jpeg",
          },
        }));
        return;
      }
      if (method === "kernel.execute") {
        if (params.script === "TIMEOUT") {
          res.statusCode = 502;
          res.end(JSON.stringify({
            ok: false,
            error: { code: "kernel_timeout", message: "Kernel script timed out after 100ms", details: { resetRequired: true } },
          }));
          return;
        }
        res.end(JSON.stringify({
          ok: true,
          result: {
            scopeId: params.scopeId,
            ok: true,
            value: { done: true },
            logs: [{ level: "log", text: "hi", args: ["hi"] }],
            displays: ["[1] button \"Go\""],
            images: [{ data: "iVBORw0KGgo=", mimeType: "image/png", tabId: params.tabId }],
          },
        }));
        return;
      }
      if (method === "ax.action" && params.action?.element_index === 999) {
        res.statusCode = 502;
        res.end(JSON.stringify({
          ok: false,
          error: { code: "ax_target_not_found", message: "Accessibility element [999] was not found" },
        }));
        return;
      }
      res.end(JSON.stringify({ ok: true, result: { ok: true, method, params } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());

  await fs.writeFile(
    path.join(bridgeDir, "runtime.json"),
    JSON.stringify({
      schemaVersion: 2,
      host: "127.0.0.1",
      port: server.address().port,
      hosts: ["127.0.0.1"],
      pid: process.pid,
      startedAt: "2026-01-01T00:00:00.000Z",
    }),
    { mode: 0o600 },
  );

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, "mcp", "server.mjs"), "--groups", "browser"],
    cwd: root,
    env: { PATH: process.env.PATH || "", CHROME_AGENT_BRIDGE_DIR: bridgeDir },
    stderr: "pipe",
  });
  const client = new Client({ name: "chrome-agent-bridge-images-test", version: "1.0.0" });
  context.after(() => client.close());
  await client.connect(transport);

  const axRes = await client.callTool({
    name: "browser_ax_state",
    arguments: { tabId: 7, content: "both", scopeId: "task-1" },
  });
  assert.equal(axRes.isError, undefined);
  assert.equal(axRes.content.length, 2);
  assert.equal(axRes.content[0].type, "text");
  assert.equal(axRes.content[1].type, "image");
  assert.equal(axRes.content[1].data, "/9j/4AAQSkZJRg==");
  assert.equal(axRes.content[1].mimeType, "image/jpeg");
  assert.equal(axRes.structuredContent.hasScreenshot, true);
  assert.equal("data" in axRes.structuredContent, false);

  const jsRes = await client.callTool({
    name: "browser_js_execute",
    arguments: { script: "await tab.ax.write('both'); ({ done: true })", tabId: 7, scopeId: "task-1" },
  });
  assert.equal(jsRes.isError, undefined);
  assert.equal(jsRes.content.length, 2);
  assert.equal(jsRes.content[0].type, "text");
  assert.equal(jsRes.content[1].type, "image");
  assert.equal(jsRes.content[1].data, "iVBORw0KGgo=");
  assert.equal(jsRes.content[1].mimeType, "image/png");
  assert.deepEqual(jsRes.structuredContent.value, { done: true });
  assert.equal(jsRes.structuredContent.images.length, 1);
  assert.equal("data" in jsRes.structuredContent.images[0], false);

  const missingTarget = await client.callTool({
    name: "browser_ax_action",
    arguments: { tabId: 7, action: { kind: "click", element_index: 999 } },
  });
  assert.equal(missingTarget.isError, true);
  const missingErr = JSON.parse(missingTarget.content[0].text).error;
  assert.equal(missingErr.code, "ax_target_not_found");
  assert.match(missingErr.recovery, /browser_ax_state/);

  const timedOut = await client.callTool({
    name: "browser_js_execute",
    arguments: { script: "TIMEOUT", timeoutMs: 100 },
  });
  assert.equal(timedOut.isError, true);
  const timeoutErr = JSON.parse(timedOut.content[0].text).error;
  assert.equal(timeoutErr.code, "kernel_timeout");
  assert.match(timeoutErr.recovery, /timeoutMs/);

  const resetRes = await client.callTool({ name: "browser_js_reset", arguments: { scopeId: "task-1" } });
  assert.equal(resetRes.isError, undefined);
  assert.equal(calls.at(-1).method, "kernel.reset");

  const endRes = await client.callTool({
    name: "browser_end_turn",
    arguments: { scopeId: "task-1", deliverableTabIds: [7] },
  });
  assert.equal(endRes.isError, undefined);
  assert.equal(calls.at(-1).method, "turn.end");
  assert.deepEqual(calls.at(-1).params.deliverableTabIds, [7]);
});
