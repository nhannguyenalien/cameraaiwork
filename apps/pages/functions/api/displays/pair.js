import { getDb } from "../../_lib/db.js";
import { errorJson, json, withErrorHandling } from "../../_lib/http.js";
import { getCamera } from "../../_lib/sites.js";

const attempts = new Map();

export const onRequestPost = withErrorHandling(async ({ request, env, data }) => {
  if (request.headers.get("Origin") !== new URL(request.url).origin) return errorJson("Yêu cầu không hợp lệ", 403);
  const { code, site, camera, sleepMinutes = 2 } = await request.json();
  if (typeof code !== "string" || !/^\d{6}$/.test(code) ||
      typeof site !== "string" || typeof camera !== "string" ||
      !Number.isInteger(sleepMinutes) || sleepMinutes < 1 || sleepMinutes > 60) {
    return errorJson("Nhập mã 6 số và thời gian ngủ từ 1 đến 60 phút");
  }
  if (!await getCamera(env, data.accountId, site, camera)) return errorJson("Không tìm thấy camera", 404);

  const now = Date.now();
  const recent = (attempts.get(data.accountId) || []).filter(time => now - time < 60000);
  if (recent.length >= 10) return errorJson("Thử lại sau một phút", 429);
  recent.push(now);
  attempts.set(data.accountId, recent);
  setTimeout(() => {
    if (attempts.get(data.accountId) === recent) attempts.delete(data.accountId);
  }, 60000).unref?.();

  const db = getDb(env, "displays");
  const result = await db.execute({
    sql: `UPDATE camera_displays SET account_id = ?, site_id = ?, camera_id = ?, sleep_minutes = ?, pair_code = NULL
          WHERE pair_code = ? AND account_id IS NULL AND expires_at > CURRENT_TIMESTAMP RETURNING id`,
    args: [data.accountId, site, camera, sleepMinutes, code],
  });
  return result.rows.length ? json({ paired: true }) : errorJson("Mã đã hết hạn hoặc đã dùng", 404);
});

export const onRequestDelete = withErrorHandling(async ({ request, env, data }) => {
  const url = new URL(request.url);
  if (request.headers.get("Origin") !== url.origin) return errorJson("Yêu cầu không hợp lệ", 403);
  await getDb(env, "displays").execute({
    sql: "DELETE FROM camera_displays WHERE account_id = ? AND site_id = ? AND camera_id = ?",
    args: [data.accountId, url.searchParams.get("site"), url.searchParams.get("camera")],
  });
  return json({ revoked: true });
});
