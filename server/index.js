// Relay server: the host app (classroom PC) and student phones both connect here.
// Run: npm start   (then open http://localhost:3000)

const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const { SessionStore, normalizeCode } = require('./sessions');

const PORT = Number(process.env.PORT) || 3000;
// Address phones use to reach this server. Optional for a cloud server (e.g. https://my-remote.onrender.com);
// the desktop app sets it to its tunnel address with setPublicUrl().
let PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const HOST_AWAY_LIMIT_MS = 15 * 60_000; // session is deleted 15 min after the host app disconnects
const LASER_MAX_PER_SEC = 75; // phones send ~60/s; anything above this is dropped

const store = new SessionStore();
const app = express();
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; " +
      "style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; frame-ancestors 'none'"
  );
  next();
});

// Short link printed under the QR code: /j/K7P2QX
app.get('/j/:code', (req, res) => res.redirect(`/?code=${encodeURIComponent(normalizeCode(req.params.code))}`));
app.get('/health', (req, res) => res.json({ ok: true, sessions: store.sessions.size }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 10_000, // nobody needs to send big messages
  pingInterval: 10_000,
  pingTimeout: 8_000,
});

// ---------- helpers ----------

const room = {
  all: (code) => `s:${code}`, // everyone in a session
  host: (code) => `h:${code}`, // host app(s) only
  user: (id) => `u:${id}`, // one student's sockets
};

function roomSize(name) {
  return io.sockets.adapter.rooms.get(name)?.size || 0;
}

function emitState(s) {
  io.to(room.all(s.code)).to(room.host(s.code)).emit('state', store.publicState(s));
}

function joinBase(socket) {
  if (PUBLIC_URL) return PUBLIC_URL;
  const h = socket.handshake.headers;
  const proto = (h['x-forwarded-proto'] || '').split(',')[0] || (socket.handshake.secure ? 'https' : 'http');
  return `${proto}://${h['x-forwarded-host'] || h.host}`;
}

const reply = (ack, data) => typeof ack === 'function' && ack(data);
const isObj = (v) => v && typeof v === 'object';

function bindStudent(socket, s, student) {
  socket.data.code = s.code;
  socket.data.studentId = student.id;
  socket.join(room.all(s.code));
  socket.join(room.user(student.id));
  student.online = true;
  emitState(s);
  return {
    ok: true,
    code: s.code,
    you: { id: student.id, name: student.name, pin: student.pin, token: student.token },
    state: store.publicState(s),
  };
}

// The socket must belong to the student who is presenting right now.
function activeStudentOf(socket) {
  const s = store.get(socket.data.code);
  if (!s || !socket.data.studentId || s.activeId !== socket.data.studentId) return null;
  return s;
}

// ---------- socket events ----------

io.on('connection', (socket) => {
  const ip = (socket.handshake.headers['x-forwarded-for'] || '').split(',')[0].trim() || socket.handshake.address;
  let laserWindowStart = 0;
  let laserCount = 0;

  // ===== Host app =====

  socket.on('host:create', (_payload, ack) => {
    const s = store.create();
    socket.data.hostCode = s.code;
    socket.join(room.host(s.code));
    s.hostOnline = true;
    reply(ack, { ok: true, code: s.code, hostSecret: s.hostSecret, joinUrl: `${joinBase(socket)}/j/${s.code}`, state: store.publicState(s) });
  });

  // Host app reconnecting after a network drop.
  socket.on('host:resume', (p, ack) => {
    const s = isObj(p) && store.checkHost(p.code, p.hostSecret);
    if (!s) return reply(ack, { ok: false, error: 'Session no longer exists.' });
    socket.data.hostCode = s.code;
    socket.join(room.host(s.code));
    s.hostOnline = true;
    reply(ack, { ok: true, code: s.code, joinUrl: `${joinBase(socket)}/j/${s.code}`, state: store.publicState(s) });
  });

  socket.on('host:action', (p, ack) => {
    const s = isObj(p) && store.checkHost(p.code, p.hostSecret);
    if (!s) return reply(ack, { ok: false, error: 'Not allowed.' });
    const id = typeof p.id === 'string' ? p.id : null;
    let ok = true;
    switch (p.type) {
      case 'startNext': store.startNext(s); break;
      case 'startTurn': ok = store.startTurn(s, id); break;
      case 'endTurn': store.endTurn(s); break;
      case 'takeControl': store.takeControl(s); break;
      case 'moveUp': ok = store.move(s, id, -1); break;
      case 'moveDown': ok = store.move(s, id, +1); break;
      case 'skip': ok = store.skip(s, id); break;
      case 'kick':
        ok = store.kick(s, id);
        if (ok) {
          io.to(room.user(id)).emit('kicked');
          io.in(room.user(id)).socketsLeave([room.all(s.code), room.user(id)]);
        }
        break;
      case 'endSession':
        io.to(room.all(s.code)).emit('session:ended');
        io.in(room.all(s.code)).socketsLeave(room.all(s.code));
        store.end(s.code);
        return reply(ack, { ok: true });
      default: ok = false;
    }
    // A turn change hides the laser of whoever had it.
    io.to(room.host(s.code)).emit('laser:off');
    emitState(s);
    reply(ack, { ok });
  });

  // ===== Student phone =====

  socket.on('student:join', (p, ack) => {
    if (!isObj(p)) return;
    const r = store.join(p.code, p.name);
    reply(ack, r.error ? { ok: false, error: r.error } : bindStudent(socket, r.session, r.student));
  });

  socket.on('student:resume', (p, ack) => {
    if (!isObj(p)) return;
    const r = p.token ? store.resumeWithToken(p.code, p.token) : store.resumeWithPin(p.code, p.name, p.pin, ip);
    if (r.error) return reply(ack, { ok: false, error: r.error });
    // Rejoining with a PIN on a new phone: the old phone loses its connection to this student.
    if (!p.token) io.in(room.user(r.student.id)).socketsLeave([room.all(r.session.code), room.user(r.student.id)]);
    reply(ack, bindStudent(socket, r.session, r.student));
  });

  // Next / Previous / Black. Checks session + token + PIN + "is it your turn" every time.
  socket.on('cmd:slide', (p, ack) => {
    if (!isObj(p) || !['next', 'prev', 'black'].includes(p.action)) return reply(ack, { ok: false, error: 'Bad command.' });
    const r = store.authorizePresenter(socket.data.code, p.token, p.pin);
    if (r.error || r.student.id !== socket.data.studentId) return reply(ack, { ok: false, error: 'It is not your turn.' });
    if (!store.allowSlideCommand(r.session)) return reply(ack, { ok: false, limited: true });
    io.to(room.host(r.session.code)).emit('key', p.action);
    reply(ack, { ok: true });
  });

  // Laser: [x, y] between 0 and 1. Sent ~30x per second, so it's checked against the socket's
  // verified identity (set when it joined with its token) instead of resending the PIN each time.
  socket.on('laser', (p) => {
    const now = Date.now();
    if (now - laserWindowStart >= 1000) { laserWindowStart = now; laserCount = 0; }
    if (++laserCount > LASER_MAX_PER_SEC) return;
    if (!Array.isArray(p) || p.length !== 2) return;
    const [x, y] = p;
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) return;
    const s = activeStudentOf(socket);
    if (!s) return;
    // volatile = if the host is slow, drop this point instead of queueing it (keeps latency low)
    io.to(room.host(s.code)).volatile.emit('laser', [Math.round(x * 10000) / 10000, Math.round(y * 10000) / 10000]);
  });

  socket.on('laser:off', () => {
    const s = activeStudentOf(socket);
    if (s) io.to(room.host(s.code)).emit('laser:off');
  });

  // Student gives up their own turn.
  socket.on('student:done', (_p, ack) => {
    const s = activeStudentOf(socket);
    if (!s) return reply(ack, { ok: false });
    store.endTurn(s);
    io.to(room.host(s.code)).emit('laser:off');
    emitState(s);
    reply(ack, { ok: true });
  });

  socket.on('disconnect', () => {
    const { code, studentId, hostCode } = socket.data;
    if (hostCode) {
      const s = store.get(hostCode);
      if (s && roomSize(room.host(hostCode)) === 0) { s.hostOnline = false; s.hostLastSeen = Date.now(); }
    }
    if (code && studentId) {
      const s = store.get(code);
      const st = s && s.students.get(studentId);
      if (st && roomSize(room.user(studentId)) === 0) {
        st.online = false;
        emitState(s);
      }
    }
  });
});

// Delete sessions whose host app has been gone for a while.
setInterval(() => {
  for (const code of store.sweep(HOST_AWAY_LIMIT_MS)) {
    io.to(room.all(code)).emit('session:ended');
    io.in(room.all(code)).socketsLeave(room.all(code));
  }
}, 60_000).unref();

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Classroom Remote relay running on http://localhost:${PORT}`);
    if (PUBLIC_URL) console.log(`Phones join at ${PUBLIC_URL}`);
  });
}

module.exports = { server, io, store, setPublicUrl: (u) => { PUBLIC_URL = String(u || '').replace(/\/+$/, ''); } };
