// Questions added freely, free state with {{message}}, long context, and raw data that never
// carries the key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createApp } from "../lib/app.mjs";
import { classify } from "../lib/providers.mjs";
import { buildRequest, checkSetup, setupProblems, parseFreeState, fillPlaceholder, simpleAsFree, validationByField, messagesFromCsv } from "../lib/parse.mjs";
import { convertQuestion, duplicateQuestion, newQuestion, uniqueName, move } from "../lib/questions.mjs";
import { limits } from "../lib/limits.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const KEY = "ts-test-SECRET-0123456789abcdef";
const json = (status, body, headers = {}) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

// Five questions of mixed types, as the owner might add them.
const mixed = {
  context: "Cửa hàng mẫu",
  questions: [
    { id: "route", type: "choice", instructions: "Hướng nào?", options: [{ name: "spam", description: "rác" }, { name: "giao dev", description: "" }, { name: "", description: "" }] },
    { id: "spam", type: "yesno", instructions: "Spam?", yes: "quảng cáo", no: "" },
    { id: "gap", type: "score", instructions: "Gấp cỡ nào?", levels: ["không gấp", "", "rất gấp"] },
    { id: "lang", type: "choice", instructions: "", options: [{ name: "vi", description: "" }, { name: "en", description: "" }] },
    { id: "polite", type: "yesno", instructions: "Lịch sự?", yes: "", no: "" },
  ],
};

test("N questions of mixed types go in ONE request, each under its own name, in the documented shape", () => {
  const r = buildRequest(mixed, "keu dev sua", "jev-1.16.0");
  assert.deepEqual(Object.keys(r), ["model", "state", "questions"]);
  assert.deepEqual(Object.keys(r.questions), ["route", "spam", "gap", "lang", "polite"]);
  assert.deepEqual(r.questions.route, { type: "choice", instructions: "Hướng nào?", criteria: { spam: "rác", "giao dev": null } });
  assert.deepEqual(r.questions.spam, { type: "noul", instructions: "Spam?", criteria: { true: "quảng cáo", false: null } });
  // Levels are an ordered array; an empty one is left out (positions are the scores).
  assert.deepEqual(r.questions.gap, { type: "score", instructions: "Gấp cỡ nào?", criteria: ["không gấp", "rất gấp"] });
  assert.deepEqual(r.questions.lang, { type: "choice", instructions: null, criteria: { vi: null, en: null } });
  assert.deepEqual(r.questions.polite, { type: "noul", instructions: "Lịch sự?" });
  // Only the documented fields: type, instructions, criteria.
  for (const q of Object.values(r.questions)) for (const k of Object.keys(q)) assert.ok(["type", "instructions", "criteria"].includes(k), k);
  assert.deepEqual(checkSetup(mixed), []);
});

test("question names: required, unique, validated; problems point at their question", () => {
  const bad = { questions: [{ id: "a", type: "yesno" }, { id: "a", type: "yesno" }, { id: "có dấu", type: "yesno" }, { id: "", type: "yesno" }] };
  const p = setupProblems(bad);
  assert.ok(p.some((x) => x.q === 1 && /trùng với câu hỏi 1/.test(x.msg)));
  assert.ok(p.some((x) => x.q === 2 && /tên chỉ gồm/.test(x.msg)));
  assert.ok(p.some((x) => x.q === 3 && /cần một tên/.test(x.msg)));
  assert.ok(!p.some((x) => x.q === 0));
  // Limits: 255 choices, 10 levels.
  const many = Array.from({ length: 256 }, (_, i) => ({ name: `o${i}`, description: "" }));
  assert.ok(setupProblems({ questions: [{ id: "c", type: "choice", options: many }] }).some((x) => /tối đa 255/.test(x.msg)));
  assert.deepEqual(setupProblems({ questions: [{ id: "c", type: "choice", options: many.slice(0, 255) }] }), []);
  assert.ok(setupProblems({ questions: [{ id: "s", type: "score", levels: Array(11).fill("x") }] }).some((x) => /1 đến 10/.test(x.msg)));
  assert.ok(setupProblems({ questions: [{ id: "c", type: "choice", options: [{ name: "x" }, { name: "x" }] }] }).some((x) => /“x” bị trùng/.test(x.msg)));
});

test("editing questions: new names are unique, duplicate copies, move up and down", () => {
  assert.equal(uniqueName("route", ["route", "route_2"]), "route_3");
  assert.equal(uniqueName("có dấu", []), "c__d_u");
  const q = newQuestion("score", ["cau_1"]);
  assert.equal(q.type, "score");
  assert.equal(q.id, "cau_2");
  const d = duplicateQuestion(mixed.questions[0], ["route", "spam"]);
  assert.equal(d.id, "route_ban_sao");
  assert.deepEqual(d.options, mixed.questions[0].options);
  assert.notEqual(d.options, mixed.questions[0].options, "a copy, not the same list");
  const list = ["a", "b", "c"];
  assert.equal(move(list, 0, 1), 1);
  assert.deepEqual(list, ["b", "a", "c"]);
  assert.equal(move(list, 0, -1), 0, "the first cannot go up");
  assert.equal(move(list, 2, 1), 2, "the last cannot go down");
});

test("changing a question's type keeps what can be kept, and switching back restores it", () => {
  const choice = { id: "route", type: "choice", instructions: "Hướng nào?", options: [{ name: "spam", description: "rác" }, { name: "dev", description: "" }] };
  const toScore = convertQuestion(choice, "score");
  assert.equal(toScore.question.id, "route");
  assert.equal(toScore.question.instructions, "Hướng nào?");
  assert.deepEqual(toScore.question.levels, ["spam: rác", "dev"]);
  assert.equal(toScore.question.options, undefined, "nothing of the old type is left to be sent");
  const back = convertQuestion({ ...toScore.question, instructions: "đã sửa" }, "choice", toScore.kept);
  assert.deepEqual(back.question.options, choice.options);
  assert.equal(back.question.instructions, "đã sửa", "instructions follow the latest edit");
  // yes/no texts become two choices; a "có"/"không" choice gives its text back.
  const yn = convertQuestion({ id: "s", type: "yesno", instructions: "", yes: "rác", no: "thật" }, "choice");
  assert.deepEqual(yn.question.options, [{ name: "có", description: "rác" }, { name: "không", description: "thật" }]);
  const toYn = convertQuestion({ id: "s", type: "choice", instructions: "", options: [{ name: "yes", description: "A" }, { name: "maybe", description: "B" }] }, "yesno");
  assert.equal(toYn.question.yes, "A");
  assert.equal(toYn.dropped, 1);
  // Score holds 10 levels: the rest is counted, not silently lost.
  const big = convertQuestion({ id: "c", type: "choice", instructions: "", options: Array.from({ length: 12 }, (_, i) => ({ name: `o${i}`, description: "" })) }, "score");
  assert.equal(big.question.levels.length, 10);
  assert.equal(big.dropped, 2);
  // Score levels become choices named by their score.
  assert.deepEqual(convertQuestion({ id: "g", type: "score", instructions: "", levels: ["thấp", "cao"] }, "choice").question.options, [{ name: "0", description: "thấp" }, { name: "1", description: "cao" }]);
});

test("free state: any JSON, {{message}} replaced everywhere, errors with line and column", () => {
  const text = `{
  "shop": "Xưởng",
  "history": [{"from": "khách", "text": "{{message}}"}],
  "{{message}}": "khoá cũng được thay",
  "n": 3
}`;
  const setup = { ...mixed, stateMode: "free", stateText: text };
  assert.deepEqual(checkSetup(setup), []);
  const msg = 'tin có "ngoặc" và \\ gạch';
  const r = buildRequest(setup, msg, "jev-latest");
  assert.deepEqual(r.state, { shop: "Xưởng", history: [{ from: "khách", text: msg }], [msg]: "khoá cũng được thay", n: 3 });
  // A string state and an array state are allowed too.
  assert.equal(buildRequest({ ...setup, stateText: '"Tin: {{message}}"' }, "hi", "m").state, "Tin: hi");
  assert.deepEqual(buildRequest({ ...setup, stateText: '["{{message}}", 1]' }, "hi", "m").state, ["hi", 1]);
  assert.deepEqual(fillPlaceholder({ a: ["x {{message}} {{message}}"] }, "m"), { a: ["x m m"] });
  // Errors are shown inline, with where.
  const bad = parseFreeState('{\n  "a": 1,\n  "b": \n}');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /JSON không hợp lệ/);
  assert.ok(setupProblems({ ...setup, stateText: "42" }).some((p) => p.q === "state" && /chuỗi, object hoặc mảng/.test(p.msg)));
  assert.ok(setupProblems({ ...setup, stateText: "" }).some((p) => p.q === "state"));
  assert.equal(parseFreeState('{"a": 1}').hasPlaceholder, false);
  assert.throws(() => buildRequest({ ...setup, stateText: "{" }, "x", "m"), /State tự do/);
  // The simple form, written as free state, is the starting point.
  assert.deepEqual(JSON.parse(simpleAsFree({ context: "C" })), { context: "C", message: "{{message}}" });
  // The simple form is unchanged.
  assert.deepEqual(buildRequest(mixed, "x", "m").state, { context: "Cửa hàng mẫu", message: "x" });
});

test("free state through the server: the placeholder is filled for each message, invalid JSON refused before any call", async () => {
  const calls = [];
  let port = 0;
  const server = createServer(
    createApp({ root, keys: () => ({ TYPESAFE_API_KEY: KEY }), port: () => port, fetchImpl: async (url, init) => (calls.push(JSON.parse(init.body)), json(200, { model: "jev-1.14.0", answers: { spam: { type: "noul", noul: 0.2 } }, usage: { input_tokens: 9, output_tokens: 0 } })) }),
  );
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  const post = (body) => fetch(`http://127.0.0.1:${port}/api/classify`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  try {
    const setup = { stateMode: "free", stateText: '{"turns": ["chào", "{{message}}"]}', questions: [{ id: "spam", type: "yesno" }] };
    for (const m of ["tin một", "tin hai"]) assert.equal((await (await post({ provider: "typesafe", setup, message: m })).json()).ok, true);
    assert.deepEqual(calls.map((c) => c.state), [{ turns: ["chào", "tin một"] }, { turns: ["chào", "tin hai"] }]);
    const bad = await post({ provider: "typesafe", setup: { ...setup, stateText: "{oops" }, message: "x" });
    assert.equal(bad.status, 422);
    assert.match((await bad.json()).error, /State tự do/);
    assert.equal(calls.length, 2, "nothing sent for an invalid state");
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("long context: TypeSafe gets the header only when asked; gateways are refused, not sent", async () => {
  const sent = [];
  const fetchImpl = async (url, init) => (sent.push(init.headers), json(200, { model: "jev-1.14.0", answers: { spam: { type: "noul", noul: 0.5 } }, usage: { input_tokens: 70000, output_tokens: 0 } }));
  const setup = { questions: [{ id: "spam", type: "yesno" }] };
  const on = await classify({ setup, message: "x", keys: { TYPESAFE_API_KEY: KEY }, longContext: true, fetchImpl });
  assert.equal(sent[0]["TypeSafe-Danger-Zone-Long-Context"], "true");
  assert.equal(on.raw.request.headers["TypeSafe-Danger-Zone-Long-Context"], "true", "and the raw request shows it");
  await classify({ setup, message: "x", keys: { TYPESAFE_API_KEY: KEY }, fetchImpl });
  assert.equal(sent[1]["TypeSafe-Danger-Zone-Long-Context"], undefined, "off by default");
  await classify({ setup, message: "x", provider: "typesafe-us", keys: { TYPESAFE_API_KEY: KEY }, longContext: true, fetchImpl });
  assert.equal(sent[2]["TypeSafe-Danger-Zone-Long-Context"], "true");
  for (const provider of ["openrouter", "vercel"]) {
    const r = await classify({ setup, message: "x", provider, keys: { OPENROUTER_API_KEY: KEY, AI_GATEWAY_API_KEY: KEY }, longContext: true, fetchImpl });
    assert.equal(r.ok, false);
    assert.match(r.error, /header ngữ cảnh dài/);
  }
  assert.equal(sent.length, 3, "nothing sent through a gateway with the header asked for");
  assert.deepEqual([limits(false).perRequest, limits(false).perQuestion, limits(true).perRequest, limits(true).perQuestion], [64000, 32000, 262000, 262000]);
});

test("raw data: the exact body sent and received, status and safe headers; never the key or Authorization", async () => {
  const replyBody = `{"model":"jev-1.14.0","answers":{"spam":{"type":"noul","noul":0.91}},"usage":{"input_tokens":12,"output_tokens":0},"echo":"${KEY}"}`;
  const fetchImpl = async () =>
    new Response(replyBody, { status: 200, statusText: "OK", headers: { "content-type": "application/json", "x-request-id": "req_1", "set-cookie": "sid=abc", "x-api-key-echo": KEY, "retry-after": "1" } });
  const setup = { context: "C", questions: [{ id: "spam", type: "yesno", instructions: "Spam?" }] };
  const r = await classify({ setup, message: "vay nhanh", keys: { TYPESAFE_API_KEY: KEY }, fetchImpl });
  const raw = r.raw;
  assert.equal(raw.simulated, false);
  assert.equal(raw.request.url, "https://api.typesafe.ai/v1/systemone");
  assert.equal(raw.request.body, JSON.stringify(buildRequest(setup, "vay nhanh", "jev-latest")), "exactly the body sent");
  assert.deepEqual(Object.keys(raw.request.headers), ["Content-Type"], "no Authorization header");
  assert.equal(raw.response.status, 200);
  assert.equal(raw.response.body, replyBody.replace(KEY, "[khoá đã ẩn]"), "the body as received, only the key cut out");
  assert.equal(raw.response.headers["x-request-id"], "req_1");
  assert.equal(raw.response.headers["retry-after"], "1");
  assert.equal(raw.response.headers["set-cookie"], undefined);
  assert.deepEqual(raw.response.droppedHeaders.sort(), ["set-cookie", "x-api-key-echo"]);
  assert.ok(!JSON.stringify(r).includes(KEY), "key nowhere in the result");

  // Through the server, errors included, the key never comes back.
  let port = 0;
  const server = createServer(
    createApp({
      root,
      keys: () => ({ TYPESAFE_API_KEY: KEY }),
      port: () => port,
      fetchImpl: async () => json(422, { detail: [{ loc: ["body", "questions", "route", "criteria"], msg: `bad ${KEY}`, type: "value_error" }, { loc: ["body", "state"], msg: "Field required", type: "missing" }] }, { authorization: `Bearer ${KEY}` }),
    }),
  );
  await new Promise((res) => server.listen(0, "127.0.0.1", res));
  port = server.address().port;
  try {
    const text = await (await fetch(`http://127.0.0.1:${port}/api/classify`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider: "typesafe", setup: mixed, message: "x" }) })).text();
    assert.ok(!text.includes(KEY), text);
    const d = JSON.parse(text);
    assert.equal(d.ok, false);
    assert.equal(d.raw.response.status, 422);
    assert.ok(d.raw.request.body.includes('"route"'));
    // 422 details per question.
    assert.deepEqual(d.fieldErrors.route, ["criteria: bad [khoá đã ẩn]"]);
    assert.deepEqual(d.fieldErrors.state, ["Field required"]);
  } finally {
    await new Promise((res) => server.close(res));
  }
});

test("raw data when simulated: the request that would be sent and a made-up response, marked as such", async () => {
  const r = await classify({ setup: mixed, message: "hi", keys: {}, longContext: true });
  assert.equal(r.simulated, true);
  assert.equal(r.raw.simulated, true);
  assert.equal(r.raw.request.headers["TypeSafe-Danger-Zone-Long-Context"], "true");
  assert.deepEqual(JSON.parse(r.raw.request.body), buildRequest(mixed, "hi", "jev-latest"));
  const body = JSON.parse(r.raw.response.body);
  assert.deepEqual(Object.keys(body.answers), ["route", "spam", "gap", "lang", "polite"], "one answer per question, by name");
  assert.equal(body.answers.spam.type, "noul");
  assert.equal(body.answers.gap.type, "score");
  assert.match(body.model, /mô phỏng/);
  assert.deepEqual(Object.keys(r.answers), ["route", "spam", "gap", "lang", "polite"]);
  // Too long for the default limit: a simulated max_tokens_exceeded.
  const long = await classify({ setup: { ...mixed, context: "x".repeat(300000) }, message: "hi", keys: {} });
  assert.equal(long.ok, false);
  assert.match(long.error, /max_tokens_exceeded/);
  assert.equal(long.raw.response.status, 400);
});

test("422 details are grouped by question; CSV columns named after questions grade several at once", () => {
  assert.deepEqual(validationByField([{ loc: ["body", "questions", "q1", "criteria", "spam"], msg: "too long" }, { loc: ["body", "model"], msg: "unknown" }]), { q1: ["criteria → spam: too long"], "": ["model: unknown"] });
  assert.equal(validationByField("max_tokens_exceeded"), null);
  const rows = messagesFromCsv("message,route,spam,note\nhi,tiếp nhận,không,x\nvay nhanh,spam,có,\nchỉ tin,,,", ["route", "spam"]);
  assert.deepEqual(rows, [
    { text: "hi", expected: "", expect: { route: "tiếp nhận", spam: "không" } },
    { text: "vay nhanh", expected: "", expect: { route: "spam", spam: "có" } },
    { text: "chỉ tin", expected: "", expect: {} },
  ]);
  // The old two-column file still works.
  assert.deepEqual(messagesFromCsv("message,expected\nhi,chào", ["route"]), [{ text: "hi", expected: "chào" }]);
});
