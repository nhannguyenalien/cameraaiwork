import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { pgliteClient } from "./helpers/pgliteClient.mjs";
import { clearGoogleTokenCache, refreshGoogleAccessToken } from "../functions/_lib/googleAuth.js";
import { deleteGoogleDrive, directDriveFileId, getGoogleDrive, headGoogleDrive, putGoogleDriveDirect } from "../functions/_lib/googleDrive.js";
import { clearPlatformFolderCache } from "../functions/_lib/objectStorage.js";
import { archiveHotVideosToPlatformDrive, PLATFORM_ARCHIVE_STATEMENTS } from "../functions/_lib/platformArchive.js";
import { cleanupExpiredVideos } from "../functions/_lib/videoRetention.js";
import { onRequestGet as getVideo } from "../functions/api/events/[id]/video.js";

function memoryR2(initial = {}) {
  const store = new Map(Object.entries(initial).map(([k, v]) => [k, new Uint8Array(v)]));
  return {
    store,
    async get(key) {
      const bytes = store.get(key);
      if (!bytes) return null;
      return {
        body: bytes,
        size: bytes.byteLength,
        httpMetadata: { contentType: key.endsWith(".jpg") ? "image/jpeg" : "video/mp4" },
        async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); },
      };
    },
    async head(key) {
      const bytes = store.get(key);
      return bytes ? { size: bytes.byteLength, httpMetadata: { contentType: "video/mp4" } } : null;
    },
    async delete(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k);
    },
    async list() {
      return { objects: [...store.entries()].map(([key, b]) => ({ key, size: b.byteLength })), truncated: false };
    },
  };
}

test("directDriveFileId skips search queries on HEAD/GET/DELETE and uploads directly", async (t) => {
  assert.equal(directDriveFileId("gdrive:abc_123-XYZ"), "abc_123-XYZ");
  assert.equal(directDriveFileId("acct/1.mp4"), null);

  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || "GET" });
    if (u.includes("uploadType=resumable")) return new Response(null, { status: 200, headers: { location: "https://upload.local/direct" } });
    if (u === "https://upload.local/direct") return Response.json({ id: "file_99", size: "4" });
    if (u.includes("/files/file_99?fields=")) return Response.json({ id: "file_99", name: "event-1.mp4", mimeType: "video/mp4", size: "4" });
    if (u.includes("/files/file_99?alt=media")) return new Response(new Uint8Array([1, 2, 3, 4]), { headers: { "content-type": "video/mp4", "content-length": "4" } });
    if (init.method === "DELETE" && u.includes("/files/file_99?")) return new Response(null, { status: 204 });
    throw new Error(`Unexpected fetch: ${init.method || "GET"} ${u}`);
  });

  const config = { accessToken: "tok", folderId: "root_folder" };
  const uploaded = await putGoogleDriveDirect(config, {
    key: "acc/1.mp4", name: "event-1.mp4", parentId: "shard_folder", body: new Uint8Array([1, 2, 3, 4]), contentType: "video/mp4",
  });
  assert.deepEqual(uploaded, { id: "file_99", key: "gdrive:file_99", size: 4 });
  assert.equal((await headGoogleDrive(config, uploaded.key)).size, "4");
  assert.equal((await (await getGoogleDrive(config, uploaded.key)).arrayBuffer()).byteLength, 4);
  await deleteGoogleDrive(config, uploaded.key);
  assert.equal(calls.some((c) => c.url.includes("?q=")), false, "must never call Drive search API for direct IDs");
});

test("refreshGoogleAccessToken caches token until expiry", async (t) => {
  clearGoogleTokenCache();
  let tokenCalls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    tokenCalls += 1;
    return Response.json({ access_token: `tok-${tokenCalls}`, expires_in: 3600 });
  });
  const env = { GOOGLE_OAUTH_CLIENT_ID: "cid", GOOGLE_OAUTH_CLIENT_SECRET: "csec" };
  assert.equal(await refreshGoogleAccessToken(env, "rt-cache-test"), "tok-1");
  assert.equal(await refreshGoogleAccessToken(env, "rt-cache-test"), "tok-1");
  assert.equal(tokenCalls, 1);
  clearGoogleTokenCache();
});

test("Hot R2 -> Cold Platform Drive archive moves aged videos, streams via direct ID, and cleans up on expiry", async (t) => {
  clearGoogleTokenCache();
  clearPlatformFolderCache();

  const pg = new PGlite();
  t.after(() => pg.close());
  const schema = await readFile(new URL("../schema.sql", import.meta.url), "utf8");
  await pg.exec(schema);
  for (const stmt of PLATFORM_ARCHIVE_STATEMENTS) await pg.exec(stmt);

  await pg.query("INSERT INTO accounts (id, name, email, plan, subscription_status) VALUES ('acc-1', 'Test', 't@example.com', 'free', 'inactive')");
  // Aged video (> 24h) -> should be archived to platform_gdrive while image stays on r2
  const aged = await pg.query(`
    INSERT INTO events (account_id, site_id, camera, timestamp, image_key, video_key, storage_backend, video_status)
    VALUES ('acc-1', 'st-1', 'cam-1', CURRENT_TIMESTAMP - INTERVAL '2 days', 'acc-1/img1.jpg', 'acc-1/vid1.mp4', 'r2', 'ready')
    RETURNING id
  `);
  // Recent video (< 1h) -> must remain hot on r2
  const hot = await pg.query(`
    INSERT INTO events (account_id, site_id, camera, timestamp, image_key, video_key, storage_backend, video_status)
    VALUES ('acc-1', 'st-1', 'cam-1', CURRENT_TIMESTAMP - INTERVAL '30 minutes', 'acc-1/img2.jpg', 'acc-1/vid2.mp4', 'r2', 'ready')
    RETURNING id
  `);
  // Expired archived video (> 10 days) -> should be deleted from platform_gdrive by retention
  const expired = await pg.query(`
    INSERT INTO events (account_id, site_id, camera, timestamp, image_key, video_key, storage_backend, video_storage_backend, video_status)
    VALUES ('acc-1', 'st-1', 'cam-1', CURRENT_TIMESTAMP - INTERVAL '10 days', 'acc-1/img3.jpg', 'gdrive:old_drive_file', 'r2', 'platform_gdrive', 'ready')
    RETURNING id
  `);

  const r2 = memoryR2({
    "acc-1/img1.jpg": [9, 9],
    "acc-1/vid1.mp4": [10, 20, 30, 40, 50],
    "acc-1/img2.jpg": [8, 8],
    "acc-1/vid2.mp4": [1, 2, 3],
  });

  const driveFiles = new Map([["old_drive_file", new Uint8Array([7, 7, 7])]]);
  const folders = new Map();
  let folderSeq = 1;
  let fileSeq = 1;

  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const u = String(url);
    if (u.includes("oauth2.googleapis.com/token")) {
      return Response.json({ access_token: "platform-tok", expires_in: 3600 });
    }
    if (u.includes("/drive/v3/files?q=")) {
      return Response.json({ files: [] });
    }
    if (u.includes("/drive/v3/files?fields=id") && init.method === "POST") {
      const body = JSON.parse(init.body);
      const id = `fld_${folderSeq++}`;
      folders.set(id, body);
      return Response.json({ id });
    }
    if (u.includes("uploadType=resumable")) {
      return new Response(null, { status: 200, headers: { location: `https://upload.local/f${fileSeq}` } });
    }
    if (u.startsWith("https://upload.local/")) {
      const id = `drv_${fileSeq++}`;
      const buf = new Uint8Array(init.body);
      driveFiles.set(id, buf);
      return Response.json({ id, size: String(buf.byteLength) });
    }
    const directMeta = u.match(/\/drive\/v3\/files\/([^?]+)\?fields=/);
    if (directMeta) {
      const buf = driveFiles.get(directMeta[1]);
      if (!buf) return new Response(null, { status: 404 });
      return Response.json({ id: directMeta[1], mimeType: "video/mp4", size: String(buf.byteLength) });
    }
    const directMedia = u.match(/\/drive\/v3\/files\/([^?]+)\?alt=media/);
    if (directMedia) {
      const buf = driveFiles.get(directMedia[1]);
      if (!buf) return new Response(null, { status: 404 });
      return new Response(buf, { headers: { "content-type": "video/mp4", "content-length": String(buf.byteLength) } });
    }
    const directDel = u.match(/\/drive\/v3\/files\/([^?]+)\?/);
    if (directDel && init.method === "DELETE") {
      driveFiles.delete(directDel[1]);
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected fetch: ${init.method || "GET"} ${u}`);
  });

  const env = {
    DB_CLIENT: pgliteClient(pg),
    EVENTS_BUCKET: r2,
    GOOGLE_OAUTH_CLIENT_ID: "cid",
    GOOGLE_OAUTH_CLIENT_SECRET: "csec",
    PLATFORM_GDRIVE_REFRESH_TOKEN: "platform-rt",
    PLATFORM_GDRIVE_FOLDER_ID: "root_5tb_folder",
    PLATFORM_ARCHIVE_AGE_HOURS: "12",
  };

  // 1) Archive aged videos from R2 -> platform_gdrive
  const result = await archiveHotVideosToPlatformDrive(env);
  assert.equal(result.enabled, true);
  assert.equal(result.archived, 1);
  assert.equal(result.bytesMoved, 5);
  assert.equal(result.errors, 0);

  // Verify R2: aged video deleted, aged image KEPT, hot video KEPT
  assert.equal(r2.store.has("acc-1/vid1.mp4"), false);
  assert.equal(r2.store.has("acc-1/img1.jpg"), true);
  assert.equal(r2.store.has("acc-1/vid2.mp4"), true);

  // Verify DB: aged event points video to platform_gdrive + gdrive:<id>, image stays r2
  const agedRow = (await pg.query("SELECT image_key, video_key, storage_backend, video_storage_backend FROM events WHERE id = $1", [aged.rows[0].id])).rows[0];
  assert.equal(agedRow.storage_backend, "r2");
  assert.equal(agedRow.video_storage_backend, "platform_gdrive");
  assert.equal(agedRow.video_key, "gdrive:drv_1");
  assert.equal(agedRow.image_key, "acc-1/img1.jpg");

  // Hot event untouched
  const hotRow = (await pg.query("SELECT video_key, video_storage_backend FROM events WHERE id = $1", [hot.rows[0].id])).rows[0];
  assert.equal(hotRow.video_key, "acc-1/vid2.mp4");
  assert.equal(hotRow.video_storage_backend, null);

  // 2) Playback streams archived video transparently from platform_gdrive
  const videoRes = await getVideo({
    request: new Request(`https://app.local/api/events/${aged.rows[0].id}/video`),
    params: { id: String(aged.rows[0].id) },
    env,
    data: { accountId: "acc-1" },
  });
  assert.equal(videoRes.status, 200);
  assert.deepEqual(new Uint8Array(await videoRes.arrayBuffer()), new Uint8Array([10, 20, 30, 40, 50]));

  // 3) Retention cleanup deletes expired platform_gdrive video from Drive
  const retention = await cleanupExpiredVideos(env);
  assert.equal(retention.deleted, 1);
  assert.equal(driveFiles.has("old_drive_file"), false);
  const expiredRow = (await pg.query("SELECT video_key, video_status FROM events WHERE id = $1", [expired.rows[0].id])).rows[0];
  assert.equal(expiredRow.video_key, null);
  assert.equal(expiredRow.video_status, "expired");
});
