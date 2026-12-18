import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createApp } from "../lib/app.mjs";
import { classify, scrub } from "../lib/providers.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const KEY = "ts-test-SECRET-0123456789abcdef";
const setup = { context: "Cửa hàng mẫu", questions: [{ id: "spam", type: "yesno", instructions: "Spam?" }] };

// A local server with a fake provider: `reply(url, init)` decides what "TypeSafe" answers.
async function start(reply, keys = { TYPESAFE_API_KEY: KEY }) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return reply(url, init);
  };
  let port = 0;
  const server = createServer(createApp({ root, keys: () => keys, fetchImpl, port: () => port }));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const post = (path, body, headers = {}) =>
    fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { calls, base, post, close: () => new Promise((r) => server.close(r)) };
}
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

test("the key goes only in the Authorization header to api.typesafe.ai, never back to the page", async () => {
  const s = await start(() => json(200, { model: "jev-1.14.0", answers: { spam: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 400, output_tokens: 1 } }, { "server-timing": `app;dur=42, leak;desc="${KEY}"` }));
  try {
    const r = await s.post("/api/classify", { provider: "typesafe", model: "jev-latest", setup, message: "vay nhanh" });
    const text = await r.text();
    assert.equal(r.status, 200);
    assert.ok(!text.includes(KEY), "key in the answer");
    const d = JSON.parse(text);
    assert.equal(d.simulated, false);
    assert.equal(d.answers.spam.decision, "có");
    assert.equal(d.model, "jev-1.14.0");
    assert.equal(d.inputTokens, 400);
    assert.ok(Math.abs(d.usd - 400 * 0.042e-6) < 1e-15);
    assert.match(d.serverTiming, /dur=42/);
    assert.equal(s.calls.length, 1);
    assert.equal(s.calls[0].url, "https://api.typesafe.ai/v1/systemone");
    assert.equal(s.calls[0].init.headers.Authorization, `Bearer ${KEY}`);
    assert.ok(!s.calls[0].init.body.includes(KEY), "key in the request body");
    const sent = JSON.parse(s.calls[0].init.body);
    assert.deepEqual(sent.state, { context: "Cửa hàng mẫu", message: "vay nhanh" });
    assert.equal(sent.questions.spam.type, "noul");
    const st = await (await fetch(s.base + "/api/status")).text();
    assert.ok(!st.includes(KEY));
    assert.equal(JSON.parse(st).providers.typesafe.hasKey, true);
  } finally {
    await s.close();
  }
});

test("errors from the provider or the network are scrubbed of the key", async () => {
  for (const reply of [
    () => json(401, { detail: `invalid key ${KEY}` }),
    () => json(422, { detail: [{ loc: ["questions"], msg: `bad, Bearer ${KEY}` }] }),
    () => {
      throw new Error(`connect failed with Authorization: Bearer ${KEY}`);
    },
  ]) {
    const s = await start(reply);
    try {
      const text = await (await s.post("/api/classify", { provider: "typesafe", setup, message: "x" })).text();
      assert.ok(!text.includes(KEY), text);
      assert.equal(JSON.parse(text).ok, false);
    } finally {
      await s.close();
    }
  }
  assert.equal(scrub(`a ${KEY} b`, KEY), "a [khoá đã ẩn] b");
  assert.equal(scrub("Authorization: Bearer abcdefghijkl", ""), "Authorization: Bearer [khoá đã ẩn]");
});

test("no key: simulated, nothing is sent anywhere, and the answer says so", async () => {
  const s = await start(() => assert.fail("must not call out"), {});
  try {
    const d = await (await s.post("/api/classify", { provider: "typesafe", setup, message: "hi" })).json();
    assert.equal(d.simulated, true);
    assert.match(d.model, /mô phỏng/);
    assert.equal(d.usd, null);
    assert.equal(d.costSource, "simulated");
    assert.equal(s.calls.length, 0);
  } finally {
    await s.close();
  }
});

test("other sites cannot use the proxy: wrong Host or Origin refused, JSON content type required", async () => {
  const s = await start(() => json(200, {}));
  try {
    const port = new URL(s.base).port;
    const http = await import("node:http");
    const status = (headers, method = "GET", path = "/api/status") =>
      new Promise((resolve) => {
        const req = http.request({ host: "127.0.0.1", port, path, method, headers }, (res) => (res.resume(), resolve(res.statusCode)));
        req.end(method === "POST" ? "{}" : undefined);
      });
    assert.equal(await status({ Host: "evil.example" }), 403);
    assert.equal(await status({ Host: `127.0.0.1:${port}`, Origin: "https://evil.example" }), 403);
    assert.equal(await status({ Host: `localhost:${port}` }), 200);
    assert.equal(await status({ Host: `127.0.0.1:${port}`, "Content-Type": "text/plain" }, "POST", "/api/classify"), 415);
    assert.equal(s.calls.length, 0);
    // Nothing outside public/ is served (.env included), however the path is written.
    for (const p of ["/../.env", "/%2e%2e/.env", "/..%2f.env", "/.env", "/lib/env.mjs", "/server.mjs"])
      assert.notEqual((await fetch(s.base + p)).status, 200, p);
  } finally {
    await s.close();
  }
});

test("OpenRouter: decisions endpoint, its own key, and its reported cost wins", async () => {
  const calls = [];
  const r = await classify({
    setup,
    message: "x",
    provider: "openrouter",
    keys: { OPENROUTER_API_KEY: "or-key-123456789" },
    fetchImpl: async (url, init) => (calls.push({ url, init }), json(200, { id: "gen-1", model: "typesafe/jev-1.14", answers: { spam: { type: "noul", noul: 0.1 } }, usage: { input_tokens: 10, output_tokens: 0, cost: 0.0000004 } })),
  });
  assert.equal(calls[0].url, "https://openrouter.ai/api/v1/decisions");
  assert.equal(calls[0].init.headers.Authorization, "Bearer or-key-123456789");
  assert.equal(r.usdReported, 0.0000004);
  assert.equal(r.requestId, "gen-1");
  assert.equal(r.answers.spam.decision, "không");
});
