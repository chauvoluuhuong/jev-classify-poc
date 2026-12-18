// Reads KEY=value lines from .env (no dependency). Values are returned, never printed.
import { readFileSync } from "node:fs";

export function parseEnv(text) {
  const out = {};
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, "");
    out[m[1]] = v;
  }
  return out;
}

// The keys this app uses, from .env first, then the environment. Empty values count as missing.
export function readKeys(file) {
  let fromFile = {};
  try {
    fromFile = parseEnv(readFileSync(file, "utf8"));
  } catch {}
  const pick = (k) => (fromFile[k] || process.env[k] || "").trim() || undefined;
  return { TYPESAFE_API_KEY: pick("TYPESAFE_API_KEY"), OPENROUTER_API_KEY: pick("OPENROUTER_API_KEY"), AI_GATEWAY_API_KEY: pick("AI_GATEWAY_API_KEY") };
}
