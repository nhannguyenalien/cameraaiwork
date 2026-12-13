import { detectPerson } from "../../../../_lib/detection.js";
import { getFrame } from "../../../../_lib/go2rtc.js";
import { errorJson, json, withErrorHandling } from "../../../../_lib/http.js";
import { getCamera, getSite } from "../../../../_lib/sites.js";

export const onRequestGet = withErrorHandling(async ({ params, env, data }) => {
  const [site, camera] = await Promise.all([
    getSite(env, data.accountId, params.site),
    getCamera(env, data.accountId, params.site, params.camera),
  ]);
  if (!site || !camera) return errorJson("Không tìm thấy camera", 404);
  if (!site.relay_url) return errorJson("Camera chưa có relay", 503);

  // Bound capture and inference together. Only normalized positions leave this API.
  const signal = AbortSignal.timeout(6000);
  let detection;
  try {
    const frame = await getFrame(env, site, camera.stream, { signal });
    detection = await detectPerson(env, site, frame, { includePosition: true, signal });
  } catch {
    return errorJson("Không lấy được vị trí từ camera", 503);
  }
  const { personBoxes, imageWidth, imageHeight } = detection;
  if (!Array.isArray(personBoxes) || !Number.isFinite(imageWidth) || imageWidth <= 0 ||
      !Number.isFinite(imageHeight) || imageHeight <= 0) {
    return errorJson("AI worker chưa trả tọa độ người hoặc đang mất kết nối", 503);
  }

  const targets = [];
  for (const box of personBoxes) {
    const { x1, y1, x2, y2, confidence } = box ?? {};
    if (![x1, y1, x2, y2].every(Number.isFinite) || x2 <= x1 || y2 <= y1) continue;
    targets.push({
      x: Math.min(1, Math.max(0, ((x1 + x2) / 2) / imageWidth)),
      y: Math.min(1, Math.max(0, ((y1 + y2) / 2) / imageHeight)),
      confidence: Number.isFinite(confidence) ? confidence : 0,
    });
  }
  targets.sort((a, b) => b.confidence - a.confidence);
  return json({
    securityLevel: camera.security_level === "high" ? "high" : "normal",
    targets: targets.slice(0, 12).map(({ x, y }) => ({ x, y })),
  }, { headers: { "Cache-Control": "private, no-store" } });
});
