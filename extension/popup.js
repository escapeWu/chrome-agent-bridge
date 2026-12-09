const TOKEN_PREFIX_LENGTH = 8;
const TOKEN_SUFFIX_LENGTH = 6;

export function maskToken(token) {
  if (typeof token !== "string" || token.length < TOKEN_PREFIX_LENGTH + TOKEN_SUFFIX_LENGTH) {
    return "Unavailable";
  }
  return `${token.slice(0, TOKEN_PREFIX_LENGTH)}••••••••••••••••${token.slice(-TOKEN_SUFFIX_LENGTH)}`;
}

function formatTimestamp(value) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? "Unknown" : date.toLocaleString();
}

function send(type, payload = {}) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type, ...payload }, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (response?.ok !== true) {
        reject(new Error(response?.error?.message || "Local bridge is unavailable"));
        return;
      }
      resolve(response.result);
    });
  });
}

function formatIdleMinutes(minutes) {
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  return `${minutes} minutes`;
}

function startTabGuard(doc) {
  const enabled = doc.querySelector("#tab-guard-enabled");
  const ttlSelect = doc.querySelector("#tab-guard-ttl");
  const maxSelect = doc.querySelector("#tab-guard-max");
  const notice = doc.querySelector("#tab-guard-notice");

  function setBusy(busy) {
    enabled.disabled = busy;
    ttlSelect.disabled = busy;
    maxSelect.disabled = busy;
  }

  function render({ settings, idleTtlOptions, maxManagedTabsOptions, managedTabCount }) {
    if (ttlSelect.options.length === 0) {
      for (const minutes of idleTtlOptions) {
        const option = doc.createElement("option");
        option.value = String(minutes);
        option.textContent = formatIdleMinutes(minutes);
        ttlSelect.append(option);
      }
    }
    if (maxSelect.options.length === 0) {
      for (const count of maxManagedTabsOptions) {
        const option = doc.createElement("option");
        option.value = String(count);
        option.textContent = count === 0 ? "Unlimited" : `${count} tabs`;
        maxSelect.append(option);
      }
    }
    enabled.checked = settings.enabled;
    ttlSelect.value = String(settings.idleTtlMinutes);
    maxSelect.value = String(settings.maxManagedTabs);
    notice.textContent = `Tracking ${managedTabCount} bridge-created ${managedTabCount === 1 ? "tab" : "tabs"} in this profile.`;
  }

  async function save(patch) {
    setBusy(true);
    try {
      const next = await send("tabGuard.set", { settings: patch });
      render(next);
      notice.textContent = `Saved. Tracking ${next.managedTabCount} bridge-created ${next.managedTabCount === 1 ? "tab" : "tabs"}.`;
    } catch (error) {
      notice.textContent = error instanceof Error ? error.message : "Could not save tab cleanup settings";
      void send("tabGuard.get").then(render, () => {});
    } finally {
      setBusy(false);
    }
  }

  enabled.addEventListener("change", () => void save({ enabled: enabled.checked }));
  ttlSelect.addEventListener("change", () => void save({ idleTtlMinutes: Number(ttlSelect.value) }));
  maxSelect.addEventListener("change", () => void save({ maxManagedTabs: Number(maxSelect.value) }));
  void send("tabGuard.get").then(
    (state) => {
      render(state);
      setBusy(false);
    },
    () => {
      notice.textContent = "Tab cleanup settings are unavailable.";
    },
  );
}

function startTimezone(doc) {
  const enabled = doc.querySelector("#timezone-enabled");
  const select = doc.querySelector("#timezone-id");
  const notice = doc.querySelector("#timezone-notice");

  function setBusy(busy) {
    enabled.disabled = busy;
    select.disabled = busy;
  }

  function render({ settings, zones }) {
    if (select.options.length === 0) {
      for (const { id, label, timeZone } of zones) {
        const option = doc.createElement("option");
        option.value = id;
        option.textContent = `${label} (${timeZone})`;
        select.append(option);
      }
    }
    enabled.checked = settings.enabled;
    select.value = settings.timezoneId;
  }

  async function save(patch) {
    setBusy(true);
    try {
      render(await send("timezone.set", { settings: patch }));
      notice.textContent = "Saved. Reload open tabs to apply it.";
    } catch (error) {
      notice.textContent = error instanceof Error ? error.message : "Could not save the setting";
      void send("timezone.get").then(render, () => {});
    } finally {
      setBusy(false);
    }
  }

  enabled.addEventListener("change", () => void save({ enabled: enabled.checked }));
  select.addEventListener("change", () => void save({ timezoneId: select.value }));
  void send("timezone.get").then(
    (state) => {
      render(state);
      setBusy(false);
    },
    () => {
      notice.textContent = "Time zone settings are unavailable.";
    },
  );
}

export function startPopup(doc = document, clipboard = navigator.clipboard) {
  const connection = doc.querySelector("#connection");
  const tokenElement = doc.querySelector("#token");
  const rotated = doc.querySelector("#rotated");
  const notice = doc.querySelector("#notice");
  const toggle = doc.querySelector("#toggle");
  const copy = doc.querySelector("#copy");
  const renew = doc.querySelector("#renew");

  const instanceId = doc.querySelector("#instance-id");
  const label = doc.querySelector("#label");
  const saveLabel = doc.querySelector("#save-label");

  let token = null;
  let revealed = false;
  let renewArmed = false;
  let renewTimer = null;

  function renderToken() {
    tokenElement.textContent = token ? (revealed ? token : maskToken(token)) : "Unavailable";
    toggle.textContent = revealed ? "Hide" : "Show";
  }

  function setConnected(result) {
    token = result.token;
    revealed = false;
    connection.textContent = "Connected to local bridge";
    connection.className = "status connected";
    rotated.textContent = `Last renewed: ${formatTimestamp(result.rotatedAt)}`;
    toggle.disabled = false;
    copy.disabled = false;
    renew.disabled = false;
    renderToken();
  }

  function setError(error) {
    token = null;
    connection.textContent = "Local bridge unavailable";
    connection.className = "status error";
    notice.textContent = error instanceof Error ? error.message : String(error);
    toggle.disabled = true;
    copy.disabled = true;
    renew.disabled = true;
    renderToken();
  }

  toggle.addEventListener("click", () => {
    revealed = !revealed;
    renderToken();
  });

  copy.addEventListener("click", async () => {
    if (!token) return;
    try {
      await clipboard.writeText(token);
      notice.textContent = "Token copied. Do not paste it into untrusted pages or chats.";
    } catch (error) {
      notice.textContent = error instanceof Error ? error.message : "Could not copy token";
    }
  });

  renew.addEventListener("click", async () => {
    if (!renewArmed) {
      renewArmed = true;
      renew.textContent = "Confirm renew";
      renew.classList.add("confirm");
      notice.textContent = "Renewing immediately invalidates the previous token.";
      renewTimer = setTimeout(() => {
        renewArmed = false;
        renew.textContent = "Renew";
        renew.classList.remove("confirm");
      }, 10_000);
      return;
    }

    clearTimeout(renewTimer);
    renewArmed = false;
    renew.disabled = true;
    renew.textContent = "Renewing…";
    try {
      setConnected(await send("auth.renew"));
      notice.textContent = "Token renewed. The previous token is no longer valid.";
    } catch (error) {
      setError(error);
    } finally {
      renew.textContent = "Renew";
      renew.classList.remove("confirm");
    }
  });

  function setInstance(result) {
    instanceId.textContent = result.instanceId;
    label.value = result.label;
    label.disabled = false;
    saveLabel.disabled = false;
  }

  saveLabel.addEventListener("click", async () => {
    saveLabel.disabled = true;
    try {
      setInstance(await send("instance.rename", { label: label.value }));
      notice.textContent = "Browser name saved.";
    } catch (error) {
      notice.textContent = error instanceof Error ? error.message : "Could not save the browser name";
    } finally {
      saveLabel.disabled = false;
    }
  });

  startTabGuard(doc);
  startTimezone(doc);
  void send("instance.get").then(setInstance, () => {});
  void send("auth.get").then(setConnected, setError);
}

if (typeof document !== "undefined") startPopup();
