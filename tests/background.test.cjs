const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { runScripts } = require("./load_scripts.cjs");

test("only fresh installs opt in to stream blocking and preserve synced choices", async () => {
  for (const [reason, saved, expected] of [
    ["install", {}, { applyToTwitch: true, applyToKick: true }],
    ["install", { applyToTwitch: false }, { applyToTwitch: false, applyToKick: true }],
    ["install", { applyToTwitch: true, applyToKick: false }, { applyToTwitch: true, applyToKick: false }],
    ["update", {}, {}],
    ["chrome_update", { applyToKick: false }, { applyToKick: false }],
  ]) {
    const data = { ...saved };
    let install;
    const ignore = { addListener() {} };
    const context = vm.createContext({
      importScripts() {},
      navigator: { locks: { request: async (_name, callback) => callback() } },
      chrome: {
        runtime: { onInstalled: { addListener: fn => { install = fn; } }, onStartup: ignore, onMessage: ignore },
        storage: { sync: {
          get: async keys => Array.isArray(keys) ? { ...data } : { ...keys, ...data },
          set: async patch => Object.assign(data, patch),
        }, onChanged: ignore },
        action: { setIcon: async () => {} },
      },
    });
    runScripts(context, ["core/site-context.js", "core/settings.js", "background.js"]);
    await install({ reason });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(data, expected);
  }
});

test("every worker startup restores the persisted action icon without a lifecycle event", async () => {
  for (const enabled of [false, true]) {
    const icons = [];
    const event = { addListener() {} };
    const context = vm.createContext({
      importScripts() {},
      YTAPSettings: { defaults: { enabled: true } },
      chrome: { runtime: { onInstalled: event, onStartup: event, onMessage: event }, storage: { sync: { get: async () => ({ enabled }) }, onChanged: event },
        action: { setIcon: async ({ path: icon }) => icons.push(icon) } },
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, "../background.js"), "utf8"), context);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(icons.length, 1);
    assert.equal(icons[0][16], enabled ? "icons/icon16.png" : "icons/icon16_off.png");
    assert.equal(icons[0][32], enabled ? "icons/icon32.png" : "icons/icon32_off.png");
  }
});

test("a superseded icon read cannot overwrite a newer enabled state", async () => {
  const reads = [];
  const icons = [];
  let changed;
  const event = { addListener() {} };
  const context = vm.createContext({
    importScripts() {},
    YTAPSettings: { defaults: { enabled: true } },
    chrome: { runtime: { onInstalled: event, onStartup: event, onMessage: event },
      storage: { sync: { get: () => new Promise((resolve) => reads.push(resolve)) },
        onChanged: { addListener: (callback) => { changed = callback; } } },
      action: { setIcon: async ({ path: icon }) => icons.push(icon) } },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../background.js"), "utf8"), context);
  changed({ enabled: { newValue: false } }, "sync");
  reads[1]({ enabled: false });
  await new Promise((resolve) => setImmediate(resolve));
  reads[0]({ enabled: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(icons.length, 1);
  assert.equal(icons[0][16], "icons/icon16_off.png");
});
