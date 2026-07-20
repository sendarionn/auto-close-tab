const DEFAULT_SETTINGS = {
  enabled: true,
  timeoutMinutes: 60,
  minimumTabsPerWindow: 3,
  protectPinned: true,
  protectAudible: true,
  excludedSites: []
};

const ids = [
  "enabled",
  "timeoutMinutes",
  "minimumTabsPerWindow",
  "protectPinned",
  "protectAudible",
  "excludedSites"
];

document.addEventListener("DOMContentLoaded", load);
document.querySelector("#save").addEventListener("click", save);
document.querySelector("#cleanup").addEventListener("click", cleanup);
document.querySelector("#clearHistory").addEventListener("click", clearHistory);
document.querySelector("#enabled").addEventListener("change", save);

async function load() {
  const { settings, closedTabs = [] } = await chrome.storage.local.get([
    "settings",
    "closedTabs"
  ]);
  const values = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  for (const id of ids) {
    const element = document.querySelector(`#${id}`);
    if (element.type === "checkbox") element.checked = values[id];
    else if (id === "excludedSites") element.value = values[id].join("\n");
    else element.value = values[id];
  }
  renderHistory(closedTabs);
}

async function save() {
  const settings = {
    enabled: document.querySelector("#enabled").checked,
    timeoutMinutes: clampNumber("timeoutMinutes", 1, 43200),
    minimumTabsPerWindow: clampNumber("minimumTabsPerWindow", 1, 100),
    protectPinned: document.querySelector("#protectPinned").checked,
    protectAudible: document.querySelector("#protectAudible").checked,
    excludedSites: document
      .querySelector("#excludedSites")
      .value.split("\n")
      .map((value) => value.trim())
      .filter(Boolean)
  };
  await chrome.storage.local.set({ settings });
  await chrome.runtime.sendMessage({ type: "settings-updated" });
  showStatus("設定を保存しました");
}

async function cleanup() {
  await save();
  const result = await chrome.runtime.sendMessage({ type: "run-cleanup" });
  showStatus(
    result.ok ? `${result.closedCount} 個のタブを閉じました` : "整理できませんでした"
  );
  const { closedTabs = [] } = await chrome.storage.local.get("closedTabs");
  renderHistory(closedTabs);
}

function clampNumber(id, min, max) {
  const element = document.querySelector(`#${id}`);
  const value = Math.min(max, Math.max(min, Number(element.value) || min));
  element.value = value;
  return value;
}

function showStatus(message) {
  const status = document.querySelector("#status");
  status.textContent = message;
  window.clearTimeout(showStatus.timer);
  showStatus.timer = window.setTimeout(() => (status.textContent = ""), 2200);
}

async function clearHistory() {
  await chrome.storage.local.set({ closedTabs: [] });
  renderHistory([]);
}

function renderHistory(closedTabs) {
  const container = document.querySelector("#closedTabs");
  container.replaceChildren();
  if (!closedTabs.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "閉じたタブはまだありません";
    container.append(empty);
    return;
  }

  for (const [index, tab] of closedTabs.slice(0, 8).entries()) {
    const row = document.createElement("div");
    row.className = "tab-item";

    const icon = document.createElement(tab.favIconUrl ? "img" : "div");
    icon.className = tab.favIconUrl ? "favicon" : "favicon favicon-fallback";
    if (tab.favIconUrl) icon.src = tab.favIconUrl;
    else icon.textContent = "T";

    const copy = document.createElement("div");
    copy.className = "tab-copy";
    const title = document.createElement("div");
    title.className = "tab-title";
    title.textContent = tab.title;
    const host = document.createElement("div");
    host.className = "tab-host";
    try {
      host.textContent = new URL(tab.url).hostname;
    } catch {
      host.textContent = tab.url;
    }
    copy.append(title, host);

    const button = document.createElement("button");
    button.className = "restore";
    button.textContent = "復元";
    button.addEventListener("click", async () => {
      await chrome.tabs.create({ url: tab.url, active: true });
      const { closedTabs: latest = [] } =
        await chrome.storage.local.get("closedTabs");
      latest.splice(index, 1);
      await chrome.storage.local.set({ closedTabs: latest });
      renderHistory(latest);
    });
    row.append(icon, copy, button);
    container.append(row);
  }
}
