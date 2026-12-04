import { getDb } from "./db.js";
import { deleteGoogleDrive, putGoogleDriveDirect } from "./googleDrive.js";
import { ensurePlatformFolder, isPlatformDriveConfigured, platformDriveConfig } from "./objectStorage.js";

// Idempotent schema additions for Option 1 (Hot R2 + Cold Platform Google Drive).
// Snapshots stay on R2 (fast timeline loads + GPU face worker compatibility),
// while older video clips move to `platform_gdrive` and store `gdrive:<fileId>`.
export const PLATFORM_ARCHIVE_STATEMENTS = [
  "ALTER TABLE events ADD COLUMN IF NOT EXISTS video_storage_backend TEXT",
  "CREATE INDEX IF NOT EXISTS idx_events_r2_archive ON events (timestamp) WHERE video_key IS NOT NULL AND video_status = 'ready' AND video_storage_backend IS NULL AND storage_backend = 'r2'",
];

const DEFAULT_AGE_HOURS = 12;
const DEFAULT_BATCH = 20;
const DEFAULT_MAX_BYTES = 100 * 1024 * 1024; // 100 MiB per maintenance tick
const DEFAULT_BUDGET_MS = 90_000;
const UPLOAD_TIMEOUT_MS = 30_000;

export function isPlatformArchiveEnabled(env) {
  return env?.PLATFORM_ARCHIVE !== "off" && Boolean(env?.EVENTS_BUCKET) && isPlatformDriveConfigured(env);
}

function nonNegativeNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function positiveInt(value, fallback, max = 100) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, max) : fallback;
}

// Works with both native Cloudflare R2ObjectBody (.arrayBuffer()) and Node's
// server/r2.js shim ({ body: ReadableStream, size, httpMetadata }).
async function readObjectBytes(object) {
  if (typeof object.arrayBuffer === "function") return new Uint8Array(await object.arrayBuffer());
  return new Uint8Array(await new Response(object.body).arrayBuffer());
}

// Moves aged R2 video clips (and daily summary videos) into the shared platform
// Google Drive (5TB cold tier), keeping Cloudflare R2 under its 10 GB free cap.
// Sequence per clip is crash-safe:
//   1) Upload to Drive -> receive `gdrive:<fileId>`
//   2) Atomically update DB to point to `platform_gdrive` + `gdrive:<fileId>`
//   3) Delete the old R2 object only after DB update succeeds.
export async function archiveHotVideosToPlatformDrive(env, options = {}) {
  if (!isPlatformArchiveEnabled(env)) {
    return { enabled: false, scanned: 0, archived: 0, summariesArchived: 0, bytesMoved: 0, missing: 0, errors: 0 };
  }

  const started = Date.now();
  const ageHours = nonNegativeNumber(options.ageHours ?? env.PLATFORM_ARCHIVE_AGE_HOURS, DEFAULT_AGE_HOURS);
  const batch = positiveInt(options.batch ?? env.PLATFORM_ARCHIVE_BATCH, DEFAULT_BATCH, 100);
  const maxBytes = nonNegativeNumber(options.maxBytes ?? env.PLATFORM_ARCHIVE_MAX_BYTES_PER_RUN, DEFAULT_MAX_BYTES);
  const budgetMs = nonNegativeNumber(options.budgetMs, DEFAULT_BUDGET_MS);

  const db = getDb(env, "_lib.platformArchive");
  const config = await platformDriveConfig(env);
  const stats = { enabled: true, scanned: 0, archived: 0, summariesArchived: 0, bytesMoved: 0, missing: 0, errors: 0 };

  const events = await db.execute({
    sql: `SELECT id, account_id, video_key, timestamp
          FROM events
          WHERE video_key IS NOT NULL
            AND video_status = 'ready'
            AND video_storage_backend IS NULL
            AND COALESCE(storage_backend, 'r2') = 'r2'
            AND timestamp <= CURRENT_TIMESTAMP - (? * INTERVAL '1 hour')
          ORDER BY timestamp ASC, id ASC
          LIMIT ?`,
    args: [ageHours, batch],
  });
  stats.scanned += events.rows.length;

  for (const row of events.rows) {
    if (Date.now() - started >= budgetMs || stats.bytesMoved >= maxBytes) break;
    const oldKey = String(row.video_key);
    try {
      const object = await env.EVENTS_BUCKET.get(oldKey);
      if (!object) {
        stats.missing += 1;
        continue;
      }
      const bytes = await readObjectBytes(object);
      const contentType = object.httpMetadata?.contentType || "video/mp4";
      const signal = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
      const parentId = await ensurePlatformFolder(config, row.account_id, row.timestamp, signal);
      const uploaded = await putGoogleDriveDirect(config, {
        key: oldKey,
        name: `event-${row.id}.mp4`,
        parentId,
        body: bytes,
        contentType,
        signal,
      });

      const updated = await db.execute({
        sql: `UPDATE events
              SET video_key = ?, video_storage_backend = 'platform_gdrive'
              WHERE id = ? AND video_key = ? AND video_storage_backend IS NULL
              RETURNING id`,
        args: [uploaded.key, row.id, oldKey],
      });
      if (!updated.rows.length) {
        await deleteGoogleDrive(config, uploaded.key).catch(() => {});
        continue;
      }

      await env.EVENTS_BUCKET.delete(oldKey).catch((error) => {
        console.error(`[platform-archive] R2 delete after archive failed (${oldKey}):`, error.message || error);
      });
      stats.archived += 1;
      stats.bytesMoved += bytes.byteLength;
    } catch (error) {
      stats.errors += 1;
      console.error(`[platform-archive] event=${row.id} failed:`, error.message || error);
    }
  }

  // Also offload ready R2 daily summary videos older than ageHours.
  if (Date.now() - started < budgetMs && stats.bytesMoved < maxBytes) {
    let summaries = { rows: [] };
    try {
      summaries = await db.execute({
        sql: `SELECT id, account_id, day, video_key, finished_at
              FROM daily_summaries
              WHERE status = 'ready'
                AND video_key IS NOT NULL
                AND COALESCE(storage_backend, 'r2') = 'r2'
                AND COALESCE(finished_at, created_at) <= CURRENT_TIMESTAMP - (? * INTERVAL '1 hour')
              ORDER BY day ASC, id ASC
              LIMIT ?`,
        args: [ageHours, Math.max(5, Math.floor(batch / 2))],
      });
    } catch {
      // daily_summaries table may not exist in minimal test fixtures
    }
    stats.scanned += summaries.rows.length;

    for (const row of summaries.rows) {
      if (Date.now() - started >= budgetMs || stats.bytesMoved >= maxBytes) break;
      const oldKey = String(row.video_key);
      try {
        const object = await env.EVENTS_BUCKET.get(oldKey);
        if (!object) {
          stats.missing += 1;
          continue;
        }
        const bytes = await readObjectBytes(object);
        const contentType = object.httpMetadata?.contentType || "video/mp4";
        const signal = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
        const parentId = await ensurePlatformFolder(config, row.account_id, row.finished_at || row.day, signal);
        const uploaded = await putGoogleDriveDirect(config, {
          key: oldKey,
          name: `summary-${row.id}.mp4`,
          parentId,
          body: bytes,
          contentType,
          signal,
        });

        const updated = await db.execute({
          sql: `UPDATE daily_summaries
                SET video_key = ?, storage_backend = 'platform_gdrive'
                WHERE id = ? AND video_key = ? AND COALESCE(storage_backend, 'r2') = 'r2'
                RETURNING id`,
          args: [uploaded.key, row.id, oldKey],
        });
        if (!updated.rows.length) {
          await deleteGoogleDrive(config, uploaded.key).catch(() => {});
          continue;
        }

        await env.EVENTS_BUCKET.delete(oldKey).catch((error) => {
          console.error(`[platform-archive] R2 delete after summary archive failed (${oldKey}):`, error.message || error);
        });
        stats.summariesArchived += 1;
        stats.bytesMoved += bytes.byteLength;
      } catch (error) {
        stats.errors += 1;
        console.error(`[platform-archive] summary=${row.id} failed:`, error.message || error);
      }
    }
  }

  return stats;
}
