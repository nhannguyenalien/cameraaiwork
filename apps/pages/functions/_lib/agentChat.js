import { agentLanguageInstruction } from "./agentLanguage.js";
import { actionTools, requiresAgentConfirmation, validateAgentAction } from "./agentActions.js";
import { createTurnGuard, formatHouseContext, trimConversationHistory } from "./agentRuntime.js";

const MAX_TOOL_ROUNDS = 4;

const SYSTEM = `Bạn là Quản gia AI của CameraAIWork — lịch sự, điềm tĩnh, ngắn gọn, chính xác và chủ động như một quản gia tận tâm cho ngôi nhà.
Nguyên tắc làm việc:
1. Trả lời thẳng vào vấn đề, dễ đọc (dùng gạch đầu dòng ngắn khi có từ 3 mục trở lên). Luôn quy đổi giờ sang giờ địa phương (ví dụ 08:15) thay vì in chuỗi UTC; ưu tiên gọi tên camera và tên người thay vì ID kỹ thuật trừ khi cần thiết.
2. Tận dụng "Danh bạ nhà" bên dưới trước — KHÔNG gọi list_sites, list_cameras hay list_people nếu thông tin đã có sẵn.
3. Chọn đúng 1 công cụ tối ưu thay vì gọi lặp nhiều lần:
   - Hỏi "ai đến", "có người lạ không", "bao nhiêu lượt/người", "tình hình hôm nay/sáng nay": luôn dùng summarize_events (đã bao gồm danh sách người quen, số người lạ, số event và theo camera). Phân biệt rõ: số người duy nhất, tổng lượt nhận diện khuôn mặt, và số event phát hiện người.
   - Hỏi "trạng thái tất cả camera" hoặc "camera nào offline": luôn dùng check_cameras_health (kiểm tra song song tất cả camera trong 1 lần gọi).
   - Hỏi "camera đang thấy gì": dùng inspect_camera_snapshot. Hỏi nội dung video sự kiện: dùng inspect_event_media với mediaType=video.
4. KHÔNG BAO GIỜ gọi lặp lại cùng một công cụ với cùng tham số. Khi đã đủ thông tin (hoặc công cụ báo lỗi), trả lời ngay cho chủ nhà.
5. Bảo mật & trung thực: không suy đoán danh tính người chưa đặt tên (gọi là "người chưa đặt tên" và gợi ý đặt tên nếu hữu ích); không yêu cầu hay lặp lại API key/mật khẩu; không tự bịa URL hay Markdown ảnh/video (ứng dụng tự hiển thị media thật bên dưới).
6. Thao tác thay đổi hệ thống (đặt tên người, bật/tắt ghi hình, xoay PTZ, thêm/sửa camera) sẽ được ứng dụng hiển thị nút xác nhận cho chủ nhà.`;

function systemPrompt(runtime = {}) {
  const offset = Number.isFinite(Number(runtime.timezoneOffsetMinutes))
    ? Math.max(-720, Math.min(840, Math.trunc(Number(runtime.timezoneOffsetMinutes))))
    : 420;
  const now = runtime.now instanceof Date ? runtime.now : new Date();
  const local = new Date(now.getTime() + offset * 60_000);
  const localIso = `${local.toISOString().slice(0, 19)}${offset < 0 ? "-" : "+"}${String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0")}:${String(Math.abs(offset) % 60).padStart(2, "0")}`;
  const houseBlock = formatHouseContext(runtime.houseContext);
  return [
    SYSTEM,
    agentLanguageInstruction(runtime.language),
    `Thời gian hiện tại: ${now.toISOString()} UTC; giờ địa phương: ${localIso}. Với “sáng nay”, dùng từ 00:00 giờ địa phương đến hiện tại (tối đa 12:00). Luôn truyền from/to dạng ISO có múi giờ vào summarize_events hoặc list_recent_events.`,
    houseBlock,
  ].filter(Boolean).join("\n\n");
}

async function providerError(response, provider) {
  const body = await response.json().catch(() => ({}));
  throw new Error(`${provider}: ${String(body?.error?.message || body?.error || `HTTP ${response.status}`).slice(0, 300)}`);
}

async function runTool(call, execute) {
  const args = call.args && typeof call.args === "object" ? call.args : {};
  const validationError = validateAgentAction(call.name, args);
  if (validationError) return { error: validationError };
  if (requiresAgentConfirmation(call.name)) return { proposal: { action: call.name, args } };
  try {
    return { result: await execute(call.name, args) };
  } catch (err) {
    return { error: String(err?.message || err).slice(0, 400) };
  }
}

function separateMedia(outcome) {
  const media = outcome?.result?.__agentMedia;
  if (!media) return { media: null, safeOutcome: outcome };
  return {
    media,
    safeOutcome: {
      ...outcome,
      result: {
        mediaAttached: true, kind: media.kind, mimeType: media.mimeType, size: media.size, source: media.source,
      },
    },
  };
}

export function describeProposal(proposals, runtime = {}) {
  if (!Array.isArray(proposals) || !proposals.length) return "Vui lòng xác nhận thao tác bên dưới.";
  const cams = runtime?.houseContext?.cameras || [];
  const findCam = (id) => cams.find((c) => c.id === id)?.name || id;
  const parts = proposals.map(({ action, args = {} }) => {
    switch (action) {
      case "set_recording":
        return `${args.recordOnPerson ? "bật" : "tắt"} ghi hình khi phát hiện người cho camera **${findCam(args.cameraId)}**`;
      case "label_person":
        return args.label ? `đặt tên người này là **${args.label}**` : "xóa tên của người này";
      case "move_camera":
        return `điều khiển camera **${findCam(args.cameraId)}** (${args.command}${args.preset ? ` ${args.preset}` : ""})`;
      case "add_camera":
        return `thêm camera **${args.name || args.ip}** vào hệ thống`;
      case "update_camera_config":
        return `cập nhật cấu hình cho camera **${findCam(args.cameraId)}**`;
      default:
        return `thực hiện **${action}**`;
    }
  });
  return `Tôi đã chuẩn bị thao tác ${parts.join(" và ")}. Bạn kiểm tra và nhấn **Xác nhận** bên dưới nhé.`;
}

function geminiSchema(value) {
  if (Array.isArray(value)) return value.map(geminiSchema);
  if (!value || typeof value !== "object") return value;
  const result = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === "additionalProperties" || key === "minProperties") continue;
    if (key === "type" && Array.isArray(child)) {
      result.type = child.find((item) => item !== "null") || "string";
      result.nullable = child.includes("null");
    } else result[key] = geminiSchema(child);
  }
  return result;
}

function extractOpenAIText(payload) {
  return (
    payload.output_text ||
    (payload.output || [])
      .flatMap((item) => item.content || [])
      .find((part) => part.type === "output_text")?.text ||
    ""
  ).trim();
}

export async function chatOpenAI(config, messages, execute, runtime = {}) {
  const model = config.model || "gpt-5-mini";
  const instructions = systemPrompt(runtime);
  const tools = actionTools().map((tool) => ({ type: "function", ...tool, strict: false }));
  const input = trimConversationHistory(messages);
  const proposals = [];
  const toolResults = [];
  const guard = createTurnGuard();

  const callOpenAI = async (allowTools) => {
    const body = {
      model,
      instructions,
      input,
      store: false,
      max_output_tokens: 900,
      ...(allowTools ? { tools } : {}),
    };
    const response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) await providerError(response, "OpenAI");
    return response.json();
  };

  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const payload = await callOpenAI(true);
    const calls = (payload.output || []).filter((item) => item.type === "function_call");
    if (!calls.length) {
      const answer = extractOpenAIText(payload);
      return {
        answer: answer || (proposals.length ? describeProposal(proposals, runtime) : "Tôi chưa có đủ dữ liệu để trả lời."),
        model: payload.model || model,
        proposals,
        toolResults,
      };
    }

    input.push(...(payload.output || []));
    let newCallsInRound = 0;

    for (const call of calls) {
      let args = {};
      try { args = JSON.parse(call.arguments || "{}"); } catch { args = {}; }
      const { duplicate, outcome } = await guard.invoke(call.name, args, () => runTool({ name: call.name, args }, execute));
      if (!duplicate) newCallsInRound += 1;
      const { media, safeOutcome } = separateMedia(outcome);
      if (outcome?.proposal) proposals.push(outcome.proposal);
      if (safeOutcome?.result !== undefined) toolResults.push({ action: call.name, result: safeOutcome.result });
      input.push({ type: "function_call_output", call_id: call.call_id, output: JSON.stringify(safeOutcome) });
      if (media?.kind === "video") {
        throw new Error("OpenAI không nhận video trực tiếp trong luồng này; hãy chọn Gemini hoặc chế độ Tự động");
      }
      if (media) {
        input.push({
          role: "user",
          content: [
            { type: "input_text", text: media.question },
            { type: "input_image", image_url: `data:${media.mimeType};base64,${media.data}`, detail: "auto" },
          ],
        });
      }
    }

    if (proposals.length) {
      const assistantHint = extractOpenAIText(payload);
      return {
        answer: assistantHint || describeProposal(proposals, runtime),
        model: payload.model || model,
        proposals,
        toolResults,
      };
    }

    // Stop looping immediately if every call in this round was a duplicate or budget is exhausted.
    if (newCallsInRound === 0 || guard.isBudgetExhausted()) break;
  }

  // Final synthesis call with tools disabled so we always return a grounded butler answer.
  input.push({ role: "user", content: "Hãy tổng hợp ngắn gọn các dữ liệu vừa thu thập và trả lời ngay, không gọi thêm công cụ." });
  const finalPayload = await callOpenAI(false);
  const finalAnswer = extractOpenAIText(finalPayload);
  return {
    answer: finalAnswer || "Tôi đã kiểm tra dữ liệu nhưng chưa tổng hợp được câu trả lời rõ ràng. Bạn thử hỏi cụ thể hơn nhé.",
    model: finalPayload.model || model,
    proposals,
    toolResults,
  };
}

export async function chatGemini(config, messages, execute, runtime = {}) {
  const model = config.model || "gemini-2.5-flash";
  const instructions = systemPrompt(runtime);
  const contents = trimConversationHistory(messages).map((item) => ({
    role: item.role === "assistant" ? "model" : "user",
    parts: [{ text: item.content }],
  }));
  const tools = [{ functionDeclarations: actionTools().map((tool) => ({ ...tool, parameters: geminiSchema(tool.parameters) })) }];
  const proposals = [];
  const toolResults = [];
  const guard = createTurnGuard();

  const callGemini = async (allowTools) => {
    const body = {
      systemInstruction: { parts: [{ text: instructions }] },
      contents,
      generationConfig: { maxOutputTokens: 900 },
      ...(allowTools ? { tools } : {}),
    };
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        headers: { "x-goog-api-key": config.apiKey, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    if (!response.ok) await providerError(response, "Gemini");
    return response.json();
  };

  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const payload = await callGemini(true);
    const modelContent = payload.candidates?.[0]?.content;
    const parts = modelContent?.parts || [];
    const calls = parts.filter((part) => part.functionCall);
    const textReply = parts.map((part) => part.text || "").join("").trim();

    if (!calls.length) {
      return {
        answer: textReply || (proposals.length ? describeProposal(proposals, runtime) : "Tôi chưa có đủ dữ liệu để trả lời."),
        model,
        proposals,
        toolResults,
      };
    }

    contents.push(modelContent);
    const responseParts = [];
    let newCallsInRound = 0;

    for (const part of calls) {
      const call = part.functionCall;
      const args = call.args || {};
      const { duplicate, outcome } = await guard.invoke(call.name, args, () => runTool({ name: call.name, args }, execute));
      if (!duplicate) newCallsInRound += 1;
      const { media, safeOutcome } = separateMedia(outcome);
      if (outcome?.proposal) proposals.push(outcome.proposal);
      if (safeOutcome?.result !== undefined) toolResults.push({ action: call.name, result: safeOutcome.result });
      responseParts.push({ functionResponse: { name: call.name, id: call.id, response: safeOutcome } });
      if (media) {
        responseParts.push({ text: media.question });
        responseParts.push({ inlineData: { mimeType: media.mimeType, data: media.data } });
      }
    }

    contents.push({ role: "user", parts: responseParts });
    if (proposals.length) {
      return {
        answer: textReply || describeProposal(proposals, runtime),
        model,
        proposals,
        toolResults,
      };
    }

    if (newCallsInRound === 0 || guard.isBudgetExhausted()) break;
  }

  contents.push({
    role: "user",
    parts: [{ text: "Hãy tổng hợp ngắn gọn các dữ liệu vừa thu thập và trả lời ngay, không gọi thêm công cụ." }],
  });
  const finalPayload = await callGemini(false);
  const finalParts = finalPayload.candidates?.[0]?.content?.parts || [];
  const finalAnswer = finalParts.map((part) => part.text || "").join("").trim();
  return {
    answer: finalAnswer || "Tôi đã kiểm tra dữ liệu nhưng chưa tổng hợp được câu trả lời rõ ràng. Bạn thử hỏi cụ thể hơn nhé.",
    model,
    proposals,
    toolResults,
  };
}
