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

// A key is one token: printable ASCII, no spaces or quotes, so it round-trips through .env as-is.
export function validKey(value) {
  const v = String(value ?? "").trim();
  if (!v) return "Khoá trống.";
  if (v.length > 512) return "Khoá quá dài.";
  if (!/^[\x21-\x7e]+$/.test(v) || /["'`\\]/.test(v)) return "Khoá có ký tự lạ (dấu cách, dấu nháy, xuống dòng…).";
  return null;
}

// Sets NAME=value in .env (value null: removes the value, keeps an empty NAME= line). Other lines
// are kept as they are. The file is written whole to a temp file with mode 0600, then renamed.
export async function setEnvValue(file, name, value) {
  const { readFile, writeFile, rename, chmod } = await import("node:fs/promises");
  if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) throw new Error("Tên biến sai.");
  if (value != null) {
    const bad = validKey(value);
    if (bad) throw Object.assign(new Error(bad), { status: 422 });
    value = String(value).trim();
  }
  const text = await readFile(file, "utf8").catch((e) => (e.code === "ENOENT" ? "" : Promise.reject(e)));
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text === "" ? [] : text.replace(/\r?\n$/, "").split(/\r?\n/);
  const re = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`);
  const line = `${name}=${value ?? ""}`;
  let found = false;
  const out = [];
  for (const l of lines) {
    if (!re.test(l)) out.push(l);
    else if (!found) (found = true), out.push(line); // the first one is replaced, any repeat dropped
  }
  if (!found) out.push(line);
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, out.join(nl) + nl, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, file);
  await chmod(file, 0o600);
}

// Where a key comes from: "file" (.env), "env" (the shell's environment) or null.
export function keySource(file, name) {
  let fromFile = {};
  try {
    fromFile = parseEnv(readFileSync(file, "utf8"));
  } catch {}
  return (fromFile[name] || "").trim() ? "file" : (process.env[name] || "").trim() ? "env" : null;
}
