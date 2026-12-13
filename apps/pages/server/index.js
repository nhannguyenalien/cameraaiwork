// Node entrypoint that runs the Cloudflare Pages app (functions/ + public/)
// as a plain HTTP server, e.g. on Coolify. Config comes from process.env.
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { createR2Bucket } from "./r2.js";
import { loadRoutes, matchRoute } from "./router.js";
import { createStatic, loadHeaders } from "./static.js";
import { runStorageMaintenance } from "../functions/_lib/storageGuard.js";
import { getDb } from "../functions/_lib/db.js";
import { SUMMARY_STATEMENTS, runDailySummaries } from "../functions/_lib/dailySummary.js";
import { SCENE_COLUMN_STATEMENTS as sceneColumns } from "../functions/_lib/sceneAnalysis.js";
import { PLATFORM_ARCHIVE_STATEMENTS as platformArchiveStatements } from "../functions/_lib/platformArchive.js";
import { statements as gateButlerStatements } from "../migrations/003-gate-butler.mjs";

import { statements as displayStatements } from "../migrations/004-displays.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = join(root, "public");
const port = Number(process.env.PORT || 3000);

const env = { ...process.env, DB_SHARED_POOL: "1" };
if (env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY) env.EVENTS_BUCKET = createR2Bucket(env);
else console.warn("R2_ACCESS_KEY_ID/R2_SECRET_ACCESS_KEY not set: event media storage is disabled");

// Idempotent column additions the code depends on (also kept in schema.sql).
try { for (const statement of [...displayStatements, ...gateButlerStatements, ...sceneColumns, ...SUMMARY_STATEMENTS, ...platformArchiveStatements]) await getDb(env, "server.boot").execute(statement); }
catch (error) { console.error("boot migration failed:", error.message || error); }

const { routes, middleware } = await loadRoutes(join(root, "functions"));
const serveStatic = createStatic(publicDir, await loadHeaders(publicDir));

// Background work (clip capture/upload) outlives its response; track it so a
// redeploy can let it finish instead of cutting recordings short.
const inflight = new Set();

async function handle(request) {
  const waitUntil = (promise) => {
    const tracked = Promise.resolve(promise).catch((error) => console.error("waitUntil", error)).finally(() => inflight.delete(tracked));
    inflight.add(tracked);
  };
  const url = new URL(request.url);
  const matched = url.pathname.startsWith("/api/") ? matchRoute(routes, url.pathname, request.method) : null;
  const context = { request, env, data: {}, params: matched?.params || {}, waitUntil, functionPath: url.pathname };
  const final = async () => {
    if (matched) return matched.handler(context);
    const asset = await serveStatic(request);
    if (asset) return asset;
    return url.pathname.startsWith("/api/")
      ? new Response(JSON.stringify({ error: "Not found" }), { status: 404, headers: { "Content-Type": "application/json" } })
      : new Response("Not found", { status: 404 });
  };
  context.next = async () => final();
  return middleware ? middleware(context) : final();
}

function toRequest(req) {
  const proto = req.headers["x-forwarded-proto"]?.split(",")[0] || "http";
  const host = req.headers["x-forwarded-host"] || req.headers.host || `localhost:${port}`;
  const init = { method: req.method, headers: req.headers };
  if (!["GET", "HEAD"].includes(req.method)) { init.body = Readable.toWeb(req); init.duplex = "half"; }
  return new Request(`${proto}://${host}${req.url}`, init);
}

const server = createServer(async (req, res) => {
  try {
    const response = await handle(toRequest(req));
    const headers = {};
    response.headers.forEach((value, key) => { headers[key] = key === "set-cookie" ? response.headers.getSetCookie() : value; });
    res.writeHead(response.status, headers);
    if (!response.body) return res.end();
    Readable.fromWeb(response.body).on("error", () => res.destroy()).pipe(res);
    res.on("close", () => response.body.cancel().catch(() => {}));
  } catch (error) {
    console.error(error);
    if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Internal server error" }));
  }
});
server.listen(port, () => console.log(`cameraaiwork listening on :${port}`));

// Retention + low-space cleanup must not depend on an external cron: run it in
// the server itself (every 10 min) so full Drives are drained before writes fail.
if (process.env.STORAGE_MAINTENANCE !== "off") {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try { console.log("[storage-maintenance]", JSON.stringify(await runStorageMaintenance(env))); }
    catch (error) { console.error("[storage-maintenance] failed:", error.message || error); }
    finally { running = false; }
  };
  setTimeout(tick, 60_000).unref();
  setInterval(tick, 10 * 60_000).unref();
}

// Nightly daily-summary video (hour set by DAILY_SUMMARY_HOUR, default 02:00 local).
if (process.env.DAILY_SUMMARY !== "off") {
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try { const r = await runDailySummaries(env); if (!r.skipped) console.log("[daily-summary]", JSON.stringify(r)); }
    catch (error) { console.error("[daily-summary] failed:", error.message || error); }
    finally { busy = false; }
  }, 10 * 60_000).unref();
}

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, async () => {
    console.log(`${signal}: draining ${inflight.size} background task(s)`);
    server.close();
    await Promise.race([Promise.allSettled([...inflight]), new Promise((resolve) => setTimeout(resolve, 55_000))]);
    process.exit(0);
  });
}
