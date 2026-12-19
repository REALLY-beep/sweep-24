/**
 * SWEEP (24) — узкий мост между интерфейсом пульта и главным процессом Electron.
 *
 * Renderer работает в песочнице (sandbox: true, contextIsolation: true, nodeIntegration: false)
 * и не имеет доступа к файлам, сети GitHub или запуску процессов. Наружу отдаётся только
 * набор методов обновления и открытие папки логов: проверка релиза, загрузка, отмена,
 * установка и подписка на изменение состояния. Никаких путей, URL или произвольных каналов
 * IPC renderer передать не может — все параметры проверяются в главном процессе.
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

contextBridge.exposeInMainWorld(
  "sweepDesktop",
  Object.freeze({ isDesktop: true, updates: Object.freeze(updates), openLogs })
);
