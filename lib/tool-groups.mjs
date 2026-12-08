/**
 * Canonical MCP tool groups for Chrome Agent Bridge.
 *
 * Every registered MCP tool belongs to exactly one group so operators and
 * clients can expose only the capability surface they need (for example,
 * `browser` for everyday automation without loading reverse-engineering tools).
 */

export const TOOL_GROUPS = Object.freeze({
  browser: Object.freeze({
    description: "Everyday browser control, tabs, page interaction, and profile/instance lifecycle.",
    tools: Object.freeze([
      "browser_status",
      "browser_list_instances",
      "browser_list_profiles",
      "browser_launch_profile",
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
    ]),
  }),
  network: Object.freeze({
    description: "Sanitized network metadata monitoring plus Raw CDP response-body, HAR, auth, and interception tools.",
    tools: Object.freeze([
      "browser_network_start",
      "browser_network_poll",
      "browser_network_stop",
      "network_get_response_body",
      "network_get_stats",
      "network_export_har",
      "network_extract_auth",
      "network_intercept",
    ]),
  }),
  "cdp-debug": Object.freeze({
    description: "Raw Chrome DevTools Protocol transport, debugger leases, breakpoints, stepping, and blackboxing.",
    tools: Object.freeze([
      "browser_cdp_attach",
      "browser_cdp_send",
      "browser_cdp_events",
      "browser_cdp_detach",
      "browser_debugger_sessions",
      "browser_debugger_renew",
      "browser_debugger_recover",
      "debugger_lifecycle",
      "debugger_pause",
      "debugger_resume",
      "debugger_run_to_location",
      "debugger_step",
      "breakpoint",
      "watch",
      "get_call_stack",
      "debugger_disassemble",
      "debugger_evaluate",
      "debugger_wait_for_paused",
      "debugger_capture_hit",
      "debugger_get_paused_state",
      "get_object_properties",
      "get_scope_variables_enhanced",
      "debugger_session",
      "blackbox_add",
      "blackbox_add_common",
      "blackbox_list",
    ]),
  }),
  "js-reverse": Object.freeze({
    description: "Script collection, Webpack enumeration, source-map reconstruction, JS deobfuscation, AST transforms, and crypto/security analysis.",
    tools: Object.freeze([
      "collect_code",
      "search_in_scripts",
      "extract_function_tree",
      "webpack_enumerate",
      "sourcemap_discover",
      "sourcemap_fetch_and_parse",
      "sourcemap_coverage",
      "sourcemap_lookup",
      "sourcemap_reconstruct_tree",
      "sourcemap_parse_v4",
      "sourcemap_diff",
      "understand_code",
      "detect_obfuscation",
      "js_deobfuscate_pipeline",
      "js_solve_constraints",
      "analysis_ast_match",
      "analysis_deflat_control_flow",
      "analysis_decode_string_array",
      "analysis_data_flow",
      "analysis_security_scan",
      "ast_transform_preview",
      "ast_transform_chain",
      "ast_transform_apply",
      "detect_crypto",
      "crypto_test_harness",
      "crypto_compare",
      "transform_workbench",
    ]),
  }),
  "proto-wasm": Object.freeze({
    description: "Local binary, Protobuf, HTTP/2, gRPC, protocol inference, and WebAssembly structural analysis.",
    tools: Object.freeze([
      "binary_detect_format",
      "binary_decode",
      "binary_encode",
      "binary_entropy_analysis",
      "protobuf_decode_raw",
      "http2_frame_parse",
      "network_http2_fingerprint",
      "grpc_frame_parse",
      "grpc_frame_build",
      "proto_auto_detect",
      "proto_infer_fields",
      "proto_infer_state_machine",
      "proto_export_schema",
      "proto_visualize_state",
      "proto_dissect_dns",
      "proto_dissect_http",
      "proto_fingerprint",
      "wasm_inspect",
      "wasm_string_extract",
    ]),
  }),
  perf: Object.freeze({
    description: "Performance metrics, coverage, heap snapshots, traces, CPU/heap profilers, and console exceptions.",
    tools: Object.freeze([
      "performance_get_metrics",
      "performance_coverage",
      "performance_take_heap_snapshot",
      "performance_trace",
      "profiler_cpu",
      "profiler_heap_sampling",
      "console_get_exceptions",
    ]),
  }),
});

export const TOOL_GROUP_NAMES = Object.freeze(Object.keys(TOOL_GROUPS));

export const TOOL_GROUP_ALIASES = Object.freeze({
  all: TOOL_GROUP_NAMES,
  "*": TOOL_GROUP_NAMES,
  basic: Object.freeze(["browser"]),
  ordinary: Object.freeze(["browser"]),
  reverse: Object.freeze(["network", "cdp-debug", "js-reverse", "proto-wasm"]),
});

const toolToGroup = new Map();
for (const [group, meta] of Object.entries(TOOL_GROUPS)) {
  for (const name of meta.tools) {
    if (toolToGroup.has(name)) {
      throw new Error(`Duplicate tool group assignment for ${name}`);
    }
    toolToGroup.set(name, group);
  }
}

export const TOOL_GROUP_BY_NAME = toolToGroup;

export function groupForTool(toolName) {
  return toolToGroup.get(toolName) ?? null;
}

/**
 * Parse a comma-separated string or array of tool group names/aliases into a
 * normalized Set of canonical group names. Omitting or passing empty defaults
 * to all groups for backwards compatibility.
 */
export function resolveToolGroups(raw) {
  if (raw == null) return new Set(TOOL_GROUP_NAMES);
  const tokens = (Array.isArray(raw) ? raw : String(raw).split(","))
    .map((item) => String(item).trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) return new Set(TOOL_GROUP_NAMES);

  const selected = new Set();
  for (const token of tokens) {
    if (Object.hasOwn(TOOL_GROUPS, token)) {
      selected.add(token);
      continue;
    }
    if (Object.hasOwn(TOOL_GROUP_ALIASES, token)) {
      for (const group of TOOL_GROUP_ALIASES[token]) selected.add(group);
      continue;
    }
    const error = new Error(
      `Unknown tool group "${token}". Valid groups: ${TOOL_GROUP_NAMES.join(", ")} (aliases: ${Object.keys(TOOL_GROUP_ALIASES).join(", ")})`,
    );
    error.code = "invalid_tool_group";
    throw error;
  }
  return selected;
}
