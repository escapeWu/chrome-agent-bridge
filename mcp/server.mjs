#!/usr/bin/env node
import process from "node:process";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createBridgeServer } from "./create-server.mjs";

function parseArgs(argv) {
  let toolGroups = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--groups") {
      toolGroups = argv[++index];
      if (!toolGroups || toolGroups.startsWith("--")) {
        throw new Error("Pass a comma-separated list of tool groups with --groups");
      }
    } else if (arg.startsWith("--groups=")) {
      toolGroups = arg.slice("--groups=".length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { toolGroups };
}

const { toolGroups } = parseArgs(process.argv.slice(2));
const server = createBridgeServer({ toolGroups });
await server.connect(new StdioServerTransport());
