import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { EXTENSION_ID } from "../lib/config.mjs";
import {
  buildChromeLaunchArgs,
  launchChromeProfile,
  listChromeProfiles,
  readProfileStore,
  registerUserDataDirs,
  resolveSpawnInvocation,
  selectProfile,
} from "../lib/profile-launcher.mjs";
import { resolveToolGroups, TOOL_GROUPS } from "../lib/tool-groups.mjs";

async function writeJson(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(value, null, 2));
}

async function makeFakeChromeBinary(dir, name = "fake-chrome") {
  const binPath = path.join(dir, name);
  await fs.writeFile(binPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return binPath;
}

function makeFakeChild(pid = 42424) {
  const child = new EventEmitter();
  child.pid = pid;
  child.unrefCalled = false;
  child.unref = () => {
    child.unrefCalled = true;
  };
  return child;
}

test("resolveToolGroups supports canonical groups, aliases, and rejects unknown names", () => {
  assert.equal(resolveToolGroups(undefined).size, Object.keys(TOOL_GROUPS).length);
  assert.deepEqual([...resolveToolGroups("browser")].sort(), ["browser"]);
  assert.deepEqual([...resolveToolGroups("ordinary")].sort(), ["browser"]);
  assert.deepEqual([...resolveToolGroups("reverse")].sort(), ["cdp-debug", "js-reverse", "network", "proto-wasm"]);
  assert.throws(() => resolveToolGroups("browser,bogus"), (error) => error.code === "invalid_tool_group");
});

test("listChromeProfiles discovers offline profiles from Local State and Preferences on macOS and Linux", async (context) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cab-profiles-discover-"));
  context.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const bridgeDir = path.join(tmp, "bridge");
  const macHome = path.join(tmp, "mac-home");
  const macUserData = path.join(macHome, "Library", "Application Support", "Google", "Chrome");
  const customUserData = path.join(tmp, "chrome-work");

  await writeJson(path.join(macUserData, "Local State"), {
    profile: {
      info_cache: {
        Default: { name: "Personal", user_name: "me@example.com" },
        "Profile 1": { name: "Work", gaia_name: "Work User" },
      },
    },
  });
  await writeJson(path.join(macUserData, "Default", "Secure Preferences"), {
    extensions: { settings: { [EXTENSION_ID]: { path: "/tmp/chrome-agent-bridge-extension" } } },
  });
  await writeJson(path.join(macUserData, "Profile 1", "Preferences"), {
    extensions: { settings: { [EXTENSION_ID]: { state: 0 } } },
  });

  await writeJson(path.join(customUserData, "Local State"), {
    profile: {
      info_cache: {
        Default: { name: "Isolated Agent" },
      },
    },
  });
  await writeJson(path.join(customUserData, "Default", "Preferences"), {
    extensions: { settings: { [EXTENSION_ID]: { state: 1 } } },
  });

  const env = { CHROME_AGENT_BRIDGE_DIR: bridgeDir };
  await registerUserDataDirs([customUserData], env);

  const profiles = await listChromeProfiles({
    env,
    platform: "darwin",
    homeDir: macHome,
    listInstancesFn: async () => [],
  });

  assert.equal(profiles.length, 3);
  const def = profiles.find((p) => p.isDefaultUserDataDir && p.profileDirectory === "Default");
  assert.equal(def.name, "Personal");
  assert.equal(def.hasBridgeExtension, true);
  assert.equal(def.extensionState, "enabled");
  assert.equal(def.running, false);

  const p1 = profiles.find((p) => p.isDefaultUserDataDir && p.profileDirectory === "Profile 1");
  assert.equal(p1.name, "Work");
  assert.equal(p1.hasBridgeExtension, false);
  assert.equal(p1.extensionState, "disabled");

  const custom = profiles.find((p) => !p.isDefaultUserDataDir);
  assert.equal(custom.name, "Isolated Agent");
  assert.equal(custom.userDataDir, path.resolve(customUserData));

  // Ambiguous selector across two userDataDirs refuses to guess.
  assert.throws(
    () => selectProfile(profiles, { profile: "Default" }),
    (error) => error.code === "profile_ambiguous" && error.profiles.length === 2,
  );
  // Disambiguating with userDataDir picks the exact profile.
  const picked = selectProfile(profiles, { profile: "Default", userDataDir: customUserData });
  assert.equal(picked.name, "Isolated Agent");

  // Linux discovery uses XDG_CONFIG_HOME/google-chrome.
  const linuxConfig = path.join(tmp, "linux-config");
  const linuxChrome = path.join(linuxConfig, "google-chrome");
  await writeJson(path.join(linuxChrome, "Local State"), {
    profile: { info_cache: { Default: { name: "Linux Default" } } },
  });
  const linuxProfiles = await listChromeProfiles({
    env: { CHROME_AGENT_BRIDGE_DIR: path.join(tmp, "bridge-linux"), XDG_CONFIG_HOME: linuxConfig },
    platform: "linux",
    homeDir: tmp,
    listInstancesFn: async () => [],
  });
  assert.equal(linuxProfiles.length, 1);
  assert.equal(linuxProfiles[0].name, "Linux Default");
  assert.equal(linuxProfiles[0].isDefaultUserDataDir, true);
});

test("launchChromeProfile spawns Chrome, waits for registration, persists binding, and is idempotent", async (context) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cab-profiles-launch-"));
  context.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const bridgeDir = path.join(tmp, "bridge");
  const homeDir = path.join(tmp, "home");
  const userDataDir = path.join(homeDir, "Library", "Application Support", "Google", "Chrome");
  const chromeBin = await makeFakeChromeBinary(tmp);

  await writeJson(path.join(userDataDir, "Local State"), {
    profile: {
      info_cache: {
        "Profile 2": { name: "Research" },
      },
    },
  });
  await writeJson(path.join(userDataDir, "Profile 2", "Preferences"), {
    extensions: { settings: { [EXTENSION_ID]: { state: 1 } } },
  });

  const env = {
    CHROME_AGENT_BRIDGE_DIR: bridgeDir,
    CHROME_AGENT_BRIDGE_CHROME_BIN: chromeBin,
  };

  const spawnedCalls = [];
  let liveInstances = [];
  let pollCount = 0;

  const result = await launchChromeProfile(
    { profile: "Research", url: "https://example.com/", timeoutMs: 2_000 },
    {
      env,
      platform: "darwin",
      homeDir,
      spawnFn: (binary, args, opts) => {
        spawnedCalls.push({ binary, args, opts });
        return makeFakeChild(9999);
      },
      listInstancesFn: async () => {
        pollCount += 1;
        if (pollCount >= 3) {
          liveInstances = [{ instanceId: "inst_research01", label: "Research-Bridge", pid: 9999 }];
        }
        return liveInstances;
      },
      callInstanceFn: async (instance, method) => {
        assert.equal(instance.instanceId, "inst_research01");
        assert.equal(method, "browser.status");
        return { ok: true };
      },
      sleepFn: async () => {},
    },
  );

  assert.equal(result.launched, true);
  assert.equal(result.alreadyRunning, false);
  assert.equal(result.connected, true);
  assert.equal(result.instance.instanceId, "inst_research01");
  assert.equal(spawnedCalls.length, 1);
  assert.equal(spawnedCalls[0].binary, chromeBin);
  assert.deepEqual(spawnedCalls[0].args, ["--profile-directory=Profile 2", "https://example.com/"]);

  // Persisted binding lets subsequent calls target by bridge label and detect alreadyRunning.
  const store = await readProfileStore(env);
  const saved = Object.values(store.profiles)[0];
  assert.equal(saved.instanceId, "inst_research01");
  assert.equal(saved.label, "Research-Bridge");

  const rpcCalls = [];
  const second = await launchChromeProfile(
    { profile: "Research-Bridge", url: "https://example.org/" },
    {
      env,
      platform: "darwin",
      homeDir,
      spawnFn: () => {
        throw new Error("should not spawn when already running");
      },
      listInstancesFn: async () => liveInstances,
      callInstanceFn: async (instance, method, params) => {
        rpcCalls.push({ instanceId: instance.instanceId, method, params });
        return method === "tabs.create" ? { id: 7, url: params.url } : { ok: true };
      },
    },
  );
  assert.equal(second.launched, false);
  assert.equal(second.alreadyRunning, true);
  assert.equal(second.connected, true);
  assert.equal(second.tab.id, 7);
  assert.deepEqual(rpcCalls.map((c) => c.method), ["browser.status", "tabs.create"]);
});

test("launchChromeProfile enforces Linux display check and passes --user-data-dir for custom roots", async (context) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cab-profiles-linux-"));
  context.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const bridgeDir = path.join(tmp, "bridge");
  const customDir = path.join(tmp, "custom-chrome");
  const chromeBin = await makeFakeChromeBinary(tmp);

  await writeJson(path.join(customDir, "Local State"), {
    profile: { info_cache: { Default: { name: "Bot" } } },
  });

  const baseEnv = {
    CHROME_AGENT_BRIDGE_DIR: bridgeDir,
    CHROME_AGENT_BRIDGE_CHROME_BIN: chromeBin,
  };
  await registerUserDataDirs([customDir], baseEnv);

  // Without DISPLAY or WAYLAND_DISPLAY on Linux, reject with display_unavailable.
  await assert.rejects(
    () =>
      launchChromeProfile(
        { profile: "Bot", waitForConnection: false },
        {
          env: baseEnv,
          platform: "linux",
          homeDir: tmp,
          listInstancesFn: async () => [],
        },
      ),
    (error) => error.code === "display_unavailable",
  );

  // With DISPLAY set, launch includes both --profile-directory and --user-data-dir.
  let capturedArgs = null;
  const launched = await launchChromeProfile(
    { profile: "Bot", waitForConnection: false },
    {
      env: { ...baseEnv, DISPLAY: ":0" },
      platform: "linux",
      homeDir: tmp,
      listInstancesFn: async () => [],
      spawnFn: (_bin, args) => {
        capturedArgs = args;
        return makeFakeChild(5555);
      },
    },
  );
  assert.equal(launched.launched, true);
  assert.equal(launched.connected, false);
  assert.deepEqual(capturedArgs, [
    "--profile-directory=Default",
    `--user-data-dir=${path.resolve(customDir)}`,
  ]);

  // Verify buildChromeLaunchArgs directly for default vs non-default roots.
  assert.deepEqual(
    buildChromeLaunchArgs({ profileDirectory: "Default", userDataDir: "/x", isDefaultUserDataDir: true }),
    ["--profile-directory=Default"],
  );

  // Verify macOS LaunchServices routing: open -a for cold default start,
  // open -na for custom user-data-dir, and direct binary IPC when already running.
  const macAppBin = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  assert.deepEqual(
    resolveSpawnInvocation(macAppBin, ["--profile-directory=Default"], {
      platform: "darwin",
      isDefaultUserDataDir: true,
      chromeAlreadyRunning: false,
    }),
    {
      command: "/usr/bin/open",
      args: ["-a", "/Applications/Google Chrome.app", "--args", "--profile-directory=Default"],
    },
  );
  assert.deepEqual(
    resolveSpawnInvocation(macAppBin, ["--profile-directory=Profile 1"], {
      platform: "darwin",
      isDefaultUserDataDir: true,
      chromeAlreadyRunning: true,
    }),
    {
      command: macAppBin,
      args: ["--profile-directory=Profile 1"],
    },
  );
  assert.deepEqual(
    resolveSpawnInvocation(macAppBin, ["--profile-directory=Default", "--user-data-dir=/tmp/work"], {
      platform: "darwin",
      isDefaultUserDataDir: false,
      chromeAlreadyRunning: true,
    }),
    {
      command: "/usr/bin/open",
      args: ["-na", "/Applications/Google Chrome.app", "--args", "--profile-directory=Default", "--user-data-dir=/tmp/work"],
    },
  );
});
