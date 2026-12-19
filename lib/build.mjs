// What this server is: the package version, a short hash of its code and page, and when it started.
// The page carries the same build id (put into index.html when the server starts), so a page and a
// server from different versions notice it instead of failing quietly.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// The API this server speaks. Bump it when a route the page needs is added or changed.
export const API = 5;

function files(dir) {
  return readdirSync(dir)
    .flatMap((n) => {
      const p = join(dir, n);
      return statSync(p).isDirectory() ? files(p) : [p];
    })
    .sort();
}

export function computeBuild(root, now = new Date()) {
  const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  const h = createHash("sha256");
  for (const f of [join(root, "server.mjs"), ...files(join(root, "lib")), ...files(join(root, "public"))]) {
    h.update(relative(root, f));
    h.update(readFileSync(f));
  }
  return { api: API, version, id: `${version}+${h.digest("hex").slice(0, 8)}`, started: now.toISOString() };
}

// The page and the shared helpers, read once at start, so the server always serves the page it
// was started with (editing public/ needs a restart, like editing the server).
export function snapshot(root, build) {
  const out = new Map();
  for (const f of files(join(root, "public"))) {
    let data = readFileSync(f);
    if (f.endsWith("index.html")) data = Buffer.from(data.toString("utf8").replace("%%BUILD%%", build.id));
    out.set("/" + relative(join(root, "public"), f).split("\\").join("/"), data);
  }
  for (const name of ["stats.mjs", "cost.mjs", "parse.mjs", "client.mjs", "questions.mjs", "limits.mjs", "media.mjs"]) out.set(`/lib/${name}`, readFileSync(join(root, "lib", name)));
  return out;
}
