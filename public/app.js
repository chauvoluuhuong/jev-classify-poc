// The page: edits the setup, calls the local server (/api/classify) and shows the numbers.
// No API key ever reaches this page.
import { batchSummary, latencyStats, histogram, stability, sameLabel, accuracy } from "/lib/stats.mjs";
import { formatUsd } from "/lib/cost.mjs";
import { setupProblems, messagesFromCsv, messagesFromLines, parseFreeState, simpleAsFree, MAX_CHOICES, MAX_LEVELS, IMAGE_TOKEN } from "/lib/parse.mjs";
import { imageInfo, imageProblem, newPlaceholder, IMAGE_TOKEN_NOTE, IMAGE_LIMITS, kb, expandBody, boxSupported } from "/lib/media.mjs";
import { makeWrite, serverState } from "/lib/client.mjs";
import { TYPE_LABELS, newQuestion, convertQuestion, duplicateQuestion, move } from "/lib/questions.mjs";
import { limits } from "/lib/limits.mjs";

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const ms = (v) => (v == null || !Number.isFinite(v) ? "—" : `${Math.round(v)} ms`);
const pct = (v) => (v == null || !Number.isFinite(v) ? "—" : `${(v * 100).toFixed(1)}%`);

const state = {
  status: null,
  presets: [],
  setup: { context: "", questions: [], stateMode: "simple", stateText: "" },
  samples: [],
  lastOne: null,
  lastBatch: null,
  lastRepeat: null,
  // The question batch accuracy is graded on: the object itself, so it follows a rename or a move.
  gradeQ: null,
  // Messages loaded from a CSV whose columns are named after questions (several graded at once).
  csvBatch: null,
  // Images added on the page: kept in this tab only (never saved). {ph, name, size, format, width,
  // height, b64, url, attach}. `attach`: sent with the message ("kèm tin nhắn").
  images: [],
};
// What each question had under its other types, so switching type and back restores it.
const kept = new WeakMap();

// ---- talking to the local server ------------------------------------------------------------
async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { "Content-Type": "application/json", ...(opts.headers || {}) } });
  const d = await r.json().catch(() => ({}));
  if (!r.ok && !("ok" in d)) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}
const write = makeWrite();

// Which page this is, and whether the server running is the same version.
const PAGE_BUILD = document.querySelector('meta[name="jev-build"]')?.content || "";
const PAGE_API = 5;
function showServerState() {
  const st = state.status;
  const s = serverState(st, PAGE_BUILD, PAGE_API);
  state.serverOld = s === "old-server";
  $("#pageBuild").textContent = PAGE_BUILD.startsWith("%%") ? "chưa rõ" : PAGE_BUILD;
  $("#serverBuild").textContent = st.build || "bản cũ, không báo";
  const b = $("#staleBanner");
  if (b.dataset.guard) return; // the page's own guard already said the server is old or gone
  b.hidden = s === "ok";
  if (s === "old-server")
    b.innerHTML = `Máy chủ đang chạy bản cũ — tắt và chạy lại <code>npm start</code>. Cho tới lúc đó không lưu được khoá ở đây.`;
  else if (s === "old-page")
    b.innerHTML = `Máy chủ đã chạy bản mới hơn trang này (${esc(st.build)}). <button type="button" class="small" id="reloadPage">Tải lại trang</button>`;
  $("#reloadPage")?.addEventListener("click", () => location.reload());
}
const provider = () => $("#provider").value;
const model = () => $("#model").value;
const simulated = () => !state.status?.providers?.[provider()]?.hasKey;
const longCtx = () => $("#longCtx").checked && !$("#longCtx").disabled;

// The images a request uses: the ones sent with the message (a batch row's own image replaces the
// ticked ones) and any whose placeholder is written in the state or a question.
function requestMedia(setup = state.setup, rowImage = null) {
  const free = setup.stateMode === "free";
  const text = JSON.stringify([free ? setup.stateText : "", setup.questions]);
  const withMsg = rowImage ? [rowImage] : state.images.filter((i) => i.attach);
  // Free state uses the message's image only where it says {{image}}.
  const attached = !free || text.includes(IMAGE_TOKEN) ? withMsg.map((i) => i.ph) : [];
  const used = state.images.filter((i) => attached.includes(i.ph) || text.includes(i.ph));
  return { attached, used, images: Object.fromEntries(used.map((i) => [i.ph, { name: i.name, format: i.format, data_base64: i.b64 }])) };
}

// One call, timed here (the "Tổng" number). `setup` defaults to the one being edited.
async function classifyOne(message, setup = state.setup, opts = {}) {
  const t0 = performance.now();
  const media = requestMedia(setup, opts.image);
  let r;
  try {
    r = await api("/api/classify", {
      method: "POST",
      body: JSON.stringify({ provider: provider(), model: model(), longContext: longCtx(), setup, message, images: media.images, attached: media.attached }),
    });
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  return { ...r, ms: performance.now() - t0, message, longContext: longCtx(), image: opts.image?.name ?? null };
}

// A pool of `n` workers over `items`; `stop()` ends it after the calls in flight.
function pool(items, n, work, onDone) {
  let next = 0;
  let stopped = false;
  const out = new Array(items.length);
  const run = async () => {
    while (!stopped && next < items.length) {
      const i = next++;
      out[i] = await work(items[i], i);
      onDone?.(out.filter(Boolean).length, items.length);
    }
  };
  const done = Promise.all(Array.from({ length: Math.min(n, items.length) }, run)).then(() => out.filter(Boolean));
  return { done, stop: () => (stopped = true) };
}

// ---- connection: provider, model, key ------------------------------------------------------
async function loadStatus() {
  state.status = await api("/api/status");
  showServerState();
  const sel = $("#provider");
  const prev = sel.value;
  sel.innerHTML = Object.entries(state.status.providers)
    .map(([id, p]) => `<option value="${id}">${esc(p.label)} · ${p.hasKey ? "có khoá" : "chưa có khoá (mô phỏng)"}</option>`)
    .join("");
  if (prev) sel.value = prev;
  fillModels();
  showKey();
  renderKeys();
}

// ---- API keys, one per provider ------------------------------------------------------------
// Providers that share a key (TypeSafe and its US endpoint) get one row.
const KEY_LINKS = {
  TYPESAFE_API_KEY: "https://console.typesafe.ai/keys",
  OPENROUTER_API_KEY: "https://openrouter.ai/settings/keys",
  AI_GATEWAY_API_KEY: "https://vercel.com/docs/ai-gateway/authentication-and-byok",
};
function keyRows() {
  const rows = new Map();
  for (const [id, p] of Object.entries(state.status.providers)) {
    const r = rows.get(p.env);
    if (r) r.labels.push(p.label);
    else rows.set(p.env, { id, env: p.env, labels: [p.label], p });
  }
  return [...rows.values()];
}
function keyLine(p) {
  if (!p.hasKey) return `<span class="key-state none">Chưa có khoá</span>`;
  const tail = p.last4 ? ` ••••${esc(p.last4)}` : "";
  const from = p.keySource === "env" ? ` <span class="muted">(từ biến môi trường của terminal; Xoá ở đây không gỡ được)</span>` : "";
  return `<span class="key-state ok">Đã có khoá${tail}</span>${from}`;
}
function renderKeys() {
  // The status refreshes every 15 s: redraw only when a key changed, and never under someone typing.
  const sig = JSON.stringify([state.serverOld, keyRows().map((r) => [r.env, r.p.hasKey, r.p.last4, r.p.keySource])]);
  const busy = [...document.querySelectorAll(".key-row input")].some((i) => i.value || i === document.activeElement);
  if (sig === state.keySig || busy) return;
  state.keySig = sig;
  $("#keyRows").innerHTML = keyRows()
    .map(
      (r) => `<form class="key-row" data-provider="${r.id}" autocomplete="off"><fieldset class="bare" ${state.serverOld ? "disabled" : ""}>
        <div class="key-head"><strong>${esc(r.labels[0].replace(/ \(.*\)$/, ""))}</strong>
          <code class="small">${esc(r.env)}</code>${r.labels.length > 1 ? `<span class="muted small">dùng cho ${r.labels.length} lựa chọn TypeSafe</span>` : ""}
          <a class="small" href="${KEY_LINKS[r.env]}" target="_blank" rel="noopener noreferrer">lấy khoá ↗</a></div>
        <div class="key-line">${keyLine(r.p)}</div>
        <div class="row wrap">
          <label class="grow"><span class="sr-only">Khoá ${esc(r.env)}</span>
            <input type="password" name="key" class="grow" placeholder="${r.p.hasKey ? "Dán khoá mới để thay" : "Dán khoá vào đây"}" autocomplete="new-password" spellcheck="false" /></label>
          <button type="submit" class="primary small">Lưu</button>
          <button type="button" class="ghost small danger" data-del ${r.p.hasKey && r.p.keySource === "file" ? "" : "hidden"}>Xoá</button>
        </div>
        <p class="small error" data-err role="alert" hidden></p>
        <p class="small ok-msg" data-msg role="status" hidden></p>
      </fieldset></form>`,
    )
    .join("");
}
async function changeKey(form, del) {
  const id = form.dataset.provider;
  const input = form.elements.key;
  const show = (f, sel, text) => {
    const el = f.querySelector(sel);
    el.textContent = text;
    el.hidden = !text;
  };
  show(form, "[data-err]", "");
  show(form, "[data-msg]", "");
  const label = state.status.providers[id].label;
  const what = del ? "xoá được khoá" : "lưu được khoá";
  const buttons = [...form.querySelectorAll("button")];
  try {
    if (del) {
      if (!confirm(`Xoá khoá của ${label} khỏi .env?`)) return;
    } else if (!input.value.trim()) throw new Error("Dán khoá vào ô trước đã.");
    buttons.forEach((b) => (b.disabled = true));
    const r = del
      ? await write(`/api/keys?provider=${encodeURIComponent(id)}`, { method: "DELETE" }, what)
      : await write("/api/keys", { method: "POST", body: JSON.stringify({ provider: id, key: input.value }) }, what);
    // Believe it only when the status says so too.
    await loadStatus();
    const now = state.status.providers[id];
    if (!del && !now.hasKey) throw new Error(`Không ${what}: máy chủ báo đã lưu nhưng trạng thái vẫn "chưa có khoá". Tắt và chạy lại npm start rồi thử lại.`);
    if (del && now.hasKey && now.keySource === "file") throw new Error(`Không ${what}: khoá vẫn còn trong .env.`);
    input.value = ""; // cleared only once the save is confirmed
    input.blur();
    state.keySig = null;
    renderKeys();
    const fresh = document.querySelector(`.key-row[data-provider="${id}"]`);
    show(fresh, "[data-msg]", del ? `Đã xoá khoá của ${label}.` : `Đã lưu khoá ••••${r.last4 || "?"} — ${label} giờ gọi thật.`);
    $("#keysPanel").open = true;
  } catch (e) {
    // The field keeps what was typed, so nothing is lost.
    show(form.isConnected ? form : document.querySelector(`.key-row[data-provider="${id}"]`), "[data-err]", e.message);
  } finally {
    if (form.isConnected) buttons.forEach((b) => (b.disabled = false));
  }
}
function openKeys() {
  const panel = $("#keysPanel");
  panel.open = true;
  const env = state.status.providers[provider()].env;
  const form = [...document.querySelectorAll(".key-row")].find((f) => state.status.providers[f.dataset.provider].env === env);
  form?.elements.key.focus();
  panel.scrollIntoView({ block: "nearest" });
}
function fillModels() {
  const p = state.status.providers[provider()];
  const m = $("#model");
  const prev = m.value;
  m.innerHTML = p.models.map((x) => `<option>${esc(x)}</option>`).join("");
  if (p.models.includes(prev)) m.value = prev;
}
function showKey() {
  const p = state.status.providers[provider()];
  const k = $("#keyState");
  k.textContent = p.hasKey ? `Đã có ${p.env} · gọi thật` : `Chưa có ${p.env} · MÔ PHỎNG`;
  k.className = p.hasKey ? "pill ok" : "pill sim";
  $("#gatewayNote").hidden = !p.gateway;
  $("#simBanner").hidden = p.hasKey;
  $("#simWhy").textContent = `${p.label} chưa có khoá`;
  document.body.classList.toggle("is-sim", !p.hasKey);
  // Long context is TypeSafe's own header: offered only where it is known to arrive.
  const lc = $("#longCtx");
  lc.disabled = !p.longContext;
  if (!p.longContext) lc.checked = false;
  $("#longCtxWhy").hidden = !!p.longContext;
  $("#longCtxWhy").textContent = p.longContext ? "" : `Không bật được qua ${p.label}: ${p.longContextWhy || "chưa rõ gateway có chuyển header này."}`;
  showLimit();
  showImageLock();
  checkErrors();
}
function showLimit() {
  $("#limitNow").textContent = limits(longCtx()).label;
}

// ---- presets --------------------------------------------------------------------------------
async function loadPresets(select) {
  state.presets = (await api("/api/presets")).presets;
  $("#preset").innerHTML =
    `<option value="">— chọn —</option>` +
    state.presets.map((p, i) => `<option value="${i}">${esc(p.name)}${p.own ? " (của bạn)" : ""}</option>`).join("");
  if (select != null) {
    const i = state.presets.findIndex((p) => p.name === select);
    if (i >= 0) ($("#preset").value = String(i)), usePreset(i);
  }
}
function usePreset(i) {
  const p = state.presets[i];
  if (!p) return;
  state.setup = { stateMode: "simple", stateText: "", ...structuredClone(p.setup) };
  state.samples = p.samples || [];
  state.gradeQ = null;
  state.csvBatch = null;
  $("#csvNote").hidden = true;
  $("#context").value = state.setup.context || "";
  $("#stateText").value = state.setup.stateText || "";
  setStateMode(state.setup.stateMode, false);
  $("#deletePreset").hidden = !p.own;
  renderQuestions();
  $("#batchMsgs").value = state.samples.map((s) => (s.expected ? `${s.text}\t${s.expected}` : s.text)).join("\n");
}

// ---- the question editor --------------------------------------------------------------------
const TYPE_NAME = { choice: "Chọn một", yesno: "Có / không", score: "Thang điểm", box: "Khung trong ảnh" };
const qs = () => state.setup.questions;
const names = (except) => qs().filter((q) => q !== except).map((q) => q.id);
const typeSelect = (q, qi) =>
  `<select data-type="${qi}" aria-label="Kiểu của câu hỏi ${qi + 1}">${Object.entries(TYPE_LABELS)
    .map(([t, l]) => `<option value="${t}" ${q.type === t ? "selected" : ""}>${esc(l)}</option>`)
    .join("")}</select>`;

function criteriaEditor(q, qi) {
  if (q.type === "box")
    return `<p class="muted small">Không có tiêu chí: câu trả lời luôn là một khung (top, bottom, left, right, từ 0 đến 1 theo chiều cao và chiều rộng ảnh) kèm độ tin cậy, có thể không có.
      API không có câu trả lời “không thấy”: muốn biết có hay không, thêm một câu Có / không. Cần Jev 1.14 trở lên và một ảnh trong yêu cầu.</p>`;
  if (q.type === "choice") {
    const n = q.options.length;
    return `<div class="crit-head"><span class="field-label">Lựa chọn <span class="muted">(${n}/${MAX_CHOICES}; tên là thứ API trả về, mô tả không bắt buộc)</span></span></div>
      <div class="table-wrap"><table class="opts"><thead><tr><th>Tên lựa chọn</th><th>Mô tả</th><th><span class="sr-only">Bỏ</span></th></tr></thead><tbody>${q.options
        .map(
          (o, oi) => `<tr>
          <td><input data-q="${qi}" data-o="${oi}" data-k="name" value="${esc(o.name)}" aria-label="Tên lựa chọn ${oi + 1}" /></td>
          <td><input data-q="${qi}" data-o="${oi}" data-k="description" value="${esc(o.description)}" aria-label="Mô tả lựa chọn ${oi + 1}" /></td>
          <td><button class="ghost small" data-delopt="${qi}:${oi}" aria-label="Bỏ lựa chọn ${oi + 1}">×</button></td></tr>`,
        )
        .join("")}</tbody></table></div>
      <button class="ghost small" data-addopt="${qi}" ${n >= MAX_CHOICES ? `disabled title="Tối đa ${MAX_CHOICES} lựa chọn"` : ""}>+ Lựa chọn</button>`;
  }
  if (q.type === "yesno")
    return `<p class="muted small">Câu trả lời là xác suất “có” từ 0 đến 1. Hai mô tả dưới đây không bắt buộc.</p>
      <div class="two">
        <label>“Có” (true) nghĩa là <input data-q="${qi}" data-k="yes" value="${esc(q.yes)}" /></label>
        <label>“Không” (false) nghĩa là <input data-q="${qi}" data-k="no" value="${esc(q.no)}" /></label></div>`;
  const n = q.levels.length;
  return `<p class="muted small">Mô tả từng mức, theo thứ tự từ thấp tới cao (${n}/${MAX_LEVELS} mức). Mức đầu là 0; điểm trả về là mức kỳ vọng (có thể lẻ).</p>
    <ol class="levels" start="0">${q.levels
      .map((l, li) => `<li><span class="lvl-n" aria-hidden="true">${li}</span><input data-q="${qi}" data-l="${li}" value="${esc(l)}" aria-label="Mức ${li}" /> <button class="ghost small" data-dellvl="${qi}:${li}" aria-label="Bỏ mức ${li}">×</button></li>`)
      .join("")}</ol>
    <button class="ghost small" data-addlvl="${qi}" ${n >= MAX_LEVELS ? `disabled title="Tối đa ${MAX_LEVELS} mức"` : ""}>+ Mức</button>`;
}

function renderQuestions() {
  const list = qs();
  $("#qCount").textContent = `(${list.length})`;
  $("#questions").innerHTML = list
    .map(
      (q, qi) => `<div class="question" data-qbox="${qi}">
      <div class="q-head">
        <span class="q-num" aria-hidden="true">${qi + 1}</span>
        <label class="q-name">Tên <input data-q="${qi}" data-k="id" value="${esc(q.id)}" spellcheck="false" autocomplete="off" aria-describedby="qerr${qi}" /></label>
        <label class="q-type">Kiểu ${typeSelect(q, qi)}</label>
        <div class="q-tools">
          <button class="ghost small" data-mv="${qi}:-1" ${qi ? "" : "disabled"} aria-label="Đưa câu hỏi ${qi + 1} lên">↑</button>
          <button class="ghost small" data-mv="${qi}:1" ${qi < list.length - 1 ? "" : "disabled"} aria-label="Đưa câu hỏi ${qi + 1} xuống">↓</button>
          <button class="ghost small" data-dup="${qi}">Nhân bản</button>
          <button class="ghost small danger" data-del="${qi}">Xoá</button>
        </div>
      </div>
      <p class="small warn-msg" data-qnote="${qi}" hidden></p>
      <label class="field-label" for="qi${qi}">Câu hỏi <span class="muted">(instructions: hỏi gì, bằng lời)</span></label>
      <textarea id="qi${qi}" rows="2" data-q="${qi}" data-k="instructions">${esc(q.instructions)}</textarea>
      ${criteriaEditor(q, qi)}
      <p class="small error" id="qerr${qi}" data-qerr="${qi}" role="alert" hidden></p>
    </div>`,
    )
    .join("");
  checkErrors();
  fillGradeBy();
  updateCompareButton();
}

// Problems shown where they are: under each question, under the state, and all of them in one line.
function checkErrors() {
  state.setup.context = $("#context").value;
  state.setup.stateText = $("#stateText").value;
  const probs = [...setupProblems(state.setup), ...pageProblems()];
  showBoxOption();
  updateImageUse();
  document.querySelectorAll("[data-qerr]").forEach((el) => {
    const mine = probs.filter((p) => p.q === +el.dataset.qerr).map((p) => p.msg.replace(/^[^:]*: /, ""));
    el.textContent = mine.join(" · ");
    el.hidden = !mine.length;
    el.closest(".question").classList.toggle("has-error", !!mine.length);
  });
  const st = probs.find((p) => p.q === "state");
  $("#stateErr").textContent = st ? st.msg.replace(/^State tự do: /, "") : "";
  $("#stateErr").hidden = !st;
  $("#stateText").setAttribute("aria-invalid", String(!!st));
  document.querySelectorAll('[data-k="id"]').forEach((el) => el.setAttribute("aria-invalid", String(probs.some((p) => p.q === +el.dataset.q && p.field === "id"))));
  const free = state.setup.stateMode === "free";
  const parsed = free ? parseFreeState(state.setup.stateText) : null;
  $("#stateWarn").hidden = !(free && parsed.ok && !parsed.hasPlaceholder);
  setupNote(probs.length ? `Chưa gửi được: ${probs.map((p) => p.msg).join(" · ")}` : "", true);
  return probs.map((p) => p.msg);
}

// ---- images and box: what the chosen provider and model allow ----------------------------------
const pInfo = () => state.status?.providers?.[provider()] || {};
const imagesBlocked = () => (!state.status || pInfo().images ? "" : `${pInfo().label}: ${pInfo().imagesWhy || "không gửi ảnh qua đây được."}`);
const requestHasImage = () => requestMedia().used.length > 0;
// Why a box question cannot be asked now, or "".
function boxWhy() {
  if (!state.status) return "";
  if (imagesBlocked()) return imagesBlocked();
  if (!boxSupported(model())) return `${model()} không có box (cần Jev 1.14 trở lên: jev-latest, jev-1.14.0 hoặc jev-1.16.0).`;
  if (!requestHasImage()) return "chưa có ảnh trong yêu cầu: thêm ảnh ở mục Ảnh và đánh dấu “Kèm tin nhắn” (hoặc chèn mã ảnh vào state).";
  return "";
}
// Problems the server's setup check cannot see: they depend on the images and the model chosen here.
function pageProblems() {
  const out = [];
  const why = boxWhy();
  qs().forEach((q, i) => q.type === "box" && why && out.push({ q: i, msg: `${q.id || `Câu hỏi ${i + 1}`}: box chưa hỏi được — ${why}` }));
  // Said once: a box question already carries the same reason.
  if (imagesBlocked() && requestHasImage() && !qs().some((q) => q.type === "box")) out.push({ q: null, msg: `Ảnh: ${imagesBlocked()}` });
  const free = state.setup.stateMode === "free";
  if (free && String(state.setup.stateText).includes(IMAGE_TOKEN) && !state.images.some((i) => i.attach) && !state.csvBatch?.hasImages)
    out.push({ q: "state", msg: `State tự do: có ${IMAGE_TOKEN} nhưng chưa có ảnh nào đánh dấu “Kèm tin nhắn”.` });
  return out;
}
// The box choice in every type selector: locked, with the reason under the heading, when it cannot be asked.
function showBoxOption() {
  const why = boxWhy();
  document.querySelectorAll("[data-type]").forEach((sel) => {
    const o = sel.querySelector('option[value="box"]');
    if (!o) return;
    o.disabled = !!why && sel.value !== "box";
    o.textContent = TYPE_LABELS.box + (why && sel.value !== "box" ? " — chưa chọn được" : "");
  });
  $("#boxWhy").textContent = why ? `Kiểu “Khung trong ảnh” chưa chọn được: ${why}` : "";
  $("#boxWhy").hidden = !why;
}

// "Chấm theo câu hỏi": keeps the same question across renames, moves and type changes.
function fillGradeBy() {
  const g = $("#gradeBy");
  const list = qs();
  if (!list.includes(state.gradeQ)) state.gradeQ = list[0] || null;
  g.innerHTML = list.map((q, i) => `<option value="${i}">${esc(q.id || `câu hỏi ${i + 1}`)}</option>`).join("");
  g.value = String(Math.max(0, list.indexOf(state.gradeQ)));
}
const gradeName = () => state.gradeQ?.id || qs()[0]?.id;
$("#gradeBy").addEventListener("change", (e) => (state.gradeQ = qs()[+e.target.value]));

$("#questions").addEventListener("input", (e) => {
  const t = e.target;
  const q = qs()[t.dataset.q];
  if (!q || t.dataset.type != null) return;
  if (t.dataset.o != null) q.options[t.dataset.o][t.dataset.k] = t.value;
  else if (t.dataset.l != null) q.levels[t.dataset.l] = t.value;
  else q[t.dataset.k] = t.value;
  checkErrors();
  if (t.dataset.k === "id") fillGradeBy();
});

// Changing a question's type keeps its name and instructions, carries criteria across where they
// fit, and remembers the rest so switching back restores it.
$("#questions").addEventListener("change", (e) => {
  const t = e.target;
  if (t.dataset.type == null) return;
  const qi = +t.dataset.type;
  const old = qs()[qi];
  const r = convertQuestion(old, t.value, kept.get(old) || {});
  qs()[qi] = r.question;
  kept.set(r.question, r.kept);
  if (state.gradeQ === old) state.gradeQ = r.question;
  renderQuestions();
  const note = document.querySelector(`[data-qnote="${qi}"]`);
  if (r.dropped) {
    note.textContent = `Đã đổi kiểu: ${r.dropped} mục không vừa kiểu mới nên chưa dùng. Đổi lại kiểu cũ để lấy lại đúng như trước.`;
    note.hidden = false;
  }
  document.querySelector(`[data-type="${qi}"]`)?.focus();
});

const hasContent = (q) =>
  [q.instructions, q.yes, q.no, ...(q.levels || []), ...(q.options || []).flatMap((o) => [o.name, o.description])].some((s) => String(s ?? "").trim());

$("#questions").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  const d = b.dataset;
  const list = qs();
  let focus = null;
  if (d.del != null) {
    const q = list[+d.del];
    if (hasContent(q) && !confirm(`Xoá câu hỏi “${q.id}”?`)) return;
    list.splice(+d.del, 1);
    focus = "#addQuestion";
  } else if (d.mv) {
    const [i, dir] = d.mv.split(":").map(Number);
    const j = move(list, i, dir);
    focus = `[data-mv="${j}:${dir}"]`;
  } else if (d.dup != null) {
    const i = +d.dup;
    list.splice(i + 1, 0, duplicateQuestion(list[i], names()));
    focus = `[data-q="${i + 1}"][data-k="id"]`;
  } else if (d.addopt != null) {
    const q = list[d.addopt];
    if (q.options.length < MAX_CHOICES) q.options.push({ name: "", description: "" });
    focus = `[data-q="${d.addopt}"][data-o="${q.options.length - 1}"][data-k="name"]`;
  } else if (d.delopt) {
    const [q, o] = d.delopt.split(":");
    list[q].options.splice(+o, 1);
  } else if (d.addlvl != null) {
    const q = list[d.addlvl];
    if (q.levels.length < MAX_LEVELS) q.levels.push("");
    focus = `[data-q="${d.addlvl}"][data-l="${q.levels.length - 1}"]`;
  } else if (d.dellvl) {
    const [q, l] = d.dellvl.split(":");
    list[q].levels.splice(+l, 1);
  } else return;
  renderQuestions();
  if (focus) document.querySelector(focus)?.focus();
});
$("#addQuestion").addEventListener("click", () => {
  qs().push(newQuestion("choice", names()));
  renderQuestions();
  document.querySelector(`[data-q="${qs().length - 1}"][data-k="id"]`)?.focus();
});
$("#context").addEventListener("input", checkErrors);

// ---- state: simple form or free JSON --------------------------------------------------------
function setStateMode(mode, fromUser = true) {
  state.setup.stateMode = mode === "free" ? "free" : "simple";
  const free = state.setup.stateMode === "free";
  document.querySelectorAll('[name="stateMode"]').forEach((r) => (r.checked = r.value === state.setup.stateMode));
  $("#simpleState").hidden = free;
  $("#freeState").hidden = !free;
  // First switch: start from what the simple form would send.
  if (free && fromUser && !$("#stateText").value.trim()) $("#stateText").value = simpleAsFree({ context: $("#context").value });
  renderImages();
  checkErrors();
}
document.querySelectorAll('[name="stateMode"]').forEach((r) => r.addEventListener("change", () => setStateMode(r.value)));
$("#stateText").addEventListener("input", checkErrors);
$("#stateFromSimple").addEventListener("click", () => {
  if ($("#stateText").value.trim() && !confirm("Thay state đang viết bằng context của dạng đơn giản?")) return;
  $("#stateText").value = simpleAsFree({ context: $("#context").value });
  checkErrors();
});
$("#longCtx").addEventListener("change", showLimit);

// ---- showing results ------------------------------------------------------------------------
const providerName = (id) => state.status?.providers?.[id]?.label || id;
const viaGateway = (id) => !!state.status?.providers?.[id]?.gateway;
// Every result says where it came from; through a gateway, latency has one more hop.
const simTag = (r) =>
  (r.simulated ? `<span class="pill sim">MÔ PHỎNG · số giả</span>` : `<span class="pill ok">Gọi thật</span>`) +
  ` <span class="pill">qua ${esc(providerName(r.provider))}</span>` +
  (viaGateway(r.provider) ? ` <span class="pill warn" title="Thời gian gồm thêm một chặng qua gateway">+ chặng gateway</span>` : "");
const costHint = (r) =>
  r.costSource === "provider" ? "nhà cung cấp báo" : r.costSource === "price-table" ? "ước tính: token × bảng giá" : r.costSource === "unknown" ? "không có giá cho model này" : "";

function bars(probs, decision) {
  const rows = Object.entries(probs || {}).sort((a, b) => b[1] - a[1]);
  // Never made up: if the provider sent none, say so.
  if (!rows.length) return `<p class="muted small">Không có xác suất từng lựa chọn qua nhà cung cấp này.</p>`;
  return `<div class="bars">${rows
    .map(
      ([k, v]) => `<div class="bar ${sameLabel(k, decision) || String(k).startsWith(String(decision) + " ") ? "top" : ""}">
        <span class="bar-label">${esc(k)}</span>
        <span class="bar-track"><span class="bar-fill" style="width:${Math.max(0.5, v * 100)}%"></span></span>
        <span class="bar-val">${pct(v)}</span></div>`,
    )
    .join("")}</div>`;
}

function metric(label, value, hint) {
  // An empty value ("—", "không có") is not a number, so it gets no "(giả)" mark.
  const plain = value === "—" || value === "không có";
  return `<div class="metric"><span class="m-label">${label}</span><span class="m-val${plain ? " plain" : ""}">${value}</span>${hint ? `<span class="m-hint">${hint}</span>` : ""}</div>`;
}

// Input tokens against the limit in force for this call (per request, or per state + one question).
function tokenHint(r, per = "perRequest") {
  if (!Number.isFinite(r.inputTokens)) return "";
  const lim = limits(!!r.longContext);
  const cap = lim[per];
  const share = r.inputTokens / cap;
  const what = per === "perRequest" ? "mỗi lần gọi" : "state + một câu hỏi";
  const nImg = r.raw?.imagesSent?.length || 0;
  const img = nImg ? (r.simulated ? ` · gồm ${nImg} ảnh, tính bừa 300 token/ảnh` : ` · gồm ${nImg} ảnh (API báo; TypeSafe chưa công bố cách tính token ảnh)`) : "";
  return `${(share * 100).toFixed(share < 0.01 ? 2 : 1)}% của ${cap / 1000}k (${what})${share > 1 ? " — VƯỢT" : ""}${r.simulated ? " · token ước" : ""}${img}`;
}

// A box answer: the image with the box drawn over it, and the four numbers.
function boxAnswer(id, a, r) {
  const sim = !!r?.simulated;
  const sent = r?.raw?.imagesSent || [];
  const img = state.images.find((i) => i.ph === sent[0]);
  const b = a.box;
  const n = (v) => v.toFixed(3);
  const pic = !b
    ? ""
    : img
      ? `<div class="box-view"><img src="${img.url}" alt="Ảnh ${esc(img.name)}, khung trả về cho ${esc(id)}" />
        <div class="box-frame${sim ? " sim" : ""}${b.top < 0.06 ? " inside" : ""}" style="top:${b.top * 100}%;left:${b.left * 100}%;width:${Math.max(0, (b.right - b.left) * 100)}%;height:${Math.max(0, (b.bottom - b.top) * 100)}%">
        <span class="box-tag">${esc(id)}${sim ? " · KHUNG GIẢ" : ""}</span></div></div>`
      : `<p class="muted small">Ảnh của lần gọi này đã bị bỏ khỏi trang nên không vẽ lại được khung.</p>`;
  return `<div class="answer">
    <div class="row between"><h4>${esc(id)}</h4><span class="muted small">Khung trong ảnh</span></div>
    ${sim ? `<p class="sim-note small"><strong>Khung giả:</strong> mô phỏng vẽ ngẫu nhiên, không phải Jev trả lời.</p>` : ""}
    ${pic}
    ${b ? `<p class="small box-nums">top ${n(b.top)} · bottom ${n(b.bottom)} <span class="muted">(phần của chiều cao)</span> · left ${n(b.left)} · right ${n(b.right)} <span class="muted">(phần của chiều rộng)</span></p>` : ""}
    <div class="muted small">Độ tin cậy ${a.confidence == null ? "không có (API trả null)" : pct(a.confidence)}</div>
    ${sent.length > 1 ? `<p class="muted small">Yêu cầu có ${sent.length} ảnh; khung vẽ trên ảnh đầu tiên (${esc(img?.name || "?")}). API không nói khung thuộc ảnh nào.</p>` : ""}
  </div>`;
}

// The API's own complaints (422), one line per field, under the question they are about.
function fieldErrors(fe) {
  if (!fe) return "";
  return `<div class="field-errors">${Object.entries(fe)
    .map(([k, lines]) => `<div><strong>${k === "state" ? "state" : k ? `Câu hỏi “${esc(k)}”` : "Yêu cầu"}</strong><ul>${lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul></div>`)
    .join("")}</div>`;
}

function answersView(answers, r) {
  return Object.entries(answers || {})
    .map(([id, a]) => {
      if (a.type === "box" && !a.error) return boxAnswer(id, a, r);
      if (a.error) return `<div class="answer"><h4>${esc(id)}</h4><p class="error">${esc(a.error)}</p></div>`;
      const conf = a.confidence == null ? "—" : pct(a.confidence) + (a.confidenceDerived ? "*" : "");
      const val = a.type === "score" ? `${Number(a.value).toFixed(2)} → mức ${a.decision}` : esc(a.decision);
      return `<div class="answer">
        <div class="row between"><h4>${esc(id)}</h4><span class="muted small">${TYPE_NAME[a.type] || a.type}</span></div>
        <div class="decision">${val}</div>
        <div class="muted small">Độ tin cậy ${a.confidence == null ? "không có qua nhà cung cấp này" : conf}${a.confidenceDerived ? " · *API không trả confidence cho có/không; đây là xác suất của câu trả lời" : ""}</div>
        ${bars(a.probabilities, a.decision)}</div>`;
    })
    .join("");
}

function oneResult(r) {
  if (!r.ok)
    return `<div class="result error-box ${r.simulated ? "sim" : ""}">
      ${r.provider ? `<div>${simTag(r)}</div>` : ""}
      <p><strong>Lỗi</strong> ${esc(r.error)}</p>${fieldErrors(r.fieldErrors)}
      <div class="metrics">${metric("Tổng", ms(r.ms))}${metric("Gọi API", ms(r.upstreamMs))}</div>
      ${rawBlock(r)}
      <div class="row"><button class="ghost" data-export="json">Xuất JSON</button></div></div>`;
  return `<div class="result ${r.simulated ? "sim" : ""}">
    <div class="row between wrap"><span>${simTag(r)}${r.longContext ? ` <span class="pill">ngữ cảnh dài</span>` : ""}</span><span class="muted small">model trả lời: <code>${esc(r.model)}</code></span></div>
    <div class="metrics">
      ${metric("Tổng (đo trên máy này)", ms(r.ms), "trình duyệt → máy chủ cục bộ → API → về")}
      ${metric("Gọi API", ms(r.upstreamMs), "máy chủ cục bộ chờ API, gồm mạng")}
      ${metric("Thời gian phía API", r.serverTiming ? esc(r.serverTiming) : "không có", "API không báo")}
      ${metric("Token đầu vào", r.inputTokens ?? "—", tokenHint(r))}
      ${metric("Chi phí", r.simulated ? "—" : formatUsd(r.usd), costHint(r))}
    </div>
    ${answersView(r.answers, r)}
    ${rawBlock(r)}
    <div class="row"><button class="ghost" data-export="json">Xuất JSON</button></div></div>`;
}

// ---- raw data: exactly what went out and what came back -------------------------------------
// The server never puts the key or the Authorization header here; it is scrubbed there too.
const rawTexts = new Map();
let rawSeq = 0;
const pretty = (text) => {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
};
const headerLines = (h) => Object.entries(h || {}).map(([k, v]) => `${k}: ${v}`).join("\n");
const bytes = (s) => new TextEncoder().encode(String(s ?? "")).length;

function rawBlock(r, open = false) {
  const raw = r.raw;
  const id = `raw${++rawSeq}`;
  if (!raw)
    return `<details class="raw"><summary>Dữ liệu thô</summary><p class="muted small">Không có lần gọi nào ra ngoài cho kết quả này (bị chặn trước khi gửi).</p></details>`;
  const req = raw.request;
  const res = raw.response;
  rawTexts.set(id, { req: req?.body ?? "", res: res?.body ?? "", markers: req?.markers || {} });
  const status = res ? `HTTP ${res.status}${res.statusText ? " " + esc(res.statusText) : ""}` : "không có câu trả lời";
  return `<details class="raw" data-raw-id="${id}" ${open ? "open" : ""}>
    <summary>Dữ liệu thô <span class="muted small">· ${status}${raw.simulated ? " · MÔ PHỎNG" : ""}</span></summary>
    ${raw.simulated ? `<p class="sim-note small"><strong>MÔ PHỎNG:</strong> chưa gọi ra ngoài. Yêu cầu dưới đây đúng là thứ sẽ được gửi khi có khoá; câu trả lời là giả, do máy chủ cục bộ tạo theo khuôn của TypeSafe.</p>` : ""}
    <label class="check small"><input type="checkbox" data-pretty /> <span>Xuống dòng cho dễ đọc <span class="muted">(định dạng lại JSON; nút Chép luôn chép bản gốc)</span></span></label>
    <h5>Yêu cầu gửi đi</h5>
    <p class="small mono raw-url">${esc(req.method)} ${esc(req.url || "(chưa có địa chỉ)")}</p>
    <pre class="raw-pre small" aria-label="Header của yêu cầu">${esc(headerLines(req.headers))}</pre>
    <p class="muted small">Header <code>Authorization</code> có gửi nhưng không hiện ở đây: nó chứa khoá.</p>
    ${req.imagesShortened ? `<p class="warn-msg small">Đã rút gọn: dữ liệu base64 của mỗi ảnh hiện thành <code>&lt;base64 · ảnh 1 · tên tệp · cỡ&gt;</code> cho dễ đọc; bản gửi đi có đủ (${(req.bytes ?? 0).toLocaleString("vi")} byte). Chép hay xuất bản đầy đủ: bật “Kèm ảnh khi chép / xuất” ở mục Ảnh.</p>` : ""}
    <div class="row between"><span class="small">Thân yêu cầu · ${(req.bytes ?? bytes(req.body)).toLocaleString("vi")} byte${req.imagesShortened ? " khi gửi" : ""}</span><span class="row"><button type="button" class="ghost small" data-copy="${id}:req">Chép yêu cầu</button><span class="muted small" data-copied="${id}:req" role="status"></span></span></div>
    <pre class="raw-pre" data-body="req" tabindex="0" aria-label="Thân yêu cầu">${esc(req.body)}</pre>
    <h5>Câu trả lời nhận về</h5>
    ${
      res
        ? `<p class="small mono">${status}</p>
      <pre class="raw-pre small" aria-label="Header của câu trả lời">${esc(headerLines(res.headers)) || "(không có header)"}</pre>
      ${res.droppedHeaders?.length ? `<p class="muted small">Không hiện (có thể chứa thông tin đăng nhập): ${res.droppedHeaders.map(esc).join(", ")}.</p>` : ""}
      <div class="row between"><span class="small">Thân câu trả lời · ${bytes(res.body)} byte</span><span class="row"><button type="button" class="ghost small" data-copy="${id}:res">Chép câu trả lời</button><span class="muted small" data-copied="${id}:res" role="status"></span></span></div>
      <pre class="raw-pre" data-body="res" tabindex="0" aria-label="Thân câu trả lời">${esc(res.body)}</pre>`
        : `<p class="muted small">Không có câu trả lời: không gọi tới được nhà cung cấp.</p>`
    }
  </details>`;
}

document.addEventListener("change", (e) => {
  if (!e.target.matches("[data-pretty]")) return;
  const box = e.target.closest(".raw");
  const t = rawTexts.get(box.dataset.rawId);
  for (const pre of box.querySelectorAll("[data-body]")) pre.textContent = e.target.checked ? pretty(t[pre.dataset.body]) : t[pre.dataset.body];
});
const imagesByPh = () => Object.fromEntries(state.images.map((i) => [i.ph, { data_base64: i.b64 }]));
const withImages = () => $("#withImages").checked;
// The clipboard API needs a permission some windows refuse; the older copy command does not.
async function copyText(text, b) {
  const legacy = () => {
    const ta = Object.assign(document.createElement("textarea"), { value: text, readOnly: true });
    ta.style.cssText = "position:fixed;left:-9999px;top:0";
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    b.focus();
    return ok;
  };
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return legacy();
  }
}
document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-copy]");
  if (!b) return;
  const [id, part] = b.dataset.copy.split(":");
  const out = document.querySelector(`[data-copied="${b.dataset.copy}"]`);
  const t = rawTexts.get(id);
  const short = Object.keys(t.markers).length > 0 && t[part].includes("<base64 · ");
  const full = short && withImages() ? expandBody(t[part], t.markers, imagesByPh()) : t[part];
  const ok = await copyText(full, b);
  if (!ok) {
    // Last resort: select the text so ⌘C / Ctrl+C copies it.
    const pre = b.closest(".raw").querySelector(`[data-body="${part}"]`);
    getSelection().selectAllChildren(pre);
  }
  const missing = short && withImages() && full.includes("<base64 · ");
  out.textContent = !ok
    ? short && withImages()
      ? "Trình duyệt không cho chép; đã chọn sẵn bản trên màn hình (ảnh rút gọn), nhấn ⌘C. Bản kèm ảnh đầy đủ: Xuất JSON."
      : "Trình duyệt không cho chép; đã chọn sẵn, nhấn ⌘C."
    : !short
      ? "Đã chép."
      : withImages()
        ? missing ? "Đã chép; ảnh nào đã bị bỏ khỏi trang thì vẫn rút gọn." : "Đã chép, kèm ảnh đầy đủ."
        : "Đã chép (ảnh rút gọn).";
  setTimeout(() => (out.textContent = ""), 3000);
});

// One raw block at a time for a run of many calls, picked by call number.
function rawPicker(run, kind) {
  const n = run.results.length;
  if (!n) return "";
  const label = (r, i) => (r.label ? `${i + 1} · ${r.label}` : `${i + 1} · ${String(r.message).slice(0, 40)}`);
  return `<div class="raw-pick">
    <label>Dữ liệu thô của lần gọi <select data-rawpick="${kind}">${run.results.map((r, i) => `<option value="${i}">${esc(label(r, i))}</option>`).join("")}</select></label>
    <div data-rawview="${kind}">${rawBlock(run.results[0])}</div></div>`;
}
function showRaw(kind, i, open) {
  const run = { batch: state.lastBatch, repeat: state.lastRepeat, compare: state.lastCompare }[kind];
  const view = document.querySelector(`[data-rawview="${kind}"]`);
  if (!run || !view) return;
  document.querySelector(`[data-rawpick="${kind}"]`).value = String(i);
  view.innerHTML = rawBlock(run.results[i], open);
  if (open) view.scrollIntoView({ block: "nearest" });
}
document.addEventListener("change", (e) => e.target.dataset.rawpick && showRaw(e.target.dataset.rawpick, +e.target.value, true));

function histo(h, label = "ms") {
  if (!h.length) return "";
  const max = Math.max(...h.map((b) => b.count));
  return `<div class="histo" role="img" aria-label="Phân bố thời gian">${h
    .map((b) => `<div class="hb" title="${Math.round(b.from)}–${Math.round(b.to)} ${label}: ${b.count}"><span style="height:${(b.count / max) * 100}%"></span><em>${Math.round(b.from)}</em></div>`)
    .join("")}</div>`;
}

function latencyBlock(st, title) {
  return `<div class="metrics lat">
    ${metric(title + " · min", ms(st.min))}${metric("median", ms(st.median))}${metric("p95", ms(st.p95))}${metric("max", ms(st.max))}</div>`;
}

function confusion(acc) {
  if (!acc.graded) return `<p class="muted small">Không có đáp án mong đợi nên không chấm độ chính xác.</p>`;
  return `<p class="muted small table-title">Bảng nhầm lẫn của “${esc(state.lastBatch?.gradeBy ?? "")}” (hàng: mong đợi, cột: mô hình trả)</p><div class="table-wrap"><table class="confusion">
    <thead><tr><th></th>${acc.labels.map((l) => `<th>${esc(l)}</th>`).join("")}</tr></thead><tbody>
    ${acc.labels
      .map((e) => `<tr><th>${esc(e)}</th>${acc.labels.map((g) => `<td class="${e === g ? "diag" : acc.cells[e][g] ? "off" : ""}">${acc.cells[e][g] || ""}</td>`).join("")}</tr>`)
      .join("")}</tbody></table></div>`;
}

function batchView(run) {
  const s = run.summary;
  const rows = run.results
    .map((r, i) => {
      const a = r.ok ? r.answers?.[run.gradeBy] : null;
      const ok = r.expected ? (a && sameLabel(r.expected, a.decision) ? "✓" : "✗") : "";
      return `<tr class="${ok === "✗" || !r.ok ? "bad" : ""}"><td><button type="button" class="ghost small" data-raw-of="${i}" aria-label="Dữ liệu thô của lần gọi ${i + 1}" title="Xem dữ liệu thô">${i + 1}</button></td><td>${esc(r.message)}${r.image ? `<br><span class="muted small">ảnh: ${esc(r.image)}</span>` : ""}</td><td>${esc(r.expected)}</td>
        <td>${r.ok ? esc(a?.decision) : `<span class="error">${esc(r.error)}</span>`}</td><td>${a?.confidence == null ? "—" : pct(a.confidence)}</td>
        <td>${ms(r.ms)}</td><td>${ms(r.upstreamMs)}</td><td>${r.inputTokens ?? "—"}</td><td>${ok}</td></tr>`;
    })
    .join("");
  return `<div class="result ${run.simulated ? "sim" : ""}">
    <div class="row between"><span>${simTag(run)}</span><span class="muted small"><code>${esc(run.model)}</code> · song song ${run.parallel}</span></div>
    <div class="metrics">
      ${metric("Số tin", s.count)}${metric("Lỗi", s.errors)}
      ${metric("Độ chính xác", s.accuracy.graded ? `${pct(s.accuracy.accuracy)}` : "—", s.accuracy.graded ? `${s.accuracy.correct}/${s.accuracy.graded} đúng · chấm theo “${esc(run.gradeBy)}”` : "")}
      ${metric("Tin / giây", s.perSecond == null ? "—" : s.perSecond.toFixed(2), `tổng ${ms(s.wallMs)}`)}
      ${metric("Token đầu vào", s.inputTokens)}
      ${metric("Tổng chi phí", run.simulated ? "—" : formatUsd(s.usd), run.simulated ? "" : run.results.some((r) => r.costSource === "price-table") ? "có phần ước tính từ bảng giá" : "")}
    </div>
    ${latencyBlock(s.latency, "Tổng")}
    ${latencyBlock(s.upstream, "Gọi API")}
    ${histo(s.histogram)}
    ${perQuestionAccuracy(run)}
    ${confusion(s.accuracy)}
    <div class="row"><button class="ghost" data-export="json">Xuất JSON</button><button class="ghost" data-export="csv">Xuất CSV</button></div>
    <div class="table-wrap"><table class="results"><caption class="muted small">Bấm số thứ tự để xem dữ liệu thô của lần gọi đó.</caption><thead><tr><th>#</th><th>Tin</th><th>Mong đợi</th><th>Mô hình</th><th>Tin cậy</th><th>Tổng</th><th>API</th><th>Token</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
    ${rawPicker(run, "batch")}
  </div>`;
}

// Accuracy of every question that has expected answers (CSV columns named after questions).
function perQuestionAccuracy(run) {
  const keys = [...new Set(run.results.flatMap((r) => Object.keys(r.expect || {})))];
  if (keys.length < 2 && !(keys.length === 1 && keys[0] !== run.gradeBy)) return "";
  const rows = keys.map((k) => {
    const acc = accuracy(run.results.filter((r) => r.ok).map((r) => ({ expected: r.expect?.[k], got: r.answers?.[k]?.decision })));
    return `<tr><th>${esc(k)}</th><td>${acc.graded ? pct(acc.accuracy) : "—"}</td><td>${acc.correct}/${acc.graded}</td></tr>`;
  });
  return `<p class="muted small table-title">Độ chính xác theo từng câu hỏi (cột CSV cùng tên)</p><table class="confusion">
    <thead><tr><th>Câu hỏi</th><th>Đúng</th><th>Số tin chấm</th></tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

function repeatView(run) {
  const st = run.stability;
  const lat = latencyStats(run.results.filter((r) => r.ok).map((r) => r.ms));
  return `<div class="result ${run.simulated ? "sim" : ""}">
    <div class="row between">${simTag(run)}<span class="muted small">“${esc(run.message)}” × ${run.results.length} · chấm theo “${esc(run.gradeBy)}”</span></div>
    <div class="metrics">
      ${metric("Câu trả lời giữ nguyên", pct(st.share), `“${esc(st.top)}” ${st.counts[st.top] || 0}/${st.total}`)}
      ${metric("Số câu trả lời khác nhau", st.distinct)}
      ${metric("Lỗi", run.results.filter((r) => !r.ok).length)}
      ${metric("Độ lệch thời gian", lat.n ? ms(lat.max - lat.min) : "—", "max − min")}
    </div>
    ${latencyBlock(lat, "Tổng")}
    ${histo(histogram(run.results.filter((r) => r.ok).map((r) => r.ms)))}
    <p class="small">${Object.entries(st.counts).map(([k, v]) => `<span class="pill">${esc(k)}: ${v}</span>`).join(" ")}</p>
    <div class="row"><button class="ghost" data-export="json">Xuất JSON</button><button class="ghost" data-export="csv">Xuất CSV</button></div>
    ${rawPicker(run, "repeat")}
  </div>`;
}

// ---- runs -----------------------------------------------------------------------------------
function ready() {
  const bad = checkErrors();
  if (bad.length) {
    $("#setupErrors").focus?.();
    return false;
  }
  return true;
}

$("#runOne").addEventListener("click", async () => {
  const msg = $("#oneMsg").value.trim();
  if (!msg) return ($("#oneBusy").textContent = "Gõ một tin nhắn trước đã.");
  if (!ready()) return;
  $("#runOne").disabled = true;
  $("#oneBusy").textContent = "Đang gọi…";
  const r = await classifyOne(msg);
  $("#oneBusy").textContent = "";
  $("#runOne").disabled = false;
  state.lastOne = { kind: "one", provider: provider(), model: model(), simulated: !!r.simulated, setup: structuredClone(state.setup), at: new Date().toISOString(), results: [r] };
  $("#oneOut").innerHTML = oneResult(r);
});

// ---- "So sánh 1 câu hỏi và tất cả": the owner's own measurement ------------------------------
function compareView(run) {
  const side = (k) => run.results.filter((r) => r.side === k);
  const okOf = (k) => side(k).filter((r) => r.ok);
  const med = (k, f) => latencyStats(okOf(k).map(f)).median;
  const tok = (k) => okOf(k).at(-1)?.inputTokens ?? null;
  const errs = (k) => side(k).length - okOf(k).length;
  const diff = (a, b, unit) => (a == null || b == null ? "—" : `${b - a >= 0 ? "+" : ""}${Math.round(b - a)}${unit}${a ? ` (${b - a >= 0 ? "+" : ""}${(((b - a) / a) * 100).toFixed(0)}%)` : ""}`);
  const one = run.firstName;
  const lim = limits(run.longContext);
  const row = (label, a, b, d) => `<tr><th>${label}</th><td>${a}</td><td>${b}</td><td>${d}</td></tr>`;
  const tokCell = (t, cap) => (t == null ? "—" : `${t}<br><span class="muted small">${((t / cap) * 100).toFixed(1)}% của ${cap / 1000}k</span>`);
  return `<div class="result ${run.simulated ? "sim" : ""}">
    <div class="row between wrap"><span>${simTag(run)}</span><span class="muted small"><code>${esc(run.model)}</code> · ${run.rounds} lượt mỗi bên</span></div>
    <p class="small"><strong>Số đo của bạn</strong>, trên máy này, lúc này — không phải số liệu của TypeSafe.
      Tài liệu TypeSafe nói state được đọc một lần và các câu hỏi chạy song song, nên thêm câu hỏi “usually has little effect on response time”. Bảng dưới để bạn tự kiểm.
      ${run.simulated ? "<strong>Đang mô phỏng: thời gian là số ngẫu nhiên, không nói gì về Jev.</strong>" : ""}
      ${run.rounds === 1 ? "Một lượt dao động theo mạng; chọn 3 hoặc 5 lượt cho số chắc hơn." : ""}</p>
    <div class="table-wrap"><table class="compare">
      <thead><tr><th></th><th>Chỉ câu đầu<br><span class="muted small">“${esc(one)}”</span></th><th>Tất cả<br><span class="muted small">${run.count} câu hỏi</span></th><th>Chênh lệch</th></tr></thead>
      <tbody>
        ${row(`Tổng (trung vị)`, ms(med("one", (r) => r.ms)), ms(med("all", (r) => r.ms)), diff(med("one", (r) => r.ms), med("all", (r) => r.ms), " ms"))}
        ${row(`Gọi API (trung vị)`, ms(med("one", (r) => r.upstreamMs)), ms(med("all", (r) => r.upstreamMs)), diff(med("one", (r) => r.upstreamMs), med("all", (r) => r.upstreamMs), " ms"))}
        ${row("Token đầu vào", tokCell(tok("one"), lim.perQuestion), tokCell(tok("all"), lim.perRequest), diff(tok("one"), tok("all"), ""))}
        ${row("Lỗi", errs("one"), errs("all"), "")}
      </tbody></table></div>
    <p class="muted small">Token của “chỉ câu đầu” so với giới hạn state + một câu hỏi; “tất cả” so với giới hạn mỗi lần gọi (${esc(lim.label)}).</p>
    <div class="row"><button class="ghost" data-export="json">Xuất JSON</button></div>
    ${rawPicker(run, "compare")}
  </div>`;
}

$("#runCompare").addEventListener("click", async () => {
  const msg = $("#oneMsg").value.trim();
  if (!msg) return ($("#oneBusy").textContent = "Gõ một tin nhắn trước đã.");
  if (!ready()) return;
  const rounds = +$("#cmpRounds").value || 1;
  const all = structuredClone(state.setup);
  const first = { ...structuredClone(state.setup), questions: [structuredClone(state.setup.questions[0])] };
  const buttons = [$("#runCompare"), $("#runOne")];
  buttons.forEach((b) => (b.disabled = true));
  const results = [];
  // Alternate the order each round, so neither side always goes first (warm connection, caches).
  for (let k = 0; k < rounds; k++) {
    const order = k % 2 ? ["all", "one"] : ["one", "all"];
    for (const side of order) {
      $("#oneBusy").textContent = `Đang đo: lượt ${k + 1}/${rounds} · ${side === "one" ? "chỉ câu đầu" : "tất cả"}…`;
      const r = await classifyOne(msg, side === "one" ? first : all);
      results.push({ ...r, side, round: k + 1, label: `lượt ${k + 1} · ${side === "one" ? "chỉ câu đầu" : "tất cả"}` });
    }
  }
  $("#oneBusy").textContent = "";
  buttons.forEach((b) => (b.disabled = false));
  updateCompareButton();
  state.lastCompare = {
    kind: "compare",
    provider: provider(),
    model: model(),
    simulated: results.some((r) => r.simulated) || simulated(),
    longContext: longCtx(),
    rounds,
    message: msg,
    firstName: state.setup.questions[0].id,
    count: state.setup.questions.length,
    setup: all,
    at: new Date().toISOString(),
    results,
  };
  $("#oneOut").innerHTML = compareView(state.lastCompare);
});
// Comparing needs two questions or more.
function updateCompareButton() {
  const n = qs().length;
  $("#runCompare").disabled = n < 2;
  $("#runCompare").title = n < 2 ? "Cần ít nhất 2 câu hỏi để so sánh" : "";
}

let batchPool = null;
$("#runBatch").addEventListener("click", async () => {
  if (!ready()) return;
  // A CSV with columns named after questions grades several questions; otherwise the lines.
  const items = state.csvBatch ? state.csvBatch.items : messagesFromLines($("#batchMsgs").value);
  if (!items.length) return ($("#batchProgress").textContent = "Chưa có tin nào.");
  const gradeBy = gradeName();
  const parallel = +$("#parallel").value;
  const meta = { kind: "batch", provider: provider(), model: model(), simulated: simulated(), longContext: longCtx(), parallel, gradeBy, csv: state.csvBatch?.file || null, setup: structuredClone(state.setup), at: new Date().toISOString() };
  $("#runBatch").disabled = true;
  $("#stopBatch").hidden = false;
  const t0 = performance.now();
  batchPool = pool(
    items,
    parallel,
    async (m) => {
      // A CSV row may name its own image (column "image"): one added on the page, by file name.
      const img = m.image ? state.images.find((i) => i.name === m.image) : null;
      const r = m.image && !img ? { ok: false, error: `Ảnh “${m.image}” chưa được thêm ở mục Ảnh.`, message: m.text, ms: 0, image: m.image } : await classifyOne(m.text, state.setup, { image: img });
      const expect = m.expect ? { ...m.expect } : m.expected ? { [gradeBy]: m.expected } : {};
      const expected = expect[gradeBy] ?? "";
      return { ...r, expected, expect, got: r.ok ? r.answers?.[gradeBy]?.decision : null };
    },
    (d, n) => ($("#batchProgress").textContent = `${d}/${n}`),
  );
  const results = await batchPool.done;
  const wall = performance.now() - t0;
  $("#runBatch").disabled = false;
  $("#stopBatch").hidden = true;
  state.lastBatch = { ...meta, results, summary: batchSummary(results, wall) };
  state.lastBatch.simulated = results.some((r) => r.simulated) || meta.simulated;
  $("#batchOut").innerHTML = batchView(state.lastBatch);
});
$("#stopBatch").addEventListener("click", () => batchPool?.stop());

let repPool = null;
$("#runRepeat").addEventListener("click", async () => {
  const msg = $("#repMsg").value.trim();
  const n = Math.max(2, Math.min(200, +$("#repN").value || 10));
  if (!msg) return ($("#repProgress").textContent = "Gõ một tin nhắn trước đã.");
  if (!ready()) return;
  const gradeBy = gradeName();
  $("#runRepeat").disabled = true;
  $("#stopRepeat").hidden = false;
  repPool = pool(Array.from({ length: n }, () => msg), +$("#repParallel").value, (m) => classifyOne(m), (d) => ($("#repProgress").textContent = `${d}/${n}`));
  const results = await repPool.done;
  $("#runRepeat").disabled = false;
  $("#stopRepeat").hidden = true;
  state.lastRepeat = {
    kind: "repeat",
    provider: provider(),
    model: model(),
    simulated: results.some((r) => r.simulated) || simulated(),
    longContext: longCtx(),
    message: msg,
    gradeBy,
    setup: structuredClone(state.setup),
    at: new Date().toISOString(),
    results,
    stability: stability(results.filter((r) => r.ok).map((r) => r.answers?.[gradeBy]?.decision)),
  };
  $("#repOut").innerHTML = repeatView(state.lastRepeat);
});
$("#stopRepeat").addEventListener("click", () => repPool?.stop());

// ---- export ---------------------------------------------------------------------------------
// JSON exports carry every call's raw request and response (never a key: the server leaves it out).
function download(name, text, type) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
const csvCell = (v) => {
  const s = String(v ?? "");
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
// The run as exported. Images: their names and sizes always; their data (and the raw bodies with
// base64 in full) only when "Kèm ảnh khi chép / xuất" is ticked.
function withImageData(run) {
  const out = structuredClone(run);
  const sent = [...new Set(out.results.flatMap((r) => r.raw?.imagesSent || []))];
  if (!sent.length) return out;
  const meta = (ph) => {
    const i = state.images.find((x) => x.ph === ph);
    return i ? { placeholder: ph, name: i.name, format: i.format, width: i.width, height: i.height, bytes: i.size } : { placeholder: ph, removed: true };
  };
  out.images = sent.map(meta);
  out.imagesIncluded = withImages();
  if (!withImages()) {
    out.imagesNote = "Dữ liệu base64 của ảnh đã rút gọn trong raw. Xuất lại với “Kèm ảnh khi chép / xuất” để có đủ.";
    return out;
  }
  const by = imagesByPh();
  for (const r of out.results) {
    const m = r.raw?.request?.markers;
    if (!m) continue;
    r.raw.request.body = expandBody(r.raw.request.body, m, by);
    if (r.raw.response?.body) r.raw.response.body = expandBody(r.raw.response.body, m, by);
  }
  out.images = out.images.map((x) => (x.removed ? x : { ...x, data_base64: by[x.placeholder].data_base64 }));
  return out;
}
function exportRun(run, kind) {
  const stamp = run.at.replace(/[:.]/g, "-");
  const tag = run.simulated ? "mo-phong" : "that";
  if (kind === "json") return download(`jev-run-${run.kind || "run"}-${tag}-${stamp}.json`, JSON.stringify(withImageData(run), null, 2), "application/json");
  const ids = run.setup.questions.map((q) => q.id);
  const head = ["#", "simulated", "message", "image", "expected", ...ids.flatMap((id) => [`${id}`, `${id}_confidence`]), "total_ms", "api_ms", "input_tokens", "usd", "error"];
  const lines = run.results.map((r, i) => [
    i + 1,
    run.simulated ? "yes" : "no",
    r.message,
    r.image ?? "",
    r.expected ?? "",
    ...ids.flatMap((id) => [r.answers?.[id]?.decision ?? "", r.answers?.[id]?.confidence ?? ""]),
    Math.round(r.ms),
    r.upstreamMs == null ? "" : Math.round(r.upstreamMs),
    r.inputTokens ?? "",
    r.usd ?? "",
    r.error ?? "",
  ]);
  download(`jev-run-${run.kind || "run"}-${tag}-${stamp}.csv`, "﻿" + [head, ...lines].map((l) => l.map(csvCell).join(",")).join("\n"), "text/csv");
}
$("#oneOut").addEventListener("click", (e) => {
  if (!e.target.dataset.export) return;
  exportRun($("#oneOut .compare") ? state.lastCompare : state.lastOne, e.target.dataset.export);
});
$("#batchOut").addEventListener("click", (e) => {
  if (e.target.dataset.export) exportRun(state.lastBatch, e.target.dataset.export);
  const raw = e.target.closest("[data-raw-of]");
  if (raw) showRaw("batch", +raw.dataset.rawOf, true);
});
$("#repOut").addEventListener("click", (e) => e.target.dataset.export && exportRun(state.lastRepeat, e.target.dataset.export));

// ---- batch input ----------------------------------------------------------------------------
$("#loadSamples").addEventListener("click", () => {
  dropCsv();
  $("#batchMsgs").value = state.samples.map((s) => (s.expected ? `${s.text}\t${s.expected}` : s.text)).join("\n");
});
function dropCsv(why) {
  if (!state.csvBatch) return;
  state.csvBatch = null;
  $("#csvNote").textContent = why || "";
  $("#csvNote").hidden = !why;
}
$("#batchMsgs").addEventListener("input", () => dropCsv("Đã sửa danh sách tay: chấm theo câu hỏi đang chọn ở “Chấm theo câu hỏi”, không theo các cột CSV nữa."));
$("#csv").addEventListener("change", async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const keys = qs().map((q) => q.id);
  const rows = messagesFromCsv(await f.text(), keys);
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r.expect || {})))];
  const g = gradeName();
  $("#batchMsgs").value = rows.map((r) => {
    const exp = r.expect?.[g] ?? r.expected;
    return exp ? `${r.text}\t${exp}` : r.text;
  }).join("\n");
  const withImg = rows.filter((r) => r.image);
  const missing = [...new Set(withImg.map((r) => r.image).filter((n) => !state.images.some((i) => i.name === n)))];
  state.csvBatch = cols.length || withImg.length ? { file: f.name, items: rows, cols, hasImages: withImg.length > 0 } : null;
  $("#csvNote").textContent =
    (cols.length ? `Đã nạp ${rows.length} tin từ ${f.name} · chấm ${cols.length} câu hỏi theo cột: ${cols.join(", ")}. Ô trên chỉ hiện đáp án của “${g}”.` : `Đã nạp ${rows.length} tin từ ${f.name}.`) +
    (withImg.length ? ` ${withImg.length} dòng có ảnh riêng (cột image).` : "") +
    (missing.length ? ` Chưa thêm ở mục Ảnh: ${missing.join(", ")} — các dòng đó sẽ báo lỗi, không gọi.` : "");
  checkErrors();
  $("#csvNote").hidden = false;
  e.target.value = "";
});

// ---- images: add (picker, drag and drop, paste), list, use --------------------------------------
$("#imgTokenNote").textContent = IMAGE_TOKEN_NOTE;
let pasteSeq = 0;
function toBase64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
const b64Size = (n) => Math.ceil(n / 3) * 4;
function freeName(name) {
  if (!state.images.some((i) => i.name === name)) return name;
  const [, base, ext] = /^(.*?)(\.[^.]*)?$/.exec(name);
  for (let k = 2; ; k++) if (!state.images.some((i) => i.name === `${base}-${k}${ext || ""}`)) return `${base}-${k}${ext || ""}`;
}
async function addFiles(files) {
  if (imagesBlocked()) return;
  const errs = [];
  let added = 0;
  for (const f of files) {
    const buf = new Uint8Array(await f.arrayBuffer());
    const info = imageInfo(buf);
    const ext = info.format === "jpeg" ? "jpg" : info.format || "png";
    const name = freeName(f.name && !/^image\.(png|jpe?g)$/i.test(f.name) ? f.name : `anh-dan-${++pasteSeq}.${ext}`);
    const why = imageProblem(info, buf.length);
    if (why) {
      errs.push(`${name}: ${why}`);
      continue;
    }
    const total = state.images.reduce((s, i) => s + b64Size(i.size), 0) + b64Size(buf.length);
    if (total > IMAGE_LIMITS.maxBodyBytes) {
      errs.push(`${name}: thêm ảnh này thì các ảnh cộng lại (sau khi mã hoá base64) quá 32 MiB, cỡ tối đa của một yêu cầu.`);
      continue;
    }
    state.images.push({
      ph: newPlaceholder(),
      name,
      size: buf.length,
      format: info.format,
      width: info.width,
      height: info.height,
      b64: toBase64(buf),
      url: URL.createObjectURL(new Blob([buf], { type: `image/${info.format}` })),
      // The first image goes with the message straight away; the owner can untick it.
      attach: !state.images.length,
    });
    added++;
  }
  $("#imgErr").textContent = errs.length ? `Không thêm được: ${errs.join(" · ")}` : "";
  $("#imgErr").hidden = !errs.length;
  if (added) renderImages();
  checkErrors();
}
function renderImages() {
  const list = state.images;
  const free = state.setup.stateMode === "free";
  $("#imgCount").textContent = list.length ? `(${list.length} · ${kb(list.reduce((s, i) => s + i.size, 0))})` : "";
  $("#imgList").innerHTML = list
    .map(
      (im, i) => `<li class="img-card" data-img="${i}">
      <img src="${im.url}" alt="${esc(im.name)}" />
      <span class="img-name">${esc(im.name)}</span>
      <span class="img-meta">${im.format.toUpperCase()} · ${im.width}×${im.height} px · ${kb(im.size)}</span>
      <code class="img-ph" title="Mã ảnh (placeholder)">${im.ph}</code>
      <div class="img-actions">
        <label class="check small"><input type="checkbox" data-attach="${i}" ${im.attach ? "checked" : ""} /> <span>Kèm tin nhắn</span></label>
        ${free ? `<button type="button" class="ghost small" data-insert="${i}">Chèn mã vào state</button>` : ""}
        <button type="button" class="ghost small" data-copyph="${i}">Chép mã</button>
        <button type="button" class="ghost small danger" data-rmimg="${i}" aria-label="Bỏ ảnh ${esc(im.name)}">Bỏ</button>
        <span class="img-use small" data-use="${i}" role="status"></span>
      </div></li>`,
    )
    .join("");
  updateImageUse();
}
// Each image says whether the next call sends it, and why.
function updateImageUse() {
  const m = requestMedia();
  const free = state.setup.stateMode === "free";
  const text = JSON.stringify([free ? state.setup.stateText : "", state.setup.questions]);
  document.querySelectorAll("[data-use]").forEach((el) => {
    const im = state.images[+el.dataset.use];
    if (!im) return;
    const blocked = imagesBlocked();
    const on = m.used.includes(im) && !blocked;
    el.textContent = blocked && m.used.includes(im)
      ? `Không gửi được qua ${pInfo().label}`
      : !on
      ? im.attach && free ? `Chưa gửi: state chưa có ${IMAGE_TOKEN}` : "Chưa dùng: không gửi"
      : m.attached.includes(im.ph) ? "Gửi kèm tin nhắn" : text.includes(im.ph) ? "Gửi: mã có trong state hoặc câu hỏi" : "Gửi";
    el.classList.toggle("on", on);
    el.classList.toggle("muted", !on);
    el.closest(".img-card").classList.toggle("unused", !on);
  });
}
function showImageLock() {
  const why = imagesBlocked();
  $("#imgDrop").classList.toggle("is-locked", !!why);
  $("#imgDrop").setAttribute("aria-disabled", String(!!why));
  $("#imgPick").disabled = !!why;
  $("#imgPickLabel").classList.toggle("is-locked", !!why);
  $("#imgDisabled").textContent = why ? `Không thêm ảnh được: ${why}` : "";
  $("#imgDisabled").hidden = !why;
}
$("#imgPick").addEventListener("change", (e) => {
  addFiles([...e.target.files]);
  e.target.value = "";
});
const drop = $("#imgDrop");
drop.addEventListener("click", (e) => e.target === drop || e.target.tagName === "P" ? $("#imgPick").click() : null);
drop.addEventListener("keydown", (e) => {
  if (e.target === drop && (e.key === "Enter" || e.key === " ")) {
    e.preventDefault();
    $("#imgPick").click();
  }
});
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
drop.addEventListener("dragenter", (e) => hasFiles(e) && !imagesBlocked() && drop.classList.add("is-over"));
drop.addEventListener("dragover", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = imagesBlocked() ? "none" : "copy";
  if (!imagesBlocked()) drop.classList.add("is-over");
});
drop.addEventListener("dragleave", (e) => !drop.contains(e.relatedTarget) && drop.classList.remove("is-over"));
drop.addEventListener("drop", (e) => {
  e.preventDefault();
  drop.classList.remove("is-over");
  addFiles([...e.dataTransfer.files]);
});
// A file dropped anywhere else must not replace the page.
for (const t of ["dragover", "drop"]) document.addEventListener(t, (e) => hasFiles(e) && !drop.contains(e.target) && e.preventDefault());
// Pasting an image anywhere on the page adds it (text fields have no use for image data).
document.addEventListener("paste", (e) => {
  const files = [...(e.clipboardData?.files || [])].filter((f) => /^image\//.test(f.type));
  if (!files.length) return;
  e.preventDefault();
  addFiles(files);
});
// Where the cursor was in the free state, for "Chèn mã vào state".
let stateCaret = null;
for (const t of ["keyup", "click", "select", "input", "blur"]) $("#stateText").addEventListener(t, (e) => (stateCaret = [e.target.selectionStart, e.target.selectionEnd]));
$("#imgList").addEventListener("change", (e) => {
  const i = e.target.dataset.attach;
  if (i == null) return;
  state.images[+i].attach = e.target.checked;
  checkErrors();
});
$("#imgList").addEventListener("click", async (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  const d = b.dataset;
  if (d.insert != null) {
    const ta = $("#stateText");
    const ph = state.images[+d.insert].ph;
    const [a, z] = stateCaret || [ta.value.length, ta.value.length];
    // Inside a JSON string: the bare code. Outside: as a string of its own.
    const quotes = (ta.value.slice(0, a).match(/(?<!\\)"/g) || []).length;
    const piece = quotes % 2 ? ph : `"${ph}"`;
    ta.value = ta.value.slice(0, a) + piece + ta.value.slice(z);
    ta.focus();
    ta.setSelectionRange(a + piece.length, a + piece.length);
    stateCaret = [a + piece.length, a + piece.length];
    checkErrors();
  } else if (d.copyph != null) {
    const ok = await copyText(state.images[+d.copyph].ph, b);
    const out = b.parentElement.querySelector("[data-use]");
    out.textContent = ok ? "Đã chép mã." : "Trình duyệt không cho chép.";
    setTimeout(updateImageUse, 2500);
  } else if (d.rmimg != null) {
    const im = state.images[+d.rmimg];
    const inText = JSON.stringify([state.setup.stateText, state.setup.questions]).includes(im.ph);
    if (inText && !confirm(`Mã của “${im.name}” đang nằm trong state hoặc câu hỏi. Bỏ ảnh thì chỗ đó chỉ còn là chữ. Vẫn bỏ?`)) return;
    state.images.splice(+d.rmimg, 1);
    renderImages();
    checkErrors();
    ($("#imgList [data-rmimg]") || $("#imgPickLabel")).focus?.();
  }
});

// ---- tabs, presets, connection ----------------------------------------------------------------
document.querySelectorAll("[data-tab]").forEach((b) =>
  b.addEventListener("click", () => {
    document.querySelectorAll("[data-tab]").forEach((x) => x.setAttribute("aria-selected", String(x === b)));
    document.querySelectorAll("[data-pane]").forEach((p) => (p.hidden = p.dataset.pane !== b.dataset.tab));
  }),
);
$("#preset").addEventListener("change", (e) => e.target.value !== "" && usePreset(+e.target.value));
$("#savePreset").addEventListener("click", () => {
  const cur = state.presets[$("#preset").value];
  $("#presetName").value = cur?.own ? cur.name : "";
  $("#nameDlg").showModal();
});
$("#nameDlg").addEventListener("close", async () => {
  if ($("#nameDlg").returnValue !== "ok" || checkErrors().length) return;
  const name = $("#presetName").value.trim();
  const samples = messagesFromLines($("#batchMsgs").value);
  try {
    await write("/api/presets", { method: "POST", body: JSON.stringify({ name, setup: state.setup, samples }) }, "lưu được preset");
    await loadPresets(name);
    if (!state.presets.some((p) => p.name === name && p.own)) throw new Error("Không lưu được preset: máy chủ báo đã lưu nhưng danh sách chưa có nó.");
    setupNote(`Đã lưu preset “${name}”.`, false);
  } catch (e) {
    setupNote(e.message, true);
  }
});
function setupNote(text, isError) {
  const el = $("#setupErrors");
  el.textContent = text;
  el.className = isError ? "error small" : "ok-msg small";
  el.hidden = !text;
}
$("#deletePreset").addEventListener("click", async () => {
  const p = state.presets[$("#preset").value];
  if (!p?.own || !confirm(`Xoá preset “${p.name}”?`)) return;
  try {
    await write(`/api/presets?name=${encodeURIComponent(p.name)}`, { method: "DELETE" }, "xoá được preset");
    await loadPresets();
    if (state.presets.some((x) => x.name === p.name && x.own)) throw new Error("Không xoá được preset: nó vẫn còn trong danh sách.");
    setupNote(`Đã xoá preset “${p.name}”.`, false);
  } catch (e) {
    setupNote(e.message, true);
  }
});
$("#provider").addEventListener("change", () => (fillModels(), showKey()));
$("#model").addEventListener("change", checkErrors);
$("#openKeys").addEventListener("click", openKeys);
$("#simEnterKey").addEventListener("click", openKeys);
$("#keyRows").addEventListener("submit", (e) => (e.preventDefault(), changeKey(e.target, false)));
$("#keyRows").addEventListener("click", (e) => e.target.closest("[data-del]") && changeKey(e.target.closest("form"), true));

await loadStatus();
await loadPresets("Phân loại tin khách");
// A key added to .env is picked up without a restart.
setInterval(() => loadStatus().catch(() => {}), 15000);
