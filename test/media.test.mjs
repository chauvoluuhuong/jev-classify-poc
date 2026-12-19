// Images and box questions: request building with assets and placeholders, the Images header,
// base64 kept out of what the page and the logs see, box answers, and what each model and
// provider allows. Every image here is drawn by the test (plain coloured pixels).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { deflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createApp } from "../lib/app.mjs";
import { classify } from "../lib/providers.mjs";
import { buildRequest, normalizeAnswer, messagesFromCsv, checkSetup } from "../lib/parse.mjs";
import { imageInfo, imageProblem, buildAssets, shortenBody, expandBody, boxSupported, IMAGES_HEADER } from "../lib/media.mjs";
import { convertQuestion } from "../lib/questions.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const KEY = "ts-test-SECRET-0123456789abcdef";
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// A real PNG of one colour, w × h.
function png(w, h, { animated = false } = {}) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(t));
    return Buffer.concat([len, t, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, 0x7a)]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    ...(animated ? [chunk("acTL", Buffer.alloc(8))] : []),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
// The start of a JPEG: SOI, an APP0 segment, then a baseline frame header with the size.
function jpegHead(w, h) {
  const app0 = [0xff, 0xe0, 0x00, 0x10, ...Buffer.from("JFIF\0"), 1, 1, 0, 0, 1, 0, 1, 0, 0];
  const sof = [0xff, 0xc0, 0x00, 0x11, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1];
  return Buffer.from([0xff, 0xd8, ...app0, ...sof, 0xff, 0xd9]);
}

const PH1 = "3f2b8c1e-0000-4000-8000-000000000001";
const PH2 = "3f2b8c1e-0000-4000-8000-000000000002";
const IMG1 = png(400, 300);
const IMG2 = png(320, 320);
const images = {
  [PH1]: { name: "mau-1.png", format: "png", data_base64: IMG1.toString("base64") },
  [PH2]: { name: "mau-2.png", format: "png", data_base64: IMG2.toString("base64") },
};
const choiceQ = { id: "loai", type: "choice", instructions: "Ảnh này là gì?", options: [{ name: "bien_lai", description: "" }, { name: "khac", description: "" }] };
const boxQ = { id: "o_do", type: "box", instructions: "Khoanh hình đỏ." };

test("images are read from their own bytes and checked against the documented limits", () => {
  assert.deepEqual(imageInfo(IMG1), { format: "png", width: 400, height: 300, animated: false });
  assert.equal(imageInfo(png(400, 300, { animated: true })).animated, true);
  assert.deepEqual(imageInfo(jpegHead(1200, 800)), { format: "jpeg", width: 1200, height: 800, animated: false });
  assert.equal(imageInfo(Buffer.from("RIFF\0\0\0\0WEBPVP8 ")).format, "webp");
  assert.equal(imageInfo(Buffer.from("GIF89a......")).format, "gif");
  assert.equal(imageInfo(Buffer.from("hello world, not an image")).format, null);

  assert.equal(imageProblem(imageInfo(IMG1), IMG1.length), "");
  assert.match(imageProblem(imageInfo(png(120, 90)), 100), /ít nhất 280 px/);
  assert.match(imageProblem(imageInfo(jpegHead(2000, 600)), 100), /tối đa 1568 px/);
  assert.match(imageProblem(imageInfo(png(400, 300, { animated: true })), 100), /PNG động/);
  assert.match(imageProblem({ format: "webp" }, 100), /chỉ nhận PNG hoặc JPEG/);
  assert.match(imageProblem(imageInfo(jpegHead(1200, 800)), 17 * 1024 * 1024), /quá 16 MiB/);
  assert.match(imageProblem({ format: null }, 1), /không phải ảnh PNG hay JPEG/);
});

test("simple state: ticked images go in state.images and in assets; the request is otherwise unchanged", () => {
  const setup = { context: "Shop", questions: [choiceQ] };
  const none = buildRequest(setup, "hi", "jev-latest", { images, attached: [] });
  assert.deepEqual(Object.keys(none), ["model", "state", "questions"], "no image used: no assets at all");
  const r = buildRequest(setup, "chuyen khoan roi", "jev-latest", { images, attached: [PH1] });
  assert.deepEqual(r.state, { context: "Shop", message: "chuyen khoan roi", images: [PH1] });
  assert.deepEqual(Object.keys(r.assets), [PH1], "only referenced images are sent: an unused asset is a 400");
  assert.deepEqual(r.assets[PH1], { type: "image", format: "png", data_base64: images[PH1].data_base64 });
});

test("placeholders anywhere: inside a string, in instructions and criteria, and {{image}} in free state", () => {
  const setup = {
    stateMode: "free",
    stateText: JSON.stringify({ msg: "{{message}}", photo: "{{image}}", note: `so sánh với ${PH2}` }),
    questions: [{ ...choiceQ, options: [{ name: "giong", description: `giống ${PH2}` }, { name: "khac", description: "" }] }, boxQ],
  };
  const r = buildRequest(setup, "xem anh", "jev-1.16.0", { images, attached: [PH1] });
  assert.deepEqual(r.state, { msg: "xem anh", photo: PH1, note: `so sánh với ${PH2}` });
  assert.deepEqual(Object.keys(r.assets).sort(), [PH1, PH2].sort());
  assert.deepEqual(r.questions.o_do, { type: "box", instructions: "Khoanh hình đỏ." }, "box: instructions only, no criteria");
  // A placeholder only in instructions still counts as used.
  const inInstr = buildRequest({ context: "", questions: [{ ...choiceQ, instructions: `Ảnh ${PH2} là gì?` }] }, "x", "jev-latest", { images, attached: [] });
  assert.deepEqual(Object.keys(inInstr.assets), [PH2]);
  // {{image}} with no image to put there is refused before sending.
  assert.throws(() => buildRequest({ ...setup, questions: [choiceQ] }, "x", "jev-latest", { images, attached: [] }), /\{\{image\}\}/);
  // A box question needs an image in the request.
  assert.throws(() => buildRequest({ context: "", questions: [boxQ] }, "x", "jev-latest", { images, attached: [] }), /box cần một ảnh/);
  assert.deepEqual(checkSetup({ context: "", questions: [boxQ] }), [], "box is a valid question type");
});

test("assets refuse a broken image entry before anything is sent", () => {
  const st = { images: [PH1] };
  assert.throws(() => buildAssets(st, {}, { [PH1]: { name: "x.gif", format: "gif", data_base64: "AAAA" } }), /png hoặc jpeg/);
  assert.throws(() => buildAssets(st, {}, { [PH1]: { name: "x.png", format: "png", data_base64: "not base64!" } }), /base64 hỏng/);
  assert.deepEqual(buildAssets(st, {}, { [PH1]: { name: "x.jpg", format: "jpg", data_base64: "AAAA" } })[PH1].format, "jpeg");
});

test("the Images header goes only with a request that has an image or a box question", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push(init);
    return json(200, { model: "jev-1.14.0", answers: {}, usage: { input_tokens: 300, output_tokens: 1 } });
  };
  const keys = { TYPESAFE_API_KEY: KEY };
  await classify({ setup: { context: "", questions: [choiceQ] }, message: "x", keys, images, attached: [], fetchImpl });
  assert.equal(seen[0].headers[IMAGES_HEADER], undefined, "no image, no box: no header");
  await classify({ setup: { context: "", questions: [choiceQ] }, message: "x", keys, images, attached: [PH1], fetchImpl });
  assert.equal(seen[1].headers[IMAGES_HEADER], "true", "an image (with a choice question): header on");
  await classify({ setup: { context: "", questions: [boxQ] }, message: "x", keys, images, attached: [PH1], fetchImpl });
  assert.equal(seen[2].headers[IMAGES_HEADER], "true");
  assert.equal(JSON.parse(seen[2].body).assets[PH1].data_base64, images[PH1].data_base64, "the provider gets the full image");
});

test("box needs Jev 1.14 or later; images and box are refused through gateways, with nothing sent", async () => {
  assert.equal(boxSupported("jev-1.13.0"), false);
  assert.equal(boxSupported("typesafe/jev-1.13"), false);
  assert.equal(boxSupported("typesafe-ai/jev-1.13.0"), false);
  for (const m of ["jev-latest", "jev-1.14.0", "jev-1.16.0", "typesafe/jev-1.14"]) assert.equal(boxSupported(m), true, m);
  let calls = 0;
  const fetchImpl = async () => (calls++, json(200, {}));
  const keys = { TYPESAFE_API_KEY: KEY, OPENROUTER_API_KEY: KEY, AI_GATEWAY_API_KEY: KEY };
  const old = await classify({ setup: { context: "", questions: [boxQ] }, message: "x", model: "jev-1.13.0", keys, images, attached: [PH1], fetchImpl });
  assert.equal(old.ok, false);
  assert.match(old.error, /1\.14 trở lên/);
  for (const provider of ["openrouter", "vercel"]) {
    const r = await classify({ setup: { context: "", questions: [choiceQ] }, message: "x", provider, keys, images, attached: [PH1], fetchImpl });
    assert.equal(r.ok, false, provider);
    assert.match(r.error, /chỉ dùng được khi gọi thẳng TypeSafe/);
  }
  assert.equal(calls, 0, "nothing went out");
});

test("on screen, base64 is shortened in the request and in an echoed error; the full body can be rebuilt exactly", async () => {
  let sent = null;
  const fetchImpl = async (url, init) => {
    sent = init.body;
    const echo = JSON.parse(init.body).assets[PH1].data_base64;
    return json(422, { detail: [{ loc: ["body", "assets", PH1, "data_base64"], msg: "bad image", type: "value_error", input: echo }] });
  };
  const r = await classify({ setup: { context: "", questions: [choiceQ] }, message: "x", keys: { TYPESAFE_API_KEY: KEY }, images, attached: [PH1], fetchImpl });
  const b64 = images[PH1].data_base64;
  assert.ok(!r.raw.request.body.includes(b64), "request on screen: shortened");
  assert.match(r.raw.request.body, /<base64 · ảnh 1 · mau-1\.png · \d+ KB>/);
  assert.ok(!r.raw.response.body.includes(b64), "an echo in the response: shortened too");
  assert.ok(!r.error.includes(b64));
  assert.equal(r.raw.request.imagesShortened, true);
  assert.equal(r.raw.request.bytes, Buffer.byteLength(sent), "the size shown is the size sent");
  assert.deepEqual(r.raw.imagesSent, [PH1]);
  assert.equal(expandBody(r.raw.request.body, r.raw.request.markers, images), sent, "copy / export with images gives the exact body");
  assert.ok(!JSON.stringify(r).includes(KEY));
  // Two images of the same size still get distinct markers.
  const both = { [PH1]: { data_base64: "AAAA" }, [PH2]: { data_base64: "BBBB" } };
  const s = shortenBody(JSON.stringify({ assets: both }), both, {});
  assert.equal(Object.keys(s.markers).length, 2);
  assert.equal(expandBody(s.text, s.markers, both), JSON.stringify({ assets: both }));
});

test("box answers: the four edges, confidence that may be null, and a broken box reported", () => {
  const a = normalizeAnswer(boxQ, { type: "box", box: { top: 0.2, bottom: 0.66, left: 0.19, right: 0.68 }, confidence: null });
  assert.deepEqual(a.box, { top: 0.2, bottom: 0.66, left: 0.19, right: 0.68 });
  assert.equal(a.confidence, null);
  assert.equal(a.decision, "0.20 0.19 0.66 0.68");
  assert.equal(a.error, undefined);
  assert.equal(normalizeAnswer(boxQ, { type: "box", box: { top: 0.1, bottom: 0.9, left: 0.1, right: 0.9 }, confidence: 0.92 }).confidence, 0.92);
  const bad = normalizeAnswer(boxQ, { type: "box", box: { top: 0.1 } });
  assert.equal(bad.box, null);
  assert.match(bad.error, /thiếu toạ độ/);
});

test("changing a question to box and back keeps what it had", () => {
  const r = convertQuestion(choiceQ, "box", {});
  assert.deepEqual(r.question, { id: "loai", type: "box", instructions: "Ảnh này là gì?" });
  assert.equal(r.dropped, 2, "two options not used by box");
  const back = convertQuestion(r.question, "choice", r.kept);
  assert.deepEqual(back.question.options, choiceQ.options);
});

test("CSV: an image column names the image of each row", () => {
  const rows = messagesFromCsv("message,route,image\nchuyen khoan roi,tra loi,bien-lai.png\nkhong anh,spam,\n", ["route"]);
  assert.equal(rows[0].image, "bien-lai.png");
  assert.equal(rows[1].image, undefined);
  assert.deepEqual(rows[0].expect, { route: "tra loi" });
  assert.equal(messagesFromCsv("tin nhắn,ảnh\nxin chao,a.jpg\n")[0].image, "a.jpg");
});

test("through the local server: images checked from their bytes, simulated box marked, no base64 in the logs", async () => {
  const printed = [];
  const saved = { log: console.log, error: console.error, warn: console.warn };
  for (const k of Object.keys(saved)) console[k] = (...a) => printed.push(a.join(" "));
  let port = 0;
  const server = createServer(createApp({ root, keys: () => ({}), port: () => port, envFile: join(root, "test", ".no-such-env") }));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  const call = (body) =>
    fetch(`http://127.0.0.1:${port}/api/classify`, { method: "POST", headers: { "content-type": "application/json", Origin: `http://127.0.0.1:${port}` }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    const tiny = await call({ provider: "typesafe", setup: { context: "", questions: [choiceQ] }, message: "x", images: { [PH1]: { name: "nho.png", format: "png", data_base64: png(100, 100).toString("base64") } }, attached: [PH1] });
    assert.equal(tiny.status, 422);
    assert.match(tiny.body.error, /nho\.png: 100×100 px/);
    const ok = await call({ provider: "typesafe", model: "jev-latest", setup: { context: "", questions: [choiceQ, boxQ] }, message: "x", images, attached: [PH1] });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.simulated, true);
    assert.equal(ok.body.raw.simulated, true);
    assert.equal(ok.body.raw.request.headers[IMAGES_HEADER], "true");
    assert.deepEqual(ok.body.raw.imagesSent, [PH1]);
    assert.ok(ok.body.answers.o_do.box, "a made-up box");
    assert.ok(!JSON.stringify(ok.body).includes(images[PH1].data_base64), "nothing sent back to the page carries the base64");
    const old = await call({ provider: "typesafe", model: "jev-1.13.0", setup: { context: "", questions: [boxQ] }, message: "x", images, attached: [PH1] });
    assert.equal(old.body.ok, false);
    assert.match(old.body.error, /1\.14/);
  } finally {
    server.close();
    Object.assign(console, saved);
  }
  assert.ok(!printed.some((l) => l.includes(images[PH1].data_base64.slice(0, 64))), "no base64 printed");
});
