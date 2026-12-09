// Guardrail for tabs opened by Chrome Agent Bridge:
//
// 1. Persists bridge-owned tab metadata in `chrome.storage.session` so MV3
//    service-worker restarts do not lose ownership (preventing false
//    `tab_not_owned` errors on `browser_close_tab`), while automatically
//    clearing on full browser restarts so reused Chrome tab IDs never collide
//    with user-opened tabs.
// 2. Periodically reaps idle bridge-created tabs past `idleTtlMinutes` (default
//    120 min, configurable in the extension popup) without touching user tabs
//    or tabs holding an active debugger/network/raw/turn lease.
// 3. Caps concurrent bridge-created tabs per browser profile (`maxManagedTabs`,
//    default 6; 0 = unlimited) by evicting the oldest idle bridge-created tab
//    when a new tab is opened.
// 4. Never closes the sole remaining tab in a Chrome window: explicit closes
//    create a lightweight `about:blank` placeholder first; auto-reaps navigate
//    the sole tab to `about:blank` to release renderer memory/CPU while keeping
//    the Chrome profile window and native-host connection alive.

export const TAB_GUARD_SETTINGS_KEY = "tabGuardSettings";
export const MANAGED_TABS_SESSION_KEY = "managedTabs";

export const DEFAULT_IDLE_TTL_MINUTES = 120;
export const MIN_IDLE_TTL_MINUTES = 5;
export const MAX_IDLE_TTL_MINUTES = 1_440;

export const DEFAULT_MAX_MANAGED_TABS = 6;
export const MAX_MANAGED_TABS_LIMIT = 50;

export const DEFAULT_SWEEP_INTERVAL_MS = 60_000;

export const IDLE_TTL_OPTIONS = Object.freeze([30, 60, 120, 240, 480]);
export const MAX_MANAGED_TABS_OPTIONS = Object.freeze([0, 3, 4, 6, 10, 15]);

export const DEFAULT_TAB_GUARD_SETTINGS = Object.freeze({
  enabled: true,
  idleTtlMinutes: DEFAULT_IDLE_TTL_MINUTES,
  maxManagedTabs: DEFAULT_MAX_MANAGED_TABS,
});

function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  const rounded = Math.trunc(num);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

export function normalizeTabGuardSettings(value) {
  const candidate = value && typeof value === "object" ? value : {};
  return {
    enabled: candidate.enabled === undefined ? DEFAULT_TAB_GUARD_SETTINGS.enabled : Boolean(candidate.enabled),
    idleTtlMinutes: clampInt(
      candidate.idleTtlMinutes,
      DEFAULT_IDLE_TTL_MINUTES,
      MIN_IDLE_TTL_MINUTES,
      MAX_IDLE_TTL_MINUTES,
    ),
    maxManagedTabs: clampInt(
      candidate.maxManagedTabs,
      DEFAULT_MAX_MANAGED_TABS,
      0,
      MAX_MANAGED_TABS_LIMIT,
    ),
  };
}

function codedError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details) error.details = details;
  return error;
}

function isBlankUrl(url) {
  return !url || url === "about:blank";
}

function normalizeEntry(raw, fallbackNow) {
  if (!raw || typeof raw !== "object") return null;
  const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : fallbackNow;
  const lastUsedAt = Number.isFinite(Number(raw.lastUsedAt)) ? Number(raw.lastUsedAt) : createdAt;
  const url = typeof raw.url === "string" ? raw.url : "";
  const parked = raw.parked === true && isBlankUrl(url);
  return { createdAt, lastUsedAt, url, parked };
}

export function createTabGuard({
  chromeApi = globalThis.chrome,
  now = () => Date.now(),
  hasActiveSession = () => false,
  onBeforeAutoReap = async () => {},
  emitEvent = () => {},
  sweepIntervalMs = DEFAULT_SWEEP_INTERVAL_MS,
} = {}) {
  const managedTabs = new Map();
  let settings = { ...DEFAULT_TAB_GUARD_SETTINGS };
  let hydrated = false;
  let hydrating = null;
  let sweepTimer = null;
  let opQueue = Promise.resolve();

  function serialize(task) {
    const run = opQueue.then(task, task);
    opQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  async function readLocalSettings() {
    try {
      if (typeof chromeApi?.storage?.local?.get !== "function") {
        return { ...DEFAULT_TAB_GUARD_SETTINGS };
      }
      const stored = await chromeApi.storage.local.get([TAB_GUARD_SETTINGS_KEY]);
      return normalizeTabGuardSettings(stored?.[TAB_GUARD_SETTINGS_KEY]);
    } catch {
      return { ...DEFAULT_TAB_GUARD_SETTINGS };
    }
  }

  async function writeLocalSettings(next) {
    if (typeof chromeApi?.storage?.local?.set !== "function") return;
    await chromeApi.storage.local.set({ [TAB_GUARD_SETTINGS_KEY]: next });
  }

  async function readSessionTabs() {
    try {
      if (typeof chromeApi?.storage?.session?.get !== "function") return {};
      const stored = await chromeApi.storage.session.get([MANAGED_TABS_SESSION_KEY]);
      const raw = stored?.[MANAGED_TABS_SESSION_KEY];
      return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    } catch {
      return {};
    }
  }

  async function persistManagedTabs() {
    try {
      if (typeof chromeApi?.storage?.session?.set !== "function") return;
      const serialized = {};
      for (const [tabId, entry] of managedTabs.entries()) {
        serialized[String(tabId)] = {
          createdAt: entry.createdAt,
          lastUsedAt: entry.lastUsedAt,
          url: entry.url,
          parked: entry.parked,
        };
      }
      await chromeApi.storage.session.set({ [MANAGED_TABS_SESSION_KEY]: serialized });
    } catch {
      // Best-effort persistence: session storage may be unavailable in minimal test harnesses.
    }
  }

  async function queryAllTabsSafe() {
    if (typeof chromeApi?.tabs?.query !== "function") return null;
    try {
      const tabs = await chromeApi.tabs.query({});
      return Array.isArray(tabs) ? tabs : null;
    } catch {
      return null;
    }
  }

  async function queryWindowTabsSafe(windowId) {
    if (typeof chromeApi?.tabs?.query !== "function") return null;
    try {
      const tabs = await chromeApi.tabs.query(windowId != null ? { windowId } : {});
      if (!Array.isArray(tabs)) return null;
      return windowId != null ? tabs.filter((tab) => tab.windowId === windowId) : tabs;
    } catch {
      return null;
    }
  }

  async function hydrate() {
    if (hydrated) return;
    if (hydrating) return hydrating;
    hydrating = (async () => {
      const [loadedSettings, savedTabs, liveTabs] = await Promise.all([
        readLocalSettings(),
        readSessionTabs(),
        queryAllTabsSafe(),
      ]);
      settings = loadedSettings;
      const liveById = liveTabs ? new Map(liveTabs.map((tab) => [tab.id, tab])) : null;
      const ts = now();
      let changed = false;
      for (const [rawId, rawEntry] of Object.entries(savedTabs)) {
        const tabId = Number(rawId);
        if (!Number.isInteger(tabId) || tabId < 0) {
          changed = true;
          continue;
        }
        if (liveById && !liveById.has(tabId)) {
          changed = true;
          continue;
        }
        if (!managedTabs.has(tabId)) {
          const entry = normalizeEntry(rawEntry, ts);
          if (entry) {
            if (liveById) {
              const live = liveById.get(tabId);
              if (typeof live?.url === "string") {
                entry.url = live.url;
                if (!isBlankUrl(live.url)) entry.parked = false;
              }
            }
            managedTabs.set(tabId, entry);
          }
        }
      }
      if (liveById) {
        for (const tabId of [...managedTabs.keys()]) {
          if (!liveById.has(tabId)) {
            managedTabs.delete(tabId);
            changed = true;
          }
        }
      }
      hydrated = true;
      if (changed) await persistManagedTabs();
    })().finally(() => {
      hydrating = null;
    });
    return hydrating;
  }

  async function pruneClosedTabs() {
    const liveTabs = await queryAllTabsSafe();
    if (!liveTabs) return null;
    const liveById = new Map(liveTabs.map((tab) => [tab.id, tab]));
    let changed = false;
    for (const [tabId, entry] of [...managedTabs.entries()]) {
      const live = liveById.get(tabId);
      if (!live) {
        managedTabs.delete(tabId);
        changed = true;
      } else if (typeof live.url === "string" && live.url !== entry.url) {
        entry.url = live.url;
        if (!isBlankUrl(live.url) && entry.parked) entry.parked = false;
        changed = true;
      }
    }
    if (changed) await persistManagedTabs();
    return liveById;
  }

  async function isOwned(tabId) {
    await hydrate();
    return managedTabs.has(tabId);
  }

  async function registerTab(tab) {
    await hydrate();
    if (!Number.isInteger(tab?.id) || tab.id < 0) return;
    const ts = now();
    const url = typeof tab.url === "string" ? tab.url : "";
    managedTabs.set(tab.id, {
      createdAt: ts,
      lastUsedAt: ts,
      url,
      parked: false,
    });
    await persistManagedTabs();
  }

  function touchTab(tabId, url) {
    if (!Number.isInteger(tabId) || !managedTabs.has(tabId)) return;
    const entry = managedTabs.get(tabId);
    entry.lastUsedAt = now();
    if (typeof url === "string") {
      entry.url = url;
      if (!isBlankUrl(url)) entry.parked = false;
    }
    void persistManagedTabs();
  }

  function syncTabUrl(tabId, url) {
    if (!Number.isInteger(tabId) || !managedTabs.has(tabId) || typeof url !== "string") return;
    const entry = managedTabs.get(tabId);
    if (entry.url === url) return;
    entry.url = url;
    if (!isBlankUrl(url)) entry.parked = false;
    void persistManagedTabs();
  }

  function forgetTab(tabId) {
    if (!managedTabs.delete(tabId)) return;
    void persistManagedTabs();
  }

  async function closeTabSafely(tabId, { reason = "explicit", idleMs = null, keepWindowAlive = true } = {}) {
    let tab;
    try {
      tab = await chromeApi.tabs.get(tabId);
    } catch {
      forgetTab(tabId);
      return { action: "already_closed", tabId };
    }

    const windowTabs = await queryWindowTabsSafe(tab.windowId);
    const isSoleTabInWindow = Array.isArray(windowTabs) && windowTabs.length <= 1;

    if (reason === "explicit") {
      if (keepWindowAlive && isSoleTabInWindow && typeof chromeApi?.tabs?.create === "function") {
        await chromeApi.tabs.create({
          ...(tab.windowId != null ? { windowId: tab.windowId } : {}),
          url: "about:blank",
          active: false,
        });
      }
      await chromeApi.tabs.remove(tabId);
      forgetTab(tabId);
      return {
        action: "closed",
        closed: true,
        tabId,
        ...(keepWindowAlive && isSoleTabInWindow ? { keptWindowAlive: true } : {}),
      };
    }

    // Auto-reap path (`idle_timeout` or `max_tabs_eviction`).
    await Promise.resolve(onBeforeAutoReap(tabId, reason)).catch(() => {});

    if (isSoleTabInWindow) {
      if (isBlankUrl(tab.url)) {
        const entry = managedTabs.get(tabId);
        if (entry) {
          entry.parked = true;
          entry.url = "about:blank";
          await persistManagedTabs();
        }
        return { action: "skipped_blank", tabId };
      }
      const previousUrl = tab.url || "";
      if (typeof chromeApi?.tabs?.update === "function") {
        await chromeApi.tabs.update(tabId, { url: "about:blank" });
      }
      const entry = managedTabs.get(tabId);
      if (entry) {
        entry.parked = true;
        entry.url = "about:blank";
        entry.lastUsedAt = now();
        await persistManagedTabs();
      }
      emitEvent("tab.auto_parked", {
        tabId,
        reason,
        previousUrl,
        ...(idleMs != null ? { idleMs } : {}),
      });
      return { action: "parked", tabId, previousUrl };
    }

    const url = tab.url || "";
    await chromeApi.tabs.remove(tabId);
    forgetTab(tabId);
    emitEvent("tab.auto_closed", {
      tabId,
      reason,
      url,
      ...(idleMs != null ? { idleMs } : {}),
    });
    return { action: "closed", tabId, url };
  }

  async function sweepIdleTabs() {
    return serialize(async () => {
      await hydrate();
      if (!settings.enabled) return { swept: [] };
      const liveById = await pruneClosedTabs();
      const ts = now();
      const idleTtlMs = settings.idleTtlMinutes * 60_000;
      const swept = [];

      for (const [tabId, entry] of [...managedTabs.entries()]) {
        const live = liveById?.get(tabId);
        if (entry.parked && isBlankUrl(live?.url ?? entry.url)) continue;
        if (hasActiveSession(tabId)) continue;
        const idleMs = Math.max(0, ts - entry.lastUsedAt);
        if (idleMs < idleTtlMs) continue;
        try {
          const outcome = await closeTabSafely(tabId, { reason: "idle_timeout", idleMs });
          if (outcome.action === "closed" || outcome.action === "parked") {
            swept.push({ ...outcome, reason: "idle_timeout", idleMs });
          }
        } catch {
          // Ignore individual tab close races; the next sweep will retry if needed.
        }
      }
      return { swept };
    });
  }

  async function ensureSlotBeforeCreate() {
    return serialize(async () => {
      await hydrate();
      if (!settings.enabled || settings.maxManagedTabs <= 0) return { evicted: [] };
      const liveById = await pruneClosedTabs();
      const ts = now();
      const idleTtlMs = settings.idleTtlMinutes * 60_000;

      // First opportunistically reap any idle-expired managed tabs.
      const evicted = [];
      for (const [tabId, entry] of [...managedTabs.entries()]) {
        const live = liveById?.get(tabId);
        if (entry.parked && isBlankUrl(live?.url ?? entry.url)) continue;
        if (hasActiveSession(tabId)) continue;
        const idleMs = Math.max(0, ts - entry.lastUsedAt);
        if (idleMs >= idleTtlMs) {
          try {
            const outcome = await closeTabSafely(tabId, { reason: "idle_timeout", idleMs });
            if (outcome.action === "closed" || outcome.action === "parked") {
              evicted.push({ ...outcome, reason: "idle_timeout", idleMs });
            }
          } catch {
            // Continue evaluating capacity below.
          }
        }
      }

      const activeEntries = [...managedTabs.entries()].filter(([, entry]) => !entry.parked);
      const excess = activeEntries.length - (settings.maxManagedTabs - 1);
      if (excess <= 0) return { evicted };

      const candidates = activeEntries
        .filter(([tabId]) => !hasActiveSession(tabId))
        .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);

      let freed = 0;
      for (const [tabId, entry] of candidates) {
        if (freed >= excess) break;
        const idleMs = Math.max(0, ts - entry.lastUsedAt);
        try {
          const outcome = await closeTabSafely(tabId, { reason: "max_tabs_eviction", idleMs });
          if (outcome.action === "closed" || outcome.action === "parked") {
            evicted.push({ ...outcome, reason: "max_tabs_eviction", idleMs });
            freed += 1;
          }
        } catch {
          // Try next candidate.
        }
      }

      const remainingActive = [...managedTabs.values()].filter((entry) => !entry.parked).length;
      if (remainingActive >= settings.maxManagedTabs) {
        throw codedError(
          "managed_tab_limit_reached",
          `Bridge tab limit (${settings.maxManagedTabs}) reached for this browser profile and all managed tabs hold active sessions. Close an existing bridge tab or call browser_end_turn first.`,
          {
            maxManagedTabs: settings.maxManagedTabs,
            managedTabCount: remainingActive,
          },
        );
      }

      return { evicted };
    });
  }

  function activeManagedCount() {
    let count = 0;
    for (const entry of managedTabs.values()) {
      if (!entry.parked) count += 1;
    }
    return count;
  }

  async function describe() {
    await hydrate();
    await pruneClosedTabs();
    return {
      settings: { ...settings },
      idleTtlOptions: [...IDLE_TTL_OPTIONS],
      maxManagedTabsOptions: [...MAX_MANAGED_TABS_OPTIONS],
      managedTabCount: activeManagedCount(),
    };
  }

  async function updateSettings(patch) {
    return serialize(async () => {
      await hydrate();
      const next = normalizeTabGuardSettings({
        ...settings,
        ...(patch && typeof patch === "object" ? patch : {}),
      });
      await writeLocalSettings(next);
      settings = next;
      return {
        settings: { ...settings },
        idleTtlOptions: [...IDLE_TTL_OPTIONS],
        maxManagedTabsOptions: [...MAX_MANAGED_TABS_OPTIONS],
        managedTabCount: activeManagedCount(),
      };
    }).then((result) => {
      if (result.settings.enabled) {
        void sweepIdleTabs().catch(() => {});
      }
      return result;
    });
  }

  async function handleMessage(message) {
    switch (message?.type) {
      case "tabGuard.get":
        return describe();
      case "tabGuard.set":
        return updateSettings(message.settings);
      case "tabGuard.sweep": {
        const { swept } = await sweepIdleTabs();
        return { ...(await describe()), sweptCount: swept.length };
      }
      default:
        throw codedError("method_not_found", `Unsupported tabGuard message: ${message?.type}`);
    }
  }

  function start() {
    void hydrate().then(() => sweepIdleTabs()).catch(() => {});
    if (sweepTimer || !(sweepIntervalMs > 0)) return;
    sweepTimer = setInterval(() => {
      void sweepIdleTabs().catch(() => {});
    }, sweepIntervalMs);
    if (typeof sweepTimer?.unref === "function") sweepTimer.unref();
  }

  function stop() {
    if (!sweepTimer) return;
    clearInterval(sweepTimer);
    sweepTimer = null;
  }

  return {
    hydrate,
    isOwned,
    registerTab,
    touchTab,
    syncTabUrl,
    forgetTab,
    closeTabSafely,
    sweepIdleTabs,
    ensureSlotBeforeCreate,
    describe,
    updateSettings,
    handleMessage,
    start,
    stop,
    getManagedTabIds: () => [...managedTabs.keys()],
  };
}
