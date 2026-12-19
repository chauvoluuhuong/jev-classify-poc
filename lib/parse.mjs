// Turning what the owner types into API requests, and API answers into what the page shows.
// API shape: https://docs.typesafe.ai/api/system-one (checked 18 Dec 2026).

import { buildAssets } from "./media.mjs";

// box: where something is in an image (needs an image in the request and Jev 1.14 or later).
export const QUESTION_TYPES = ["choice", "yesno", "score", "box"];

// ---- messages to classify -------------------------------------------------------------------

// One CSV line or block into rows of cells: commas or semicolons, "quoted" cells with "" inside.
export function parseCsv(text) {
  const src = String(text ?? "").replace(/^﻿/, "");
  const firstLine = src.split(/\r?\n/, 1)[0] || "";
  const sep = (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ";" : ",";
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === sep) (row.push(cell), (cell = ""));
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  if (cell !== "" || row.length) (row.push(cell), rows.push(row));
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

const HEADER = /^(message|messages|text|tin|tin nhắn|tin nhan|nội dung|noi dung)$/i;
// A column naming the message's image: a file name among the images added on the page.
const IMAGE_COL = /^(image|ảnh|anh|hình|hinh|hình ảnh|hinh anh)$/i;
const EXPECTED = /^(expected|label|answer|kỳ vọng|ky vong|đáp án|dap an|nhãn|nhan)$/i;

// A CSV file: first column the message, second (optional) the expected answer. A header row
// is recognised by its names and skipped. With `keys` (the question names), header columns named
// after a question hold that question's expected answer: {text, expected, expect: {name: answer}}.
export function messagesFromCsv(text, keys = []) {
  const rows = parseCsv(text);
  let mi = 0;
  let ei = 1;
  let cols = [];
  let ii = -1;
  if (rows[0] && rows[0].some((c) => HEADER.test(c.trim()) || keys.includes(c.trim()) || IMAGE_COL.test(c.trim()))) {
    const h = rows.shift().map((c) => c.trim());
    mi = Math.max(0, h.findIndex((c) => HEADER.test(c)));
    ei = h.findIndex((c) => EXPECTED.test(c));
    ii = h.findIndex((c) => IMAGE_COL.test(c));
    cols = keys.map((k) => [k, h.indexOf(k)]).filter(([, i]) => i >= 0 && i !== mi);
  }
  return rows
    .map((r) => {
      const m = { text: (r[mi] ?? "").trim(), expected: ei >= 0 ? (r[ei] ?? "").trim() : "" };
      if (cols.length) m.expect = Object.fromEntries(cols.map(([k, i]) => [k, (r[i] ?? "").trim()]).filter(([, v]) => v));
      if (ii >= 0 && (r[ii] ?? "").trim()) m.image = r[ii].trim();
      return m;
    })
    .filter((m) => m.text);
}

// Pasted text: one message per line. A tab (pasting two spreadsheet columns) or " => " splits
// off the expected answer.
export function messagesFromLines(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const m = l.includes("\t") ? l.split("\t") : l.split(/\s+=>\s+/);
      return { text: m[0].trim(), expected: (m[1] || "").trim() };
    })
    .filter((m) => m.text);
}

// ---- the setup (context + requirements) into a request --------------------------------------

const clean = (s) => String(s ?? "").trim();

// Question names: the API itself takes any string; the page keeps to names that also work as a
// CSV column and a file header.
export const NAME_RULE = /^[A-Za-z0-9_-]{1,64}$/;
export const MAX_CHOICES = 255;
export const MAX_LEVELS = 10;

// Problems, each tied to what it is about: {q: question index | "state" | null, msg} in Vietnamese.
// [] when the setup can be sent.
export function setupProblems(setup) {
  const out = [];
  const qs = setup?.questions || [];
  if (!qs.length) out.push({ q: null, msg: "Cần ít nhất một câu hỏi." });
  const ids = new Map();
  for (const [i, q] of qs.entries()) {
    const id = clean(q.id);
    const say = (msg, field) => out.push({ q: i, msg: `${id || `Câu hỏi ${i + 1}`}: ${msg}`, ...(field ? { field } : {}) });
    if (!id) say("cần một tên.", "id");
    else if (!NAME_RULE.test(id)) say("tên chỉ gồm chữ không dấu, số, _ hoặc - (tối đa 64 ký tự).", "id");
    else if (ids.has(id)) say(`tên trùng với câu hỏi ${ids.get(id) + 1}.`, "id");
    if (id && !ids.has(id)) ids.set(id, i);
    if (!QUESTION_TYPES.includes(q.type)) say("kiểu không hợp lệ.");
    if (q.type === "choice") {
      const opts = (q.options || []).filter((o) => clean(o.name));
      if (!opts.length) say("cần ít nhất một lựa chọn có tên.");
      if (opts.length > MAX_CHOICES) say(`tối đa ${MAX_CHOICES} lựa chọn (đang có ${opts.length}).`);
      const names = opts.map((o) => clean(o.name));
      const dup = names.find((n, k) => names.indexOf(n) !== k);
      if (dup) say(`lựa chọn “${dup}” bị trùng.`);
    }
    if (q.type === "score") {
      const lv = (q.levels || []).map(clean).filter(Boolean);
      if (lv.length < 1 || lv.length > MAX_LEVELS) say(`thang điểm cần 1 đến ${MAX_LEVELS} mức có mô tả (đang có ${lv.length}).`);
    }
  }
  if (setup?.stateMode === "free") {
    const st = parseFreeState(setup.stateText);
    if (!st.ok) out.push({ q: "state", msg: `State tự do: ${st.error}` });
  }
  return out;
}

export function checkSetup(setup) {
  return setupProblems(setup).map((p) => p.msg);
}

// The API's `questions` object. yes/no is the API's "noul" type.
export function apiQuestions(setup) {
  const out = {};
  for (const q of setup.questions) {
    const instructions = clean(q.instructions) || null;
    if (q.type === "choice")
      out[clean(q.id)] = {
        type: "choice",
        instructions,
        criteria: Object.fromEntries(
          q.options.filter((o) => clean(o.name)).map((o) => [clean(o.name), clean(o.description) || null]),
        ),
      };
    else if (q.type === "yesno") {
      const yes = clean(q.yes);
      const no = clean(q.no);
      out[clean(q.id)] = {
        type: "noul",
        instructions,
        ...(yes || no ? { criteria: { true: yes || null, false: no || null } } : {}),
      };
    } else if (q.type === "score")
      out[clean(q.id)] = {
        type: "score",
        instructions,
        criteria: q.levels.map(clean).filter(Boolean),
      };
    // box has no criteria: the answer is always a box.
    else if (q.type === "box") out[clean(q.id)] = { type: "box", instructions };
  }
  return out;
}

// What the classifier reads. Simple form: the owner's context and the message, as one object.
// Free form ("state tự do"): any JSON the API takes (a string, an object with any keys, or an
// array), with {{message}} replaced by the message being classified wherever it is in a string.
export const PLACEHOLDER = "{{message}}";
// In free state, {{image}} is replaced by the placeholder of the message's image (the batch row's
// image, or the first image ticked "kèm tin nhắn").
export const IMAGE_TOKEN = "{{image}}";

// The free state's text as JSON: {ok, value, hasPlaceholder} or {ok: false, error} with line and column.
export function parseFreeState(text) {
  const src = String(text ?? "");
  if (!src.trim()) return { ok: false, error: `trống. Viết JSON, ví dụ {"message": "${PLACEHOLDER}"}.` };
  let value;
  try {
    value = JSON.parse(src);
  } catch (e) {
    const pos = /position (\d+)/.exec(e.message);
    let where = "";
    if (pos) {
      const before = src.slice(0, +pos[1]).split("\n");
      where = ` ở dòng ${before.length}, cột ${before.at(-1).length + 1}`;
    }
    return { ok: false, error: `JSON không hợp lệ${where} (${e.message}).` };
  }
  if (value === null || !["string", "object"].includes(typeof value))
    return { ok: false, error: "state phải là chuỗi, object hoặc mảng (API không nhận số, true/false hay null)." };
  return { ok: true, value, hasPlaceholder: src.includes(PLACEHOLDER) };
}

// Every {{message}} (and {{image}}, when given) in every string, keys included, replaced.
export function fillPlaceholder(value, message, image) {
  const msg = String(message);
  const sub = (s) => {
    const out = s.split(PLACEHOLDER).join(msg);
    return image == null ? out : out.split(IMAGE_TOKEN).join(image);
  };
  if (typeof value === "string") return sub(value);
  if (Array.isArray(value)) return value.map((v) => fillPlaceholder(v, msg, image));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [sub(k), fillPlaceholder(v, msg, image)]));
  return value;
}

// The simple form written as free state: the starting point when the owner switches.
export function simpleAsFree(setup) {
  const context = clean(setup?.context);
  return JSON.stringify(context ? { context, message: PLACEHOLDER } : { message: PLACEHOLDER }, null, 2);
}

// `attached`: placeholders of the images sent with this message. Simple form: they go in
// state.images. Free state: the first one fills {{image}}; others are placed by the owner.
export function apiState(setup, message, attached = []) {
  if (setup?.stateMode === "free") {
    const st = parseFreeState(setup.stateText);
    if (!st.ok) throw new Error(`State tự do: ${st.error}`);
    if (st.value && JSON.stringify(st.value).includes(IMAGE_TOKEN) && !attached.length)
      throw new Error(`State tự do có ${IMAGE_TOKEN} nhưng tin này không kèm ảnh nào.`);
    return fillPlaceholder(st.value, message, attached[0] ?? null);
  }
  const context = clean(setup.context);
  const state = context ? { context, message: String(message) } : { message: String(message) };
  return attached.length ? { ...state, images: [...attached] } : state;
}

export const hasBox = (setup) => (setup?.questions || []).some((q) => q.type === "box");

// The request body. `media`: {images: {placeholder: {format, data_base64, name}}, attached: [placeholder]}.
// `assets` is added only for images the request refers to (an unreferenced asset is a 400).
export function buildRequest(setup, message, model, media = {}) {
  const state = apiState(setup, message, media.attached || []);
  const questions = apiQuestions(setup);
  const assets = buildAssets(state, questions, media.images || {});
  if (hasBox(setup) && !assets) throw new Error("Câu hỏi box cần một ảnh trong yêu cầu: đánh dấu một ảnh “kèm tin nhắn” hoặc chèn mã ảnh vào state.");
  return assets ? { model, state, questions, assets } : { model, state, questions };
}

// A 422's detail ([{loc, msg, type, input, ctx}]) grouped by what each line is about:
// {questionName | "state" | "": ["criteria → x: msg"]}. null when detail is not that list.
export function validationByField(detail) {
  if (!Array.isArray(detail)) return null;
  const out = {};
  for (const d of detail) {
    const loc = Array.isArray(d?.loc) ? d.loc.map(String) : [];
    const at = loc[0] === "body" ? loc.slice(1) : loc;
    const key = at[0] === "questions" && at[1] != null ? at[1] : at[0] === "state" ? "state" : "";
    const rest = key === "" ? at : at.slice(key === "state" ? 1 : 2);
    (out[key] ||= []).push(`${rest.length ? rest.join(" → ") + ": " : ""}${d?.msg ?? JSON.stringify(d)}`);
  }
  return out;
}

// ---- answers --------------------------------------------------------------------------------

// One API answer into {type, decision, confidence, probabilities, value}. `decision` is the label
// the page shows and compares with the expected answer.
// Probabilities as an object {option: p}. Some gateways send [{value, probability}] instead.
function asProbs(p) {
  if (Array.isArray(p))
    return Object.fromEntries(p.filter((x) => x && x.value != null).map((x) => [String(x.value), Number(x.probability)]));
  return p && typeof p === "object" ? p : {};
}

export function normalizeAnswer(q, a) {
  if (!a || typeof a !== "object") return { type: q?.type, decision: null, error: "Không có câu trả lời" };
  if (a.type === "refusal") return { type: q?.type, decision: null, error: "Mô hình từ chối trả lời" };
  if (a.type === "choice")
    return {
      type: "choice",
      decision: a.choice ?? null,
      confidence: a.confidence ?? null,
      probabilities: asProbs(a.probabilities),
    };
  if (a.type === "noul") {
    const p = Number(a.noul);
    return {
      type: "yesno",
      decision: p >= 0.5 ? "có" : "không",
      value: p,
      // The API gives no confidence for yes/no: the probability of the decision stands in.
      confidence: Number.isFinite(p) ? Math.max(p, 1 - p) : null,
      confidenceDerived: true,
      probabilities: { có: p, không: 1 - p },
    };
  }
  if (a.type === "score") {
    // TypeSafe sends a legend; an OpenAI-style answer carries the label in each probability item.
    const legend = a.legend || (Array.isArray(a.probabilities) ? Object.fromEntries(a.probabilities.filter((x) => x?.label).map((x) => [String(x.value), x.label])) : {});
    const probs = {};
    for (const [k, v] of Object.entries(asProbs(a.probabilities)))
      probs[`${k}${legend[k] ? " · " + legend[k] : ""}`] = v;
    return {
      type: "score",
      decision: Number.isFinite(a.score) ? Math.round(a.score) : null,
      value: a.score,
      confidence: a.confidence ?? null,
      probabilities: probs,
      legend,
    };
  }
  if (a.type === "box") {
    const b = a.box || {};
    const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
    const box = { top: n(b.top), bottom: n(b.bottom), left: n(b.left), right: n(b.right) };
    const ok = Object.values(box).every((v) => v != null);
    return {
      type: "box",
      box: ok ? box : null,
      // A short label so repeated runs can be compared ("the same box?").
      decision: ok ? `${box.top.toFixed(2)} ${box.left.toFixed(2)} ${box.bottom.toFixed(2)} ${box.right.toFixed(2)}` : null,
      // The API may send null: "null when the model does not provide confidence".
      confidence: a.confidence == null ? null : Number(a.confidence),
      probabilities: {},
      ...(ok ? {} : { error: "Câu trả lời box thiếu toạ độ" }),
    };
  }
  return { type: a.type, decision: null, error: `Kiểu trả lời chưa hỗ trợ: ${a.type}` };
}

export function normalizeResponse(setup, body) {
  const answers = {};
  for (const q of setup.questions) answers[clean(q.id)] = normalizeAnswer(q, body?.answers?.[clean(q.id)]);
  return {
    model: body?.model ?? null,
    answers,
    inputTokens: body?.usage?.input_tokens ?? null,
    outputTokens: body?.usage?.output_tokens ?? null,
    reportedCost: typeof body?.usage?.cost === "number" ? body.usage.cost : null,
  };
}
