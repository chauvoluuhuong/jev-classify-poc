// "Mô phỏng": no key, so no call. Made-up answers from a few keywords and a made-up delay, so the
// page can be tried. Every result carries simulated: true and the page marks it everywhere.
import { buildRequest, normalizeResponse } from "./parse.mjs";
import { limits } from "./limits.mjs";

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
  if (q.type === "box") {
    // A made-up box somewhere in the middle of the image.
    const top = 0.1 + rand() * 0.4;
    const left = 0.1 + rand() * 0.4;
    return { type: "box", box: { top, left, bottom: Math.min(0.95, top + 0.2 + rand() * 0.3), right: Math.min(0.95, left + 0.2 + rand() * 0.3) }, confidence: rand() < 0.3 ? null : 0.5 + rand() * 0.45 };
  }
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

// The same request a real call would send is built (so the page can show it), and a made-up
// response in TypeSafe's own shape is returned as the raw response, marked simulated.
export async function simulate({ setup, message, provider, model, url = "", headers = {}, longContext = false, body = null, shown = null, size = null, rand = Math.random, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const delay = 60 + rand() * 340;
  await sleep(delay);
  const req = body || buildRequest(setup, message, model);
  const text = shown?.text ?? JSON.stringify(req);
  const request = { method: "POST", url, headers, authorizationHidden: true, body: text, bytes: size ?? text.length, markers: shown?.markers || {}, imagesShortened: !!req.assets };
  // Roughly 4 characters per token, and a made-up 300 per image (TypeSafe gives no formula):
  // made-up figures, like everything else here.
  const inputTokens = Math.ceil(JSON.stringify({ ...req, assets: undefined }).length / 4) + Object.keys(req.assets || {}).length * 300;
  const fakeModel = `${model} (mô phỏng)`;
  const base = { simulated: true, provider, model: fakeModel, upstreamMs: delay, serverTiming: null };
  const lim = limits(longContext);
  if (inputTokens > lim.perRequest) {
    const body = JSON.stringify({ detail: "max_tokens_exceeded" });
    return {
      ...base,
      ok: false,
      status: 400,
      error: `400 Vượt giới hạn ngữ cảnh (max_tokens_exceeded) — mô phỏng: ước ${inputTokens} token > ${lim.perRequest}.`,
      raw: { simulated: true, imagesSent: Object.keys(req.assets || {}), request, response: { status: 400, statusText: "", headers: { "content-type": "application/json" }, droppedHeaders: [], body } },
    };
  }
  const answers = {};
  for (const q of setup.questions) answers[String(q.id).trim()] = fakeAnswer(q, message, rand);
  const resBody = JSON.stringify({ model: fakeModel, answers, usage: { input_tokens: inputTokens, output_tokens: 0 } });
  const n = normalizeResponse(setup, JSON.parse(resBody));
  return {
    ...base,
    ok: true,
    answers: n.answers,
    inputTokens,
    outputTokens: 0,
    usdReported: null,
    raw: { simulated: true, imagesSent: Object.keys(req.assets || {}), request, response: { status: 200, statusText: "", headers: { "content-type": "application/json" }, droppedHeaders: [], body: resBody } },
  };
}
