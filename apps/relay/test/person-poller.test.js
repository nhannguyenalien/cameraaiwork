const test = require("node:test");
const assert = require("node:assert/strict");
const { createPersonPoller, shouldAutoPollCamera } = require("../src/person-poller");

test("shouldAutoPollCamera enables polling for default local-AI cameras including multi-channel NVRs", () => {
  assert.equal(shouldAutoPollCamera({ id: "nvr-ch2", hasOnvif: true, localAiEnabled: true, onvifMotionTrusted: false }), true);
  assert.equal(shouldAutoPollCamera({ id: "legacy" }), true);
  assert.equal(shouldAutoPollCamera({ id: "rtsp-only", hasOnvif: false, localAiEnabled: true }), true);
  assert.equal(shouldAutoPollCamera({ id: "disabled", localAiEnabled: false }), false);
  assert.equal(shouldAutoPollCamera({ id: "trusted", localAiEnabled: true, onvifMotionTrusted: true }), false);
});

test("polls all enrolled cameras fairly under a low concurrency cap without starvation", async () => {
  const counts = new Map();
  let inFlight = 0;
  let peakInFlight = 0;
  const poller = createPersonPoller({
    intervalMs: 15,
    maxConcurrency: 2,
    pollCamera: async (cameraId) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      counts.set(cameraId, (counts.get(cameraId) || 0) + 1);
      await new Promise((r) => setTimeout(r, 8));
      inFlight -= 1;
      return true;
    },
  });

  const ids = Array.from({ length: 8 }, (_, i) => `cam-${i + 1}`);
  ids.forEach((id) => poller.enroll(id, { immediate: true }));

  await new Promise((r) => setTimeout(r, 140));
  poller.stop();

  assert.ok(peakInFlight <= 2, `peak concurrency ${peakInFlight} exceeded cap 2`);
  for (const id of ids) {
    assert.ok((counts.get(id) || 0) >= 1, `camera ${id} was starved (0 polls)`);
  }
});

test("backs off offline cameras while healthy cameras continue polling normally", async () => {
  const counts = { healthy: 0, offline: 0 };
  const poller = createPersonPoller({
    intervalMs: 15,
    maxConcurrency: 2,
    maxBackoffMs: 200,
    pollCamera: async (cameraId) => {
      counts[cameraId] += 1;
      return cameraId === "healthy";
    },
  });

  poller.enroll("healthy", { immediate: true });
  poller.enroll("offline", { immediate: true });

  await new Promise((r) => setTimeout(r, 140));
  poller.stop();

  assert.ok(counts.healthy >= 4, `expected healthy camera to poll repeatedly, got ${counts.healthy}`);
  assert.ok(counts.offline < counts.healthy, `expected offline camera (${counts.offline}) to back off below healthy (${counts.healthy})`);
});

test("supports removing a camera cleanly", async () => {
  const seen = [];
  const poller = createPersonPoller({
    intervalMs: 20,
    maxConcurrency: 1,
    pollCamera: async (cameraId) => {
      seen.push(cameraId);
      return true;
    },
  });

  poller.enroll("cam-a", { immediate: true });
  assert.equal(poller.has("cam-a"), true);
  poller.remove("cam-a");
  assert.equal(poller.has("cam-a"), false);
  await new Promise((r) => setTimeout(r, 40));
  poller.stop();
  assert.ok(seen.length <= 1);
});
