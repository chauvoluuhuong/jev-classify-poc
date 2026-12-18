// Named setups (context, requirements, sample messages) kept in local JSON files.
// data/presets.json ships with the repo; the owner's own saves go to data/my-presets.json
// (gitignored), and a saved preset with the same name replaces the shipped one on load.
import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { checkSetup } from "./parse.mjs";

const NAME = /^.{1,80}$/u;

export function validPreset(p) {
  if (!p || typeof p !== "object") return "Preset không hợp lệ.";
  if (!NAME.test(String(p.name ?? "").trim())) return "Tên preset cần 1 đến 80 ký tự.";
  const bad = checkSetup(p.setup || {});
  if (bad.length) return bad[0];
  if (p.samples != null && !Array.isArray(p.samples)) return "samples phải là danh sách.";
  return "";
}

async function readList(file) {
  try {
    const d = JSON.parse(await readFile(file, "utf8"));
    return Array.isArray(d.presets) ? d.presets : [];
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw new Error(`Không đọc được ${file}: ${e.message}`);
  }
}

// All presets: shipped first, then the owner's, a saved one replacing a shipped one of the same name.
export async function loadPresets({ shipped, mine }) {
  const own = (await readList(mine)).map((p) => ({ ...p, own: true }));
  const base = (await readList(shipped)).filter((p) => !own.some((o) => o.name === p.name));
  return [...base, ...own];
}

// Save (or replace) one of the owner's presets. Written to a temp file first, then renamed.
export async function savePreset(file, preset) {
  const bad = validPreset(preset);
  if (bad) throw new Error(bad);
  const list = await readList(file);
  const p = {
    name: String(preset.name).trim(),
    setup: preset.setup,
    samples: preset.samples || [],
    saved: new Date().toISOString(),
  };
  const next = [...list.filter((x) => x.name !== p.name), p];
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file + ".tmp", JSON.stringify({ presets: next }, null, 2) + "\n");
  await rename(file + ".tmp", file);
  return p;
}

export async function deletePreset(file, name) {
  const list = await readList(file);
  const next = list.filter((x) => x.name !== name);
  if (next.length === list.length) return false;
  await writeFile(file + ".tmp", JSON.stringify({ presets: next }, null, 2) + "\n");
  await rename(file + ".tmp", file);
  return true;
}
