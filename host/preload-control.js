// Safe bridge between the control window and the main process.
const { contextBridge, ipcRenderer } = require('electron');

const EVENTS = ['state', 'conn', 'session', 'progress', 'server', 'keys:status', 'keys:target', 'keys:sent', 'keys:warn'];

contextBridge.exposeInMainWorld('host', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  startSession: (serverUrl) => ipcRenderer.invoke('session:start', { serverUrl }),
  wakeServer: () => ipcRenderer.invoke('server:wake'),
  action: (type, id) => ipcRenderer.invoke('session:action', { type, id }),
  endSession: () => ipcRenderer.invoke('session:end'),
  listDisplays: () => ipcRenderer.invoke('displays:list'),
  setDisplay: (id) => ipcRenderer.invoke('displays:set', id),
  setShowQueue: (on) => ipcRenderer.invoke('overlay:showQueue', on),
  testLaser: () => ipcRenderer.invoke('overlay:test'),
  on: (event, cb) => {
    if (EVENTS.includes(event)) ipcRenderer.on(event, (_e, data) => cb(data));
  },
});
