const API = "https://www.googleapis.com/drive/v3";
const UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
const DIRECT_PREFIX = "gdrive:";

export function directDriveFileId(key) {
  const value = String(key || "");
  if (!value.startsWith(DIRECT_PREFIX)) return null;
  const id = value.slice(DIRECT_PREFIX.length);
  return /^[A-Za-z0-9_-]+$/.test(id) ? id : null;
}

function required(value, name) {
  const clean = String(value || "").trim();
  if (!clean) throw new Error(`${name} là bắt buộc`);
  return clean;
}

export function validateGoogleDriveConfig(input) {
  const accessToken = required(input?.accessToken, "Google OAuth access token");
  const folderId = required(input?.folderId, "Google Drive Folder ID");
  if (/\s/.test(accessToken)) throw new Error("Google OAuth access token không hợp lệ");
  if (!/^[A-Za-z0-9_-]+$/.test(folderId)) throw new Error("Google Drive Folder ID không hợp lệ");
  return { accessToken, folderId };
}

function headers(config, extra = {}) {
  return { authorization: `Bearer ${config.accessToken}`, ...extra };
}

async function ensureOk(response, action) {
  if (response.ok) return response;
  const detail = await response.text().catch(() => "");
  let providerError;
  try { providerError = JSON.parse(detail)?.error; } catch {}
  if (response.status === 403 && providerError?.errors?.some((item) => item.reason === "storageQuotaExceeded")) {
    const error = new Error("Google Drive đã hết dung lượng. Hãy giải phóng dung lượng (kể cả thùng rác), tăng dung lượng hoặc kết nối tài khoản Google khác rồi thử lại.");
    error.status = 409;
    throw error;
  }
  if (response.status === 403 && providerError?.errors?.some((item) => ["insufficientParentPermissions", "insufficientFilePermissions"].includes(item.reason))) {
    const error = new Error("Không có quyền ghi vào thư mục Google Drive đã chọn. Hãy kết nối lại và chọn thư mục thuộc tài khoản Google này hoặc thư mục được chia sẻ với quyền chỉnh sửa.");
    error.status = 403;
    throw error;
  }
  throw new Error(`${action} Google Drive thất bại (${response.status})${detail ? `: ${detail.slice(0, 300)}` : ""}`);
}

function escapeQuery(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

async function findFile(config, key, signal) {
  const q = `'${escapeQuery(config.folderId)}' in parents and trashed = false and appProperties has { key='cameraaiObjectKey' and value='${escapeQuery(key)}' }`;
  const url = `${API}/files?q=${encodeURIComponent(q)}&fields=files(id,name,mimeType,size)&pageSize=1&supportsAllDrives=true&includeItemsFromAllDrives=true`;
  const response = await ensureOk(await fetch(url, { headers: headers(config), signal }), "Tìm file trên");
  const data = await response.json();
  return data.files?.[0] || null;
}

function fileName(key) {
  return String(key).split("/").pop() || "cameraai-object";
}

export async function putGoogleDrive(config, key, body, contentType, signal) {
  const existing = await findFile(config, key, signal);
  const metadata = existing ? null : {
    name: fileName(key),
    parents: [config.folderId],
    appProperties: { cameraaiObjectKey: String(key) },
  };
  const endpoint = existing
    ? `${UPLOAD_API}/files/${encodeURIComponent(existing.id)}?uploadType=resumable&supportsAllDrives=true`
    : `${UPLOAD_API}/files?uploadType=resumable&supportsAllDrives=true`;
  const init = await ensureOk(await fetch(endpoint, {
    method: existing ? "PATCH" : "POST",
    headers: headers(config, {
      "content-type": "application/json; charset=UTF-8",
      "x-upload-content-type": contentType || "application/octet-stream",
    }),
    body: JSON.stringify(metadata || {}),
    signal,
  }), "Khởi tạo upload lên");
  const location = init.headers.get("location");
  if (!location) throw new Error("Google Drive không trả về URL upload");
  await ensureOk(await fetch(location, {
    method: "PUT",
    headers: { "content-type": contentType || "application/octet-stream" },
    body,
    signal,
  }), "Upload lên");
}

export async function headGoogleDrive(config, key) {
  const fileId = directDriveFileId(key);
  if (fileId) {
    const response = await fetch(`${API}/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,size&supportsAllDrives=true`, {
      headers: headers(config),
    });
    if (response.status === 404) return null;
    return (await ensureOk(response, "Đọc metadata file trên")).json();
  }
  return findFile(config, key);
}

export async function getGoogleDrive(config, key, range) {
  const fileId = directDriveFileId(key) || (await findFile(config, key))?.id;
  if (!fileId) return null;
  const response = await fetch(`${API}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`, {
    headers: headers(config, range ? { range } : {}),
  });
  if (response.status === 404) return null;
  return ensureOk(response, "Đọc file từ");
}

export async function deleteGoogleDrive(config, key) {
  const directId = directDriveFileId(key);
  const fileId = directId || (await findFile(config, key))?.id;
  if (!fileId) return;
  const response = await fetch(`${API}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`, {
    method: "DELETE",
    headers: headers(config),
  });
  if (response.status === 404) return;
  await ensureOk(response, "Xóa file trên");
}

// Direct resumable upload into a target folder without a pre-search query.
// Returns `{ id, key: "gdrive:<id>", size }` so callers can read/delete by ID
// in a single API call with zero Drive search queries.
export async function putGoogleDriveDirect(config, { key, name, parentId, body, contentType, signal }) {
  const targetParent = parentId || config.folderId;
  const metadata = {
    name: name || fileName(key),
    parents: [targetParent],
    ...(key ? { appProperties: { cameraaiObjectKey: String(key) } } : {}),
  };
  const init = await ensureOk(await fetch(`${UPLOAD_API}/files?uploadType=resumable&fields=id,size&supportsAllDrives=true`, {
    method: "POST",
    headers: headers(config, {
      "content-type": "application/json; charset=UTF-8",
      "x-upload-content-type": contentType || "application/octet-stream",
    }),
    body: JSON.stringify(metadata),
    signal,
  }), "Khởi tạo upload lên");
  const location = init.headers.get("location");
  if (!location) throw new Error("Google Drive không trả về URL upload");
  const uploaded = await ensureOk(await fetch(location, {
    method: "PUT",
    headers: { "content-type": contentType || "application/octet-stream" },
    body,
    signal,
  }), "Upload lên");
  const data = await uploaded.json().catch(() => ({}));
  if (!data?.id) throw new Error("Google Drive không trả về file ID sau khi upload");
  return {
    id: data.id,
    key: `${DIRECT_PREFIX}${data.id}`,
    size: Number(data.size) || body?.byteLength || 0,
  };
}

// Find or create a subfolder under `parentId` for sharding (e.g. YYYY-MM / accountId).
export async function ensureGoogleDriveFolder(config, parentId, name, signal) {
  const safeName = String(name || "").trim().slice(0, 120);
  if (!safeName) return parentId;
  const q = `'${escapeQuery(parentId)}' in parents and trashed = false and mimeType = 'application/vnd.google-apps.folder' and name = '${escapeQuery(safeName)}'`;
  const url = `${API}/files?q=${encodeURIComponent(q)}&fields=files(id)&pageSize=1&supportsAllDrives=true&includeItemsFromAllDrives=true`;
  const found = await (await ensureOk(await fetch(url, { headers: headers(config), signal }), "Tìm thư mục trên")).json();
  if (found.files?.[0]?.id) return found.files[0].id;
  const created = await (await ensureOk(await fetch(`${API}/files?fields=id&supportsAllDrives=true`, {
    method: "POST",
    headers: headers(config, { "content-type": "application/json; charset=UTF-8" }),
    body: JSON.stringify({
      name: safeName,
      mimeType: "application/vnd.google-apps.folder",
      parents: [parentId],
    }),
    signal,
  }), "Tạo thư mục trên")).json();
  if (!created?.id) throw new Error("Google Drive không trả về ID thư mục vừa tạo");
  return created.id;
}

export async function testGoogleDrive(config) {
  const key = `.cameraaiwork-test-${crypto.randomUUID()}`;
  await putGoogleDrive(config, key, new TextEncoder().encode("CameraAIWork"), "text/plain");
  const found = await headGoogleDrive(config, key);
  if (!found) throw new Error("Kiểm tra Google Drive thất bại: không đọc lại được file thử");
  await deleteGoogleDrive(config, key);
}

// Account quota is shared with other Google services; camera bytes are scoped
// to this account's tagged files in the currently connected folder.
export async function googleDriveUsage(config, accountId) {
  const signal = AbortSignal.timeout(15000);
  const response = await ensureOk(await fetch(`${API}/about?fields=storageQuota`, {
    headers: headers(config), signal,
  }), "Đọc dung lượng");
  const { storageQuota = {} } = await response.json();
  const number = (value) => value != null && Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : null;
  const limitBytes = number(storageQuota.limit);
  const usedBytes = number(storageQuota.usage);
  const quota = { limitBytes, usedBytes, driveBytes: number(storageQuota.usageInDrive),
    remainingBytes: limitBytes != null && usedBytes != null ? Math.max(0, limitBytes - usedBytes) : null };
  let cameraBytes = 0;
  let pageToken;
  try {
    for (let page = 0; page < 100; page++) {
      const q = `'${escapeQuery(config.folderId)}' in parents and trashed = false`;
      const params = new URLSearchParams({ q, fields: "nextPageToken,files(size,appProperties)", pageSize: "1000", supportsAllDrives: "true", includeItemsFromAllDrives: "true" });
      if (pageToken) params.set("pageToken", pageToken);
      const listed = await ensureOk(await fetch(`${API}/files?${params}`, { headers: headers(config), signal }), "Đo file camera trên");
      const data = await listed.json();
      for (const file of data.files || []) {
        if (file.appProperties?.cameraaiObjectKey?.startsWith(`${accountId}/`)) cameraBytes += number(file.size) || 0;
      }
      pageToken = data.nextPageToken;
      if (!pageToken) break;
    }
    return { ...quota, cameraBytes, cameraPartial: Boolean(pageToken) };
  } catch {
    return { ...quota, cameraBytes: null, cameraPartial: true };
  }
}

// Cheap quota probe (one request, no folder scan) for the low-space guard.
export async function googleDriveRemaining(config, signal) {
  const response = await ensureOk(await fetch(`${API}/about?fields=storageQuota`, { headers: headers(config), signal }), "Đọc dung lượng");
  const { storageQuota = {} } = await response.json();
  const limit = Number(storageQuota.limit);
  const usage = Number(storageQuota.usage);
  return Number.isFinite(limit) && Number.isFinite(usage) ? Math.max(0, limit - usage) : null;
}

// Every file this app wrote into the connected folder (tagged with
// cameraaiObjectKey), live or trashed — both count against the Google quota.
export async function listDriveObjects(config, signal) {
  const files = [];
  for (const trashed of [false, true]) {
    let pageToken;
    for (let page = 0; page < 200; page += 1) {
      const q = `'${escapeQuery(config.folderId)}' in parents and trashed = ${trashed}`;
      const params = new URLSearchParams({ q, fields: "nextPageToken,files(id,name,size,mimeType,createdTime,appProperties)", pageSize: "1000", supportsAllDrives: "true", includeItemsFromAllDrives: "true" });
      if (pageToken) params.set("pageToken", pageToken);
      const data = await (await ensureOk(await fetch(`${API}/files?${params}`, { headers: headers(config), signal }), "Liệt kê file trên")).json();
      for (const file of data.files || []) files.push({ id: file.id, name: file.name, size: Number(file.size) || 0, mimeType: file.mimeType, createdMs: Date.parse(file.createdTime) || 0, key: file.appProperties?.cameraaiObjectKey || null, trashed });
      pageToken = data.nextPageToken;
      if (!pageToken) break;
    }
  }
  return files;
}

export async function deleteDriveFileById(config, id) {
  await ensureOk(await fetch(`${API}/files/${encodeURIComponent(id)}?supportsAllDrives=true`, { method: "DELETE", headers: headers(config) }), "Xóa file trên");
}
