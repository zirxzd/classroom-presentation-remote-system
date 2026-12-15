// Bridge for the overlay window: it only ever receives data.
const { contextBridge, ipcRenderer } = require('electron');

const EVENTS = ['laser', 'laser:off', 'state', 'session', 'settings'];

contextBridge.exposeInMainWorld('overlay', {
  on: (event, cb) => {
    if (EVENTS.includes(event)) ipcRenderer.on(event, (_e, data) => cb(data));
  },
});
