// Teacher's control window.
(function () {
  const $ = (id) => document.getElementById(id);
  let state = null;
  let busy = false;
  let defaultServer = '';

  const ICON_UP = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true"><path d="M6 15l6-6 6 6"/></svg>';
  const ICON_DOWN = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
  const initials = (name) => name.split(' ').filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');

  // ---------- setup ----------

  host.getConfig().then((cfg) => {
    defaultServer = cfg.defaultServer;
    $('server-url').value = cfg.serverUrl || cfg.defaultServer;
    $('advanced').open = cfg.serverUrl && cfg.serverUrl !== cfg.defaultServer;
    host.wakeServer(); // wake the free server early so Start session is quick
    $('show-queue').checked = cfg.showQueue !== false;
    if (!cfg.keysSupported) $('st-target').textContent = 'test mode (not Windows)';
  });

  async function loadDisplays() {
    const list = await host.listDisplays();
    const sel = $('display-select');
    sel.replaceChildren(...list.map((d) => {
      const o = document.createElement('option');
      o.value = d.id;
      o.textContent = d.label;
      o.selected = d.selected;
      return o;
    }));
  }
  loadDisplays();
  $('display-select').addEventListener('change', (e) => host.setDisplay(e.target.value));
  $('display-select').addEventListener('focus', loadDisplays);
  $('btn-test').addEventListener('click', () => host.testLaser());

  $('btn-start').addEventListener('click', async () => {
    $('setup-error').textContent = '';
    $('btn-start').disabled = true;
    $('btn-start').textContent = 'Connecting…';
    const res = await host.startSession($('server-url').value);
    $('btn-start').disabled = false;
    $('btn-start').textContent = 'Start session';
    $('setup-progress').textContent = '';
    if (!res.ok) { $('setup-error').textContent = res.error; return; }
    $('qr').src = res.qr;
    $('code').textContent = res.code;
    $('join-url').textContent = res.joinUrl.replace(/^https?:\/\//, '');
    $('setup').hidden = true;
    $('session').hidden = false;
    render(res.state);
  });
  $('server-url').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btn-start').click(); });

  $('btn-end').addEventListener('click', async () => {
    if (!confirm('End the session? Everyone is disconnected and the code stops working.')) return;
    await host.endSession();
    showSetup();
  });

  function showSetup() {
    state = null;
    $('session').hidden = true;
    $('setup').hidden = false;
  }

  $('show-queue').addEventListener('change', (e) => host.setShowQueue(e.target.checked));

  // ---------- teacher actions ----------

  async function act(type, id) {
    if (busy) return;
    busy = true;
    try { await host.action(type, id); } finally { busy = false; }
  }

  $('btn-take').addEventListener('click', () => act('takeControl'));
  // "Start next presenter" / "End turn · start next" / "End turn" (when nobody is left in the queue)
  $('btn-next-presenter').addEventListener('click', (e) => act(e.currentTarget.dataset.mode === 'end' ? 'endTurn' : 'startNext'));

  // One click handler for all the row buttons (event delegation).
  $('queue').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const { act: type, id, name } = btn.dataset;
    if (type === 'kick' && !confirm(`Remove ${name} from the session?`)) return;
    act(type, id);
  });

  // ---------- rendering ----------

  function render(s) {
    if (!s) return;
    state = s;
    $('count').textContent = `· ${s.count} student${s.count === 1 ? '' : 's'}`;

    const card = $('now-card');
    const active = s.active;
    card.classList.toggle('live', !!active);
    $('now-avatar').textContent = active ? initials(active.name) : '–';
    $('now-caps').textContent = active ? 'Now presenting' : 'Nobody presenting · you have control';
    $('now-caps').classList.toggle('red', !!active);
    $('now-name').textContent = active ? active.name : (s.queue[0] ? `Next up: ${s.queue[0].name}` : 'Waiting for students');
    $('btn-take').hidden = !active;
    $('btn-next-presenter').textContent = active ? (s.queue.length ? 'End turn · start next' : 'End turn') : 'Start next presenter';
    $('btn-next-presenter').disabled = !active && !s.queue.length;
    // With a presenter and an empty queue, the button just ends the turn.
    $('btn-next-presenter').dataset.mode = active && !s.queue.length ? 'end' : 'next';

    const list = $('queue');
    list.replaceChildren(...s.queue.map((q, i) => row(q, i, s)));
    list.hidden = !s.queue.length;
    $('queue-empty').hidden = !!s.queue.length;
  }

  function row(q, i, s) {
    const li = document.createElement('li');
    const n = document.createElement('span');
    n.className = 'n';
    n.textContent = String(i + (s.active ? 2 : 1));
    const nm = document.createElement('span');
    nm.className = 'nm';
    nm.textContent = q.name; // textContent: a name can never inject HTML
    if (i === 0) {
      const tag = document.createElement('span');
      tag.className = 'tag';
      tag.textContent = 'NEXT';
      nm.append(tag);
    }
    const st = document.createElement('span');
    st.className = 'st' + (q.online ? '' : ' off');
    st.textContent = q.online ? 'Online' : 'Offline';

    const mk = (act, label, cls, html) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = cls;
      b.dataset.act = act;
      b.dataset.id = q.id;
      b.dataset.name = q.name;
      if (html) { b.innerHTML = html; b.setAttribute('aria-label', label); } // html = our own fixed SVG icons only
      else b.textContent = label;
      return b;
    };
    const up = mk('moveUp', 'Move up', 'icon-btn', ICON_UP);
    up.disabled = i === 0;
    const down = mk('moveDown', 'Move down', 'icon-btn', ICON_DOWN);
    down.disabled = i === s.queue.length - 1;

    li.append(n, nm, st, mk('startTurn', 'Start now', 'text-btn start'), up, down, mk('skip', 'Skip', 'text-btn'), mk('kick', 'Kick', 'text-btn kick'));
    return li;
  }

  // ---------- events from the main process ----------

  host.on('state', render);
  host.on('progress', (msg) => { $('setup-progress').textContent = msg; });
  const SERVER_TEXT = { waking: 'Server: waking up… (free server, can take up to a minute)', ready: 'Server: ready ✓', unreachable: 'Server: not reachable. Check the internet connection.' };
  host.on('server', ({ state: st }) => {
    const el = $('server-status');
    el.textContent = SERVER_TEXT[st] || '';
    el.classList.toggle('ok', st === 'ready');
    el.classList.toggle('bad', st === 'unreachable');
  });
  $('btn-reset-server').addEventListener('click', () => { $('server-url').value = defaultServer; });
  host.on('session', (s) => { if (!s) { alert('The session ended on the server.'); showSetup(); } });
  host.on('conn', ({ connected, error }) => {
    const el = $('st-conn');
    el.classList.toggle('off', !connected);
    el.textContent = connected ? 'Server connected' : (error ? 'Server unreachable' : 'Reconnecting…');
  });
  host.on('keys:target', (title) => { $('st-target').textContent = title; });
  host.on('keys:status', (s) => { if (!s.ok) $('st-target').textContent = s.message; });
  host.on('keys:warn', (msg) => { $('last-key').textContent = '⚠ ' + msg; });
  const KEY_NAMES = { next: 'Next →', prev: '← Previous', black: 'Black screen (B)' };
  host.on('keys:sent', (k) => {
    const who = state && state.active ? ` from ${state.active.name}` : '';
    $('last-key').textContent = `Last command: ${KEY_NAMES[k] || k}${who} · ${new Date().toLocaleTimeString()}`;
  });
})();
