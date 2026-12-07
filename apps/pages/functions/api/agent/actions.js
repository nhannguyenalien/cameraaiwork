import { actionCatalog, requiresAgentConfirmation, validateAgentAction } from "../../_lib/agentActions.js";
import { errorJson, json, withErrorHandling } from "../../_lib/http.js";
import { onRequestGet as listCameras } from "../cameras/index.js";
import { onRequestGet as listPeople } from "../people/index.js";
import { onRequestGet as listEvents } from "../events/index.js";
import { onRequestGet as cameraStatus } from "../cameras/[site]/[camera]/status.js";
import { onRequestGet as cameraConfig, onRequestPut as updateCameraConfig } from "../cameras/[site]/[camera]/config.js";
import { onRequestPost as createLiveLink } from "../cameras/[site]/[camera]/live.js";
import { onRequestPatch as labelPerson } from "../people/[id].js";
import { onRequestPatch as setRecording } from "../cameras/[site]/[camera]/settings.js";
import { onRequestPost as moveCamera } from "../cameras/[site]/[camera]/ptz.js";
import { onRequestGet as listSites } from "../sites/index.js";
import { onRequestPost as scanCameras } from "../sites/[id]/discover.js";
import { onRequestPost as addCamera } from "../sites/[id]/cameras/index.js";
import { onRequestGet as cameraSnapshot } from "../cameras/[site]/[camera]/snapshot.js";
import { onRequestGet as eventImage } from "../events/[id]/image.js";
import { onRequestGet as eventVideo } from "../events/[id]/video.js";
import { getDb } from "../../_lib/db.js";
import { getCamera, listCameras as listAccountCameras } from "../../_lib/sites.js";

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_VIDEO_BYTES = 15 * 1024 * 1024;

function bytesToBase64(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)));
  }
  return btoa(binary);
}

async function mediaPayload(response, kind, question, source) {
  if (!response.ok) return response;
  const maximum = kind === "video" ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
  const declaredSize = Number(response.headers.get("content-length") || 0);
  if (declaredSize > maximum) return errorJson(`${kind === "video" ? "Video" : "Ảnh"} vượt giới hạn ${Math.round(maximum / 1024 / 1024)}MB`, 413);
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > maximum) return errorJson(`${kind === "video" ? "Video" : "Ảnh"} vượt giới hạn ${Math.round(maximum / 1024 / 1024)}MB`, 413);
  const mimeType = response.headers.get("content-type")?.split(";")[0] || (kind === "video" ? "video/mp4" : "image/jpeg");
  return json({
    __agentMedia: {
      kind, mimeType, data: bytesToBase64(new Uint8Array(buffer)), source, size: buffer.byteLength,
      question: String(question || (kind === "video" ? "Hãy mô tả video, các sự kiện và mốc thời gian đáng chú ý." : "Hãy mô tả chính xác những gì nhìn thấy trong ảnh.")).slice(0, 500),
    },
  });
}

export const onRequestGet = withErrorHandling(async () => json({ actions: actionCatalog() }));

function requestWithJson(request, method, body) {
  const headers = new Headers(request.headers);
  headers.set("content-type", "application/json");
  return new Request(request.url, { method, headers, body: JSON.stringify(body) });
}

function eventRequest(request, args) {
  const url = new URL(request.url);
  url.pathname = "/api/events";
  for (const key of ["limit", "from", "to", "camera", "type", "acknowledged"]) {
    if (args[key] !== undefined && args[key] !== null && args[key] !== "") url.searchParams.set(key, String(args[key]));
  }
  if (args.personId) url.searchParams.set("person", String(args.personId));
  return new Request(url, { method: "GET", headers: request.headers });
}

function peopleRequest(request, args = {}) {
  const url = new URL(request.url);
  url.pathname = "/api/people";
  url.search = "";
  const limit = Number.isInteger(Number(args.limit)) ? Math.max(1, Math.min(Number(args.limit), 50)) : 20;
  url.searchParams.set("limit", String(limit));
  if (args.filter && ["all", "named", "unnamed"].includes(args.filter)) url.searchParams.set("filter", args.filter);
  if (typeof args.search === "string" && args.search.trim()) url.searchParams.set("search", args.search.trim().slice(0, 100));
  return new Request(url, { method: "GET", headers: request.headers });
}

async function checkCamerasHealth(request, env, data, args = {}) {
  const allCameras = await listAccountCameras(env, data.accountId);
  const filtered = (Array.isArray(allCameras) ? allCameras : [])
    .filter((cam) => !args.siteId || cam.site_id === args.siteId)
    .slice(0, 30);
  if (!filtered.length) {
    return json({ total: 0, online: 0, offline: 0, cameras: [] });
  }
  const checks = await Promise.all(filtered.map(async (cam) => {
    try {
      const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 5000));
      const res = await Promise.race([
        cameraStatus({ request, env, data, params: { site: cam.site_id, camera: cam.id } }),
        timeoutPromise,
      ]);
      const body = await res.json().catch(() => ({}));
      const online = res.ok && Boolean(body.online ?? body.relayOnline ?? body.cameraOnline ?? true);
      return {
        siteId: cam.site_id,
        siteName: cam.site_name || cam.site_id,
        cameraId: cam.id,
        name: cam.name || cam.stream,
        stream: cam.stream,
        online,
        ptzSupported: Boolean(body.ptzSupported ?? body.ptz?.supported),
        recordOnPerson: Boolean(cam.record_on_person),
        ...(res.ok ? {} : { error: body.error || `HTTP ${res.status}` }),
      };
    } catch (error) {
      return {
        siteId: cam.site_id,
        siteName: cam.site_name || cam.site_id,
        cameraId: cam.id,
        name: cam.name || cam.stream,
        stream: cam.stream,
        online: false,
        ptzSupported: false,
        recordOnPerson: Boolean(cam.record_on_person),
        error: String(error?.message || "offline").slice(0, 120),
      };
    }
  }));
  const online = checks.filter((c) => c.online).length;
  return json({
    total: checks.length,
    online,
    offline: checks.length - online,
    cameras: checks,
  });
}

async function summarizeEvents(env, accountId, args) {
  const conditions = ["e.account_id = ?", "e.timestamp >= ?", "e.timestamp <= ?", "LOWER(COALESCE(e.type, '')) = 'person'"];
  const values = [accountId, args.from, args.to];
  if (args.siteId) { conditions.push("e.site_id = ?"); values.push(args.siteId); }
  if (args.camera) { conditions.push("e.camera = ?"); values.push(args.camera); }
  const db = getDb(env, "api.agent.actions");
  const whereClause = conditions.join(" AND ");
  const [summaryResult, peopleResult, cameraResult] = await Promise.all([
    db.execute({
      sql: `WITH filtered_events AS (
              SELECT e.* FROM events e WHERE ${whereClause}
            ), event_counts AS (
              SELECT filtered_events.id, filtered_events.timestamp,
                     CASE WHEN COUNT(ep.person_id) > 0 THEN COUNT(ep.person_id)
                          WHEN filtered_events.person_id IS NOT NULL THEN 1 ELSE 0 END AS appearance_count
              FROM filtered_events
              LEFT JOIN event_people ep ON ep.event_id = filtered_events.id
              GROUP BY filtered_events.id, filtered_events.timestamp, filtered_events.person_id
            ), identities AS (
              SELECT ep.person_id FROM event_people ep JOIN filtered_events fe ON fe.id = ep.event_id
              UNION
              SELECT person_id FROM filtered_events WHERE person_id IS NOT NULL
            )
            SELECT COUNT(*)::int AS person_event_count,
                   (SELECT COUNT(*)::int FROM identities) AS unique_recognized_people,
                   COALESCE(SUM(appearance_count), 0)::int AS recognized_person_appearances,
                   MIN(timestamp) AS first_detection_at,
                   MAX(timestamp) AS last_detection_at
            FROM event_counts`,
      args: values,
    }),
    db.execute({
      sql: `WITH filtered_events AS (
              SELECT e.id, e.timestamp, e.camera, e.site_id, e.person_id
              FROM events e WHERE ${whereClause}
            ), event_identities AS (
              SELECT fe.id AS event_id, fe.timestamp, fe.camera, ep.person_id
              FROM filtered_events fe JOIN event_people ep ON ep.event_id = fe.id
              UNION
              SELECT fe.id AS event_id, fe.timestamp, fe.camera, fe.person_id
              FROM filtered_events fe WHERE fe.person_id IS NOT NULL
            )
            SELECT ei.person_id AS id, p.label,
                   COUNT(DISTINCT ei.event_id)::int AS appearances,
                   MIN(ei.timestamp) AS first_seen_at,
                   MAX(ei.timestamp) AS last_seen_at,
                   array_agg(DISTINCT ei.camera) AS cameras
            FROM event_identities ei
            LEFT JOIN people p ON p.id = ei.person_id AND p.account_id = ?
            GROUP BY ei.person_id, p.label
            ORDER BY MAX(ei.timestamp) DESC
            LIMIT 25`,
      args: [...values, accountId],
    }),
    db.execute({
      sql: `SELECT e.camera, COALESCE(c.name, e.camera) AS camera_name, COUNT(*)::int AS event_count
            FROM events e
            LEFT JOIN cameras c ON c.site_id = e.site_id AND c.stream = e.camera AND c.account_id = e.account_id
            WHERE ${whereClause}
            GROUP BY e.camera, c.name
            ORDER BY event_count DESC
            LIMIT 20`,
      args: values,
    }),
  ]);
  const row = summaryResult.rows[0] || {};
  const peopleRows = peopleResult.rows || [];
  const namedPeople = peopleRows
    .filter((p) => p.label && String(p.label).trim())
    .map((p) => ({
      id: p.id,
      label: p.label,
      appearances: Number(p.appearances || 0),
      firstSeenAt: p.first_seen_at,
      lastSeenAt: p.last_seen_at,
      cameras: Array.isArray(p.cameras) ? p.cameras : [],
    }));
  const unnamedRows = peopleRows.filter((p) => !p.label || !String(p.label).trim());
  const byCamera = (cameraResult.rows || []).map((c) => ({
    camera: c.camera_name || c.camera,
    stream: c.camera,
    eventCount: Number(c.event_count || 0),
  }));
  return json({
    range: { from: args.from, to: args.to },
    personEventCount: Number(row.person_event_count || 0),
    uniqueRecognizedPeople: Number(row.unique_recognized_people || 0),
    recognizedPersonAppearances: Number(row.recognized_person_appearances || 0),
    firstDetectionAt: row.first_detection_at || null,
    lastDetectionAt: row.last_detection_at || null,
    namedPeople,
    unnamedPeopleCount: unnamedRows.length,
    unnamedAppearances: unnamedRows.reduce((sum, p) => sum + Number(p.appearances || 0), 0),
    byCamera,
    note: "personEventCount là số event camera xác nhận có người; uniqueRecognizedPeople là số person ID khác nhau; recognizedPersonAppearances là tổng khuôn mặt gắn với event.",
  });
}

export async function executeAgentAction(action, args, context) {
  const { request, env, data } = context;
  const cameraParams = { site: args.siteId, camera: args.cameraId };
  switch (action) {
    case "list_sites": return listSites({ request, env, data, params: {} });
    case "scan_cameras": return scanCameras({ request, env, data, params: { id: args.siteId } });
    case "add_camera": {
      const { siteId: _siteId, ...camera } = args;
      return addCamera({ request: requestWithJson(request, "POST", camera), env, data, params: { id: args.siteId } });
    }
    case "list_cameras": return listCameras({ request, env, data, params: {} });
    case "list_people": return listPeople({ request: peopleRequest(request, args), env, data, params: {} });
    case "list_recent_events": return listEvents({ request: eventRequest(request, args), env, data, params: {} });
    case "summarize_events": return summarizeEvents(env, data.accountId, args);
    case "check_cameras_health": return checkCamerasHealth(request, env, data, args);
    case "camera_status": return cameraStatus({ request, env, data, params: cameraParams });
    case "camera_config": return cameraConfig({ request, env, data, params: cameraParams });
    case "get_live_link": return createLiveLink({ request, env, data, params: cameraParams });
    case "get_snapshot_link": {
      const camera = await getCamera(env, data.accountId, args.siteId, args.cameraId);
      if (!camera) return errorJson("Camera not found", 404);
      const url = new URL(request.url);
      url.pathname = `/api/cameras/${encodeURIComponent(args.siteId)}/${encodeURIComponent(args.cameraId)}/snapshot`;
      url.search = "";
      return json({ url: url.toString(), authenticationRequired: true });
    }
    case "inspect_camera_snapshot": return mediaPayload(
      await cameraSnapshot({ request, env, data, params: cameraParams }), "image", args.question,
      { type: "camera_snapshot", siteId: args.siteId, cameraId: args.cameraId },
    );
    case "inspect_event_media": {
      const handler = args.mediaType === "video" ? eventVideo : eventImage;
      const mediaResponse = await handler({ request, env, data, params: { id: args.eventId } });
      return mediaPayload(mediaResponse, args.mediaType, args.question, { type: "event", eventId: args.eventId });
    }
    case "label_person": return labelPerson({ request: requestWithJson(request, "PATCH", { label: args.label }), env, data, params: { id: args.personId } });
    case "set_recording": return setRecording({ request: requestWithJson(request, "PATCH", { recordOnPerson: args.recordOnPerson }), env, data, params: cameraParams });
    case "move_camera": {
      const { command, siteId: _siteId, cameraId: _cameraId, ...options } = args;
      return moveCamera({ request: requestWithJson(request, "POST", { ...options, action: command }), env, data, params: cameraParams });
    }
    case "update_camera_config": return updateCameraConfig({ request: requestWithJson(request, "PUT", args.config), env, data, params: cameraParams });
    default: return errorJson("action không hợp lệ", 400);
  }
}

export const onRequestPost = withErrorHandling(async (context) => {
  const body = await context.request.json().catch(() => null);
  if (!body) return errorJson("Invalid JSON body", 400);
  const action = typeof body.action === "string" ? body.action.trim() : "";
  const args = body.args ?? {};
  const validationError = validateAgentAction(action, args);
  if (validationError) return errorJson(validationError, 400);

  if (requiresAgentConfirmation(action) && body.confirmed !== true) {
    return json({
      error: "Thao tác này cần xác nhận trước khi thực thi",
      requiresConfirmation: true,
      proposal: { action, args },
    }, { status: 428 });
  }
  return executeAgentAction(action, args, context);
});
