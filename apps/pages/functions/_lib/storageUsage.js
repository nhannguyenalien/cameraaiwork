import { getIntegration } from "./integrations.js";
import { storageConnections, storageProvider } from "./storagePolicy.js";
import { getDb } from "./db.js";
import { eventVideoBackend, getGoogleDriveUsage, headObject, resolveStorageChain } from "./objectStorage.js";
import { accountUsage } from "./plans.js";
import { chainCapacity, estimateRetention } from "./storageRetention.js";
import { R2_FREE_QUOTA_BYTES } from "./storageQuota.js";

const MAX_LIST_PAGES = 100;
// Each s3/gdrive object costs one HEAD to the customer's storage. Past this many
// keys per backend the dashboard summary would take minutes and hammer the
// provider (Google Drive rate-limits), so only the newest keys are measured.
const MAX_HEAD_KEYS = 100;


function emptyBackend(backend) {
  return {
    backend,
    eventCount: 0,
    referencedObjects: 0,
    objectCount: 0,
    totalBytes: 0,
    imageCount: 0,
    imageBytes: 0,
    videoCount: 0,
    videoBytes: 0,
    missingObjects: 0,
    unavailable: false,
    error: "",
    // Only the shared free-tier R2 bucket is quota-capped and auto-rotated
    // (see storageQuota.js); s3/gdrive are the paid, unlimited backends.
    quotaBytes: backend === "r2" ? R2_FREE_QUOTA_BYTES : null,
  };
}

function emptyBucket(siteId, siteName, camera, cameraName) {
  return {
    siteId,
    siteName: siteName || siteId || "Không xác định",
    camera,
    cameraName: cameraName || camera || "Không xác định",
    events: 0,
    images: 0,
    imageBytes: 0,
    videos: 0,
    videoBytes: 0,
    missingObjects: 0,
  };
}

export async function storageUsage(env, accountId) {
  const result = await getDb(env, "_lib.storageUsage").execute({
    sql: `SELECT events.id, events.site_id, events.camera, events.image_key, events.video_key,
                 events.video_status, events.storage_backend, events.video_storage_backend,
                 sites.name AS site_name, cameras.name AS camera_name
          FROM events
          LEFT JOIN sites ON sites.id = events.site_id AND sites.account_id = events.account_id
          LEFT JOIN cameras ON cameras.site_id = events.site_id
                           AND cameras.stream = events.camera
                           AND cameras.account_id = events.account_id
          WHERE events.account_id = ?
          ORDER BY events.id DESC`,
    args: [accountId],
  });

  const connections = storageConnections(await getIntegration(env, accountId, "storage"));
  const BACKENDS = [...new Set([
    "r2",
    ...connections.map(item => item.id),
    ...result.rows.flatMap(row => [row.storage_backend || "r2", eventVideoBackend(row)]),
  ])];
  const objects = new Map();
  const unmeasured = new Set();
  const backendUsage = new Map(BACKENDS.map((backend) => [backend, emptyBackend(backend)]));
  let cursor;
  let truncated = false;
  if (env.EVENTS_BUCKET) {
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const listed = await env.EVENTS_BUCKET.list({ prefix: `${accountId}/`, limit: 1000, cursor });
      for (const object of listed.objects) objects.set(`r2:${object.key}`, Number(object.size || 0));
      if (!listed.truncated) break;
      cursor = listed.cursor;
      if (page === MAX_LIST_PAGES - 1) truncated = true;
    }
  }

  for (const backend of BACKENDS.filter(id => id !== "r2")) {
    const allKeys = [...new Set(result.rows.flatMap((row) => {
      const matched = [];
      if ((row.storage_backend || "r2") === backend && row.image_key) matched.push(String(row.image_key));
      if (eventVideoBackend(row) === backend && row.video_key) matched.push(String(row.video_key));
      return matched;
    }))];
    const keys = allKeys.slice(0, MAX_HEAD_KEYS);
    if (allKeys.length > keys.length) {
      truncated = true;
      for (const key of allKeys.slice(MAX_HEAD_KEYS)) unmeasured.add(`${backend}:${key}`);
    }
    try {
      for (let offset = 0; offset < keys.length; offset += 20) {
        await Promise.all(keys.slice(offset, offset + 20).map(async (key) => {
          const object = await headObject(env, accountId, backend, key);
          if (object) objects.set(`${backend}:${key}`, Number(object.size || 0));
        }));
      }
    } catch (error) {
      const usage = backendUsage.get(backend);
      usage.unavailable = true;
      usage.error = error?.message || `Không kết nối được ${backend}`;
    }
  }

  const linkedKeys = new Set();
  const groups = new Map();
  const summary = {
    totalBytes: 0,
    objectCount: objects.size,
    imageBytes: 0,
    imageCount: 0,
    videoBytes: 0,
    videoCount: 0,
    eventCount: result.rows.length,
    recordingCount: 0,
    videoErrorCount: 0,
    missingObjects: 0,
    orphanBytes: 0,
    orphanCount: 0,
    truncated,
  };

  for (const row of result.rows) {
    const imageBackend = BACKENDS.includes(row.storage_backend) ? row.storage_backend : "r2";
    const videoBackend = BACKENDS.includes(eventVideoBackend(row)) ? eventVideoBackend(row) : imageBackend;
    backendUsage.get(imageBackend).eventCount += 1;
    const groupKey = `${row.site_id || ""}\u0000${row.camera || ""}`;
    if (!groups.has(groupKey)) groups.set(groupKey, emptyBucket(row.site_id, row.site_name, row.camera, row.camera_name));
    const group = groups.get(groupKey);
    group.events += 1;
    if (row.video_status === "recording") summary.recordingCount += 1;
    if (row.video_status === "error") summary.videoErrorCount += 1;

    for (const [kind, key, backend] of [["image", row.image_key, imageBackend], ["video", row.video_key, videoBackend]]) {
      if (!key) continue;
      const usage = backendUsage.get(backend);
      usage.referencedObjects += 1;
      const objectKey = `${backend}:${String(key)}`;
      linkedKeys.add(objectKey);
      if (!objects.has(objectKey)) {
        if (unmeasured.has(objectKey)) continue;
        if (!usage.unavailable) {
          summary.missingObjects += 1;
          group.missingObjects += 1;
          usage.missingObjects += 1;
        }
        continue;
      }
      const bytes = objects.get(objectKey);
      summary.totalBytes += bytes;
      summary[`${kind}Bytes`] += bytes;
      summary[`${kind}Count`] += 1;
      group[`${kind}Bytes`] += bytes;
      group[`${kind}s`] += 1;
      usage.totalBytes += bytes;
      usage[`${kind}Bytes`] += bytes;
      usage[`${kind}Count`] += 1;
    }
  }

  for (const [key, bytes] of objects) {
    if (linkedKeys.has(key)) continue;
    summary.orphanCount += 1;
    summary.orphanBytes += bytes;
    summary.totalBytes += bytes;
    const backend = key.slice(0, key.indexOf(":"));
    const usage = backendUsage.get(backend);
    if (usage) usage.totalBytes += bytes;
  }

  for (const [key] of objects) {
    const backend = key.slice(0, key.indexOf(":"));
    const usage = backendUsage.get(backend);
    if (usage) usage.objectCount += 1;
  }

  for (const [id, usage] of backendUsage) {
    usage.provider = storageProvider(id);
    usage.name = connections.find(item => item.id === id)?.name || id;
    if (usage.provider === "gdrive") {
      try { usage.driveQuota = await getGoogleDriveUsage(env, accountId, id); }
      catch { usage.quotaError = "Không đọc được dung lượng tài khoản Google. Thử kết nối lại Drive."; }
    }
  }

  const retention = await retentionEstimate(env, accountId, summary, [...backendUsage.values()]);

  return {
    ...summary,
    retention,
    backends: BACKENDS.map((backend) => backendUsage.get(backend)),
    cameras: [...groups.values()].sort((a, b) => b.imageBytes + b.videoBytes - a.imageBytes - a.videoBytes),
    measuredAt: new Date().toISOString(),
  };
}

const RATE_WINDOW_DAYS = 3;

async function retentionEstimate(env, accountId, summary, backends) {
  try {
    const [chain, plan, recent] = await Promise.all([
      resolveStorageChain(env, accountId),
      accountUsage(env, accountId),
      getDb(env, "_lib.storageUsage").execute({
        sql: `SELECT COUNT(video_key) AS videos FROM events
              WHERE account_id = ? AND timestamp >= CURRENT_TIMESTAMP - (? * INTERVAL '1 day')`,
        args: [accountId, RATE_WINDOW_DAYS],
      }),
    ]);
    const avgVideo = summary.videoCount ? summary.videoBytes / summary.videoCount : 0;
    const dailyVideoBytes = (Number(recent.rows[0]?.videos) || 0) / RATE_WINDOW_DAYS * avgVideo;
    const { capacityBytes, nonVideoBytes, partial } = chainCapacity(chain, backends, R2_FREE_QUOTA_BYTES);
    return estimateRetention({ capacityBytes, nonVideoBytes, dailyVideoBytes, configuredDays: plan.videoRetentionDays, partial });
  } catch {
    return { status: "unknown", maxDays: null };
  }
}
