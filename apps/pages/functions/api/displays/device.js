import { getDb } from "../../_lib/db.js";
import { errorJson, json, withErrorHandling } from "../../_lib/http.js";
import { randomSecret, sha256Hex } from "../../_lib/ids.js";
import { onRequestGet as readTargets } from "../cameras/[site]/[camera]/display-targets.js";

const recentTargets = new Map();
const headers = { "Cache-Control": "no-store" };

export const onRequestPost = withErrorHandling(async ({ env, request }) => {
  const origin = request.headers.get("Origin");
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  // The browser knows the public origin even when a TLS proxy forwards an internal URL.
  const sameOrigin = fetchSite ? fetchSite === "same-origin" : origin === new URL(request.url).origin;
  if (!origin || origin === "null" || !sameOrigin) return errorJson("Yêu cầu không hợp lệ", 403);
  const db = getDb(env, "displays");
  const token = randomSecret();
  const id = await sha256Hex(token);
  await db.execute("DELETE FROM camera_displays WHERE account_id IS NULL AND expires_at <= CURRENT_TIMESTAMP");
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
    const result = await db.execute({
      sql: `INSERT INTO camera_displays (id, pair_code, expires_at)
            VALUES (?, ?, CURRENT_TIMESTAMP + INTERVAL '5 minutes')
            ON CONFLICT (pair_code) DO NOTHING RETURNING id`,
      args: [id, code],
    });
    if (result.rows.length) return json({ token, code }, { headers });
  }
  return errorJson("Chưa tạo được mã, vui lòng thử lại", 503);
});

export const onRequestGet = withErrorHandling(async context => {
  const { request, env } = context;
  const token = request.headers.get("Authorization")?.match(/^Bearer ([a-f0-9]{64})$/i)?.[1];
  if (!token) return errorJson("Thiếu quyền màn hình", 401);
  const db = getDb(env, "displays");
  const result = await db.execute({
    sql: "SELECT * FROM camera_displays WHERE id = ? AND (account_id IS NOT NULL OR expires_at > CURRENT_TIMESTAMP)",
    args: [await sha256Hex(token)],
  });
  const display = result.rows[0];
  if (!display) return errorJson("Mã ghép đã hết hạn hoặc màn hình đã bị ngắt", 404);
  if (!display.account_id) return json({ code: display.pair_code }, { headers });

  const key = JSON.stringify([display.account_id, display.site_id, display.camera_id]);
  let sample = recentTargets.get(key);
  if (!sample) {
    sample = readTargets({
      ...context,
      params: { site: display.site_id, camera: display.camera_id },
      data: { accountId: display.account_id },
    }).then(async response => ({ ok: response.ok, data: await response.json() }));
    recentTargets.set(key, sample);
    const expire = () => setTimeout(() => recentTargets.delete(key), 650);
    sample.then(expire, expire);
  }
  const target = await sample;
  return json({ ...target.data, sleepMinutes: display.sleep_minutes }, { headers, status: target.ok ? 200 : 503 });
});
