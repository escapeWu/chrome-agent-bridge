import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { EXTENSION_ID } from "../lib/config.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("extension manifest requests only the documented capability set", async () => {
  const manifest = JSON.parse(
    await fs.readFile(path.join(root, "extension", "manifest.json"), "utf8"),
  );
  assert.equal(manifest.manifest_version, 3);
  const id = [...crypto.createHash("sha256").update(Buffer.from(manifest.key, "base64")).digest().subarray(0, 16)]
    .flatMap((byte) => [byte >> 4, byte & 15])
    .map((nibble) => String.fromCharCode(97 + nibble))
    .join("");
  assert.equal(id, EXTENSION_ID);
  assert.deepEqual(manifest.permissions.sort(), [
    "activeTab",
    "debugger",
    "nativeMessaging",
    "offscreen",
    "scripting",
    "storage",
    "tabs",
  ]);
  assert.equal(manifest.permissions.includes("cookies"), false);
  assert.equal(manifest.permissions.includes("history"), false);
  assert.equal(manifest.permissions.includes("debugger"), true);
  assert.equal(manifest.permissions.includes("offscreen"), true);
  assert.deepEqual(manifest.host_permissions, ["<all_urls>"]);
  assert.deepEqual(manifest.sandbox, { pages: ["js-kernel.html"] });

  const expectedIcons = {
    16: "icons/icon16.png",
    32: "icons/icon32.png",
    48: "icons/icon48.png",
    128: "icons/icon128.png",
  };
  assert.deepEqual(manifest.icons, expectedIcons);
  assert.deepEqual(manifest.action.default_icon, expectedIcons);
  assert.equal(manifest.action.default_popup, "popup.html");

  await Promise.all(
    [
      ...Object.values(expectedIcons),
      "popup.html",
      "popup.css",
      "popup.js",
      "tab-guard.js",
      "offscreen.html",
      "js-kernel-host.html",
      "js-kernel.html",
      "content/agent-overlay.js",
      "engine/ax-diff.js",
      "engine/cdp-manager.js",
      "engine/ax-engine.js",
      "engine/screenshot-engine.js",
      "engine/locator-engine.js",
      "engine/action-engine.js",
      "engine/overlay-controller.js",
      "kernel/protocol.js",
      "kernel/repl-runtime.js",
      "kernel/sandbox-kernel.js",
      "kernel/kernel-host.js",
      "kernel/offscreen.js",
    ].map(
      (filePath) => fs.access(path.join(root, "extension", filePath)),
    ),
  );
});

test("sandbox CSP permits blob Workers and eval for the js-kernel REPL", async () => {
  const fs = await import("node:fs/promises");
  const manifest = JSON.parse(await fs.readFile(new URL("../extension/manifest.json", import.meta.url), "utf8"));
  const csp = manifest.content_security_policy?.sandbox ?? "";
  assert.match(csp, /worker-src blob:/);
  assert.match(csp, /'unsafe-eval'/);
  assert.match(csp, /connect-src 'none'/);
});
