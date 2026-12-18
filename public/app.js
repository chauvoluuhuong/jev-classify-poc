// The page: edits the setup, calls the local server (/api/classify) and shows the numbers.
// No API key ever reaches this page.
import { batchSummary, latencyStats, histogram, stability, sameLabel } from "/lib/stats.mjs";
import { formatUsd } from "/lib/cost.mjs";
import { checkSetup, messagesFromCsv, messagesFromLines } from "/lib/parse.mjs";
import { makeWrite, serverState } from "/lib/client.mjs";

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const ms = (v) => (v == null || !Number.isFinite(v) ? "—" : `${Math.round(v)} ms`);
const pct = (v) => (v == null || !Number.isFinite(v) ? "—" : `${(v * 100).toFixed(1)}%`);

const state = {
  status: null,
  presets: [],
  setup: { context: "", questions: [] },
  samples: [],
  lastBatch: null,
  lastRepeat: null,
};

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
const PAGE_API = 3;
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

// One call, timed here (the "Tổng" number).
async function classifyOne(message) {
  const t0 = performance.now();
  let r;
  try {
    r = await api("/api/classify", { method: "POST", body: JSON.stringify({ provider: provider(), model: model(), setup: state.setup, message }) });
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  return { ...r, ms: performance.now() - t0, message };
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
  state.setup = structuredClone(p.setup);
  state.samples = p.samples || [];
  $("#context").value = state.setup.context || "";
  $("#deletePreset").hidden = !p.own;
  renderQuestions();
  $("#batchMsgs").value = state.samples.map((s) => (s.expected ? `${s.text}\t${s.expected}` : s.text)).join("\n");
}

// ---- the requirements editor ----------------------------------------------------------------
const TYPE_NAME = { choice: "Chọn một", yesno: "Có / không", score: "Thang điểm" };
function newQuestion(type) {
  const n = state.setup.questions.length + 1;
  if (type === "choice") return { id: `cau_${n}`, type, instructions: "", options: [{ name: "", description: "" }, { name: "", description: "" }] };
  if (type === "yesno") return { id: `cau_${n}`, type, instructions: "", yes: "", no: "" };
  return { id: `cau_${n}`, type, instructions: "", levels: ["", "", ""] };
}
function renderQuestions() {
  const box = $("#questions");
  box.innerHTML = state.setup.questions
    .map((q, qi) => {
      const head = `<div class="q-head row">
        <span class="tag">${TYPE_NAME[q.type]}</span>
        <label>Mã <input data-q="${qi}" data-k="id" value="${esc(q.id)}" size="12" spellcheck="false" /></label>
        <span class="grow"></span>
        <button class="ghost small" data-up="${qi}" ${qi ? "" : "disabled"} aria-label="Lên">↑</button>
        <button class="ghost small danger" data-del="${qi}">Bỏ</button>
      </div>
      <label class="field-label">Câu hỏi / chỉ dẫn</label>
      <textarea rows="2" data-q="${qi}" data-k="instructions">${esc(q.instructions)}</textarea>`;
      let body = "";
      if (q.type === "choice")
        body =
          `<table class="opts"><thead><tr><th>Lựa chọn</th><th>Mô tả (không bắt buộc)</th><th></th></tr></thead><tbody>` +
          q.options
            .map(
              (o, oi) => `<tr>
              <td><input data-q="${qi}" data-o="${oi}" data-k="name" value="${esc(o.name)}" /></td>
              <td><input data-q="${qi}" data-o="${oi}" data-k="description" value="${esc(o.description)}" /></td>
              <td><button class="ghost small" data-delopt="${qi}:${oi}" aria-label="Bỏ lựa chọn">×</button></td></tr>`,
            )
            .join("") +
          `</tbody></table><button class="ghost small" data-addopt="${qi}">+ Lựa chọn</button>`;
      if (q.type === "yesno")
        body = `<div class="two">
          <label>“Có” nghĩa là <input data-q="${qi}" data-k="yes" value="${esc(q.yes)}" /></label>
          <label>“Không” nghĩa là <input data-q="${qi}" data-k="no" value="${esc(q.no)}" /></label></div>`;
      if (q.type === "score")
        body =
          `<p class="muted small">Các mức từ thấp tới cao (1 đến 10 mức). Điểm trả về là mức kỳ vọng, đếm từ 0.</p><ol class="levels" start="0">` +
          q.levels.map((l, li) => `<li><input data-q="${qi}" data-l="${li}" value="${esc(l)}" /> <button class="ghost small" data-dellvl="${qi}:${li}" aria-label="Bỏ mức">×</button></li>`).join("") +
          `</ol><button class="ghost small" data-addlvl="${qi}">+ Mức</button>`;
      return `<div class="question">${head}${body}</div>`;
    })
    .join("");
  checkErrors();
  fillGradeBy();
}
function checkErrors() {
  state.setup.context = $("#context").value;
  const bad = checkSetup(state.setup);
  setupNote(bad.join(" "), true);
  return bad;
}
function fillGradeBy() {
  const g = $("#gradeBy");
  const prev = g.value;
  g.innerHTML = state.setup.questions.map((q) => `<option>${esc(q.id)}</option>`).join("");
  if ([...g.options].some((o) => o.value === prev)) g.value = prev;
}

$("#questions").addEventListener("input", (e) => {
  const t = e.target;
  const q = state.setup.questions[t.dataset.q];
  if (!q) return;
  if (t.dataset.o != null) q.options[t.dataset.o][t.dataset.k] = t.value;
  else if (t.dataset.l != null) q.levels[t.dataset.l] = t.value;
  else q[t.dataset.k] = t.value;
  checkErrors();
  if (t.dataset.k === "id") fillGradeBy();
});
$("#questions").addEventListener("click", (e) => {
  const d = e.target.dataset;
  const qs = state.setup.questions;
  if (d.del != null) qs.splice(+d.del, 1);
  else if (d.up != null) [qs[d.up - 1], qs[d.up]] = [qs[d.up], qs[d.up - 1]];
  else if (d.addopt != null) qs[d.addopt].options.push({ name: "", description: "" });
  else if (d.delopt) {
    const [q, o] = d.delopt.split(":");
    qs[q].options.splice(+o, 1);
  } else if (d.addlvl != null) qs[d.addlvl].levels.length < 10 && qs[d.addlvl].levels.push("");
  else if (d.dellvl) {
    const [q, l] = d.dellvl.split(":");
    qs[q].levels.splice(+l, 1);
  } else return;
  renderQuestions();
});
document.querySelectorAll("[data-add]").forEach((b) =>
  b.addEventListener("click", () => {
    state.setup.questions.push(newQuestion(b.dataset.add));
    renderQuestions();
  }),
);
$("#context").addEventListener("input", checkErrors);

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

function oneResult(r) {
  if (!r.ok) return `<div class="result error-box"><strong>Lỗi</strong> ${esc(r.error)} ${metric("Tổng", ms(r.ms))}</div>`;
  const answers = Object.entries(r.answers || {})
    .map(([id, a]) => {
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
  return `<div class="result ${r.simulated ? "sim" : ""}">
    <div class="row between"><span>${simTag(r)}</span><span class="muted small">model trả lời: <code>${esc(r.model)}</code></span></div>
    <div class="metrics">
      ${metric("Tổng (đo trên máy này)", ms(r.ms), "trình duyệt → máy chủ cục bộ → API → về")}
      ${metric("Gọi API", ms(r.upstreamMs), "máy chủ cục bộ chờ API, gồm mạng")}
      ${metric("Thời gian phía API", r.serverTiming ? esc(r.serverTiming) : "không có", "API không báo")}
      ${metric("Token đầu vào", r.inputTokens ?? "—")}
      ${metric("Chi phí", r.simulated ? "—" : formatUsd(r.usd), costHint(r))}
    </div>
    ${answers}</div>`;
}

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
  return `<table class="confusion"><caption>Bảng nhầm lẫn (hàng: mong đợi, cột: mô hình trả)</caption>
    <thead><tr><th></th>${acc.labels.map((l) => `<th>${esc(l)}</th>`).join("")}</tr></thead><tbody>
    ${acc.labels
      .map((e) => `<tr><th>${esc(e)}</th>${acc.labels.map((g) => `<td class="${e === g ? "diag" : acc.cells[e][g] ? "off" : ""}">${acc.cells[e][g] || ""}</td>`).join("")}</tr>`)
      .join("")}</tbody></table>`;
}

function batchView(run) {
  const s = run.summary;
  const rows = run.results
    .map((r, i) => {
      const a = r.ok ? r.answers?.[run.gradeBy] : null;
      const ok = r.expected ? (a && sameLabel(r.expected, a.decision) ? "✓" : "✗") : "";
      return `<tr class="${ok === "✗" || !r.ok ? "bad" : ""}"><td>${i + 1}</td><td>${esc(r.message)}</td><td>${esc(r.expected)}</td>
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
    ${confusion(s.accuracy)}
    <div class="row"><button class="ghost" data-export="json">Xuất JSON</button><button class="ghost" data-export="csv">Xuất CSV</button></div>
    <div class="table-wrap"><table class="results"><thead><tr><th>#</th><th>Tin</th><th>Mong đợi</th><th>Mô hình</th><th>Tin cậy</th><th>Tổng</th><th>API</th><th>Token</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
  </div>`;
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
  if (!msg || !ready()) return;
  $("#runOne").disabled = true;
  $("#oneBusy").textContent = "Đang gọi…";
  const r = await classifyOne(msg);
  $("#oneBusy").textContent = "";
  $("#runOne").disabled = false;
  $("#oneOut").innerHTML = oneResult(r);
});

let batchPool = null;
$("#runBatch").addEventListener("click", async () => {
  if (!ready()) return;
  const items = messagesFromLines($("#batchMsgs").value);
  if (!items.length) return ($("#batchProgress").textContent = "Chưa có tin nào.");
  const gradeBy = $("#gradeBy").value || state.setup.questions[0].id;
  const parallel = +$("#parallel").value;
  const meta = { provider: provider(), model: model(), simulated: simulated(), parallel, gradeBy, setup: structuredClone(state.setup), at: new Date().toISOString() };
  $("#runBatch").disabled = true;
  $("#stopBatch").hidden = false;
  const t0 = performance.now();
  batchPool = pool(
    items,
    parallel,
    async (m) => {
      const r = await classifyOne(m.text);
      return { ...r, expected: m.expected, got: r.ok ? r.answers?.[gradeBy]?.decision : null };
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
  if (!msg || !ready()) return;
  const gradeBy = $("#gradeBy").value || state.setup.questions[0].id;
  $("#runRepeat").disabled = true;
  $("#stopRepeat").hidden = false;
  repPool = pool(Array.from({ length: n }, () => msg), +$("#repParallel").value, (m) => classifyOne(m), (d) => ($("#repProgress").textContent = `${d}/${n}`));
  const results = await repPool.done;
  $("#runRepeat").disabled = false;
  $("#stopRepeat").hidden = true;
  state.lastRepeat = {
    provider: provider(),
    model: model(),
    simulated: results.some((r) => r.simulated) || simulated(),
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
function exportRun(run, kind) {
  const stamp = run.at.replace(/[:.]/g, "-");
  const tag = run.simulated ? "mo-phong" : "that";
  if (kind === "json") return download(`jev-run-${tag}-${stamp}.json`, JSON.stringify(run, null, 2), "application/json");
  const ids = run.setup.questions.map((q) => q.id);
  const head = ["#", "simulated", "message", "expected", ...ids.flatMap((id) => [`${id}`, `${id}_confidence`]), "total_ms", "api_ms", "input_tokens", "usd", "error"];
  const lines = run.results.map((r, i) => [
    i + 1,
    run.simulated ? "yes" : "no",
    r.message,
    r.expected ?? "",
    ...ids.flatMap((id) => [r.answers?.[id]?.decision ?? "", r.answers?.[id]?.confidence ?? ""]),
    Math.round(r.ms),
    r.upstreamMs == null ? "" : Math.round(r.upstreamMs),
    r.inputTokens ?? "",
    r.usd ?? "",
    r.error ?? "",
  ]);
  download(`jev-run-${tag}-${stamp}.csv`, "﻿" + [head, ...lines].map((l) => l.map(csvCell).join(",")).join("\n"), "text/csv");
}
$("#batchOut").addEventListener("click", (e) => e.target.dataset.export && exportRun(state.lastBatch, e.target.dataset.export));
$("#repOut").addEventListener("click", (e) => e.target.dataset.export && exportRun(state.lastRepeat, e.target.dataset.export));

// ---- batch input ----------------------------------------------------------------------------
$("#loadSamples").addEventListener("click", () => {
  $("#batchMsgs").value = state.samples.map((s) => (s.expected ? `${s.text}\t${s.expected}` : s.text)).join("\n");
});
$("#csv").addEventListener("change", async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const rows = messagesFromCsv(await f.text());
  $("#batchMsgs").value = rows.map((r) => (r.expected ? `${r.text}\t${r.expected}` : r.text)).join("\n");
  $("#batchProgress").textContent = `Đã nạp ${rows.length} tin từ ${f.name}`;
  e.target.value = "";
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
$("#openKeys").addEventListener("click", openKeys);
$("#simEnterKey").addEventListener("click", openKeys);
$("#keyRows").addEventListener("submit", (e) => (e.preventDefault(), changeKey(e.target, false)));
$("#keyRows").addEventListener("click", (e) => e.target.closest("[data-del]") && changeKey(e.target.closest("form"), true));

await loadStatus();
await loadPresets("Phân loại tin khách");
// A key added to .env is picked up without a restart.
setInterval(() => loadStatus().catch(() => {}), 15000);
