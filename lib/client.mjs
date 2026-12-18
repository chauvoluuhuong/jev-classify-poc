// Page-side rules that must not fail quietly, kept here so they are tested. The page loads this file.

// A write (key, preset) succeeds only when the server says so; anything else is an error that names
// what failed. 404/405 means the server is older than the page.
export function makeWrite(fetchImpl = (...a) => fetch(...a)) {
  return async function write(path, opts, what) {
    let r;
    try {
      r = await fetchImpl(path, { ...opts, headers: { "Content-Type": "application/json" } });
    } catch (e) {
      throw new Error(`Không ${what}: không kết nối được máy chủ cục bộ (${e.message}). Máy chủ còn chạy không?`);
    }
    const d = await r.json().catch(() => ({}));
    if (r.status === 404 || r.status === 405)
      throw new Error(`Không ${what}: máy chủ không có chức năng này (HTTP ${r.status}). Máy chủ đang chạy bản cũ — tắt và chạy lại npm start.`);
    if (!r.ok || d.ok !== true) throw new Error(`Không ${what}: ${d.error || `HTTP ${r.status}`}`);
    return d;
  };
}

// "ok", "old-server" (it lacks what this page needs, or served the page without stamping it) or
// "old-page" (the server was restarted with newer code while this tab stayed open).
export function serverState(status, pageBuild, pageApi) {
  if (!status?.api || status.api < pageApi || !pageBuild || pageBuild.startsWith("%%")) return "old-server";
  if (status.build !== pageBuild) return "old-page";
  return "ok";
}
