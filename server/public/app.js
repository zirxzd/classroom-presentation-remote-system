// Classroom Remote – phone app
// Screens: join -> waiting (#3 in queue) -> remote (your turn) -> message (done / ended / kicked)

(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const VIEWS = ['join', 'rejoin', 'wait', 'remote', 'message'];
  const LASER_SEND_MS = 16; // ~60 updates per second (fresher position = less lag)
  const TRACKPAD_SPEED = 1.2; // dragging the full pad width moves the dot 1.2 screen widths
  const TICK_EVERY_PX = 22; // finger travel between two haptic ticks

  let currentView = null;
  let code = null; // session code
  let me = null; // { id, name, pin, token }
  let lastState = null;

  // ---------- small helpers ----------

  function show(name) {
    if (currentView === name) return;
    VIEWS.forEach((v) => { $('view-' + v).hidden = v !== name; });
    currentView = name;
    window.scrollTo(0, 0);
  }

  const cleanCode = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  const saveKey = (c) => 'cr:session:' + c;
  const loadSaved = (c) => { try { return JSON.parse(localStorage.getItem(saveKey(c))); } catch (_) { return null; } };
  const forget = (c) => { if (c) localStorage.removeItem(saveKey(c)); };
  const clamp01 = (v) => Math.min(1, Math.max(0, v));

  function bindText() {
    document.querySelectorAll('[data-bind="code"]').forEach((el) => { el.textContent = code || ''; });
    document.querySelectorAll('[data-bind="pin"]').forEach((el) => { el.textContent = me ? me.pin : ''; });
  }

  function showMessage(title, body) {
    $('msg-title').textContent = title;
    $('msg-body').textContent = body;
    leaveRemote();
    show('message');
  }

  // ---------- connection ----------

  // Try a direct WebSocket first (lowest delay); fall back to long-polling on networks that block it.
  const socket = io({ transports: ['websocket', 'polling'] });

  function setConn(on) {
    document.querySelectorAll('[data-conn]').forEach((el) => {
      el.textContent = on ? 'Connected' : 'Reconnecting…';
      el.classList.toggle('off', !on);
    });
  }

  socket.on('connect', () => {
    setConn(true);
    const saved = code && loadSaved(code);
    if (saved) resumeWithToken(saved);
  });
  socket.on('disconnect', () => setConn(false));
  socket.on('state', render);
  socket.on('kicked', () => {
    forget(code);
    me = null;
    showMessage('You were removed', 'The teacher removed you from this session.');
  });
  socket.on('session:ended', () => {
    forget(code);
    me = null;
    showMessage('Session ended', 'The teacher ended this session. Thanks for presenting!');
  });

  function resumeWithToken(saved) {
    socket.emit('student:resume', { code, token: saved.token }, (res) => {
      if (res && res.ok) return onJoined(res);
      forget(code);
      me = null;
      $('join-code').value = code || '';
      $('join-error').textContent = (res && res.error) || '';
      show('join');
    });
  }

  function onJoined(res) {
    code = res.code;
    me = res.you;
    localStorage.setItem(saveKey(code), JSON.stringify(me));
    localStorage.setItem('cr:last', code);
    history.replaceState(null, '', '/?code=' + encodeURIComponent(code));
    bindText();
    WakeLock.enable();
    render(res.state);
  }

  // ---------- join / rejoin forms ----------

  $('join-code').addEventListener('input', (e) => { e.target.value = cleanCode(e.target.value); $('code-hint').hidden = true; });
  $('rejoin-code').addEventListener('input', (e) => { e.target.value = cleanCode(e.target.value); });
  $('rejoin-pin').addEventListener('input', (e) => { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 4); });

  $('join-form').addEventListener('submit', (e) => {
    e.preventDefault();
    Haptics.tap();
    WakeLock.enable(); // must start from a tap on some phones
    const btn = e.target.querySelector('button[type=submit]');
    btn.disabled = true;
    $('join-error').textContent = '';
    socket.emit('student:join', { code: $('join-code').value, name: $('join-name').value }, (res) => {
      btn.disabled = false;
      if (res && res.ok) onJoined(res);
      else $('join-error').textContent = (res && res.error) || 'Could not join. Check your connection.';
    });
  });

  $('show-rejoin').addEventListener('click', () => {
    $('rejoin-code').value = $('join-code').value;
    $('rejoin-name').value = $('join-name').value;
    show('rejoin');
  });
  $('back-to-join').addEventListener('click', () => show('join'));

  $('rejoin-form').addEventListener('submit', (e) => {
    e.preventDefault();
    Haptics.tap();
    WakeLock.enable();
    $('rejoin-error').textContent = '';
    const c = $('rejoin-code').value;
    socket.emit('student:resume', { code: c, name: $('rejoin-name').value, pin: $('rejoin-pin').value }, (res) => {
      if (res && res.ok) onJoined(res);
      else $('rejoin-error').textContent = (res && res.error) || 'Could not rejoin.';
    });
  });

  $('msg-btn').addEventListener('click', () => {
    code = null;
    history.replaceState(null, '', '/');
    $('join-code').value = '';
    show('join');
  });

  // ---------- rendering the queue ----------

  function render(state) {
    if (!state || !me) return;
    lastState = state;
    const iAmActive = state.active && state.active.id === me.id;
    if (iAmActive) {
      enterRemote();
      return;
    }
    leaveRemote();

    const idx = state.queue.findIndex((q) => q.id === me.id);
    if (idx < 0) {
      showMessage('Thanks, ' + me.name + '!', "Your turn is over. You can close this page.");
      return;
    }

    const ahead = idx + (state.active ? 1 : 0);
    $('wait-pos').textContent = '#' + (ahead + 1);
    $('wait-label').textContent = "You're up";
    $('wait-sub').textContent =
      ahead === 0 ? "You're next – the teacher will start your turn"
        : ahead === 1 ? '1 presenter before you'
          : ahead + ' presenters before you';
    renderQueueList(state, idx);
    show('wait');
  }

  function renderQueueList(state, myIdx) {
    const list = $('wait-queue');
    list.replaceChildren();
    const rows = [];
    let n = 1;
    if (state.active) rows.push({ n: n++, name: state.active.name, live: true });
    state.queue.forEach((q, i) => rows.push({ n: n++, name: q.name, me: i === myIdx, next: i === 0 && !!state.active }));

    // Show the first 4 rows, plus your own row if you're further down.
    const myRow = rows.find((r) => r.me);
    let visible = rows.slice(0, 4);
    if (myRow && !visible.includes(myRow)) visible = rows.slice(0, 3).concat({ gap: true }, myRow);

    for (const r of visible) {
      const li = document.createElement('li');
      if (r.gap) {
        li.className = 'more';
        li.textContent = '…';
      } else {
        if (r.me) li.className = 'me';
        const num = document.createElement('span');
        num.className = 'n';
        num.textContent = r.n;
        const nm = document.createElement('span');
        nm.className = 'nm';
        nm.textContent = r.me ? r.name + ' (you)' : r.name; // textContent: names can't inject HTML
        li.append(num, nm);
        if (r.live) {
          const b = document.createElement('span');
          b.className = 'badge-live';
          b.textContent = 'PRESENTING';
          li.append(b);
        } else if (r.next) {
          const t = document.createElement('span');
          t.className = 'tag';
          t.textContent = 'Next';
          li.append(t);
        }
      }
      list.append(li);
    }
  }

  // ---------- remote (your turn) ----------

  let blackOn = false;
  let statusTimer = null;

  function enterRemote() {
    if (currentView === 'remote') return;
    blackOn = false;
    updateBlackButton();
    setStatus('');
    show('remote');
    WakeLock.enable();
    Haptics.turnStart();
    const view = $('view-remote');
    view.classList.remove('turn-flash');
    void view.offsetWidth; // restart the animation
    view.classList.add('turn-flash');
  }

  function leaveRemote() {
    if (currentView !== 'remote') return;
    endDrag();
  }

  function setStatus(text, warn) {
    const el = $('remote-status');
    el.textContent = text;
    el.classList.toggle('warn', !!warn);
    clearTimeout(statusTimer);
    if (text) statusTimer = setTimeout(() => { el.textContent = ''; }, 1800);
  }

  const SENT_LABEL = { next: 'Next slide', prev: 'Previous slide', black: 'Black screen' };

  function sendSlide(action) {
    if (!me) return;
    Haptics.tap();
    WakeLock.poke();
    socket.emit('cmd:slide', { token: me.token, pin: me.pin, action }, (res) => {
      if (res && res.ok) {
        if (action === 'black') { blackOn = !blackOn; updateBlackButton(); }
        setStatus('Sent: ' + SENT_LABEL[action]);
      } else if (res && res.limited) {
        Haptics.warn();
        setStatus('Too fast – wait a moment', true);
      } else {
        Haptics.warn();
        setStatus((res && res.error) || 'Not sent – check your connection', true);
      }
    });
  }

  function updateBlackButton() {
    $('btn-black').setAttribute('aria-pressed', String(blackOn));
    $('black-label').textContent = blackOn ? 'Show slides again' : 'Black screen';
  }

  $('btn-next').addEventListener('click', () => sendSlide('next'));
  $('btn-prev').addEventListener('click', () => sendSlide('prev'));
  $('btn-black').addEventListener('click', () => sendSlide('black'));

  $('btn-done').addEventListener('click', () => {
    if (!confirm('End your turn? The next presenter will be up.')) return;
    socket.emit('student:done', {}, () => {});
  });

  function updateHapticsButton() {
    const on = Haptics.enabled;
    $('btn-haptics').setAttribute('aria-pressed', String(on));
    $('btn-haptics').textContent = on ? 'Vibration on' : 'Vibration off';
  }
  $('btn-haptics').addEventListener('click', () => {
    Haptics.setEnabled(!Haptics.enabled);
    updateHapticsButton();
    Haptics.tap();
  });
  updateHapticsButton();

  // ---------- laser touchpad ----------
  // Trackpad mode (default): like a laptop touchpad. The dot stays where you left it and moves
  //   relative to your finger, so it never jumps when you put your finger down.
  // Direct mode: where you touch the pad = where the dot is on the big screen.

  const pad = $('pad');
  const touch = $('pad-touch');
  const miniDot = $('minimap-dot');
  let mode = localStorage.getItem('cr:laser-mode') === 'absolute' ? 'absolute' : 'trackpad';
  const pos = { x: 0.5, y: 0.5 };
  let pointerId = null;
  let lastPt = null;
  let travel = 0;
  let atEdge = false;
  let lastSent = 0;
  let sendTimer = null;

  function setMode(m) {
    mode = m;
    localStorage.setItem('cr:laser-mode', m);
    pad.querySelectorAll('[data-mode]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === m)));
  }
  pad.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => { Haptics.tap(); setMode(b.dataset.mode); }));
  setMode(mode);

  function setFromPoint(ev) {
    const r = touch.getBoundingClientRect();
    pos.x = clamp01((ev.clientX - r.left) / r.width);
    pos.y = clamp01((ev.clientY - r.top) / r.height);
  }

  function updateMiniMap() {
    miniDot.style.left = pos.x * 100 + '%';
    miniDot.style.top = pos.y * 100 + '%';
  }

  function step(ev) {
    const r = touch.getBoundingClientRect();
    const dx = ev.clientX - lastPt.x;
    const dy = ev.clientY - lastPt.y;
    lastPt = { x: ev.clientX, y: ev.clientY };

    if (mode === 'absolute') {
      setFromPoint(ev);
    } else {
      // The big screen is 16:9, so the same finger distance should move the dot the same
      // number of pixels up/down as left/right.
      pos.x = clamp01(pos.x + (dx / r.width) * TRACKPAD_SPEED);
      pos.y = clamp01(pos.y + (dy / r.width) * TRACKPAD_SPEED * (16 / 9));
    }

    // Haptic "detents": a tiny tick every ~22px of finger travel (Android).
    travel += Math.hypot(dx, dy);
    if (travel >= TICK_EVERY_PX) { travel = 0; Haptics.tick(); }

    const edge = pos.x <= 0 || pos.x >= 1 || pos.y <= 0 || pos.y >= 1;
    if (edge && !atEdge) Haptics.bump();
    atEdge = edge;
  }

  // Send at most every 16 ms, always the newest position (never a backlog).
  function scheduleSend() {
    const wait = LASER_SEND_MS - (performance.now() - lastSent);
    if (wait <= 0) flushSend();
    else if (!sendTimer) sendTimer = setTimeout(flushSend, wait);
  }
  function flushSend() {
    sendTimer = null;
    if (pointerId === null) return;
    lastSent = performance.now();
    socket.volatile.emit('laser', [Math.round(pos.x * 10000) / 10000, Math.round(pos.y * 10000) / 10000]);
  }

  touch.addEventListener('pointerdown', (e) => {
    if (pointerId !== null) return; // ignore a second finger
    e.preventDefault();
    pointerId = e.pointerId;
    try { touch.setPointerCapture(e.pointerId); } catch (_) { /* not supported */ }
    lastPt = { x: e.clientX, y: e.clientY };
    travel = 0;
    if (mode === 'absolute') setFromPoint(e);
    pad.classList.add('active');
    Haptics.tick();
    WakeLock.poke();
    updateMiniMap();
    scheduleSend();
  });

  touch.addEventListener('pointermove', (e) => {
    if (e.pointerId !== pointerId) return;
    // Coalesced events = every touch sample since the last frame (smoother on 120Hz screens).
    const events = (e.getCoalescedEvents && e.getCoalescedEvents()) || [];
    (events.length ? events : [e]).forEach(step);
    updateMiniMap();
    scheduleSend();
  });

  function endDrag(e) {
    if (pointerId === null || (e && e.pointerId !== pointerId)) return;
    pointerId = null;
    clearTimeout(sendTimer);
    sendTimer = null;
    pad.classList.remove('active');
    socket.emit('laser:off');
  }
  touch.addEventListener('pointerup', endDrag);
  touch.addEventListener('pointercancel', endDrag);
  touch.addEventListener('lostpointercapture', endDrag);

  // ---------- iPhone haptics on buttons ----------
  ['btn-next', 'btn-prev', 'btn-black', 'btn-haptics'].forEach((id) => Haptics.attach($(id)));
  pad.querySelectorAll('[data-mode]').forEach((b) => Haptics.attach(b));
  // Not on form submit buttons: a <label> inside a submit button takes over the tap and the
  // form would never submit on iPhone.

  // ---------- start ----------

  const params = new URLSearchParams(location.search);
  code = cleanCode(params.get('code')) || null;
  if (!code) {
    const last = localStorage.getItem('cr:last');
    if (last && loadSaved(last)) code = last; // page opened without a code: go back to your last session
  }
  if (code) {
    $('join-code').value = code;
    $('code-hint').hidden = false;
  }
  if (!code || !loadSaved(code)) {
    show('join');
    if (code) $('join-name').focus();
  }
  // If we have saved details for this code, the 'connect' handler resumes automatically.
  // If the server can't be reached, don't leave a blank page.
  setTimeout(() => {
    if (!currentView) {
      $('join-error').textContent = 'Cannot reach the server. Check your internet connection.';
      show('join');
    }
  }, 5000);
})();
