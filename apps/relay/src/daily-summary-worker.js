const axios = require("axios");
const crypto = require("crypto");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const DEFAULT_CLIP_SECONDS = 3.5;
const DEFAULT_FADE = 0.25;
const CHUNK = 8;
const MAX_CLIPS = 180;
const JOB_TTL_MS = 10 * 60_000;

function run(cmd, args, { timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-2000); });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      code === 0 ? resolve() : reject(new Error(`${cmd} exit ${code}: ${stderr.slice(-400)}`));
    });
  });
}

function probeDuration(filePath) {
  return new Promise((resolve) => {
    const child = spawn("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", filePath], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.on("error", () => resolve(0));
    child.on("close", () => resolve(Number(out.trim()) || 0));
  });
}

function label(event, tz) {
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(event.timestamp));
  const cam = String(event.camera_name || event.camera || "").replace(/[^\p{L}\p{N}\- ]/gu, "").trim();
  const speedTag = Number(event.speed) > 1 ? `  ${event.speed}x` : "";
  return `${time}  ${cam}${speedTag}`.trim();
}

function minuteOfDay(timestamp, tz) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(new Date(timestamp));
  return (Number(parts.find((p) => p.type === "hour").value) % 24) * 60 + Number(parts.find((p) => p.type === "minute").value);
}

function timelineFilters(clip, timeline, tz) {
  if (!timeline?.hourly) return [];
  const W = 1280, H = 720, stripH = 76, y0 = H - stripH, bar = W / 24, maxBar = 44, base = H - 26;
  const max = Math.max(1, ...timeline.hourly);
  const peakHours = new Set(
    [...timeline.hourly.keys()]
      .sort((x, y) => timeline.hourly[y] - timeline.hourly[x])
      .slice(0, 3)
      .filter((h) => timeline.hourly[h] > 0),
  );
  const filters = [
    `drawbox=x=0:y=${y0}:w=${W}:h=${stripH}:color=black@0.78:t=fill`,
    `drawbox=x=0:y=${y0}:w=${W}:h=2:color=white@0.5:t=fill`,
  ];
  timeline.hourly.forEach((count, hour) => {
    if (!count) return;
    const h = Math.max(3, Math.round((count / max) * maxBar));
    filters.push(`drawbox=x=${Math.round(hour * bar + 3)}:y=${base - h}:w=${Math.round(bar - 6)}:h=${h}:color=${peakHours.has(hour) ? "0xFFC83D@1" : "white@0.9"}:t=fill`);
  });
  const x = Math.min(W - 6, Math.round((minuteOfDay(clip.timestamp, tz) / 1440) * W));
  filters.push(`drawbox=x=${x}:y=${y0}:w=6:h=${stripH}:color=0xFF2D2D@1:t=fill`);
  for (const hour of [0, 3, 6, 9, 12, 15, 18, 21]) {
    filters.push(`drawtext=text='${hour}h':x=${Math.round(hour * bar + 6)}:y=${H - 22}:fontsize=18:fontcolor=white:borderw=2:bordercolor=black@0.8`);
  }
  if (timeline.allMs?.length) {
    const sofar = timeline.allMs.filter((ms) => ms <= new Date(clip.timestamp).getTime()).length;
    filters.push(`drawtext=text='${sofar}/${timeline.allMs.length} sự kiện':x=w-tw-24:y=${y0 - 50}:fontsize=30:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=8`);
  }
  return filters;
}

async function xfadeJoin(group, out, last, fade) {
  const inputs = group.flatMap((g) => ["-i", g.file]);
  const chain = [];
  let acc = group[0].duration;
  let prev = "[0:v]";
  for (let k = 1; k < group.length; k += 1) {
    const lbl = k === group.length - 1 ? "[v]" : `[x${k}]`;
    chain.push(`${prev}[${k}:v]xfade=transition=fade:duration=${fade}:offset=${(acc - k * fade).toFixed(3)}${lbl}`);
    acc += group[k].duration;
    prev = lbl;
  }
  await run("ffmpeg", [
    "-y", ...inputs, "-filter_complex", chain.join(";"), "-map", "[v]", "-an",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", last ? "26" : "22",
    "-pix_fmt", "yuv420p", "-movflags", "+faststart", out,
  ], { timeoutMs: 300_000 });
}

async function mixCuesIntoFile(dir, videoPath, cues) {
  const out = path.join(dir, "mixed.mp4");
  const wavs = [];
  for (const [i, cue] of cues.entries()) {
    const format = ["mp3", "wav", "pcm"].includes(cue.format) ? cue.format : "mp3";
    const audio = path.join(dir, `a${i}.${format}`);
    await fs.writeFile(audio, Buffer.from(cue.base64, "base64"));
    const input = format === "pcm" ? ["-f", "s16le", "-ar", "24000", "-ac", "1", "-i", audio] : ["-i", audio];
    const wav = path.join(dir, `n${i}.wav`);
    await run("ffmpeg", ["-y", ...input, "-ar", "44100", "-ac", "1", wav]);
    wavs.push({ wav, duration: await probeDuration(wav), at: Number(cue.at) || 0 });
  }
  let cursor = 0;
  for (const w of wavs) { w.start = Math.max(w.at, cursor); cursor = w.start + w.duration + 0.3; }
  const vd = await probeDuration(videoPath);
  const speechEnd = wavs.length ? wavs[wavs.length - 1].start + wavs[wavs.length - 1].duration : 0;
  const extra = Math.max(0, speechEnd - vd + 0.5);
  const total = Math.max(vd, speechEnd + 0.5);
  const delays = wavs.map((w, i) => `[${i + 1}:a]adelay=${Math.round(w.start * 1000)}|${Math.round(w.start * 1000)}[a${i}]`);
  const mixIn = wavs.map((_, i) => `[a${i}]`).join("");
  const graph = [
    ...delays,
    wavs.length > 1 ? `${mixIn}amix=inputs=${wavs.length}:normalize=0:duration=longest,apad[aout]` : `${mixIn}apad[aout]`,
  ].join(";");
  await run("ffmpeg", [
    "-y", "-i", videoPath, ...wavs.flatMap((w) => ["-i", w.wav]), "-filter_complex", graph,
    ...(extra > 0 ? ["-vf", `tpad=stop_mode=clone:stop_duration=${extra.toFixed(2)}`, "-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-pix_fmt", "yuv420p"] : ["-c:v", "copy"]),
    "-c:a", "aac", "-b:a", "96k", "-t", total.toFixed(2), "-map", "0:v:0", "-map", "[aout]", "-movflags", "+faststart", out,
  ], { timeoutMs: 180_000 });
  return out;
}

async function renderJobOnRelay(jobSpec, fetchClip, log = console) {
  const tz = jobSpec.tz || "Asia/Ho_Chi_Minh";
  const clipSeconds = Number(jobSpec.clipSeconds) > 0 ? Number(jobSpec.clipSeconds) : DEFAULT_CLIP_SECONDS;
  const fade = Number(jobSpec.fade) > 0 ? Number(jobSpec.fade) : DEFAULT_FADE;
  const clips = Array.isArray(jobSpec.clips) ? jobSpec.clips.slice(0, MAX_CLIPS) : [];
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "relay-daysum-"));

  try {
    const parts = [];
    for (const clip of clips) {
      try {
        const src = path.join(dir, `src-${clip.id}.mp4`);
        await fs.writeFile(src, await fetchClip(clip));
        const out = path.join(dir, `part-${parts.length}.mp4`);
        const text = label(clip, tz).replace(/:/g, "\\:");
        const outSec = Number(clip.outSeconds) > 0 ? Number(clip.outSeconds) : clipSeconds;
        const speed = Number(clip.speed) > 1 ? Number(clip.speed) : 1;
        const targetDur = outSec + fade;
        const readDur = Math.min(9.5, targetDur * speed);
        const startAt = speed > 1 ? "0.5" : "2";
        const speedFilter = speed > 1 ? `setpts=PTS/${speed},` : "";
        const vf = `${speedFilter}scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,fps=25,drawtext=text='${text}':x=24:y=h-${jobSpec.timeline?.hourly ? 126 : 48}:fontsize=30:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=8${["", ...timelineFilters(clip, jobSpec.timeline, tz)].join(",")},format=yuv420p`;
        await run("ffmpeg", [
          "-y", "-ss", startAt, "-i", src, "-t", readDur.toFixed(2), "-an",
          "-vf", vf, "-t", targetDur.toFixed(2),
          "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-movflags", "+faststart", out,
        ]);
        await fs.rm(src, { force: true });
        const duration = await probeDuration(out);
        if (duration < fade * 2.2) throw new Error("clip too short");
        parts.push({ file: out, duration, clip });
      } catch (error) {
        log.error(`[relay-summary] clip ${clip.id} skipped:`, error.message || error);
      }
    }
    if (!parts.length) throw new Error("Không có clip nào dùng được");

    let level = parts;
    let pass = 0;
    while (level.length > 1) {
      const next = [];
      for (let i = 0; i < level.length; i += CHUNK) {
        const group = level.slice(i, i + CHUNK);
        if (group.length === 1) { next.push(group[0]); continue; }
        const out = path.join(dir, `join-${pass}-${i}.mp4`);
        await xfadeJoin(group, out, level.length <= CHUNK, fade);
        next.push({ file: out, duration: group.reduce((sum, g) => sum + g.duration, 0) - (group.length - 1) * fade });
      }
      level = next;
      pass += 1;
    }

    let finalPath = path.join(dir, "final.mp4");
    await run("ffmpeg", ["-y", "-i", level[0].file, "-c", "copy", "-movflags", "+faststart", finalPath]);

    // Mix optional pre-synthesized voice cues (intro + per-clip alerts) on relay CPU.
    let cursorSec = 0;
    const startByClipId = new Map();
    for (const p of parts) {
      startByClipId.set(String(p.clip.id), cursorSec);
      cursorSec += Math.max(0, p.duration - fade);
    }
    const resolvedCues = [];
    for (const cue of Array.isArray(jobSpec.cues) ? jobSpec.cues : []) {
      if (!cue?.base64) continue;
      if (cue.clipId != null) {
        const at = startByClipId.get(String(cue.clipId));
        if (at === undefined) continue;
        resolvedCues.push({ at, format: cue.format, base64: cue.base64 });
      } else {
        resolvedCues.push({ at: Number(cue.at) || 0, format: cue.format, base64: cue.base64 });
      }
    }
    if (resolvedCues.length) {
      try {
        finalPath = await mixCuesIntoFile(dir, finalPath, resolvedCues);
      } catch (error) {
        log.error("[relay-summary] voice mix skipped:", error.message || error);
      }
    }

    const stat = await fs.stat(finalPath);
    return {
      dir,
      filePath: finalPath,
      size: stat.size,
      used: parts.length,
      usedIds: parts.map((p) => p.clip.id),
    };
  } catch (error) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

function createDailySummaryWorker(config, { fetchClip, log = console } = {}) {
  const jobs = new Map();
  let activeJobId = null;

  const defaultFetchClip = async (clip) => {
    const base = `${config.pagesApiUrl}/api/face-backfill`;
    const result = await axios.get(base, {
      params: { action: "media", siteId: config.siteId, eventId: clip.id, kind: "video", scope: "account" },
      headers: { "x-relay-secret": config.relaySecret },
      responseType: "arraybuffer",
      timeout: 120_000,
      maxContentLength: 50 * 1024 * 1024,
    });
    return Buffer.from(result.data);
  };

  async function cleanup(jobId) {
    const job = jobs.get(jobId);
    if (!job) return;
    if (job.timer) clearTimeout(job.timer);
    jobs.delete(jobId);
    if (job.dir) await fs.rm(job.dir, { recursive: true, force: true }).catch(() => {});
  }

  function start(spec) {
    if (!Array.isArray(spec?.clips) || !spec.clips.length) {
      const err = new Error("clips là bắt buộc");
      err.status = 400;
      throw err;
    }
    if (activeJobId) {
      const err = new Error("Relay đang dựng video tóm tắt khác");
      err.status = 409;
      throw err;
    }
    const jobId = crypto.randomUUID();
    const job = { id: jobId, status: "running", createdAt: Date.now(), used: 0, usedIds: [], size: 0, error: null, dir: null, filePath: null, timer: null };
    jobs.set(jobId, job);
    activeJobId = jobId;

    renderJobOnRelay(spec, fetchClip || defaultFetchClip, log)
      .then((res) => {
        job.status = "ready";
        job.dir = res.dir;
        job.filePath = res.filePath;
        job.size = res.size;
        job.used = res.used;
        job.usedIds = res.usedIds;
      })
      .catch((error) => {
        job.status = "error";
        job.error = String(error.message || error).slice(0, 300);
      })
      .finally(() => {
        if (activeJobId === jobId) activeJobId = null;
        job.timer = setTimeout(() => { cleanup(jobId); }, JOB_TTL_MS);
        if (job.timer.unref) job.timer.unref();
      });

    return { jobId, status: "running" };
  }

  function status(jobId) {
    const job = jobs.get(jobId);
    if (!job) return null;
    return {
      jobId: job.id,
      status: job.status,
      used: job.used,
      usedIds: job.usedIds,
      size: job.size,
      error: job.error,
    };
  }

  async function takeResult(jobId) {
    const job = jobs.get(jobId);
    if (!job || job.status !== "ready" || !job.filePath) return null;
    const bytes = await fs.readFile(job.filePath);
    await cleanup(jobId);
    return bytes;
  }

  return { start, status, takeResult, cleanup };
}

module.exports = { createDailySummaryWorker, renderJobOnRelay };
