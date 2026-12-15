// Session, queue and permission logic.
// No network code in here, so it can be tested on its own (see test/sessions.test.js).

const crypto = require('crypto');

// No 0/O, 1/I/L: easy to read off a projector and type on a phone.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;
const MAX_STUDENTS = 150;
const MAX_NAME_LENGTH = 40;
const SLIDE_COOLDOWN_MS = 350; // at most ~3 slide changes per second per session
const PIN_MAX_FAILS = 5; // wrong PINs allowed before a lockout
const PIN_LOCK_MS = 60_000;

function randomString(alphabet, length) {
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[crypto.randomInt(alphabet.length)];
  return out;
}

const token = () => crypto.randomBytes(24).toString('base64url');

function cleanName(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH);
}

function normalizeCode(raw) {
  return typeof raw === 'string' ? raw.toUpperCase().replace(/[^A-Z0-9]/g, '') : '';
}

class SessionStore {
  constructor({ now = () => Date.now() } = {}) {
    this.sessions = new Map(); // code -> session
    this.now = now;
  }

  // ---------- host ----------

  create() {
    let code;
    do code = randomString(CODE_ALPHABET, CODE_LENGTH);
    while (this.sessions.has(code));
    const session = {
      code,
      hostSecret: token(),
      createdAt: this.now(),
      hostLastSeen: this.now(),
      students: new Map(), // id -> student
      queue: [], // student ids in presenting order (active presenter is NOT in here)
      activeId: null,
      lastSlideAt: 0,
      pinFails: new Map(), // key -> {count, until}
    };
    this.sessions.set(code, session);
    return session;
  }

  get(code) {
    return this.sessions.get(normalizeCode(code)) || null;
  }

  checkHost(code, hostSecret) {
    const s = this.get(code);
    if (!s || typeof hostSecret !== 'string') return null;
    const a = Buffer.from(s.hostSecret);
    const b = Buffer.from(hostSecret);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    s.hostLastSeen = this.now();
    return s;
  }

  end(code) {
    return this.sessions.delete(normalizeCode(code));
  }

  // ---------- students ----------

  join(code, rawName) {
    const s = this.get(code);
    if (!s) return { error: 'That session code does not exist (or the session has ended).' };
    const name = cleanName(rawName);
    if (!name) return { error: 'Please enter your name.' };
    if (s.students.size >= MAX_STUDENTS) return { error: 'This session is full.' };

    const usedPins = new Set([...s.students.values()].map((st) => st.pin));
    let pin;
    do pin = String(crypto.randomInt(10000)).padStart(4, '0');
    while (usedPins.has(pin));

    const student = { id: crypto.randomUUID(), name, pin, token: token(), online: true };
    s.students.set(student.id, student);
    s.queue.push(student.id);
    return { session: s, student };
  }

  // Rejoin after a page reload: the phone still has its saved token.
  resumeWithToken(code, tok) {
    const s = this.get(code);
    if (!s || typeof tok !== 'string') return { error: 'Session not found.' };
    const student = [...s.students.values()].find((st) => st.token === tok);
    if (!student) return { error: 'You are not in this session any more.' };
    return { session: s, student };
  }

  // Rejoin on a new phone/browser: name + PIN. Rate limited per caller (e.g. per IP).
  resumeWithPin(code, rawName, pin, callerKey = 'anon') {
    const s = this.get(code);
    if (!s) return { error: 'Session not found.' };
    const rec = s.pinFails.get(callerKey) || { count: 0, until: 0 };
    if (rec.until > this.now()) return { error: 'Too many wrong PINs. Wait a minute and try again.' };
    if (rec.until) { rec.count = 0; rec.until = 0; } // lockout is over, start counting again

    const name = cleanName(rawName).toLowerCase();
    const student = [...s.students.values()].find((st) => st.pin === String(pin) && st.name.toLowerCase() === name);
    if (!student) {
      rec.count += 1;
      if (rec.count >= PIN_MAX_FAILS) rec.until = this.now() + PIN_LOCK_MS;
      s.pinFails.set(callerKey, rec);
      return { error: 'Name and PIN do not match.' };
    }
    s.pinFails.delete(callerKey);
    student.token = token(); // the old device's token stops working
    return { session: s, student };
  }

  kick(s, id) {
    if (!s.students.has(id)) return false;
    s.students.delete(id);
    s.queue = s.queue.filter((q) => q !== id);
    if (s.activeId === id) s.activeId = null;
    return true;
  }

  // ---------- queue (teacher actions) ----------

  // End the current turn (if any) and hand control to the first person in the queue.
  startNext(s) {
    s.activeId = s.queue.shift() || null;
    return s.activeId;
  }

  // Start a specific student's turn right now.
  startTurn(s, id) {
    if (!s.students.has(id)) return false;
    s.queue = s.queue.filter((q) => q !== id);
    if (s.activeId) s.queue.unshift(s.activeId); // current presenter goes back to the front
    s.activeId = id;
    return true;
  }

  // Teacher takes control back. The presenter goes back to the front of the queue.
  takeControl(s) {
    if (s.activeId) s.queue.unshift(s.activeId);
    s.activeId = null;
  }

  // The presenter is finished: they leave the queue for good, nobody has control.
  endTurn(s) {
    s.activeId = null;
  }

  move(s, id, delta) {
    const i = s.queue.indexOf(id);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= s.queue.length) return false;
    [s.queue[i], s.queue[j]] = [s.queue[j], s.queue[i]];
    return true;
  }

  // Skip = send to the back of the queue.
  skip(s, id) {
    const i = s.queue.indexOf(id);
    if (i < 0) return false;
    s.queue.splice(i, 1);
    s.queue.push(id);
    return true;
  }

  // ---------- commands ----------

  // Checks session + token + PIN + "is it your turn". Returns the student or an error.
  authorizePresenter(code, tok, pin) {
    const s = this.get(code);
    if (!s) return { error: 'Session not found.' };
    const student = s.activeId && s.students.get(s.activeId);
    if (!student || student.token !== tok || student.pin !== String(pin)) return { error: 'It is not your turn.' };
    return { session: s, student };
  }

  // Shared cooldown so spamming Next can't skip 20 slides.
  allowSlideCommand(s) {
    const t = this.now();
    if (t - s.lastSlideAt < SLIDE_COOLDOWN_MS) return false;
    s.lastSlideAt = t;
    return true;
  }

  // ---------- views ----------

  // What everybody may see. Never contains PINs or tokens.
  publicState(s) {
    const view = (id) => {
      const st = s.students.get(id);
      return st && { id: st.id, name: st.name, online: st.online };
    };
    return {
      code: s.code,
      active: s.activeId ? view(s.activeId) : null,
      queue: s.queue.map(view).filter(Boolean),
      count: s.students.size,
    };
  }

  // Sessions whose host has been gone a long time are removed so codes don't live forever.
  sweep(maxHostAwayMs) {
    const removed = [];
    for (const [code, s] of this.sessions) {
      if (!s.hostOnline && this.now() - s.hostLastSeen > maxHostAwayMs) {
        this.sessions.delete(code);
        removed.push(code);
      }
    }
    return removed;
  }
}

module.exports = { SessionStore, normalizeCode, cleanName, SLIDE_COOLDOWN_MS, CODE_ALPHABET };
