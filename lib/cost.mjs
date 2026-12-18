// Price of a call, from the input tokens the API reports. Output tokens are free.
// Source: https://docs.typesafe.ai/models (checked 18 Dec 2026). Prices in USD per million input tokens.
export const PRICES = {
  "jev-1.13.0": 0.042,
  "jev-1.14.0": 0.042,
  // Introductory rate: $0.021 through 31 Dec 2026 (UTC), then $0.042.
  "jev-1.16.0": { until: "2027-01-01T00:00:00Z", intro: 0.021, after: 0.042 },
};
// The US-only endpoint costs 1.1x the model rate.
export const US_FACTOR = 1.1;

// USD per million input tokens for a model id on a date. Unknown model: null (no guess).
export function pricePerMillion(model, at = new Date()) {
  const id = String(model || "").replace(/^typesafe(-ai)?\//, "");
  const key =
    id === "jev-latest" || id === "jev"
      ? null
      : Object.keys(PRICES).find((k) => k === id || k.startsWith(id + "."));
  const p = key ? PRICES[key] : null;
  if (p == null) return null;
  if (typeof p === "number") return p;
  return new Date(at) < new Date(p.until) ? p.intro : p.after;
}

// Cost in USD of one call. `reported`: a cost the provider returned itself (OpenRouter does),
// which wins over our own sum.
export function callCost({ model, inputTokens, reported, us = false, at }) {
  if (typeof reported === "number" && Number.isFinite(reported))
    return { usd: reported, source: "provider" };
  const per = pricePerMillion(model, at);
  if (per == null || !Number.isFinite(inputTokens)) return { usd: null, source: "unknown" };
  return {
    usd: (inputTokens / 1e6) * per * (us ? US_FACTOR : 1),
    source: "price-table",
  };
}

// "$0.0000021" style: enough digits to see a single call's cost.
export function formatUsd(usd) {
  if (usd == null || !Number.isFinite(usd)) return "—";
  if (usd === 0) return "$0";
  if (usd >= 0.01) return "$" + usd.toFixed(4);
  return "$" + usd.toPrecision(3);
}
