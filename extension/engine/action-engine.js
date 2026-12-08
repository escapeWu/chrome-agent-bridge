/**
 * Clean-room Multi-Layer Browser Action Engine for Chrome Agent Bridge.
 *
 * Provides low-level CUA coordinate/keyboard primitives (`clickPoint`,
 * `moveMouse`, `dragPath`, `scrollPoint`, `typeText`, `dispatchKeyPress`),
 * full xdotool + Playwright key mapping (`resolveKeyDescriptor`,
 * `resolveModifiersMask`), and all 9 semantic Accessibility Tree actions
 * (`performAxAction`) with OOPIF coordinate projection, JS dialog handling,
 * deferred page load handoff, and visual cursor overlay integration.
 */

const DEFAULT_PAGE_LOAD_TIMEOUT_MS = 10_000;
const DEFAULT_DRAG_STEPS = 8;

const MODIFIER_BITS = {
  Alt: 1,
  Control: 2,
  Meta: 4,
  Shift: 8,
};

const MOUSE_BUTTON_MASKS = {
  left: 1,
  right: 2,
  middle: 4,
  back: 8,
  forward: 16,
};

const MOUSE_BUTTON_ALIASES = {
  left: "left",
  primary: "left",
  right: "right",
  secondary: "right",
  middle: "middle",
  auxiliary: "middle",
  back: "back",
  forward: "forward",
};

const SCROLL_DIRECTIONS = {
  up: "up",
  u: "up",
  down: "down",
  d: "down",
  left: "left",
  l: "left",
  right: "right",
  r: "right",
};

function codedError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details !== undefined) error.details = details;
  return error;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function detectPlatform() {
  const hint = globalThis.navigator?.userAgentData?.platform
    || globalThis.navigator?.platform
    || globalThis.navigator?.userAgent
    || globalThis.process?.platform
    || "";
  return String(hint);
}

function isMacPlatform(platform) {
  const p = String(platform ?? detectPlatform());
  return /mac|darwin/i.test(p);
}

function buildKeyDefinitions() {
  /** @type {Map<string, object>} */
  const defs = new Map();
  const register = (aliases, def) => {
    for (const alias of aliases) {
      defs.set(alias.toLowerCase(), def);
    }
  };

  // Control & navigation keys (Playwright + xdotool aliases)
  register(["Enter", "Return"], { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r", unmodifiedText: "\r" });
  register(["KP_Enter", "NumpadEnter"], { key: "Enter", code: "NumpadEnter", windowsVirtualKeyCode: 13, text: "\r", unmodifiedText: "\r", location: 3 });
  register(["Escape", "Esc"], { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  register(["Tab", "ISO_Left_Tab"], { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
  register(["Backspace", "BackSpace"], { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
  register(["Delete", "Del", "KP_Delete"], { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 });
  register(["Insert", "Ins", "KP_Insert"], { key: "Insert", code: "Insert", windowsVirtualKeyCode: 45 });
  register(["Space", " "], { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " ", unmodifiedText: " " });
  register(["ArrowUp", "Up", "KP_Up"], { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 });
  register(["ArrowDown", "Down", "KP_Down"], { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
  register(["ArrowLeft", "Left", "KP_Left"], { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 });
  register(["ArrowRight", "Right", "KP_Right"], { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
  register(["Home", "KP_Home"], { key: "Home", code: "Home", windowsVirtualKeyCode: 36 });
  register(["End", "KP_End"], { key: "End", code: "End", windowsVirtualKeyCode: 35 });
  register(["PageUp", "Page_Up", "Prior", "KP_Page_Up", "KP_Prior"], { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 });
  register(["PageDown", "Page_Down", "Next", "KP_Page_Down", "KP_Next"], { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 });
  register(["CapsLock", "Caps_Lock"], { key: "CapsLock", code: "CapsLock", windowsVirtualKeyCode: 20 });
  register(["NumLock", "Num_Lock"], { key: "NumLock", code: "NumLock", windowsVirtualKeyCode: 144 });
  register(["ScrollLock", "Scroll_Lock"], { key: "ScrollLock", code: "ScrollLock", windowsVirtualKeyCode: 145 });
  register(["PrintScreen", "Print"], { key: "PrintScreen", code: "PrintScreen", windowsVirtualKeyCode: 44 });
  register(["Pause", "Break"], { key: "Pause", code: "Pause", windowsVirtualKeyCode: 19 });
  register(["ContextMenu", "Menu"], { key: "ContextMenu", code: "ContextMenu", windowsVirtualKeyCode: 93 });

  // Function keys F1-F24
  for (let i = 1; i <= 24; i += 1) {
    register([`F${i}`], { key: `F${i}`, code: `F${i}`, windowsVirtualKeyCode: 111 + i });
  }

  // Keypad digits & operators
  for (let d = 0; d <= 9; d += 1) {
    register([`KP_${d}`, `Numpad${d}`], {
      key: String(d),
      code: `Numpad${d}`,
      windowsVirtualKeyCode: 96 + d,
      text: String(d),
      unmodifiedText: String(d),
      location: 3,
    });
  }
  register(["KP_Add", "NumpadAdd"], { key: "+", code: "NumpadAdd", windowsVirtualKeyCode: 107, text: "+", unmodifiedText: "+", location: 3 });
  register(["KP_Subtract", "NumpadSubtract"], { key: "-", code: "NumpadSubtract", windowsVirtualKeyCode: 109, text: "-", unmodifiedText: "-", location: 3 });
  register(["KP_Multiply", "NumpadMultiply"], { key: "*", code: "NumpadMultiply", windowsVirtualKeyCode: 106, text: "*", unmodifiedText: "*", location: 3 });
  register(["KP_Divide", "NumpadDivide"], { key: "/", code: "NumpadDivide", windowsVirtualKeyCode: 111, text: "/", unmodifiedText: "/", location: 3 });
  register(["KP_Decimal", "NumpadDecimal"], { key: ".", code: "NumpadDecimal", windowsVirtualKeyCode: 110, text: ".", unmodifiedText: ".", location: 3 });

  // Modifier keys
  register(["Alt", "AltLeft", "Alt_L", "Option", "OptionLeft"], {
    key: "Alt", code: "AltLeft", windowsVirtualKeyCode: 18, location: 1, isModifier: true, modifierBit: MODIFIER_BITS.Alt,
  });
  register(["AltRight", "Alt_R", "OptionRight"], {
    key: "Alt", code: "AltRight", windowsVirtualKeyCode: 18, location: 2, isModifier: true, modifierBit: MODIFIER_BITS.Alt,
  });
  register(["Control", "Ctrl", "ControlLeft", "Control_L", "Ctrl_L"], {
    key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17, location: 1, isModifier: true, modifierBit: MODIFIER_BITS.Control,
  });
  register(["ControlRight", "Control_R", "Ctrl_R"], {
    key: "Control", code: "ControlRight", windowsVirtualKeyCode: 17, location: 2, isModifier: true, modifierBit: MODIFIER_BITS.Control,
  });
  register(["Meta", "MetaLeft", "Meta_L", "Super", "Super_L", "Command", "Cmd", "OS", "Win", "Windows"], {
    key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91, location: 1, isModifier: true, modifierBit: MODIFIER_BITS.Meta,
  });
  register(["MetaRight", "Meta_R", "Super_R"], {
    key: "Meta", code: "MetaRight", windowsVirtualKeyCode: 92, location: 2, isModifier: true, modifierBit: MODIFIER_BITS.Meta,
  });
  register(["Shift", "ShiftLeft", "Shift_L"], {
    key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16, location: 1, isModifier: true, modifierBit: MODIFIER_BITS.Shift,
  });
  register(["ShiftRight", "Shift_R"], {
    key: "Shift", code: "ShiftRight", windowsVirtualKeyCode: 16, location: 2, isModifier: true, modifierBit: MODIFIER_BITS.Shift,
  });

  // xdotool named punctuation aliases
  const punctAliases = [
    [["minus"], "-", "Minus", 189, false, "-"],
    [["underscore"], "_", "Minus", 189, true, "-"],
    [["equal"], "=", "Equal", 187, false, "="],
    [["plus"], "+", "Equal", 187, true, "="],
    [["bracketleft"], "[", "BracketLeft", 219, false, "["],
    [["braceleft"], "{", "BracketLeft", 219, true, "["],
    [["bracketright"], "]", "BracketRight", 221, false, "]"],
    [["braceright"], "}", "BracketRight", 221, true, "]"],
    [["backslash"], "\\", "Backslash", 220, false, "\\"],
    [["bar"], "|", "Backslash", 220, true, "\\"],
    [["semicolon"], ";", "Semicolon", 186, false, ";"],
    [["colon"], ":", "Semicolon", 186, true, ";"],
    [["apostrophe", "quoteright"], "'", "Quote", 222, false, "'"],
    [["quotedbl"], "\"", "Quote", 222, true, "'"],
    [["comma"], ",", "Comma", 188, false, ","],
    [["less"], "<", "Comma", 188, true, ","],
    [["period"], ".", "Period", 190, false, "."],
    [["greater"], ">", "Period", 190, true, "."],
    [["slash"], "/", "Slash", 191, false, "/"],
    [["question"], "?", "Slash", 191, true, "/"],
    [["grave", "quoteleft"], "`", "Backquote", 192, false, "`"],
    [["asciitilde"], "~", "Backquote", 192, true, "`"],
    [["exclam"], "!", "Digit1", 49, true, "1"],
    [["at"], "@", "Digit2", 50, true, "2"],
    [["numbersign"], "#", "Digit3", 51, true, "3"],
    [["dollar"], "$", "Digit4", 52, true, "4"],
    [["percent"], "%", "Digit5", 53, true, "5"],
    [["asciicircum"], "^", "Digit6", 54, true, "6"],
    [["ampersand"], "&", "Digit7", 55, true, "7"],
    [["asterisk"], "*", "Digit8", 56, true, "8"],
    [["parenleft"], "(", "Digit9", 57, true, "9"],
    [["parenright"], ")", "Digit0", 48, true, "0"],
  ];

  for (const [names, ch, code, vk, shifted, unmodified] of punctAliases) {
    register(names, {
      key: ch,
      code,
      windowsVirtualKeyCode: vk,
      text: ch,
      unmodifiedText: unmodified,
      shifted,
    });
  }

  return defs;
}

const KEY_DEFS = buildKeyDefinitions();

const CHAR_PUNCT_MAP = {
  "-": { code: "Minus", vk: 189, shifted: false, unmodified: "-" },
  "_": { code: "Minus", vk: 189, shifted: true, unmodified: "-" },
  "=": { code: "Equal", vk: 187, shifted: false, unmodified: "=" },
  "+": { code: "Equal", vk: 187, shifted: true, unmodified: "=" },
  "[": { code: "BracketLeft", vk: 219, shifted: false, unmodified: "[" },
  "{": { code: "BracketLeft", vk: 219, shifted: true, unmodified: "[" },
  "]": { code: "BracketRight", vk: 221, shifted: false, unmodified: "]" },
  "}": { code: "BracketRight", vk: 221, shifted: true, unmodified: "]" },
  "\\": { code: "Backslash", vk: 220, shifted: false, unmodified: "\\" },
  "|": { code: "Backslash", vk: 220, shifted: true, unmodified: "\\" },
  ";": { code: "Semicolon", vk: 186, shifted: false, unmodified: ";" },
  ":": { code: "Semicolon", vk: 186, shifted: true, unmodified: ";" },
  "'": { code: "Quote", vk: 222, shifted: false, unmodified: "'" },
  "\"": { code: "Quote", vk: 222, shifted: true, unmodified: "'" },
  ",": { code: "Comma", vk: 188, shifted: false, unmodified: "," },
  "<": { code: "Comma", vk: 188, shifted: true, unmodified: "," },
  ".": { code: "Period", vk: 190, shifted: false, unmodified: "." },
  ">": { code: "Period", vk: 190, shifted: true, unmodified: "." },
  "/": { code: "Slash", vk: 191, shifted: false, unmodified: "/" },
  "?": { code: "Slash", vk: 191, shifted: true, unmodified: "/" },
  "`": { code: "Backquote", vk: 192, shifted: false, unmodified: "`" },
  "~": { code: "Backquote", vk: 192, shifted: true, unmodified: "`" },
  "!": { code: "Digit1", vk: 49, shifted: true, unmodified: "1" },
  "@": { code: "Digit2", vk: 50, shifted: true, unmodified: "2" },
  "#": { code: "Digit3", vk: 51, shifted: true, unmodified: "3" },
  "$": { code: "Digit4", vk: 52, shifted: true, unmodified: "4" },
  "%": { code: "Digit5", vk: 53, shifted: true, unmodified: "5" },
  "^": { code: "Digit6", vk: 54, shifted: true, unmodified: "6" },
  "&": { code: "Digit7", vk: 55, shifted: true, unmodified: "7" },
  "*": { code: "Digit8", vk: 56, shifted: true, unmodified: "8" },
  "(": { code: "Digit9", vk: 57, shifted: true, unmodified: "9" },
  ")": { code: "Digit0", vk: 48, shifted: true, unmodified: "0" },
};

const SHIFTED_CHAR_FROM_UNSHIFTED = {
  "-": "_", "=": "+", "[": "{", "]": "}", "\\": "|", ";": ":", "'": "\"",
  ",": "<", ".": ">", "/": "?", "`": "~",
  "1": "!", "2": "@", "3": "#", "4": "$", "5": "%", "6": "^", "7": "&", "8": "*", "9": "(", "0": ")",
};

const MAC_SHORTCUT_COMMANDS = {
  a: ["selectAll"],
  c: ["copy"],
  v: ["paste"],
  x: ["cut"],
  z: ["undo"],
};

function splitKeyCombo(spec) {
  if (spec === "+") return ["+"];
  const tokens = [];
  let buf = "";
  for (let i = 0; i < spec.length; i += 1) {
    const ch = spec[i];
    if (ch === "+") {
      if (buf.length > 0) {
        tokens.push(buf);
        buf = "";
      } else if (i === spec.length - 1 || spec[i + 1] === "+") {
        tokens.push("+");
      }
    } else {
      buf += ch;
    }
  }
  if (buf.length > 0) tokens.push(buf);
  return tokens.map((t) => (t === " " ? " " : t.trim())).filter((t) => t.length > 0);
}

function resolveSingleKeyToken(token, platform) {
  const lower = token.toLowerCase();
  if (lower === "controlormeta" || lower === "cmdorctrl" || lower === "commandorcontrol" || lower === "primary") {
    return resolveSingleKeyToken(isMacPlatform(platform) ? "Meta" : "Control", platform);
  }

  const fromTable = KEY_DEFS.get(lower);
  if (fromTable) {
    return {
      key: fromTable.key,
      code: fromTable.code,
      windowsVirtualKeyCode: fromTable.windowsVirtualKeyCode,
      nativeVirtualKeyCode: fromTable.windowsVirtualKeyCode,
      text: fromTable.text,
      unmodifiedText: fromTable.unmodifiedText,
      location: fromTable.location ?? 0,
      isModifier: Boolean(fromTable.isModifier),
      modifierBit: fromTable.modifierBit ?? 0,
      shifted: Boolean(fromTable.shifted),
    };
  }

  // Standard Playwright `KeyA` / `Digit0` code aliases
  if (/^Key[A-Z]$/.test(token)) {
    const ch = token.slice(3).toLowerCase();
    const vk = ch.toUpperCase().charCodeAt(0);
    return {
      key: ch,
      code: token,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
      text: ch,
      unmodifiedText: ch,
      location: 0,
      isModifier: false,
      modifierBit: 0,
      shifted: false,
    };
  }
  if (/^Digit[0-9]$/.test(token)) {
    const d = token.slice(5);
    const vk = d.charCodeAt(0);
    return {
      key: d,
      code: token,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
      text: d,
      unmodifiedText: d,
      location: 0,
      isModifier: false,
      modifierBit: 0,
      shifted: false,
    };
  }

  if (token.length === 1) {
    const codePoint = token.charCodeAt(0);
    if (codePoint >= 97 && codePoint <= 122) {
      const upper = token.toUpperCase();
      return {
        key: token,
        code: `Key${upper}`,
        windowsVirtualKeyCode: upper.charCodeAt(0),
        nativeVirtualKeyCode: upper.charCodeAt(0),
        text: token,
        unmodifiedText: token,
        location: 0,
        isModifier: false,
        modifierBit: 0,
        shifted: false,
      };
    }
    if (codePoint >= 65 && codePoint <= 90) {
      const lowerCh = token.toLowerCase();
      return {
        key: token,
        code: `Key${token}`,
        windowsVirtualKeyCode: codePoint,
        nativeVirtualKeyCode: codePoint,
        text: token,
        unmodifiedText: lowerCh,
        location: 0,
        isModifier: false,
        modifierBit: 0,
        shifted: true,
      };
    }
    if (codePoint >= 48 && codePoint <= 57) {
      return {
        key: token,
        code: `Digit${token}`,
        windowsVirtualKeyCode: codePoint,
        nativeVirtualKeyCode: codePoint,
        text: token,
        unmodifiedText: token,
        location: 0,
        isModifier: false,
        modifierBit: 0,
        shifted: false,
      };
    }
    const punct = CHAR_PUNCT_MAP[token];
    if (punct) {
      return {
        key: token,
        code: punct.code,
        windowsVirtualKeyCode: punct.vk,
        nativeVirtualKeyCode: punct.vk,
        text: token,
        unmodifiedText: punct.unmodified,
        location: 0,
        isModifier: false,
        modifierBit: 0,
        shifted: punct.shifted,
      };
    }
    return {
      key: token,
      code: "",
      windowsVirtualKeyCode: 0,
      nativeVirtualKeyCode: 0,
      text: token,
      unmodifiedText: token,
      location: 0,
      isModifier: false,
      modifierBit: 0,
      shifted: false,
    };
  }

  throw codedError("invalid_key", `Unknown key specification: "${token}"`);
}

/**
 * Compute CDP modifier bitmask (`Alt=1, Control=2, Meta=4, Shift=8`) from a
 * number, key string/combo, or array of modifier names.
 *
 * @param {number|string|string[]|null|undefined} keys
 * @param {string} [platform]
 * @returns {number}
 */
export function resolveModifiersMask(keys, platform) {
  if (keys == null) return 0;
  if (typeof keys === "number") {
    return Number.isFinite(keys) ? (keys & 0x0f) : 0;
  }
  const tokens = [];
  if (typeof keys === "string") {
    if (keys.trim().length === 0) return 0;
    tokens.push(...splitKeyCombo(keys));
  } else if (Array.isArray(keys)) {
    for (const item of keys) {
      if (typeof item === "string" && item.trim().length > 0) {
        tokens.push(...splitKeyCombo(item));
      }
    }
  } else {
    throw codedError("invalid_request", "modifiers must be a number, string, or string array");
  }

  let mask = 0;
  for (const token of tokens) {
    try {
      const desc = resolveSingleKeyToken(token, platform);
      if (desc.isModifier) mask |= desc.modifierBit;
    } catch {
      // Ignore non-modifier tokens when computing modifier mask from a combo string.
    }
  }
  return mask;
}

/**
 * Resolve a single key or key combo (`"Return"`, `"KP_7"`, `"super+c"`,
 * `"ControlOrMeta+v"`, `"Shift+Tab"`, `"Alt+Left"`) into a CDP key descriptor.
 *
 * @param {string} keySpec
 * @param {{ platform?: string }} [options]
 */
export function resolveKeyDescriptor(keySpec, { platform } = {}) {
  if (typeof keySpec !== "string" || keySpec.length === 0) {
    throw codedError("invalid_key", "keySpec must be a non-empty string");
  }
  const effectivePlatform = platform ?? detectPlatform();
  const tokens = splitKeyCombo(keySpec);
  if (tokens.length === 0) {
    throw codedError("invalid_key", `Empty keySpec: "${keySpec}"`);
  }

  const parsed = tokens.map((tok) => resolveSingleKeyToken(tok, effectivePlatform));
  if (parsed.length === 1) {
    const single = parsed[0];
    return {
      ...single,
      modifiers: single.isModifier ? single.modifierBit : 0,
      modifierKeys: [],
    };
  }

  const modifierKeys = [];
  let modifiers = 0;
  const primary = parsed[parsed.length - 1];
  for (let i = 0; i < parsed.length - 1; i += 1) {
    const tok = parsed[i];
    if (!tok.isModifier) {
      throw codedError("invalid_key", `Non-modifier key "${tokens[i]}" cannot precede "${tokens[parsed.length - 1]}" in combo "${keySpec}"`);
    }
    if ((modifiers & tok.modifierBit) === 0) {
      modifierKeys.push(tok);
      modifiers |= tok.modifierBit;
    }
  }
  if (primary.isModifier) {
    modifiers |= primary.modifierBit;
  }

  let key = primary.key;
  let text = primary.text;
  const unmodifiedText = primary.unmodifiedText ?? primary.text;
  const hasNonShiftMod = (modifiers & (MODIFIER_BITS.Alt | MODIFIER_BITS.Control | MODIFIER_BITS.Meta)) !== 0;
  const hasShift = (modifiers & MODIFIER_BITS.Shift) !== 0;

  if (hasShift && typeof key === "string" && key.length === 1) {
    if (key >= "a" && key <= "z") {
      key = key.toUpperCase();
      text = key;
    } else if (SHIFTED_CHAR_FROM_UNSHIFTED[key]) {
      key = SHIFTED_CHAR_FROM_UNSHIFTED[key];
      text = key;
    }
  }

  // Control/Meta/Alt shortcuts do not produce printable character text.
  if (hasNonShiftMod) {
    text = undefined;
  }

  let commands;
  if (
    isMacPlatform(effectivePlatform)
    && (modifiers & MODIFIER_BITS.Meta) !== 0
    && (modifiers & (MODIFIER_BITS.Control | MODIFIER_BITS.Alt)) === 0
    && typeof primary.key === "string"
  ) {
    const lower = primary.key.toLowerCase();
    if (lower === "z" && hasShift) {
      commands = ["redo"];
    } else if (MAC_SHORTCUT_COMMANDS[lower]) {
      commands = MAC_SHORTCUT_COMMANDS[lower];
    }
  }

  return {
    ...primary,
    key,
    text,
    unmodifiedText,
    modifiers,
    modifierKeys,
    ...(commands ? { commands } : {}),
  };
}

function normalizeMouseButton(button) {
  const raw = String(button ?? "left").trim().toLowerCase();
  const mapped = MOUSE_BUTTON_ALIASES[raw];
  if (!mapped) {
    throw codedError("invalid_request", `Unsupported mouse button: ${button}`);
  }
  return mapped;
}

function normalizePointArg(point) {
  if (Array.isArray(point) && point.length >= 2) {
    const x = Number(point[0]);
    const y = Number(point[1]);
    if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
  }
  if (point && typeof point === "object") {
    const x = Number(point.x);
    const y = Number(point.y);
    if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
  }
  return null;
}

function quadMetrics(quad) {
  if (!Array.isArray(quad) || quad.length < 8) return null;
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  if (!xs.every(Number.isFinite) || !ys.every(Number.isFinite)) return null;
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const width = maxX - minX;
  const height = maxY - minY;
  return {
    minX,
    minY,
    maxX,
    maxY,
    width,
    height,
    cx: (xs[0] + xs[1] + xs[2] + xs[3]) / 4,
    cy: (ys[0] + ys[1] + ys[2] + ys[3]) / 4,
    area: width * height,
  };
}

function targetSessionKey(target) {
  return target?.sessionId || "root";
}

function markdownToSimpleHtml(md) {
  const escaped = String(md)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return escaped
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/\*(.+?)\*/g, "<em>$1</em>")
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\r?\n/g, "<br>");
}

function htmlToPlainText(html) {
  return String(html)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .trim();
}

function resolveDialogAction(node) {
  const dlg = node?.javaScriptDialog;
  if (!dlg) return null;
  if (typeof dlg === "object") {
    const kind = String(dlg.action || dlg.kind || dlg.control || "").toLowerCase();
    if (kind === "accept" || kind === "ok" || kind === "confirm") return "accept";
    if (kind === "dismiss" || kind === "cancel") return "dismiss";
    if (kind === "prompt" || kind === "input" || kind === "textbox") return "prompt";
  }
  const role = String(node?.role || "").toLowerCase();
  const name = String(node?.name || "").toLowerCase();
  if (role === "textbox" || role === "input") return "prompt";
  if (/cancel|dismiss|close|no/i.test(name)) return "dismiss";
  return "accept";
}

export class ActionEngine {
  /**
   * @param {object} [options]
   * @param {object} options.cdp
   * @param {object|null} [options.axEngine]
   * @param {object|null} [options.locatorEngine]
   * @param {object|null} [options.overlayController]
   * @param {"synthesizeScrollGesture"|"mouseWheel"} [options.scrollMethod]
   * @param {string} [options.platform]
   * @param {boolean} [options.requireSubmitConfirmation]
   * @param {number} [options.defaultPageLoadTimeoutMs]
   */
  constructor({
    cdp,
    axEngine = null,
    locatorEngine = null,
    overlayController = null,
    scrollMethod = "synthesizeScrollGesture",
    platform = detectPlatform(),
    requireSubmitConfirmation = false,
    defaultPageLoadTimeoutMs = DEFAULT_PAGE_LOAD_TIMEOUT_MS,
  } = {}) {
    if (!cdp || typeof cdp.call !== "function" || typeof cdp.ensureAttached !== "function") {
      throw codedError("invalid_cdp", "ActionEngine requires a CDP client with ensureAttached and call");
    }
    this.cdp = cdp;
    this.axEngine = axEngine;
    this.locatorEngine = locatorEngine;
    this.overlayController = overlayController;
    this.scrollMethod = scrollMethod;
    this.platform = platform;
    this.requireSubmitConfirmation = Boolean(requireSubmitConfirmation);
    this.defaultPageLoadTimeoutMs = defaultPageLoadTimeoutMs;
    /** @type {Map<number, string>} */
    this._stagedDialogPrompts = new Map();
  }

  setAxEngine(axEngine) {
    this.axEngine = axEngine;
  }

  setLocatorEngine(locatorEngine) {
    this.locatorEngine = locatorEngine;
  }

  setOverlayController(overlayController) {
    this.overlayController = overlayController;
  }

  async _callTarget(target, method, params = {}, opts = {}) {
    if (typeof this.cdp.callTarget === "function") {
      return this.cdp.callTarget(target, method, params, opts);
    }
    return this.cdp.call(target.tabId, method, params, opts);
  }

  async _moveOverlayBestEffort({ sessionId, turnId, tabId, x, y, waitForArrival }) {
    if (!this.overlayController || typeof this.overlayController.moveMouse !== "function") return;
    try {
      await this.overlayController.moveMouse({ sessionId, turnId, tabId, x, y, waitForArrival });
    } catch {
      // Visual cursor overlay is best-effort and must never block or fail a CDP action.
    }
  }

  /**
   * Click at `(x, y)` (top-level viewport coordinates) with optional OOPIF
   * `inputTarget`/`inputPoint`, overlay cursor animation, and navigation wait
   * (deferred cleanly via `deferPageLoadWait` when provided).
   */
  async clickPoint(
    tabId,
    {
      x,
      y,
      button = "left",
      clickCount = 1,
      modifiers = 0,
      durationMs = 0,
      inputTarget = null,
      inputPoint = null,
      deferPageLoadWait = null,
      sessionId = "default",
      turnId = "default",
      debuggerSessionId = null,
      waitForArrival,
    } = {},
  ) {
    const topX = Number(x);
    const topY = Number(y);
    if (!Number.isFinite(topX) || !Number.isFinite(topY)) {
      throw codedError("invalid_request", "clickPoint requires finite x and y coordinates");
    }
    const normalizedButton = normalizeMouseButton(button);
    const buttonsMask = MOUSE_BUTTON_MASKS[normalizedButton];
    const count = Math.max(1, Math.min(10, Math.round(Number(clickCount) || 1)));
    const holdMs = Math.max(0, Number(durationMs) || 0);
    const modifiersMask = resolveModifiersMask(modifiers, this.platform);

    const dispatchTarget = inputTarget || { tabId };
    const dispatchX = Number.isFinite(Number(inputPoint?.x)) ? Number(inputPoint.x) : topX;
    const dispatchY = Number.isFinite(Number(inputPoint?.y)) ? Number(inputPoint.y) : topY;

    await this.cdp.ensureAttached(tabId, { sessionId, debuggerSessionId });

    // Start observing page navigation BEFORE clicking so fast redirects are never missed.
    let resolveFinishSignal;
    const finishSignal = new Promise((resolve) => {
      resolveFinishSignal = resolve;
    });
    const pageLoadPromise = typeof this.cdp.waitForPageLoadEvent === "function"
      ? this.cdp.waitForPageLoadEvent(tabId, {
          timeoutMs: this.defaultPageLoadTimeoutMs,
          finishSignal,
        })
      : Promise.resolve();
    // Prevent unhandled rejections if the click throws before the caller receives pageLoadPromise.
    pageLoadPromise.catch(() => {});

    await this._moveOverlayBestEffort({ sessionId, turnId, tabId, x: topX, y: topY, waitForArrival });

    let mouseDown = false;
    let activeClickNumber = 1;
    try {
      await this._callTarget(dispatchTarget, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: dispatchX,
        y: dispatchY,
        button: "none",
        buttons: 0,
        modifiers: modifiersMask,
      });

      for (let i = 1; i <= count; i += 1) {
        activeClickNumber = i;
        await this._callTarget(dispatchTarget, "Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: dispatchX,
          y: dispatchY,
          button: normalizedButton,
          buttons: buttonsMask,
          clickCount: i,
          modifiers: modifiersMask,
        });
        mouseDown = true;

        if (holdMs > 0) {
          await sleep(holdMs);
        }

        await this._callTarget(dispatchTarget, "Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: dispatchX,
          y: dispatchY,
          button: normalizedButton,
          buttons: 0,
          clickCount: i,
          modifiers: modifiersMask,
        });
        mouseDown = false;
      }
    } finally {
      if (mouseDown) {
        try {
          await this._callTarget(dispatchTarget, "Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: dispatchX,
            y: dispatchY,
            button: normalizedButton,
            buttons: 0,
            clickCount: activeClickNumber,
            modifiers: modifiersMask,
          });
        } catch {
          // Do not mask original click failure.
        }
      }
      resolveFinishSignal();
    }

    const deferred = typeof deferPageLoadWait === "function";
    if (deferred) {
      deferPageLoadWait(pageLoadPromise);
    } else {
      await pageLoadPromise;
    }

    return {
      clicked: true,
      x: topX,
      y: topY,
      button: normalizedButton,
      clickCount: count,
      modifiers: modifiersMask,
      deferredPageLoad: deferred,
    };
  }

  /**
   * Move the mouse pointer (and visual overlay cursor) to `(x, y)`.
   */
  async moveMouse(
    tabId,
    {
      x,
      y,
      modifiers = 0,
      inputTarget = null,
      inputPoint = null,
      sessionId = "default",
      turnId = "default",
      debuggerSessionId = null,
      waitForArrival,
    } = {},
  ) {
    const topX = Number(x);
    const topY = Number(y);
    if (!Number.isFinite(topX) || !Number.isFinite(topY)) {
      throw codedError("invalid_request", "moveMouse requires finite x and y coordinates");
    }
    const modifiersMask = resolveModifiersMask(modifiers, this.platform);
    const dispatchTarget = inputTarget || { tabId };
    const dispatchX = Number.isFinite(Number(inputPoint?.x)) ? Number(inputPoint.x) : topX;
    const dispatchY = Number.isFinite(Number(inputPoint?.y)) ? Number(inputPoint.y) : topY;

    await this.cdp.ensureAttached(tabId, { sessionId, debuggerSessionId });
    await this._moveOverlayBestEffort({ sessionId, turnId, tabId, x: topX, y: topY, waitForArrival });
    await this._callTarget(dispatchTarget, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: dispatchX,
      y: dispatchY,
      button: "none",
      buttons: 0,
      modifiers: modifiersMask,
    });
    return { moved: true, x: topX, y: topY };
  }

  /**
   * Press at `path[0]`, move smoothly across intermediate points (using
   * `waitForArrival: false` for intermediate overlay updates), and release at
   * `path[path.length - 1]` with `finally` release safety.
   */
  async dragPath(
    tabId,
    {
      path,
      button = "left",
      modifiers = 0,
      stepDelayMs = 10,
      sessionId = "default",
      turnId = "default",
      debuggerSessionId = null,
      waitForArrival,
    } = {},
  ) {
    if (!Array.isArray(path) || path.length < 2) {
      throw codedError("invalid_request", "dragPath requires a path array of at least 2 points");
    }
    const points = path.map((pt, idx) => {
      const norm = normalizePointArg(pt);
      if (!norm) throw codedError("invalid_request", `Invalid drag point at index ${idx}`);
      return norm;
    });

    const normalizedButton = normalizeMouseButton(button);
    const buttonsMask = MOUSE_BUTTON_MASKS[normalizedButton];
    const modifiersMask = resolveModifiersMask(modifiers, this.platform);
    const delayMs = Math.max(0, Number(stepDelayMs) || 0);
    const target = { tabId };

    await this.cdp.ensureAttached(tabId, { sessionId, debuggerSessionId });

    const start = points[0];
    await this._moveOverlayBestEffort({ sessionId, turnId, tabId, x: start.x, y: start.y, waitForArrival });
    await this._callTarget(target, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: start.x,
      y: start.y,
      button: "none",
      buttons: 0,
      modifiers: modifiersMask,
    });

    let mouseDown = false;
    let lastPoint = start;
    try {
      await this._callTarget(target, "Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: start.x,
        y: start.y,
        button: normalizedButton,
        buttons: buttonsMask,
        clickCount: 1,
        modifiers: modifiersMask,
      });
      mouseDown = true;

      for (let i = 1; i < points.length; i += 1) {
        const pt = points[i];
        lastPoint = pt;
        const isIntermediate = i < points.length - 1;
        await this._moveOverlayBestEffort({
          sessionId,
          turnId,
          tabId,
          x: pt.x,
          y: pt.y,
          waitForArrival: isIntermediate ? false : false,
        });
        await this._callTarget(target, "Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: pt.x,
          y: pt.y,
          button: normalizedButton,
          buttons: buttonsMask,
          modifiers: modifiersMask,
        });
        if (delayMs > 0 && isIntermediate) {
          await sleep(delayMs);
        }
      }

      const end = points[points.length - 1];
      await this._callTarget(target, "Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: end.x,
        y: end.y,
        button: normalizedButton,
        buttons: 0,
        clickCount: 1,
        modifiers: modifiersMask,
      });
      mouseDown = false;
    } finally {
      if (mouseDown) {
        try {
          await this._callTarget(target, "Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: lastPoint.x,
            y: lastPoint.y,
            button: normalizedButton,
            buttons: 0,
            clickCount: 1,
            modifiers: modifiersMask,
          });
        } catch {
          // Avoid masking the abort/error that interrupted the drag.
        }
      }
    }

    return {
      dragged: true,
      points: points.length,
      from: start,
      to: points[points.length - 1],
    };
  }

  /**
   * Scroll at `(x, y)` by `(scrollX, scrollY)` using `Input.synthesizeScrollGesture`
   * (with `mouseWheel` fallback). Positive `scrollY` scrolls down; positive `scrollX`
   * scrolls right.
   */
  async scrollPoint(
    tabId,
    {
      x,
      y,
      scrollX = 0,
      scrollY = 0,
      modifiers = 0,
      sessionId = "default",
      turnId = "default",
      debuggerSessionId = null,
      waitForArrival,
    } = {},
  ) {
    const px = Number(x);
    const py = Number(y);
    const dx = Number(scrollX);
    const dy = Number(scrollY);
    if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(dx) || !Number.isFinite(dy)) {
      throw codedError("invalid_request", "scrollPoint requires finite x, y, scrollX, and scrollY");
    }
    const modifiersMask = resolveModifiersMask(modifiers, this.platform);
    const target = { tabId };

    await this.cdp.ensureAttached(tabId, { sessionId, debuggerSessionId });
    await this._moveOverlayBestEffort({ sessionId, turnId, tabId, x: px, y: py, waitForArrival });

    let methodUsed = "mouseWheel";
    if (this.scrollMethod === "synthesizeScrollGesture" && modifiersMask === 0) {
      try {
        // CDP synthesizeScrollGesture uses gesture finger-drag direction,
        // which is negated relative to content scroll delta (+scrollY => -yDistance).
        await this._callTarget(target, "Input.synthesizeScrollGesture", {
          x: Math.round(px),
          y: Math.round(py),
          xDistance: -Math.round(dx),
          yDistance: -Math.round(dy),
          preventFling: true,
          speed: 1200,
        });
        methodUsed = "synthesizeScrollGesture";
      } catch {
        await this._callTarget(target, "Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: px,
          y: py,
          deltaX: dx,
          deltaY: dy,
          modifiers: modifiersMask,
        });
        methodUsed = "mouseWheel";
      }
    } else {
      await this._callTarget(target, "Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: px,
        y: py,
        deltaX: dx,
        deltaY: dy,
        modifiers: modifiersMask,
      });
    }

    return {
      scrolled: true,
      x: px,
      y: py,
      scrollX: dx,
      scrollY: dy,
      method: methodUsed,
    };
  }

  /**
   * Insert text via CDP `Input.insertText`, splitting newlines into real Enter
   * key presses so forms/multiline editors handle line breaks cleanly.
   */
  async typeText(tabId, { text, target = null, sessionId = "default", debuggerSessionId = null } = {}) {
    if (typeof text !== "string") {
      throw codedError("invalid_request", "typeText requires a string text value");
    }
    await this.cdp.ensureAttached(tabId, { sessionId, debuggerSessionId });
    const dispatchTarget = target || { tabId };
    const segments = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");

    for (let i = 0; i < segments.length; i += 1) {
      if (segments[i].length > 0) {
        await this._callTarget(dispatchTarget, "Input.insertText", { text: segments[i] });
      }
      if (i < segments.length - 1) {
        await this.dispatchKeyPress(tabId, { keys: "Enter", target: dispatchTarget, sessionId, debuggerSessionId });
      }
    }

    return { typed: true, length: text.length };
  }

  /**
   * Press a key, key chord (`"Control+a"`, `"super+c"`, `"ControlOrMeta+v"`),
   * or array of keys, holding modifiers cleanly and releasing all held keys in
   * reverse order even if an error occurs.
   */
  async dispatchKeyPress(tabId, { keys, durationMs = 0, target = null, sessionId = "default", debuggerSessionId = null } = {}) {
    if (keys == null || (typeof keys !== "string" && !Array.isArray(keys))) {
      throw codedError("invalid_request", "dispatchKeyPress requires keys as a string or non-empty string array");
    }
    await this.cdp.ensureAttached(tabId, { sessionId, debuggerSessionId });
    const dispatchTarget = target || { tabId };
    const holdMs = Math.max(0, Number(durationMs) || 0);

    let keySpec;
    if (Array.isArray(keys)) {
      const cleaned = keys.filter((k) => typeof k === "string" && k.length > 0);
      if (cleaned.length === 0) {
        throw codedError("invalid_request", "dispatchKeyPress requires at least one key");
      }
      // If all leading entries are modifiers, treat as a single chord (e.g. ["Control", "Shift", "P"]).
      const allLeadingModifiers = cleaned.slice(0, -1).every((tok) => {
        try {
          const d = resolveSingleKeyToken(tok, this.platform);
          return d.isModifier;
        } catch {
          return false;
        }
      });
      if (allLeadingModifiers) {
        keySpec = cleaned.join("+");
      } else {
        // Sequential key presses (e.g. ["Tab", "Enter"]).
        let last = null;
        for (const item of cleaned) {
          last = await this.dispatchKeyPress(tabId, { keys: item, durationMs: holdMs, target: dispatchTarget, sessionId, debuggerSessionId });
        }
        return last;
      }
    } else {
      keySpec = keys;
    }

    const desc = resolveKeyDescriptor(keySpec, { platform: this.platform });
    const pressedModifiers = [];
    let currentModifiers = 0;
    let primaryDown = false;

    try {
      for (const mod of desc.modifierKeys) {
        currentModifiers |= mod.modifierBit;
        await this._callTarget(dispatchTarget, "Input.dispatchKeyEvent", {
          type: "rawKeyDown",
          key: mod.key,
          code: mod.code,
          windowsVirtualKeyCode: mod.windowsVirtualKeyCode,
          nativeVirtualKeyCode: mod.nativeVirtualKeyCode,
          location: mod.location,
          modifiers: currentModifiers,
        });
        pressedModifiers.push({ mod, maskAfter: currentModifiers });
      }

      const fullMask = currentModifiers | (desc.isModifier ? desc.modifierBit : 0);
      const downType = desc.text ? "keyDown" : "rawKeyDown";
      const downParams = {
        type: downType,
        key: desc.key,
        code: desc.code,
        windowsVirtualKeyCode: desc.windowsVirtualKeyCode,
        nativeVirtualKeyCode: desc.nativeVirtualKeyCode,
        location: desc.location,
        modifiers: fullMask,
        ...(desc.text ? { text: desc.text, unmodifiedText: desc.unmodifiedText ?? desc.text } : {}),
        ...(desc.commands ? { commands: desc.commands } : {}),
      };
      await this._callTarget(dispatchTarget, "Input.dispatchKeyEvent", downParams);
      primaryDown = true;

      if (holdMs > 0) {
        await sleep(holdMs);
      }

      await this._callTarget(dispatchTarget, "Input.dispatchKeyEvent", {
        type: "keyUp",
        key: desc.key,
        code: desc.code,
        windowsVirtualKeyCode: desc.windowsVirtualKeyCode,
        nativeVirtualKeyCode: desc.nativeVirtualKeyCode,
        location: desc.location,
        modifiers: currentModifiers,
      });
      primaryDown = false;
    } finally {
      if (primaryDown) {
        try {
          await this._callTarget(dispatchTarget, "Input.dispatchKeyEvent", {
            type: "keyUp",
            key: desc.key,
            code: desc.code,
            windowsVirtualKeyCode: desc.windowsVirtualKeyCode,
            nativeVirtualKeyCode: desc.nativeVirtualKeyCode,
            location: desc.location,
            modifiers: currentModifiers,
          });
        } catch {
          // Best-effort key release.
        }
      }
      for (let i = pressedModifiers.length - 1; i >= 0; i -= 1) {
        const { mod } = pressedModifiers[i];
        currentModifiers &= ~mod.modifierBit;
        try {
          await this._callTarget(dispatchTarget, "Input.dispatchKeyEvent", {
            type: "keyUp",
            key: mod.key,
            code: mod.code,
            windowsVirtualKeyCode: mod.windowsVirtualKeyCode,
            nativeVirtualKeyCode: mod.nativeVirtualKeyCode,
            location: mod.location,
            modifiers: currentModifiers,
          });
        } catch {
          // Best-effort modifier release.
        }
      }
    }

    return {
      pressed: true,
      keys: keySpec,
      key: desc.key,
      code: desc.code,
      modifiers: desc.modifiers,
    };
  }

  _requireAxEngine() {
    if (!this.axEngine || typeof this.axEngine.targetForElement !== "function") {
      throw codedError("ax_engine_missing", "ActionEngine requires axEngine with targetForElement");
    }
    return this.axEngine;
  }

  async _focusAxNode(node, { requireEditable = false, sessionId = "default", debuggerSessionId = null } = {}) {
    if (this.locatorEngine && typeof this.locatorEngine.focusNode === "function") {
      return this.locatorEngine.focusNode(node, { requireEditable, sessionId, debuggerSessionId });
    }
    const target = node.target || { tabId: node.tabId };
    try {
      await this._callTarget(target, "DOM.scrollIntoViewIfNeeded", { backendNodeId: node.backendNodeId });
    } catch { /* ignore */ }
    const resolved = await this._callTarget(target, "DOM.resolveNode", { backendNodeId: node.backendNodeId });
    const objectId = resolved?.object?.objectId;
    if (objectId) {
      try {
        await this._callTarget(target, "Runtime.callFunctionOn", {
          objectId,
          returnByValue: true,
          functionDeclaration: "function() { if (typeof this.focus === 'function') this.focus(); return true; }",
        });
      } finally {
        try { await this._callTarget(target, "Runtime.releaseObject", { objectId }); } catch { /* ignore */ }
      }
    } else {
      await this._callTarget(target, "DOM.focus", { backendNodeId: node.backendNodeId });
    }
    return { focused: true, backendNodeId: node.backendNodeId };
  }

  async _measureNodeLocalQuad(nodeTarget, backendNodeId) {
    try {
      const quadsRes = await this._callTarget(nodeTarget, "DOM.getContentQuads", { backendNodeId });
      const quads = quadsRes?.quads || [];
      for (const quad of quads) {
        const m = quadMetrics(quad);
        if (m && (m.width > 0 || m.height > 0)) return m;
      }
    } catch {
      // Fallback to DOM.getBoxModel below.
    }

    try {
      const boxRes = await this._callTarget(nodeTarget, "DOM.getBoxModel", { backendNodeId });
      const quad = boxRes?.model?.content || boxRes?.model?.border || boxRes?.model?.padding;
      const m = quadMetrics(quad);
      if (m) return m;
    } catch {
      // Fallback to getBoundingClientRect via DOM.resolveNode below.
    }

    const resolved = await this._callTarget(nodeTarget, "DOM.resolveNode", { backendNodeId });
    const objectId = resolved?.object?.objectId;
    if (!objectId) {
      throw codedError("ax_geometry_unavailable", `Unable to compute geometry for backendNodeId ${backendNodeId}`);
    }
    try {
      const res = await this._callTarget(nodeTarget, "Runtime.callFunctionOn", {
        objectId,
        returnByValue: true,
        functionDeclaration: `function() {
          const r = this.getBoundingClientRect ? this.getBoundingClientRect() : null;
          if (!r) return null;
          return { minX: r.left, minY: r.top, maxX: r.right, maxY: r.bottom, width: r.width, height: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2, area: r.width * r.height };
        }`,
      });
      const m = res?.result?.value;
      if (m && Number.isFinite(m.cx) && Number.isFinite(m.cy)) return m;
    } finally {
      try { await this._callTarget(nodeTarget, "Runtime.releaseObject", { objectId }); } catch { /* ignore */ }
    }

    throw codedError("ax_geometry_unavailable", `Unable to compute geometry for backendNodeId ${backendNodeId}`);
  }

  /**
   * Resolve an AX node to top-level viewport point `(topX, topY)`, frame-local
   * point `(localX, localY)`, and CDP dispatch `inputTarget`/`inputPoint`,
   * projecting coordinates across OOPIF parent frames via `DOM.getBoxModel`.
   */
  async _resolveAxNodeGeometry(tabId, node, sessionId) {
    const nodeTarget = node.target || { tabId };
    try {
      await this._callTarget(nodeTarget, "DOM.scrollIntoViewIfNeeded", { backendNodeId: node.backendNodeId });
    } catch {
      // Best-effort scroll into view.
    }

    const localMetrics = await this._measureNodeLocalQuad(nodeTarget, node.backendNodeId);
    const localPoint = { x: localMetrics.cx, y: localMetrics.cy };
    let topX = localPoint.x;
    let topY = localPoint.y;

    // Project OOPIF coordinates into top-level viewport coordinates by walking parent frames.
    // Note: Same-process iframes share a CDP target session, and CDP DOM.getContentQuads
    // already returns coordinates relative to the local root of that process. Only add
    // parent owner iframe offsets when crossing a distinct CDP target session (OOPIF).
    if (node.frameId && typeof this.axEngine?.frameForId === "function") {
      const visited = new Set();
      let currentFrame = this.axEngine.frameForId(tabId, node.frameId, sessionId);
      while (currentFrame && currentFrame.parentFrameId && !visited.has(currentFrame.frameId)) {
        visited.add(currentFrame.frameId);
        const parentFrame = this.axEngine.frameForId(tabId, currentFrame.parentFrameId, sessionId);
        if (!parentFrame) break;

        const childTarget = currentFrame.target || nodeTarget;
        const parentTarget = parentFrame.target || { tabId };
        if (targetSessionKey(childTarget) !== targetSessionKey(parentTarget)) {
          let ownerBackendNodeId = currentFrame.ownerBackendNodeId;
          if (ownerBackendNodeId == null) {
            try {
              const owner = await this._callTarget(parentTarget, "DOM.getFrameOwner", { frameId: currentFrame.frameId });
              ownerBackendNodeId = owner?.backendNodeId ?? null;
            } catch {
              ownerBackendNodeId = null;
            }
          }
          if (ownerBackendNodeId != null) {
            const ownerBox = await this._measureNodeLocalQuad(parentTarget, ownerBackendNodeId);
            topX += ownerBox.minX;
            topY += ownerBox.minY;
          }
        }
        currentFrame = parentFrame;
      }
    }

    const isOopif = Boolean(nodeTarget.sessionId);
    return {
      nodeTarget,
      localMetrics,
      localPoint,
      topPoint: { x: topX, y: topY },
      inputTarget: isOopif ? nodeTarget : { tabId },
      inputPoint: isOopif ? localPoint : { x: topX, y: topY },
    };
  }

  async _inspectClickNodeInDom(nodeTarget, backendNodeId, localPoint) {
    let resolved = null;
    try {
      resolved = await this._callTarget(nodeTarget, "DOM.resolveNode", { backendNodeId });
    } catch {
      return null;
    }
    const objectId = resolved?.object?.objectId;
    if (!objectId) return null;

    try {
      const res = await this._callTarget(nodeTarget, "Runtime.callFunctionOn", {
        objectId,
        arguments: [{ value: localPoint.x }, { value: localPoint.y }],
        returnByValue: true,
        functionDeclaration: `function(x, y) {
          const tag = String(this.tagName || "").toUpperCase();
          const type = tag === "INPUT" || tag === "BUTTON" ? String(this.type || this.getAttribute("type") || "").toLowerCase() : "";
          const isOption = tag === "OPTION";
          const inForm = Boolean(this.form || (typeof this.closest === "function" && this.closest("form")));
          const isSubmit = (tag === "INPUT" && (type === "submit" || type === "image"))
            || (tag === "BUTTON" && (type === "submit" || (type === "" && inForm)));

          let hitOk = true;
          let obscuredBy = null;
          if (!isOption && typeof document.elementFromPoint === "function") {
            const hit = document.elementFromPoint(x, y);
            if (hit) {
              const related = hit === this
                || (typeof this.contains === "function" && this.contains(hit))
                || (typeof hit.contains === "function" && hit.contains(this))
                || (this.labels && Array.from(this.labels).some((l) => l === hit || (l.contains && l.contains(hit))));
              if (!related) {
                hitOk = false;
                obscuredBy = String(hit.tagName || "").toLowerCase() + (hit.id ? "#" + hit.id : "");
              }
            }
          }
          return { tag: tag.toLowerCase(), isOption, isSubmit, hitOk, obscuredBy };
        }`,
      });
      return res?.result?.value || null;
    } catch {
      return null;
    } finally {
      try { await this._callTarget(nodeTarget, "Runtime.releaseObject", { objectId }); } catch { /* ignore */ }
    }
  }

  async _selectNativeOptionNode(nodeTarget, backendNodeId) {
    const resolved = await this._callTarget(nodeTarget, "DOM.resolveNode", { backendNodeId });
    const objectId = resolved?.object?.objectId;
    if (!objectId) {
      throw codedError("ax_node_not_resolved", `Could not resolve <option> node ${backendNodeId}`);
    }
    try {
      const res = await this._callTarget(nodeTarget, "Runtime.callFunctionOn", {
        objectId,
        returnByValue: true,
        functionDeclaration: `function() {
          const select = (typeof this.closest === "function" && this.closest("select")) || this.parentElement;
          if (!select || String(select.tagName || "").toUpperCase() !== "SELECT") {
            return { ok: false, reason: "no_parent_select" };
          }
          if (!select.multiple && select.options) {
            for (let i = 0; i < select.options.length; i += 1) {
              select.options[i].selected = (select.options[i] === this);
            }
            select.value = this.value;
          } else {
            this.selected = true;
          }
          select.dispatchEvent(new Event("input", { bubbles: true }));
          select.dispatchEvent(new Event("change", { bubbles: true }));
          return { ok: true, value: this.value, label: (this.label || this.textContent || "").trim() };
        }`,
      });
      const out = res?.result?.value;
      if (!out || !out.ok) {
        throw codedError("ax_option_select_failed", `Unable to select native <option>: ${out?.reason || "unknown"}`);
      }
      return out;
    } finally {
      try { await this._callTarget(nodeTarget, "Runtime.releaseObject", { objectId }); } catch { /* ignore */ }
    }
  }

  async _resolveViewportCenter(tabId) {
    try {
      const metrics = await this.cdp.call(tabId, "Page.getLayoutMetrics", {});
      const vp = metrics?.cssLayoutViewport || metrics?.layoutViewport || metrics?.cssVisualViewport || metrics?.visualViewport;
      const width = Number(vp?.clientWidth ?? vp?.width);
      const height = Number(vp?.clientHeight ?? vp?.height);
      if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
        return { x: width / 2, y: height / 2, width, height };
      }
    } catch {
      // Fallback defaults below.
    }
    return { x: 640, y: 360, width: 1280, height: 720 };
  }

  /**
   * Execute one of the 9 semantic AX actions (`click`, `set_value`, `type_text`,
   * `paste`, `press_key`, `scroll`, `drag`, `select_text`, `perform_secondary_action`)
   * plus direct JS dialog synthetic target handling.
   */
  async performAxAction(
    tabId,
    action,
    {
      sessionId = "default",
      turnId = "default",
      debuggerSessionId = null,
      confirmed = false,
      waitForArrival,
      requireSubmitConfirmation = this.requireSubmitConfirmation,
    } = {},
  ) {
    if (!action || typeof action !== "object") {
      throw codedError("invalid_action", "action must be an object");
    }
    const kind = String(action.kind || action.type || "").trim();
    if (!kind) {
      throw codedError("invalid_action", "action.kind is required");
    }

    await this.cdp.ensureAttached(tabId, { sessionId, debuggerSessionId });

    const deferPageLoadWait = typeof this.axEngine?.trackDeferredPageLoad === "function"
      ? (promise) => this.axEngine.trackDeferredPageLoad(tabId, promise, sessionId)
      : undefined;

    const getElementIndex = (obj = action) => {
      if (Number.isInteger(obj.element_index)) return obj.element_index;
      if (Number.isInteger(obj.elementIndex)) return obj.elementIndex;
      if (Number.isInteger(obj.target)) return obj.target;
      return null;
    };

    const getPointFromAction = (obj = action) => {
      return normalizePointArg(obj.point)
        || normalizePointArg(obj.coordinate)
        || normalizePointArg(obj.coordinates)
        || (Array.isArray(obj.target) ? normalizePointArg(obj.target) : null)
        || (obj.x != null && obj.y != null ? normalizePointArg({ x: obj.x, y: obj.y }) : null);
    };

    // 1. CLICK
    if (kind === "click") {
      const elementIndex = getElementIndex();
      const button = action.mouse_button ?? action.mouseButton ?? action.button ?? "left";
      const clickCount = action.click_count ?? action.clickCount ?? 1;
      const modifiers = action.key ?? action.modifiers ?? 0;
      const durationMs = action.durationMs ?? action.duration ?? 0;
      const isConfirmed = Boolean(confirmed || action.confirmed);

      if (elementIndex != null) {
        const ax = this._requireAxEngine();
        const node = ax.targetForElement(tabId, elementIndex, sessionId);

        // Handle JS dialog synthetic controls directly via cdp.handleJsDialog.
        if (node?.javaScriptDialog) {
          const dialogAction = resolveDialogAction(node);
          if (dialogAction === "prompt") {
            return { handled: true, dialog: true, action: "prompt_focused", elementIndex };
          }
          const accept = dialogAction === "accept";
          const promptText = action.promptText ?? action.prompt_text ?? this._stagedDialogPrompts.get(tabId);
          await this.cdp.handleJsDialog(tabId, {
            accept,
            ...(accept && promptText !== undefined ? { promptText } : {}),
          });
          this._stagedDialogPrompts.delete(tabId);
          return {
            clicked: true,
            dialog: true,
            accept,
            ...(accept && promptText !== undefined ? { promptText } : {}),
            elementIndex,
          };
        }

        // Native <option> selection shortcut (OS select popup cannot be clicked reliably by coordinates).
        if (node.isOptionElement) {
          const selected = await this._selectNativeOptionNode(node.target || { tabId }, node.backendNodeId);
          return { clicked: true, optionSelected: true, elementIndex, value: selected.value, label: selected.label };
        }

        const geom = await this._resolveAxNodeGeometry(tabId, node, sessionId);
        const domInfo = await this._inspectClickNodeInDom(geom.nodeTarget, node.backendNodeId, geom.localPoint);

        if (domInfo?.isOption) {
          const selected = await this._selectNativeOptionNode(geom.nodeTarget, node.backendNodeId);
          return { clicked: true, optionSelected: true, elementIndex, value: selected.value, label: selected.label };
        }

        const isSubmitButton = Boolean(node.isSubmit || domInfo?.isSubmit);
        if (requireSubmitConfirmation && isSubmitButton && !isConfirmed) {
          throw codedError(
            "confirmation_required",
            `Clicking form submit button [${elementIndex}] "${node.name || ""}" requires confirmed: true`,
            { elementIndex, role: node.role, name: node.name },
          );
        }

        if (domInfo && domInfo.hitOk === false && !action.force) {
          throw codedError(
            "action_target_obscured",
            `Element [${elementIndex}] is obscured by ${domInfo.obscuredBy || "another element"}`,
            { elementIndex, obscuredBy: domInfo.obscuredBy },
          );
        }

        const clickResult = await this.clickPoint(tabId, {
          x: geom.topPoint.x,
          y: geom.topPoint.y,
          button,
          clickCount,
          modifiers,
          durationMs,
          inputTarget: geom.inputTarget,
          inputPoint: geom.inputPoint,
          deferPageLoadWait,
          sessionId,
          turnId,
          debuggerSessionId,
          waitForArrival,
        });
        return { ...clickResult, elementIndex };
      }

      const pt = getPointFromAction();
      if (!pt) {
        throw codedError("invalid_action", "click requires element_index or [x, y] coordinates");
      }
      return this.clickPoint(tabId, {
        x: pt.x,
        y: pt.y,
        button,
        clickCount,
        modifiers,
        durationMs,
        deferPageLoadWait,
        sessionId,
        turnId,
        debuggerSessionId,
        waitForArrival,
      });
    }

    // 2. SET_VALUE
    if (kind === "set_value") {
      const elementIndex = getElementIndex();
      if (elementIndex == null) {
        throw codedError("invalid_action", "set_value requires element_index");
      }
      const ax = this._requireAxEngine();
      const node = ax.targetForElement(tabId, elementIndex, sessionId);
      const rawValue = action.value;
      if (rawValue === undefined) {
        throw codedError("invalid_action", "set_value requires value");
      }

      if (node?.javaScriptDialog) {
        const strVal = String(rawValue);
        this._stagedDialogPrompts.set(tabId, strVal);
        return { valueSet: true, dialog: true, elementIndex, value: strVal };
      }

      if (node.isValueSettable === false) {
        throw codedError("ax_value_not_settable", `Element [${elementIndex}] does not support set_value`, {
          elementIndex,
          role: node.role,
          name: node.name,
        });
      }

      // ARIA tab click fallback.
      if (String(node.role || "").toLowerCase() === "tab") {
        const clickRes = await this.performAxAction(
          tabId,
          { kind: "click", element_index: elementIndex },
          { sessionId, turnId, debuggerSessionId, confirmed, waitForArrival, requireSubmitConfirmation: false },
        );
        return { valueSet: true, clickedTab: true, elementIndex, clickResult: clickRes };
      }

      const nodeTarget = node.target || { tabId };
      try {
        await this._callTarget(nodeTarget, "DOM.scrollIntoViewIfNeeded", { backendNodeId: node.backendNodeId });
      } catch { /* ignore */ }

      const resolved = await this._callTarget(nodeTarget, "DOM.resolveNode", { backendNodeId: node.backendNodeId });
      const objectId = resolved?.object?.objectId;
      if (!objectId) {
        throw codedError("ax_node_not_resolved", `Could not resolve node for set_value [${elementIndex}]`);
      }

      let outcome;
      try {
        const fnRes = await this._callTarget(nodeTarget, "Runtime.callFunctionOn", {
          objectId,
          arguments: [{ value: rawValue }],
          returnByValue: true,
          functionDeclaration: `function(val) {
            const tag = String(this.tagName || "").toUpperCase();
            const role = (this.getAttribute && (this.getAttribute("role") || "")).toLowerCase();
            if (role === "tab") {
              return { ok: true, needsTabClick: true };
            }
            if (typeof this.focus === "function") this.focus();
            const strVal = String(val ?? "");

            if (tag === "SELECT") {
              const options = Array.from(this.options || []);
              const norm = (s) => String(s ?? "").replace(/\\s+/g, " ").trim();
              const target = options.find((o) => o.value === strVal)
                || options.find((o) => norm(o.label || o.textContent) === norm(strVal));
              if (!target) return { ok: false, reason: "option_not_found" };
              if (!this.multiple) {
                for (const o of options) o.selected = (o === target);
                this.value = target.value;
              } else {
                target.selected = true;
              }
              this.dispatchEvent(new Event("input", { bubbles: true }));
              this.dispatchEvent(new Event("change", { bubbles: true }));
              return { ok: true, method: "select", value: target.value };
            }

            if (tag === "INPUT") {
              const type = String(this.type || this.getAttribute("type") || "text").toLowerCase();
              if (type === "checkbox" || type === "radio") {
                const desired = typeof val === "boolean" ? val : ["true", "1", "on", "checked"].includes(strVal.toLowerCase());
                this.checked = desired;
                this.dispatchEvent(new Event("input", { bubbles: true }));
                this.dispatchEvent(new Event("change", { bubbles: true }));
                return { ok: true, method: "checkable", value: String(desired) };
              }
              const fireInput = () => {
                if (typeof InputEvent === "function") {
                  this.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: strVal }));
                } else {
                  this.dispatchEvent(new Event("input", { bubbles: true }));
                }
              };
              const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
              if (desc && typeof desc.set === "function") desc.set.call(this, strVal);
              else this.value = strVal;
              if (typeof KeyboardEvent === "function") {
                this.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true }));
              }
              fireInput();
              if (typeof KeyboardEvent === "function") {
                this.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true }));
              }
              this.dispatchEvent(new Event("change", { bubbles: true }));
              return { ok: true, method: "native_setter", value: this.value };
            }

            if (tag === "TEXTAREA") {
              const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
              if (desc && typeof desc.set === "function") desc.set.call(this, strVal);
              else this.value = strVal;
              if (typeof InputEvent === "function") {
                this.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: strVal }));
              } else {
                this.dispatchEvent(new Event("input", { bubbles: true }));
              }
              this.dispatchEvent(new Event("change", { bubbles: true }));
              return { ok: true, method: "native_setter", value: this.value };
            }

            if (this.isContentEditable === true || (this.getAttribute && ["", "true", "plaintext-only"].includes(this.getAttribute("contenteditable")))) {
              this.textContent = strVal;
              if (typeof InputEvent === "function") {
                this.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: strVal }));
              } else {
                this.dispatchEvent(new Event("input", { bubbles: true }));
              }
              this.dispatchEvent(new Event("change", { bubbles: true }));
              return { ok: true, method: "contenteditable", value: this.textContent };
            }

            return { ok: true, needsCdpInsert: true };
          }`,
        });
        if (fnRes?.exceptionDetails) {
          throw codedError("set_value_failed", fnRes.exceptionDetails.text || "set_value threw in DOM");
        }
        outcome = fnRes?.result?.value;
      } finally {
        try { await this._callTarget(nodeTarget, "Runtime.releaseObject", { objectId }); } catch { /* ignore */ }
      }

      if (!outcome || !outcome.ok) {
        throw codedError("set_value_failed", `set_value failed on [${elementIndex}]: ${outcome?.reason || "unknown"}`, {
          elementIndex,
          reason: outcome?.reason,
        });
      }

      if (outcome.needsTabClick) {
        const clickRes = await this.performAxAction(
          tabId,
          { kind: "click", element_index: elementIndex },
          { sessionId, turnId, debuggerSessionId, confirmed, waitForArrival, requireSubmitConfirmation: false },
        );
        return { valueSet: true, clickedTab: true, elementIndex, clickResult: clickRes };
      }

      if (outcome.needsCdpInsert) {
        await this.dispatchKeyPress(tabId, { keys: "ControlOrMeta+a", target: nodeTarget, sessionId, debuggerSessionId });
        await this.dispatchKeyPress(tabId, { keys: "Backspace", target: nodeTarget, sessionId, debuggerSessionId });
        await this.typeText(tabId, { text: String(rawValue), target: nodeTarget, sessionId, debuggerSessionId });
        return { valueSet: true, elementIndex, value: String(rawValue), method: "cdp_insert_text" };
      }

      return { valueSet: true, elementIndex, value: outcome.value ?? String(rawValue), method: outcome.method };
    }

    // 3. TYPE_TEXT
    if (kind === "type_text") {
      const text = action.text;
      if (typeof text !== "string") {
        throw codedError("invalid_action", "type_text requires a string text");
      }
      const elementIndex = getElementIndex();
      let dispatchTarget = { tabId };
      if (elementIndex != null) {
        const ax = this._requireAxEngine();
        const node = ax.targetForElement(tabId, elementIndex, sessionId);
        if (node?.javaScriptDialog) {
          const prev = this._stagedDialogPrompts.get(tabId) || "";
          this._stagedDialogPrompts.set(tabId, prev + text);
          return { typed: true, dialog: true, elementIndex, length: text.length };
        }
        await this._focusAxNode(node, { requireEditable: true, sessionId, debuggerSessionId });
        dispatchTarget = node.target || { tabId };
      }
      const res = await this.typeText(tabId, { text, target: dispatchTarget, sessionId, debuggerSessionId });
      return { ...res, ...(elementIndex != null ? { elementIndex } : {}) };
    }

    // 4. PASTE
    if (kind === "paste") {
      const content = action.text ?? action.content ?? action.value;
      if (typeof content !== "string") {
        throw codedError("invalid_action", "paste requires string text/content");
      }
      const format = String(action.format ?? action.content_type ?? action.contentType ?? "text").toLowerCase();
      if (!["text", "md", "html"].includes(format)) {
        throw codedError("invalid_action", `Unsupported paste format: ${format}`);
      }
      const elementIndex = getElementIndex();
      let dispatchTarget = { tabId };
      let node = null;
      if (elementIndex != null) {
        const ax = this._requireAxEngine();
        node = ax.targetForElement(tabId, elementIndex, sessionId);
        await this._focusAxNode(node, { requireEditable: true, sessionId, debuggerSessionId });
        dispatchTarget = node.target || { tabId };
      }

      const plainText = format === "html" ? htmlToPlainText(content) : content;
      const htmlText = format === "html"
        ? content
        : (format === "md" ? markdownToSimpleHtml(content) : null);

      let handledByEvent = false;
      let insertedHtmlDirectly = false;
      try {
        let pasteEval;
        const pasteFn = `function(plain, html, fmt) {
          const targetEl = this === window ? (document.activeElement || document.body) : this;
          if (!targetEl) return { handledByEvent: false, insertedHtml: false };
          let defaultPrevented = false;
          try {
            const dt = typeof DataTransfer === "function" ? new DataTransfer() : null;
            if (dt) {
              dt.setData("text/plain", plain);
              if (html != null) dt.setData("text/html", html);
            }
            const ev = typeof ClipboardEvent === "function"
              ? new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt })
              : new Event("paste", { bubbles: true, cancelable: true });
            targetEl.dispatchEvent(ev);
            defaultPrevented = ev.defaultPrevented === true;
          } catch {
            defaultPrevented = false;
          }
          if (defaultPrevented) {
            return { handledByEvent: true, insertedHtml: false };
          }
          if ((fmt === "html" || fmt === "md") && html != null && targetEl.isContentEditable && typeof document.execCommand === "function") {
            try {
              const ok = document.execCommand("insertHTML", false, html);
              if (ok) return { handledByEvent: false, insertedHtml: true };
            } catch { /* fall through */ }
          }
          return { handledByEvent: false, insertedHtml: false };
        }`;

        if (node?.backendNodeId != null) {
          const resolved = await this._callTarget(dispatchTarget, "DOM.resolveNode", { backendNodeId: node.backendNodeId });
          const objectId = resolved?.object?.objectId;
          if (objectId) {
            try {
              pasteEval = await this._callTarget(dispatchTarget, "Runtime.callFunctionOn", {
                objectId,
                functionDeclaration: pasteFn,
                arguments: [{ value: plainText }, { value: htmlText }, { value: format }],
                returnByValue: true,
              });
            } finally {
              try { await this._callTarget(dispatchTarget, "Runtime.releaseObject", { objectId }); } catch { /* ignore */ }
            }
          }
        }
        if (!pasteEval) {
          pasteEval = await this._callTarget(dispatchTarget, "Runtime.evaluate", {
            expression: `(${pasteFn}).call(window, ${JSON.stringify(plainText)}, ${JSON.stringify(htmlText)}, ${JSON.stringify(format)})`,
            returnByValue: true,
          });
        }
        handledByEvent = Boolean(pasteEval?.result?.value?.handledByEvent);
        insertedHtmlDirectly = Boolean(pasteEval?.result?.value?.insertedHtml);
      } catch {
        handledByEvent = false;
        insertedHtmlDirectly = false;
      }

      if (!handledByEvent && !insertedHtmlDirectly) {
        await this.typeText(tabId, { text: plainText, target: dispatchTarget, sessionId, debuggerSessionId });
      }

      return {
        pasted: true,
        format,
        length: content.length,
        handledByEvent,
        insertedHtmlDirectly,
        ...(elementIndex != null ? { elementIndex } : {}),
      };
    }

    // 5. PRESS_KEY
    if (kind === "press_key") {
      const keys = action.key ?? action.keys;
      if (!keys) {
        throw codedError("invalid_action", "press_key requires key or keys");
      }
      const durationMs = action.durationMs ?? action.duration ?? 0;

      // If a native JS dialog is open, map Enter/Escape directly to handleJsDialog.
      const openDialog = typeof this.cdp.getJsDialog === "function" ? this.cdp.getJsDialog(tabId) : null;
      if (openDialog && typeof keys === "string") {
        const lower = keys.trim().toLowerCase();
        if (lower === "enter" || lower === "return" || lower === "escape" || lower === "esc") {
          const accept = lower === "enter" || lower === "return";
          const promptText = this._stagedDialogPrompts.get(tabId);
          await this.cdp.handleJsDialog(tabId, {
            accept,
            ...(accept && promptText !== undefined ? { promptText } : {}),
          });
          this._stagedDialogPrompts.delete(tabId);
          return { pressed: true, dialog: true, accept, keys };
        }
      }

      const elementIndex = getElementIndex();
      let dispatchTarget = { tabId };
      if (elementIndex != null) {
        const ax = this._requireAxEngine();
        const node = ax.targetForElement(tabId, elementIndex, sessionId);
        await this._focusAxNode(node, { requireEditable: false, sessionId, debuggerSessionId });
        dispatchTarget = node.target || { tabId };
      }

      const res = await this.dispatchKeyPress(tabId, { keys, durationMs, target: dispatchTarget, sessionId, debuggerSessionId });
      return { ...res, ...(elementIndex != null ? { elementIndex } : {}) };
    }

    // 6. SCROLL
    if (kind === "scroll") {
      const rawDir = String(action.direction ?? "down").trim().toLowerCase();
      const direction = SCROLL_DIRECTIONS[rawDir];
      if (!direction) {
        throw codedError("invalid_action", `Unsupported scroll direction: ${action.direction}`);
      }
      const pages = action.pages == null ? 1 : Number(action.pages);
      if (!Number.isFinite(pages) || pages <= 0) {
        throw codedError("invalid_action", "scroll pages must be a positive number");
      }

      const viewport = await this._resolveViewportCenter(tabId);
      const elementIndex = getElementIndex();
      let x = viewport.x;
      let y = viewport.y;
      let baseWidth = viewport.width;
      let baseHeight = viewport.height;

      if (elementIndex != null) {
        const ax = this._requireAxEngine();
        const node = ax.targetForElement(tabId, elementIndex, sessionId);
        const geom = await this._resolveAxNodeGeometry(tabId, node, sessionId);
        x = geom.topPoint.x;
        y = geom.topPoint.y;
        if (geom.localMetrics.width > 50) baseWidth = Math.min(viewport.width, geom.localMetrics.width);
        if (geom.localMetrics.height > 50) baseHeight = Math.min(viewport.height, geom.localMetrics.height);
      } else {
        const pt = getPointFromAction();
        if (pt) {
          x = pt.x;
          y = pt.y;
        }
      }

      const distY = Math.max(1, Math.round(baseHeight * 0.85 * pages));
      const distX = Math.max(1, Math.round(baseWidth * 0.85 * pages));
      let scrollX = 0;
      let scrollY = 0;
      if (direction === "down") scrollY = distY;
      else if (direction === "up") scrollY = -distY;
      else if (direction === "right") scrollX = distX;
      else if (direction === "left") scrollX = -distX;

      const res = await this.scrollPoint(tabId, { x, y, scrollX, scrollY, sessionId, turnId, debuggerSessionId, waitForArrival });
      return {
        ...res,
        direction,
        pages,
        ...(elementIndex != null ? { elementIndex } : {}),
      };
    }

    // 7. DRAG
    if (kind === "drag") {
      const fromSpec = action.from ?? action.from_element_index ?? action.fromElementIndex ?? action.start;
      const toSpec = action.to ?? action.to_element_index ?? action.toElementIndex ?? action.end;
      if (fromSpec == null || toSpec == null) {
        throw codedError("invalid_action", "drag requires both from and to (element index or [x, y])");
      }

      const resolveEndpoint = async (spec) => {
        if (Number.isInteger(spec)) {
          const ax = this._requireAxEngine();
          const node = ax.targetForElement(tabId, spec, sessionId);
          const geom = await this._resolveAxNodeGeometry(tabId, node, sessionId);
          return geom.topPoint;
        }
        const pt = normalizePointArg(spec);
        if (!pt) {
          throw codedError("invalid_action", "drag endpoint must be an integer element index or [x, y] coordinate");
        }
        return pt;
      };

      const fromPt = await resolveEndpoint(fromSpec);
      const toPt = await resolveEndpoint(toSpec);
      const steps = Math.max(1, Math.min(64, Math.round(Number(action.steps) || DEFAULT_DRAG_STEPS)));
      const path = [];
      for (let i = 0; i <= steps; i += 1) {
        const t = i / steps;
        path.push({
          x: fromPt.x + (toPt.x - fromPt.x) * t,
          y: fromPt.y + (toPt.y - fromPt.y) * t,
        });
      }

      const res = await this.dragPath(tabId, {
        path,
        stepDelayMs: action.stepDelayMs ?? 10,
        sessionId,
        turnId,
        debuggerSessionId,
        waitForArrival,
      });
      return { ...res, steps };
    }

    // 8. SELECT_TEXT
    if (kind === "select_text") {
      const text = action.text;
      if (typeof text !== "string" || text.length === 0) {
        throw codedError("invalid_action", "select_text requires a non-empty text string");
      }
      const prefix = action.prefix == null ? "" : String(action.prefix);
      const suffix = action.suffix == null ? "" : String(action.suffix);
      const selectionType = String(action.selection_type ?? action.selectionType ?? "text");
      if (!["text", "cursor_before", "cursor_after"].includes(selectionType)) {
        throw codedError("invalid_action", `Unsupported selection_type: ${selectionType}`);
      }

      const elementIndex = getElementIndex();
      let dispatchTarget = { tabId };
      let objectId = null;

      if (elementIndex != null) {
        const ax = this._requireAxEngine();
        const node = ax.targetForElement(tabId, elementIndex, sessionId);
        dispatchTarget = node.target || { tabId };
        const resolved = await this._callTarget(dispatchTarget, "DOM.resolveNode", { backendNodeId: node.backendNodeId });
        objectId = resolved?.object?.objectId || null;
        if (!objectId) {
          throw codedError("ax_node_not_resolved", `Could not resolve node [${elementIndex}] for select_text`);
        }
      }

      const selectFn = `function(targetText, prefixText, suffixText, selType) {
        const root = (this && this.nodeType === 1) ? this : (document.body || document.documentElement);
        if (!root) return { ok: false, reason: "no_root" };
        const needle = prefixText + targetText + suffixText;
        const tag = String(root.tagName || "").toUpperCase();

        if (tag === "INPUT" || tag === "TEXTAREA") {
          const val = String(root.value ?? "");
          const idx = val.indexOf(needle);
          if (idx === -1) return { ok: false, reason: "text_not_found" };
          const start = idx + prefixText.length;
          const end = start + targetText.length;
          const selStart = selType === "cursor_after" ? end : start;
          const selEnd = selType === "cursor_before" ? start : end;
          if (typeof root.focus === "function") root.focus();
          if (typeof root.setSelectionRange === "function") {
            root.setSelectionRange(selStart, selEnd);
          }
          return { ok: true, startOffset: selStart, endOffset: selEnd };
        }

        const segments = [];
        let fullText = "";
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let cur;
        while ((cur = walker.nextNode())) {
          const val = cur.nodeValue || "";
          if (val.length === 0) continue;
          const start = fullText.length;
          fullText += val;
          segments.push({ node: cur, start, end: fullText.length });
        }

        const idx = fullText.indexOf(needle);
        if (idx === -1) return { ok: false, reason: "text_not_found" };
        const start = idx + prefixText.length;
        const end = start + targetText.length;
        const selStart = selType === "cursor_after" ? end : start;
        const selEnd = selType === "cursor_before" ? start : end;

        const locate = (offset, preferEnd) => {
          for (let i = 0; i < segments.length; i += 1) {
            const s = segments[i];
            if (preferEnd ? (offset >= s.start && offset <= s.end) : (offset >= s.start && offset < s.end)) {
              return { node: s.node, offset: offset - s.start };
            }
          }
          const last = segments[segments.length - 1];
          return last ? { node: last.node, offset: last.node.nodeValue.length } : null;
        };

        const pStart = locate(selStart, selStart === selEnd);
        const pEnd = locate(selEnd, true);
        if (!pStart || !pEnd) return { ok: false, reason: "range_failed" };

        const range = document.createRange();
        range.setStart(pStart.node, pStart.offset);
        range.setEnd(pEnd.node, pEnd.offset);
        const sel = window.getSelection();
        if (sel) {
          sel.removeAllRanges();
          sel.addRange(range);
        }
        if (typeof root.focus === "function" && root.isContentEditable) root.focus();
        return { ok: true, startOffset: selStart, endOffset: selEnd };
      }`;

      let evalRes;
      try {
        if (objectId) {
          evalRes = await this._callTarget(dispatchTarget, "Runtime.callFunctionOn", {
            objectId,
            functionDeclaration: selectFn,
            arguments: [
              { value: text },
              { value: prefix },
              { value: suffix },
              { value: selectionType },
            ],
            returnByValue: true,
          });
        } else {
          evalRes = await this._callTarget(dispatchTarget, "Runtime.evaluate", {
            expression: `(${selectFn}).call(document.body || document.documentElement, ${JSON.stringify(text)}, ${JSON.stringify(prefix)}, ${JSON.stringify(suffix)}, ${JSON.stringify(selectionType)})`,
            returnByValue: true,
          });
        }
      } finally {
        if (objectId) {
          try { await this._callTarget(dispatchTarget, "Runtime.releaseObject", { objectId }); } catch { /* ignore */ }
        }
      }

      const out = evalRes?.result?.value;
      if (!out || !out.ok) {
        throw codedError(
          out?.reason === "text_not_found" ? "text_not_found" : "select_text_failed",
          `select_text failed: ${out?.reason || "unknown"}`,
          { text, prefix, suffix, selectionType, elementIndex },
        );
      }

      return {
        selected: true,
        text,
        selectionType,
        startOffset: out.startOffset,
        endOffset: out.endOffset,
        ...(elementIndex != null ? { elementIndex } : {}),
      };
    }

    // 9. PERFORM_SECONDARY_ACTION
    if (kind === "perform_secondary_action") {
      const elementIndex = getElementIndex();
      if (elementIndex == null) {
        throw codedError("invalid_action", "perform_secondary_action requires element_index");
      }
      const requested = String(action.secondary_action ?? action.secondaryAction ?? action.action ?? action.name ?? "").trim();
      if (!requested) {
        throw codedError("invalid_action", "perform_secondary_action requires action (e.g. Expand or Collapse)");
      }

      const ax = this._requireAxEngine();
      const node = ax.targetForElement(tabId, elementIndex, sessionId);
      const available = Array.isArray(node?.actionDescriptions) ? node.actionDescriptions : [];
      const matchedAction = available.find((desc) => String(desc).toLowerCase() === requested.toLowerCase());
      if (!matchedAction) {
        throw codedError(
          "ax_secondary_action_unavailable",
          `Secondary action "${requested}" is not available on element [${elementIndex}] (available: ${available.join(", ") || "none"})`,
          { elementIndex, requested, available },
        );
      }

      const desiredExpand = matchedAction.toLowerCase() === "expand";
      const nodeTarget = node.target || { tabId };
      let domHandled = false;
      let alreadyInState = false;

      try {
        const resolved = await this._callTarget(nodeTarget, "DOM.resolveNode", { backendNodeId: node.backendNodeId });
        const objectId = resolved?.object?.objectId;
        if (objectId) {
          try {
            const fnRes = await this._callTarget(nodeTarget, "Runtime.callFunctionOn", {
              objectId,
              arguments: [{ value: desiredExpand }],
              returnByValue: true,
              functionDeclaration: `function(wantExpand) {
                const tag = String(this.tagName || "").toUpperCase();
                if (tag === "DETAILS") {
                  if (Boolean(this.open) === wantExpand) return { handled: true, alreadyInState: true };
                  this.open = wantExpand;
                  this.dispatchEvent(new Event("toggle"));
                  return { handled: true, alreadyInState: false };
                }
                if (tag === "SUMMARY" && this.parentElement && String(this.parentElement.tagName || "").toUpperCase() === "DETAILS") {
                  if (Boolean(this.parentElement.open) === wantExpand) return { handled: true, alreadyInState: true };
                  return { handled: false, alreadyInState: false };
                }
                const expanded = this.getAttribute && this.getAttribute("aria-expanded");
                if (expanded === "true" && wantExpand) return { handled: true, alreadyInState: true };
                if (expanded === "false" && !wantExpand) return { handled: true, alreadyInState: true };
                return { handled: false, alreadyInState: false };
              }`,
            });
            domHandled = Boolean(fnRes?.result?.value?.handled);
            alreadyInState = Boolean(fnRes?.result?.value?.alreadyInState);
          } finally {
            try { await this._callTarget(nodeTarget, "Runtime.releaseObject", { objectId }); } catch { /* ignore */ }
          }
        }
      } catch {
        domHandled = false;
      }

      if (!domHandled) {
        await this.performAxAction(
          tabId,
          { kind: "click", element_index: elementIndex },
          { sessionId, turnId, debuggerSessionId, confirmed: true, waitForArrival, requireSubmitConfirmation: false },
        );
      }

      return {
        performed: true,
        elementIndex,
        action: matchedAction,
        alreadyInState,
      };
    }

    throw codedError("invalid_action", `Unsupported AX action kind: "${kind}"`);
  }
}
