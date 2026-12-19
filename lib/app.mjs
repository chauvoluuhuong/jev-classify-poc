// The local server: serves the page and proxies classification calls, so the API key never
// reaches the browser. Listens on 127.0.0.1 only; requests from other sites are refused.
import { join, extname } from "node:path";
import { classify, PROVIDERS, scrub, LONG_CONTEXT_WHY, IMAGES_WHY } from "./providers.mjs";
import { imageInfo, imageProblem } from "./media.mjs";
import { callCost, PRICES } from "./cost.mjs";
import { checkSetup } from "./parse.mjs";
import { loadPresets, savePreset, deletePreset } from "./presets.mjs";
import { setEnvValue, keySource } from "./env.mjs";
import { computeBuild, snapshot } from "./build.mjs";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};
const MAX_BODY = 1024 * 1024;
// A classification may carry images: up to the API's 32 MiB of body, plus room for the page's wrapper.
const MAX_CLASSIFY_BODY = 34 * 1024 * 1024;

// root: the project folder. keys(): the API keys, read again on each call so a key added to
// .env works without a restart. fetchImpl: injectable for tests.
export function createApp({ root, keys, fetchImpl = fetch, port, envFile = join(root, ".env") }) {
  const presetFiles = { shipped: join(root, "data", "presets.json"), mine: join(root, "data", "my-presets.json") };
  const allKeys = () => Object.values(keys()).filter(Boolean);
  const build = computeBuild(root);
  const files = snapshot(root, build);

  const send = (res, status, data) => {
    const body = JSON.stringify(data);
    // Last line of defence: no key leaves in any answer.
    const safe = allKeys().reduce((s, k) => scrub(s, k), body);
    res.writeHead(status, { "Content-Type": TYPES[".json"], "Cache-Control": "no-store" });
    res.end(safe);
  };

  const hostOk = (req) => {
    const allowed = [`127.0.0.1:${port()}`, `localhost:${port()}`];
    if (!allowed.includes(req.headers.host)) return false;
    const origin = req.headers.origin;
    return !origin || allowed.some((h) => origin === `http://${h}`);
  };

  // Changing a key needs a same-site Origin header (browsers always send one on POST/DELETE),
  // on top of the Host check every request gets.
  const sameOrigin = (req) => [`http://127.0.0.1:${port()}`, `http://localhost:${port()}`].includes(req.headers.origin);
  // What the page may know about a key: whether it is set, where from, and its last 4 characters.
  const keyInfo = (env, k) => {
    const v = k[env];
    return { hasKey: !!v, last4: v && v.length >= 12 ? v.slice(-4) : null, keySource: v ? keySource(envFile, env) : null };
  };

  async function readJson(req, max = MAX_BODY) {
    if (!/^application\/json\b/.test(req.headers["content-type"] || "")) throw Object.assign(new Error("Cần Content-Type: application/json"), { status: 415 });
    let size = 0;
    const chunks = [];
    for await (const c of req) {
      size += c.length;
      if (size > max) throw Object.assign(new Error(max > MAX_BODY ? "Yêu cầu quá lớn (ảnh cộng lại quá 32 MiB)" : "Yêu cầu quá lớn"), { status: 413 });
      chunks.push(c);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    } catch {
      throw Object.assign(new Error("JSON không hợp lệ"), { status: 400 });
    }
  }

  async function api(req, res, url) {
    if (url.pathname === "/api/status" && req.method === "GET") {
      const k = keys();
      return send(res, 200, {
        providers: Object.fromEntries(
          Object.entries(PROVIDERS).map(([id, p]) => [id, { label: p.label, models: p.models, env: p.env, gateway: !!p.gateway, longContext: !!p.longContext, longContextWhy: p.longContext ? null : LONG_CONTEXT_WHY, images: !!p.images, imagesWhy: p.images ? null : IMAGES_WHY, ...keyInfo(p.env, k) }]),
        ),
        prices: PRICES,
        api: build.api,
        build: build.id,
        started: build.started,
      });
    }
    if (url.pathname === "/api/classify" && req.method === "POST") {
      const b = await readJson(req, MAX_CLASSIFY_BODY);
      const bad = checkSetup(b.setup);
      if (bad.length) return send(res, 422, { ok: false, error: bad.join(" ") });
      const message = String(b.message ?? "");
      if (!message.trim()) return send(res, 422, { ok: false, error: "Tin nhắn trống." });
      // Images are checked here too, from their own bytes, before anything is sent. They are held
      // in memory for this one call only: never written to disk or logged.
      const images = b.images && typeof b.images === "object" ? b.images : {};
      for (const [ph, img] of Object.entries(images)) {
        const bytes = Buffer.from(String(img?.data_base64 || ""), "base64");
        const why = imageProblem(imageInfo(bytes), bytes.length);
        if (why) return send(res, 422, { ok: false, error: `Ảnh ${img?.name || ph}: ${why}` });
      }
      const attached = Array.isArray(b.attached) ? b.attached.map(String) : [];
      const r = await classify({ setup: b.setup, message, provider: b.provider, model: b.model, longContext: b.longContext === true, images, attached, keys: keys(), fetchImpl });
      const cost = r.ok
        ? r.simulated
          ? { usd: null, source: "simulated" }
          : callCost({ model: r.model, inputTokens: r.inputTokens, reported: r.usdReported, us: !!PROVIDERS[b.provider]?.us })
        : { usd: null, source: "error" };
      return send(res, 200, { ...r, usd: cost.usd, costSource: cost.source });
    }
    if (url.pathname === "/api/keys" && (req.method === "POST" || req.method === "DELETE")) {
      if (!sameOrigin(req)) return send(res, 403, { ok: false, error: "Chỉ đổi khoá từ trang này." });
      const b = req.method === "POST" ? await readJson(req) : { provider: url.searchParams.get("provider") };
      const p = PROVIDERS[b.provider];
      if (!p) return send(res, 422, { ok: false, error: "Nhà cung cấp không hợp lệ" });
      await setEnvValue(envFile, p.env, req.method === "POST" ? b.key : null);
      const k = keys();
      // Never the key itself: only whether it is set and its last 4 characters.
      return send(res, 200, { ok: true, env: p.env, ...keyInfo(p.env, k) });
    }
    if (url.pathname === "/api/presets" && req.method === "GET") return send(res, 200, { presets: await loadPresets(presetFiles) });
    if (url.pathname === "/api/presets" && req.method === "POST") {
      const p = await savePreset(presetFiles.mine, await readJson(req)).catch((e) => {
        throw Object.assign(e, { status: e.status || 422 });
      });
      return send(res, 200, { ok: true, preset: p });
    }
    if (url.pathname === "/api/presets" && req.method === "DELETE") {
      const ok = await deletePreset(presetFiles.mine, url.searchParams.get("name") || "");
      return send(res, ok ? 200 : 404, { ok });
    }
    return send(res, 404, { error: "Không có" });
  }

  return async function handle(req, res) {
    try {
      if (!hostOk(req)) return send(res, 403, { error: "Chỉ mở từ máy này (127.0.0.1)." });
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (url.pathname.startsWith("/api/")) return await api(req, res, url);
      if (req.method !== "GET") return send(res, 405, { error: "Không hỗ trợ" });
      // Only files from the start-up snapshot: public/ and the pure helpers the page reuses.
      // Nothing else on disk (.env included) can be reached, however the path is written.
      const path = url.pathname === "/" ? "/index.html" : url.pathname;
      const data = files.get(path);
      if (!data) return send(res, 404, { error: "Không có" });
      res.writeHead(200, { "Content-Type": TYPES[extname(path)] || "application/octet-stream", "Cache-Control": "no-store" });
      res.end(data);
    } catch (e) {
      send(res, e.status || 500, { ok: false, error: allKeys().reduce((s, k) => scrub(s, k), e.message) });
    }
  };
}
