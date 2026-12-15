// End-to-end: a fake host app and fake phones talk to the real server over Socket.IO.
const test = require('node:test');
const assert = require('node:assert');
const { io: connect } = require('socket.io-client');
const { server } = require('../index');

let url;
const sockets = [];
const client = () => {
  const s = connect(url, { transports: ['websocket'], forceNew: true });
  sockets.push(s);
  return s;
};
const ask = (s, ev, data) => new Promise((r) => s.emit(ev, data, r));
const next = (s, ev, ms = 1000) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout waiting for ' + ev)), ms);
    s.once(ev, (d) => { clearTimeout(t); resolve(d); });
  });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test.before(() => new Promise((r) => server.listen(0, () => { url = `http://localhost:${server.address().port}`; r(); })));
test.after(() => { sockets.forEach((s) => s.close()); server.close(); });

test('full flow: create, join, turn, commands, laser, rate limit, kick, end', async () => {
  const host = client();
  const created = await ask(host, 'host:create', {});
  assert.ok(created.ok);
  assert.match(created.joinUrl, new RegExp(`/j/${created.code}$`));
  const { code, hostSecret } = created;

  const phoneA = client();
  const phoneB = client();
  const a = await ask(phoneA, 'student:join', { code, name: 'Aisha' });
  const b = await ask(phoneB, 'student:join', { code, name: 'Omar' });
  assert.ok(a.ok && b.ok);
  assert.strictEqual(a.state.queue.length, 1);

  // A student cannot do teacher things.
  const fake = await ask(phoneA, 'host:action', { code, hostSecret: 'guess', type: 'startNext' });
  assert.strictEqual(fake.ok, false);

  // Nobody's turn yet: commands are refused.
  const early = await ask(phoneA, 'cmd:slide', { token: a.you.token, pin: a.you.pin, action: 'next' });
  assert.strictEqual(early.ok, false);

  // Teacher starts the queue: Aisha is presenting.
  const stateP = next(phoneB, 'state');
  await ask(host, 'host:action', { code, hostSecret, type: 'startNext' });
  const st = await stateP;
  assert.strictEqual(st.active.name, 'Aisha');

  // Aisha presses Next -> host receives the key.
  const keyP = next(host, 'key');
  const ok = await ask(phoneA, 'cmd:slide', { token: a.you.token, pin: a.you.pin, action: 'next' });
  assert.ok(ok.ok);
  assert.strictEqual(await keyP, 'next');

  // Spamming is rate limited.
  const spam = await ask(phoneA, 'cmd:slide', { token: a.you.token, pin: a.you.pin, action: 'next' });
  assert.strictEqual(spam.limited, true);

  // Omar (not his turn) and a wrong PIN are refused.
  await sleep(400);
  assert.strictEqual((await ask(phoneB, 'cmd:slide', { token: b.you.token, pin: b.you.pin, action: 'next' })).ok, false);
  assert.strictEqual((await ask(phoneA, 'cmd:slide', { token: a.you.token, pin: 'xxxx', action: 'next' })).ok, false);

  // Laser from the presenter reaches the host; laser from Omar does not.
  const laserP = next(host, 'laser');
  phoneA.emit('laser', [0.25, 0.75]);
  assert.deepStrictEqual(await laserP, [0.25, 0.75]);
  let leaked = false;
  const spy = () => { leaked = true; };
  host.on('laser', spy);
  phoneB.emit('laser', [0.9, 0.9]);
  phoneA.emit('laser', [2, 2]); // out of range: dropped
  await sleep(150);
  host.off('laser', spy);
  assert.strictEqual(leaked, false);

  // Reload: Aisha's phone reconnects with its saved token.
  const phoneA2 = client();
  const resumed = await ask(phoneA2, 'student:resume', { code, token: a.you.token });
  assert.ok(resumed.ok);
  assert.strictEqual(resumed.you.pin, a.you.pin);

  // Kick Omar: his phone is told.
  const kickedP = next(phoneB, 'kicked');
  await ask(host, 'host:action', { code, hostSecret, type: 'kick', id: b.you.id });
  await kickedP;

  // End session: phones are told and the code no longer works.
  const endedP = next(phoneA, 'session:ended');
  await ask(host, 'host:action', { code, hostSecret, type: 'endSession' });
  await endedP;
  const late = await ask(client(), 'student:join', { code, name: 'Late' });
  assert.strictEqual(late.ok, false);
});
