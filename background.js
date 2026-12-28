/* global YTAPSettings, YTAPSiteContext */
importScripts("core/site-context.js", "core/settings.js");

let visualRevision = 0;

async function updateActionVisuals() {
  const revision = ++visualRevision;
  const settings = await chrome.storage.sync.get({ enabled: YTAPSettings.defaults.enabled });
  if (revision !== visualRevision) return;
  const enabled = settings?.enabled !== false;

  const icon = enabled
    ? {
        16: "icons/icon16.png",
        32: "icons/icon32.png",
      }
    : {
        16: "icons/icon16_off.png",
        32: "icons/icon32_off.png",
      };

  await chrome.action.setIcon({ path: icon });
}

async function initializeStreamSettings() {
  const defaults = YTAPSettings.installDefaults;
  const saved = await chrome.storage.sync.get(Object.keys(defaults));
  const missing = Object.entries(defaults).filter(([key]) => !Object.hasOwn(saved, key));
  if (missing.length) await chrome.storage.sync.set(Object.fromEntries(missing));
}

chrome.runtime.onInstalled.addListener(({ reason }) => {
  updateActionVisuals().catch(() => {});
  if (reason === "install") {
    navigator.locks.request("ytap-settings", initializeStreamSettings).catch(() => {});
  }
});

chrome.runtime.onStartup.addListener(() => {
  updateActionVisuals().catch(() => {});
});

// Ask only the top document of the sender's tab. Never forward query strings.
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type !== "YTAP_CHECK_EMBED" || !sender.tab || !(sender.frameId > 0)) return;
  const videoId = YTAPSiteContext.autoplayEmbedId(sender.url);
  if (!videoId) return;
  chrome.tabs.sendMessage(sender.tab.id, { type: "YTAP_POSTER_CLICK", videoId }, { frameId: 0 })
    .then(value => respond(value === true), () => respond(false));
  return true;
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "sync") return;
  if (!changes.enabled) return;
  updateActionVisuals().catch(() => {});
});

// A worker can restart without an install, browser-start or settings event.
updateActionVisuals().catch(() => {});
