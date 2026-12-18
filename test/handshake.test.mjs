import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../lib/app.mjs";
import { computeBuild, API } from "../lib/build.mjs";
import { makeWrite, serverState } from "../lib/client.mjs";

const here = join(dirname(fileURLToPath(import.meta.url)), "..");

// A copy of the project, so a test can change a file "after the server started".
async function copy() {
  const dir = await mkdtemp(join(tmpdir(), "jev-build-"));
  for (const p of ["package.json", "server.mjs", "lib", "public", "data"]) await cp(join(here, p), join(dir, p), { recursive: true });
  return dir;
}
async function start(root) {
  let port = 0;
  const server = createServer(createApp({ root, keys: () => ({}), envFile: join(root, ".env"), port: () => port }));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  return { base, close: () => new Promise((r) => server.close(r)) };
}

test("the status names the build, and the page it serves carries the same build", async () => {
  const s = await start(here);
  try {
    const st = await (await fetch(s.base + "/api/status")).json();
    assert.equal(st.api, API);
    assert.match(st.build, /^\d+\.\d+\.\d+\+[0-9a-f]{8}$/);
    const html = await (await fetch(s.base + "/")).text();
    assert.ok(html.includes(`<meta name="jev-build" content="${st.build}" />`));
    assert.ok(!html.includes("%%BUILD%%"));
    assert.equal(serverState(st, st.build, API), "ok");
    assert.equal((await fetch(s.base + "/lib/client.mjs")).status, 200, "the page can load its rules");
  } finally {
    await s.close();
  }
});

test("the server serves the page it started with; a changed file means a different build", async () => {
  const root = await copy();
  try {
    const before = computeBuild(root).id;
    const s = await start(root);
    try {
      await writeFile(join(root, "public", "index.html"), "<!doctype html><p>edited after start</p>");
      const html = await (await fetch(s.base + "/")).text();
      assert.ok(html.includes("jev-build"), "still the page from start-up");
    } finally {
      await s.close();
    }
    assert.notEqual(computeBuild(root).id, before);
    await writeFile(join(root, "lib", "app.mjs"), (await readFile(join(root, "lib", "app.mjs"), "utf8")) + "\n// changed\n");
    assert.notEqual(computeBuild(root).id, before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the page tells an old server, an old page, and a match apart", () => {
  // The owner's case: a server started before keys existed serves the new page from disk, unstamped.
  assert.equal(serverState({ providers: {} }, "%%BUILD%%", 3), "old-server");
  assert.equal(serverState({ api: 2, build: "0.1.0+aaaaaaaa" }, "0.1.0+aaaaaaaa", 3), "old-server");
  assert.equal(serverState({ api: 3, build: "0.1.0+bbbbbbbb" }, "0.1.0+aaaaaaaa", 3), "old-page");
  assert.equal(serverState({ api: 3, build: "0.1.0+aaaaaaaa" }, "0.1.0+aaaaaaaa", 3), "ok");
  assert.equal(serverState(undefined, "x", 3), "old-server");
});

const reply = (status, body) => async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

test("a write succeeds only when the server confirms; every failure says what failed", async () => {
  assert.deepEqual(await makeWrite(reply(200, { ok: true, last4: "1234" }))("/api/keys", { method: "POST" }, "lưu được khoá"), { ok: true, last4: "1234" });
  const cases = [
    // The owner's case: an old server has no /api/keys.
    [reply(404, { error: "Không có" }), /^Error: Không lưu được khoá: máy chủ không có chức năng này \(HTTP 404\)\. Máy chủ đang chạy bản cũ/],
    [reply(405, {}), /HTTP 405.*bản cũ/],
    [reply(422, { ok: false, error: "Khoá có ký tự lạ" }), /^Error: Không lưu được khoá: Khoá có ký tự lạ$/],
    [reply(403, { ok: false, error: "Chỉ đổi khoá từ trang này." }), /^Error: Không lưu được khoá: Chỉ đổi khoá/],
    [reply(500, "not json"), /^Error: Không lưu được khoá: HTTP 500$/],
    [reply(200, { saved: true }), /^Error: Không lưu được khoá: HTTP 200$/], // 200 without ok:true is not a success
    [reply(200, { ok: false, error: "x" }), /^Error: Không lưu được khoá: x$/],
    [async () => { throw new TypeError("Failed to fetch"); }, /^Error: Không lưu được khoá: không kết nối được máy chủ cục bộ \(Failed to fetch\)/],
  ];
  for (const [f, re] of cases) await assert.rejects(makeWrite(f)("/api/keys", { method: "POST" }, "lưu được khoá"), re);
});

test("preset writes report failures the same way", async () => {
  const s = await start(here);
  try {
    const write = makeWrite((p, o) => fetch(s.base + p, { ...o, headers: { ...o.headers, Origin: s.base } }));
    await assert.rejects(write("/api/presets", { method: "POST", body: JSON.stringify({ name: "", setup: { questions: [] } }) }, "lưu được preset"), /^Error: Không lưu được preset: /);
    await assert.rejects(write(`/api/presets?name=${encodeURIComponent("không có preset này")}`, { method: "DELETE" }, "xoá được preset"), /^Error: Không xoá được preset: /);
  } finally {
    await s.close();
  }
});

// The guard script inside index.html, run against a fake page: it must work with nothing else loaded.
async function runGuard(html, status) {
  const { runInNewContext } = await import("node:vm");
  const code = html.match(/<script id="serverGuard">([\s\S]*?)<\/script>/)[1];
  const meta = html.match(/<meta name="jev-build" content="([^"]*)"/)[1];
  const banner = { hidden: true, innerHTML: "", dataset: {} };
  const inert = [];
  const document = {
    querySelector: () => ({ content: meta }),
    getElementById: () => banner,
    querySelectorAll: () => [{ set inert(v) { inert.push(v); } }, { set inert(v) { inert.push(v); } }],
  };
  const fetch = async () => {
    if (status === "down") throw new TypeError("Failed to fetch");
    return { json: async () => status };
  };
  await runInNewContext(`var done = ${code.trim().replace(/;\s*$/, "")}; done`, { document, fetch });
  return { banner, inert };
}

test("the page's own guard catches an old server even when nothing else on the page can load", async () => {
  const raw = await readFile(join(here, "public", "index.html"), "utf8"); // as an old server sends it: unstamped
  const old = await runGuard(raw, { providers: {} });
  assert.equal(old.banner.hidden, false);
  assert.match(old.banner.innerHTML, /Máy chủ đang chạy bản cũ/);
  assert.equal(old.banner.dataset.guard, "old-server");
  assert.deepEqual(old.inert, [true, true], "the page is locked, not half-working");
  const down = await runGuard(raw, "down");
  assert.match(down.banner.innerHTML, /Không kết nối được máy chủ cục bộ/);

  const s = await start(here);
  try {
    const html = await (await fetch(s.base + "/")).text(); // stamped by a current server
    const st = await (await fetch(s.base + "/api/status")).json();
    const ok = await runGuard(html, st);
    assert.equal(ok.banner.hidden, true);
    assert.deepEqual(ok.inert, []);
  } finally {
    await s.close();
  }
});
