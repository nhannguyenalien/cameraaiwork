import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDb } from "./db.js";
import { getIntegration } from "./integrations.js";
import { getObject, putObject, resolveStorageChain } from "./objectStorage.js";
import { sendVideoAlert } from "./telegram.js";
import { introText, sceneCue, synthesizeSpeech } from "./summaryNarration.js";

export const SUMMARY_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS daily_summaries (
    id BIGSERIAL PRIMARY KEY,
    account_id TEXT NOT NULL,
    day DATE NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    video_key TEXT,
    storage_backend TEXT,
    clip_count INTEGER,
    event_count INTEGER,
    error TEXT,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    finished_at TIMESTAMPTZ
  )`,
  "ALTER TABLE daily_summaries ADD COLUMN IF NOT EXISTS narration TEXT",
  "ALTER TABLE daily_summaries ADD COLUMN IF NOT EXISTS camera TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE daily_summaries DROP CONSTRAINT IF EXISTS daily_summaries_account_id_day_key",
  "CREATE UNIQUE INDEX IF NOT EXISTS daily_summaries_acct_day_cam ON daily_summaries (account_id, day, camera)",
  "ALTER TABLE cameras ADD COLUMN IF NOT EXISTS daily_summary BOOLEAN NOT NULL DEFAULT true",
];

const CLIP_SECONDS = 3.5;
const MIN_CLIP_SECONDS = 1.2;
const FADE = 0.4; // cross-dissolve length between consecutive scenes
const CHUNK = 12; // clips per xfade pass (keeps open inputs / memory small)
const targetSeconds = () => Math.min(300, Math.max(30, Number(process.env.DAILY_SUMMARY_SECONDS) || 180));
const CLUSTER_MS = 35_000; // per-camera burst window: keeps distinct cameras & scenes while merging back-to-back retriggers
const TZ = () => process.env.DAILY_SUMMARY_TZ || "Asia/Ho_Chi_Minh";

export function isPriorityEvent(event) {
  return Number(event?.threat_level) >= 2 || (Number(event?.people_count) > 0 && !event?.person_id);
}

// Pure rule-based selection (no AI): score, de-duplicate rapid bursts PER CAMERA
// (never merging distinct cameras together), cap per camera, then spread over
// the day and return in time order.
export function scoreEvent(event) {
  let score = 1;
  const threat = Number(event.threat_level) || 0;
  score += threat * 3;
  if (!event.person_id && Number(event.people_count) === 0) score += 0; // motion only
  if (Number(event.people_count) > 0 && !event.person_id) score += 3; // person seen, not a known face
  if (Number(event.people_count) > 1) score += 1;
  return score;
}

export function selectClips(events, { targetClips = Math.floor(targetSeconds() / MIN_CLIP_SECONDS), perCamera } = {}) {
  const all = events.map((e) => ({ ...e, ms: new Date(e.timestamp).getTime(), score: scoreEvent(e) })).sort((a, b) => a.ms - b.ms);
  // High-security alerts (threat >= 2) are never merged away by the burst de-duplication.
  const alerts = all.filter((e) => Number(e.threat_level) >= 2);
  const rows = all.filter((e) => !(Number(e.threat_level) >= 2));
  // 1) per-camera burst clusters: merge only back-to-back triggers on the SAME camera
  const clustersByCamera = new Map();
  for (const row of rows) {
    const camKey = String(row.camera || "");
    if (!clustersByCamera.has(camKey)) clustersByCamera.set(camKey, []);
    const list = clustersByCamera.get(camKey);
    const last = list.at(-1);
    if (last && row.ms - last.end <= CLUSTER_MS) { last.end = row.ms; if (row.score > last.best.score) last.best = row; }
    else list.push({ end: row.ms, best: row });
  }
  let picks = [...[...clustersByCamera.values()].flat().map((c) => c.best), ...alerts];
  // 2) per-camera cap so one noisy camera cannot own the video
  const cameras = new Set(picks.map((p) => p.camera)).size || 1;
  const cap = perCamera || Math.max(4, Math.ceil((targetClips / cameras) * 1.5));
  const used = new Map();
  picks = picks.sort((a, b) => b.score - a.score || a.ms - b.ms).filter((p) => {
    const n = used.get(p.camera) || 0;
    if (n >= cap) return false;
    used.set(p.camera, n + 1);
    return true;
  });
  // 3) spread across the day: split into time buckets, take best of each, fill by score
  if (picks.length > targetClips) {
    const sorted = [...picks].sort((a, b) => a.ms - b.ms);
    const span = Math.max(1, sorted.at(-1).ms - sorted[0].ms + 1);
    const bucketCount = targetClips;
    const chosen = new Set();
    for (let b = 0; b < bucketCount; b += 1) {
      const lo = sorted[0].ms + (span * b) / bucketCount;
      const hi = sorted[0].ms + (span * (b + 1)) / bucketCount;
      const best = sorted.filter((p) => p.ms >= lo && p.ms < hi).sort((a, c) => c.score - a.score)[0];
      if (best) chosen.add(best);
    }
    for (const p of picks) { if (chosen.size >= targetClips) break; chosen.add(p); }
    picks = [...chosen];
  }
  return picks.slice(0, targetClips).sort((a, b) => a.ms - b.ms);
}

// Adaptive pacing: priority clips (alerts / unknown person) play at 1x for
// clarity (~3.2-3.5s); routine clips speed up (2x-4x timelapse) when a day is
// busy so 100-150 events still fit inside ~3 minutes with full action coverage.
export function planClipPacing(clips, totalTargetSec = targetSeconds()) {
  if (!clips.length) return [];
  const priorityCount = clips.filter(isPriorityEvent).length;
  const routineCount = clips.length - priorityCount;
  const priorityOut = priorityCount > 30 ? 2.5 : CLIP_SECONDS;
  const remaining = Math.max(routineCount * MIN_CLIP_SECONDS, totalTargetSec - priorityCount * priorityOut);
  const routineOut = routineCount > 0 ? Math.min(CLIP_SECONDS, Math.max(MIN_CLIP_SECONDS, remaining / routineCount)) : CLIP_SECONDS;
  const routineSpeed = routineOut >= 3.0 ? 1 : routineOut >= 2.2 ? 2.5 : routineOut >= 1.6 ? 3.5 : 4;

  return clips.map((clip) => {
    const priority = isPriorityEvent(clip);
    const outSeconds = Number((priority ? priorityOut : routineOut).toFixed(2));
    const speed = priority ? 1 : routineSpeed;
    return { ...clip, outSeconds, speed, priority };
  });
}

function run(cmd, args, { timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-2000); });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`${cmd} exit ${code}: ${stderr.slice(-400)}`)); });
  });
}

function label(event) {
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: TZ(), hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(event.timestamp));
  const cam = String(event.camera_name || event.camera || "").replace(/[^\p{L}\p{N}\- ]/gu, "").trim();
  const speedTag = Number(event.speed) > 1 ? `  ${event.speed}x` : "";
  return `${time}  ${cam}${speedTag}`.trim();
}

// Cut CLIP_SECONDS from the middle of each clip, normalise to 720p/25fps
// h264 (no audio) and concatenate. Clips that fail to download/convert are
// skipped. Returns the mp4 bytes and how many clips were used.
function minuteOfDay(timestamp) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: TZ(), hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(new Date(timestamp));
  return (Number(parts.find((p) => p.type === "hour").value) % 24) * 60 + Number(parts.find((p) => p.type === "minute").value);
}

// ffmpeg filters for the bottom timeline: one bar per hour sized by the number
// of events in that hour (ALL events of the day), a red marker at this clip's
// time, hour ticks, and "so far X/Y events" so the whole day is represented.
export function timelineFilters(clip, timeline) {
  if (!timeline?.hourly) return [];
  const W = 1280, H = 720, stripH = 76, y0 = H - stripH, bar = W / 24, maxBar = 44, base = H - 26;
  const max = Math.max(1, ...timeline.hourly);
  const peakHours = new Set([...timeline.hourly.keys()].sort((x, y) => timeline.hourly[y] - timeline.hourly[x]).slice(0, 3).filter((h) => timeline.hourly[h] > 0));
  const filters = [`drawbox=x=0:y=${y0}:w=${W}:h=${stripH}:color=black@0.78:t=fill`, `drawbox=x=0:y=${y0}:w=${W}:h=2:color=white@0.5:t=fill`];
  timeline.hourly.forEach((count, hour) => {
    if (!count) return;
    const h = Math.max(3, Math.round((count / max) * maxBar));
    filters.push(`drawbox=x=${Math.round(hour * bar + 3)}:y=${base - h}:w=${Math.round(bar - 6)}:h=${h}:color=${peakHours.has(hour) ? "0xFFC83D@1" : "white@0.9"}:t=fill`);
  });
  const x = Math.min(W - 6, Math.round((minuteOfDay(clip.timestamp) / 1440) * W));
  filters.push(`drawbox=x=${x}:y=${y0}:w=6:h=${stripH}:color=0xFF2D2D@1:t=fill`);
  for (const hour of [0, 3, 6, 9, 12, 15, 18, 21]) filters.push(`drawtext=text='${hour}h':x=${Math.round(hour * bar + 6)}:y=${H - 22}:fontsize=18:fontcolor=white:borderw=2:bordercolor=black@0.8`);
  if (timeline.allMs?.length) {
    const sofar = timeline.allMs.filter((ms) => ms <= new Date(clip.timestamp).getTime()).length;
    filters.push(`drawtext=text='${sofar}/${timeline.allMs.length} sự kiện':x=w-tw-24:y=${y0 - 50}:fontsize=30:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=8`);
  }
  return filters;
}

export async function renderSummary(env, accountId, clips, { fetchClip = downloadClip, timeline } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "daysum-"));
  try {
    const parts = [];
    for (const clip of clips) {
      try {
        const src = join(dir, `src-${clip.id}.mp4`);
        await writeFile(src, await fetchClip(env, accountId, clip));
        const out = join(dir, `part-${parts.length}.mp4`);
        const text = label(clip).replace(/:/g, "\\:");
        const outSec = Number(clip.outSeconds) > 0 ? Number(clip.outSeconds) : CLIP_SECONDS;
        const speed = Number(clip.speed) > 1 ? Number(clip.speed) : 1;
        const targetDur = outSec + FADE;
        const readDur = Math.min(9.5, targetDur * speed);
        const startAt = speed > 1 ? "0.5" : "2";
        const speedFilter = speed > 1 ? `setpts=PTS/${speed},` : "";
        await run("ffmpeg", ["-y", "-ss", startAt, "-i", src, "-t", readDur.toFixed(2), "-an",
          "-vf", `${speedFilter}scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,fps=25,drawtext=text='${text}':x=24:y=h-${timeline?.hourly ? 126 : 48}:fontsize=30:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=8${["", ...timelineFilters(clip, timeline)].join(",")},format=yuv420p`,
          "-t", targetDur.toFixed(2),
          "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-movflags", "+faststart", out]);
        await rm(src, { force: true });
        const duration = await probeDuration(out);
        if (duration < FADE * 2.2) throw new Error("clip too short");
        parts.push({ file: out, duration, clip });
      } catch (error) {
        console.error(`[daily-summary] clip ${clip.id} skipped:`, error.message || error);
      }
    }
    if (!parts.length) throw new Error("Không có clip nào dùng được");
    let offset = 0;
    const usedClips = parts.map((p) => {
      const item = { ...p.clip, startSec: offset };
      offset += Math.max(0, p.duration - FADE);
      return item;
    });
    let level = parts;
    let pass = 0;
    while (level.length > 1) {
      const next = [];
      for (let i = 0; i < level.length; i += CHUNK) {
        const group = level.slice(i, i + CHUNK);
        if (group.length === 1) { next.push(group[0]); continue; }
        const out = join(dir, `join-${pass}-${i}.mp4`);
        await xfadeJoin(group, out, level.length <= CHUNK);
        next.push({ file: out, duration: group.reduce((sum, g) => sum + g.duration, 0) - (group.length - 1) * FADE });
      }
      level = next;
      pass += 1;
    }
    const final = join(dir, "final.mp4");
    await run("ffmpeg", ["-y", "-i", level[0].file, "-c", "copy", "-movflags", "+faststart", final]);
    return { bytes: await readFile(final), used: parts.length, usedClips };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Cross-dissolve consecutive clips directly into the next picture (no black).
// offset_k = (d_0 + ... + d_{k-1}) - k * FADE.
async function xfadeJoin(group, out, last) {
  const inputs = group.flatMap((g) => ["-i", g.file]);
  const chain = [];
  let acc = group[0].duration;
  let prev = "[0:v]";
  for (let k = 1; k < group.length; k += 1) {
    const label = k === group.length - 1 ? "[v]" : `[x${k}]`;
    chain.push(`${prev}[${k}:v]xfade=transition=fade:duration=${FADE}:offset=${(acc - k * FADE).toFixed(3)}${label}`);
    acc += group[k].duration;
    prev = label;
  }
  await run("ffmpeg", ["-y", ...inputs, "-filter_complex", chain.join(";"), "-map", "[v]", "-an",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", last ? "26" : "22", "-pix_fmt", "yuv420p", "-movflags", "+faststart", out], { timeoutMs: 300_000 });
}

async function downloadClip(env, accountId, clip) {
  const object = await getObject(env, accountId, clip.storage_backend || "r2", clip.video_key);
  if (!object) throw new Error("clip missing");
  return Buffer.from(await new Response(object.body).arrayBuffer());
}

function probeDuration(path) {
  return new Promise((resolve) => {
    const child = spawn("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.on("error", () => resolve(0));
    child.on("close", () => resolve(Number(out.trim()) || 0));
  });
}

// Lay the voice-over on the finished video. The shorter track is padded
// (frozen last frame / silence) so neither is cut off.
// Voice cues: [{at: seconds, speech: {bytes, format}}]. Each cue starts at its
// scene (or right after the previous cue ends, never overlapping); the video is
// extended with a frozen last frame only if speech runs past its end.
export async function mixCues(videoBytes, cues) {
  const dir = await mkdtemp(join(tmpdir(), "daymix-"));
  try {
    const video = join(dir, "v.mp4");
    const out = join(dir, "out.mp4");
    await writeFile(video, videoBytes);
    const wavs = [];
    for (const [i, cue] of cues.entries()) {
      const audio = join(dir, `a${i}.${cue.speech.format}`);
      await writeFile(audio, cue.speech.bytes);
      const input = cue.speech.format === "pcm" ? ["-f", "s16le", "-ar", "24000", "-ac", "1", "-i", audio] : ["-i", audio];
      const wav = join(dir, `n${i}.wav`);
      await run("ffmpeg", ["-y", ...input, "-ar", "44100", "-ac", "1", wav]);
      wavs.push({ wav, duration: await probeDuration(wav), at: cue.at });
    }
    let cursor = 0;
    for (const w of wavs) { w.start = Math.max(w.at, cursor); cursor = w.start + w.duration + 0.3; }
    const vd = await probeDuration(video);
    const speechEnd = wavs.length ? wavs.at(-1).start + wavs.at(-1).duration : 0;
    const extra = Math.max(0, speechEnd - vd + 0.5);
    const total = Math.max(vd, speechEnd + 0.5);
    const delays = wavs.map((w, i) => `[${i + 1}:a]adelay=${Math.round(w.start * 1000)}|${Math.round(w.start * 1000)}[a${i}]`);
    const mixIn = wavs.map((_, i) => `[a${i}]`).join("");
    const graph = [...delays, wavs.length > 1 ? `${mixIn}amix=inputs=${wavs.length}:normalize=0:duration=longest,apad[aout]` : `${mixIn}apad[aout]`].join(";");
    await run("ffmpeg", ["-y", "-i", video, ...wavs.flatMap((w) => ["-i", w.wav]), "-filter_complex", graph,
      ...(extra > 0 ? ["-vf", `tpad=stop_mode=clone:stop_duration=${extra.toFixed(2)}`, "-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-pix_fmt", "yuv420p"] : ["-c:v", "copy"]),
      "-c:a", "aac", "-b:a", "96k", "-t", total.toFixed(2), "-map", "0:v:0", "-map", "[aout]", "-movflags", "+faststart", out], { timeoutMs: 180_000 });
    return await readFile(out);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export const mixNarration = (videoBytes, speech) => mixCues(videoBytes, [{ at: 0, speech }]);

// Events per local hour over the WHOLE day (not only the chosen clips), so the
// voice-over can describe the day's rhythm even though the video is a highlight reel.
export function hourlyCounts(events) {
  const counts = new Array(24).fill(0);
  const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: TZ(), hour: "2-digit", hour12: false });
  for (const event of events) counts[Number(fmt.format(new Date(event.timestamp))) % 24] += 1;
  return counts;
}

export function yesterday(now = new Date()) {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ(), year: "numeric", month: "2-digit", day: "2-digit" });
  return fmt.format(new Date(now.getTime() - 24 * 3600_000));
}

async function dayEvents(db, accountId, day, camera = "") {
  const result = await db.execute({
    sql: `SELECT e.id, e.site_id, e.camera, COALESCE(NULLIF(c.name, ''), e.camera) AS camera_name, e.timestamp, e.person_id, e.threat_level, e.scene_json, e.video_key,
                 COALESCE(e.video_storage_backend, e.storage_backend, 'r2') AS storage_backend,
                 (SELECT COUNT(*) FROM event_people p WHERE p.event_id = e.id) AS people_count
          FROM events e LEFT JOIN cameras c ON c.id = e.camera AND c.account_id = e.account_id
          WHERE e.account_id = ? AND e.video_key IS NOT NULL AND e.video_status = 'ready'
            AND (e.timestamp AT TIME ZONE ?)::date = ?::date
            AND (?::text = '' OR e.camera = ?::text)
          ORDER BY e.timestamp ASC`,
    args: [accountId, TZ(), day, camera, camera],
  });
  return result.rows;
}

const RELAY_POLL_MS = 3000;
const RELAY_TIMEOUT_MS = 6 * 60_000;

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Offload heavy ffmpeg + voice mixing to one of the account's own site relays
// so Coolify spends 0% CPU on video encoding. Returns null if no relay supports
// `/internal/summary-jobs` or the relay is unreachable/busy.
export async function renderSummaryViaRelay(env, accountId, clips, { timeline, cues = [], pollMs = RELAY_POLL_MS, timeoutMs = RELAY_TIMEOUT_MS } = {}) {
  if (env.DAILY_SUMMARY_RELAY === "off") return null;
  const db = getDb(env, "_lib.dailySummary");
  const preferredSiteId = clips[0]?.site_id || "";
  const sites = await db.execute({
    sql: `SELECT id, relay_url, relay_secret
          FROM sites
          WHERE account_id = ? AND relay_url IS NOT NULL AND relay_secret IS NOT NULL
          ORDER BY (CASE WHEN id = ? THEN 0 ELSE 1 END) ASC, id ASC`,
    args: [accountId, preferredSiteId],
  });
  if (!sites.rows.length) return null;

  const payload = {
    tz: TZ(),
    clipSeconds: CLIP_SECONDS,
    fade: FADE,
    timeline,
    clips: clips.map((c) => ({
      id: c.id,
      timestamp: c.timestamp,
      camera: c.camera,
      camera_name: c.camera_name,
      outSeconds: c.outSeconds,
      speed: c.speed,
    })),
    cues: cues.map((c) => ({
      ...(c.clipId != null ? { clipId: c.clipId } : { at: c.at || 0 }),
      format: c.speech.format,
      base64: Buffer.from(c.speech.bytes).toString("base64"),
    })),
  };

  for (const site of sites.rows) {
    const base = String(site.relay_url).replace(/\/$/, "");
    const headers = { "x-relay-secret": site.relay_secret, "content-type": "application/json" };
    let jobId;
    try {
      const started = await fetch(`${base}/internal/summary-jobs`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(20_000),
      });
      if (!started.ok) continue;
      const body = await started.json().catch(() => ({}));
      if (!body.jobId) continue;
      jobId = body.jobId;
    } catch {
      continue;
    }

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(pollMs);
      let state;
      try {
        const res = await fetch(`${base}/internal/summary-jobs/${encodeURIComponent(jobId)}`, {
          headers: { "x-relay-secret": site.relay_secret },
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) break;
        state = await res.json();
      } catch {
        break;
      }
      if (state.status === "ready") {
        const download = await fetch(`${base}/internal/summary-jobs/${encodeURIComponent(jobId)}/result`, {
          headers: { "x-relay-secret": site.relay_secret },
          signal: AbortSignal.timeout(90_000),
        });
        if (!download.ok) break;
        const bytes = Buffer.from(await download.arrayBuffer());
        const usedSet = new Set((state.usedIds || []).map(String));
        const usedClips = usedSet.size ? clips.filter((c) => usedSet.has(String(c.id))) : clips;
        return { bytes, used: Number(state.used) || usedClips.length, usedClips, voiceMixed: true, renderedBy: "relay" };
      }
      if (state.status === "error") {
        console.error(`[daily-summary] relay ${site.id} render error:`, state.error);
        break;
      }
    }
    await fetch(`${base}/internal/summary-jobs/${encodeURIComponent(jobId)}`, {
      method: "DELETE",
      headers: { "x-relay-secret": site.relay_secret },
      signal: AbortSignal.timeout(10_000),
    }).catch(() => {});
  }
  return null;
}

// Build (or rebuild) one account's summary for `day` (YYYY-MM-DD).
// camera = "" -> whole system; otherwise one camera id (shorter reel).
export async function generateDailySummary(env, accountId, day, deps = {}, camera = "") {
  const db = getDb(env, "_lib.dailySummary");
  await db.execute({
    sql: `INSERT INTO daily_summaries (account_id, day, camera, status) VALUES (?, ?::date, ?, 'running')
          ON CONFLICT (account_id, day, camera) DO UPDATE SET status = 'running', error = NULL, created_at = CURRENT_TIMESTAMP`,
    args: [accountId, day, camera],
  });
  try {
    const events = await dayEvents(db, accountId, day, camera);
    const cameraName = camera ? (events[0]?.camera_name || camera) : "";
    const seconds = camera ? Math.min(300, Math.max(30, Number(process.env.DAILY_SUMMARY_CAMERA_SECONDS) || 90)) : targetSeconds();
    const rawClips = selectClips(events, camera ? { targetClips: Math.floor(seconds / MIN_CLIP_SECONDS), perCamera: Infinity } : { targetClips: Math.floor(seconds / MIN_CLIP_SECONDS) });
    const clips = planClipPacing(rawClips, seconds);
    if (!clips.length) {
      await db.execute({ sql: "UPDATE daily_summaries SET status = 'empty', event_count = 0, clip_count = 0, finished_at = CURRENT_TIMESTAMP WHERE account_id = ? AND day = ?::date AND camera = ?", args: [accountId, day, camera] });
      return { status: "empty" };
    }

    const timeline = { hourly: hourlyCounts(events), allMs: events.map((e) => new Date(e.timestamp).getTime()).sort((a, b) => a - b) };
    const candidateCues = [];
    clips.forEach((clip) => { const text = sceneCue(clip, TZ()); if (text) candidateCues.push({ clipId: clip.id, text }); });
    const intro = introText({ day, totalEvents: events.length, hourly: timeline.hourly, cameraName, alerts: candidateCues.length });

    let rendered = null;
    if (!deps.render) {
      // Pre-synthesize lightweight TTS audio cues so the customer's relay can
      // both encode video AND mix voice locally (0% ffmpeg CPU on Coolify).
      const preCues = [];
      if (env.DAILY_SUMMARY_VOICE !== "off") {
        try {
          for (const item of [{ at: 0, text: intro }, ...candidateCues]) {
            const speech = await (deps.speech || synthesizeSpeech)(env, accountId, item.text);
            if (speech) preCues.push({ ...item, speech });
          }
        } catch (error) { console.error("[daily-summary] relay voice synth skipped:", error.message || error); }
      }
      rendered = await (deps.relayRender || renderSummaryViaRelay)(env, accountId, clips, { timeline, cues: preCues }).catch((error) => {
        console.error("[daily-summary] relay offload failed:", error.message || error);
        return null;
      });
    }

    if (!rendered) {
      if (env.DAILY_SUMMARY_SERVER_FALLBACK === "off") {
        throw new Error("Máy trạm (relay) đang ngoại tuyến nên chưa thể dựng video tóm tắt");
      }
      rendered = await (deps.render || renderSummary)(env, accountId, clips, { timeline });
    }

    let { bytes, used, usedClips = clips, voiceMixed = false, renderedBy = "server" } = rendered;
    // Voice: a short general intro, plus one line per scene that the high-security
    // analysis already described. No AI call here, nothing is guessed from frames.
    const cueTexts = [];
    usedClips.forEach((clip, i) => {
      const text = sceneCue(clip, TZ());
      if (text) cueTexts.push({ at: typeof clip.startSec === "number" ? clip.startSec : i * CLIP_SECONDS, text });
    });
    const finalIntro = introText({ day, totalEvents: events.length, hourly: timeline.hourly, cameraName, alerts: cueTexts.length });
    let narration = finalIntro;
    if (cueTexts.length) narration += "\n" + cueTexts.map((c) => c.text).join("\n");
    if (!voiceMixed && env.DAILY_SUMMARY_VOICE !== "off") {
      try {
        const cues = [];
        for (const item of [{ at: 0, text: finalIntro }, ...cueTexts]) {
          const speech = await (deps.speech || synthesizeSpeech)(env, accountId, item.text);
          if (speech) cues.push({ at: item.at, speech });
        }
        if (cues.length) bytes = await (deps.mix || mixCues)(bytes, cues);
      } catch (error) { console.error("[daily-summary] voice skipped:", error.message || error); }
    }
    const key = `${accountId}/summaries/${day}${camera ? `-${camera}` : ""}.mp4`;
    let backend;
    let lastError;
    for (const candidate of await resolveStorageChain(env, accountId)) {
      try { await putObject(env, accountId, candidate, key, bytes, "video/mp4"); backend = candidate; break; }
      catch (error) { lastError = error; }
    }
    if (!backend) throw lastError || new Error("Không lưu được video tóm tắt");
    await db.execute({
      sql: "UPDATE daily_summaries SET status = 'ready', video_key = ?, storage_backend = ?, clip_count = ?, event_count = ?, narration = ?, finished_at = CURRENT_TIMESTAMP WHERE account_id = ? AND day = ?::date AND camera = ?",
      args: [key, backend, used, events.length, narration, accountId, day, camera],
    });
    const telegram = await getIntegration(env, accountId, "telegram").catch(() => null);
    if (telegram && bytes.length < 49 * 1024 * 1024) {
      await (deps.sendVideo || sendVideoAlert)(telegram, bytes, narration.slice(0, 1000)).catch((e) => console.error("[daily-summary] telegram", e.message || e));
    }
    return { status: "ready", clips: used, events: events.length, key, backend, renderedBy };
  } catch (error) {
    await db.execute({ sql: "UPDATE daily_summaries SET status = 'error', error = ?, finished_at = CURRENT_TIMESTAMP WHERE account_id = ? AND day = ?::date AND camera = ?", args: [String(error.message || error).slice(0, 300), accountId, day, camera] });
    throw error;
  }
}

// Nightly job: accounts with video yesterday and no finished summary, one at a time.
// A summary blocks the nightly job while it is done, empty, still plausibly
// running, or failed recently (no endless auto-retry; retry by hand).
const BLOCKING = `(s.status IN ('ready','empty')
  OR (s.status = 'running' AND s.created_at > CURRENT_TIMESTAMP - INTERVAL '30 minutes')
  OR (s.status = 'error' AND s.finished_at > CURRENT_TIMESTAMP - INTERVAL '2 hours'))`;

// Nightly job. Idempotent, so it may run on every tick inside a 4-hour window
// (default 02:00-06:00 local) and simply picks up what is still missing:
// 1) one whole-system video per account, 2) one per camera with daily_summary on.
export async function runDailySummaries(env, now = new Date(), deps = {}) {
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: TZ(), hour: "2-digit", hour12: false }).format(now));
  const start = Number(process.env.DAILY_SUMMARY_HOUR || 2);
  if (!deps.force && !(hour >= start && hour < start + 4)) return { skipped: true };
  const day = yesterday(now);
  const db = getDb(env, "_lib.dailySummary");
  const accounts = await db.execute({
    sql: `SELECT DISTINCT e.account_id FROM events e
          WHERE e.video_key IS NOT NULL AND (e.timestamp AT TIME ZONE ?)::date = ?::date
            AND NOT EXISTS (SELECT 1 FROM daily_summaries s WHERE s.account_id = e.account_id AND s.camera = '' AND s.day = ?::date AND ${BLOCKING})`,
    args: [TZ(), day, day],
  });
  const results = [];
  for (const row of accounts.rows) {
    try { results.push({ accountId: row.account_id, ...(await generateDailySummary(env, row.account_id, day, deps)) }); }
    catch (error) { results.push({ accountId: row.account_id, status: "error", error: String(error.message || error) }); }
  }
  if (process.env.DAILY_SUMMARY_PER_CAMERA !== "off") {
    const cameras = await db.execute({
      sql: `SELECT DISTINCT e.account_id, e.camera FROM events e
            JOIN cameras c ON c.id = e.camera AND c.account_id = e.account_id
            WHERE c.daily_summary AND e.video_key IS NOT NULL AND e.video_status = 'ready'
              AND (e.timestamp AT TIME ZONE ?)::date = ?::date
              AND NOT EXISTS (SELECT 1 FROM daily_summaries s WHERE s.account_id = e.account_id AND s.camera = e.camera AND s.day = ?::date AND ${BLOCKING})
            ORDER BY e.account_id, e.camera`,
      args: [TZ(), day, day],
    });
    for (const row of cameras.rows) {
      try { results.push({ accountId: row.account_id, camera: row.camera, ...(await generateDailySummary(env, row.account_id, day, deps, row.camera)) }); }
      catch (error) { results.push({ accountId: row.account_id, camera: row.camera, status: "error", error: String(error.message || error) }); }
    }
  }
  return { day, results };
}
