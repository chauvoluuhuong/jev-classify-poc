// Editing the list of questions: add, change type, duplicate, move. Pure functions over plain
// objects, so the page and the tests share them. The page loads this file.
//
// A question as the page keeps it:
//   choice: {id, type: "choice", instructions, options: [{name, description}]}
//   yesno:  {id, type: "yesno",  instructions, yes, no}            (the API's "noul")
//   score:  {id, type: "score",  instructions, levels: [text]}     (level i scores i, from 0)
import { NAME_RULE, MAX_CHOICES, MAX_LEVELS } from "./parse.mjs";

export const TYPE_LABELS = {
  choice: "Chọn một (choice)",
  yesno: "Có / không (noul)",
  score: "Thang điểm (score)",
  box: "Khung trong ảnh (box)",
};

const clean = (s) => String(s ?? "").trim();

// A name not used by any of `taken`: base, base_2, base_3…
export function uniqueName(base, taken) {
  const used = new Set(taken.map(clean));
  let b = clean(base).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 56) || "cau";
  if (!NAME_RULE.test(b)) b = "cau";
  if (!used.has(b)) return b;
  for (let n = 2; ; n++) if (!used.has(`${b}_${n}`)) return `${b}_${n}`;
}

export function newQuestion(type, taken = []) {
  const id = uniqueName(`cau_${taken.length + 1}`, taken);
  if (type === "yesno") return { id, type, instructions: "", yes: "", no: "" };
  if (type === "score") return { id, type, instructions: "", levels: ["", "", ""] };
  if (type === "box") return { id, type, instructions: "" };
  return { id, type: "choice", instructions: "", options: [{ name: "", description: "" }, { name: "", description: "" }] };
}

// Only the fields of its own type, so nothing stale is saved or sent.
function only(q) {
  const base = { id: q.id, type: q.type, instructions: q.instructions ?? "" };
  if (q.type === "choice") return { ...base, options: q.options };
  if (q.type === "yesno") return { ...base, yes: q.yes ?? "", no: q.no ?? "" };
  if (q.type === "box") return base;
  return { ...base, levels: q.levels };
}

// The question as another type, keeping what can be kept: the name and the instructions always;
// criteria carried across where they fit (choices ↔ levels, yes/no texts ↔ two choices).
// `kept` remembers what each type had, so switching back restores it exactly.
// Returns {question, kept, dropped}: dropped = how many items did not fit (score has 10 levels).
export function convertQuestion(q, to, kept = {}) {
  const from = q.type;
  if (from === to) return { question: q, kept, dropped: 0 };
  const memory = { ...kept, [from]: only(q) };
  if (memory[to]) return { question: { ...memory[to], id: q.id, instructions: q.instructions ?? "" }, kept: memory, dropped: 0 };
  const base = { id: q.id, type: to, instructions: q.instructions ?? "" };
  let dropped = 0;
  // box has no criteria: what the old type had is remembered in `kept`, not sent.
  if (to === "box") {
    const had = from === "choice" ? (q.options || []).filter((o) => clean(o.name) || clean(o.description)).length : from === "score" ? (q.levels || []).filter(clean).length : [q.yes, q.no].filter(clean).length;
    return { question: base, kept: memory, dropped: had };
  }
  // The criteria of the old type as a list of [name, description].
  let items = [];
  if (from === "choice") items = (q.options || []).map((o) => [clean(o.name), clean(o.description)]).filter(([n, d]) => n || d);
  if (from === "yesno") items = [["có", clean(q.yes)], ["không", clean(q.no)]];
  if (from === "score") items = (q.levels || []).map((l, i) => [String(i), clean(l)]).filter(([, d]) => d);
  if (to === "choice") {
    const options = items.map(([name, description]) => ({ name, description })).slice(0, MAX_CHOICES);
    while (options.length < 2) options.push({ name: "", description: "" });
    return { question: { ...base, options }, kept: memory, dropped };
  }
  if (to === "score") {
    const levels = items.map(([n, d]) => (d && n && from === "choice" ? `${n}: ${d}` : d || n));
    dropped = Math.max(0, levels.length - MAX_LEVELS);
    const out = levels.slice(0, MAX_LEVELS);
    while (out.length < 2) out.push("");
    return { question: { ...base, levels: out }, kept: memory, dropped };
  }
  // to yes/no: a choice or level that reads as yes or no gives its text; nothing else fits.
  const yesLike = /^(có|co|yes|true|1|đúng|dung)$/i;
  const noLike = /^(không|khong|no|false|0|sai)$/i;
  const yes = items.find(([n]) => yesLike.test(n))?.[1] || "";
  const no = items.find(([n]) => noLike.test(n))?.[1] || "";
  dropped = items.filter(([n]) => !yesLike.test(n) && !noLike.test(n)).length;
  return { question: { ...base, yes, no }, kept: memory, dropped };
}

export function duplicateQuestion(q, taken) {
  return { ...structuredClone(only(q)), id: uniqueName(`${clean(q.id) || "cau"}_ban_sao`, taken) };
}

// Move item i by d (-1 up, +1 down) in place; returns the new index.
export function move(list, i, d) {
  const j = i + d;
  if (j < 0 || j >= list.length) return i;
  [list[i], list[j]] = [list[j], list[i]];
  return j;
}
