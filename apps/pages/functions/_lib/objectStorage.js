import { getIntegration } from "./integrations.js";
import { deleteS3, getS3, headS3, putS3 } from "./s3.js";
import { googleDriveUsage, googleDriveRemaining, listDriveObjects, deleteDriveFileById, deleteGoogleDrive, ensureGoogleDriveFolder, getGoogleDrive, headGoogleDrive, putGoogleDrive, putGoogleDriveDirect } from "./googleDrive.js";
import { refreshGoogleAccessToken } from "./googleAuth.js";
import { ensureR2Capacity, evictOldestVideos, MAX_DRIVE_EVICTION_ROUNDS } from "./storageQuota.js";

import { effectivePlanForAccount } from "./plans.js";
import { storagePolicy, storageConnections, storageProvider } from "./storagePolicy.js";

const PLATFORM_FOLDER_CACHE = new Map();
const MAX_PLATFORM_FOLDER_CACHE = 500;

export function clearPlatformFolderCache() {
  PLATFORM_FOLDER_CACHE.clear();
}

export function eventVideoBackend(row) {
  return row?.video_storage_backend || row?.storage_backend || "r2";
}

export function isPlatformDriveConfigured(env) {
  const hasOAuth = Boolean(
    (env?.PLATFORM_GDRIVE_CLIENT_ID || env?.GOOGLE_OAUTH_CLIENT_ID) &&
    (env?.PLATFORM_GDRIVE_CLIENT_SECRET || env?.GOOGLE_OAUTH_CLIENT_SECRET),
  );
  return Boolean(hasOAuth && env?.PLATFORM_GDRIVE_REFRESH_TOKEN && env?.PLATFORM_GDRIVE_FOLDER_ID);
}

export async function platformDriveConfig(env) {
  if (!isPlatformDriveConfigured(env)) throw new Error("Kho Google Drive cấp hệ thống chưa được cấu hình");
  const accessToken = await refreshGoogleAccessToken(env, env.PLATFORM_GDRIVE_REFRESH_TOKEN, {
    clientId: env.PLATFORM_GDRIVE_CLIENT_ID,
    clientSecret: env.PLATFORM_GDRIVE_CLIENT_SECRET,
  });
  return { accessToken, folderId: env.PLATFORM_GDRIVE_FOLDER_ID };
}

function cacheFolder(cacheKey, folderId) {
  if (PLATFORM_FOLDER_CACHE.size >= MAX_PLATFORM_FOLDER_CACHE) {
    PLATFORM_FOLDER_CACHE.delete(PLATFORM_FOLDER_CACHE.keys().next().value);
  }
  PLATFORM_FOLDER_CACHE.set(cacheKey, folderId);
  return folderId;
}

// Shards platform archive files into `<root>/<YYYY-MM>/<accountId>` so no
// single Drive folder approaches Google's ~400k items/folder ceiling.
export async function ensurePlatformFolder(config, accountId, timestamp = null, signal) {
  const date = timestamp ? new Date(timestamp) : new Date();
  const month = Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 7) : "unknown";
  const safeAccount = String(accountId || "shared").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80);

  const monthKey = `${config.folderId}/${month}`;
  let monthId = PLATFORM_FOLDER_CACHE.get(monthKey);
  if (!monthId) {
    monthId = cacheFolder(monthKey, await ensureGoogleDriveFolder(config, config.folderId, month, signal));
  }

  const accountKey = `${monthId}/${safeAccount}`;
  let accountFolderId = PLATFORM_FOLDER_CACHE.get(accountKey);
  if (!accountFolderId) {
    accountFolderId = cacheFolder(accountKey, await ensureGoogleDriveFolder(config, monthId, safeAccount, signal));
  }
  return accountFolderId;
}

export async function resolveStorageChain(env, accountId) {
  const [saved, plan] = await Promise.all([
    getIntegration(env, accountId, "storage"), effectivePlanForAccount(env, accountId),
  ]);
  return storagePolicy(saved, plan, Boolean(env.EVENTS_BUCKET)).writeChain;
}

// The account only ever holds a long-lived refresh_token (see
// functions/api/settings/storage-config/google-callback.js) — every call
// resolves it to a fresh ~1h access token on demand, so the connection
// keeps working indefinitely without the customer re-authorizing.
async function googleDriveConfig(env, accountId, backend = "gdrive") {
  const saved = await getIntegration(env, accountId, "storage");
  const config = storageConnections(saved).find(item => item.id === backend)?.config;
  if (!config?.refreshToken) throw new Error("Cấu hình Google Drive của tài khoản không còn khả dụng");
  const accessToken = await refreshGoogleAccessToken(env, config.refreshToken);
  return { accessToken, folderId: config.folderId };
}

async function s3Config(env, accountId, backend) {
  const saved = await getIntegration(env, accountId, "storage");
  const config = storageConnections(saved).find(item => item.id === backend)?.config;
  if (!config) throw new Error("Cấu hình S3 của tài khoản không còn khả dụng");
  return config;
}

export async function putObject(env, accountId, backend, key, body, contentType, signal) {
  const provider = storageProvider(backend);
  if (provider === "s3") await putS3(await s3Config(env, accountId, backend), key, body, contentType, signal);
  else if (provider === "gdrive") await putGoogleDrive(await googleDriveConfig(env, accountId, backend), key, body, contentType, signal);
  else if (provider === "platform_gdrive") {
    const config = await platformDriveConfig(env);
    const parentId = await ensurePlatformFolder(config, accountId, null, signal);
    const uploaded = await putGoogleDriveDirect(config, { key, parentId, body, contentType, signal });
    return uploaded.key;
  } else {
    if (!env.EVENTS_BUCKET) throw new Error("Kho R2 chưa được cấu hình");
    await ensureR2Capacity(env, accountId, body?.byteLength || 0);
    await env.EVENTS_BUCKET.put(key, body, { httpMetadata: { contentType } });
  }
  return key;
}

// Per-attempt ceiling for an external (network) backend so a hung S3/Drive
// origin (e.g. a dead Cloudflare Tunnel behind it) can't stall the whole
// chain — the request is aborted and the next candidate tried instead.
// R2 is a same-account Worker binding, not a network hop, so it has no
// timeout here.
const STORAGE_ATTEMPT_TIMEOUT_MS = 8000;

// Try the destinations permitted by the current plan, in configured order.
// Reading and deleting historical objects do not depend on this write policy.
export async function putObjectWithFallback(env, accountId, chain, key, body, contentType, label = "object") {
  let lastErr;
  for (const backend of chain) {
    const controller = backend === "r2" ? null : new AbortController();
    const timer = controller ? setTimeout(() => controller.abort(), STORAGE_ATTEMPT_TIMEOUT_MS) : null;
    try {
      try {
        await putObject(env, accountId, backend, key, body, contentType, controller?.signal);
      } catch (err) {
        if (!(await reclaimDriveSpace(env, accountId, backend, err, () => putObject(env, accountId, backend, key, body, contentType, controller?.signal)))) throw err;
      }
      return { key, backend };
    } catch (err) {
      lastErr = err;
      console.error(`[storage-fallback] account=${accountId} backend=${backend} upload ${label} thất bại, chuyển sang backend kế tiếp:`, err.message || err);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  throw lastErr || new Error("Không có backend lưu trữ nào khả dụng");
}

// Drive reported storageQuotaExceeded (error.status 409). Unless the customer
// opted out of autoEvict, free space by deleting their oldest clips and retry. Returns
// true once `retry` succeeds, false when not applicable or nothing more to free.
async function reclaimDriveSpace(env, accountId, backend, err, retry) {
  if (storageProvider(backend) !== "gdrive" || err?.status !== 409) return false;
  const saved = await getIntegration(env, accountId, "storage");
  if (saved?.autoEvict === false) return false; // on by default; customers can opt out
  for (let round = 0; round < MAX_DRIVE_EVICTION_ROUNDS; round += 1) {
    if (!(await evictOldestVideos(env, accountId, backend))) return false;
    try { await retry(); return true; }
    catch (error) { if (error?.status !== 409) throw error; }
  }
  return false;
}

export async function headObject(env, accountId, backend, key) {
  if (storageProvider(backend) === "s3") {
    const config = await s3Config(env, accountId, backend);
    try {
      const response = await headS3(config, key);
      return response && { size: Number(response.headers.get("content-length") || 0), contentType: response.headers.get("content-type") };
    } catch {
      // Some S3-compatible providers reject signed HEAD requests (403) even
      // though the identical signing works fine for GET. Fall back to a
      // 1-byte ranged GET and read the real size from Content-Range so
      // event video playback (which needs headObject for Range support)
      // still works against those providers.
      const response = await getS3(config, key, "bytes=0-0");
      if (!response) return null;
      const contentRange = response.headers.get("content-range");
      const size = contentRange
        ? Number(contentRange.split("/")[1])
        : Number(response.headers.get("content-length") || 0);
      return { size, contentType: response.headers.get("content-type") };
    }
  }
  if (storageProvider(backend) === "gdrive") {
    const file = await headGoogleDrive(await googleDriveConfig(env, accountId, backend), key);
    return file && { size: Number(file.size || 0), contentType: file.mimeType };
  }
  if (storageProvider(backend) === "platform_gdrive") {
    const file = await headGoogleDrive(await platformDriveConfig(env), key);
    return file && { size: Number(file.size || 0), contentType: file.mimeType };
  }
  return env.EVENTS_BUCKET?.head(key);
}

export async function getObject(env, accountId, backend, key, range) {
  if (storageProvider(backend) === "s3") {
    const response = await getS3(await s3Config(env, accountId, backend), key, range ? `bytes=${range.start}-${range.end}` : undefined);
    return response && { body: response.body, size: Number(response.headers.get("content-length") || 0), contentType: response.headers.get("content-type") };
  }
  if (storageProvider(backend) === "gdrive") {
    const response = await getGoogleDrive(await googleDriveConfig(env, accountId, backend), key, range ? `bytes=${range.start}-${range.end}` : undefined);
    return response && { body: response.body, size: Number(response.headers.get("content-length") || 0), contentType: response.headers.get("content-type") };
  }
  if (storageProvider(backend) === "platform_gdrive") {
    const response = await getGoogleDrive(await platformDriveConfig(env), key, range ? `bytes=${range.start}-${range.end}` : undefined);
    return response && { body: response.body, size: Number(response.headers.get("content-length") || 0), contentType: response.headers.get("content-type") };
  }
  const object = await env.EVENTS_BUCKET?.get(key, range ? { range: { offset: range.start, length: range.length } } : undefined);
  return object && { body: object.body, size: object.size, contentType: object.httpMetadata?.contentType };
}

export async function deleteObjects(env, accountId, backend, keys) {
  if (!keys.length) return;
  // Resolve the config once per call, not once per key — matters more now
  // that the gdrive branch does a real network token refresh.
  const provider = storageProvider(backend);
  if (provider === "s3") {
    const config = await s3Config(env, accountId, backend);
    for (const key of keys) await deleteS3(config, key);
  } else if (provider === "gdrive") {
    const config = await googleDriveConfig(env, accountId, backend);
    for (const key of keys) await deleteGoogleDrive(config, key);
  } else if (provider === "platform_gdrive") {
    const config = await platformDriveConfig(env);
    for (const key of keys) await deleteGoogleDrive(config, key);
  } else {
    if (!env.EVENTS_BUCKET) throw new Error("Kho R2 chưa được cấu hình");
    await env.EVENTS_BUCKET.delete(keys);
  }
}

export async function getGoogleDriveUsage(env, accountId, backend = "gdrive") {
  const saved = await getIntegration(env, accountId, "storage");
  const config = storageConnections(saved).find(item => item.id === backend)?.config;
  if (!config?.refreshToken) return null;
  return googleDriveUsage(await googleDriveConfig(env, accountId, backend), accountId);
}

export async function getGoogleDriveRemaining(env, accountId, backend) {
  return googleDriveRemaining(await googleDriveConfig(env, accountId, backend));
}

export async function driveInventory(env, accountId, backend) {
  return listDriveObjects(await googleDriveConfig(env, accountId, backend));
}

export async function deleteDriveFiles(env, accountId, backend, ids) {
  const config = await googleDriveConfig(env, accountId, backend);
  for (const id of ids) await deleteDriveFileById(config, id);
}
