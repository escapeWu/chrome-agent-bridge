/**
 * Clean-room Accessibility Tree Renderer & Incremental Diff Engine.
 *
 * Pure ES module (no Node-only imports) suitable for direct execution inside a
 * Chrome Manifest V3 extension service worker as well as Node unit tests.
 */

const textEncoder = new TextEncoder();

const ROOT_ROLES = new Set(["rootwebarea", "webarea"]);

const ALWAYS_PRUNE_ROLES = new Set([
  "inlinetextbox",
  "linebreak",
]);

const STRUCTURAL_CONTAINER_ROLES = new Set([
  "generic",
  "none",
  "presentation",
  "layouttable",
  "layouttablerow",
  "layouttablecell",
  "ignored",
  "div",
  "span",
  "sectionwithoutname",
]);

const SUBTREE_HIDDEN_IGNORED_REASONS = new Set([
  "ariaHiddenSubtree",
  "ariaHiddenElement",
  "notRendered",
  "inertSubtree",
  "inertElement",
]);

const VALUE_SETTABLE_ROLES = new Set([
  "textbox",
  "searchbox",
  "combobox",
  "spinbutton",
  "slider",
  "listbox",
  "date",
  "time",
  "colorwell",
]);

const NON_SETTABLE_INPUT_TYPES = new Set([
  "button",
  "submit",
  "reset",
  "image",
  "checkbox",
  "radio",
  "hidden",
  "file",
]);

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "slider",
  "spinbutton",
  "treeitem",
  "date",
  "time",
  "colorwell",
]);

const MAX_NAME_CHARS = 500;
const MAX_VALUE_CHARS = 500;
const MAX_URL_CHARS = 240;
const MAX_DESC_CHARS = 240;

let nextRevisionSeq = 1;

function utf8ByteLength(value) {
  return textEncoder.encode(String(value ?? "")).byteLength;
}

function normalizeWhitespace(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function truncateText(value, maxChars) {
  const cleaned = normalizeWhitespace(value);
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1))}…`;
}

function extractAxValue(field) {
  if (field == null) return undefined;
  if (typeof field === "object" && "value" in field) return field.value;
  return field;
}

function extractProperties(axNode) {
  const props = new Map();
  if (Array.isArray(axNode?.properties)) {
    for (const entry of axNode.properties) {
      if (!entry || typeof entry.name !== "string") continue;
      props.set(entry.name, extractAxValue(entry.value));
    }
  }
  return props;
}

function canonicalRole(rawRole) {
  if (typeof rawRole !== "string" || !rawRole.trim()) return "generic";
  const trimmed = rawRole.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "statictext") return "text";
  if (lower === "rootwebarea" || lower === "webarea") return "RootWebArea";
  if (lower === "iframe" || lower === "iframepresentational") return "iframe";
  if (lower === "image") return "img";
  return lower;
}

function lookupMetadata(metadata, backendNodeId) {
  if (metadata == null || backendNodeId == null) return null;
  if (metadata instanceof Map) {
    return metadata.get(backendNodeId) ?? metadata.get(String(backendNodeId)) ?? null;
  }
  if (typeof metadata === "object") {
    return metadata[backendNodeId] ?? metadata[String(backendNodeId)] ?? null;
  }
  return null;
}

function hasSubtreeHiddenReason(axNode) {
  if (!Array.isArray(axNode?.ignoredReasons)) return false;
  for (const reason of axNode.ignoredReasons) {
    const name = typeof reason?.name === "string" ? reason.name : "";
    if (!SUBTREE_HIDDEN_IGNORED_REASONS.has(name)) continue;
    const val = extractAxValue(reason?.value);
    if (val !== false) return true;
  }
  return false;
}

function parseBooleanish(value) {
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  return undefined;
}

function parseTriState(value) {
  if (value === true || value === "true") return "true";
  if (value === "mixed") return "mixed";
  if (value === false || value === "false") return "false";
  return undefined;
}

function computeIsValueSettable(role, props, meta) {
  if (parseBooleanish(props.get("disabled")) === true) return false;
  if (parseBooleanish(props.get("readonly")) === true) return false;

  if (parseBooleanish(props.get("settable")) === true) return true;

  const editable = props.get("editable");
  if (editable === true || editable === "plaintext" || editable === "richtext") {
    return true;
  }

  if (VALUE_SETTABLE_ROLES.has(role)) return true;

  const tagName = typeof meta?.tagName === "string" ? meta.tagName.toLowerCase() : "";
  const attrs = meta?.attributes && typeof meta.attributes === "object" ? meta.attributes : null;
  if (attrs) {
    const ce = attrs.contenteditable;
    if (ce === "" || ce === "true" || ce === "plaintext-only") return true;
  }
  if (tagName === "textarea" || tagName === "select") return true;
  if (tagName === "input") {
    const inputType = String(attrs?.type || "text").toLowerCase();
    return !NON_SETTABLE_INPUT_TYPES.has(inputType);
  }
  return false;
}

function computeActionDescriptions(props) {
  const actions = [];
  const expanded = parseBooleanish(props.get("expanded"));
  if (expanded === false) actions.push("Expand");
  else if (expanded === true) actions.push("Collapse");

  const rawActions = props.get("actions");
  if (Array.isArray(rawActions)) {
    for (const item of rawActions) {
      const text = typeof item === "string" ? item : extractAxValue(item);
      if (typeof text === "string" && text && !actions.includes(text)) {
        actions.push(text);
      }
    }
  }
  return actions;
}

function computeStates(role, props, meta, isValueSettable) {
  const attrs = meta?.attributes && typeof meta.attributes === "object" ? meta.attributes : null;
  const focused = parseBooleanish(props.get("focused")) === true;
  const disabled = parseBooleanish(props.get("disabled")) === true;
  const readonly = parseBooleanish(props.get("readonly")) === true;
  const required = parseBooleanish(props.get("required")) === true;
  const selected = parseBooleanish(props.get("selected")) === true;
  const modal = parseBooleanish(props.get("modal")) === true;
  const multiselectable = parseBooleanish(props.get("multiselectable")) === true;
  const checked = parseTriState(props.get("checked"));
  const pressed = parseTriState(props.get("pressed"));
  const expanded = parseBooleanish(props.get("expanded"));

  const rawEditable = props.get("editable");
  let editable = null;
  if (rawEditable === true || rawEditable === "plaintext") editable = "plaintext";
  else if (rawEditable === "richtext") editable = "richtext";
  else if (attrs && (attrs.contenteditable === "" || attrs.contenteditable === "true" || attrs.contenteditable === "plaintext-only")) {
    editable = "plaintext";
  }

  const rawLevel = props.get("level");
  const level = Number.isInteger(rawLevel) && rawLevel > 0 ? rawLevel : null;

  const rawInvalid = props.get("invalid");
  const invalid = rawInvalid && rawInvalid !== "false" && rawInvalid !== false ? String(rawInvalid) : null;

  const rawUrl = props.get("url") ?? (role === "link" ? attrs?.href : undefined);
  const url = typeof rawUrl === "string" && rawUrl.trim() ? truncateText(rawUrl, MAX_URL_CHARS) : null;

  const states = {
    focused,
    disabled,
    readonly,
    required,
    selected,
    modal,
    multiselectable,
    checked: checked === "true" || checked === "mixed" ? checked : null,
    pressed: pressed === "true" || pressed === "mixed" ? pressed : null,
    expanded: expanded !== undefined ? expanded : null,
    editable,
    level,
    invalid,
    url,
    isEditableProp: Boolean(editable || isValueSettable),
  };
  return states;
}

function hasMeaningfulState(states, actionDescriptions) {
  return Boolean(
    states.focused ||
    states.disabled ||
    states.readonly ||
    states.required ||
    states.selected ||
    states.modal ||
    states.multiselectable ||
    states.checked ||
    states.pressed ||
    states.expanded !== null ||
    states.editable ||
    states.level !== null ||
    states.invalid ||
    states.url ||
    actionDescriptions.length > 0,
  );
}

function isRedundantWrapper(node) {
  if (node.javaScriptDialog) return false;
  if (node.overlay === "auto") return false;
  if (node.role === "iframe") return false;
  if (node.isOptionElement) return false;
  if (node.isValueSettable) return false;
  if (INTERACTIVE_ROLES.has(node.role)) return false;

  if (STRUCTURAL_CONTAINER_ROLES.has(node.role)) {
    return (
      !node.name &&
      !node.value &&
      !node.description &&
      !hasMeaningfulState(node.states, node.actionDescriptions)
    );
  }

  // Collapse unnamed, stateless paragraphs only when they wrap a single non-text
  // element or have no content at all; keep paragraphs that carry text directly.
  if (node.role === "paragraph") {
    if (node.name || node.value || hasMeaningfulState(node.states, node.actionDescriptions)) {
      return false;
    }
    return node.children.length === 0;
  }

  return false;
}

function buildSyntheticDialogDocument(tab, documents, jsDialog) {
  const mainDoc = documents.find((doc) => !doc?.frame?.parentFrameId) ?? documents[0] ?? null;
  const frame = mainDoc?.frame ?? {
    frameId: "main",
    parentFrameId: null,
    target: { tabId: tab.id },
    loaderId: null,
    ownerBackendNodeId: null,
    size: null,
  };
  const dialogType = String(jsDialog?.type || "alert");
  const message = normalizeWhitespace(jsDialog?.message ?? "");
  const defaultPrompt = String(jsDialog?.defaultPrompt ?? "");

  const dialogMeta = (action) => ({
    action,
    kind: action,
    dialogType,
    message,
    defaultPrompt,
  });

  const children = [];
  if (message) {
    children.push({
      identityKey: `dialog:${frame.frameId}:message`,
      backendNodeId: null,
      frameId: frame.frameId,
      target: frame.target ?? { tabId: tab.id },
      role: "text",
      name: truncateText(message, MAX_NAME_CHARS),
      value: "",
      description: "",
      states: {
        focused: false,
        disabled: false,
        readonly: false,
        required: false,
        selected: false,
        modal: false,
        multiselectable: false,
        checked: null,
        pressed: null,
        expanded: null,
        editable: null,
        level: null,
        invalid: null,
        url: null,
        isEditableProp: false,
      },
      isValueSettable: false,
      actionDescriptions: [],
      isOptionElement: false,
      children: [],
    });
  }

  if (dialogType === "prompt") {
    children.push({
      identityKey: `dialog:${frame.frameId}:prompt`,
      backendNodeId: null,
      frameId: frame.frameId,
      target: frame.target ?? { tabId: tab.id },
      role: "textbox",
      name: "Prompt input",
      value: truncateText(defaultPrompt, MAX_VALUE_CHARS),
      description: "",
      states: {
        focused: true,
        disabled: false,
        readonly: false,
        required: false,
        selected: false,
        modal: false,
        multiselectable: false,
        checked: null,
        pressed: null,
        expanded: null,
        editable: null,
        level: null,
        invalid: null,
        url: null,
        isEditableProp: true,
      },
      isValueSettable: true,
      actionDescriptions: [],
      isOptionElement: false,
      javaScriptDialog: dialogMeta("prompt"),
      children: [],
    });
  }

  children.push({
    identityKey: `dialog:${frame.frameId}:accept`,
    backendNodeId: null,
    frameId: frame.frameId,
    target: frame.target ?? { tabId: tab.id },
    role: "button",
    name: dialogType === "beforeunload" ? "Leave" : "OK",
    value: "",
    description: "",
    states: {
      focused: dialogType !== "prompt",
      disabled: false,
      readonly: false,
      required: false,
      selected: false,
      modal: false,
      multiselectable: false,
      checked: null,
      pressed: null,
      expanded: null,
      editable: null,
      level: null,
      invalid: null,
      url: null,
      isEditableProp: false,
    },
    isValueSettable: false,
    actionDescriptions: [],
    isOptionElement: false,
    javaScriptDialog: dialogMeta("accept"),
    children: [],
  });

  if (dialogType === "confirm" || dialogType === "prompt" || dialogType === "beforeunload") {
    children.push({
      identityKey: `dialog:${frame.frameId}:dismiss`,
      backendNodeId: null,
      frameId: frame.frameId,
      target: frame.target ?? { tabId: tab.id },
      role: "button",
      name: "Cancel",
      value: "",
      description: "",
      states: {
        focused: false,
        disabled: false,
        readonly: false,
        required: false,
        selected: false,
        modal: false,
        multiselectable: false,
        checked: null,
        pressed: null,
        expanded: null,
        editable: null,
        level: null,
        invalid: null,
        url: null,
        isEditableProp: false,
      },
      isValueSettable: false,
      actionDescriptions: [],
      isOptionElement: false,
      javaScriptDialog: dialogMeta("dismiss"),
      children: [],
    });
  }

  return [
    {
      identityKey: `dialog:${frame.frameId}:root:${dialogType}`,
      backendNodeId: null,
      frameId: frame.frameId,
      target: frame.target ?? { tabId: tab.id },
      role: "alertdialog",
      name: `JavaScript ${dialogType}`,
      value: "",
      description: "",
      states: {
        focused: false,
        disabled: false,
        readonly: false,
        required: false,
        selected: false,
        modal: true,
        multiselectable: false,
        checked: null,
        pressed: null,
        expanded: null,
        editable: null,
        level: null,
        invalid: null,
        url: null,
        isEditableProp: false,
      },
      isValueSettable: false,
      actionDescriptions: [],
      isOptionElement: false,
      children,
    },
  ];
}

function buildDocumentTree(doc, childDocsByOwner, childDocsByFrameId, attachedChildFrameIds, fallbackTabId) {
  const frame = doc?.frame ?? {};
  const frameId = String(frame.frameId || "main");
  const target = frame.target ?? (fallbackTabId != null ? { tabId: fallbackTabId } : {});
  const nodes = Array.isArray(doc?.nodes) ? doc.nodes : [];
  if (nodes.length === 0) return [];

  const nodesById = new Map();
  const childIdsReferenced = new Set();
  for (const raw of nodes) {
    if (!raw || raw.nodeId == null) continue;
    const id = String(raw.nodeId);
    nodesById.set(id, raw);
    if (Array.isArray(raw.childIds)) {
      for (const cid of raw.childIds) childIdsReferenced.add(String(cid));
    }
  }

  // Locate document root(s): nodes with no parentId or not referenced as a child.
  const roots = [];
  for (const raw of nodes) {
    if (!raw || raw.nodeId == null) continue;
    const id = String(raw.nodeId);
    const hasKnownParent = raw.parentId != null && nodesById.has(String(raw.parentId));
    if (!hasKnownParent && !childIdsReferenced.has(id)) {
      roots.push(raw);
    }
  }
  if (roots.length === 0 && nodes[0]) {
    roots.push(nodes[0]);
  }

  const visited = new Set();

  function visit(rawNode) {
    if (!rawNode || rawNode.nodeId == null) return [];
    const nodeId = String(rawNode.nodeId);
    if (visited.has(nodeId)) return [];
    visited.add(nodeId);

    const rawRole = String(extractAxValue(rawNode.role) ?? "");
    const lowerRawRole = rawRole.toLowerCase();

    if (ALWAYS_PRUNE_ROLES.has(lowerRawRole)) {
      return [];
    }

    if (rawNode.ignored === true && hasSubtreeHiddenReason(rawNode)) {
      return [];
    }

    const backendNodeId = Number.isInteger(rawNode.backendDOMNodeId)
      ? rawNode.backendDOMNodeId
      : (Number.isInteger(rawNode.backendNodeId) ? rawNode.backendNodeId : null);

    // Gather child normalized nodes from AX childIds.
    const childResults = [];
    if (Array.isArray(rawNode.childIds)) {
      for (const cid of rawNode.childIds) {
        const childRaw = nodesById.get(String(cid));
        if (childRaw) {
          childResults.push(...visit(childRaw));
        }
      }
    }

    // Graft child frame documents owned by this iframe node.
    if (backendNodeId != null) {
      const ownerKey = `${frameId}:${backendNodeId}`;
      const ownedDocs = childDocsByOwner.get(ownerKey) || childDocsByOwner.get(`*:${backendNodeId}`);
      if (ownedDocs) {
        for (const childDoc of ownedDocs) {
          const cfId = String(childDoc.frame?.frameId || "");
          if (cfId && !attachedChildFrameIds.has(cfId)) {
            attachedChildFrameIds.add(cfId);
            childResults.push(
              ...buildDocumentTree(childDoc, childDocsByOwner, childDocsByFrameId, attachedChildFrameIds, fallbackTabId),
            );
          }
        }
      }
    }

    if (typeof rawNode.frameId === "string" && rawNode.frameId !== frameId) {
      const matchedDoc = childDocsByFrameId.get(rawNode.frameId);
      if (matchedDoc && !attachedChildFrameIds.has(rawNode.frameId)) {
        attachedChildFrameIds.add(rawNode.frameId);
        childResults.push(
          ...buildDocumentTree(matchedDoc, childDocsByOwner, childDocsByFrameId, attachedChildFrameIds, fallbackTabId),
        );
      }
    }

    // Hoist children of ignored nodes and RootWebArea wrappers.
    if (rawNode.ignored === true || ROOT_ROLES.has(lowerRawRole)) {
      return childResults;
    }

    const role = canonicalRole(rawRole);
    const props = extractProperties(rawNode);
    const meta = lookupMetadata(doc.metadata, backendNodeId);
    const rawName = extractAxValue(rawNode.name);
    const name = rawName != null ? truncateText(rawName, MAX_NAME_CHARS) : "";

    // Drop empty/whitespace-only text nodes.
    if (role === "text" && !name) {
      return [];
    }

    const rawValue = extractAxValue(rawNode.value);
    let value = "";
    if (rawValue != null && rawValue !== "") {
      value = truncateText(rawValue, MAX_VALUE_CHARS);
    }

    const rawDesc = extractAxValue(rawNode.description);
    const description = rawDesc != null ? truncateText(rawDesc, MAX_DESC_CHARS) : "";

    const isValueSettable = computeIsValueSettable(role, props, meta);
    const actionDescriptions = computeActionDescriptions(props);
    const states = computeStates(role, props, meta, isValueSettable);
    const isOptionElement = role === "option" || String(meta?.tagName || "").toLowerCase() === "option";

    // Avoid duplicating the accessible name as a redundant child StaticText.
    let finalChildren = childResults;
    if (name && finalChildren.length > 0) {
      const allText = finalChildren.every((child) => child.role === "text" && child.children.length === 0);
      if (allText) {
        const combinedText = normalizeWhitespace(finalChildren.map((child) => child.name).join(" "));
        if (combinedText.toLowerCase() === name.toLowerCase()) {
          finalChildren = [];
        }
      }
    }

    const identityKey = backendNodeId != null
      ? `b:${frameId}:${backendNodeId}`
      : `n:${frameId}:${nodeId}`;

    const normalized = {
      identityKey,
      backendNodeId,
      frameId,
      target,
      role,
      name,
      value: value && (isValueSettable || role === "slider" || role === "spinbutton" || role === "progressbar" || value !== name)
        ? value
        : "",
      description: description && description !== name ? description : "",
      states,
      overlay: meta?.overlay ?? null,
      isValueSettable,
      actionDescriptions,
      isOptionElement,
      children: finalChildren,
    };

    if (isRedundantWrapper(normalized)) {
      return normalized.children;
    }

    return [normalized];
  }

  const result = [];
  for (const root of roots) {
    result.push(...visit(root));
  }
  return result;
}

/**
 * Normalize raw CDP Accessibility + DOMSnapshot documents (or an active JS
 * dialog) into a clean, pruned, frame-stitched snapshot structure.
 */
export function normalizeAxSnapshot({ tab = {}, documents = [], warnings = [], jsDialog = null } = {}) {
  const tabId = tab?.id ?? tab?.tabId ?? 0;
  const title = String(tab?.title ?? "");
  const url = String(tab?.url ?? "");
  const cleanWarnings = Array.isArray(warnings) ? warnings.filter(Boolean).map(String) : [];

  const docs = Array.isArray(documents) ? documents : [];
  const mainDoc = docs.find((doc) => !doc?.frame?.parentFrameId) ?? docs[0] ?? null;
  const mainFrameId = String(mainDoc?.frame?.frameId || "main");
  const mainLoaderId = mainDoc?.frame?.loaderId ? String(mainDoc.frame.loaderId) : "";

  const documentKey = jsDialog
    ? `tab:${tabId}:dialog:${jsDialog.type || "alert"}:${mainFrameId}:${mainLoaderId}`
    : (mainLoaderId
      ? `tab:${tabId}:frame:${mainFrameId}:loader:${mainLoaderId}`
      : `tab:${tabId}:frame:${mainFrameId}:url:${url}`);

  let roots;
  if (jsDialog) {
    roots = buildSyntheticDialogDocument({ id: tabId, title, url }, docs, jsDialog);
  } else if (docs.length === 0) {
    roots = [];
  } else {
    const childDocs = docs.filter((doc) => doc !== mainDoc);
    const childDocsByOwner = new Map();
    const childDocsByFrameId = new Map();

    for (const childDoc of childDocs) {
      const cf = childDoc?.frame;
      if (!cf) continue;
      if (cf.frameId) childDocsByFrameId.set(String(cf.frameId), childDoc);
      if (Number.isInteger(cf.ownerBackendNodeId)) {
        const key = `${cf.parentFrameId ? String(cf.parentFrameId) : "*"}:${cf.ownerBackendNodeId}`;
        const list = childDocsByOwner.get(key) || [];
        list.push(childDoc);
        childDocsByOwner.set(key, list);
      }
    }

    const attachedChildFrameIds = new Set([mainFrameId]);
    roots = buildDocumentTree(mainDoc, childDocsByOwner, childDocsByFrameId, attachedChildFrameIds, tabId);

    // Append any child documents whose owner iframe node wasn't present in the parent AX tree.
    for (const childDoc of childDocs) {
      const cfId = String(childDoc?.frame?.frameId || "");
      if (cfId && attachedChildFrameIds.has(cfId)) continue;
      if (cfId) attachedChildFrameIds.add(cfId);
      const childRoots = buildDocumentTree(childDoc, childDocsByOwner, childDocsByFrameId, attachedChildFrameIds, tabId);
      if (childRoots.length === 0) continue;
      roots.push({
        identityKey: `iframe:${cfId || "subframe"}`,
        backendNodeId: Number.isInteger(childDoc?.frame?.ownerBackendNodeId) ? childDoc.frame.ownerBackendNodeId : null,
        frameId: String(childDoc?.frame?.parentFrameId || mainFrameId),
        target: childDoc?.frame?.target ?? { tabId },
        role: "iframe",
        name: truncateText(childDoc?.frame?.name || "", MAX_NAME_CHARS),
        value: "",
        description: "",
        states: {
          focused: false,
          disabled: false,
          readonly: false,
          required: false,
          selected: false,
          modal: false,
          multiselectable: false,
          checked: null,
          pressed: null,
          expanded: null,
          editable: null,
          level: null,
          invalid: null,
          url: childDoc?.frame?.url ? truncateText(childDoc.frame.url, MAX_URL_CHARS) : null,
          isEditableProp: false,
        },
        isValueSettable: false,
        actionDescriptions: [],
        isOptionElement: false,
        children: childRoots,
      });
    }
  }

  return {
    tab: { id: tabId, title, url },
    documentKey,
    warnings: cleanWarnings,
    jsDialog: jsDialog ? { ...jsDialog } : null,
    roots,
  };
}

function formatNodeLine(idx, node) {
  const parts = [`[${idx}]`, node.role];
  if (node.name) parts.push(JSON.stringify(node.name));
  if (node.value) parts.push(`value=${JSON.stringify(node.value)}`);

  const s = node.states;
  if (s.level !== null) parts.push(`level=${s.level}`);
  if (s.focused) parts.push("focused");
  if (s.disabled) parts.push("disabled");
  if (s.readonly) parts.push("readonly");
  if (s.required) parts.push("required");
  if (s.editable) parts.push(s.editable === "richtext" ? "editable=richtext" : "editable");
  if (s.checked) parts.push(s.checked === "mixed" ? "checked=mixed" : "checked");
  if (s.pressed) parts.push(s.pressed === "mixed" ? "pressed=mixed" : "pressed");
  if (s.selected) parts.push("selected");
  if (s.expanded !== null) parts.push(`expanded=${s.expanded}`);
  if (s.modal) parts.push("modal");
  if (s.multiselectable) parts.push("multiselectable");
  if (s.invalid) parts.push(`invalid=${JSON.stringify(s.invalid)}`);
  if (s.url) parts.push(`url=${JSON.stringify(s.url)}`);
  if (node.description) parts.push(`description=${JSON.stringify(node.description)}`);
  if (node.actionDescriptions.length > 0) {
    parts.push(`actions=[${node.actionDescriptions.join(", ")}]`);
  }

  return parts.join(" ");
}

/**
 * Compact sorted integer IDs into range strings, e.g. [1,2,3,5,7,8] -> "1-3, 5, 7-8".
 */
export function compactIdRanges(ids) {
  const sorted = [...new Set(ids)].filter(Number.isInteger).sort((a, b) => a - b);
  if (sorted.length === 0) return "";
  const ranges = [];
  let start = sorted[0];
  let end = sorted[0];
  for (let i = 1; i < sorted.length; i += 1) {
    const val = sorted[i];
    if (val === end + 1) {
      end = val;
    } else {
      ranges.push(start === end ? String(start) : `${start}-${end}`);
      start = val;
      end = val;
    }
  }
  ranges.push(start === end ? String(start) : `${start}-${end}`);
  return ranges.join(", ");
}

function formatHeader(snapshot, focusedNode) {
  const lines = [
    `Browser tab: ${snapshot.tab.id}, Title: ${JSON.stringify(snapshot.tab.title)}, URL: ${JSON.stringify(snapshot.tab.url)}.`,
  ];
  if (snapshot.warnings.length > 0) {
    lines.push(`Warnings: ${snapshot.warnings.join("; ")}`);
  }
  if (focusedNode) {
    const namePart = focusedNode.name ? ` ${JSON.stringify(focusedNode.name)}` : "";
    lines.push(`The focused UI element is [${focusedNode.id}] ${focusedNode.role}${namePart}.`);
  }
  return lines;
}

/**
 * Build a revision from a normalized snapshot, optionally computing an
 * incremental diff against `previousRevision` when on the same documentKey.
 */
export function buildAxRevision(
  previousRevision,
  snapshot,
  { mode = "auto", minSavedRatio = 0.15, minSavedBytes = 200 } = {},
) {
  const sameDocument = Boolean(
    previousRevision &&
    previousRevision.documentKey === snapshot.documentKey &&
    previousRevision._meta,
  );

  const prevIdentityToId = sameDocument ? previousRevision._meta.identityToId : new Map();
  const prevRenderedById = sameDocument ? previousRevision._meta.renderedById : new Map();
  let nextId = sameDocument ? previousRevision._meta.nextId : 1;

  // Disambiguate rare duplicate identity keys within a single snapshot.
  const usedIdentityCounts = new Map();
  const identityToId = new Map();
  const nodesByIndex = new Map();
  const renderedById = new Map();
  const flatNodes = [];

  let focusedNode = null;

  function assignTree(nodes, depth, parentId) {
    for (const node of nodes) {
      const baseKey = node.identityKey;
      const seenCount = usedIdentityCounts.get(baseKey) || 0;
      usedIdentityCounts.set(baseKey, seenCount + 1);
      const uniqueKey = seenCount === 0 ? baseKey : `${baseKey}#${seenCount}`;

      let id;
      if (sameDocument && prevIdentityToId.has(uniqueKey)) {
        id = prevIdentityToId.get(uniqueKey);
      } else {
        id = nextId;
        nextId += 1;
      }

      identityToId.set(uniqueKey, id);

      const entry = {
        id,
        backendNodeId: node.backendNodeId,
        frameId: node.frameId,
        target: node.target,
        role: node.role,
        name: node.name,
        isValueSettable: Boolean(node.isValueSettable),
        actionDescriptions: [...node.actionDescriptions],
        isOptionElement: Boolean(node.isOptionElement),
        ...(node.javaScriptDialog ? { javaScriptDialog: { ...node.javaScriptDialog } } : {}),
      };
      nodesByIndex.set(id, entry);

      const line = formatNodeLine(id, node);
      const signature = `${parentId ?? "root"}|${depth}|${line}`;
      const flatRecord = { id, parentId, depth, line, signature, node: entry };
      renderedById.set(id, flatRecord);
      flatNodes.push(flatRecord);

      if (node.states.focused && !focusedNode) {
        focusedNode = entry;
      }

      if (node.children.length > 0) {
        assignTree(node.children, depth + 1, id);
      }
    }
  }

  assignTree(snapshot.roots || [], 0, null);

  const headerLines = formatHeader(snapshot, focusedNode);
  const fullTreeLines = flatNodes.map((record) => `${"  ".repeat(record.depth)}${record.line}`);
  const fullText = [...headerLines, ...fullTreeLines].join("\n");

  let text = fullText;
  let isDiff = false;

  if (sameDocument && mode !== "full") {
    const addedIds = new Set();
    const changedIds = new Set();
    const removedIds = [];

    for (const record of flatNodes) {
      const prev = prevRenderedById.get(record.id);
      if (!prev) {
        addedIds.add(record.id);
      } else if (prev.signature !== record.signature) {
        changedIds.add(record.id);
      }
    }

    for (const prevId of prevRenderedById.keys()) {
      if (!renderedById.has(prevId)) {
        removedIds.push(prevId);
      }
    }

    const noTreeChanges = addedIds.size === 0 && changedIds.size === 0 && removedIds.length === 0;

    if (noTreeChanges) {
      text = [...headerLines, "There has been no change in the accessibility tree."].join("\n");
      isDiff = true;
    } else {
      // Include ancestor chain for every added or changed node so placement is unambiguous.
      const includedIds = new Set();
      for (const id of [...addedIds, ...changedIds]) {
        let cursor = renderedById.get(id);
        while (cursor && !includedIds.has(cursor.id)) {
          includedIds.add(cursor.id);
          cursor = cursor.parentId != null ? renderedById.get(cursor.parentId) : null;
        }
      }

      const diffBodyLines = [];
      for (const record of flatNodes) {
        if (!includedIds.has(record.id)) continue;
        const prefix = addedIds.has(record.id)
          ? "+ "
          : (changedIds.has(record.id) ? "~ " : "  ");
        diffBodyLines.push(`${prefix}${"  ".repeat(record.depth)}${record.line}`);
      }

      if (removedIds.length > 0) {
        diffBodyLines.push(`Removed element IDs: ${compactIdRanges(removedIds)}`);
      }

      const diffText = [...headerLines, ...diffBodyLines].join("\n");
      if (mode === "diff") {
        text = diffText;
        isDiff = true;
      } else {
        const fullBytes = utf8ByteLength(fullText);
        const diffBytes = utf8ByteLength(diffText);
        const savedBytes = fullBytes - diffBytes;
        const savedRatio = fullBytes > 0 ? savedBytes / fullBytes : 0;
        if (savedBytes >= minSavedBytes && savedRatio >= minSavedRatio) {
          text = diffText;
          isDiff = true;
        }
      }
    }
  }

  const id = `axrev_${nextRevisionSeq++}`;

  const revision = {
    id,
    documentKey: snapshot.documentKey,
    text,
    isDiff,
    nodesByIndex,
    elementCount: nodesByIndex.size,
    identityForElement(idx) {
      const numeric = Number(idx);
      if (!Number.isInteger(numeric)) return null;
      return nodesByIndex.get(numeric) ?? null;
    },
    isValueSettableForElement(idx) {
      const numeric = Number(idx);
      if (!Number.isInteger(numeric)) return false;
      return Boolean(nodesByIndex.get(numeric)?.isValueSettable);
    },
  };

  Object.defineProperty(revision, "_meta", {
    value: {
      identityToId,
      renderedById,
      nextId,
    },
    enumerable: false,
  });

  return revision;
}
