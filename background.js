const DEFAULT_SETTINGS = {
  enabled: true,
  timeoutMinutes: 60,
  minimumTabsPerWindow: 3,
  protectPinned: true,
  protectAudible: true,
  excludedSites: []
};

const ALARM_NAME = "close-inactive-tabs";
const MAX_HISTORY = 30;

chrome.runtime.onInstalled.addListener(async () => {
  const { settings } = await chrome.storage.local.get("settings");
  await chrome.storage.local.set({
    settings: { ...DEFAULT_SETTINGS, ...(settings || {}) }
  });
  await initializeTabActivity();
  await ensureAlarm();
});

chrome.runtime.onStartup.addListener(async () => {
  await initializeTabActivity();
  await ensureAlarm();
});

chrome.tabs.onActivated.addListener(({ tabId }) => touchTab(tabId));

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (tab.active || changeInfo.status === "complete") {
    touchTab(tabId);
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const { tabActivity = {} } = await chrome.storage.local.get("tabActivity");
  if (tabActivity[tabId]) {
    delete tabActivity[tabId];
    await chrome.storage.local.set({ tabActivity });
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) closeInactiveTabs();
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === "run-cleanup") {
    closeInactiveTabs()
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === "settings-updated") {
    ensureAlarm().then(() => sendResponse({ ok: true }));
    return true;
  }
});

async function ensureAlarm() {
  await chrome.alarms.clear(ALARM_NAME);
  await chrome.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
}

async function initializeTabActivity() {
  const tabs = await chrome.tabs.query({});
  const { tabActivity = {} } = await chrome.storage.local.get("tabActivity");
  const now = Date.now();
  const openIds = new Set(tabs.map((tab) => String(tab.id)));

  for (const id of Object.keys(tabActivity)) {
    if (!openIds.has(String(id))) delete tabActivity[id];
  }
  for (const tab of tabs) {
    if (!tabActivity[tab.id]) tabActivity[tab.id] = now;
  }
  await chrome.storage.local.set({ tabActivity });
}

async function touchTab(tabId) {
  const { tabActivity = {} } = await chrome.storage.local.get("tabActivity");
  tabActivity[tabId] = Date.now();
  await chrome.storage.local.set({ tabActivity });
}

function isClosableUrl(url = "") {
  return /^(https?|file):/i.test(url);
}

function matchesExcludedSite(url, excludedSites) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return true;
  }

  const host = parsed.hostname.toLowerCase();
  return excludedSites.some((entry) => {
    const rule = entry
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .split("/")[0]
      .replace(/^\*\./, "");
    return rule && (host === rule || host.endsWith(`.${rule}`));
  });
}

async function closeInactiveTabs() {
  const stored = await chrome.storage.local.get([
    "settings",
    "tabActivity",
    "closedTabs"
  ]);
  const settings = { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
  if (!settings.enabled) return { closedCount: 0 };

  const tabs = await chrome.tabs.query({});
  const activity = stored.tabActivity || {};
  const cutoff = Date.now() - settings.timeoutMinutes * 60 * 1000;
  const tabsByWindow = new Map();

  for (const tab of tabs) {
    if (!tabsByWindow.has(tab.windowId)) tabsByWindow.set(tab.windowId, []);
    tabsByWindow.get(tab.windowId).push(tab);
    if (!activity[tab.id]) activity[tab.id] = Date.now();
  }

  const toClose = [];
  for (const windowTabs of tabsByWindow.values()) {
    let remaining = windowTabs.length;
    const candidates = windowTabs
      .filter((tab) => {
        if (tab.active) return false;
        if (settings.protectPinned && tab.pinned) return false;
        if (settings.protectAudible && (tab.audible || tab.mutedInfo?.muted)) return false;
        if (!isClosableUrl(tab.url)) return false;
        if (matchesExcludedSite(tab.url, settings.excludedSites)) return false;
        return (activity[tab.id] || Date.now()) <= cutoff;
      })
      .sort((a, b) => (activity[a.id] || 0) - (activity[b.id] || 0));

    for (const tab of candidates) {
      if (remaining <= settings.minimumTabsPerWindow) break;
      toClose.push(tab);
      remaining -= 1;
    }
  }

  if (!toClose.length) {
    await chrome.storage.local.set({ tabActivity: activity });
    return { closedCount: 0 };
  }

  const closedAt = Date.now();
  const historyEntries = toClose.map((tab) => ({
    url: tab.url,
    title: tab.title || tab.url,
    favIconUrl: tab.favIconUrl || "",
    closedAt
  }));
  const closedTabs = [...historyEntries, ...(stored.closedTabs || [])].slice(
    0,
    MAX_HISTORY
  );

  await chrome.storage.local.set({ closedTabs });
  await chrome.tabs.remove(toClose.map((tab) => tab.id));
  for (const tab of toClose) delete activity[tab.id];
  await chrome.storage.local.set({ tabActivity: activity });
  return { closedCount: toClose.length };
}
