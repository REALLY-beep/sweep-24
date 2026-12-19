/**
 * SWEEP (24) — узкий мост между интерфейсом пульта и главным процессом Electron.
 *
 * Renderer работает в песочнице (sandbox: true, contextIsolation: true, nodeIntegration: false)
 * и не имеет доступа к файлам, сети GitHub или запуску процессов. Наружу отдаётся только
 * набор методов обновления, настройки фона/автозапуска и открытие папки логов: проверка релиза,
 * загрузка, отмена, установка, подписка на изменение состояния, чтение и изменение двух
 * булевых настроек. Никаких путей, URL или произвольных каналов IPC renderer передать не может —
 * все параметры проверяются в главном процессе.
 */

"use strict";

const { contextBridge, ipcRenderer } = require("electron");

const updates = {
  getState: () => ipcRenderer.invoke("updates:status"),
  check: (refresh) => ipcRenderer.invoke("updates:check", { refresh: refresh === true }),
  download: () => ipcRenderer.invoke("updates:download"),
  cancel: () => ipcRenderer.invoke("updates:cancel"),
  apply: () => ipcRenderer.invoke("updates:apply"),
  onChanged: (callback) => {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, state) => {
      try {
        callback(state);
      } catch (err) {
        // Ошибка подписчика в интерфейсе не должна ронять preload
        console.error("[sweep] updates.onChanged:", err);
      }
    };
    ipcRenderer.on("updates:changed", listener);
    return () => ipcRenderer.removeListener("updates:changed", listener);
  }
};

const openLogs = () => ipcRenderer.invoke("app:openLogs");

const preferences = {
  get: () => ipcRenderer.invoke("preferences:get"),
  update: (patch) => ipcRenderer.invoke("preferences:update", patch)
};

contextBridge.exposeInMainWorld(
  "sweepDesktop",
  Object.freeze({
    isDesktop: true,
    updates: Object.freeze(updates),
    preferences: Object.freeze(preferences),
    openLogs
  })
);
