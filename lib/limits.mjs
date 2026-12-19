// Jev's context limits, from https://docs.typesafe.ai/models (checked 19 Dec 2026): "64k" per
// request (state + every question) and "32k" per question (state + one question) by default; with
// the header TypeSafe-Danger-Zone-Long-Context: true, both are "262k". The docs give them as "k";
// they are taken here as thousands, which errs on the safe side. The page loads this file.
export const LONG_CONTEXT_HEADER = "TypeSafe-Danger-Zone-Long-Context";

export function limits(longContext) {
  return longContext
    ? { perRequest: 262_000, perQuestion: 262_000, label: "262k mỗi lần gọi · 262k mỗi state + một câu hỏi" }
    : { perRequest: 64_000, perQuestion: 32_000, label: "64k mỗi lần gọi · 32k mỗi state + một câu hỏi" };
}

// "1 234 / 64k (1.9%)"
export function tokensAgainst(tokens, limit) {
  if (!Number.isFinite(tokens)) return null;
  return { tokens, limit, share: tokens / limit, over: tokens > limit };
}
