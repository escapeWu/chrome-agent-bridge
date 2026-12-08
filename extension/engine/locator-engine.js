/**
 * Clean-room Playwright-Style Locator Engine for Chrome Agent Bridge.
 *
 * Uses CDP `Page.createIsolatedWorld` (cached per `(target, frameId)` and
 * invalidated on navigation/context destruction) plus `Runtime.evaluate` and
 * `Runtime.callFunctionOn` to resolve CSS, text, ARIA role, label, placeholder,
 * testid, xpath, `>>` chained selectors, and `nth`/`first`/`last` filters with
 * actionability polling.
 */

import { captureTabScreenshot } from "./screenshot-engine.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_INTERVAL_MS = 50;
const DEFAULT_WORLD_NAME = "cab_locator_world";
const VALID_WAIT_STATES = new Set(["visible", "hidden", "attached", "detached", "enabled", "editable"]);
const VALID_QUERY_OPS = new Set([
  "count",
  "textContent",
  "innerText",
  "allTextContents",
  "getAttribute",
  "isVisible",
  "isEnabled",
  "evaluate",
  "domSnapshot",
  "elementScreenshot",
]);

function codedError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details !== undefined) error.details = details;
  return error;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeCdpEventArgs(arg1, arg2, arg3) {
  if (typeof arg2 === "string") {
    const source = arg1 && typeof arg1 === "object" ? arg1 : {};
    return {
      source,
      tabId: source.tabId,
      sessionId: source.sessionId,
      method: arg2,
      params: arg3 && typeof arg3 === "object" ? arg3 : {},
    };
  }
  const ev = arg1 && typeof arg1 === "object" ? arg1 : {};
  const source = ev.source && typeof ev.source === "object"
    ? ev.source
    : { tabId: ev.tabId, sessionId: ev.sessionId };
  return {
    source,
    tabId: ev.tabId ?? source.tabId,
    sessionId: ev.sessionId ?? source.sessionId,
    method: ev.method,
    params: ev.params && typeof ev.params === "object" ? ev.params : {},
  };
}

function normalizeDetachedTabId(arg1) {
  if (typeof arg1 === "number") return arg1;
  if (arg1 && typeof arg1 === "object") {
    if (typeof arg1.tabId === "number") return arg1.tabId;
    if (typeof arg1.source?.tabId === "number") return arg1.source.tabId;
  }
  return null;
}

function targetKeyFor(target) {
  return `${target.tabId}:${target.sessionId || "root"}`;
}

function isStaleContextError(error) {
  const msg = String(error?.message || error || "");
  return /cannot find context|execution context was destroyed|context with specified id|no execution context/i.test(msg);
}

function unescapeQuoted(str) {
  let out = "";
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] === "\\" && i + 1 < str.length) {
      i += 1;
      const ch = str[i];
      if (ch === "n") out += "\n";
      else if (ch === "t") out += "\t";
      else if (ch === "r") out += "\r";
      else out += ch;
    } else {
      out += str[i];
    }
  }
  return out;
}

/**
 * Split a selector string on top-level `>>` combinators while respecting
 * quotes, brackets, parentheses, and regex literals.
 *
 * @param {string} selector
 * @returns {string[]}
 */
export function splitSelectorChain(selector) {
  if (typeof selector !== "string" || selector.trim().length === 0) {
    throw codedError("invalid_selector", "selector must be a non-empty string");
  }
  const parts = [];
  let current = "";
  let quote = null;
  let bracketDepth = 0;
  let parenDepth = 0;
  let inRegex = false;

  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i];
    if (quote) {
      current += ch;
      if (ch === "\\" && i + 1 < selector.length) {
        i += 1;
        current += selector[i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (inRegex) {
      current += ch;
      if (ch === "\\" && i + 1 < selector.length) {
        i += 1;
        current += selector[i];
      } else if (ch === "/") {
        inRegex = false;
      }
      continue;
    }
    if (ch === "\"" || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "/" && current.endsWith("=") && !/^\s*xpath\s*=/i.test(current)) {
      inRegex = true;
      current += ch;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
      current += ch;
      continue;
    }
    if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      current += ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      current += ch;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      current += ch;
      continue;
    }
    if (bracketDepth === 0 && parenDepth === 0 && ch === ">" && selector[i + 1] === ">") {
      const trimmed = current.trim();
      if (!trimmed) {
        throw codedError("invalid_selector", `Empty segment in chained selector: ${selector}`);
      }
      parts.push(trimmed);
      current = "";
      i += 1;
      continue;
    }
    current += ch;
  }

  if (quote) {
    throw codedError("invalid_selector", `Unterminated string literal in selector: ${selector}`);
  }
  const tail = current.trim();
  if (!tail) {
    throw codedError("invalid_selector", `Trailing >> in selector: ${selector}`);
  }
  parts.push(tail);
  return parts;
}

/**
 * Parse a text matcher value: `"exact"`, `"exact"i`, `/regex/flags`, or substring.
 *
 * @param {string} raw
 * @param {{ defaultQuotedExact?: boolean }} [opts]
 */
export function parseTextMatcher(raw, { defaultQuotedExact = true } = {}) {
  const trimmed = String(raw ?? "").trim();
  if (trimmed.length === 0) {
    throw codedError("invalid_selector", "Text matcher cannot be empty");
  }
  if (trimmed.startsWith("/")) {
    let end = -1;
    for (let i = 1; i < trimmed.length; i += 1) {
      if (trimmed[i] === "\\") {
        i += 1;
        continue;
      }
      if (trimmed[i] === "/") {
        end = i;
        break;
      }
    }
    if (end > 0) {
      const pattern = trimmed.slice(1, end);
      const flags = trimmed.slice(end + 1);
      if (!/^[dgimsuvy]*$/.test(flags)) {
        throw codedError("invalid_selector", `Invalid regex flags in selector: ${trimmed}`);
      }
      try {
        // Validate regex syntax eagerly.
        new RegExp(pattern, flags);
      } catch (err) {
        throw codedError("invalid_selector", `Invalid regex in selector: ${err.message}`);
      }
      return { mode: "regex", pattern, flags };
    }
  }
  const first = trimmed[0];
  if (first === "\"" || first === "'") {
    let end = -1;
    for (let i = 1; i < trimmed.length; i += 1) {
      if (trimmed[i] === "\\") {
        i += 1;
        continue;
      }
      if (trimmed[i] === first) {
        end = i;
        break;
      }
    }
    if (end === -1) {
      throw codedError("invalid_selector", `Unterminated quoted value: ${trimmed}`);
    }
    const inner = unescapeQuoted(trimmed.slice(1, end));
    const suffix = trimmed.slice(end + 1).trim();
    if (suffix === "i" || suffix === "I") {
      return { mode: defaultQuotedExact ? "exact" : "substring", value: inner, caseSensitive: false };
    }
    if (suffix === "s" || suffix === "S" || suffix === "") {
      return { mode: defaultQuotedExact ? "exact" : "substring", value: inner, caseSensitive: true };
    }
    throw codedError("invalid_selector", `Unexpected suffix "${suffix}" after quoted matcher`);
  }
  return { mode: "substring", value: trimmed, caseSensitive: false };
}

function parseRoleSelectorBody(body) {
  const trimmed = body.trim();
  if (!trimmed) {
    throw codedError("invalid_selector", "role= selector requires a role name");
  }
  const roleMatch = /^([a-zA-Z][\w-]*)(.*)$/.exec(trimmed);
  if (!roleMatch) {
    throw codedError("invalid_selector", `Invalid role selector: role=${body}`);
  }
  const role = roleMatch[1].toLowerCase();
  let rest = roleMatch[2].trim();
  const spec = { engine: "role", role };

  while (rest.length > 0) {
    if (!rest.startsWith("[")) {
      throw codedError("invalid_selector", `Unexpected token in role selector: ${rest}`);
    }
    // Find matching closing bracket outside quotes/regex.
    let closeIdx = -1;
    let quote = null;
    let inRegex = false;
    for (let i = 1; i < rest.length; i += 1) {
      const ch = rest[i];
      if (quote) {
        if (ch === "\\") { i += 1; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (inRegex) {
        if (ch === "\\") { i += 1; continue; }
        if (ch === "/") inRegex = false;
        continue;
      }
      if (ch === "\"" || ch === "'") { quote = ch; continue; }
      if (ch === "/" && rest[i - 1] === "=") { inRegex = true; continue; }
      if (ch === "]") { closeIdx = i; break; }
    }
    if (closeIdx === -1) {
      throw codedError("invalid_selector", `Unclosed attribute bracket in role selector: role=${body}`);
    }
    const attrExpr = rest.slice(1, closeIdx).trim();
    rest = rest.slice(closeIdx + 1).trim();

    const opMatch = /^([a-zA-Z_-]+)\s*(\*=|=)?\s*(.*)$/.exec(attrExpr);
    if (!opMatch) {
      throw codedError("invalid_selector", `Invalid attribute in role selector: [${attrExpr}]`);
    }
    const attrName = opMatch[1].toLowerCase();
    const operator = opMatch[2] || "";
    const rawVal = opMatch[3].trim();

    if (attrName === "name") {
      if (!operator || !rawVal) {
        throw codedError("invalid_selector", "role name attribute requires a value");
      }
      spec.name = parseTextMatcher(rawVal, { defaultQuotedExact: operator !== "*=" });
    } else if (attrName === "level") {
      const level = Number(rawVal.replace(/^["']|["']$/g, ""));
      if (!Number.isInteger(level) || level < 1 || level > 6) {
        throw codedError("invalid_selector", `Invalid heading level: ${rawVal}`);
      }
      spec.level = level;
    } else if (attrName === "checked" || attrName === "pressed") {
      const cleaned = rawVal.replace(/^["']|["']$/g, "").toLowerCase();
      if (!operator || cleaned === "true") spec[attrName] = true;
      else if (cleaned === "false") spec[attrName] = false;
      else if (cleaned === "mixed") spec[attrName] = "mixed";
      else throw codedError("invalid_selector", `Invalid ${attrName} value: ${rawVal}`);
    } else if (attrName === "disabled" || attrName === "expanded" || attrName === "selected" || attrName === "include-hidden") {
      const cleaned = rawVal.replace(/^["']|["']$/g, "").toLowerCase();
      const key = attrName === "include-hidden" ? "includeHidden" : attrName;
      if (!operator || cleaned === "true") spec[key] = true;
      else if (cleaned === "false") spec[key] = false;
      else throw codedError("invalid_selector", `Invalid ${attrName} value: ${rawVal}`);
    } else if (attrName === "exact") {
      const cleaned = rawVal.replace(/^["']|["']$/g, "").toLowerCase();
      spec.exact = !operator || cleaned === "true";
    } else {
      throw codedError("invalid_selector", `Unsupported role attribute: ${attrName}`);
    }
  }

  if (spec.name && spec.exact === false && spec.name.mode === "exact") {
    spec.name = { ...spec.name, mode: "substring", caseSensitive: false };
  }
  return spec;
}

/**
 * Parse a single selector segment into an engine step object.
 *
 * @param {string} segment
 */
export function parseSelectorSegment(segment) {
  const trimmed = String(segment ?? "").trim();
  if (!trimmed) {
    throw codedError("invalid_selector", "Selector segment cannot be empty");
  }
  if (trimmed === "first") return { engine: "nth", index: 0 };
  if (trimmed === "last") return { engine: "nth", index: -1 };
  if (trimmed.startsWith("nth=")) {
    const rawIdx = trimmed.slice(4).trim();
    if (!/^-?\d+$/.test(rawIdx)) {
      throw codedError("invalid_selector", `Invalid nth index: ${rawIdx}`);
    }
    return { engine: "nth", index: Number.parseInt(rawIdx, 10) };
  }
  if (trimmed.startsWith("css=")) {
    const expr = trimmed.slice(4).trim();
    if (!expr) throw codedError("invalid_selector", "css= selector cannot be empty");
    return { engine: "css", selector: expr };
  }
  if (trimmed.startsWith("text=")) {
    return { engine: "text", matcher: parseTextMatcher(trimmed.slice(5), { defaultQuotedExact: true }) };
  }
  if (trimmed.startsWith("role=")) {
    return parseRoleSelectorBody(trimmed.slice(5));
  }
  if (trimmed.startsWith("label=")) {
    return { engine: "label", matcher: parseTextMatcher(trimmed.slice(6), { defaultQuotedExact: true }) };
  }
  if (trimmed.startsWith("placeholder=")) {
    return { engine: "placeholder", matcher: parseTextMatcher(trimmed.slice(12), { defaultQuotedExact: true }) };
  }
  if (trimmed.startsWith("testid=") || trimmed.startsWith("data-testid=")) {
    const raw = trimmed.startsWith("testid=") ? trimmed.slice(7).trim() : trimmed.slice(12).trim();
    if (!raw) throw codedError("invalid_selector", "testid= selector cannot be empty");
    const first = raw[0];
    const value = (first === "\"" || first === "'") && raw.endsWith(first) && raw.length >= 2
      ? unescapeQuoted(raw.slice(1, -1))
      : raw;
    return { engine: "testid", value };
  }
  if (trimmed.startsWith("xpath=")) {
    const expr = trimmed.slice(6).trim();
    if (!expr) throw codedError("invalid_selector", "xpath= selector cannot be empty");
    return { engine: "xpath", expression: expr };
  }
  if (trimmed.startsWith("//") || trimmed.startsWith("(//") || trimmed.startsWith("./")) {
    return { engine: "xpath", expression: trimmed };
  }
  return { engine: "css", selector: trimmed };
}

export function parseSelectorChain(selector) {
  return splitSelectorChain(selector).map(parseSelectorSegment);
}

/**
 * Self-contained DOM script executed inside the page's CDP isolated world
 * (or directly in unit tests with a simulated `env = { document, window }`).
 *
 * IMPORTANT: Must not reference any module-level closures because it is
 * serialized with `.toString()` and evaluated inside Chrome isolated worlds.
 */
export function runLocatorScript(payload, env) {
  const doc = (env && env.document) || globalThis.document;
  const win = (env && env.window) || globalThis.window || globalThis;

  function normSpace(str) {
    return String(str ?? "").replace(/\s+/g, " ").trim();
  }

  function matchText(actual, matcher) {
    const text = normSpace(actual);
    if (!matcher) return true;
    if (matcher.mode === "regex") {
      try {
        return new RegExp(matcher.pattern, matcher.flags || "").test(text);
      } catch {
        return false;
      }
    }
    const target = normSpace(matcher.value);
    if (matcher.mode === "exact") {
      return matcher.caseSensitive
        ? text === target
        : text.toLowerCase() === target.toLowerCase();
    }
    return matcher.caseSensitive
      ? text.includes(target)
      : text.toLowerCase().includes(target.toLowerCase());
  }

  function getAttr(el, name) {
    if (!el || typeof el.getAttribute !== "function") return null;
    return el.getAttribute(name);
  }

  function tagOf(el) {
    return String(el?.tagName || "").toUpperCase();
  }

  function collectAllElements(root) {
    const list = [];
    const seen = new Set();
    const visit = (node) => {
      if (!node) return;
      if (node.nodeType === 1 && node !== root) {
        if (!seen.has(node)) {
          seen.add(node);
          list.push(node);
        }
      }
      const children = node.children || [];
      for (let i = 0; i < children.length; i += 1) {
        visit(children[i]);
      }
      if (node.shadowRoot) {
        visit(node.shadowRoot);
      }
    };
    if (root === doc) {
      if (doc.documentElement) {
        seen.add(doc.documentElement);
        list.push(doc.documentElement);
        visit(doc.documentElement);
      }
    } else {
      visit(root);
    }
    return list;
  }

  function getComputed(el) {
    if (win && typeof win.getComputedStyle === "function") {
      try {
        return win.getComputedStyle(el);
      } catch {
        return null;
      }
    }
    return el?.style || null;
  }

  function isElementHiddenByAriaOrStyle(el) {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (getAttr(cur, "aria-hidden") === "true" || cur.hidden === true) return true;
      const st = getComputed(cur);
      if (st && (st.display === "none" || st.visibility === "hidden" || st.visibility === "collapse")) {
        return true;
      }
      cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
    }
    return false;
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.isConnected === false) return false;
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.hidden === true) return false;
      const st = getComputed(cur);
      if (st) {
        if (st.display === "none") return false;
        if (cur === el && (st.visibility === "hidden" || st.visibility === "collapse")) return false;
        if (st.opacity === "0") return false;
      }
      cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
    }
    if (typeof el.getClientRects === "function") {
      const rects = el.getClientRects();
      if (rects && rects.length === 0) return false;
    }
    if (typeof el.getBoundingClientRect === "function") {
      const rect = el.getBoundingClientRect();
      if (rect && rect.width <= 0 && rect.height <= 0) return false;
    }
    return true;
  }

  function isEnabled(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.disabled === true) return false;
    if (getAttr(el, "aria-disabled") === "true") return false;
    let cur = el.parentElement;
    while (cur && cur.nodeType === 1) {
      if (tagOf(cur) === "FIELDSET" && cur.disabled === true) {
        const firstLegend = cur.querySelector ? cur.querySelector("legend") : null;
        if (!firstLegend || !(firstLegend === el || (firstLegend.contains && firstLegend.contains(el)))) {
          return false;
        }
      }
      cur = cur.parentElement;
    }
    return true;
  }

  function isEditable(el) {
    if (!el || !isEnabled(el)) return false;
    const tag = tagOf(el);
    if (tag === "TEXTAREA") {
      return !el.readOnly && getAttr(el, "aria-readonly") !== "true";
    }
    if (tag === "INPUT") {
      const type = String(el.type || getAttr(el, "type") || "text").toLowerCase();
      const nonTextTypes = new Set([
        "button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit",
      ]);
      if (nonTextTypes.has(type)) return false;
      // Password fields ARE explicitly editable and allowed!
      return !el.readOnly && getAttr(el, "aria-readonly") !== "true";
    }
    if (el.isContentEditable === true || getAttr(el, "contenteditable") === "" || getAttr(el, "contenteditable") === "true" || getAttr(el, "contenteditable") === "plaintext-only") {
      return true;
    }
    const role = (getAttr(el, "role") || "").toLowerCase();
    if (role === "textbox" || role === "searchbox" || role === "spinbutton" || role === "combobox") {
      return getAttr(el, "aria-readonly") !== "true";
    }
    return false;
  }

  function textOfElement(el) {
    const tag = tagOf(el);
    if (tag === "INPUT") {
      const type = String(el.type || getAttr(el, "type") || "text").toLowerCase();
      if (type === "button" || type === "submit" || type === "reset") {
        return normSpace(el.value || getAttr(el, "value") || "");
      }
    }
    const raw = typeof el.innerText === "string" ? el.innerText : (el.textContent || "");
    return normSpace(raw);
  }

  function labelTextExcludingControl(labelEl, controlEl) {
    if (!labelEl) return "";
    if (!controlEl || labelEl === controlEl) return normSpace(labelEl.textContent || "");
    const parts = [];
    const walk = (node) => {
      if (!node || node === controlEl) return;
      if (node.nodeType === 3) {
        parts.push(node.nodeValue || "");
        return;
      }
      if (node.nodeType === 1) {
        const t = tagOf(node);
        if (t === "SCRIPT" || t === "STYLE") return;
        const children = node.childNodes || [];
        for (let i = 0; i < children.length; i += 1) walk(children[i]);
      }
    };
    walk(labelEl);
    return normSpace(parts.join(" "));
  }

  function associatedLabelTexts(el) {
    const texts = [];
    const tag = tagOf(el);
    const labelable = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "BUTTON" || tag === "METER" || tag === "OUTPUT" || tag === "PROGRESS";
    if (labelable) {
      if (el.labels && el.labels.length > 0) {
        for (let i = 0; i < el.labels.length; i += 1) {
          const t = labelTextExcludingControl(el.labels[i], el);
          if (t) texts.push(t);
        }
      } else {
        const id = el.id || getAttr(el, "id");
        if (id && doc.querySelectorAll) {
          const labels = doc.querySelectorAll("label[for]");
          for (let i = 0; i < labels.length; i += 1) {
            if (getAttr(labels[i], "for") === id) {
              const t = labelTextExcludingControl(labels[i], el);
              if (t) texts.push(t);
            }
          }
        }
        let parent = el.parentElement;
        while (parent && parent.nodeType === 1) {
          if (tagOf(parent) === "LABEL") {
            const t = labelTextExcludingControl(parent, el);
            if (t) texts.push(t);
            break;
          }
          parent = parent.parentElement;
        }
      }
    }
    return texts;
  }

  function accessibleName(el) {
    const labelledBy = getAttr(el, "aria-labelledby");
    if (labelledBy && doc.getElementById) {
      const parts = labelledBy.trim().split(/\s+/).map((id) => {
        const ref = doc.getElementById(id);
        return ref ? normSpace(ref.textContent || "") : "";
      }).filter(Boolean);
      if (parts.length > 0) return parts.join(" ");
    }
    const ariaLabel = getAttr(el, "aria-label");
    if (ariaLabel && ariaLabel.trim()) return normSpace(ariaLabel);

    const labels = associatedLabelTexts(el);
    if (labels.length > 0) return labels.join(" ");

    const tag = tagOf(el);
    if (tag === "IMG" || tag === "AREA") {
      const alt = getAttr(el, "alt");
      if (alt != null) return normSpace(alt);
    }
    if (tag === "INPUT") {
      const type = String(el.type || getAttr(el, "type") || "text").toLowerCase();
      if (type === "image") {
        const alt = getAttr(el, "alt");
        if (alt) return normSpace(alt);
      }
      if (type === "button" || type === "submit" || type === "reset") {
        const val = el.value || getAttr(el, "value");
        if (val) return normSpace(val);
        if (type === "submit") return "Submit";
        if (type === "reset") return "Reset";
      }
      const placeholder = getAttr(el, "placeholder");
      if (placeholder) return normSpace(placeholder);
    }
    if (tag === "TEXTAREA") {
      const placeholder = getAttr(el, "placeholder");
      if (placeholder) return normSpace(placeholder);
    }
    const title = getAttr(el, "title");
    if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") {
      const text = textOfElement(el);
      if (text) return text;
    }
    if (title) return normSpace(title);
    return "";
  }

  function implicitRole(el) {
    const explicit = getAttr(el, "role");
    if (explicit && explicit.trim()) {
      return explicit.trim().split(/\s+/)[0].toLowerCase();
    }
    const tag = tagOf(el);
    switch (tag) {
      case "BUTTON": return "button";
      case "A":
      case "AREA":
        return getAttr(el, "href") != null ? "link" : "";
      case "INPUT": {
        const type = String(el.type || getAttr(el, "type") || "text").toLowerCase();
        if (type === "button" || type === "submit" || type === "reset" || type === "image") return "button";
        if (type === "checkbox") return "checkbox";
        if (type === "radio") return "radio";
        if (type === "range") return "slider";
        if (type === "number") return "spinbutton";
        if (type === "search") return "searchbox";
        if (type === "hidden") return "";
        return "textbox";
      }
      case "TEXTAREA": return "textbox";
      case "SELECT": {
        const size = Number(getAttr(el, "size") || 0);
        return (el.multiple || size > 1) ? "listbox" : "combobox";
      }
      case "OPTION": return "option";
      case "H1": case "H2": case "H3": case "H4": case "H5": case "H6": return "heading";
      case "IMG": return getAttr(el, "alt") === "" ? "presentation" : "img";
      case "DIALOG": return "dialog";
      case "UL": case "OL": case "MENU": return "list";
      case "LI": return "listitem";
      case "NAV": return "navigation";
      case "MAIN": return "main";
      case "FORM": return "form";
      case "ARTICLE": return "article";
      case "ASIDE": return "complementary";
      case "HEADER": return "banner";
      case "FOOTER": return "contentinfo";
      case "SECTION": return accessibleName(el) ? "region" : "";
      case "TABLE": return "table";
      case "TR": return "row";
      case "TD": return "cell";
      case "TH": return getAttr(el, "scope") === "row" ? "rowheader" : "columnheader";
      case "PROGRESS": return "progressbar";
      case "SUMMARY": return "button";
      default: return "";
    }
  }

  function headingLevel(el) {
    const ariaLevel = getAttr(el, "aria-level");
    if (ariaLevel != null) {
      const parsed = Number.parseInt(ariaLevel, 10);
      if (Number.isInteger(parsed)) return parsed;
    }
    const m = /^H([1-6])$/.exec(tagOf(el));
    return m ? Number.parseInt(m[1], 10) : null;
  }

  function checkedState(el) {
    const aria = getAttr(el, "aria-checked");
    if (aria === "true") return true;
    if (aria === "false") return false;
    if (aria === "mixed") return "mixed";
    if (tagOf(el) === "INPUT") {
      if (el.indeterminate) return "mixed";
      return Boolean(el.checked);
    }
    return false;
  }

  function isLabelableControl(el) {
    const tag = tagOf(el);
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    if (el.isContentEditable === true) return true;
    const role = (getAttr(el, "role") || "").toLowerCase();
    return role === "textbox" || role === "searchbox" || role === "combobox" || role === "checkbox" || role === "radio" || role === "switch" || role === "spinbutton" || role === "slider";
  }

  function queryStep(roots, step) {
    if (step.engine === "nth") {
      if (roots.length === 0) return [];
      const idx = step.index < 0 ? roots.length + step.index : step.index;
      return idx >= 0 && idx < roots.length ? [roots[idx]] : [];
    }

    const out = [];
    const seen = new Set();
    const pushUnique = (el) => {
      if (el && el.nodeType === 1 && !seen.has(el)) {
        seen.add(el);
        out.push(el);
      }
    };

    for (let r = 0; r < roots.length; r += 1) {
      const root = roots[r];
      const searchRoots = root && root.shadowRoot ? [root, root.shadowRoot] : [root];

      if (step.engine === "css") {
        for (let s = 0; s < searchRoots.length; s += 1) {
          const sr = searchRoots[s];
          if (sr && typeof sr.querySelectorAll === "function") {
            const found = sr.querySelectorAll(step.selector);
            for (let i = 0; i < found.length; i += 1) pushUnique(found[i]);
          }
        }
        continue;
      }

      if (step.engine === "testid") {
        const candidates = collectAllElements(root);
        for (let i = 0; i < candidates.length; i += 1) {
          if (getAttr(candidates[i], "data-testid") === step.value) {
            pushUnique(candidates[i]);
          }
        }
        continue;
      }

      if (step.engine === "placeholder") {
        const candidates = collectAllElements(root);
        for (let i = 0; i < candidates.length; i += 1) {
          const ph = getAttr(candidates[i], "placeholder");
          if (ph != null && matchText(ph, step.matcher)) {
            pushUnique(candidates[i]);
          }
        }
        continue;
      }

      if (step.engine === "label") {
        const candidates = collectAllElements(root);
        for (let i = 0; i < candidates.length; i += 1) {
          const el = candidates[i];
          if (!isLabelableControl(el)) continue;
          let matched = false;
          const labelTexts = associatedLabelTexts(el);
          for (let j = 0; j < labelTexts.length; j += 1) {
            if (matchText(labelTexts[j], step.matcher)) {
              matched = true;
              break;
            }
          }
          if (!matched) {
            const ariaLabel = getAttr(el, "aria-label");
            if (ariaLabel && matchText(ariaLabel, step.matcher)) matched = true;
          }
          if (!matched) {
            const labelledBy = getAttr(el, "aria-labelledby");
            if (labelledBy && doc.getElementById) {
              const joined = labelledBy.trim().split(/\s+/).map((id) => {
                const ref = doc.getElementById(id);
                return ref ? normSpace(ref.textContent || "") : "";
              }).filter(Boolean).join(" ");
              if (joined && matchText(joined, step.matcher)) matched = true;
            }
          }
          if (matched) pushUnique(el);
        }
        continue;
      }

      if (step.engine === "role") {
        const candidates = collectAllElements(root);
        for (let i = 0; i < candidates.length; i += 1) {
          const el = candidates[i];
          if (!step.includeHidden && isElementHiddenByAriaOrStyle(el)) continue;
          if (implicitRole(el) !== step.role) continue;
          if (step.name && !matchText(accessibleName(el), step.name)) continue;
          if (step.level != null && headingLevel(el) !== step.level) continue;
          if (step.disabled !== undefined && (!isEnabled(el)) !== step.disabled) continue;
          if (step.checked !== undefined && checkedState(el) !== step.checked) continue;
          if (step.expanded !== undefined) {
            const exp = getAttr(el, "aria-expanded") === "true" || (tagOf(el) === "DETAILS" && Boolean(el.open));
            if (exp !== step.expanded) continue;
          }
          if (step.selected !== undefined) {
            const sel = getAttr(el, "aria-selected") === "true" || (tagOf(el) === "OPTION" && Boolean(el.selected));
            if (sel !== step.selected) continue;
          }
          if (step.pressed !== undefined) {
            const rawPressed = getAttr(el, "aria-pressed");
            const pressedVal = rawPressed === "mixed" ? "mixed" : rawPressed === "true";
            if (pressedVal !== step.pressed) continue;
          }
          pushUnique(el);
        }
        continue;
      }

      if (step.engine === "text") {
        const candidates = collectAllElements(root);
        const rawMatches = [];
        for (let i = 0; i < candidates.length; i += 1) {
          const el = candidates[i];
          const t = tagOf(el);
          if (t === "SCRIPT" || t === "STYLE" || t === "NOSCRIPT") continue;
          if (matchText(textOfElement(el), step.matcher)) {
            rawMatches.push(el);
          }
        }
        // Keep deepest (leaf-most) matches so ancestors containing the text do not shadow the button/link.
        const matchSet = new Set(rawMatches);
        for (let i = 0; i < rawMatches.length; i += 1) {
          const el = rawMatches[i];
          let hasMatchingDescendant = false;
          for (let j = 0; j < rawMatches.length; j += 1) {
            if (i === j) continue;
            if (typeof el.contains === "function" && el.contains(rawMatches[j])) {
              hasMatchingDescendant = true;
              break;
            }
          }
          if (!hasMatchingDescendant && matchSet.has(el)) {
            pushUnique(el);
          }
        }
        continue;
      }

      if (step.engine === "xpath") {
        if (typeof doc.evaluate === "function") {
          const snapshotType = (win.XPathResult && win.XPathResult.ORDERED_NODE_SNAPSHOT_TYPE) || 7;
          const result = doc.evaluate(step.expression, root, null, snapshotType, null);
          const len = result ? result.snapshotLength : 0;
          for (let i = 0; i < len; i += 1) {
            const node = result.snapshotItem(i);
            if (node && node.nodeType === 1) pushUnique(node);
          }
        }
      }
    }

    return out;
  }

  function resolveChain(steps) {
    let current = [doc];
    for (let i = 0; i < steps.length; i += 1) {
      current = queryStep(current, steps[i]);
      if (current.length === 0) break;
    }
    return current;
  }

  function scrollIntoViewCenter(el) {
    if (el && typeof el.scrollIntoView === "function") {
      try {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      } catch {
        try { el.scrollIntoView(true); } catch { /* ignore */ }
      }
    }
  }

  function isHitForElement(el, hit) {
    if (!hit) return false;
    if (hit === el) return true;
    if (typeof el.contains === "function" && el.contains(hit)) return true;
    if (typeof hit.contains === "function" && hit.contains(el)) return true;
    if (el.labels && el.labels.length > 0) {
      for (let i = 0; i < el.labels.length; i += 1) {
        if (hit === el.labels[i] || (el.labels[i].contains && el.labels[i].contains(hit))) return true;
      }
    }
    return false;
  }

  function findHittablePoint(el, force) {
    scrollIntoViewCenter(el);
    const rect = typeof el.getBoundingClientRect === "function"
      ? el.getBoundingClientRect()
      : { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
    const vw = Number(win.innerWidth) || 1280;
    const vh = Number(win.innerHeight) || 720;

    const left = Math.max(0, Math.min(vw, rect.left));
    const top = Math.max(0, Math.min(vh, rect.top));
    const right = Math.max(0, Math.min(vw, rect.left + rect.width));
    const bottom = Math.max(0, Math.min(vh, rect.top + rect.height));
    const cx = right > left ? (left + right) / 2 : rect.left + rect.width / 2;
    const cy = bottom > top ? (top + bottom) / 2 : rect.top + rect.height / 2;

    if (force || typeof doc.elementFromPoint !== "function") {
      return { ok: true, x: cx, y: cy, rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height } };
    }

    const samplePoints = [
      [cx, cy],
      [left + (right - left) * 0.25, top + (bottom - top) * 0.25],
      [left + (right - left) * 0.75, top + (bottom - top) * 0.25],
      [left + (right - left) * 0.25, top + (bottom - top) * 0.75],
      [left + (right - left) * 0.75, top + (bottom - top) * 0.75],
    ];
    let lastHitDesc = "none";
    for (let i = 0; i < samplePoints.length; i += 1) {
      const [px, py] = samplePoints[i];
      if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
      const hit = doc.elementFromPoint(px, py);
      if (isHitForElement(el, hit)) {
        return { ok: true, x: px, y: py, rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height } };
      }
      if (hit) {
        lastHitDesc = `${String(hit.tagName || "").toLowerCase()}${hit.id ? `#${hit.id}` : ""}`;
      }
    }
    return {
      ok: false,
      reason: "obscured",
      obscuredBy: lastHitDesc,
      x: cx,
      y: cy,
    };
  }

  function dispatchInputEvents(el, data) {
    try {
      const InputEv = win.InputEvent || globalThis.InputEvent;
      const Ev = win.Event || globalThis.Event;
      if (typeof InputEv === "function") {
        el.dispatchEvent(new InputEv("beforeinput", { bubbles: true, cancelable: true, composed: true, inputType: "insertText", data }));
        el.dispatchEvent(new InputEv("input", { bubbles: true, composed: true, inputType: "insertText", data }));
      } else if (typeof Ev === "function") {
        el.dispatchEvent(new Ev("input", { bubbles: true }));
      }
      if (typeof Ev === "function") {
        el.dispatchEvent(new Ev("change", { bubbles: true }));
      }
    } catch {
      // Best-effort synthetic event dispatch.
    }
  }

  const matched = resolveChain(payload.steps || []);
  const first = matched[0] || null;
  const op = payload.op;

  if (op === "resolveElement") {
    return first;
  }

  if (op === "count") {
    return { ok: true, count: matched.length };
  }

  if (op === "allTextContents") {
    return { ok: true, value: matched.map((el) => el.textContent ?? "") };
  }

  if (op === "isVisible") {
    return { ok: true, value: Boolean(first && isVisible(first)) };
  }

  if (op === "isEnabled") {
    return { ok: true, value: Boolean(first && isEnabled(first)) };
  }

  if (op === "checkState") {
    const state = payload.state || "visible";
    if (state === "detached") {
      return { ok: matched.length === 0, reason: matched.length === 0 ? "detached" : "still_attached" };
    }
    if (state === "hidden") {
      const hidden = !first || !isVisible(first);
      return { ok: hidden, reason: hidden ? "hidden" : "still_visible" };
    }
    if (!first) return { ok: false, reason: "not_found" };
    if (state === "attached") return { ok: true, reason: "attached" };
    if (state === "visible") return { ok: isVisible(first), reason: isVisible(first) ? "visible" : "not_visible" };
    if (state === "enabled") {
      if (!isVisible(first)) return { ok: false, reason: "not_visible" };
      return { ok: isEnabled(first), reason: isEnabled(first) ? "enabled" : "disabled" };
    }
    if (state === "editable") {
      if (!isVisible(first)) return { ok: false, reason: "not_visible" };
      return { ok: isEditable(first), reason: isEditable(first) ? "editable" : "not_editable" };
    }
    return { ok: false, reason: "invalid_state" };
  }

  if (!first) {
    return { ok: false, retryable: true, reason: "not_found" };
  }

  if (op === "textContent") {
    return { ok: true, value: first.textContent ?? null };
  }

  if (op === "innerText") {
    return { ok: true, value: typeof first.innerText === "string" ? first.innerText : (first.textContent ?? null) };
  }

  if (op === "getAttribute") {
    return { ok: true, value: getAttr(first, payload.name) };
  }

  if (op === "domSnapshot") {
    const rect = typeof first.getBoundingClientRect === "function"
      ? first.getBoundingClientRect()
      : { left: 0, top: 0, width: 0, height: 0 };
    const attrs = {};
    if (first.attributes) {
      for (let i = 0; i < first.attributes.length; i += 1) {
        const a = first.attributes[i];
        attrs[a.name] = a.value;
      }
    }
    return {
      ok: true,
      value: {
        tag: tagOf(first).toLowerCase(),
        id: first.id || "",
        className: typeof first.className === "string" ? first.className : "",
        role: implicitRole(first),
        name: accessibleName(first),
        attributes: attrs,
        text: textOfElement(first),
        visible: isVisible(first),
        enabled: isEnabled(first),
        editable: isEditable(first),
        rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
        childCount: first.children ? first.children.length : 0,
        outerHTML: typeof first.outerHTML === "string" ? first.outerHTML.slice(0, 4_000) : "",
      },
    };
  }

  if (op === "prepareScreenshotClip") {
    if (!isVisible(first)) return { ok: false, retryable: true, reason: "not_visible" };
    scrollIntoViewCenter(first);
    const rect = typeof first.getBoundingClientRect === "function"
      ? first.getBoundingClientRect()
      : null;
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      return { ok: false, retryable: true, reason: "zero_rect" };
    }
    const scrollX = Number(win.scrollX ?? win.pageXOffset ?? 0) || 0;
    const scrollY = Number(win.scrollY ?? win.pageYOffset ?? 0) || 0;
    return {
      ok: true,
      clip: {
        x: Math.max(0, rect.left + scrollX),
        y: Math.max(0, rect.top + scrollY),
        width: Math.max(1, rect.width),
        height: Math.max(1, rect.height),
        scale: 1,
      },
    };
  }

  if (op === "prepareClick") {
    const force = Boolean(payload.force);
    if (!force) {
      if (!isVisible(first)) return { ok: false, retryable: true, reason: "not_visible" };
      if (!isEnabled(first)) return { ok: false, retryable: true, reason: "disabled" };
    }
    const hit = findHittablePoint(first, force);
    if (!hit.ok) {
      return { ok: false, retryable: true, reason: hit.reason, obscuredBy: hit.obscuredBy };
    }
    return { ok: true, x: hit.x, y: hit.y, rect: hit.rect, tag: tagOf(first).toLowerCase() };
  }

  if (op === "focus") {
    if (!isVisible(first)) return { ok: false, retryable: true, reason: "not_visible" };
    if (payload.requireEditable ? !isEditable(first) : !isEnabled(first)) {
      return { ok: false, retryable: true, reason: payload.requireEditable ? "not_editable" : "disabled" };
    }
    scrollIntoViewCenter(first);
    if (typeof first.focus === "function") first.focus();
    return { ok: true, tag: tagOf(first).toLowerCase(), editable: isEditable(first) };
  }

  if (op === "fill") {
    if (!isVisible(first)) return { ok: false, retryable: true, reason: "not_visible" };
    if (!isEditable(first)) return { ok: false, retryable: true, reason: "not_editable" };
    scrollIntoViewCenter(first);
    if (typeof first.focus === "function") first.focus();

    const value = String(payload.value ?? "");
    const replace = payload.replace !== false;
    const tag = tagOf(first);

    if (tag === "INPUT" || tag === "TEXTAREA") {
      const nextValue = replace ? value : `${String(first.value ?? "")}${value}`;
      try {
        const proto = tag === "TEXTAREA"
          ? (win.HTMLTextAreaElement && win.HTMLTextAreaElement.prototype)
          : (win.HTMLInputElement && win.HTMLInputElement.prototype);
        const desc = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
        if (desc && typeof desc.set === "function") {
          desc.set.call(first, nextValue);
        } else {
          first.value = nextValue;
        }
        dispatchInputEvents(first, value);
        if (String(first.value ?? "") === nextValue) {
          return { ok: true, method: "native_setter", value: nextValue, needsCdpInsert: false };
        }
      } catch {
        // Fall through to CDP Input.insertText fallback.
      }
      if (replace && typeof first.select === "function") {
        try { first.select(); } catch { /* ignore */ }
      }
      return { ok: true, method: "cdp_fallback", needsCdpInsert: true, replace };
    }

    // Contenteditable or custom ARIA textbox: prepare selection and request CDP Input.insertText
    // (or direct textContent replacement when no CDP insert is needed).
    if (first.isContentEditable === true || getAttr(first, "contenteditable") === "" || getAttr(first, "contenteditable") === "true" || getAttr(first, "contenteditable") === "plaintext-only") {
      if (replace && typeof doc.createRange === "function" && typeof win.getSelection === "function") {
        try {
          const range = doc.createRange();
          range.selectNodeContents(first);
          const sel = win.getSelection();
          if (sel) {
            sel.removeAllRanges();
            sel.addRange(range);
          }
        } catch { /* ignore */ }
      }
      return { ok: true, method: "cdp_fallback", needsCdpInsert: true, replace, contentEditable: true };
    }

    return { ok: true, method: "cdp_fallback", needsCdpInsert: true, replace };
  }

  if (op === "selectOption") {
    if (!isVisible(first)) return { ok: false, retryable: true, reason: "not_visible" };
    if (!isEnabled(first)) return { ok: false, retryable: true, reason: "disabled" };
    if (tagOf(first) !== "SELECT") {
      return { ok: false, retryable: false, reason: "not_select_element" };
    }
    scrollIntoViewCenter(first);
    if (typeof first.focus === "function") first.focus();

    const specs = Array.isArray(payload.values) ? payload.values : [];
    const options = Array.from(first.options || []);
    const matchedOptions = [];

    for (let i = 0; i < specs.length; i += 1) {
      const spec = specs[i];
      let found = null;
      if (typeof spec === "string") {
        found = options.find((opt) => opt.value === spec)
          || options.find((opt) => normSpace(opt.label || opt.textContent || "") === normSpace(spec));
      } else if (spec && typeof spec === "object") {
        if (spec.value !== undefined) {
          found = options.find((opt) => opt.value === String(spec.value));
        } else if (spec.label !== undefined) {
          found = options.find((opt) => normSpace(opt.label || opt.textContent || "") === normSpace(spec.label));
        } else if (Number.isInteger(spec.index)) {
          found = options[spec.index] || null;
        }
      }
      if (!found) {
        return { ok: false, retryable: true, reason: "option_not_found" };
      }
      matchedOptions.push(found);
    }

    if (first.multiple) {
      const selectedSet = new Set(matchedOptions);
      for (let i = 0; i < options.length; i += 1) {
        options[i].selected = selectedSet.has(options[i]);
      }
    } else if (matchedOptions.length > 0) {
      for (let i = 0; i < options.length; i += 1) {
        options[i].selected = options[i] === matchedOptions[0];
      }
      first.value = matchedOptions[0].value;
    }

    const Ev = win.Event || globalThis.Event;
    if (typeof Ev === "function") {
      first.dispatchEvent(new Ev("input", { bubbles: true }));
      first.dispatchEvent(new Ev("change", { bubbles: true }));
    }
    return {
      ok: true,
      values: options.filter((opt) => opt.selected).map((opt) => opt.value),
    };
  }

  if (op === "inspectCheckable") {
    if (!isVisible(first)) return { ok: false, retryable: true, reason: "not_visible" };
    if (!isEnabled(first)) return { ok: false, retryable: true, reason: "disabled" };
    const tag = tagOf(first);
    const type = String(first.type || getAttr(first, "type") || "").toLowerCase();
    const role = (getAttr(first, "role") || "").toLowerCase();
    const isCheckable = (tag === "INPUT" && (type === "checkbox" || type === "radio"))
      || role === "checkbox" || role === "radio" || role === "switch";
    if (!isCheckable) {
      return { ok: false, retryable: false, reason: "not_checkable" };
    }
    const current = checkedState(first) === true;
    const hit = findHittablePoint(first, false);
    return {
      ok: true,
      checked: current,
      hitOk: hit.ok,
      x: hit.x,
      y: hit.y,
      reason: hit.reason,
    };
  }

  return { ok: false, retryable: false, reason: `unknown_op:${op}` };
}

export class LocatorEngine {
  /**
   * @param {object} [options]
   * @param {object} options.cdp
   * @param {object|null} [options.actionEngine]
   * @param {Function} [options.captureScreenshot]
   * @param {string} [options.worldName]
   * @param {number} [options.defaultTimeoutMs]
   * @param {number} [options.pollIntervalMs]
   */
  constructor({
    cdp,
    actionEngine = null,
    captureScreenshot = captureTabScreenshot,
    worldName = DEFAULT_WORLD_NAME,
    defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  } = {}) {
    if (!cdp || typeof cdp.call !== "function" || typeof cdp.ensureAttached !== "function") {
      throw codedError("invalid_cdp", "LocatorEngine requires a CDP client with ensureAttached and call");
    }
    this.cdp = cdp;
    this.actionEngine = actionEngine;
    this.captureScreenshot = captureScreenshot;
    this.worldName = worldName;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.pollIntervalMs = pollIntervalMs;

    /** @type {Map<string, { executionContextId: number, frameId: string, target: object }>} */
    this.worldCache = new Map();
    /** @type {Map<string, string>} */
    this.mainFrameCache = new Map();

    this._onCdpEvent = (arg1, arg2, arg3) => {
      const ev = normalizeCdpEventArgs(arg1, arg2, arg3);
      this._handleCdpEvent(ev);
    };
    this._onTabDetached = (arg1) => {
      const tabId = normalizeDetachedTabId(arg1);
      if (tabId != null) this.invalidateTab(tabId);
    };

    if (typeof this.cdp.on === "function") {
      this.cdp.on("event", this._onCdpEvent);
      this.cdp.on("tabDetached", this._onTabDetached);
    }
  }

  setActionEngine(actionEngine) {
    this.actionEngine = actionEngine;
  }

  dispose() {
    if (typeof this.cdp.off === "function") {
      this.cdp.off("event", this._onCdpEvent);
      this.cdp.off("tabDetached", this._onTabDetached);
    }
    this.worldCache.clear();
    this.mainFrameCache.clear();
  }

  _handleCdpEvent({ tabId, sessionId, method, params }) {
    if (!method) return;
    const tKey = tabId != null ? `${tabId}:${sessionId || "root"}` : null;

    if (method === "Page.frameNavigated") {
      const frame = params?.frame;
      if (!frame) return;
      if (!frame.parentId && tKey) {
        this._invalidateTargetKey(tKey);
      } else if (frame.id && tKey) {
        this.worldCache.delete(`${tKey}:${frame.id}`);
      }
      return;
    }

    if (method === "Page.frameDetached" && params?.frameId) {
      if (tKey) {
        this.worldCache.delete(`${tKey}:${params.frameId}`);
      } else {
        for (const key of this.worldCache.keys()) {
          if (key.endsWith(`:${params.frameId}`)) this.worldCache.delete(key);
        }
      }
      return;
    }

    if (method === "Runtime.executionContextDestroyed" && params?.executionContextId != null) {
      for (const [key, entry] of this.worldCache.entries()) {
        if (entry.executionContextId === params.executionContextId && (!tKey || key.startsWith(`${tKey}:`))) {
          this.worldCache.delete(key);
        }
      }
      return;
    }

    if (method === "Runtime.executionContextsCleared" && tKey) {
      this._invalidateTargetKey(tKey);
      return;
    }

    if (method === "Target.detachedFromTarget" && params?.sessionId) {
      const detachedSession = params.sessionId;
      for (const key of this.worldCache.keys()) {
        if (key.includes(`:${detachedSession}:`)) this.worldCache.delete(key);
      }
      for (const key of this.mainFrameCache.keys()) {
        if (key.endsWith(`:${detachedSession}`)) this.mainFrameCache.delete(key);
      }
    }
  }

  _invalidateTargetKey(tKey) {
    for (const key of this.worldCache.keys()) {
      if (key.startsWith(`${tKey}:`)) this.worldCache.delete(key);
    }
    this.mainFrameCache.delete(tKey);
  }

  invalidateTab(tabId) {
    const prefix = `${tabId}:`;
    for (const key of this.worldCache.keys()) {
      if (key.startsWith(prefix)) this.worldCache.delete(key);
    }
    for (const key of this.mainFrameCache.keys()) {
      if (key.startsWith(prefix)) this.mainFrameCache.delete(key);
    }
  }

  async _callTarget(target, method, params = {}, opts = {}) {
    if (typeof this.cdp.callTarget === "function") {
      return this.cdp.callTarget(target, method, params, opts);
    }
    return this.cdp.call(target.tabId, method, params, opts);
  }

  async ensureIsolatedWorld(tabId, { target = null, frameId = null, sessionId = "default", debuggerSessionId = null, timeoutMs } = {}) {
    await this.cdp.ensureAttached(tabId, { sessionId, debuggerSessionId, timeoutMs });
    const effectiveTarget = target || { tabId };
    const tKey = targetKeyFor(effectiveTarget);

    let effectiveFrameId = frameId || this.mainFrameCache.get(tKey) || null;
    if (!effectiveFrameId) {
      const tree = await this._callTarget(effectiveTarget, "Page.getFrameTree", {}, { timeoutMs });
      effectiveFrameId = tree?.frameTree?.frame?.id || null;
      if (!effectiveFrameId) {
        throw codedError("frame_not_found", `Unable to resolve main frameId for tab ${tabId}`);
      }
      this.mainFrameCache.set(tKey, effectiveFrameId);
    }

    const worldKey = `${tKey}:${effectiveFrameId}`;
    const cached = this.worldCache.get(worldKey);
    if (cached) return cached;

    const created = await this._callTarget(
      effectiveTarget,
      "Page.createIsolatedWorld",
      {
        frameId: effectiveFrameId,
        worldName: this.worldName,
        grantUniveralAccess: true,
      },
      { timeoutMs },
    );

    const executionContextId = created?.executionContextId;
    if (executionContextId == null) {
      throw codedError("isolated_world_failed", `Page.createIsolatedWorld did not return an executionContextId`);
    }

    const entry = { executionContextId, frameId: effectiveFrameId, target: effectiveTarget };
    this.worldCache.set(worldKey, entry);
    return entry;
  }

  async _evalScriptInWorld(tabId, payload, { target = null, frameId = null, sessionId = "default", debuggerSessionId = null, returnByValue = true, timeoutMs } = {}) {
    const expression = `(${runLocatorScript.toString()})(${JSON.stringify(payload)})`;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const world = await this.ensureIsolatedWorld(tabId, { target, frameId, sessionId, debuggerSessionId, timeoutMs });
      try {
        const res = await this._callTarget(
          world.target,
          "Runtime.evaluate",
          {
            contextId: world.executionContextId,
            expression,
            returnByValue,
            awaitPromise: true,
          },
          { timeoutMs },
        );
        if (res?.exceptionDetails) {
          const desc = res.exceptionDetails.exception?.description
            || res.exceptionDetails.text
            || "Locator script threw an exception";
          throw codedError("locator_eval_error", desc);
        }
        return { world, result: res?.result };
      } catch (err) {
        if (attempt === 1 && isStaleContextError(err)) {
          this.worldCache.delete(`${targetKeyFor(world.target)}:${world.frameId}`);
          continue;
        }
        throw err;
      }
    }
    throw codedError("locator_eval_error", "Failed to evaluate locator script");
  }

  async _pollScript(tabId, payload, { timeoutMs = this.defaultTimeoutMs, sessionId = "default", debuggerSessionId = null, selector, state } = {}) {
    const deadline = Date.now() + Math.max(0, Number(timeoutMs ?? this.defaultTimeoutMs));
    let lastReason = "not_found";
    let lastExtra = null;

    while (true) {
      const { result } = await this._evalScriptInWorld(tabId, payload, {
        sessionId,
        debuggerSessionId,
        returnByValue: true,
        timeoutMs: Math.max(500, deadline - Date.now()),
      });
      const val = result?.value;
      if (val && val.ok === true) return val;
      if (val && val.retryable === false) {
        throw codedError("locator_action_invalid", `Locator action "${payload.op}" failed: ${val.reason}`, {
          selector,
          reason: val.reason,
        });
      }
      lastReason = val?.reason || "not_found";
      lastExtra = val?.obscuredBy ? { obscuredBy: val.obscuredBy } : null;

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw codedError(
          "locator_timeout",
          `Timed out after ${timeoutMs}ms waiting for selector "${selector}" (${state || payload.op}: ${lastReason})`,
          { selector, state: state || payload.op, timeoutMs, lastReason, ...(lastExtra || {}) },
        );
      }
      await sleep(Math.min(this.pollIntervalMs, remaining));
    }
  }

  /**
   * Wait until the locator satisfies `state` (`visible`, `hidden`, `attached`, `detached`, `enabled`, `editable`).
   */
  async waitFor(tabId, { selector, state = "visible", timeoutMs = this.defaultTimeoutMs, sessionId = "default", debuggerSessionId = null } = {}) {
    if (!VALID_WAIT_STATES.has(state)) {
      throw codedError("invalid_request", `Unsupported waitFor state: ${state}`);
    }
    const steps = parseSelectorChain(selector);
    await this._pollScript(
      tabId,
      { op: "checkState", steps, state },
      { timeoutMs, sessionId, debuggerSessionId, selector, state },
    );
    return { matched: true, selector, state };
  }

  /**
   * Resolve a visible, enabled, hittable point for `selector` and delegate click to `actionEngine.clickPoint`.
   */
  async clickLocator(
    tabId,
    {
      selector,
      button = "left",
      clickCount = 1,
      modifiers = [],
      force = false,
      timeoutMs = this.defaultTimeoutMs,
      sessionId = "default",
      turnId = "default",
      debuggerSessionId = null,
      waitForArrival,
    } = {},
  ) {
    const steps = parseSelectorChain(selector);
    const prepared = await this._pollScript(
      tabId,
      { op: "prepareClick", steps, force: Boolean(force) },
      { timeoutMs, sessionId, debuggerSessionId, selector, state: force ? "attached" : "visible+enabled+hittable" },
    );

    if (this.actionEngine && typeof this.actionEngine.clickPoint === "function") {
      await this.actionEngine.clickPoint(tabId, {
        x: prepared.x,
        y: prepared.y,
        button,
        clickCount,
        modifiers,
        sessionId,
        turnId,
        debuggerSessionId,
        waitForArrival,
      });
    } else {
      throw codedError("action_engine_missing", "LocatorEngine.clickLocator requires actionEngine.clickPoint");
    }

    return {
      clicked: true,
      selector,
      point: { x: prepared.x, y: prepared.y },
      button,
      clickCount,
    };
  }

  /**
   * Focus and fill an editable element via native setter or CDP `Input.insertText` fallback.
   * Password inputs are explicitly supported and never rejected.
   */
  async fillLocator(
    tabId,
    {
      selector,
      value,
      replace = true,
      timeoutMs = this.defaultTimeoutMs,
      sessionId = "default",
      turnId = "default",
      debuggerSessionId = null,
    } = {},
  ) {
    if (value == null) {
      throw codedError("invalid_request", "fillLocator requires a value");
    }
    const textValue = String(value);
    const steps = parseSelectorChain(selector);
    const res = await this._pollScript(
      tabId,
      { op: "fill", steps, value: textValue, replace: replace !== false },
      { timeoutMs, sessionId, debuggerSessionId, selector, state: "editable" },
    );

    let method = res.method || "native_setter";
    if (res.needsCdpInsert) {
      method = "cdp_insert_text";
      if (replace !== false) {
        if (this.actionEngine && typeof this.actionEngine.dispatchKeyPress === "function") {
          await this.actionEngine.dispatchKeyPress(tabId, { keys: "ControlOrMeta+a", sessionId, debuggerSessionId });
          await this.actionEngine.dispatchKeyPress(tabId, { keys: "Backspace", sessionId, debuggerSessionId });
        } else {
          await this._callTarget({ tabId }, "Input.dispatchKeyEvent", {
            type: "rawKeyDown",
            key: "Backspace",
            code: "Backspace",
            windowsVirtualKeyCode: 8,
            nativeVirtualKeyCode: 8,
          });
          await this._callTarget({ tabId }, "Input.dispatchKeyEvent", {
            type: "keyUp",
            key: "Backspace",
            code: "Backspace",
            windowsVirtualKeyCode: 8,
            nativeVirtualKeyCode: 8,
          });
        }
      }
      if (textValue.length > 0) {
        if (this.actionEngine && typeof this.actionEngine.typeText === "function") {
          await this.actionEngine.typeText(tabId, { text: textValue, sessionId, debuggerSessionId });
        } else {
          await this._callTarget({ tabId }, "Input.insertText", { text: textValue });
        }
      }
    }

    return {
      filled: true,
      selector,
      length: textValue.length,
      replace: replace !== false,
      method,
      turnId,
    };
  }

  /**
   * Focus the located element and press a key or key chord.
   */
  async pressLocator(
    tabId,
    {
      selector,
      key,
      durationMs = 0,
      timeoutMs = this.defaultTimeoutMs,
      sessionId = "default",
      debuggerSessionId = null,
    } = {},
  ) {
    if (typeof key !== "string" || key.length === 0) {
      throw codedError("invalid_request", "pressLocator requires a non-empty key string");
    }
    const steps = parseSelectorChain(selector);
    await this._pollScript(
      tabId,
      { op: "focus", steps, requireEditable: false },
      { timeoutMs, sessionId, debuggerSessionId, selector, state: "enabled" },
    );

    if (this.actionEngine && typeof this.actionEngine.dispatchKeyPress === "function") {
      await this.actionEngine.dispatchKeyPress(tabId, { keys: key, durationMs, sessionId, debuggerSessionId });
    } else {
      throw codedError("action_engine_missing", "LocatorEngine.pressLocator requires actionEngine.dispatchKeyPress");
    }

    return { pressed: true, selector, key };
  }

  /**
   * Focus the located element and type text sequentially character by character.
   */
  async pressSequentially(
    tabId,
    {
      selector,
      text,
      delayMs = 0,
      timeoutMs = this.defaultTimeoutMs,
      sessionId = "default",
      debuggerSessionId = null,
    } = {},
  ) {
    if (typeof text !== "string") {
      throw codedError("invalid_request", "pressSequentially requires a text string");
    }
    const steps = parseSelectorChain(selector);
    await this._pollScript(
      tabId,
      { op: "focus", steps, requireEditable: true },
      { timeoutMs, sessionId, debuggerSessionId, selector, state: "editable" },
    );

    const chars = Array.from(text.replace(/\r\n/g, "\n").replace(/\r/g, "\n"));
    const perCharDelay = Math.max(0, Number(delayMs) || 0);

    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i];
      if (ch === "\n" || ch === "\t") {
        const specialKey = ch === "\n" ? "Enter" : "Tab";
        if (this.actionEngine && typeof this.actionEngine.dispatchKeyPress === "function") {
          await this.actionEngine.dispatchKeyPress(tabId, { keys: specialKey, sessionId, debuggerSessionId });
        } else {
          const vk = ch === "\n" ? 13 : 9;
          await this._callTarget({ tabId }, "Input.dispatchKeyEvent", {
            type: ch === "\n" ? "keyDown" : "rawKeyDown",
            key: specialKey,
            code: specialKey,
            windowsVirtualKeyCode: vk,
            nativeVirtualKeyCode: vk,
            ...(ch === "\n" ? { text: "\r" } : {}),
          });
          await this._callTarget({ tabId }, "Input.dispatchKeyEvent", {
            type: "keyUp",
            key: specialKey,
            code: specialKey,
            windowsVirtualKeyCode: vk,
            nativeVirtualKeyCode: vk,
          });
        }
      } else if (this.actionEngine && typeof this.actionEngine.dispatchKeyPress === "function" && ch.length === 1 && ch.charCodeAt(0) < 128) {
        await this.actionEngine.dispatchKeyPress(tabId, { keys: ch, sessionId, debuggerSessionId });
      } else {
        await this._callTarget({ tabId }, "Input.insertText", { text: ch });
      }
      if (perCharDelay > 0 && i < chars.length - 1) {
        await sleep(perCharDelay);
      }
    }

    return { typed: true, selector, length: text.length };
  }

  /**
   * Select option(s) on a `<select>` element by value, label, or index.
   */
  async selectOption(
    tabId,
    {
      selector,
      values,
      timeoutMs = this.defaultTimeoutMs,
      sessionId = "default",
      debuggerSessionId = null,
    } = {},
  ) {
    const normalizedValues = Array.isArray(values)
      ? values
      : (values != null ? [values] : []);
    if (normalizedValues.length === 0) {
      throw codedError("invalid_request", "selectOption requires at least one option value");
    }
    const steps = parseSelectorChain(selector);
    const res = await this._pollScript(
      tabId,
      { op: "selectOption", steps, values: normalizedValues },
      { timeoutMs, sessionId, debuggerSessionId, selector, state: "enabled" },
    );
    return { selected: true, selector, values: res.values || [] };
  }

  /**
   * Ensure a checkbox/radio/switch matches the requested `checked` state.
   */
  async setChecked(
    tabId,
    {
      selector,
      checked,
      timeoutMs = this.defaultTimeoutMs,
      sessionId = "default",
      turnId = "default",
      debuggerSessionId = null,
      waitForArrival,
    } = {},
  ) {
    const desired = Boolean(checked);
    const steps = parseSelectorChain(selector);
    const inspected = await this._pollScript(
      tabId,
      { op: "inspectCheckable", steps },
      { timeoutMs, sessionId, debuggerSessionId, selector, state: "enabled" },
    );

    if (inspected.checked === desired) {
      return { checked: desired, changed: false, selector };
    }

    if (!inspected.hitOk) {
      throw codedError("locator_not_hittable", `Checkable element "${selector}" is obscured`, {
        selector,
        reason: inspected.reason,
      });
    }

    if (this.actionEngine && typeof this.actionEngine.clickPoint === "function") {
      await this.actionEngine.clickPoint(tabId, {
        x: inspected.x,
        y: inspected.y,
        button: "left",
        clickCount: 1,
        sessionId,
        turnId,
        debuggerSessionId,
        waitForArrival,
      });
    } else {
      throw codedError("action_engine_missing", "LocatorEngine.setChecked requires actionEngine.clickPoint");
    }

    return { checked: desired, changed: true, selector };
  }

  /**
   * Query metadata, text, attributes, evaluate custom JS, snapshot DOM, or capture
   * an element-clipped screenshot for `selector`.
   */
  async query(
    tabId,
    {
      selector,
      op,
      name,
      script,
      arg,
      format = "jpeg",
      quality = 80,
      timeoutMs = this.defaultTimeoutMs,
      sessionId = "default",
      debuggerSessionId = null,
    } = {},
  ) {
    if (!VALID_QUERY_OPS.has(op)) {
      throw codedError("invalid_request", `Unsupported locator query op: ${op}`);
    }
    const steps = parseSelectorChain(selector);

    if (op === "count") {
      const { result } = await this._evalScriptInWorld(tabId, { op: "count", steps }, { sessionId, debuggerSessionId, timeoutMs });
      const count = Number(result?.value?.count ?? 0);
      return { op, selector, count, value: count };
    }

    if (op === "allTextContents" || op === "isVisible" || op === "isEnabled") {
      const { result } = await this._evalScriptInWorld(tabId, { op, steps }, { sessionId, debuggerSessionId, timeoutMs });
      return { op, selector, value: result?.value?.value };
    }

    if (op === "textContent" || op === "innerText" || op === "domSnapshot") {
      const res = await this._pollScript(
        tabId,
        { op, steps },
        { timeoutMs, sessionId, debuggerSessionId, selector, state: "attached" },
      );
      return { op, selector, value: res.value };
    }

    if (op === "getAttribute") {
      if (typeof name !== "string" || name.length === 0) {
        throw codedError("invalid_request", "query(getAttribute) requires a non-empty attribute name");
      }
      const res = await this._pollScript(
        tabId,
        { op: "getAttribute", steps, name },
        { timeoutMs, sessionId, debuggerSessionId, selector, state: "attached" },
      );
      return { op, selector, name, value: res.value };
    }

    if (op === "elementScreenshot") {
      const prep = await this._pollScript(
        tabId,
        { op: "prepareScreenshotClip", steps },
        { timeoutMs, sessionId, debuggerSessionId, selector, state: "visible" },
      );
      const shot = await this.captureScreenshot(this.cdp, tabId, {
        format,
        quality,
        clip: prep.clip,
        preferDirectCapture: true,
        sessionId,
        debuggerSessionId,
        timeoutMs,
      });
      return {
        op,
        selector,
        clip: prep.clip,
        ...shot,
        value: shot,
      };
    }

    // op === "evaluate": resolve RemoteObject in isolated world, then invoke Runtime.callFunctionOn.
    if (typeof script !== "string" || script.trim().length === 0) {
      throw codedError("invalid_request", "query(evaluate) requires a non-empty script string");
    }

    await this.waitFor(tabId, { selector, state: "attached", timeoutMs, sessionId, debuggerSessionId });
    const { world, result: remoteObj } = await this._evalScriptInWorld(
      tabId,
      { op: "resolveElement", steps },
      { sessionId, debuggerSessionId, returnByValue: false, timeoutMs },
    );
    const objectId = remoteObj?.objectId;
    if (!objectId) {
      throw codedError("locator_not_found", `Unable to resolve element handle for selector "${selector}"`);
    }

    const trimmedScript = script.trim();
    const looksLikeFn = /^(async\s+)?(function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/.test(trimmedScript);
    const functionDeclaration = looksLikeFn
      ? `function(arg) { const __fn = (${trimmedScript}); return __fn(this, arg); }`
      : `function(arg) { const el = this; return (${trimmedScript}); }`;

    try {
      const called = await this._callTarget(
        world.target,
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration,
          arguments: arg === undefined ? [] : [{ value: arg }],
          returnByValue: true,
          awaitPromise: true,
        },
        { timeoutMs },
      );
      if (called?.exceptionDetails) {
        const desc = called.exceptionDetails.exception?.description
          || called.exceptionDetails.text
          || "evaluate threw an exception";
        throw codedError("locator_eval_error", desc);
      }
      return { op, selector, value: called?.result?.value };
    } finally {
      try {
        await this._callTarget(world.target, "Runtime.releaseObject", { objectId }, { timeoutMs: 1_000 });
      } catch {
        // Best-effort cleanup.
      }
    }
  }

  /**
   * Resolve an AX element descriptor (`backendNodeId` + `target`) via `DOM.resolveNode`
   * and reliably focus it for `type_text`, `paste`, and `press_key`.
   */
  async focusNode(targetNode, { requireEditable = false, timeoutMs = this.defaultTimeoutMs, sessionId = "default", debuggerSessionId = null } = {}) {
    if (!targetNode || targetNode.backendNodeId == null) {
      throw codedError("invalid_request", "focusNode requires a targetNode with backendNodeId");
    }
    const target = targetNode.target || { tabId: targetNode.tabId };
    if (!target || target.tabId == null) {
      throw codedError("invalid_request", "focusNode requires target.tabId");
    }

    await this.cdp.ensureAttached(target.tabId, { sessionId, debuggerSessionId, timeoutMs });

    try {
      await this._callTarget(
        target,
        "DOM.scrollIntoViewIfNeeded",
        { backendNodeId: targetNode.backendNodeId },
        { timeoutMs: Math.min(timeoutMs, 3_000) },
      );
    } catch {
      // Best-effort scroll before focus.
    }

    const resolved = await this._callTarget(
      target,
      "DOM.resolveNode",
      { backendNodeId: targetNode.backendNodeId },
      { timeoutMs },
    );
    const objectId = resolved?.object?.objectId;
    if (!objectId) {
      throw codedError("ax_node_not_resolved", `Could not resolve DOM node for backendNodeId ${targetNode.backendNodeId}`, {
        backendNodeId: targetNode.backendNodeId,
      });
    }

    try {
      const fnResult = await this._callTarget(
        target,
        "Runtime.callFunctionOn",
        {
          objectId,
          arguments: [{ value: Boolean(requireEditable) }],
          returnByValue: true,
          functionDeclaration: `function(requireEditable) {
            if (!this || this.isConnected === false) {
              return { ok: false, reason: "detached" };
            }
            const tag = String(this.tagName || "").toUpperCase();
            const type = tag === "INPUT" ? String(this.type || this.getAttribute("type") || "text").toLowerCase() : "";
            const nonText = new Set(["button","checkbox","color","file","hidden","image","radio","range","reset","submit"]);
            const role = (this.getAttribute && (this.getAttribute("role") || "")).toLowerCase();
            const disabled = this.disabled === true || (this.getAttribute && this.getAttribute("aria-disabled") === "true");
            const readOnly = this.readOnly === true || (this.getAttribute && this.getAttribute("aria-readonly") === "true");
            const editable = !disabled && (
              (tag === "TEXTAREA" && !readOnly) ||
              (tag === "INPUT" && !nonText.has(type) && !readOnly) ||
              this.isContentEditable === true ||
              (this.getAttribute && ["", "true", "plaintext-only"].includes(this.getAttribute("contenteditable"))) ||
              (["textbox", "searchbox", "spinbutton", "combobox"].includes(role) && !readOnly)
            );
            if (requireEditable && !editable) {
              return { ok: false, reason: "not_editable", tag: tag.toLowerCase(), role };
            }
            if (typeof this.scrollIntoView === "function") {
              try { this.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); } catch {}
            }
            if (typeof this.focus === "function") {
              this.focus({ preventScroll: false });
            }
            return {
              ok: true,
              focused: document.activeElement === this,
              tag: tag.toLowerCase(),
              role,
              editable,
            };
          }`,
        },
        { timeoutMs },
      );

      if (fnResult?.exceptionDetails) {
        const desc = fnResult.exceptionDetails.exception?.description || fnResult.exceptionDetails.text || "focusNode failed";
        throw codedError("focus_failed", desc);
      }

      const outcome = fnResult?.result?.value;
      if (!outcome || !outcome.ok) {
        const reason = outcome?.reason || "focus_failed";
        throw codedError(
          reason === "not_editable" ? "ax_target_not_editable" : "focus_failed",
          `Unable to focus node ${targetNode.backendNodeId}: ${reason}`,
          { backendNodeId: targetNode.backendNodeId, reason },
        );
      }

      if (!outcome.focused) {
        try {
          await this._callTarget(target, "DOM.focus", { backendNodeId: targetNode.backendNodeId }, { timeoutMs: 2_000 });
        } catch {
          // Best-effort backup focus.
        }
      }

      return {
        focused: true,
        backendNodeId: targetNode.backendNodeId,
        tag: outcome.tag,
        role: outcome.role,
        editable: outcome.editable,
      };
    } finally {
      try {
        await this._callTarget(target, "Runtime.releaseObject", { objectId }, { timeoutMs: 1_000 });
      } catch {
        // Best-effort cleanup.
      }
    }
  }
}
