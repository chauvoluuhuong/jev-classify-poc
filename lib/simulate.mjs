// "Mô phỏng": no key, so no call. Made-up answers from a few keywords and a made-up delay, so the
// page can be tried. Every result carries simulated: true and the page marks it everywhere.
import { normalizeAnswer } from "./parse.mjs";

const plain = (s) =>
  String(s ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/đ/g, "d")
    .toLowerCase();

// A made-up probability per option: options whose name or description shares words with the
// message get more weight; a little noise on top.
function fakeChoice(q, message, rand) {
  const words = new Set(plain(message).split(/[^a-z0-9]+/).filter((w) => w.length > 1));
  const opts = q.options.filter((o) => String(o.name ?? "").trim());
  const w = opts.map((o) => {
    const own = plain(`${o.name} ${o.description || ""}`).split(/[^a-z0-9]+/);
    const hits = own.filter((x) => x.length > 2 && words.has(x)).length;
    return 0.3 + hits * 1.5 + rand() * 0.4;
  });
  const sum = w.reduce((a, b) => a + b, 0);
  const probabilities = Object.fromEntries(opts.map((o, i) => [String(o.name).trim(), w[i] / sum]));
  const best = Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0];
  return { type: "choice", choice: best[0], confidence: best[1], probabilities };
}

function fakeAnswer(q, message, rand) {
  if (q.type === "choice") return fakeChoice(q, message, rand);
  if (q.type === "yesno") {
    const spammy = /(vay|lai suat|khuyen mai|click|link|giam gia|trung thuong|http)/.test(plain(message));
    return { type: "noul", noul: spammy ? 0.8 + rand() * 0.15 : 0.1 + rand() * 0.2 };
  }
  const levels = q.levels.filter((l) => String(l).trim());
  const raw = levels.map(() => rand() + 0.05);
  const s = raw.reduce((a, b) => a + b, 0);
  const probabilities = Object.fromEntries(raw.map((v, i) => [String(i), v / s]));
  const score = raw.reduce((acc, v, i) => acc + (i * v) / s, 0);
  return {
    type: "score",
    score,
    confidence: Math.max(...raw) / s,
    legend: Object.fromEntries(levels.map((l, i) => [String(i), l])),
    probabilities,
  };
}

export async function simulate({ setup, message, provider, model, rand = Math.random, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const delay = 60 + rand() * 340;
  await sleep(delay);
  const answers = {};
  for (const q of setup.questions) answers[String(q.id).trim()] = normalizeAnswer(q, fakeAnswer(q, message, rand));
  const chars = JSON.stringify(setup).length + String(message).length;
  return {
    ok: true,
    simulated: true,
    provider,
    model: `${model} (mô phỏng)`,
    answers,
    // Roughly 4 characters per token: a made-up figure, like everything else here.
    inputTokens: Math.ceil(chars / 4),
    outputTokens: 0,
    usdReported: null,
    upstreamMs: delay,
    serverTiming: null,
  };
}
