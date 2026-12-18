// Numbers for a run: latency spread, accuracy, confusion table, stability of repeated answers.

const num = (v) => typeof v === "number" && Number.isFinite(v);

// Percentile with linear interpolation between the closest ranks (p in 0..100).
export function percentile(values, p) {
  const v = values.filter(num).sort((a, b) => a - b);
  if (!v.length) return null;
  if (v.length === 1) return v[0];
  const rank = (p / 100) * (v.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return v[lo] + (v[hi] - v[lo]) * (rank - lo);
}

export function latencyStats(values) {
  const v = values.filter(num);
  if (!v.length) return { n: 0, min: null, median: null, p95: null, max: null, mean: null };
  return {
    n: v.length,
    min: Math.min(...v),
    median: percentile(v, 50),
    p95: percentile(v, 95),
    max: Math.max(...v),
    mean: v.reduce((a, b) => a + b, 0) / v.length,
  };
}

// Equal-width buckets between min and max: [{from, to, count}].
export function histogram(values, buckets = 10) {
  const v = values.filter(num);
  if (!v.length) return [];
  const min = Math.min(...v);
  const max = Math.max(...v);
  if (min === max) return [{ from: min, to: max, count: v.length }];
  const n = Math.max(1, Math.min(buckets, v.length));
  const w = (max - min) / n;
  const out = Array.from({ length: n }, (_, i) => ({
    from: min + i * w,
    to: i === n - 1 ? max : min + (i + 1) * w,
    count: 0,
  }));
  for (const x of v) out[Math.min(n - 1, Math.floor((x - min) / w))].count++;
  return out;
}

// Labels are compared without case, spaces at the ends or Vietnamese marks ("Cần chủ" = "can chu").
export function sameLabel(a, b) {
  const k = (s) =>
    String(s ?? "")
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D")
      .trim()
      .toLowerCase();
  return k(a) === k(b);
}

// rows: [{expected, got}] (expected empty = not graded). Returns accuracy and a confusion table
// {labels, cells[expected][got]}.
export function accuracy(rows) {
  const graded = rows.filter((r) => r.expected != null && String(r.expected).trim() !== "" && r.got != null);
  const correct = graded.filter((r) => sameLabel(r.expected, r.got)).length;
  const labels = [];
  const add = (l) => {
    if (!labels.some((x) => sameLabel(x, l))) labels.push(String(l).trim());
  };
  for (const r of graded) (add(r.expected), add(r.got));
  const find = (l) => labels.find((x) => sameLabel(x, l));
  const cells = Object.fromEntries(labels.map((e) => [e, Object.fromEntries(labels.map((g) => [g, 0]))]));
  for (const r of graded) cells[find(r.expected)][find(r.got)]++;
  return {
    graded: graded.length,
    correct,
    accuracy: graded.length ? correct / graded.length : null,
    labels,
    cells,
  };
}

// The same message asked N times: how often the most common answer came back.
export function stability(answers) {
  const counts = {};
  for (const a of answers) if (a != null) counts[a] = (counts[a] || 0) + 1;
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  const total = entries.reduce((s, [, c]) => s + c, 0);
  return {
    total,
    distinct: entries.length,
    top: entries[0]?.[0] ?? null,
    share: total ? entries[0][1] / total : null,
    counts,
  };
}

// Summary of a batch: results [{ok, ms, upstreamMs, inputTokens, usd, expected, got}], wallMs.
export function batchSummary(results, wallMs) {
  const ok = results.filter((r) => r.ok);
  const sum = (k) => ok.reduce((s, r) => s + (num(r[k]) ? r[k] : 0), 0);
  return {
    count: results.length,
    errors: results.length - ok.length,
    latency: latencyStats(ok.map((r) => r.ms)),
    upstream: latencyStats(ok.map((r) => r.upstreamMs)),
    histogram: histogram(ok.map((r) => r.ms)),
    perSecond: wallMs > 0 ? (ok.length / wallMs) * 1000 : null,
    wallMs,
    inputTokens: sum("inputTokens"),
    usd: ok.some((r) => num(r.usd)) ? sum("usd") : null,
    accuracy: accuracy(ok.map((r) => ({ expected: r.expected, got: r.got }))),
  };
}
