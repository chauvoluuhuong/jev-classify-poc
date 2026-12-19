// Images for a request: checks, placeholders and the `assets` object. Pure functions over bytes and
// plain objects, so the page (before sending) and the server (before calling out) run the same
// checks. The page loads this file.
//
// From https://docs.typesafe.ai/images.md and /api/system-one (read 19 Dec 2026; TypeSafe marks
// images and box as not yet production-ready, and says limits may change):
// - `assets` is an object keyed by an opaque placeholder (a UUID per image is recommended); each
//   asset is {type: "image", format: png|jpg|jpeg, data_base64}.
// - The placeholder is replaced where it appears, whole or inside a string, in `state`, a
//   question's `instructions` or `criteria` (object keys are not replaced). An asset that is not
//   referenced anywhere is a 400, so only referenced images are sent.
// - Header TypeSafe-Danger-Zone-Images: true for any request with assets or a box question.
// - PNG or JPEG, still only; 16 MiB per file; 280–1568 px each side; 78,400–2,458,624 pixels;
//   request body 32 MiB. Out-of-range images are rejected, never resized.
// - Image token cost: no formula published yet ("guidance … soon"); known only after the call.
export const IMAGES_HEADER = "TypeSafe-Danger-Zone-Images";
export const IMAGE_LIMITS = {
  maxFileBytes: 16 * 1024 * 1024,
  minSide: 280,
  maxSide: 1568,
  minPixels: 78_400,
  maxPixels: 2_458_624,
  maxBodyBytes: 32 * 1024 * 1024,
  maxKeyBytes: 1024,
};
export const IMAGE_TOKEN_NOTE = "TypeSafe chưa công bố cách tính token cho ảnh; số token chỉ biết sau khi API trả về (ảnh tính cùng giá token đầu vào).";

// Box needs Jev 1.14 or later (jev-latest is 1.14 today; 1.13 has no box).
export const boxSupported = (model) => !/1\.13\b/.test(String(model));

const mib = (n) => `${(n / 1024 / 1024).toFixed(n < 1024 * 1024 ? 2 : 1)} MiB`;
export const kb = (n) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : mib(n));

// A placeholder: a fresh UUID, as the docs recommend.
export function newPlaceholder(rand = globalThis.crypto) {
  if (rand?.randomUUID) return rand.randomUUID();
  const h = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16));
  h[12] = "4";
  return `${h.slice(0, 8).join("")}-${h.slice(8, 12).join("")}-${h.slice(12, 16).join("")}-${h.slice(16, 20).join("")}-${h.slice(20).join("")}`;
}

// Format, size in pixels and whether a PNG is animated, read from the file's own bytes.
export function imageInfo(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const u32 = (i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
  if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    let animated = false;
    // Chunks until the first image data: an acTL chunk means an animated PNG.
    for (let i = 8; i + 8 <= b.length; ) {
      const len = u32(i);
      const type = String.fromCharCode(b[i + 4], b[i + 5], b[i + 6], b[i + 7]);
      if (type === "acTL") animated = true;
      if (type === "IDAT" || type === "IEND") break;
      i += 12 + len;
    }
    return { format: "png", width: u32(16), height: u32(20), animated };
  }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    // Walk the JPEG segments to the first start-of-frame marker.
    for (let i = 2; i + 9 < b.length; ) {
      if (b[i] !== 0xff) return { format: "jpeg", width: null, height: null, animated: false };
      const m = b[i + 1];
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
        i += 2;
        continue;
      }
      const len = (b[i + 2] << 8) | b[i + 3];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc)
        return { format: "jpeg", width: (b[i + 7] << 8) | b[i + 8], height: (b[i + 5] << 8) | b[i + 6], animated: false };
      i += 2 + len;
    }
    return { format: "jpeg", width: null, height: null, animated: false };
  }
  if (b.length > 12 && String.fromCharCode(...b.slice(8, 12)) === "WEBP") return { format: "webp" };
  if (b.length > 6 && String.fromCharCode(...b.slice(0, 3)) === "GIF") return { format: "gif" };
  if (b.length > 12 && String.fromCharCode(...b.slice(4, 8)) === "ftyp") return { format: "heic" };
  return { format: null };
}

// Why an image cannot be sent, in Vietnamese, or "" when it can. `info` from imageInfo, `size` in bytes.
export function imageProblem(info, size) {
  const L = IMAGE_LIMITS;
  if (!info?.format) return "không phải ảnh PNG hay JPEG.";
  if (!["png", "jpeg"].includes(info.format)) return `ảnh ${info.format.toUpperCase()} chưa dùng được: API chỉ nhận PNG hoặc JPEG, hãy chuyển định dạng trước.`;
  if (info.animated) return "PNG động không được nhận: chỉ ảnh tĩnh.";
  if (size > L.maxFileBytes) return `nặng ${mib(size)}, quá 16 MiB mỗi ảnh.`;
  if (!info.width || !info.height) return "không đọc được kích thước ảnh.";
  const side = `${info.width}×${info.height} px`;
  if (info.width < L.minSide || info.height < L.minSide) return `${side}: mỗi chiều cần ít nhất ${L.minSide} px (API không tự phóng to).`;
  if (info.width > L.maxSide || info.height > L.maxSide) return `${side}: mỗi chiều tối đa ${L.maxSide} px (API không tự thu nhỏ; hãy thu nhỏ ảnh trước).`;
  const px = info.width * info.height;
  if (px < L.minPixels || px > L.maxPixels) return `${side}: tổng số điểm ảnh cần từ ${L.minPixels.toLocaleString("vi")} đến ${L.maxPixels.toLocaleString("vi")}.`;
  return "";
}

const B64 = /^[A-Za-z0-9+/]*={0,2}$/;
export const base64Bytes = (s) => Math.floor((String(s).length * 3) / 4) - (String(s).endsWith("==") ? 2 : String(s).endsWith("=") ? 1 : 0);

// String values (never object keys) anywhere in a value: the places the API replaces placeholders.
export function stringsIn(value, out = []) {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => stringsIn(v, out));
  else if (value && typeof value === "object") Object.values(value).forEach((v) => stringsIn(v, out));
  return out;
}

// The placeholders of `images` that appear in state or questions, in order of first appearance.
export function referencedImages(state, questions, images = {}) {
  const text = stringsIn([state, questions]);
  return Object.keys(images).filter((ph) => text.some((s) => s.includes(ph)));
}

// The `assets` object for the images a request uses; null when it uses none. Throws on an image
// the API would refuse.
export function buildAssets(state, questions, images = {}) {
  const used = referencedImages(state, questions, images);
  if (!used.length) return null;
  const out = {};
  for (const ph of used) {
    const img = images[ph];
    const fmt = String(img?.format || "").toLowerCase();
    if (!["png", "jpg", "jpeg"].includes(fmt)) throw new Error(`Ảnh ${img?.name || ph}: định dạng phải là png hoặc jpeg.`);
    if (typeof img.data_base64 !== "string" || !B64.test(img.data_base64)) throw new Error(`Ảnh ${img?.name || ph}: dữ liệu base64 hỏng.`);
    if (new TextEncoder().encode(ph).length > IMAGE_LIMITS.maxKeyBytes || !ph.trim()) throw new Error("Mã ảnh rỗng hoặc dài quá 1024 byte.");
    if (base64Bytes(img.data_base64) > IMAGE_LIMITS.maxFileBytes) throw new Error(`Ảnh ${img.name || ph}: quá 16 MiB.`);
    out[ph] = { type: "image", format: fmt === "jpg" ? "jpeg" : fmt, data_base64: img.data_base64 };
  }
  return out;
}

// The JSON text of a request with every image's base64 replaced by a short marker, for showing on
// screen: "<base64 · ảnh 1 · <name> · 120 KB>". `expand` puts the base64 back, giving the exact body.
export function shortenBody(bodyText, assets, names = {}) {
  let s = String(bodyText);
  const markers = {};
  let k = 0;
  for (const [ph, a] of Object.entries(assets || {})) {
    if (!a?.data_base64) continue;
    // Numbered, so two images never share a marker.
    const marker = `<base64 · ảnh ${++k}${names[ph] ? ` · ${names[ph]}` : ""} · ${kb(base64Bytes(a.data_base64))}>`;
    s = s.split(JSON.stringify(a.data_base64)).join(JSON.stringify(marker));
    markers[marker] = ph;
  }
  return { text: s, markers };
}
export function expandBody(shortText, markers, images) {
  let s = String(shortText);
  for (const [marker, ph] of Object.entries(markers || {})) if (images?.[ph]?.data_base64) s = s.split(JSON.stringify(marker)).join(JSON.stringify(images[ph].data_base64));
  return s;
}
