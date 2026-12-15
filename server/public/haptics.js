// Haptics: silent vibration feedback, never sound.
//
// Android (Samsung, Pixel, ...): the Vibration API (navigator.vibrate) lets us make tiny
//   "ticks" while you drag the laser, plus buzzes for buttons and when your turn starts.
// iPhone (iOS 18+): Safari has no Vibration API. The one thing that makes a website vibrate is
//   tapping an <input type="checkbox" switch>. So we lay an invisible label + switch over each
//   button: your real tap toggles the hidden switch and iOS plays its system haptic.
//   iOS only allows this on a real tap, so there are no ticks *while dragging* on iPhone.
//   Technique from the open-source ios-haptics package by tijnjh (MIT licence).

(function () {
  const isIOS =
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const canVibrate = !isIOS && typeof navigator.vibrate === 'function';

  let enabled = localStorage.getItem('cr:haptics') !== 'off';
  let lastTick = 0;
  const iosLabels = [];

  function vibrate(pattern) {
    if (!enabled || !canVibrate) return;
    try { navigator.vibrate(pattern); } catch (_) { /* some browsers throw before the first tap */ }
  }

  // iPhone: put an invisible switch over `el` so a real tap on it gives a haptic click.
  function attach(el) {
    if (!isIOS || !el || el.querySelector(':scope > [data-haptic]')) return;
    const label = document.createElement('label');
    label.dataset.haptic = '';
    label.setAttribute('aria-hidden', 'true');
    Object.assign(label.style, { position: 'absolute', inset: '0', borderRadius: 'inherit', touchAction: 'manipulation' });
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.setAttribute('switch', '');
    input.tabIndex = -1;
    Object.assign(input.style, { position: 'absolute', width: '1px', height: '1px', margin: '0', visibility: 'hidden' });
    input.addEventListener('click', (e) => e.stopPropagation()); // only the button should "see" the tap
    label.append(input);
    if (getComputedStyle(el).position === 'static') el.style.position = 'relative';
    el.append(label);
    label.hidden = !enabled;
    iosLabels.push(label);
  }

  window.Haptics = {
    isIOS,
    // true when we can vibrate during a drag (Android). False on iPhone.
    supportsDragTicks: canVibrate,
    get enabled() { return enabled; },
    setEnabled(on) {
      enabled = !!on;
      localStorage.setItem('cr:haptics', enabled ? 'on' : 'off');
      iosLabels.forEach((l) => { l.hidden = !enabled; });
    },
    attach,
    // Button press. (On iPhone the attached switch already did the haptic.)
    tap() { vibrate(15); },
    // A tiny detent while the laser moves, like a scroll wheel clicking. Capped at ~30 per second.
    tick() {
      const now = performance.now();
      if (now - lastTick < 32) return;
      lastTick = now;
      vibrate(7);
    },
    // Laser hit the edge of the screen.
    bump() { vibrate(22); },
    // "Not now" – e.g. pressing Next too fast.
    warn() { vibrate([18, 60, 18]); },
    // Your turn just started.
    turnStart() { vibrate([90, 70, 90, 70, 180]); },
  };
})();
