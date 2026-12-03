// Fair round-robin scheduler for local snapshot + AI polling across all
// cameras at a site. Replaces per-camera setInterval timers, which suffered
// from two failure modes on multi-channel NVRs:
// 1. Cameras with hasOnvif=true never started polling if the NVR silently
//    stopped emitting per-channel CellMotionDetector events.
// 2. Simultaneous timers raced for personPollMaxConcurrency slots in
//    registration order, starving later NVR channels and letting offline
//    cameras monopolize slots during timeouts.

function shouldAutoPollCamera(camera) {
  if (!camera) return false;
  if (camera.localAiEnabled === false) return false;
  // Cameras explicitly configured to trust ONVIF motion directly only wake
  // the AI poller on an ONVIF event or ONVIF error; every camera in default
  // "local AI" mode (including multi-channel NVR feeds) polls continuously.
  return camera.onvifMotionTrusted !== true;
}

function createPersonPoller({
  pollCamera,
  intervalMs = 5000,
  maxConcurrency = 3,
  maxBackoffMs = 60000,
  now = () => Date.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const entries = new Map(); // cameraId -> { id, nextDueAt, lastStartedAt, running, failures }
  let active = 0;
  let wakeTimer = null;
  let stopped = false;

  function clearWake() {
    if (wakeTimer) {
      clearTimer(wakeTimer);
      wakeTimer = null;
    }
  }

  function scheduleWake() {
    clearWake();
    if (stopped || entries.size === 0 || active >= maxConcurrency) return;
    let earliest = Infinity;
    for (const entry of entries.values()) {
      if (!entry.running && entry.nextDueAt < earliest) earliest = entry.nextDueAt;
    }
    if (!Number.isFinite(earliest)) return;
    const delay = Math.max(0, earliest - now());
    wakeTimer = setTimer(() => {
      wakeTimer = null;
      pump();
    }, delay);
    wakeTimer?.unref?.();
  }

  function pickNextDue(currentTime) {
    let best = null;
    for (const entry of entries.values()) {
      if (entry.running || entry.nextDueAt > currentTime) continue;
      if (
        !best ||
        entry.nextDueAt < best.nextDueAt ||
        (entry.nextDueAt === best.nextDueAt && entry.lastStartedAt < best.lastStartedAt)
      ) {
        best = entry;
      }
    }
    return best;
  }

  function pump() {
    if (stopped || intervalMs <= 0) return;
    const currentTime = now();
    while (active < maxConcurrency) {
      const next = pickNextDue(currentTime);
      if (!next) break;
      next.running = true;
      next.lastStartedAt = currentTime;
      active += 1;
      Promise.resolve()
        .then(() => pollCamera(next.id))
        .then(
          (ok) => {
            if (ok === false) {
              next.failures += 1;
              const backoff = Math.min(maxBackoffMs, intervalMs * 2 ** Math.min(next.failures, 5));
              next.nextDueAt = now() + backoff;
            } else {
              next.failures = 0;
              next.nextDueAt = now() + intervalMs;
            }
          },
          () => {
            next.failures += 1;
            const backoff = Math.min(maxBackoffMs, intervalMs * 2 ** Math.min(next.failures, 5));
            next.nextDueAt = now() + backoff;
          },
        )
        .finally(() => {
          next.running = false;
          active -= 1;
          if (!stopped) pump();
        });
    }
    scheduleWake();
  }

  function enroll(cameraId, { immediate = false } = {}) {
    if (stopped || intervalMs <= 0) return false;
    const existing = entries.get(cameraId);
    if (existing) {
      if (immediate && !existing.running) {
        existing.nextDueAt = Math.min(existing.nextDueAt, now());
        pump();
      }
      return false;
    }
    // Stagger initial enrollment slightly so 14 NVR channels spread cleanly
    // across the first interval instead of hammering the NVR simultaneously.
    const stagger = immediate ? 0 : Math.min(intervalMs, entries.size * 250);
    entries.set(cameraId, {
      id: cameraId,
      nextDueAt: now() + stagger,
      lastStartedAt: 0,
      running: false,
      failures: 0,
    });
    pump();
    return true;
  }

  function remove(cameraId) {
    const existed = entries.delete(cameraId);
    if (existed) scheduleWake();
    return existed;
  }

  function stop() {
    stopped = true;
    clearWake();
    entries.clear();
  }

  return {
    enroll,
    remove,
    has: (cameraId) => entries.has(cameraId),
    size: () => entries.size,
    stop,
  };
}

module.exports = {
  createPersonPoller,
  shouldAutoPollCamera,
};
