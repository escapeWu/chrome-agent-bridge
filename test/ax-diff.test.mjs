import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildAxRevision,
  compactIdRanges,
  normalizeAxSnapshot,
} from "../extension/engine/ax-diff.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function axNode(nodeId, role, {
  name,
  value,
  description,
  backendDOMNodeId,
  ignored = false,
  ignoredReasons,
  childIds = [],
  properties = [],
  frameId,
} = {}) {
  return {
    nodeId: String(nodeId),
    ignored,
    ...(ignoredReasons ? { ignoredReasons } : {}),
    role: { type: "role", value: role },
    ...(name !== undefined ? { name: { type: "computedString", value: name } } : {}),
    ...(value !== undefined ? { value: { type: "string", value } } : {}),
    ...(description !== undefined ? { description: { type: "string", value: description } } : {}),
    ...(backendDOMNodeId !== undefined ? { backendDOMNodeId } : {}),
    ...(frameId !== undefined ? { frameId } : {}),
    childIds: childIds.map(String),
    properties: properties.map(([propName, propValue]) => ({
      name: propName,
      value: { type: typeof propValue, value: propValue },
    })),
  };
}

function buildLargeFixtureNodes(count = 16, overrides = {}) {
  const childIds = [];
  const nodes = [];
  for (let i = 1; i <= count; i += 1) {
    if (overrides.removed?.has(i)) continue;
    const nodeId = `item-${i}`;
    childIds.push(nodeId);
    const custom = overrides.changed?.get(i) || {};
    nodes.push(axNode(nodeId, custom.role || "button", {
      name: custom.name ?? `Action button number ${i} with descriptive label`,
      backendDOMNodeId: 100 + i,
      properties: custom.properties ?? (i === 1 ? [["focused", true]] : []),
      ...(custom.value !== undefined ? { value: custom.value } : {}),
    }));
  }
  if (Array.isArray(overrides.added)) {
    for (const extra of overrides.added) {
      childIds.push(extra.nodeId);
      nodes.push(extra);
    }
  }
  return [
    axNode("root", "RootWebArea", { name: "Dashboard", childIds: ["main"] }),
    axNode("main", "main", { backendDOMNodeId: 10, childIds }),
    ...nodes,
  ];
}

test("engine modules are pure ES modules with zero node:* imports", async () => {
  for (const relPath of [
    "extension/engine/ax-diff.js",
    "extension/engine/cdp-manager.js",
    "extension/engine/ax-engine.js",
  ]) {
    const source = await readFile(path.join(root, relPath), "utf8");
    assert.doesNotMatch(source, /from\s+["']node:/, `${relPath} must not import node:*`);
    assert.doesNotMatch(source, /import\s*\(\s*["']node:/, `${relPath} must not dynamically import node:*`);
  }
});

test("compactIdRanges compacts consecutive runs and preserves singletons", () => {
  assert.equal(compactIdRanges([]), "");
  assert.equal(compactIdRanges([4]), "4");
  assert.equal(compactIdRanges([10, 2, 3, 4, 8, 11, 2]), "2-4, 8, 10-11");
  assert.equal(compactIdRanges([1, 2]), "1-2");
});

test("normalizeAxSnapshot prunes redundant wrappers/ignored nodes and preserves semantics", () => {
  const metadata = new Map([
    [101, { tagName: "h1", bounds: null, attributes: {}, opacity: "1", overlay: "none" }],
    [102, { tagName: "input", bounds: null, attributes: { type: "email" }, opacity: "1", overlay: "none" }],
    [103, { tagName: "button", bounds: null, attributes: {}, opacity: "1", overlay: "none" }],
    [104, { tagName: "option", bounds: null, attributes: { value: "us" }, opacity: "1", overlay: "none" }],
    [105, { tagName: "a", bounds: null, attributes: { href: "https://example.com/docs" }, opacity: "1", overlay: "none" }],
    [106, { tagName: "div", bounds: null, attributes: { contenteditable: "true" }, opacity: "1", overlay: "none" }],
  ]);

  const nodes = [
    axNode("1", "RootWebArea", {
      name: "Test Page",
      childIds: ["2", "9", "10"],
    }),
    // Redundant generic wrapper + ignored wrapper hoisting kept children
    axNode("2", "generic", { childIds: ["3"] }),
    axNode("3", "none", { ignored: true, childIds: ["4", "5", "6", "7", "8", "12"] }),
    axNode("4", "heading", {
      name: "Welcome",
      backendDOMNodeId: 101,
      properties: [["level", 1]],
      childIds: ["4t"],
    }),
    // Duplicate StaticText matching parent heading name should collapse
    axNode("4t", "StaticText", { name: "Welcome", childIds: ["4i"] }),
    axNode("4i", "InlineTextBox", { name: "Welcome" }),
    axNode("5", "textbox", {
      name: "Email",
      value: "ada@example.com",
      backendDOMNodeId: 102,
      properties: [["focused", true], ["required", true]],
    }),
    axNode("6", "button", {
      name: "Details",
      backendDOMNodeId: 103,
      properties: [["expanded", false]],
      childIds: ["6t"],
    }),
    axNode("6t", "StaticText", { name: "Details" }),
    axNode("7", "option", {
      name: "United States",
      backendDOMNodeId: 104,
      properties: [["selected", true]],
    }),
    axNode("8", "link", {
      name: "Docs",
      backendDOMNodeId: 105,
      properties: [["url", "https://example.com/docs"]],
    }),
    axNode("12", "generic", {
      name: "Notes",
      backendDOMNodeId: 106,
      properties: [["editable", "richtext"]],
    }),
    // Subtree hidden via aria-hidden should be dropped completely
    axNode("9", "generic", {
      ignored: true,
      ignoredReasons: [{ name: "ariaHiddenSubtree", value: { type: "boolean", value: true } }],
      childIds: ["9c"],
    }),
    axNode("9c", "button", { name: "Secret Hidden Button", backendDOMNodeId: 999 }),
    // Checkbox checked=mixed & disabled
    axNode("10", "checkbox", {
      name: "Select all",
      backendDOMNodeId: 107,
      properties: [["checked", "mixed"], ["disabled", true]],
    }),
  ];

  const snapshot = normalizeAxSnapshot({
    tab: { id: 42, title: "Demo App", url: "https://example.com/" },
    documents: [{
      frame: {
        frameId: "main",
        parentFrameId: null,
        target: { tabId: 42 },
        loaderId: "loader-1",
        ownerBackendNodeId: null,
        size: { width: 1280, height: 800 },
      },
      nodes,
      metadata,
    }],
  });

  const rev = buildAxRevision(null, snapshot);
  assert.equal(rev.isDiff, false);
  assert.equal(rev.elementCount, 7);

  // Header + focus summary
  assert.match(rev.text, /^Browser tab: 42, Title: "Demo App", URL: "https:\/\/example\.com\/"\./);
  assert.match(rev.text, /The focused UI element is \[2\] textbox "Email"\./);
  // Hidden subtree & duplicate text excluded
  assert.doesNotMatch(rev.text, /Secret Hidden Button/);
  assert.doesNotMatch(rev.text, /InlineTextBox/);
  assert.doesNotMatch(rev.text, /\btext "Welcome"/);

  // Semantic properties rendered
  assert.match(rev.text, /\[1\] heading "Welcome" level=1/);
  assert.match(rev.text, /\[2\] textbox "Email" value="ada@example\.com" focused required/);
  assert.match(rev.text, /\[3\] button "Details" expanded=false actions=\[Expand\]/);
  assert.match(rev.text, /\[4\] option "United States" selected/);
  assert.match(rev.text, /\[5\] link "Docs" url="https:\/\/example\.com\/docs"/);
  assert.match(rev.text, /\[6\] generic "Notes" editable=richtext/);
  assert.match(rev.text, /\[7\] checkbox "Select all" disabled checked=mixed/);

  // Identity & capability lookups
  assert.equal(rev.isValueSettableForElement(2), true);
  assert.equal(rev.isValueSettableForElement(6), true);
  assert.equal(rev.isValueSettableForElement(3), false);
  assert.equal(rev.isValueSettableForElement(7), false);

  const detailsBtn = rev.identityForElement(3);
  assert.deepEqual(detailsBtn, {
    id: 3,
    backendNodeId: 103,
    frameId: "main",
    target: { tabId: 42 },
    role: "button",
    name: "Details",
    isValueSettable: false,
    actionDescriptions: ["Expand"],
    isOptionElement: false,
  });

  const opt = rev.identityForElement(4);
  assert.equal(opt.isOptionElement, true);
  assert.equal(rev.identityForElement(999), null);
});

test("normalizeAxSnapshot stitches child OOPIF documents under owner iframe nodes", () => {
  const mainDoc = {
    frame: {
      frameId: "main",
      parentFrameId: null,
      target: { tabId: 7 },
      loaderId: "loader-main",
      ownerBackendNodeId: null,
      size: null,
    },
    nodes: [
      axNode("r1", "RootWebArea", { childIds: ["h1", "if1"] }),
      axNode("h1", "heading", { name: "Host", backendDOMNodeId: 10, properties: [["level", 1]] }),
      axNode("if1", "Iframe", { name: "Payment Frame", backendDOMNodeId: 500 }),
    ],
    metadata: new Map(),
  };

  const oopifDoc = {
    frame: {
      frameId: "frame-pay",
      parentFrameId: "main",
      target: { tabId: 7, sessionId: "child-session-1" },
      loaderId: "loader-pay",
      ownerBackendNodeId: 500,
      size: { width: 400, height: 200 },
    },
    nodes: [
      axNode("r2", "RootWebArea", { childIds: ["b1"] }),
      axNode("b1", "button", { name: "Pay Now", backendDOMNodeId: 88 }),
    ],
    metadata: new Map(),
  };

  const snapshot = normalizeAxSnapshot({
    tab: { id: 7, title: "Checkout", url: "https://shop.test/checkout" },
    documents: [mainDoc, oopifDoc],
  });
  const rev = buildAxRevision(null, snapshot);

  assert.equal(rev.elementCount, 3);
  assert.match(rev.text, /\[2\] iframe "Payment Frame"\n  \[3\] button "Pay Now"/);
  const payBtn = rev.identityForElement(3);
  assert.equal(payBtn.frameId, "frame-pay");
  assert.deepEqual(payBtn.target, { tabId: 7, sessionId: "child-session-1" });
  assert.equal(payBtn.backendNodeId, 88);
});

test("normalizeAxSnapshot generates synthetic JS dialog controls for prompt/confirm/alert", () => {
  const promptSnap = normalizeAxSnapshot({
    tab: { id: 9, title: "App", url: "https://app.test/" },
    documents: [{
      frame: { frameId: "main", parentFrameId: null, target: { tabId: 9 }, loaderId: "L1" },
      nodes: [],
      metadata: new Map(),
    }],
    jsDialog: {
      type: "prompt",
      message: "Enter your API alias:",
      defaultPrompt: "default-alias",
    },
  });

  const rev = buildAxRevision(null, promptSnap);
  assert.equal(rev.isDiff, false);
  assert.match(rev.text, /alertdialog "JavaScript prompt" modal/);
  assert.match(rev.text, /textbox "Prompt input" value="default-alias" focused/);
  assert.match(rev.text, /button "OK"/);
  assert.match(rev.text, /button "Cancel"/);

  const entries = [...rev.nodesByIndex.values()];
  const promptEntry = entries.find((e) => e.javaScriptDialog?.action === "prompt");
  const acceptEntry = entries.find((e) => e.javaScriptDialog?.action === "accept");
  const dismissEntry = entries.find((e) => e.javaScriptDialog?.action === "dismiss");

  assert.ok(promptEntry);
  assert.equal(promptEntry.isValueSettable, true);
  assert.ok(acceptEntry);
  assert.ok(dismissEntry);

  // Confirm has accept + dismiss (no prompt input); alert has accept only
  const confirmSnap = normalizeAxSnapshot({
    tab: { id: 9, title: "App", url: "https://app.test/" },
    documents: [],
    jsDialog: { type: "confirm", message: "Proceed?" },
  });
  const confirmRev = buildAxRevision(null, confirmSnap);
  const confirmActions = [...confirmRev.nodesByIndex.values()]
    .map((e) => e.javaScriptDialog?.action)
    .filter(Boolean);
  assert.deepEqual(confirmActions, ["accept", "dismiss"]);

  const alertSnap = normalizeAxSnapshot({
    tab: { id: 9, title: "App", url: "https://app.test/" },
    documents: [],
    jsDialog: { type: "alert", message: "Saved!" },
  });
  const alertRev = buildAxRevision(null, alertSnap);
  const alertActions = [...alertRev.nodesByIndex.values()]
    .map((e) => e.javaScriptDialog?.action)
    .filter(Boolean);
  assert.deepEqual(alertActions, ["accept"]);
});

test("normalizeAxSnapshot appends unattached child frames instead of dropping them and handles removal-only diffs", () => {
  const unattachedChild = normalizeAxSnapshot({
    tab: { id: 4, title: "Host", url: "https://host.test/" },
    documents: [
      {
        frame: { frameId: "main", parentFrameId: null, target: { tabId: 4 }, loaderId: "L1" },
        nodes: [
          axNode("r", "RootWebArea", { childIds: ["b1"] }),
          axNode("b1", "button", { name: "Main Btn", backendDOMNodeId: 10 }),
        ],
        metadata: new Map(),
      },
      {
        frame: {
          frameId: "orphan-frame",
          parentFrameId: "main",
          target: { tabId: 4, sessionId: "child-9" },
          loaderId: "L2",
          ownerBackendNodeId: 9999,
          url: "https://sub.test/",
        },
        nodes: [
          axNode("sr", "RootWebArea", { childIds: ["sb1"] }),
          axNode("sb1", "link", { name: "Sub Link", backendDOMNodeId: 20 }),
        ],
        metadata: new Map(),
      },
    ],
  });
  const orphanRev = buildAxRevision(null, unattachedChild);
  assert.match(orphanRev.text, /iframe url="https:\/\/sub\.test\/"\n  \[\d+\] link "Sub Link"/);

  // Removal-only diff on a large tree
  const frame = { frameId: "main", parentFrameId: null, target: { tabId: 8 }, loaderId: "L-rem" };
  const tab = { id: 8, title: "List", url: "https://list.test/" };
  const s1 = normalizeAxSnapshot({
    tab,
    documents: [{ frame, nodes: buildLargeFixtureNodes(16), metadata: new Map() }],
  });
  const r1 = buildAxRevision(null, s1);
  const s2 = normalizeAxSnapshot({
    tab,
    documents: [{ frame, nodes: buildLargeFixtureNodes(16, { removed: new Set([3, 4, 5]) }), metadata: new Map() }],
  });
  const r2 = buildAxRevision(r1, s2);
  assert.equal(r2.isDiff, true);
  assert.match(r2.text, /Removed element IDs: 4-6/);
  assert.doesNotMatch(r2.text, /^[+~] /m);
});

test("buildAxRevision computes no-change, incremental diff with compacted ranges, fallback, and full reset", () => {
  const frame = {
    frameId: "main",
    parentFrameId: null,
    target: { tabId: 3 },
    loaderId: "L-100",
    ownerBackendNodeId: null,
    size: null,
  };
  const tab = { id: 3, title: "Console", url: "https://console.test/" };

  // 1. Initial full revision
  const snap1 = normalizeAxSnapshot({
    tab,
    documents: [{ frame, nodes: buildLargeFixtureNodes(16), metadata: new Map() }],
  });
  const rev1 = buildAxRevision(null, snap1);
  assert.equal(rev1.isDiff, false);
  assert.equal(rev1.elementCount, 17); // main + 16 buttons

  // 2. Identical snapshot -> no change diff
  const revNoChange = buildAxRevision(rev1, snap1);
  assert.equal(revNoChange.isDiff, true);
  assert.match(revNoChange.text, /There has been no change in the accessibility tree\./);
  assert.equal(revNoChange.elementCount, 17);

  // 3. Small mutation: change #2 (element index 3), remove #5,#6,#7 (indices 6,7,8) & #11 (index 12), add new button
  const snap2 = normalizeAxSnapshot({
    tab,
    documents: [{
      frame,
      nodes: buildLargeFixtureNodes(16, {
        changed: new Map([
          [2, { name: "Updated Action 2", properties: [["expanded", true]] }],
        ]),
        removed: new Set([5, 6, 7, 11]),
        added: [
          axNode("extra-1", "button", { name: "Brand New Button", backendDOMNodeId: 901 }),
        ],
      }),
      metadata: new Map(),
    }],
  });

  const rev2 = buildAxRevision(rev1, snap2);
  assert.equal(rev2.isDiff, true);
  // Element #3 (backendNodeId 102) kept its stable ID 3 and shows `~ ` + Collapse action
  assert.match(rev2.text, /^~   \[3\] button "Updated Action 2" expanded=true actions=\[Collapse\]/m);
  // Added node receives next fresh ID 18 and shows `+ `
  assert.match(rev2.text, /^\+   \[18\] button "Brand New Button"/m);
  // Context ancestor `[1] main` appears unprefixed (`  [1] main`)
  assert.match(rev2.text, /^  \[1\] main/m);
  // Compacted removed IDs: buttons 5,6,7 -> element IDs 6,7,8 -> "6-8", button 11 -> element ID 12
  assert.match(rev2.text, /Removed element IDs: 6-8, 12/);
  // Unchanged button #1 keeps ID 2; removed IDs resolve to null; new ID 18 resolves cleanly
  assert.equal(rev2.identityForElement(2)?.backendNodeId, 101);
  assert.equal(rev2.identityForElement(6), null);
  assert.equal(rev2.identityForElement(18)?.backendNodeId, 901);
  assert.deepEqual(rev2.identityForElement(3)?.actionDescriptions, ["Collapse"]);

  // 4. Explicit mode: "full" forces full tree output (isDiff: false) while keeping stable IDs
  const revFull = buildAxRevision(rev2, snap2, { mode: "full" });
  assert.equal(revFull.isDiff, false);
  assert.doesNotMatch(revFull.text, /Removed element IDs:/);
  assert.equal(revFull.identityForElement(18)?.backendNodeId, 901);

  // 5. Large churn falls back to full tree when savings are below minSavedRatio / minSavedBytes
  const massiveChanges = new Map();
  for (let i = 1; i <= 16; i += 1) {
    massiveChanges.set(i, { name: `Completely rewritten label ${i}` });
  }
  const snapChurn = normalizeAxSnapshot({
    tab,
    documents: [{ frame, nodes: buildLargeFixtureNodes(16, { changed: massiveChanges }), metadata: new Map() }],
  });
  const revFallback = buildAxRevision(rev1, snapChurn, {
    mode: "auto",
    minSavedRatio: 0.15,
    minSavedBytes: 200,
  });
  assert.equal(revFallback.isDiff, false);

  // 6. New documentKey (new loaderId) resets to full tree with fresh 1..N indices
  const snapNewPage = normalizeAxSnapshot({
    tab: { id: 3, title: "Next Page", url: "https://console.test/next" },
    documents: [{
      frame: { ...frame, loaderId: "L-200" },
      nodes: [
        axNode("r", "RootWebArea", { childIds: ["b1"] }),
        axNode("b1", "button", { name: "Continue", backendDOMNodeId: 777 }),
      ],
      metadata: new Map(),
    }],
  });
  const revNewPage = buildAxRevision(rev2, snapNewPage);
  assert.equal(revNewPage.isDiff, false);
  assert.equal(revNewPage.elementCount, 1);
  assert.equal(revNewPage.identityForElement(1)?.name, "Continue");
});
