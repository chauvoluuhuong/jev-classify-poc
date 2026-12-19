import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCsv, messagesFromCsv, messagesFromLines, checkSetup, buildRequest, normalizeAnswer, normalizeResponse } from "../lib/parse.mjs";
import { loadPresets, savePreset, deletePreset } from "../lib/presets.mjs";
import { parseEnv } from "../lib/env.mjs";

const setup = {
  context: "Cửa hàng mẫu",
  questions: [
    { id: "route", type: "choice", instructions: "Hướng nào?", options: [{ name: "spam", description: "rác" }, { name: "giao dev", description: "" }] },
    { id: "spam", type: "yesno", instructions: "Spam?", yes: "rác", no: "" },
    { id: "gap", type: "score", instructions: "Gấp?", levels: ["thấp", "vừa", "cao"] },
  ],
};

test("CSV: quotes, commas inside quotes, semicolons, header with expected column", () => {
  assert.deepEqual(parseCsv('a,"b, c","say ""hi"""\n1,2,3'), [["a", "b, c", 'say "hi"'], ["1", "2", "3"]]);
  assert.deepEqual(parseCsv("x;y\n1;2"), [["x", "y"], ["1", "2"]]);
  assert.deepEqual(messagesFromCsv("﻿tin nhắn,kỳ vọng\nhi,tiếp nhận trả lời\n\"vay nhanh, lãi 0%\",spam\n"), [
    { text: "hi", expected: "tiếp nhận trả lời" },
    { text: "vay nhanh, lãi 0%", expected: "spam" },
  ]);
  assert.deepEqual(messagesFromCsv("hi\nok,"), [{ text: "hi", expected: "" }, { text: "ok", expected: "" }]);
});

test("pasted lines: tab or => splits off the expected answer; blank lines dropped", () => {
  assert.deepEqual(messagesFromLines("hi\n\napp loi\tgiao dev\nbao gia => cần chủ shop"), [
    { text: "hi", expected: "" },
    { text: "app loi", expected: "giao dev" },
    { text: "bao gia", expected: "cần chủ shop" },
  ]);
});

test("setup checks: ids, options, levels", () => {
  assert.deepEqual(checkSetup(setup), []);
  assert.match(checkSetup({ questions: [] })[0], /ít nhất một/);
  assert.ok(checkSetup({ questions: [{ id: "có dấu", type: "yesno" }] }).some((e) => /tên chỉ gồm/.test(e)));
  assert.ok(checkSetup({ questions: [{ id: "a", type: "choice", options: [] }] }).some((e) => /lựa chọn/.test(e)));
  assert.ok(checkSetup({ questions: [{ id: "a", type: "score", levels: Array(11).fill("x") }] }).some((e) => /1 đến 10/.test(e)));
  assert.ok(checkSetup({ questions: [{ id: "a", type: "yesno" }, { id: "a", type: "yesno" }] }).some((e) => /trùng/.test(e)));
});

test("request body follows the documented shape (state + questions; yes/no is noul)", () => {
  const r = buildRequest(setup, "keu dev sua loi", "jev-1.13.0");
  assert.equal(r.model, "jev-1.13.0");
  assert.deepEqual(r.state, { context: "Cửa hàng mẫu", message: "keu dev sua loi" });
  assert.deepEqual(r.questions.route, { type: "choice", instructions: "Hướng nào?", criteria: { spam: "rác", "giao dev": null } });
  assert.deepEqual(r.questions.spam, { type: "noul", instructions: "Spam?", criteria: { true: "rác", false: null } });
  assert.deepEqual(r.questions.gap, { type: "score", instructions: "Gấp?", criteria: ["thấp", "vừa", "cao"] });
  assert.deepEqual(buildRequest({ questions: [{ id: "x", type: "yesno" }] }, "m", "jev-latest").questions.x, { type: "noul", instructions: null });
});

test("answers: choice, noul (no confidence from the API), score, refusal, missing", () => {
  assert.deepEqual(normalizeAnswer({}, { type: "choice", choice: "spam", confidence: 0.9, probabilities: { spam: 0.9, "giao dev": 0.1 } }), {
    type: "choice",
    decision: "spam",
    confidence: 0.9,
    probabilities: { spam: 0.9, "giao dev": 0.1 },
  });
  const n = normalizeAnswer({}, { type: "noul", noul: 0.2 });
  assert.equal(n.decision, "không");
  assert.equal(n.confidence, 0.8);
  assert.equal(n.confidenceDerived, true);
  const s = normalizeAnswer({}, { type: "score", score: 1.6, confidence: 0.5, legend: { 0: "thấp", 1: "vừa", 2: "cao" }, probabilities: { 0: 0.1, 1: 0.2, 2: 0.7 } });
  assert.equal(s.decision, 2);
  assert.equal(s.probabilities["2 · cao"], 0.7);
  assert.match(normalizeAnswer({}, { type: "refusal" }).error, /từ chối/);
  assert.match(normalizeAnswer({}, undefined).error, /Không có/);
  const full = normalizeResponse(setup, { model: "jev-1.14.0", answers: {}, usage: { input_tokens: 123, output_tokens: 4 } });
  assert.equal(full.model, "jev-1.14.0");
  assert.equal(full.inputTokens, 123);
  assert.ok(full.answers.route.error);
});

test("presets: shipped ones load, a save replaces one of the same name, delete removes only the owner's", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jev-presets-"));
  try {
    const files = { shipped: new URL("../data/presets.json", import.meta.url).pathname, mine: join(dir, "my.json") };
    const shipped = await loadPresets(files);
    assert.ok(shipped.some((p) => p.name === "Phân loại tin khách"));
    assert.ok(shipped.some((p) => p.name === "Có phải spam không"));
    await savePreset(files.mine, { name: "Phân loại tin khách", setup, samples: [{ text: "hi" }] });
    const after = await loadPresets(files);
    const mine = after.filter((p) => p.name === "Phân loại tin khách");
    assert.equal(mine.length, 1);
    assert.equal(mine[0].own, true);
    assert.equal(mine[0].setup.questions.length, 3);
    await assert.rejects(savePreset(files.mine, { name: "", setup }), /Tên/);
    await assert.rejects(savePreset(files.mine, { name: "x", setup: { questions: [] } }), /ít nhất một/);
    assert.equal(JSON.parse(await readFile(files.mine, "utf8")).presets.length, 1);
    assert.equal(await deletePreset(files.mine, "Phân loại tin khách"), true);
    assert.equal(await deletePreset(files.mine, "Có phải spam không"), false);
    assert.equal((await loadPresets(files)).find((p) => p.name === "Phân loại tin khách").own, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("shipped presets are valid and their samples have expected answers among the options", async () => {
  const { presets } = JSON.parse(await readFile(new URL("../data/presets.json", import.meta.url), "utf8"));
  for (const p of presets) {
    assert.deepEqual(checkSetup(p.setup), [], p.name);
    const q = p.setup.questions[0];
    const labels = q.type === "choice" ? q.options.map((o) => o.name) : ["có", "không"];
    for (const s of p.samples) assert.ok(labels.includes(s.expected), `${p.name}: ${s.text} → ${s.expected}`);
  }
});

test(".env parsing: quotes, comments, export, empty values", () => {
  assert.deepEqual(parseEnv('# c\nexport A=1\nB="two words"\nC=x # note\nD=\n'), { A: "1", B: "two words", C: "x", D: "" });
});
