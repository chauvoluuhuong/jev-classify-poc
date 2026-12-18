// Turning what the owner types into API requests, and API answers into what the page shows.
// API shape: https://docs.typesafe.ai/api/system-one (checked 18 Dec 2026).

export const QUESTION_TYPES = ["choice", "yesno", "score"];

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
const EXPECTED = /^(expected|label|answer|kỳ vọng|ky vong|đáp án|dap an|nhãn|nhan)$/i;

// A CSV file: first column the message, second (optional) the expected answer. A header row
// is recognised by its names and skipped.
export function messagesFromCsv(text) {
  const rows = parseCsv(text);
  let mi = 0;
  let ei = 1;
  if (rows[0] && rows[0].some((c) => HEADER.test(c.trim()))) {
    const h = rows.shift().map((c) => c.trim());
    mi = h.findIndex((c) => HEADER.test(c));
    const e = h.findIndex((c) => EXPECTED.test(c));
    ei = e;
  }
  return rows
    .map((r) => ({ text: (r[mi] ?? "").trim(), expected: ei >= 0 ? (r[ei] ?? "").trim() : "" }))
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

// Problems with a setup, in Vietnamese, or [] when it can be sent.
export function checkSetup(setup) {
  const out = [];
  const qs = setup?.questions || [];
  if (!qs.length) out.push("Cần ít nhất một yêu cầu phân loại.");
  const ids = new Set();
  for (const [i, q] of qs.entries()) {
    const name = `Yêu cầu ${i + 1}`;
    const id = clean(q.id);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) out.push(`${name}: mã chỉ gồm chữ không dấu, số, _ hoặc -.`);
    else if (ids.has(id)) out.push(`${name}: mã “${id}” bị trùng.`);
    ids.add(id);
    if (!QUESTION_TYPES.includes(q.type)) out.push(`${name}: kiểu không hợp lệ.`);
    if (q.type === "choice") {
      const opts = (q.options || []).filter((o) => clean(o.name));
      if (!opts.length) out.push(`${name}: cần ít nhất một lựa chọn.`);
      if (opts.length > 255) out.push(`${name}: tối đa 255 lựa chọn.`);
      const names = opts.map((o) => clean(o.name));
      if (new Set(names).size !== names.length) out.push(`${name}: tên lựa chọn bị trùng.`);
    }
    if (q.type === "score") {
      const lv = (q.levels || []).map(clean).filter(Boolean);
      if (lv.length < 1 || lv.length > 10) out.push(`${name}: thang điểm cần 1 đến 10 mức.`);
    }
  }
  return out;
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
  }
  return out;
}

// What the classifier reads: the owner's context and the message, as one object.
export function apiState(setup, message) {
  const context = clean(setup.context);
  return context ? { context, message: String(message) } : { message: String(message) };
}

export function buildRequest(setup, message, model) {
  return { model, state: apiState(setup, message), questions: apiQuestions(setup) };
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
