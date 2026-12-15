const test = require('node:test');
const assert = require('node:assert');
const { SessionStore, CODE_ALPHABET } = require('../sessions');

function setup() {
  let t = 1_000_000;
  const store = new SessionStore({ now: () => t });
  const s = store.create();
  return { store, s, advance: (ms) => { t += ms; } };
}

test('session codes are 6 easy-to-read characters', () => {
  const { s } = setup();
  assert.match(s.code, /^[A-Z0-9]{6}$/);
  for (const ch of s.code) assert.ok(CODE_ALPHABET.includes(ch));
});

test('joining gives a unique 4-digit PIN and a queue spot', () => {
  const { store, s } = setup();
  const a = store.join(s.code, 'Aisha').student;
  const b = store.join(s.code.toLowerCase(), '  Omar  ').student; // code is case-insensitive, name trimmed
  assert.match(a.pin, /^\d{4}$/);
  assert.notStrictEqual(a.pin, b.pin);
  assert.strictEqual(b.name, 'Omar');
  assert.deepStrictEqual(s.queue, [a.id, b.id]);
});

test('bad joins are refused', () => {
  const { store, s } = setup();
  assert.ok(store.join('NOPE00', 'X').error);
  assert.ok(store.join(s.code, '   ').error);
});

test('public state never leaks PINs or tokens', () => {
  const { store, s } = setup();
  store.join(s.code, 'Aisha');
  const json = JSON.stringify(store.publicState(s));
  assert.ok(!json.includes('pin') && !json.includes('token'));
});

test('only the active presenter with the right token AND PIN is authorized', () => {
  const { store, s } = setup();
  const a = store.join(s.code, 'Aisha').student;
  const b = store.join(s.code, 'Omar').student;
  assert.ok(store.authorizePresenter(s.code, a.token, a.pin).error, 'nobody active yet');
  store.startNext(s);
  assert.ok(!store.authorizePresenter(s.code, a.token, a.pin).error);
  assert.ok(store.authorizePresenter(s.code, a.token, '0000' === a.pin ? '1111' : '0000').error, 'wrong PIN');
  assert.ok(store.authorizePresenter(s.code, b.token, b.pin).error, 'not their turn');
});

test('slide commands are rate limited', () => {
  const { store, s, advance } = setup();
  assert.ok(store.allowSlideCommand(s));
  assert.ok(!store.allowSlideCommand(s));
  advance(100);
  assert.ok(!store.allowSlideCommand(s));
  advance(300);
  assert.ok(store.allowSlideCommand(s));
});

test('queue: next, take control, reorder, skip, kick', () => {
  const { store, s } = setup();
  const [a, b, c] = ['A', 'B', 'C'].map((n) => store.join(s.code, n).student);
  store.startNext(s);
  assert.strictEqual(s.activeId, a.id);
  store.takeControl(s); // A goes back to the front
  assert.strictEqual(s.activeId, null);
  assert.deepStrictEqual(s.queue, [a.id, b.id, c.id]);
  store.move(s, c.id, -1);
  assert.deepStrictEqual(s.queue, [a.id, c.id, b.id]);
  store.skip(s, a.id);
  assert.deepStrictEqual(s.queue, [c.id, b.id, a.id]);
  store.startTurn(s, b.id);
  assert.strictEqual(s.activeId, b.id);
  store.kick(s, b.id);
  assert.strictEqual(s.activeId, null);
  assert.deepStrictEqual(s.queue, [c.id, a.id]);
});

test('rejoin with name + PIN gives a new token; wrong PINs lock out', () => {
  const { store, s, advance } = setup();
  const a = store.join(s.code, 'Aisha').student;
  const oldToken = a.token;
  const r = store.resumeWithPin(s.code, 'aisha', a.pin, 'ip1');
  assert.ok(r.student && r.student.token !== oldToken);
  const wrong = a.pin === '0000' ? '1111' : '0000';
  for (let i = 0; i < 5; i++) assert.ok(store.resumeWithPin(s.code, 'Aisha', wrong, 'ip2').error);
  assert.match(store.resumeWithPin(s.code, 'Aisha', a.pin, 'ip2').error, /Too many/);
  advance(61_000);
  assert.ok(store.resumeWithPin(s.code, 'Aisha', a.pin, 'ip2').student);
});

test('ended sessions are gone; abandoned sessions are swept', () => {
  const { store, s, advance } = setup();
  store.end(s.code);
  assert.strictEqual(store.get(s.code), null);
  const s2 = store.create();
  s2.hostOnline = false;
  advance(16 * 60_000);
  assert.deepStrictEqual(store.sweep(15 * 60_000), [s2.code]);
});
