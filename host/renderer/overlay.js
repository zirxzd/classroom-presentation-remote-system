// Draws the laser dot. Updates arrive ~60 times a second over the network, with uneven timing.
// Drawing the dot exactly at each update would look jittery, so instead we redraw every frame
// (60+ fps) and glide the dot part of the way toward the newest position each frame.

(function () {
  const dot = document.getElementById('dot');
  const FOLLOW = 0.75; // share of the remaining distance covered per 60fps frame (higher = snappier, still smooth)
  const STALE_MS = 1500; // hide the dot if no update arrives for this long

  let target = null; // where the phone says the dot is (pixels)
  let cur = null; // where we draw it now
  let showing = false;
  let opacity = 0;
  let lastUpdate = 0;
  let lastFrame = performance.now();

  overlay.on('laser', ([x, y]) => {
    target = { x: x * window.innerWidth, y: y * window.innerHeight };
    if (!cur || opacity < 0.05) cur = { ...target }; // reappearing: start at the new spot, don't glide across
    showing = true;
    lastUpdate = performance.now();
  });
  overlay.on('laser:off', () => { showing = false; });

  function frame(now) {
    const dt = Math.min(64, now - lastFrame);
    lastFrame = now;
    if (showing && now - lastUpdate > STALE_MS) showing = false;

    if (target && cur) {
      // Frame-rate independent smoothing: same feel at 60Hz and 144Hz.
      const k = 1 - Math.pow(1 - FOLLOW, dt / 16.67);
      cur.x += (target.x - cur.x) * k;
      cur.y += (target.y - cur.y) * k;
      dot.style.transform = `translate3d(${cur.x}px, ${cur.y}px, 0)`;
    }
    // Quick fade in, softer fade out.
    const goal = showing ? 1 : 0;
    opacity += (goal - opacity) * (showing ? 0.5 : 0.15);
    if (Math.abs(goal - opacity) < 0.01) opacity = goal;
    dot.style.opacity = opacity.toFixed(3);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  // ----- small "Now / Next" panel and join code in the corners -----
  let showQueue = true;
  let state = null;
  let code = null;

  function renderChips() {
    const q = document.getElementById('queue');
    const j = document.getElementById('join');
    j.hidden = !code;
    j.textContent = code ? 'Join: ' + code : '';
    const now = state && state.active ? state.active.name : null;
    const next = state && state.queue.length ? state.queue[0].name : null;
    q.hidden = !showQueue || !code || (!now && !next);
    document.getElementById('q-now').textContent = now || '—';
    document.getElementById('q-next').textContent = next || '—';
  }

  overlay.on('settings', (s) => { showQueue = !!s.showQueue; renderChips(); });
  overlay.on('session', (s) => { code = s ? s.code : null; if (!s) state = null; renderChips(); });
  overlay.on('state', (s) => { state = s; renderChips(); });
})();
