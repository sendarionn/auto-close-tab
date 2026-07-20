const DEFAULT_SETTINGS = {
  enabled: true,
  timeoutMinutes: 15,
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
  if (message.type === "settings-updated") {
    ensureAlarm().then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message.type === "get-tab-countdowns") {
    getTabCountdowns()
      .then((tabs) => sendResponse({ ok: true, tabs }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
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
  return (
    /^(https?|file):/i.test(url) ||
    /^chrome:\/\/extensions(?:\/|$)/i.test(url)
  );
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

async function getTabCountdowns() {
  const tabs = await chrome.tabs.query({ currentWindow: true });
  const stored = await chrome.storage.local.get(["settings", "tabActivity"]);
  const settings = { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
  const activity = stored.tabActivity || {};
  const now = Date.now();
  let changed = false;

  const result = tabs.map((tab) => {
    if (!activity[tab.id]) {
      activity[tab.id] = now;
      changed = true;
    }

    let state = "countdown";
    let label = "";
    if (!settings.enabled) {
      state = "protected";
      label = "自動整理オフ";
    } else if (tab.active && tabs.length > 1) {
      state = "protected";
      label = "使用中";
    } else if (settings.protectPinned && tab.pinned) {
      state = "protected";
      label = "固定";
    } else if (
      settings.protectAudible &&
      (tab.audible || tab.mutedInfo?.muted)
    ) {
      state = "protected";
      label = "音声";
    } else if (!isClosableUrl(tab.url)) {
      state = "protected";
      label = "対象外";
    } else if (matchesExcludedSite(tab.url, settings.excludedSites)) {
      state = "protected";
      label = "除外";
    } else {
      const deadline =
        activity[tab.id] + settings.timeoutMinutes * 60 * 1000;
      const remainingMinutes = Math.ceil((deadline - now) / 60000);
      label = remainingMinutes > 0 ? `あと${remainingMinutes}分` : "1分以内";
      if (remainingMinutes <= 0) state = "due";
    }

    return {
      id: tab.id,
      title: tab.title || tab.url || "新しいタブ",
      url: tab.url || "",
      favIconUrl: tab.favIconUrl || "",
      state,
      label
    };
  });

  if (changed) await chrome.storage.local.set({ tabActivity: activity });
  return result;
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
    const candidates = windowTabs
      .filter((tab) => {
        if (tab.active && windowTabs.length > 1) return false;
        if (settings.protectPinned && tab.pinned) return false;
        if (settings.protectAudible && (tab.audible || tab.mutedInfo?.muted)) return false;
        if (!isClosableUrl(tab.url)) return false;
        if (matchesExcludedSite(tab.url, settings.excludedSites)) return false;
        return (activity[tab.id] || Date.now()) <= cutoff;
      })
      .sort((a, b) => (activity[a.id] || 0) - (activity[b.id] || 0));

    toClose.push(...candidates);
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
  const closingCountByWindow = new Map();
  for (const tab of toClose) {
    closingCountByWindow.set(
      tab.windowId,
      (closingCountByWindow.get(tab.windowId) || 0) + 1
    );
  }
  await Promise.all(
    [...tabsByWindow.entries()]
      .filter(
        ([windowId, windowTabs]) =>
          closingCountByWindow.get(windowId) === windowTabs.length
      )
      .map(([windowId]) =>
        chrome.tabs.create({
          windowId,
          url: "chrome://newtab/",
          active: false
        })
      )
  );
  await chrome.tabs.remove(toClose.map((tab) => tab.id));
  for (const tab of toClose) delete activity[tab.id];
  await chrome.storage.local.set({ tabActivity: activity });
  return { closedCount: toClose.length };
}
