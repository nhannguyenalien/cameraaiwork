// Shared runtime helpers for AI agent orchestration (OpenAI, Gemini, SchoolsAI):
// - Deterministic tool-call deduplication & loop guard (stops repeated calls)
// - Compact tool-result serialization (cuts token bloat 60-80%)
// - Bounded conversation history trimming (drops stale/oversized turns)
// - Compact pre-loaded house context ("butler memory")

const MAX_HISTORY_MESSAGES = 10;
const MAX_MESSAGE_CHARS = 1800;
const MAX_HISTORY_TOTAL_CHARS = 8000;
const MAX_TOOL_RESULT_CHARS = 4500;
const MAX_DUPLICATE_CALLS_PER_TURN = 2;

export function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

export function toolCallKey(action, args = {}) {
  return `${String(action || "")}:${stableStringify(args && typeof args === "object" ? args : {})}`;
}

export function trimConversationHistory(messages, {
  maxMessages = MAX_HISTORY_MESSAGES,
  maxMessageChars = MAX_MESSAGE_CHARS,
  maxTotalChars = MAX_HISTORY_TOTAL_CHARS,
} = {}) {
  const cleaned = (Array.isArray(messages) ? messages : [])
    .filter((item) => item && item.source !== "patrol")
    .map((item) => ({
      role: item?.role === "assistant" ? "assistant" : "user",
      content: String(item?.content || "").trim().slice(0, maxMessageChars),
    }))
    .filter((item) => item.content);

  const recent = cleaned.slice(-maxMessages);
  // Keep from the newest message backwards until we hit maxTotalChars,
  // always preserving at least the latest user message.
  const kept = [];
  let total = 0;
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const msg = recent[i];
    if (kept.length > 0 && total + msg.content.length > maxTotalChars) break;
    kept.push(msg);
    total += msg.content.length;
  }
  return kept.reverse();
}

function compactEventRow(event) {
  if (!event || typeof event !== "object") return event;
  const people = Array.isArray(event.people) && event.people.length
    ? event.people.map((p) => ({ id: p.id, label: p.label || null }))
    : event.person_id
    ? [{ id: event.person_id, label: event.person_label || null }]
    : [];
  const compact = {
    id: event.id,
    timestamp: event.timestamp,
    camera: event.camera_name || event.camera,
    type: event.type,
    people,
    hasImage: Boolean(event.image_key || event.hasImage),
  };
  if (event.site_name || event.site_id) compact.site = event.site_name || event.site_id;
  if (event.video_status && event.video_status !== "none") compact.videoStatus = event.video_status;
  if (event.acknowledged) compact.acknowledged = true;
  return compact;
}

function compactCameraRow(cam) {
  if (!cam || typeof cam !== "object") return cam;
  const out = {};
  if ((cam.id ?? cam.camera_id) !== undefined) out.id = cam.id ?? cam.camera_id;
  if ((cam.site_id ?? cam.siteId) !== undefined) out.siteId = cam.site_id ?? cam.siteId;
  if ((cam.site_name ?? cam.siteName) !== undefined) out.siteName = cam.site_name ?? cam.siteName;
  if ((cam.name ?? cam.camera_name) !== undefined) out.name = cam.name ?? cam.camera_name;
  if (cam.stream !== undefined) out.stream = cam.stream;
  if ((cam.record_on_person ?? cam.recordOnPerson) !== undefined) out.recordOnPerson = Boolean(cam.record_on_person ?? cam.recordOnPerson);
  return out;
}

function compactSiteRow(site) {
  if (!site || typeof site !== "object") return site;
  const out = {};
  if (site.id !== undefined) out.id = site.id;
  if (site.name !== undefined) out.name = site.name;
  if ((site.camera_count ?? site.cameraCount) !== undefined) out.cameraCount = Number(site.camera_count ?? site.cameraCount);
  if ((site.relay_url ?? site.relayConfigured) !== undefined) out.relayConfigured = Boolean(site.relay_url ?? site.relayConfigured);
  return out;
}

function compactPersonRow(person) {
  if (!person || typeof person !== "object") return person;
  const out = {};
  if (person.id !== undefined) out.id = person.id;
  if (person.label !== undefined) out.label = person.label || null;
  if ((person.seen_count ?? person.seenCount) !== undefined) out.seenCount = Number(person.seen_count ?? person.seenCount);
  if ((person.last_seen_at ?? person.lastSeenAt) !== undefined) out.lastSeenAt = person.last_seen_at ?? person.lastSeenAt ?? null;
  if ((person.preview_event_id ?? person.hasPreview) !== undefined) out.hasPreview = Boolean(person.preview_event_id ?? person.hasPreview);
  return out;
}

export function compactToolResult(action, result) {
  if (result === null || result === undefined || typeof result !== "object") return result;
  if (result.__agentMedia) return result;

  let compacted = result;
  if (action === "list_recent_events" && Array.isArray(result)) {
    const cap = 25;
    const items = result.slice(0, cap).map(compactEventRow);
    compacted = result.length > cap
      ? { totalReturned: result.length, shown: items.length, truncated: true, events: items }
      : items;
  } else if (action === "list_cameras" && Array.isArray(result)) {
    compacted = result.map(compactCameraRow);
  } else if (action === "list_sites" && Array.isArray(result)) {
    compacted = result.map(compactSiteRow);
  } else if (action === "list_people" && Array.isArray(result)) {
    const cap = 30;
    const items = result.slice(0, cap).map(compactPersonRow);
    compacted = result.length > cap
      ? { totalReturned: result.length, shown: items.length, truncated: true, people: items }
      : items;
  }

  const serialized = JSON.stringify(compacted);
  if (serialized.length <= MAX_TOOL_RESULT_CHARS) return compacted;

  // Hard cap fallback: if still too large, trim arrays or truncate stringified preview
  if (Array.isArray(compacted)) {
    const trimmed = [];
    let size = 2;
    for (const item of compacted) {
      const piece = JSON.stringify(item);
      if (size + piece.length + 1 > MAX_TOOL_RESULT_CHARS - 120) break;
      trimmed.push(item);
      size += piece.length + 1;
    }
    return { items: trimmed, shown: trimmed.length, total: compacted.length, truncated: true };
  }
  return { truncated: true, preview: serialized.slice(0, MAX_TOOL_RESULT_CHARS - 80) };
}

export function createTurnGuard({ maxToolCalls = 8, maxDuplicateCalls = MAX_DUPLICATE_CALLS_PER_TURN } = {}) {
  const cache = new Map();
  let totalCalls = 0;
  let duplicateCalls = 0;

  return {
    get stats() {
      return { totalCalls, duplicateCalls, uniqueCalls: cache.size };
    },
    isBudgetExhausted() {
      return totalCalls >= maxToolCalls || duplicateCalls >= maxDuplicateCalls;
    },
    async invoke(action, args, runner) {
      const key = toolCallKey(action, args);
      if (cache.has(key)) {
        duplicateCalls += 1;
        return {
          duplicate: true,
          outcome: {
            note: "Công cụ này vừa được gọi với cùng tham số. Hãy dùng kết quả đã có để trả lời người dùng, không gọi lặp lại.",
            cached: cache.get(key),
          },
        };
      }
      if (totalCalls >= maxToolCalls) {
        return {
          budgetExceeded: true,
          outcome: {
            error: "Đã đủ dữ liệu trong lượt này. Hãy tổng hợp và trả lời người dùng ngay bằng thông tin đã thu thập.",
          },
        };
      }
      totalCalls += 1;
      const outcome = await runner();
      if (outcome && !outcome.proposal && !outcome.result?.__agentMedia) {
        const compact = outcome.result !== undefined
          ? { result: compactToolResult(action, outcome.result) }
          : outcome;
        cache.set(key, compact);
        return { duplicate: false, outcome: compact };
      }
      return { duplicate: false, outcome };
    },
  };
}

export function formatHouseContext(house) {
  if (!house || typeof house !== "object") return "";
  const lines = [];
  const sites = Array.isArray(house.sites) ? house.sites : [];
  const cameras = Array.isArray(house.cameras) ? house.cameras : [];
  const namedPeople = Array.isArray(house.namedPeople) ? house.namedPeople : [];
  const unnamedCount = Number(house.unnamedPeopleCount || 0);

  if (!sites.length && !cameras.length && !namedPeople.length && !unnamedCount) return "";

  lines.push("Danh bạ nhà hiện tại (dùng trực tiếp ID này, không cần gọi list_sites/list_cameras/list_people trừ khi cần làm mới hoặc tìm thêm):");
  if (sites.length) {
    const siteList = sites.slice(0, 10).map((s) => `${s.name} [siteId=${s.id}]`).join("; ");
    lines.push(`- Địa điểm (${sites.length}): ${siteList}${sites.length > 10 ? "…" : ""}`);
  }
  if (cameras.length) {
    const camList = cameras.slice(0, 25).map((c) => `${c.name} [cameraId=${c.id}, siteId=${c.site_id}, stream=${c.stream}, rec=${c.record_on_person ? "on" : "off"}]`).join("; ");
    lines.push(`- Camera (${cameras.length}): ${camList}${cameras.length > 25 ? ` (và ${cameras.length - 25} camera khác)` : ""}`);
  }
  if (namedPeople.length || unnamedCount > 0) {
    const peopleList = namedPeople.slice(0, 25).map((p) => `${p.label} [personId=${p.id}]`).join("; ");
    const unnamedPart = unnamedCount > 0 ? ` + ${unnamedCount} người chưa đặt tên` : "";
    lines.push(`- Người đã biết: ${peopleList || "chưa có"}${namedPeople.length > 25 ? ` (+${namedPeople.length - 25} người khác)` : ""}${unnamedPart}`);
  }
  return lines.join("\n");
}

export function formatLocalTime(iso, offsetMinutes = 420) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso || "");
  const local = new Date(date.getTime() + offsetMinutes * 60_000);
  const hh = String(local.getUTCHours()).padStart(2, "0");
  const mm = String(local.getUTCMinutes()).padStart(2, "0");
  const dd = String(local.getUTCDate()).padStart(2, "0");
  const mo = String(local.getUTCMonth() + 1).padStart(2, "0");
  return `${hh}:${mm} (${dd}/${mo})`;
}
