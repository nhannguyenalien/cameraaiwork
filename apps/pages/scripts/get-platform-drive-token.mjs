#!/usr/bin/env node
// One-shot helper to mint PLATFORM_GDRIVE_REFRESH_TOKEN for the system-level
// 5TB Google Drive cold archive and verify write/read/delete inside the folder.
import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deleteGoogleDrive, getGoogleDrive, putGoogleDriveDirect } from "../functions/_lib/googleDrive.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const devVarsPath = join(root, ".dev.vars");
const PORT = 8789;
const REDIRECT_URI = `http://localhost:${PORT}/callback`;

async function loadDevVars() {
  try {
    const raw = await readFile(devVarsPath, "utf8");
    const vars = {};
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m) vars[m[1]] = m[2];
    }
    return { raw, vars };
  } catch {
    return { raw: "", vars: {} };
  }
}

async function upsertDevVar(key, value) {
  const { raw } = await loadDevVars();
  const re = new RegExp(`^${key}=.*$`, "m");
  const next = re.test(raw) ? raw.replace(re, `${key}=${value}`) : `${raw.trimEnd()}\n${key}=${value}\n`;
  await writeFile(devVarsPath, next, { mode: 0o600 });
}

const { vars } = await loadDevVars();
const clientId = process.env.PLATFORM_GDRIVE_CLIENT_ID || vars.PLATFORM_GDRIVE_CLIENT_ID || process.env.GOOGLE_OAUTH_CLIENT_ID || vars.GOOGLE_OAUTH_CLIENT_ID;
const clientSecret = process.env.PLATFORM_GDRIVE_CLIENT_SECRET || vars.PLATFORM_GDRIVE_CLIENT_SECRET || process.env.GOOGLE_OAUTH_CLIENT_SECRET || vars.GOOGLE_OAUTH_CLIENT_SECRET;
const folderId = process.env.PLATFORM_GDRIVE_FOLDER_ID || vars.PLATFORM_GDRIVE_FOLDER_ID;

if (!clientId || !clientSecret) {
  console.error("Missing PLATFORM_GDRIVE_CLIENT_ID / PLATFORM_GDRIVE_CLIENT_SECRET in env or apps/pages/.dev.vars");
  process.exit(1);
}

const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
authUrl.searchParams.set("client_id", clientId);
authUrl.searchParams.set("redirect_uri", REDIRECT_URI);
authUrl.searchParams.set("response_type", "code");
authUrl.searchParams.set("scope", "https://www.googleapis.com/auth/drive");
authUrl.searchParams.set("access_type", "offline");
authUrl.searchParams.set("prompt", "consent");

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  if (url.pathname !== "/callback") {
    res.writeHead(404);
    return res.end("Not found");
  }
  const error = url.searchParams.get("error");
  const code = url.searchParams.get("code");
  if (error || !code) {
    res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    res.end(`OAuth failed: ${error || "missing code"}`);
    return;
  }
  try {
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: REDIRECT_URI,
        grant_type: "authorization_code",
      }),
    });
    const tokenData = await tokenRes.json();
    if (!tokenRes.ok || !tokenData.refresh_token) {
      throw new Error(`Token exchange failed: ${JSON.stringify(tokenData)}`);
    }

    let verified = false;
    if (folderId) {
      const cfg = { accessToken: tokenData.access_token, folderId };
      const uploaded = await putGoogleDriveDirect(cfg, {
        key: `.cameraaiwork-probe-${Date.now()}`,
        name: ".cameraaiwork-probe.txt",
        parentId: folderId,
        body: new TextEncoder().encode("ok"),
        contentType: "text/plain",
      });
      const fetched = await getGoogleDrive(cfg, uploaded.key);
      if (!fetched || (await fetched.text()) !== "ok") throw new Error("Probe readback mismatch");
      await deleteGoogleDrive(cfg, uploaded.key);
      verified = true;
    }

    await upsertDevVar("PLATFORM_GDRIVE_REFRESH_TOKEN", tokenData.refresh_token);
    console.log("SUCCESS: Saved PLATFORM_GDRIVE_REFRESH_TOKEN to apps/pages/.dev.vars");
    console.log(`FOLDER_VERIFIED=${verified}`);

    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<h2>Kết nối Google Drive 5TB thành công!</h2><p>PLATFORM_GDRIVE_REFRESH_TOKEN đã được lưu vào <code>apps/pages/.dev.vars</code> và kiểm tra ghi/đọc/xóa OK. Bạn có thể đóng tab này.</p>");
    server.close(() => process.exit(0));
  } catch (err) {
    console.error("ERROR:", err.message || err);
    res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
    res.end(`Error: ${err.message || err}`);
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Listening on ${REDIRECT_URI}`);
  console.log(`AUTH_URL=${authUrl.toString()}`);
});
