// Calling Jev. The key stays here, on the local server: it goes only into the Authorization header
// of a request to the provider's own host, and is scrubbed from anything sent back to the page.
//
// TypeSafe (official): POST https://api.typesafe.ai/v1/systemone, Authorization: Bearer <key>
//   https://docs.typesafe.ai/api/system-one
// OpenRouter (second option): POST https://openrouter.ai/api/v1/decisions, same body shape
//   https://openrouter.ai/docs/guides/features/decisions
// Vercel AI Gateway (third): its TypeSafe-compatible route takes TypeSafe's own request and response
//   shapes: POST https://ai-gateway.vercel.sh/typesafe/v1/systemone, Authorization: Bearer <key>
//   https://vercel.com/docs/ai-gateway/sdks-and-apis/typesafe (checked 18 Dec 2026)
import { buildRequest, normalizeResponse, validationByField, hasBox } from "./parse.mjs";
import { LONG_CONTEXT_HEADER } from "./limits.mjs";
import { IMAGES_HEADER, IMAGE_LIMITS, shortenBody, kb, boxSupported } from "./media.mjs";
import { simulate } from "./simulate.mjs";

export const PROVIDERS = {
  typesafe: {
    label: "TypeSafe",
    url: "https://api.typesafe.ai/v1/systemone",
    env: "TYPESAFE_API_KEY",
    models: ["jev-latest", "jev-1.16.0", "jev-1.14.0", "jev-1.13.0"],
    longContext: true,
    images: true,
  },
  "typesafe-us": {
    label: "TypeSafe (chỉ xử lý tại Mỹ, giá ×1.1)",
    url: "https://api.us.typesafe.ai/v1/systemone",
    env: "TYPESAFE_API_KEY",
    models: ["jev-latest", "jev-1.16.0", "jev-1.14.0", "jev-1.13.0"],
    us: true,
    longContext: true,
    images: true,
  },
  openrouter: {
    label: "OpenRouter",
    url: "https://openrouter.ai/api/v1/decisions",
    env: "OPENROUTER_API_KEY",
    models: ["typesafe/jev-1.14", "typesafe/jev-1.13"],
    gateway: true,
  },
  vercel: {
    label: "Vercel AI Gateway",
    url: "https://ai-gateway.vercel.sh/typesafe/v1/systemone",
    env: "AI_GATEWAY_API_KEY",
    models: ["typesafe-ai/jev", "typesafe-ai/jev-1.16.0", "typesafe-ai/jev-1.14.0", "typesafe-ai/jev-1.13.0"],
    gateway: true,
  },
};

// Long context is TypeSafe's own header. OpenRouter's and Vercel's Jev docs (read 19 Dec 2026) say
// nothing about passing it on, so it is not offered through them.
export const LONG_CONTEXT_WHY = "tài liệu của gateway này không nói có chuyển header ngữ cảnh dài tới TypeSafe hay không, nên chưa bật được qua đây.";

// Images and box: TypeSafe's own `assets` and Images header. Vercel's TypeSafe route documents
// neither; OpenRouter lists box for Jev but its docs (read 19 Dec 2026) do not show how images are
// sent or whether the header passes, so both are kept to TypeSafe's own endpoints.
export const IMAGES_WHY = "tài liệu của gateway này không cho biết gửi ảnh (assets, header ảnh) qua đó thế nào, nên ảnh và câu hỏi box chỉ dùng được khi gọi thẳng TypeSafe.";

// Every occurrence of the key, and of anything that looks like a bearer token, replaced.
export function scrub(text, key) {
  let s = String(text ?? "");
  if (key) s = s.split(key).join("[khoá đã ẩn]");
  return s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/g, "Bearer [khoá đã ẩn]");
}

const ERRORS = {
  400: "Yêu cầu không hợp lệ (hoặc vượt giới hạn ngữ cảnh)",
  401: "Khoá API sai hoặc thiếu",
  402: "Hết tiền trong tài khoản",
  403: "Không có quyền",
  404: "Không tìm thấy (sai địa chỉ hoặc model)",
  413: "Yêu cầu quá lớn",
  422: "Câu hỏi sai định dạng",
  429: "Vượt giới hạn tốc độ",
  529: "TypeSafe đang quá tải",
};

// Headers of a response the page may see: everything except cookies and anything named like a
// credential. Values are scrubbed of the key too.
const SECRET_HEADER = /cookie|auth|token|key|secret|session|password/i;
export function safeHeaders(headers, key) {
  const shown = {};
  const dropped = [];
  headers?.forEach?.((v, k) => {
    if (SECRET_HEADER.test(k)) dropped.push(k);
    else shown[k] = scrub(v, key);
  });
  return { headers: shown, dropped };
}

// What was sent, as the page may see it: never the Authorization header (it carries the key).
function rawRequest(url, headers, bodyText, key) {
  const shown = Object.fromEntries(Object.entries(headers).filter(([k]) => !/^authorization$/i.test(k)));
  return { method: "POST", url, headers: shown, authorizationHidden: true, body: scrub(bodyText, key) };
}

const isMaxTokens = (data, text) => /max_tokens_exceeded/.test(typeof data?.detail === "string" ? data.detail : JSON.stringify(data?.detail ?? text));

// One classification. Returns {ok, simulated, provider, model, answers, inputTokens, usdReported,
// upstreamMs, serverTiming, status, error, fieldErrors, raw}. `raw` is the exact request body sent
// and the exact response body received, with status and non-secret headers; never the key.
// `fetchImpl` and `now` are injectable for tests.
// `images`: {placeholder: {name, format, data_base64}}; `attached`: placeholders sent with the message.
export async function classify({ setup, message, provider = "typesafe", model, keys = {}, longContext = false, images = {}, attached = [], fetchImpl = fetch, now = () => performance.now(), timeoutMs = 30000 }) {
  const p = PROVIDERS[provider];
  if (!p) return { ok: false, error: "Nhà cung cấp không hợp lệ" };
  if (longContext && !p.longContext) return { ok: false, provider, error: `${p.label}: ${LONG_CONTEXT_WHY}` };
  const key = keys[p.env];
  const mdl = model || p.models[0];
  const refuse = (error) => ({ ok: false, provider, model: mdl, error });
  let body;
  try {
    body = buildRequest(setup, message, mdl, { images, attached });
  } catch (e) {
    return refuse(e.message);
  }
  const box = hasBox(setup);
  const needsImages = !!body.assets || box;
  if (needsImages && !p.images) return refuse(`${p.label}: ${IMAGES_WHY}`);
  if (box && !boxSupported(mdl)) return refuse(`Câu hỏi box cần Jev 1.14 trở lên; ${mdl} không có box. Chọn jev-latest, jev-1.14.0 hoặc jev-1.16.0.`);
  // The Images header goes with every request that has an image or a box question.
  const headers = { "Content-Type": "application/json", ...(longContext ? { [LONG_CONTEXT_HEADER]: "true" } : {}), ...(needsImages ? { [IMAGES_HEADER]: "true" } : {}) };
  const bodyText = JSON.stringify(body);
  const size = Buffer.byteLength(bodyText);
  if (size > IMAGE_LIMITS.maxBodyBytes) return refuse(`Yêu cầu nặng ${kb(size)}, quá 32 MiB API nhận. Bớt ảnh hoặc dùng ảnh nhỏ hơn.`);
  const names = Object.fromEntries(Object.entries(images).map(([ph, i]) => [ph, i?.name]));
  const short = shortenBody(bodyText, body.assets, names);
  if (!key) return simulate({ setup, message, provider, model: mdl, url: p.url, headers, longContext, body, shown: short, size });
  const raw = { simulated: false, imagesSent: Object.keys(body.assets || {}), request: { ...rawRequest(p.url, headers, short.text, key), bytes: size, markers: short.markers, imagesShortened: !!body.assets }, response: null };
  const t0 = now();
  let res;
  try {
    res = await fetchImpl(p.url, {
      method: "POST",
      headers: { ...headers, Authorization: `Bearer ${key}` },
      body: bodyText,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    return {
      ok: false,
      simulated: false,
      provider,
      model: mdl,
      upstreamMs: now() - t0,
      error: scrub(e.name === "TimeoutError" ? `Quá ${timeoutMs / 1000} giây không trả lời` : `Không gọi được: ${e.message}`, key),
      raw,
    };
  }
  // An error may echo the request back (a 422's `input`): its base64 is shortened like the request's.
  const text = shortenBody(await res.text(), body.assets, names).text;
  const upstreamMs = now() - t0;
  const rh = safeHeaders(res.headers, key);
  raw.response = { status: res.status, statusText: res.statusText || "", headers: rh.headers, droppedHeaders: rh.dropped, body: scrub(text, key) };
  // No server-side timing is documented; if the provider sends a Server-Timing header, keep it.
  const serverTiming = res.headers?.get?.("server-timing") || null;
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {}
  if (!res.ok) {
    const detail = data?.detail ?? data?.error?.message ?? text.slice(0, 500);
    const fieldErrors = res.status === 422 ? validationByField(data?.detail) : null;
    const what = res.status === 400 && isMaxTokens(data, text) ? "Vượt giới hạn ngữ cảnh (max_tokens_exceeded)" : ERRORS[res.status] || "Lỗi";
    return {
      ok: false,
      simulated: false,
      provider,
      model: mdl,
      status: res.status,
      upstreamMs,
      serverTiming: serverTiming && scrub(serverTiming, key),
      error: scrub(`${res.status} ${what}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`, key),
      fieldErrors: fieldErrors && JSON.parse(scrub(JSON.stringify(fieldErrors), key)),
      raw,
    };
  }
  const n = normalizeResponse(setup, data);
  // Vercel puts its cost and generation id in provider_metadata.gateway.
  const gw = data?.provider_metadata?.gateway || {};
  const gwCost = gw.cost == null || gw.cost === "" ? null : Number(gw.cost);
  return {
    ok: true,
    simulated: false,
    provider,
    model: n.model || mdl,
    answers: n.answers,
    inputTokens: n.inputTokens,
    outputTokens: n.outputTokens,
    usdReported: n.reportedCost ?? (Number.isFinite(gwCost) ? gwCost : null),
    upstreamMs,
    serverTiming: serverTiming && scrub(serverTiming, key),
    requestId: res.headers?.get?.("x-request-id") || data?.id || gw.generationId || null,
    raw,
  };
}
