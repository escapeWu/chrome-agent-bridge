// Sandboxed stateful JavaScript REPL evaluator, ergonomic browser automation
// runtime API, and Blob/data-URL Web Worker message loop.
// Pure ES module with zero Node-only imports; usable identically inside Chrome's
// sandboxed Web Worker and directly in Node.js unit tests.

import {
  INTERNAL_MESSAGE_TYPES,
  initProtocolHelpers,
} from "./protocol.js";

/**
 * Self-contained module factory so `buildWorkerSource()` can serialize this
 * exact implementation into a Blob or data-URL Web Worker with zero duplication
 * and zero cross-origin imports inside Chrome's opaque-origin sandbox iframe.
 */
export function initReplRuntimeModule(protocol, internalTypes) {
  const {
    toSerializableValue,
    serializeKernelError,
    deserializeKernelError,
    normalizeImagePayload,
    formatConsoleArgs,
    createEmptyOutput,
  } = protocol;

  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

  const KERNEL_COMMANDS = Object.freeze({
    BROWSER_STATUS: "browser.status",
    TABS_LIST: "tabs.list",
    TABS_GET: "tabs.get",
    TABS_CREATE: "tabs.create",
    TABS_CLOSE: "tabs.close",
    TABS_ACTIVATE: "tabs.activate",
    TABS_NAVIGATE: "tabs.navigate",
    TAB_BACK: "tab.back",
    TAB_FORWARD: "tab.forward",
    TAB_RELOAD: "tab.reload",
    TAB_WAIT_FOR_LOAD_STATE: "tab.waitForLoadState",
    TAB_EVALUATE: "tab.evaluate",
    TAB_MARK_DELIVERABLE: "tab.markDeliverable",
    TAB_MARK_HANDOFF: "tab.markHandoff",
    TAB_SCREENSHOT: "tab.screenshot",
    TURN_END: "turn.end",
    AX_GET: "ax.get",
    AX_ACTION: "ax.action",
    LOCATOR_CLICK: "locator.click",
    LOCATOR_FILL: "locator.fill",
    LOCATOR_PRESS: "locator.press",
    LOCATOR_PRESS_SEQUENTIALLY: "locator.pressSequentially",
    LOCATOR_SELECT_OPTION: "locator.selectOption",
    LOCATOR_SET_CHECKED: "locator.setChecked",
    LOCATOR_WAIT_FOR: "locator.waitFor",
    LOCATOR_QUERY: "locator.query",
    CUA_CLICK: "cua.click",
    CUA_MOVE: "cua.move",
    CUA_DRAG: "cua.drag",
    CUA_SCROLL: "cua.scroll",
    CUA_TYPE: "cua.type",
    CUA_KEYPRESS: "cua.keypress",
    CDP_CALL: "cdp.call",
  });

  const AX_CONTENT_MAP = Object.freeze({
    state: "axState",
    axState: "axState",
    screenshot: "screenshot",
    both: "axStateAndScreenshot",
    axStateAndScreenshot: "axStateAndScreenshot",
  });

  const NON_EXPR_START_KEYWORDS = new Set([
    "const",
    "let",
    "var",
    "function",
    "class",
    "return",
    "throw",
    "if",
    "for",
    "while",
    "do",
    "switch",
    "try",
    "break",
    "continue",
    "debugger",
    "with",
    "import",
    "export",
    "using",
  ]);

  const REGEX_PREFIX_KEYWORDS = new Set([
    "return",
    "throw",
    "case",
    "in",
    "instanceof",
    "typeof",
    "void",
    "delete",
    "new",
    "yield",
    "await",
    "of",
    "else",
    "do",
  ]);

  const PAREN_HEADER_KEYWORDS = new Set(["if", "while", "for", "with"]);

  const CONTINUATION_KEYWORDS = new Set([
    "else",
    "catch",
    "finally",
    "while",
    "in",
    "instanceof",
    "of",
  ]);

  const CONTINUATION_PUNCT = new Set([
    ".",
    "?.",
    "(",
    "[",
    ",",
    "?",
    ":",
    "=",
    "==",
    "===",
    "!=",
    "!==",
    "<",
    "<=",
    ">",
    ">=",
    "&&",
    "||",
    "??",
    "+",
    "-",
    "*",
    "/",
    "%",
    "**",
    "&",
    "|",
    "^",
    "<<",
    ">>",
    ">>>",
    "+=",
    "-=",
    "*=",
    "/=",
    "%=",
    "**=",
    "&&=",
    "||=",
    "??=",
    "&=",
    "|=",
    "^=",
    "<<=",
    ">>=",
    ">>>=",
    "=>",
  ]);

  const IDENT_START_RE = /[A-Za-z_$]/;
  const IDENT_CONT_RE = /[A-Za-z0-9_$]/;
  const VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

  function codedError(code, message, details) {
    const err = new Error(message);
    err.code = code;
    if (details !== undefined) err.details = details;
    return err;
  }

  function isContinuationToken(token) {
    if (!token) return false;
    if (token.kind === "template") return true;
    if (token.kind === "ident") return CONTINUATION_KEYWORDS.has(token.value);
    if (token.kind === "punct") return CONTINUATION_PUNCT.has(token.value);
    return false;
  }

  function canStartRegex(prevToken) {
    if (!prevToken) return true;
    if (prevToken.kind === "ident") return REGEX_PREFIX_KEYWORDS.has(prevToken.value);
    if (prevToken.kind === "punct") {
      if (prevToken.value === ")" && prevToken.closesHeaderParen) return true;
      return (
        prevToken.value !== ")" &&
        prevToken.value !== "]" &&
        prevToken.value !== "++" &&
        prevToken.value !== "--"
      );
    }
    return false;
  }

  function scanTopLevelTokens(script) {
    const len = script.length;
    const tokens = [];
    const candidates = [];

    let i = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    let braceDepth = 0;
    const templateBraceStack = [];
    const headerParenStack = [];

    let prevToken = null;
    let pendingBoundary = "explicit"; // "explicit" | "block" | "newline" | null

    function recordToken(kind, value, start, end, extra = null) {
      const depth = parenDepth + bracketDepth + braceDepth;
      const token = extra ? { kind, value, start, end, depth, ...extra } : { kind, value, start, end, depth };
      if (depth === 0) {
        if (pendingBoundary !== null && !(kind === "punct" && value === ";")) {
          if (pendingBoundary === "explicit" || !isContinuationToken(token)) {
            candidates.push({ index: start, tokenIndex: tokens.length, explicit: pendingBoundary === "explicit" });
          }
          pendingBoundary = null;
        }
        tokens.push(token);
      }
      prevToken = token;
    }

    function readTemplateSegment(startIdx, isContinuation) {
      let j = startIdx;
      while (j < len) {
        const ch = script[j];
        if (ch === "\\") {
          j += 2;
          continue;
        }
        if (ch === "`") {
          j += 1;
          recordToken("template", isContinuation ? "`...`" : "`", startIdx, j);
          return j;
        }
        if (ch === "$" && script[j + 1] === "{") {
          templateBraceStack.push(braceDepth);
          j += 2;
          recordToken("template", isContinuation ? "}...${" : "`...${", startIdx, j);
          braceDepth += 1;
          return j;
        }
        j += 1;
      }
      recordToken("template", "`", startIdx, len);
      return len;
    }

    while (i < len) {
      const ch = script[i];

      // Whitespace
      if (ch === " " || ch === "\t" || ch === "\v" || ch === "\f" || ch === "\r" || ch === "\n") {
        let sawNewline = false;
        while (i < len) {
          const c = script[i];
          if (c === "\n" || c === "\r") sawNewline = true;
          else if (c !== " " && c !== "\t" && c !== "\v" && c !== "\f") break;
          i += 1;
        }
        if (sawNewline && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && pendingBoundary === null) {
          pendingBoundary = "newline";
        }
        continue;
      }

      // Line comment
      if (ch === "/" && script[i + 1] === "/") {
        i += 2;
        while (i < len && script[i] !== "\n" && script[i] !== "\r") i += 1;
        continue;
      }

      // Block comment
      if (ch === "/" && script[i + 1] === "*") {
        const startComment = i;
        i += 2;
        let sawNewline = false;
        while (i < len && !(script[i] === "*" && script[i + 1] === "/")) {
          if (script[i] === "\n" || script[i] === "\r") sawNewline = true;
          i += 1;
        }
        if (i < len) i += 2;
        if (sawNewline && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && pendingBoundary === null) {
          pendingBoundary = "newline";
        }
        void startComment;
        continue;
      }

      // Single or double quoted string
      if (ch === "'" || ch === '"') {
        const quote = ch;
        const start = i;
        i += 1;
        while (i < len) {
          if (script[i] === "\\") {
            i += 2;
            continue;
          }
          if (script[i] === quote) {
            i += 1;
            break;
          }
          i += 1;
        }
        recordToken("string", quote, start, i);
        continue;
      }

      // Template literal
      if (ch === "`") {
        i = readTemplateSegment(i, false);
        continue;
      }

      // Regex literal vs division
      if (ch === "/" && canStartRegex(prevToken)) {
        const start = i;
        i += 1;
        let inClass = false;
        while (i < len) {
          const c = script[i];
          if (c === "\\") {
            i += 2;
            continue;
          }
          if (c === "[") {
            inClass = true;
            i += 1;
            continue;
          }
          if (c === "]") {
            inClass = false;
            i += 1;
            continue;
          }
          if (c === "/" && !inClass) {
            i += 1;
            while (i < len && IDENT_CONT_RE.test(script[i])) i += 1;
            break;
          }
          if (c === "\n" || c === "\r") break;
          i += 1;
        }
        recordToken("regex", "/", start, i);
        continue;
      }

      // Identifier or keyword (including #private identifiers)
      if (IDENT_START_RE.test(ch) || ch === "#" || ch.charCodeAt(0) > 127) {
        const start = i;
        i += 1;
        while (i < len && (IDENT_CONT_RE.test(script[i]) || script.charCodeAt(i) > 127)) i += 1;
        recordToken("ident", script.slice(start, i), start, i);
        continue;
      }

      // Number literal
      if ((ch >= "0" && ch <= "9") || (ch === "." && script[i + 1] >= "0" && script[i + 1] <= "9")) {
        const start = i;
        i += 1;
        while (i < len && /[0-9a-fA-FxXoObBnN._eE]/.test(script[i])) {
          if ((script[i] === "e" || script[i] === "E") && (script[i + 1] === "+" || script[i + 1] === "-")) {
            i += 2;
            continue;
          }
          i += 1;
        }
        recordToken("number", script.slice(start, i), start, i);
        continue;
      }

      // Grouping & template closing braces
      if (ch === "(") {
        const isHeader = prevToken?.kind === "ident" && PAREN_HEADER_KEYWORDS.has(prevToken.value);
        headerParenStack.push(isHeader);
        recordToken("punct", "(", i, i + 1);
        parenDepth += 1;
        i += 1;
        continue;
      }
      if (ch === ")") {
        if (parenDepth > 0) parenDepth -= 1;
        const closesHeaderParen = Boolean(headerParenStack.pop());
        recordToken("punct", ")", i, i + 1, { closesHeaderParen });
        i += 1;
        continue;
      }
      if (ch === "[") {
        recordToken("punct", "[", i, i + 1);
        bracketDepth += 1;
        i += 1;
        continue;
      }
      if (ch === "]") {
        if (bracketDepth > 0) bracketDepth -= 1;
        recordToken("punct", "]", i, i + 1);
        i += 1;
        continue;
      }
      if (ch === "{") {
        recordToken("punct", "{", i, i + 1);
        braceDepth += 1;
        i += 1;
        continue;
      }
      if (ch === "}") {
        if (braceDepth > 0) braceDepth -= 1;
        if (templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === braceDepth) {
          templateBraceStack.pop();
          i = readTemplateSegment(i + 1, true);
          continue;
        }
        recordToken("punct", "}", i, i + 1);
        if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
          pendingBoundary = "block";
        }
        i += 1;
        continue;
      }
      if (ch === ";") {
        recordToken("punct", ";", i, i + 1);
        if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
          pendingBoundary = "explicit";
        }
        i += 1;
        continue;
      }

      // Multi-character punctuators
      const four = script.slice(i, i + 4);
      const three = script.slice(i, i + 3);
      const two = script.slice(i, i + 2);
      let op = ch;
      if (four === ">>>=") {
        op = four;
      } else if (
        three === "===" ||
        three === "!==" ||
        three === ">>>" ||
        three === "<<=" ||
        three === ">>=" ||
        three === "**=" ||
        three === "&&=" ||
        three === "||=" ||
        three === "??=" ||
        three === "..."
      ) {
        op = three;
      } else if (
        two === "?." ||
        two === "=>" ||
        two === "==" ||
        two === "!=" ||
        two === "<=" ||
        two === ">=" ||
        two === "&&" ||
        two === "||" ||
        two === "??" ||
        two === "++" ||
        two === "--" ||
        two === "**" ||
        two === "<<" ||
        two === ">>" ||
        two === "+=" ||
        two === "-=" ||
        two === "*=" ||
        two === "/=" ||
        two === "%=" ||
        two === "&=" ||
        two === "|=" ||
        two === "^="
      ) {
        op = two;
      }
      recordToken("punct", op, i, i + op.length);
      i += op.length;
    }

    return { tokens, candidates };
  }

  function canParseAsyncBody(code, paramNames = []) {
    try {
      new AsyncFunction(...paramNames, code);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Rewrites the final top-level expression statement of a JS REPL snippet into
   * `return (<expr>);` while leaving declarations (`const`/`let`/`var`/`function`/
   * `async function`/`class`), control statements, and explicit `return` untouched.
   */
  function rewriteScriptForReturn(script, paramNames = []) {
    if (typeof script !== "string") return "";
    const { tokens, candidates } = scanTopLevelTokens(script);
    if (tokens.length === 0 || candidates.length === 0) return script;

    let lastTokenIdx = tokens.length - 1;
    while (lastTokenIdx >= 0 && tokens[lastTokenIdx].kind === "punct" && tokens[lastTokenIdx].value === ";") {
      lastTokenIdx -= 1;
    }
    if (lastTokenIdx < 0) return script;

    const lastToken = tokens[lastTokenIdx];
    const exprEnd = lastToken.end;
    const trailing = script.slice(exprEnd);

    for (let cIdx = candidates.length - 1; cIdx >= 0; cIdx -= 1) {
      const cand = candidates[cIdx];
      if (cand.index > lastToken.start) continue;

      const prefix = script.slice(0, cand.index);
      if (prefix.length > 0 && !canParseAsyncBody(prefix, paramNames)) {
        continue;
      }

      const firstTok = tokens[cand.tokenIndex];
      const secondTok = tokens[cand.tokenIndex + 1];
      if (firstTok?.kind === "ident") {
        if (NON_EXPR_START_KEYWORDS.has(firstTok.value)) {
          return script;
        }
        if (firstTok.value === "async" && secondTok?.kind === "ident" && secondTok.value === "function") {
          return script;
        }
        if (firstTok.value === "await" && secondTok?.kind === "ident" && secondTok.value === "using") {
          return script;
        }
      }

      const expr = script.slice(cand.index, exprEnd);
      if (expr.trim().length === 0) return script;

      const separator = prefix.length > 0 ? "\n;" : "";
      const rewritten = `${prefix}${separator}return (\n${expr}\n);\n${trailing}`;
      if (canParseAsyncBody(rewritten, paramNames)) {
        return rewritten;
      }
      return script;
    }

    return script;
  }

  function assertTabId(tabId) {
    if (!Number.isInteger(tabId) || tabId < 0) {
      throw new TypeError(`Expected a non-negative integer tabId, received ${String(tabId)}`);
    }
    return tabId;
  }

  function serializeEvalTarget(fnOrExpr) {
    if (typeof fnOrExpr === "function") {
      return { expression: fnOrExpr.toString(), isFunction: true };
    }
    if (typeof fnOrExpr === "string") {
      return { expression: fnOrExpr, isFunction: false };
    }
    throw new TypeError("evaluate() expects a function or JavaScript expression string");
  }

  function normalizeAxContent(content = "state") {
    const mapped = AX_CONTENT_MAP[content];
    if (!mapped) {
      throw new RangeError(
        `Invalid ax content "${String(content)}". Expected "state", "screenshot", or "both".`,
      );
    }
    return mapped;
  }

  function normalizeAxTarget(target) {
    if (typeof target === "number") {
      if (!Number.isInteger(target) || target < 1) {
        throw new RangeError(`Expected a positive integer element index, received ${target}`);
      }
      return { target, element_index: target, elementIndex: target };
    }
    if (Array.isArray(target) && target.length === 2 && target.every((n) => typeof n === "number" && Number.isFinite(n))) {
      return { target: [target[0], target[1]], coordinates: [target[0], target[1]] };
    }
    if (target && typeof target === "object" && Number.isFinite(target.x) && Number.isFinite(target.y)) {
      return { target: [target.x, target.y], coordinates: [target.x, target.y] };
    }
    throw new TypeError("AX target must be a 1-based element index or [x, y] coordinates");
  }

  /**
   * Builds the ergonomic browser automation runtime API exposed to scripts
   * running inside js-kernel (and directly callable in headless Node tests).
   */
  function createBrowserRuntime({
    executeCommand,
    displayValue = () => {},
    displayImage = () => {},
    defaultTabId = null,
  } = {}) {
    if (typeof executeCommand !== "function") {
      throw new TypeError("createBrowserRuntime requires an executeCommand(command, params) function");
    }

    let currentExecute = executeCommand;
    let currentDisplayValue = typeof displayValue === "function" ? displayValue : () => {};
    let currentDisplayImage = typeof displayImage === "function" ? displayImage : () => {};
    let currentDefaultTabId = defaultTabId != null ? assertTabId(defaultTabId) : null;

    const invoke = (command, params = {}) => currentExecute(command, params);
    const emitValue = (value) => currentDisplayValue(value);
    const emitImage = (image) => currentDisplayImage(normalizeImagePayload(image));

    function createLocatorHandle(tabId, selector) {
      if (typeof selector !== "string" || selector.trim().length === 0) {
        throw new TypeError("locator() requires a non-empty selector string");
      }
      const trimmed = selector.trim();

      const handle = {
        get selector() {
          return trimmed;
        },
        locator(sub) {
          if (typeof sub !== "string" || sub.trim().length === 0) {
            throw new TypeError("locator(sub) requires a non-empty selector string");
          }
          return createLocatorHandle(tabId, `${trimmed} >> ${sub.trim()}`);
        },
        first() {
          return createLocatorHandle(tabId, `${trimmed} >> first`);
        },
        last() {
          return createLocatorHandle(tabId, `${trimmed} >> last`);
        },
        nth(index) {
          if (!Number.isInteger(index)) {
            throw new TypeError(`nth() requires an integer index, received ${String(index)}`);
          }
          return createLocatorHandle(tabId, `${trimmed} >> nth=${index}`);
        },
        click(opts = {}) {
          return invoke(KERNEL_COMMANDS.LOCATOR_CLICK, { tabId, selector: trimmed, ...opts });
        },
        dblclick(opts = {}) {
          return invoke(KERNEL_COMMANDS.LOCATOR_CLICK, { tabId, selector: trimmed, ...opts, clickCount: 2 });
        },
        fill(value, opts = {}) {
          return invoke(KERNEL_COMMANDS.LOCATOR_FILL, {
            tabId,
            selector: trimmed,
            value: String(value ?? ""),
            ...opts,
          });
        },
        press(key, opts = {}) {
          return invoke(KERNEL_COMMANDS.LOCATOR_PRESS, { tabId, selector: trimmed, key, ...opts });
        },
        pressSequentially(text, opts = {}) {
          return invoke(KERNEL_COMMANDS.LOCATOR_PRESS_SEQUENTIALLY, {
            tabId,
            selector: trimmed,
            text: String(text ?? ""),
            ...opts,
          });
        },
        selectOption(values, opts = {}) {
          const list = Array.isArray(values) ? values : [values];
          return invoke(KERNEL_COMMANDS.LOCATOR_SELECT_OPTION, {
            tabId,
            selector: trimmed,
            values: list,
            ...opts,
          });
        },
        setChecked(checked, opts = {}) {
          return invoke(KERNEL_COMMANDS.LOCATOR_SET_CHECKED, {
            tabId,
            selector: trimmed,
            checked: Boolean(checked),
            ...opts,
          });
        },
        waitFor(opts = {}) {
          const normalized = typeof opts === "string" ? { state: opts } : opts;
          return invoke(KERNEL_COMMANDS.LOCATOR_WAIT_FOR, {
            tabId,
            selector: trimmed,
            ...normalized,
          });
        },
        count(opts = {}) {
          return invoke(KERNEL_COMMANDS.LOCATOR_QUERY, { tabId, selector: trimmed, op: "count", ...opts });
        },
        textContent(opts = {}) {
          return invoke(KERNEL_COMMANDS.LOCATOR_QUERY, { tabId, selector: trimmed, op: "textContent", ...opts });
        },
        innerText(opts = {}) {
          return invoke(KERNEL_COMMANDS.LOCATOR_QUERY, { tabId, selector: trimmed, op: "innerText", ...opts });
        },
        allTextContents(opts = {}) {
          return invoke(KERNEL_COMMANDS.LOCATOR_QUERY, {
            tabId,
            selector: trimmed,
            op: "allTextContents",
            ...opts,
          });
        },
        getAttribute(name, opts = {}) {
          return invoke(KERNEL_COMMANDS.LOCATOR_QUERY, {
            tabId,
            selector: trimmed,
            op: "getAttribute",
            name,
            ...opts,
          });
        },
        isVisible(opts = {}) {
          return invoke(KERNEL_COMMANDS.LOCATOR_QUERY, { tabId, selector: trimmed, op: "isVisible", ...opts });
        },
        isEnabled(opts = {}) {
          return invoke(KERNEL_COMMANDS.LOCATOR_QUERY, { tabId, selector: trimmed, op: "isEnabled", ...opts });
        },
        evaluate(fn, arg, opts = {}) {
          const { expression, isFunction } = serializeEvalTarget(fn);
          const payload = {
            tabId,
            selector: trimmed,
            op: "evaluate",
            script: expression,
            isFunction,
            ...opts,
          };
          if (arguments.length >= 2) {
            payload.arg = toSerializableValue(arg);
          }
          return invoke(KERNEL_COMMANDS.LOCATOR_QUERY, payload);
        },
        domSnapshot(opts = {}) {
          return invoke(KERNEL_COMMANDS.LOCATOR_QUERY, { tabId, selector: trimmed, op: "domSnapshot", ...opts });
        },
        screenshot(opts = {}) {
          return invoke(KERNEL_COMMANDS.LOCATOR_QUERY, {
            tabId,
            selector: trimmed,
            op: "elementScreenshot",
            ...opts,
          });
        },
      };

      return Object.freeze(handle);
    }

    function createTabHandle(tabId) {
      const id = assertTabId(tabId);

      const ax = Object.freeze({
        get(content = "state", opts = {}) {
          const mappedContent = normalizeAxContent(content);
          const params = { tabId: id, content: mappedContent };
          if (opts && typeof opts === "object") {
            if (opts.disableDiffing !== undefined) params.disableDiffing = Boolean(opts.disableDiffing);
            if (opts.fullPage !== undefined) params.fullPage = Boolean(opts.fullPage);
            if (opts.clip !== undefined) params.clip = opts.clip;
            if (opts.format !== undefined) params.format = opts.format;
            if (opts.quality !== undefined) params.quality = opts.quality;
          }
          return invoke(KERNEL_COMMANDS.AX_GET, params);
        },
        async write(content = "state", opts = {}) {
          const result = await ax.get(content, opts);
          if (result && typeof result === "object") {
            if (typeof result.state === "string") {
              emitValue(result.state);
            }
            if (
              (typeof result.data === "string" && result.data.length > 0) ||
              (typeof result.dataUrl === "string" && result.dataUrl.length > 0)
            ) {
              emitImage({
                data: result.data,
                dataUrl: result.dataUrl,
                mimeType: result.mimeType,
                tabId: result.tabId ?? id,
                title: result.title,
                url: result.url,
              });
            }
          }
          return result;
        },
        click(target, opts = {}) {
          const targetFields = normalizeAxTarget(target);
          const action = { kind: "click", ...targetFields };
          const params = { tabId: id, action };
          if (opts && typeof opts === "object") {
            if (opts.mouseButton !== undefined) action.mouseButton = opts.mouseButton;
            if (opts.clickCount !== undefined) action.clickCount = opts.clickCount;
            if (opts.key !== undefined) action.key = opts.key;
            if (opts.duration !== undefined) action.duration = opts.duration;
            if (opts.confirmed !== undefined) {
              action.confirmed = Boolean(opts.confirmed);
              params.confirmed = Boolean(opts.confirmed);
            }
            if (opts.waitForArrival !== undefined) params.waitForArrival = Boolean(opts.waitForArrival);
          }
          return invoke(KERNEL_COMMANDS.AX_ACTION, params);
        },
        setValue(elementIndex, value) {
          const targetFields = normalizeAxTarget(elementIndex);
          return invoke(KERNEL_COMMANDS.AX_ACTION, {
            tabId: id,
            action: {
              kind: "set_value",
              element_index: targetFields.element_index,
              elementIndex: targetFields.element_index,
              value: value === undefined || value === null ? "" : String(value),
            },
          });
        },
        typeText(elementIndex, text) {
          if (arguments.length === 1 && typeof elementIndex === "string") {
            return invoke(KERNEL_COMMANDS.AX_ACTION, {
              tabId: id,
              action: { kind: "type_text", text: elementIndex },
            });
          }
          const action = { kind: "type_text", text: String(text ?? "") };
          if (elementIndex !== null && elementIndex !== undefined) {
            const targetFields = normalizeAxTarget(elementIndex);
            action.element_index = targetFields.element_index;
            action.elementIndex = targetFields.element_index;
          }
          return invoke(KERNEL_COMMANDS.AX_ACTION, { tabId: id, action });
        },
        paste(elementIndex, text, opts = {}) {
          let resolvedIndex = elementIndex;
          let resolvedText = text;
          let resolvedOpts = opts;
          if (typeof elementIndex === "string" && (text === undefined || (text && typeof text === "object"))) {
            resolvedIndex = null;
            resolvedText = elementIndex;
            resolvedOpts = text || {};
          }
          const action = { kind: "paste", text: String(resolvedText ?? ""), ...resolvedOpts };
          if (resolvedIndex !== null && resolvedIndex !== undefined) {
            const targetFields = normalizeAxTarget(resolvedIndex);
            action.element_index = targetFields.element_index;
            action.elementIndex = targetFields.element_index;
          }
          return invoke(KERNEL_COMMANDS.AX_ACTION, { tabId: id, action });
        },
        pressKey(elementIndex, key, opts = {}) {
          let resolvedIndex = elementIndex;
          let resolvedKey = key;
          let resolvedOpts = opts;
          if (typeof elementIndex === "string" && (key === undefined || (key && typeof key === "object"))) {
            resolvedIndex = null;
            resolvedKey = elementIndex;
            resolvedOpts = key || {};
          }
          const action = { kind: "press_key", key: String(resolvedKey ?? ""), ...resolvedOpts };
          if (resolvedIndex !== null && resolvedIndex !== undefined) {
            const targetFields = normalizeAxTarget(resolvedIndex);
            action.element_index = targetFields.element_index;
            action.elementIndex = targetFields.element_index;
          }
          return invoke(KERNEL_COMMANDS.AX_ACTION, { tabId: id, action });
        },
        scroll(target, direction, pages = 1) {
          let targetFields = {};
          let resolvedDirection = direction;
          let resolvedPages = pages;
          if (typeof target === "string") {
            resolvedDirection = target;
            resolvedPages = typeof direction === "number" ? direction : 1;
          } else if (target !== null && target !== undefined) {
            targetFields = normalizeAxTarget(target);
          }
          return invoke(KERNEL_COMMANDS.AX_ACTION, {
            tabId: id,
            action: {
              kind: "scroll",
              ...targetFields,
              direction: resolvedDirection,
              pages: resolvedPages,
            },
          });
        },
        drag(from, to, opts = {}) {
          const fromTarget = normalizeAxTarget(from).target;
          const toTarget = normalizeAxTarget(to).target;
          return invoke(KERNEL_COMMANDS.AX_ACTION, {
            tabId: id,
            action: {
              kind: "drag",
              from: fromTarget,
              to: toTarget,
              ...opts,
            },
          });
        },
        selectText(elementIndex, text, opts = {}) {
          const targetFields = normalizeAxTarget(elementIndex);
          return invoke(KERNEL_COMMANDS.AX_ACTION, {
            tabId: id,
            action: {
              kind: "select_text",
              element_index: targetFields.element_index,
              elementIndex: targetFields.element_index,
              text: String(text ?? ""),
              ...opts,
            },
          });
        },
        performSecondaryAction(elementIndex, actionName) {
          const targetFields = normalizeAxTarget(elementIndex);
          return invoke(KERNEL_COMMANDS.AX_ACTION, {
            tabId: id,
            action: {
              kind: "perform_secondary_action",
              element_index: targetFields.element_index,
              elementIndex: targetFields.element_index,
              action: actionName,
            },
          });
        },
      });

      const cua = Object.freeze({
        click(x, y, opts = {}) {
          return invoke(KERNEL_COMMANDS.CUA_CLICK, { tabId: id, x, y, ...opts });
        },
        doubleClick(x, y, opts = {}) {
          return invoke(KERNEL_COMMANDS.CUA_CLICK, { tabId: id, x, y, ...opts, clickCount: 2 });
        },
        move(x, y, opts = {}) {
          return invoke(KERNEL_COMMANDS.CUA_MOVE, { tabId: id, x, y, ...opts });
        },
        drag(path, opts = {}) {
          return invoke(KERNEL_COMMANDS.CUA_DRAG, { tabId: id, path, ...opts });
        },
        scroll(x, y, scrollX = 0, scrollY = 0, opts = {}) {
          return invoke(KERNEL_COMMANDS.CUA_SCROLL, { tabId: id, x, y, scrollX, scrollY, ...opts });
        },
        type(text, opts = {}) {
          return invoke(KERNEL_COMMANDS.CUA_TYPE, { tabId: id, text: String(text ?? ""), ...opts });
        },
        keypress(keys, opts = {}) {
          return invoke(KERNEL_COMMANDS.CUA_KEYPRESS, {
            tabId: id,
            keys: Array.isArray(keys) ? keys : [keys],
            ...opts,
          });
        },
      });

      const cdp = Object.freeze({
        call(method, params = {}, opts = {}) {
          return invoke(KERNEL_COMMANDS.CDP_CALL, { tabId: id, method, params, ...opts });
        },
      });

      const handle = {
        get id() {
          return id;
        },
        info() {
          return invoke(KERNEL_COMMANDS.TABS_GET, { tabId: id });
        },
        activate() {
          return invoke(KERNEL_COMMANDS.TABS_ACTIVATE, { tabId: id });
        },
        close() {
          return invoke(KERNEL_COMMANDS.TABS_CLOSE, { tabId: id });
        },
        navigate(url, opts = {}) {
          return invoke(KERNEL_COMMANDS.TABS_NAVIGATE, { tabId: id, url, ...opts });
        },
        back(opts = {}) {
          return invoke(KERNEL_COMMANDS.TAB_BACK, { tabId: id, ...opts });
        },
        forward(opts = {}) {
          return invoke(KERNEL_COMMANDS.TAB_FORWARD, { tabId: id, ...opts });
        },
        reload(opts = {}) {
          return invoke(KERNEL_COMMANDS.TAB_RELOAD, { tabId: id, ...opts });
        },
        waitForLoadState(opts = {}) {
          const normalized = typeof opts === "string" ? { state: opts } : opts;
          return invoke(KERNEL_COMMANDS.TAB_WAIT_FOR_LOAD_STATE, { tabId: id, ...normalized });
        },
        waitForTimeout(ms) {
          const delay = Math.max(0, Number.isFinite(Number(ms)) ? Number(ms) : 0);
          return new Promise((resolve) => setTimeout(resolve, delay));
        },
        evaluate(fnOrExpr, arg) {
          const { expression, isFunction } = serializeEvalTarget(fnOrExpr);
          const payload = { tabId: id, expression, isFunction };
          if (arguments.length >= 2) {
            payload.arg = toSerializableValue(arg);
          }
          return invoke(KERNEL_COMMANDS.TAB_EVALUATE, payload);
        },
        markDeliverable(opts = {}) {
          return invoke(KERNEL_COMMANDS.TAB_MARK_DELIVERABLE, { tabId: id, ...opts });
        },
        markHandoff(opts = {}) {
          return invoke(KERNEL_COMMANDS.TAB_MARK_HANDOFF, { tabId: id, ...opts });
        },
        screenshot(opts = {}) {
          return invoke(KERNEL_COMMANDS.TAB_SCREENSHOT, { tabId: id, ...opts });
        },
        async writeScreenshot(opts = {}) {
          const result = await handle.screenshot(opts);
          if (
            result &&
            ((typeof result.data === "string" && result.data.length > 0) ||
              (typeof result.dataUrl === "string" && result.dataUrl.length > 0))
          ) {
            emitImage({
              data: result.data,
              dataUrl: result.dataUrl,
              mimeType: result.mimeType,
              tabId: result.tabId ?? id,
              label: opts?.label,
            });
          }
          return result;
        },
        ax,
        locator(selector) {
          return createLocatorHandle(id, selector);
        },
        cua,
        cdp,
      };

      return Object.freeze(handle);
    }

    const tabs = Object.freeze({
      list() {
        return invoke(KERNEL_COMMANDS.TABS_LIST, {});
      },
      get(tabId) {
        return invoke(KERNEL_COMMANDS.TABS_GET, { tabId: assertTabId(tabId) });
      },
      open(url = "about:blank", opts = {}) {
        const { active = false, ...rest } = opts || {};
        return invoke(KERNEL_COMMANDS.TABS_CREATE, { url, active: Boolean(active), ...rest });
      },
      close(tabId) {
        return invoke(KERNEL_COMMANDS.TABS_CLOSE, { tabId: assertTabId(tabId) });
      },
      activate(tabId) {
        return invoke(KERNEL_COMMANDS.TABS_ACTIVATE, { tabId: assertTabId(tabId) });
      },
    });

    const browser = Object.freeze({
      status() {
        return invoke(KERNEL_COMMANDS.BROWSER_STATUS, {});
      },
      tabs() {
        return invoke(KERNEL_COMMANDS.TABS_LIST, {});
      },
      tab(tabId) {
        return createTabHandle(tabId);
      },
      async open(url = "about:blank", { active = false, ...rest } = {}) {
        const created = await invoke(KERNEL_COMMANDS.TABS_CREATE, {
          url,
          active: Boolean(active),
          ...rest,
        });
        const newTabId = created?.id ?? created?.tabId;
        if (!Number.isInteger(newTabId)) {
          throw codedError("invalid_tab_response", "tabs.create did not return an integer tab id");
        }
        return createTabHandle(newTabId);
      },
      async activeTab() {
        const list = await invoke(KERNEL_COMMANDS.TABS_LIST, {});
        const active = Array.isArray(list) ? list.find((entry) => entry && entry.active === true) : null;
        const activeId = active?.id ?? active?.tabId;
        if (!Number.isInteger(activeId)) {
          throw codedError("no_active_tab", "No active browser tab found");
        }
        return createTabHandle(activeId);
      },
      endTurn(opts = {}) {
        return invoke(KERNEL_COMMANDS.TURN_END, opts || {});
      },
    });

    const display = (...args) => {
      if (args.length === 0) return;
      emitValue(args.length === 1 ? args[0] : args);
    };

    const nodeRepl = Object.freeze({
      write: display,
      writeImage: emitImage,
    });

    const runtime = {
      browser,
      tabs,
      get tab() {
        return currentDefaultTabId != null ? createTabHandle(currentDefaultTabId) : null;
      },
      display,
      displayImage: emitImage,
      nodeRepl,
      setDefaultTab(tabId) {
        currentDefaultTabId = tabId == null ? null : assertTabId(tabId);
        return runtime.tab;
      },
      setBindings({ executeCommand: nextExec, displayValue: nextVal, displayImage: nextImg } = {}) {
        if (typeof nextExec === "function") currentExecute = nextExec;
        if (typeof nextVal === "function") currentDisplayValue = nextVal;
        if (typeof nextImg === "function") currentDisplayImage = nextImg;
      },
    };

    return runtime;
  }

  /**
   * Pure JS stateful async REPL evaluator using chained closure `eval` so
   * `const`, `let`, `var`, `function`, and `class` declarations persist across
   * turns, while capturing `return` values or final expressions, `console.*`,
   * `display()`, `displayImage()`, and `nodeRepl.write()`.
   */
  function createStatefulEvaluator({
    globals = {},
    onLog = null,
    onDisplay = null,
    onImage = null,
  } = {}) {
    const STANDARD_KEYS = ["console", "display", "displayImage", "nodeRepl", "browser", "tabs", "tab"];
    const baseGlobals = { ...(globals && typeof globals === "object" ? globals : {}) };

    const rootKeySet = new Set(STANDARD_KEYS);
    for (const key of Object.keys(baseGlobals)) {
      if (VALID_IDENT_RE.test(key)) rootKeySet.add(key);
    }
    const rootKeys = Array.from(rootKeySet);

    let activeOutput = null;
    let activeOnLog = onLog;
    let activeOnDisplay = onDisplay;
    let activeOnImage = onImage;

    function emitLog(level, args) {
      const entry = {
        level,
        text: formatConsoleArgs(args),
        args: Array.from(args, (arg) => toSerializableValue(arg)),
      };
      if (activeOutput) activeOutput.logs.push(entry);
      if (typeof activeOnLog === "function") activeOnLog(entry);
    }

    function emitDisplay(value) {
      const serialized = toSerializableValue(value);
      if (activeOutput) activeOutput.displays.push(serialized);
      if (typeof activeOnDisplay === "function") activeOnDisplay(serialized);
    }

    function emitImage(image) {
      const normalized = normalizeImagePayload(image);
      if (activeOutput) activeOutput.images.push(normalized);
      if (typeof activeOnImage === "function") activeOnImage(normalized);
    }

    const timers = new Map();
    const counters = new Map();

    const replConsole = Object.freeze({
      log: (...args) => emitLog("log", args),
      info: (...args) => emitLog("info", args),
      warn: (...args) => emitLog("warn", args),
      error: (...args) => emitLog("error", args),
      debug: (...args) => emitLog("debug", args),
      dir: (value) => emitLog("log", [value]),
      table: (value) => emitLog("log", [value]),
      assert: (condition, ...args) => {
        if (!condition) emitLog("error", ["Assertion failed:", ...(args.length ? args : [""])]);
      },
      count: (label = "default") => {
        const key = String(label);
        const next = (counters.get(key) || 0) + 1;
        counters.set(key, next);
        emitLog("log", [`${key}: ${next}`]);
      },
      countReset: (label = "default") => {
        counters.delete(String(label));
      },
      time: (label = "default") => {
        timers.set(String(label), Date.now());
      },
      timeEnd: (label = "default") => {
        const key = String(label);
        const started = timers.get(key);
        timers.delete(key);
        if (started !== undefined) {
          emitLog("log", [`${key}: ${Date.now() - started}ms`]);
        }
      },
      clear: () => {},
    });

    const externalDisplay = typeof baseGlobals.display === "function" ? baseGlobals.display : null;
    const externalDisplayImage = typeof baseGlobals.displayImage === "function" ? baseGlobals.displayImage : null;

    const replDisplay = (...args) => {
      if (args.length === 0) return;
      const payload = args.length === 1 ? args[0] : args;
      emitDisplay(payload);
      if (externalDisplay && externalDisplay !== emitDisplay && externalDisplay !== replDisplay) {
        externalDisplay(...args);
      }
    };

    const replDisplayImage = (image) => {
      emitImage(image);
      if (externalDisplayImage && externalDisplayImage !== emitImage && externalDisplayImage !== replDisplayImage) {
        externalDisplayImage(image);
      }
    };

    const replNodeRepl = Object.freeze({
      write: replDisplay,
      writeImage: replDisplayImage,
    });

    let rootSetGlobals = null;
    let currentEval = null;

    function buildRootScope() {
      const assignLines = rootKeys
        .map(
          (k) =>
            `if (Object.prototype.hasOwnProperty.call(__cabUpdates, ${JSON.stringify(k)})) ${k} = __cabUpdates[${JSON.stringify(k)}];`,
        )
        .join("\n");

      const factory = new Function(
        "__cabInitial",
        `"use strict";
let ${rootKeys.join(", ")};
const __cabSetGlobals = (__cabUpdates) => {
${assignLines}
};
__cabSetGlobals(__cabInitial);
const __cabEval = async (__cabCode) => eval(__cabCode);
return { __cabSetGlobals, __cabEval };`,
      );

      const initialValues = {
        ...baseGlobals,
        console: baseGlobals.console || replConsole,
        display: replDisplay,
        displayImage: replDisplayImage,
        nodeRepl: replNodeRepl,
      };

      const scope = factory(initialValues);
      rootSetGlobals = scope.__cabSetGlobals;
      currentEval = scope.__cabEval;
    }

    buildRootScope();

    function setGlobals(updates) {
      if (!updates || typeof updates !== "object") return;
      rootSetGlobals(updates);
    }

    function setGlobal(name, value) {
      if (!VALID_IDENT_RE.test(name)) {
        throw new TypeError(`Invalid global identifier: ${String(name)}`);
      }
      rootSetGlobals({ [name]: value });
    }

    function reset() {
      timers.clear();
      counters.clear();
      buildRootScope();
    }

    async function evaluate(script, options = {}) {
      const output = createEmptyOutput();
      const prevOutput = activeOutput;
      const prevOnLog = activeOnLog;
      const prevOnDisplay = activeOnDisplay;
      const prevOnImage = activeOnImage;

      activeOutput = output;
      if (options.onLog !== undefined) activeOnLog = options.onLog;
      if (options.onDisplay !== undefined) activeOnDisplay = options.onDisplay;
      if (options.onImage !== undefined) activeOnImage = options.onImage;

      try {
        if (typeof script !== "string") {
          throw new TypeError("Script must be a string");
        }

        const extraParamNames = [];
        const extraParamValues = [];
        if (options.globals && typeof options.globals === "object") {
          const rootUpdates = {};
          for (const [key, val] of Object.entries(options.globals)) {
            if (!VALID_IDENT_RE.test(key)) continue;
            if (rootKeySet.has(key)) {
              rootUpdates[key] = val;
            } else {
              extraParamNames.push(key);
              extraParamValues.push(val);
            }
          }
          if (Object.keys(rootUpdates).length > 0) {
            rootSetGlobals(rootUpdates);
          }
        }

        const rewritten = rewriteScriptForReturn(script, extraParamNames);
        // Compile-only check surfaces user SyntaxErrors cleanly without mutating scope.
        new AsyncFunction(...extraParamNames, rewritten);

        let capturedNext = null;
        const paramHeader = ["__cabCaptureNext", ...extraParamNames].join(", ");
        const wrapperCode = `(async (${paramHeader}) => {\n__cabCaptureNext(async (__cabNextCode) => eval(__cabNextCode));\n${rewritten}\n})`;
        const turnFn = await currentEval(wrapperCode);
        const rawValue = await turnFn((nextFn) => {
          capturedNext = nextFn;
        }, ...extraParamValues);

        if (typeof capturedNext === "function") {
          currentEval = capturedNext;
        }
        output.value = toSerializableValue(rawValue);
        return { ok: true, output };
      } catch (error) {
        return {
          ok: false,
          output,
          error: serializeKernelError(error, error?.name === "SyntaxError" ? "syntax_error" : "runtime_error"),
        };
      } finally {
        activeOutput = prevOutput;
        activeOnLog = prevOnLog;
        activeOnDisplay = prevOnDisplay;
        activeOnImage = prevOnImage;
      }
    }

    return {
      evaluate,
      setGlobal,
      setGlobals,
      reset,
      emitLog,
      emitDisplay,
      emitImage,
    };
  }

  /**
   * Composes `createBrowserRuntime` and `createStatefulEvaluator` into a single
   * turn-aware session used by both the sandboxed Worker and headless Node tests.
   */
  function createKernelSession({
    executeCommand,
    defaultTabId = null,
    onLog = null,
    onDisplay = null,
    onImage = null,
  } = {}) {
    let evaluator = null;
    const runtime = createBrowserRuntime({
      executeCommand,
      displayValue: (value) => evaluator?.emitDisplay(value),
      displayImage: (image) => evaluator?.emitImage(image),
      defaultTabId,
    });

    evaluator = createStatefulEvaluator({
      globals: {
        browser: runtime.browser,
        tabs: runtime.tabs,
        tab: runtime.tab,
      },
      onLog,
      onDisplay,
      onImage,
    });

    return {
      runtime,
      evaluator,
      async execute(script, requestMeta = {}) {
        const effectiveTabId = requestMeta && Object.prototype.hasOwnProperty.call(requestMeta, "tabId")
          ? requestMeta.tabId
          : defaultTabId;
        const nextTab = effectiveTabId != null ? runtime.setDefaultTab(effectiveTabId) : runtime.setDefaultTab(null);
        return evaluator.evaluate(script, {
          globals: {
            browser: runtime.browser,
            tabs: runtime.tabs,
            tab: nextTab,
          },
        });
      },
      reset() {
        runtime.setDefaultTab(defaultTabId);
        evaluator.reset();
      },
    };
  }

  /**
   * Runs inside the sandboxed Blob/data-URL Web Worker, handling `WORKER_INIT`
   * (receiving the MessageChannel `agentPort`) and `WORKER_EXEC` turns.
   */
  function createWorkerMessageLoop(workerGlobal) {
    let agentPort = null;
    let activeExecutionId = null;
    let nextRequestId = 1;
    const pendingCommands = new Map();

    function rejectAllPending(code, message) {
      for (const entry of pendingCommands.values()) {
        entry.reject(codedError(code, message));
      }
      pendingCommands.clear();
    }

    function executeCommand(command, params = {}) {
      if (!agentPort) {
        return Promise.reject(codedError("kernel_not_initialized", "Kernel agent command port is not connected"));
      }
      const executionId = activeExecutionId;
      const requestId = `cmd_${nextRequestId++}`;
      return new Promise((resolve, reject) => {
        pendingCommands.set(requestId, { resolve, reject });
        try {
          agentPort.postMessage({
            type: internalTypes.WORKER_CMD_REQUEST,
            requestId,
            executionId,
            command,
            params: toSerializableValue(params),
          });
        } catch (error) {
          pendingCommands.delete(requestId);
          reject(error);
        }
      });
    }

    function handleAgentPortMessage(event) {
      const msg = event?.data;
      if (!msg || msg.type !== internalTypes.WORKER_CMD_RESPONSE) return;
      const pending = pendingCommands.get(msg.requestId);
      if (!pending) return;
      pendingCommands.delete(msg.requestId);
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        pending.reject(deserializeKernelError(msg.error, "command_error"));
      }
    }

    function streamEmit(kind, payload) {
      if (!activeExecutionId) return;
      const msg = {
        type: internalTypes.WORKER_EMIT,
        executionId: activeExecutionId,
        kind,
        payload,
      };
      // Send emissions over agentPort when connected so they stay strictly FIFO
      // ordered ahead of any subsequent cab:kernel-command requests.
      if (agentPort) {
        agentPort.postMessage(msg);
      } else {
        workerGlobal.postMessage(msg);
      }
    }

    const session = createKernelSession({
      executeCommand,
      onLog(entry) {
        streamEmit("log", entry);
      },
      onDisplay(value) {
        streamEmit("display", value);
      },
      onImage(image) {
        streamEmit("image", image);
      },
    });

    workerGlobal.onmessage = async (event) => {
      const msg = event?.data;
      if (!msg || typeof msg !== "object") return;

      if (msg.type === internalTypes.WORKER_INIT) {
        const port = event.ports?.[0] || msg.agentPort || null;
        if (agentPort && agentPort !== port) {
          try {
            agentPort.close?.();
          } catch {}
        }
        agentPort = port;
        if (agentPort) {
          agentPort.onmessage = handleAgentPortMessage;
          agentPort.start?.();
        }
        workerGlobal.postMessage({ type: internalTypes.WORKER_READY });
        return;
      }

      if (msg.type === internalTypes.WORKER_EXEC) {
        const execId = msg.id;
        activeExecutionId = execId;
        try {
          const result = await session.execute(msg.script, msg.requestMeta || {});
          workerGlobal.postMessage({
            type: internalTypes.WORKER_RESULT,
            id: execId,
            ok: result.ok,
            value: result.output.value,
            output: result.output,
            ...(result.error ? { error: result.error } : {}),
          });
        } catch (error) {
          workerGlobal.postMessage({
            type: internalTypes.WORKER_RESULT,
            id: execId,
            ok: false,
            error: serializeKernelError(error, "worker_error"),
          });
        } finally {
          if (activeExecutionId === execId) {
            activeExecutionId = null;
          }
          pendingCommands.clear();
        }
      }
    };

    return { session, rejectAllPending };
  }

  return {
    KERNEL_COMMANDS,
    rewriteScriptForReturn,
    createBrowserRuntime,
    createStatefulEvaluator,
    createKernelSession,
    createWorkerMessageLoop,
  };
}

const runtimeModule = initReplRuntimeModule(initProtocolHelpers(), INTERNAL_MESSAGE_TYPES);

export const {
  KERNEL_COMMANDS,
  rewriteScriptForReturn,
  createBrowserRuntime,
  createStatefulEvaluator,
  createKernelSession,
  createWorkerMessageLoop,
} = runtimeModule;

/**
 * Generates the standalone JavaScript source executed inside the sandboxed
 * Blob or data-URL Web Worker.
 */
export function buildWorkerSource() {
  return [
    '"use strict";',
    `const __cabInternalTypes = ${JSON.stringify(INTERNAL_MESSAGE_TYPES)};`,
    `const __cabProtocol = (${initProtocolHelpers.toString()})();`,
    `(${initReplRuntimeModule.toString()})(__cabProtocol, __cabInternalTypes).createWorkerMessageLoop(self);`,
  ].join("\n");
}
