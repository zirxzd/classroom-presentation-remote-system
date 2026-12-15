// Keeps the phone screen on while you are in a session (Screen Wake Lock API).
// Works in Chrome / Samsung Internet on Android and Safari on iOS 16.4+ (needs HTTPS).
// The browser drops the lock when you switch apps, so we take it again when you come back.

(function () {
  let lock = null;
  let wanted = false;
  const supported = 'wakeLock' in navigator;

  async function acquire() {
    if (!supported || !wanted || lock || document.visibilityState !== 'visible') return;
    try {
      lock = await navigator.wakeLock.request('screen');
      lock.addEventListener('release', () => { lock = null; });
    } catch (_) {
      lock = null; // e.g. battery saver on, or not allowed yet; we try again on the next tap
    }
  }

  document.addEventListener('visibilitychange', acquire);

  window.WakeLock = {
    supported,
    get active() { return !!lock; },
    enable() { wanted = true; acquire(); },
    disable() { wanted = false; if (lock) lock.release(); lock = null; },
    // Call on taps: some browsers only grant the lock right after user interaction.
    poke: acquire,
  };
})();
