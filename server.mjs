#!/usr/bin/env node
// npm start: runs the local server on http://127.0.0.1:4870 and opens it in the browser.
// Options: --port 4871, --no-open. The API key is read from .env (see .env.example).
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./lib/app.mjs";
import { readKeys } from "./lib/env.mjs";

const root = dirname(fileURLToPath(import.meta.url));
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
let port = Number(arg("--port") || process.env.PORT || 4870);
const keys = () => readKeys(join(root, ".env"));

const server = createServer(createApp({ root, keys, port: () => port }));
server.on("error", (e) => {
  if (e.code === "EADDRINUSE") console.error(`Cổng ${port} đang bận. Chạy: npm start -- --port ${port + 1}`);
  else console.error(e.message);
  process.exit(1);
});
server.listen(port, "127.0.0.1", () => {
  const url = `http://127.0.0.1:${port}`;
  const k = keys();
  console.log(`Jev classify POC: ${url}`);
  console.log(
    Object.values(k).some(Boolean)
      ? "Đã thấy khoá API (không in ra). Nhà cung cấp có khoá cho kết quả thật."
      : "Chưa có khoá nào: trang chạy ở chế độ MÔ PHỎNG. Nhập khoá ngay trên trang, mục Khoá API.",
  );
  if (!process.argv.includes("--no-open")) {
    const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
    const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
    spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  }
});
