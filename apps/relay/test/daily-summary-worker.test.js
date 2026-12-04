const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createDailySummaryWorker } = require("../src/daily-summary-worker");

function makeSampleMp4(filePath, color = "blue") {
  const res = spawnSync("ffmpeg", [
    "-y", "-f", "lavfi", "-i", `color=c=${color}:s=320x180:d=5:r=25`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", filePath,
  ], { stdio: "ignore" });
  return res.status === 0;
}

test("dailySummaryWorker renders clips locally on relay and prevents concurrent jobs", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "relay-sum-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const sample1 = path.join(dir, "c1.mp4");
  const sample2 = path.join(dir, "c2.mp4");
  if (!makeSampleMp4(sample1, "blue") || !makeSampleMp4(sample2, "green")) {
    t.skip("ffmpeg not available in test environment");
    return;
  }
  const b1 = await fs.readFile(sample1);
  const b2 = await fs.readFile(sample2);

  const worker = createDailySummaryWorker(
    { pagesApiUrl: "https://example.local", siteId: "st-1", relaySecret: "sec" },
    { fetchClip: async (clip) => (clip.id === 1 ? b1 : b2), log: { error() {} } },
  );

  const started = worker.start({
    tz: "Asia/Ho_Chi_Minh",
    clipSeconds: 1.5,
    fade: 0.25,
    clips: [
      { id: 1, timestamp: "2026-12-03T08:00:00Z", camera: "cam-1", camera_name: "Cổng chính" },
      { id: 2, timestamp: "2026-12-03T09:30:00Z", camera: "cam-2", camera_name: "Sân sau" },
    ],
    timeline: { hourly: Array.from({ length: 24 }, (_, h) => (h === 15 ? 2 : 0)), allMs: [Date.parse("2026-12-03T08:00:00Z"), Date.parse("2026-12-03T09:30:00Z")] },
  });
  assert.equal(started.status, "running");
  assert.throws(() => worker.start({ clips: [{ id: 3, timestamp: "2026-12-03T10:00:00Z" }] }), /đang dựng/);

  let state = worker.status(started.jobId);
  for (let i = 0; i < 60 && state.status === "running"; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
    state = worker.status(started.jobId);
  }
  assert.equal(state.status, "ready", state.error || "expected ready");
  assert.equal(state.used, 2);
  assert.deepEqual(state.usedIds, [1, 2]);
  assert.ok(state.size > 1000);

  const mp4 = await worker.takeResult(started.jobId);
  assert.ok(Buffer.isBuffer(mp4) && mp4.length === state.size);
  assert.equal(worker.status(started.jobId), null, "job should be cleaned up after takeResult");
});
