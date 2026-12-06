import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writePrivateJsonAtomic } from "./auth-token.mjs";
import { callInstance, listBrowserInstances } from "./bridge-client.mjs";
import { bridgeDirectory, EXTENSION_ID, profilesFile } from "./config.mjs";

export const PROFILES_SCHEMA_VERSION = 1;
const DEFAULT_LAUNCH_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 250;
const SAFE_PROFILE_DIR_PATTERN = /^[A-Za-z0-9 ._+-]{1,128}$/;

function profileError(code, message, extra = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, extra);
  return error;
}

export function isValidProfileDirectory(value) {
  return (
    typeof value === "string" &&
    SAFE_PROFILE_DIR_PATTERN.test(value) &&
    value !== "." &&
    value !== ".."
  );
}

export function makeProfileKey(userDataDir, profileDirectory) {
  return `${path.resolve(userDataDir)}::${profileDirectory}`;
}

function emptyStore() {
  return {
    schemaVersion: PROFILES_SCHEMA_VERSION,
    chromeBinary: null,
    userDataDirs: [],
    profiles: {},
  };
}

export async function readProfileStore(env = process.env) {
  try {
    const raw = await fs.readFile(profilesFile(env), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptyStore();
    return {
      schemaVersion: PROFILES_SCHEMA_VERSION,
      chromeBinary:
        typeof parsed.chromeBinary === "string" && parsed.chromeBinary.trim()
          ? parsed.chromeBinary.trim()
          : null,
      userDataDirs: Array.isArray(parsed.userDataDirs)
        ? [...new Set(parsed.userDataDirs.filter((d) => typeof d === "string" && d.trim()).map((d) => path.resolve(d.trim())))]
        : [],
      profiles:
        parsed.profiles && typeof parsed.profiles === "object" && !Array.isArray(parsed.profiles)
          ? { ...parsed.profiles }
          : {},
    };
  } catch (error) {
    if (error?.code === "ENOENT" || error instanceof SyntaxError) return emptyStore();
    throw error;
  }
}

export async function writeProfileStore(store, env = process.env) {
  await fs.mkdir(bridgeDirectory(env), { recursive: true, mode: 0o700 });
  const normalized = {
    schemaVersion: PROFILES_SCHEMA_VERSION,
    chromeBinary: store.chromeBinary || null,
    userDataDirs: [...new Set((store.userDataDirs ?? []).map((dir) => path.resolve(dir)))],
    profiles: store.profiles ?? {},
  };
  await writePrivateJsonAtomic(profilesFile(env), normalized);
  return normalized;
}

/**
 * Record custom --user-data-dir roots in profiles.json so offline profile
 * discovery finds them even when Chrome is closed.
 */
export async function registerUserDataDirs(dirs, env = process.env) {
  const valid = (dirs ?? []).filter((d) => typeof d === "string" && d.trim()).map((d) => path.resolve(d.trim()));
  if (valid.length === 0) return readProfileStore(env);
  const store = await readProfileStore(env);
  store.userDataDirs = [...new Set([...store.userDataDirs, ...valid])];
  return writeProfileStore(store, env);
}

/** Default OS-level Chrome user-data-dir path (primary, even if not yet created). */
export function primaryDefaultUserDataDir(platform = process.platform, env = process.env, homeDir = os.homedir()) {
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "Google", "Chrome");
  }
  if (platform === "linux") {
    const configHome = env.XDG_CONFIG_HOME?.trim() || path.join(homeDir, ".config");
    return path.join(configHome, "google-chrome");
  }
  return null;
}

/** Candidate Chrome user-data-dir roots on macOS and Linux. */
export async function defaultUserDataDirs(platform = process.platform, env = process.env, homeDir = os.homedir()) {
  const override = env.CHROME_AGENT_BRIDGE_CHROME_USER_DATA_DIR?.trim();
  if (override) {
    return [...new Set(override.split(",").map((d) => d.trim()).filter(Boolean).map((d) => path.resolve(d)))];
  }
  if (platform === "darwin") {
    return [path.join(homeDir, "Library", "Application Support", "Google", "Chrome")];
  }
  if (platform === "linux") {
    const configHome = env.XDG_CONFIG_HOME?.trim() || path.join(homeDir, ".config");
    const chromeDir = path.join(configHome, "google-chrome");
    const chromiumDir = path.join(configHome, "chromium");
    const dirs = [chromeDir];
    try {
      await fs.access(path.join(chromiumDir, "Local State"));
      dirs.push(chromiumDir);
    } catch {
      // Chromium not installed or unused
    }
    return dirs;
  }
  return [];
}

async function inspectExtensionState(userDataDir, profileDirectory, extensionId) {
  let sawReadableFile = false;
  for (const filename of ["Secure Preferences", "Preferences"]) {
    const prefsPath = path.join(userDataDir, profileDirectory, filename);
    try {
      const raw = await fs.readFile(prefsPath, "utf8");
      const parsed = JSON.parse(raw);
      sawReadableFile = true;
      const entry = parsed?.extensions?.settings?.[extensionId];
      if (!entry || typeof entry !== "object") continue;
      // Chrome stores state=1 (or omitted with no disable_reasons) when enabled, and state=0 when disabled.
      const disabled =
        entry.state === 0 ||
        (Array.isArray(entry.disable_reasons) && entry.disable_reasons.length > 0);
      return {
        hasBridgeExtension: !disabled,
        extensionState: disabled ? "disabled" : "enabled",
      };
    } catch (error) {
      if (error?.code !== "ENOENT") {
        // Keep checking the fallback preferences file.
      }
    }
  }
  return sawReadableFile
    ? { hasBridgeExtension: false, extensionState: "not_installed" }
    : { hasBridgeExtension: null, extensionState: "unknown" };
}

async function scanUserDataDir(userDataDir, { isDefaultUserDataDir, extensionId }) {
  const localStatePath = path.join(userDataDir, "Local State");
  let localState;
  try {
    localState = JSON.parse(await fs.readFile(localStatePath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT" || error instanceof SyntaxError) return [];
    throw error;
  }

  const infoCache = localState?.profile?.info_cache;
  if (!infoCache || typeof infoCache !== "object" || Array.isArray(infoCache)) return [];

  const entries = [];
  for (const [profileDirectory, meta] of Object.entries(infoCache)) {
    if (!isValidProfileDirectory(profileDirectory)) continue;
    const record = meta && typeof meta === "object" ? meta : {};
    const ext = await inspectExtensionState(userDataDir, profileDirectory, extensionId);
    entries.push({
      profileKey: makeProfileKey(userDataDir, profileDirectory),
      userDataDir,
      isDefaultUserDataDir,
      profileDirectory,
      name:
        (typeof record.name === "string" && record.name.trim()) ||
        (typeof record.shortcut_name === "string" && record.shortcut_name.trim()) ||
        profileDirectory,
      gaiaName: typeof record.gaia_name === "string" && record.gaia_name.trim() ? record.gaia_name.trim() : null,
      userName: typeof record.user_name === "string" && record.user_name.trim() ? record.user_name.trim() : null,
      hasBridgeExtension: ext.hasBridgeExtension,
      extensionState: ext.extensionState,
      source: "local_state",
    });
  }
  return entries;
}

/**
 * Discover all known Chrome profiles across default and registered
 * user-data-dirs, enriched with persisted bridge bindings and live instance
 * status. Works even when zero Chrome instances are currently running.
 */
export async function listChromeProfiles(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const listInstancesFn = options.listInstancesFn ?? listBrowserInstances;
  const extensionId = env.CHROME_AGENT_BRIDGE_EXTENSION_ID?.trim() || EXTENSION_ID;

  const store = await readProfileStore(env);
  const defaults = await defaultUserDataDirs(platform, env, homeDir);
  const primaryDefault = primaryDefaultUserDataDir(platform, env, homeDir);
  const primaryResolved = primaryDefault ? path.resolve(primaryDefault) : null;
  const rootDirs = [...new Set([...defaults, ...store.userDataDirs].map((dir) => path.resolve(dir)))];

  const [scannedGroups, liveInstances] = await Promise.all([
    Promise.all(
      rootDirs.map((dir) =>
        scanUserDataDir(dir, {
          isDefaultUserDataDir: primaryResolved != null && dir === primaryResolved,
          extensionId,
        }),
      ),
    ),
    listInstancesFn().catch(() => []),
  ]);

  const liveById = new Map();
  for (const instance of liveInstances) {
    if (instance?.instanceId) liveById.set(instance.instanceId, instance);
  }

  const byKey = new Map();
  for (const group of scannedGroups) {
    for (const item of group) {
      byKey.set(item.profileKey, item);
    }
  }

  // Include profiles explicitly persisted in profiles.json even if their
  // user-data-dir has not generated Local State yet.
  for (const [key, saved] of Object.entries(store.profiles)) {
    if (!saved || typeof saved !== "object") continue;
    if (!saved.userDataDir || !isValidProfileDirectory(saved.profileDirectory)) continue;
    const resolvedDir = path.resolve(saved.userDataDir);
    const normalizedKey = makeProfileKey(resolvedDir, saved.profileDirectory);
    if (!byKey.has(normalizedKey)) {
      const ext = await inspectExtensionState(resolvedDir, saved.profileDirectory, extensionId);
      byKey.set(normalizedKey, {
        profileKey: normalizedKey,
        userDataDir: resolvedDir,
        isDefaultUserDataDir: primaryResolved != null && resolvedDir === primaryResolved,
        profileDirectory: saved.profileDirectory,
        name:
          (typeof saved.name === "string" && saved.name.trim()) ||
          (typeof saved.label === "string" && saved.label.trim()) ||
          saved.profileDirectory,
        gaiaName: null,
        userName: null,
        hasBridgeExtension: ext.hasBridgeExtension,
        extensionState: ext.extensionState,
        source: "profiles_store",
      });
    }
    const entry = byKey.get(normalizedKey);
    if (typeof saved.instanceId === "string" && saved.instanceId) {
      entry.instanceId = saved.instanceId;
    }
    if (typeof saved.label === "string" && saved.label.trim()) {
      entry.label = saved.label.trim();
    }
    if (typeof saved.lastLaunchedAt === "string") {
      entry.lastLaunchedAt = saved.lastLaunchedAt;
    }
    if (key !== normalizedKey) {
      // Keep reading legacy keys without breaking.
      entry.profileKey = normalizedKey;
    }
  }

  const results = [];
  for (const item of byKey.values()) {
    const live = item.instanceId ? liveById.get(item.instanceId) ?? null : null;
    results.push({
      profileDirectory: item.profileDirectory,
      name: item.name,
      label: live?.label ?? item.label ?? null,
      instanceId: live?.instanceId ?? item.instanceId ?? null,
      userDataDir: item.userDataDir,
      isDefaultUserDataDir: item.isDefaultUserDataDir,
      userName: item.userName,
      gaiaName: item.gaiaName,
      hasBridgeExtension: item.hasBridgeExtension,
      extensionState: item.extensionState,
      running: live != null,
      pid: live?.pid ?? null,
      lastLaunchedAt: item.lastLaunchedAt ?? null,
      source: item.source,
    });
  }

  return results.sort((a, b) => {
    if (a.isDefaultUserDataDir !== b.isDefaultUserDataDir) return a.isDefaultUserDataDir ? -1 : 1;
    if (a.userDataDir !== b.userDataDir) return a.userDataDir.localeCompare(b.userDataDir);
    if (a.profileDirectory === "Default") return -1;
    if (b.profileDirectory === "Default") return 1;
    return a.profileDirectory.localeCompare(b.profileDirectory);
  });
}

function summarizeProfile(profile) {
  return {
    profileDirectory: profile.profileDirectory,
    name: profile.name,
    label: profile.label,
    instanceId: profile.instanceId,
    userDataDir: profile.userDataDir,
    running: profile.running,
    hasBridgeExtension: profile.hasBridgeExtension,
  };
}

/**
 * Select exactly one profile by profileDirectory, instanceId, bridge label,
 * Chrome display name, or userName (email). Never guesses on ambiguity.
 */
export function selectProfile(profiles, { profile, userDataDir } = {}) {
  const selector = typeof profile === "string" ? profile.trim() : "";
  if (!selector) {
    throw profileError("invalid_request", "Pass a non-empty profile selector (profileDirectory, name, label, or instanceId)");
  }

  let scoped = profiles;
  if (typeof userDataDir === "string" && userDataDir.trim()) {
    const resolvedDir = path.resolve(userDataDir.trim());
    scoped = profiles.filter((item) => path.resolve(item.userDataDir) === resolvedDir);
  }

  if (scoped.length === 0) {
    throw profileError(
      "profile_not_found",
      `No Chrome profile matches "${selector}"`,
      { profiles: profiles.map(summarizeProfile) },
    );
  }

  const lower = selector.toLowerCase();
  const matchers = [
    (item) => item.profileDirectory === selector,
    (item) => item.profileDirectory.toLowerCase() === lower,
    (item) => item.instanceId != null && item.instanceId === selector,
    (item) => item.label != null && item.label.toLowerCase() === lower,
    (item) => item.name.toLowerCase() === lower,
    (item) => item.userName != null && item.userName.toLowerCase() === lower,
  ];

  for (const predicate of matchers) {
    const matches = scoped.filter(predicate);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw profileError(
        "profile_ambiguous",
        `Several Chrome profiles match "${selector}"; specify userDataDir or use a unique profileDirectory/instanceId`,
        { profiles: matches.map(summarizeProfile) },
      );
    }
  }

  throw profileError(
    "profile_not_found",
    `No Chrome profile matches "${selector}"`,
    { profiles: scoped.map(summarizeProfile) },
  );
}

async function isExecutable(filePath) {
  try {
    await fs.access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolveChromeBinary(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const store = options.store ?? (await readProfileStore(env));

  const explicit = env.CHROME_AGENT_BRIDGE_CHROME_BIN?.trim() || store.chromeBinary;
  if (explicit) {
    if (await isExecutable(explicit)) return explicit;
    throw profileError(
      "chrome_not_found",
      `Configured Chrome binary is not executable: ${explicit}`,
    );
  }

  const candidates = [];
  if (platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      path.join(homeDir, "Applications", "Google Chrome.app", "Contents", "MacOS", "Google Chrome"),
      "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    );
  } else if (platform === "linux") {
    const names = ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser"];
    const pathDirs = (env.PATH || "").split(path.delimiter).filter(Boolean);
    for (const name of names) {
      for (const dir of pathDirs) {
        candidates.push(path.join(dir, name));
      }
    }
    candidates.push(
      "/usr/bin/google-chrome-stable",
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium",
    );
  } else {
    throw profileError(
      "unsupported_platform",
      `Launching Chrome profiles is currently supported on macOS and Linux (current platform: ${platform})`,
    );
  }

  const seen = new Set();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (await isExecutable(candidate)) return candidate;
  }

  throw profileError(
    "chrome_not_found",
    "Could not find a Google Chrome or Chromium executable. Set CHROME_AGENT_BRIDGE_CHROME_BIN or chromeBinary in profiles.json.",
  );
}

export function buildChromeLaunchArgs(target, { url } = {}) {
  const args = [`--profile-directory=${target.profileDirectory}`];
  if (!target.isDefaultUserDataDir && target.userDataDir) {
    args.push(`--user-data-dir=${target.userDataDir}`);
  }
  if (typeof url === "string" && url.trim()) {
    args.push(url.trim());
  }
  return args;
}

/**
 * Resolve the actual executable and argv to spawn.
 *
 * On macOS, a Background LaunchAgent that directly execs Chrome's binary does
 * not enter LaunchServices' Aqua GUI session, which can stall extension/native-
 * host startup. Using `/usr/bin/open` fixes cold starts and custom
 * `--user-data-dir` launches (`-na`), while direct binary invocation is used
 * only to send a `--profile-directory` IPC message to an already-running
 * default Chrome (where `open -a` would ignore `--args`).
 */
export function resolveSpawnInvocation(binary, chromeArgs, { platform, isDefaultUserDataDir, chromeAlreadyRunning }) {
  if (platform === "darwin") {
    const appMatch = /^(.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(binary);
    if (appMatch) {
      const appPath = appMatch[1];
      if (!isDefaultUserDataDir) {
        return { command: "/usr/bin/open", args: ["-na", appPath, "--args", ...chromeArgs] };
      }
      if (!chromeAlreadyRunning) {
        return { command: "/usr/bin/open", args: ["-a", appPath, "--args", ...chromeArgs] };
      }
    }
  }
  return { command: binary, args: chromeArgs };
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function spawnDetachedChrome(spawnFn, binary, args, env) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let child;
    try {
      child = spawnFn(binary, args, {
        detached: true,
        stdio: "ignore",
        env,
      });
    } catch (error) {
      reject(profileError("launch_failed", `Failed to launch Chrome: ${error.message}`));
      return;
    }

    const onError = (error) => {
      if (settled) return;
      settled = true;
      reject(profileError("launch_failed", `Failed to launch Chrome: ${error.message}`));
    };

    if (typeof child?.once === "function") {
      child.once("error", onError);
    }

    // Give immediate ENOENT/EACCES errors one event-loop turn to fire before unref.
    setImmediate(() => {
      if (settled) return;
      settled = true;
      if (typeof child?.off === "function") child.off("error", onError);
      child?.unref?.();
      resolve({ pid: child?.pid ?? null });
    });
  });
}

async function persistProfileBinding(target, binding, env) {
  const store = await readProfileStore(env);
  const key = makeProfileKey(target.userDataDir, target.profileDirectory);
  const existing = store.profiles[key] ?? {};
  store.profiles[key] = {
    ...existing,
    userDataDir: target.userDataDir,
    profileDirectory: target.profileDirectory,
    name: target.name,
    ...(binding.instanceId ? { instanceId: binding.instanceId } : {}),
    ...(binding.label ? { label: binding.label } : {}),
    ...(binding.lastLaunchedAt ? { lastLaunchedAt: binding.lastLaunchedAt } : {}),
  };
  if (!target.isDefaultUserDataDir) {
    store.userDataDirs = [...new Set([...store.userDataDirs, path.resolve(target.userDataDir)])];
  }
  await writeProfileStore(store, env);
}

/**
 * Launch a Chrome profile on macOS or Linux and optionally wait for its
 * Chrome Agent Bridge extension to connect and register an instance.
 */
export async function launchChromeProfile(input = {}, options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const spawnFn = options.spawnFn ?? spawn;
  const listInstancesFn = options.listInstancesFn ?? listBrowserInstances;
  const callInstanceFn = options.callInstanceFn ?? callInstance;
  const nowFn = options.nowFn ?? Date.now;
  const sleepFn = options.sleepFn ?? defaultSleep;

  if (platform !== "darwin" && platform !== "linux") {
    throw profileError(
      "unsupported_platform",
      `Launching Chrome profiles is currently supported on macOS and Linux (current platform: ${platform})`,
    );
  }

  const profiles = await listChromeProfiles({ env, platform, homeDir, listInstancesFn });
  const target = selectProfile(profiles, { profile: input.profile, userDataDir: input.userDataDir });

  const liveBefore = await listInstancesFn().catch(() => []);
  const existingLive = target.instanceId
    ? liveBefore.find((item) => item.instanceId === target.instanceId) ?? null
    : null;

  if (existingLive) {
    try {
      await callInstanceFn(existingLive, "browser.status", {}, { timeoutMs: 2_000 });
      let openedTab = null;
      if (typeof input.url === "string" && input.url.trim()) {
        openedTab = await callInstanceFn(existingLive, "tabs.create", { url: input.url.trim(), active: true });
      }
      return {
        launched: false,
        alreadyRunning: true,
        connected: true,
        profile: summarizeProfile({ ...target, running: true, label: existingLive.label }),
        instance: {
          instanceId: existingLive.instanceId,
          label: existingLive.label,
          pid: existingLive.pid,
        },
        ...(openedTab ? { tab: openedTab } : {}),
      };
    } catch {
      // Stale/unreachable instance: proceed to launch Chrome.
    }
  }

  if (
    platform === "linux" &&
    !env.DISPLAY &&
    !env.WAYLAND_DISPLAY &&
    env.CHROME_AGENT_BRIDGE_ALLOW_HEADLESS_LAUNCH !== "1"
  ) {
    throw profileError(
      "display_unavailable",
      "Cannot launch Chrome on Linux without DISPLAY or WAYLAND_DISPLAY. Start an X11/Wayland session or Xvfb first.",
    );
  }

  const store = await readProfileStore(env);
  const binary = await resolveChromeBinary({ env, platform, homeDir, store });
  const chromeArgs = buildChromeLaunchArgs(target, { url: input.url });
  const beforeIds = new Set(liveBefore.map((item) => item.instanceId).filter(Boolean));
  const invocation = resolveSpawnInvocation(binary, chromeArgs, {
    platform,
    isDefaultUserDataDir: target.isDefaultUserDataDir,
    chromeAlreadyRunning: beforeIds.size > 0,
  });

  const spawned = await spawnDetachedChrome(spawnFn, invocation.command, invocation.args, env);
  const launchedAt = new Date(nowFn()).toISOString();
  await persistProfileBinding(target, { lastLaunchedAt: launchedAt }, env);

  const waitForConnection = input.waitForConnection !== false;
  if (!waitForConnection) {
    return {
      launched: true,
      alreadyRunning: false,
      connected: false,
      command: invocation.command,
      args: invocation.args,
      pid: spawned.pid,
      profile: summarizeProfile(target),
    };
  }

  const timeoutMs = Math.min(Math.max(Number(input.timeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS), 500), 60_000);
  const deadline = nowFn() + timeoutMs;

  while (nowFn() <= deadline) {
    const live = await listInstancesFn().catch(() => []);
    const candidate =
      (target.instanceId ? live.find((item) => item.instanceId === target.instanceId) : null) ??
      live.find((item) => item.instanceId && !beforeIds.has(item.instanceId)) ??
      null;

    if (candidate) {
      try {
        await callInstanceFn(candidate, "browser.status", {}, { timeoutMs: 2_000 });
        await persistProfileBinding(
          target,
          {
            instanceId: candidate.instanceId,
            label: candidate.label,
            lastLaunchedAt: launchedAt,
          },
          env,
        );
        return {
          launched: true,
          alreadyRunning: false,
          connected: true,
          command: invocation.command,
          args: invocation.args,
          pid: spawned.pid,
          profile: summarizeProfile({
            ...target,
            running: true,
            instanceId: candidate.instanceId,
            label: candidate.label,
          }),
          instance: {
            instanceId: candidate.instanceId,
            label: candidate.label,
            pid: candidate.pid,
          },
        };
      } catch {
        // Extension registered but RPC not ready yet; keep polling.
      }
    }

    if (nowFn() >= deadline) break;
    await sleepFn(POLL_INTERVAL_MS);
  }

  return {
    launched: true,
    alreadyRunning: false,
    connected: false,
    command: invocation.command,
    args: invocation.args,
    pid: spawned.pid,
    profile: summarizeProfile(target),
    warning:
      target.hasBridgeExtension === false
        ? "Chrome was launched, but the Chrome Agent Bridge extension does not appear to be enabled in this profile."
        : `Chrome was launched, but no bridge instance connected within ${timeoutMs}ms. Call browser_list_instances shortly to check.`,
  };
}
