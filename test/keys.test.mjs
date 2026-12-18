import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { mkdtemp, readFile, writeFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../lib/app.mjs";
import { readKeys, setEnvValue, validKey } from "../lib/env.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const KEY = "ts-live-SECRET-ABCDEFGHIJ1234";
const VKEY = "vck_SECRET-zyxwvutsrq5678";

// A server whose keys live in a temporary .env, like the real one.
async function start(envText) {
  const dir = await mkdtemp(join(tmpdir(), "jev-keys-"));
  const envFile = join(dir, ".env");
  if (envText != null) await writeFile(envFile, envText);
  let port = 0;
  const calls = [];
  const server = createServer(
    createApp({ root, envFile, keys: () => readKeys(envFile), port: () => port, fetchImpl: async (...a) => (calls.push(a), new Response("{}")) }),
  );
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const raw = (method, path, { headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method, path, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
        let t = "";
        res.on("data", (c) => (t += c));
        res.on("end", () => resolve({ status: res.statusCode, text: t }));
      });
      req.on("error", reject);
      req.end(body);
    });
  const save = (provider, key, headers = { Origin: origin }) =>
    raw("POST", "/api/keys", { headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ provider, key }) });
  const del = (provider, headers = { Origin: origin }) => raw("DELETE", `/api/keys?provider=${provider}`, { headers });
  const status = async () => JSON.parse((await raw("GET", "/api/status")).text);
  return { envFile, origin, raw, save, del, status, calls, close: () => new Promise((r) => server.close(() => rm(dir, { recursive: true, force: true }).then(r))) };
}

test("saving a key writes .env with mode 0600, keeps other lines, works at once, never echoes the key", async () => {
  const s = await start("# my notes\nOTHER=keep-me\nOPENROUTER_API_KEY=or-existing-key-000\n");
  try {
    assert.equal((await s.status()).providers.typesafe.hasKey, false);
    const r = await s.save("typesafe", `  ${KEY}  `);
    assert.equal(r.status, 200);
    assert.ok(!r.text.includes(KEY), "key in the save answer");
    assert.deepEqual(JSON.parse(r.text), { ok: true, env: "TYPESAFE_API_KEY", hasKey: true, last4: "1234", keySource: "file" });
    const text = await readFile(s.envFile, "utf8");
    assert.equal(text, `# my notes\nOTHER=keep-me\nOPENROUTER_API_KEY=or-existing-key-000\nTYPESAFE_API_KEY=${KEY}\n`);
    assert.equal((await stat(s.envFile)).mode & 0o777, 0o600);
    const st = await s.status();
    assert.equal(st.providers.typesafe.hasKey, true, "used without a restart");
    assert.equal(st.providers["typesafe-us"].hasKey, true, "the US endpoint shares the key");
    assert.equal(st.providers.typesafe.last4, "1234");
    // Replacing keeps one line; the vercel key goes in its own variable.
    await s.save("typesafe", "ts-second-key-9999");
    await s.save("vercel", VKEY);
    const again = await readFile(s.envFile, "utf8");
    assert.equal(again.match(/TYPESAFE_API_KEY=/g).length, 1);
    assert.match(again, /TYPESAFE_API_KEY=ts-second-key-9999\n/);
    assert.match(again, new RegExp(`AI_GATEWAY_API_KEY=${VKEY}\\n`));
    const full = (await s.raw("GET", "/api/status")).text;
    for (const k of [KEY, VKEY, "ts-second-key-9999", "or-existing-key-000"]) assert.ok(!full.includes(k), `status holds ${k}`);
  } finally {
    await s.close();
  }
});

test("a missing .env is created with mode 0600; delete empties only that key", async () => {
  const s = await start(null);
  try {
    assert.equal((await s.save("vercel", VKEY)).status, 200);
    assert.equal((await stat(s.envFile)).mode & 0o777, 0o600);
    await s.save("openrouter", "or-key-abcdefgh-4321");
    const r = await s.del("vercel");
    assert.equal(r.status, 200);
    assert.equal(JSON.parse(r.text).hasKey, false);
    const text = await readFile(s.envFile, "utf8");
    assert.match(text, /^AI_GATEWAY_API_KEY=$/m);
    assert.match(text, /^OPENROUTER_API_KEY=or-key-abcdefgh-4321$/m);
    assert.equal((await s.status()).providers.vercel.hasKey, false);
  } finally {
    await s.close();
  }
});

test("another site cannot set or delete a key", async () => {
  const s = await start(`TYPESAFE_API_KEY=${KEY}\n`);
  try {
    const port = new URL(s.origin).port;
    const attempts = [
      () => s.save("typesafe", "evil-key-0000000000", { Origin: "https://evil.example" }),
      () => s.save("typesafe", "evil-key-0000000000", {}), // no Origin at all
      () => s.save("typesafe", "evil-key-0000000000", { Origin: "null" }),
      () => s.save("typesafe", "evil-key-0000000000", { Origin: s.origin, Host: "evil.example" }), // DNS rebinding
      () => s.save("typesafe", "evil-key-0000000000", { Origin: `http://127.0.0.1:${Number(port) + 1}` }),
      () => s.raw("POST", "/api/keys", { headers: { Origin: s.origin, "Content-Type": "text/plain" }, body: JSON.stringify({ provider: "typesafe", key: "evil-key-0000000000" }) }),
      () => s.del("typesafe", { Origin: "https://evil.example" }),
      () => s.del("typesafe", {}),
    ];
    for (const a of attempts) {
      const r = await a();
      assert.ok(r.status === 403 || r.status === 415, `${r.status} ${r.text}`);
      assert.ok(!r.text.includes(KEY));
    }
    assert.equal(await readFile(s.envFile, "utf8"), `TYPESAFE_API_KEY=${KEY}\n`, ".env unchanged");
  } finally {
    await s.close();
  }
});

test("bad input: unknown provider, empty or odd keys are refused and nothing is written", async () => {
  const s = await start("OTHER=1\n");
  try {
    for (const [p, k] of [["nope", "abcdefghijkl"], ["typesafe", ""], ["typesafe", "two words"], ["typesafe", "line\nBREAK=1"], ["typesafe", 'quo"te']]) {
      const r = await s.save(p, k);
      assert.equal(r.status, 422, `${p} ${JSON.stringify(k)}`);
    }
    assert.equal(await readFile(s.envFile, "utf8"), "OTHER=1\n");
  } finally {
    await s.close();
  }
  assert.equal(validKey("ok-key-123"), null);
  assert.ok(validKey("x".repeat(600)));
});

test("a short key shows no last 4; the env file module keeps CRLF files intact", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jev-env-"));
  try {
    const f = join(dir, ".env");
    await writeFile(f, "A=1\r\nTYPESAFE_API_KEY=old\r\nTYPESAFE_API_KEY=dup\r\n");
    await setEnvValue(f, "TYPESAFE_API_KEY", "newkey");
    assert.equal(await readFile(f, "utf8"), "A=1\r\nTYPESAFE_API_KEY=newkey\r\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const s = await start("TYPESAFE_API_KEY=short\n");
  try {
    const p = (await s.status()).providers.typesafe;
    assert.equal(p.hasKey, true);
    assert.equal(p.last4, null);
  } finally {
    await s.close();
  }
});
