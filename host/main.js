// Classroom Remote – host app (runs on the classroom PC)
// Two windows:
//   control  – normal window: session code, QR code, queue, teacher buttons
//   overlay  – invisible full-screen layer on top of everything that draws the laser dot.
//              Click-through and never takes focus, so the slideshow keeps getting the keys.

const { app, BrowserWindow, ipcMain, screen, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const { io } = require('socket.io-client');
const QRCode = require('qrcode');
const { KeySender } = require('./keys');

// The relay server everyone connects to (free Render.com service). Can be changed under Advanced.
const DEFAULT_SERVER = process.env.SERVER_URL || 'https://classroom-remote.onrender.com';

let control = null;
let overlay = null;
let socket = null;
let session = null; // { code, hostSecret, joinUrl, qr }
let lastState = null;
let quitting = false;
const keys = new KeySender();

// ---------- settings (saved in the user's AppData folder) ----------

const configFile = () => path.join(app.getPath('userData'), 'config.json');
function loadConfig() {
  const defaults = { serverUrl: DEFAULT_SERVER, showQueue: true, displayId: null };
  try { return { ...defaults, ...JSON.parse(fs.readFileSync(configFile(), 'utf8')) }; }
  catch (_) { return defaults; }
}
let config = null;
function saveConfig(patch) {
  config = { ...config, ...patch };
  fs.mkdirSync(path.dirname(configFile()), { recursive: true });
  fs.writeFileSync(configFile(), JSON.stringify(config, null, 2));
}

// ---------- windows ----------

const toControl = (ch, data) => control && !control.isDestroyed() && control.webContents.send(ch, data);
const toOverlay = (ch, data) => overlay && !overlay.isDestroyed() && overlay.webContents.send(ch, data);

function createControl() {
  control = new BrowserWindow({
    width: 1100,
    height: 720,
    minWidth: 860,
    minHeight: 600,
    backgroundColor: '#0F1115',
    title: 'Classroom Remote',
    webPreferences: { preload: path.join(__dirname, 'preload-control.js'), contextIsolation: true, sandbox: true },
  });
  control.loadFile(path.join(__dirname, 'renderer', 'control.html'));
  control.on('closed', () => { control = null; app.quit(); });
}

function pickDisplay() {
  const all = screen.getAllDisplays();
  return all.find((d) => d.id === config.displayId) || screen.getPrimaryDisplay();
}

function createOverlay() {
  const { bounds } = pickDisplay();
  overlay = new BrowserWindow({
    ...bounds,
    transparent: true,
    frame: false,
    focusable: false, // never steals focus from the slideshow
    skipTaskbar: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: false,
    alwaysOnTop: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload-overlay.js'),
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false, // keep animating even though it's never "focused"
    },
  });
  overlay.setAlwaysOnTop(true, 'screen-saver'); // above full-screen PowerPoint
  overlay.setIgnoreMouseEvents(true); // clicks go through to whatever is underneath
  overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  overlay.loadFile(path.join(__dirname, 'renderer', 'overlay.html'));
  overlay.once('ready-to-show', () => {
    overlay.showInactive();
    toOverlay('settings', { showQueue: config.showQueue });
    if (session) toOverlay('session', { code: session.code });
    if (lastState) toOverlay('state', lastState);
  });
}

function moveOverlay() {
  if (!overlay) return;
  overlay.setBounds(pickDisplay().bounds);
}

// Some slideshow apps push themselves to the top when they start; take the top spot back now and then.
setInterval(() => { if (overlay && !overlay.isDestroyed()) overlay.setAlwaysOnTop(true, 'screen-saver'); }, 3000).unref?.();

// ---------- relay connection ----------

function connect(serverUrl) {
  if (socket && socket.io.uri === serverUrl) return socket;
  if (socket) socket.close();
  socket = io(serverUrl, { transports: ['websocket', 'polling'], reconnection: true, reconnectionDelayMax: 3000 });

  socket.on('connect', () => {
    toControl('conn', { connected: true });
    if (session) {
      socket.emit('host:resume', { code: session.code, hostSecret: session.hostSecret }, (res) => {
        if (res && res.ok) { lastState = res.state; toControl('state', res.state); toOverlay('state', res.state); }
        else { session = null; toControl('session', null); toOverlay('session', null); }
      });
    }
  });
  socket.on('disconnect', () => toControl('conn', { connected: false }));
  socket.on('connect_error', (err) => toControl('conn', { connected: false, error: err.message }));

  socket.on('state', (s) => { lastState = s; toControl('state', s); toOverlay('state', s); });
  socket.on('key', (k) => keys.send(k));
  socket.on('laser', (p) => toOverlay('laser', p));
  socket.on('laser:off', () => toOverlay('laser:off'));
  return socket;
}

function waitConnected(sock, ms = 8000) {
  if (sock.connected) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { cleanup(); reject(new Error('Could not reach the server. Is it running? Check the address.')); }, ms);
    const ok = () => { cleanup(); resolve(); };
    const cleanup = () => { clearTimeout(t); sock.off('connect', ok); };
    sock.on('connect', ok);
  });
}

function emitAck(event, payload) {
  return new Promise((resolve) => socket.timeout(8000).emit(event, payload, (err, res) => resolve(err ? { ok: false, error: 'Server did not answer.' } : res)));
}

// ---------- messages from the control window ----------

ipcMain.handle('config:get', () => ({ ...config, defaultServer: DEFAULT_SERVER, keysSupported: keys.supported }));

const makeQr = (url) => QRCode.toDataURL(url, { margin: 1, width: 440, color: { dark: '#0F1115', light: '#FFFFFF' } });

// The free server sleeps when unused. Poke it as soon as the app opens so it's awake by the time
// the teacher clicks Start session.
async function wakeServer(url) {
  toControl('server', { state: 'waking' });
  const end = Date.now() + 90_000;
  while (Date.now() < end && !quitting) {
    try {
      const res = await fetch(url + '/health', { signal: AbortSignal.timeout(10_000) });
      if (res.ok) { toControl('server', { state: 'ready' }); return true; }
    } catch (_) { /* still waking */ }
    await new Promise((r) => setTimeout(r, 2000));
  }
  toControl('server', { state: 'unreachable' });
  return false;
}

ipcMain.handle('server:wake', () => wakeServer(config.serverUrl));

ipcMain.handle('session:start', async (_e, { serverUrl }) => {
  let url;
  try { url = new URL(String(serverUrl || config.serverUrl).trim()); } catch (_) { return { ok: false, error: 'That server address is not valid.' }; }
  if (!['http:', 'https:'].includes(url.protocol)) return { ok: false, error: 'The address must start with https://' };
  const target = url.origin;
  saveConfig({ serverUrl: target });
  toControl('progress', 'Connecting to the server… (can take up to a minute if it was asleep)');
  try { await waitConnected(connect(target), 90_000); } catch (err) { return { ok: false, error: err.message }; }
  toControl('progress', '');

  const res = await emitAck('host:create', {});
  if (!res || !res.ok) return { ok: false, error: (res && res.error) || 'Could not start a session.' };
  const qr = await makeQr(res.joinUrl);
  session = { code: res.code, hostSecret: res.hostSecret, joinUrl: res.joinUrl, qr };
  lastState = res.state;
  toOverlay('session', { code: session.code });
  toOverlay('state', res.state);
  return { ok: true, code: session.code, joinUrl: session.joinUrl, qr, state: res.state };
});

const TEACHER_ACTIONS = new Set(['startNext', 'startTurn', 'endTurn', 'takeControl', 'moveUp', 'moveDown', 'skip', 'kick']);
ipcMain.handle('session:action', async (_e, { type, id }) => {
  if (!session || !TEACHER_ACTIONS.has(type)) return { ok: false };
  return emitAck('host:action', { code: session.code, hostSecret: session.hostSecret, type, id });
});

ipcMain.handle('session:end', async () => {
  if (!session) return { ok: true };
  const res = await emitAck('host:action', { code: session.code, hostSecret: session.hostSecret, type: 'endSession' });
  session = null;
  lastState = null;
  toOverlay('session', null);
  toOverlay('laser:off');
  return res;
});

ipcMain.handle('displays:list', () => {
  const primary = screen.getPrimaryDisplay().id;
  const current = pickDisplay().id;
  return screen.getAllDisplays().map((d, i) => ({
    id: d.id,
    label: `Screen ${i + 1} (${d.size.width}×${d.size.height})${d.id === primary ? ' – main' : ''}`,
    selected: d.id === current,
  }));
});

ipcMain.handle('displays:set', (_e, id) => {
  saveConfig({ displayId: Number(id) });
  moveOverlay();
  return true;
});

ipcMain.handle('overlay:showQueue', (_e, on) => {
  saveConfig({ showQueue: !!on });
  toOverlay('settings', { showQueue: !!on });
  return true;
});

// Test button: shows the dot in the middle of the screen for a moment.
ipcMain.handle('overlay:test', () => {
  toOverlay('laser', [0.5, 0.5]);
  setTimeout(() => toOverlay('laser:off'), 1500);
  return true;
});

// ---------- key helper events -> control window ----------

keys.on('status', (s) => toControl('keys:status', s));
keys.on('target', (title) => toControl('keys:target', title));
keys.on('sent', (k) => toControl('keys:sent', k));
keys.on('warn', (msg) => toControl('keys:warn', msg));

// ---------- start ----------

app.whenReady().then(() => {
  Menu.setApplicationMenu(null); // no menu bar (also means Alt does nothing in our window)
  config = loadConfig();
  createControl();
  createOverlay();
  keys.start(process.pid);
  screen.on('display-removed', moveOverlay);
  screen.on('display-metrics-changed', moveOverlay);
});

app.on('before-quit', async () => {
  quitting = true;
  keys.stop();
  if (session && socket && socket.connected) {
    socket.emit('host:action', { code: session.code, hostSecret: session.hostSecret, type: 'endSession' });
  }
});

app.on('window-all-closed', () => app.quit());
