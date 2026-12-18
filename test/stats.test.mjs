import { test } from "node:test";
import assert from "node:assert/strict";
import { percentile, latencyStats, histogram, accuracy, stability, sameLabel, batchSummary } from "../lib/stats.mjs";
import { pricePerMillion, callCost, formatUsd } from "../lib/cost.mjs";

test("percentiles interpolate; empty and single values are handled", () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([7], 95), 7);
  assert.equal(percentile([1, 2, 3, 4], 50), 2.5);
  assert.equal(percentile([10, 20, 30, 40, 50], 95), 48);
  assert.equal(percentile([5, NaN, 1, null, 3], 50), 3);
});

test("latency stats: min, median, p95, max, mean", () => {
  const s = latencyStats([100, 300, 200, 400, 1000]);
  assert.deepEqual(
    { min: s.min, median: s.median, max: s.max, n: s.n, mean: s.mean },
    { min: 100, median: 300, max: 1000, n: 5, mean: 400 },
  );
  assert.ok(s.p95 > 400 && s.p95 <= 1000);
  assert.equal(latencyStats([]).median, null);
});

test("histogram buckets cover every value once", () => {
  const h = histogram([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 5);
  assert.equal(h.length, 5);
  assert.equal(h.reduce((s, b) => s + b.count, 0), 10);
  assert.deepEqual(histogram([5, 5, 5]), [{ from: 5, to: 5, count: 3 }]);
  assert.deepEqual(histogram([]), []);
});

test("labels match without case or Vietnamese marks", () => {
  assert.ok(sameLabel("Cần chủ shop", "can chu shop "));
  assert.ok(sameLabel("đúng", "DUNG"));
  assert.ok(!sameLabel("giao dev", "giao designer"));
});

test("accuracy and confusion table; rows without an expected answer are not graded", () => {
  const a = accuracy([
    { expected: "spam", got: "spam" },
    { expected: "giao dev", got: "giao designer" },
    { expected: "giao dev", got: "Giao Dev" },
    { expected: "", got: "spam" },
  ]);
  assert.equal(a.graded, 3);
  assert.equal(a.correct, 2);
  assert.equal(a.accuracy, 2 / 3);
  assert.equal(a.cells["giao dev"]["giao designer"], 1);
  assert.equal(a.cells["giao dev"]["giao dev"], 1);
  assert.equal(accuracy([{ expected: "", got: "x" }]).accuracy, null);
});

test("stability: share of the most common answer", () => {
  const s = stability(["a", "a", "b", "a", null]);
  assert.equal(s.top, "a");
  assert.equal(s.share, 0.75);
  assert.equal(s.distinct, 2);
});

test("batch summary: errors, throughput, tokens, cost", () => {
  const s = batchSummary(
    [
      { ok: true, ms: 100, upstreamMs: 80, inputTokens: 400, usd: 0.0000168, expected: "a", got: "a" },
      { ok: true, ms: 300, upstreamMs: 250, inputTokens: 600, usd: 0.0000252, expected: "a", got: "b" },
      { ok: false, ms: 50, error: "429" },
    ],
    1000,
  );
  assert.equal(s.count, 3);
  assert.equal(s.errors, 1);
  assert.equal(s.perSecond, 2);
  assert.equal(s.inputTokens, 1000);
  assert.ok(Math.abs(s.usd - 0.000042) < 1e-12);
  assert.equal(s.accuracy.accuracy, 0.5);
  assert.equal(s.latency.median, 200);
});

test("cost: price table, the 1.16 introductory rate, the US factor, a provider-reported cost", () => {
  assert.equal(pricePerMillion("jev-1.13.0"), 0.042);
  assert.equal(pricePerMillion("typesafe/jev-1.13"), 0.042);
  assert.equal(pricePerMillion("jev-1.16.0", "2026-12-20T00:00:00Z"), 0.021);
  assert.equal(pricePerMillion("jev-1.16.0", "2027-01-02T00:00:00Z"), 0.042);
  assert.equal(pricePerMillion("jev-latest"), null, "an alias has no price until the API says which model answered");
  assert.equal(pricePerMillion("typesafe-ai/jev-1.14.0"), 0.042);
  assert.equal(pricePerMillion("typesafe-ai/jev"), null, "the gateway's alias has no price either");
  assert.equal(pricePerMillion("something-else"), null);
  assert.ok(Math.abs(callCost({ model: "jev-1.14.0", inputTokens: 1_000_000 }).usd - 0.042) < 1e-12);
  assert.ok(Math.abs(callCost({ model: "jev-1.14.0", inputTokens: 1_000_000, us: true }).usd - 0.0462) < 1e-12);
  assert.deepEqual(callCost({ model: "x", inputTokens: 5, reported: 0.001 }), { usd: 0.001, source: "provider" });
  assert.equal(callCost({ model: "x", inputTokens: 5 }).usd, null);
  assert.equal(formatUsd(0.0000168), "$0.0000168");
  assert.equal(formatUsd(null), "—");
});
