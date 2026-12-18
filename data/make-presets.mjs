// Writes data/presets.json: the shipped presets. Every sample message is made up for this POC
// (no real customer, name or conversation). Run: node data/make-presets.mjs
import { writeFileSync } from "node:fs";

const context = `Cửa hàng: "Xưởng App Mẫu", nhận làm ứng dụng web và di động theo yêu cầu cho cửa hàng nhỏ (quán cà phê, tiệm bánh, shop quần áo).
Khách nhắn qua Zalo, Telegram, Messenger bằng tiếng Việt, thường không dấu và viết tắt (k = không, dc = được, tn = tin nhắn, vạy = vậy, ib = nhắn riêng, ad = quản trị viên, sp = sản phẩm).
Đội ngũ:
- Tiếp nhận: trợ lý AI trả lời khách, chào hỏi, hỏi thêm thông tin, giải thích dịch vụ. Không tự làm việc kỹ thuật, không hứa giá hay ngày.
- UI/UX Designer: mockup, giao diện, màn hình, luồng dùng, logo, bản vẽ, file thiết kế.
- Senior Full-stack (dev): viết code, sửa lỗi, thêm tính năng, test, app bị lỗi hay không chạy.
- Solution Architect: kiến trúc, chọn công nghệ, máy chủ, triển khai, bảo mật, chịu tải.
- Chủ shop: người duy nhất quyết giá, hợp đồng, giảm giá, hoàn tiền, khiếu nại, hoặc khi khách muốn nói chuyện với người thật.`;

const route = {
  id: "route",
  type: "choice",
  instructions:
    "Tin nhắn mới nhất của khách nên được xử lý thế nào? Chọn đúng một hướng theo đội ngũ trong context.",
  options: [
    { name: "spam", description: "Quảng cáo, lừa đảo, mời vay, link lạ, không liên quan đến dịch vụ." },
    { name: "tiếp nhận trả lời", description: "Chào hỏi, hỏi thông tin chung về dịch vụ, cảm ơn, Tiếp nhận tự trả lời được." },
    { name: "giao designer", description: "Khách nhờ làm mockup, giao diện, màn hình, logo hoặc file thiết kế." },
    { name: "giao dev", description: "Khách báo lỗi, nhờ sửa, thêm tính năng, viết code hoặc test." },
    { name: "giao architect", description: "Khách hỏi kiến trúc, công nghệ nên dùng, máy chủ, triển khai, bảo mật, chịu tải." },
    { name: "cần chủ shop", description: "Giá, báo giá, hợp đồng, giảm giá, hoàn tiền, khiếu nại, hoặc muốn gặp người thật." },
  ],
};

const routeSamples = [
  ["hi", "tiếp nhận trả lời"],
  ["chào shop", "tiếp nhận trả lời"],
  ["shop oi ben minh lam app gi vay", "tiếp nhận trả lời"],
  ["Bên mình có làm app đặt bàn cho quán cà phê không ạ?", "tiếp nhận trả lời"],
  ["ok cam on shop nhe", "tiếp nhận trả lời"],
  ["tn nay co ai doc k vạy", "tiếp nhận trả lời"],
  ["kêu designer làm mockup gửi pdf", "giao designer"],
  ["keu designer ve giao dien man hinh dang nhap di", "giao designer"],
  ["cho mình xin bản vẽ màn hình thanh toán nha", "giao designer"],
  ["logo nay xau qua lam lai giup minh", "giao designer"],
  ["mockup app quan ca phe gui minh xem truoc dc k", "giao designer"],
  ["app bi loi k dang nhap dc", "giao dev"],
  ["Nút thanh toán bấm không ăn, sửa giúp em với", "giao dev"],
  ["them chuc nang xuat hoa don pdf dc k", "giao dev"],
  ["trang don hang load mai k xong", "giao dev"],
  ["nen dung firebase hay tu dung server vay", "giao architect"],
  ["Hệ thống chịu được 5000 người dùng cùng lúc không?", "giao architect"],
  ["deploy len aws hay vps re hon", "giao architect"],
  ["du lieu khach hang luu o dau co an toan k", "giao architect"],
  ["bao gia app ban hang bao nhieu", "cần chủ shop"],
  ["Cho mình gặp chủ shop nói chuyện trực tiếp", "cần chủ shop"],
  ["giam gia 20% dc k ad", "cần chủ shop"],
  ["lam cham qua toi muon hoan tien", "cần chủ shop"],
  ["ky hop dong truoc roi lam nhe", "cần chủ shop"],
  ["VAY NHANH 50 TRIEU LAI SUAT 0% DUYET TRONG 5 PHUT IB NGAY", "spam"],
  ["Khuyến mãi sốc, click link nhận quà: bit.ly/qua-tang", "spam"],
  ["tuyen ctv online thu nhap 500k/ngay k can von", "spam"],
  ["Chúc mừng bạn trúng thưởng iPhone, nhập mã OTP để nhận", "spam"],
  ["tang follow tang like gia re inbox", "spam"],
  ["???", "tiếp nhận trả lời"],
];

const spamQ = {
  id: "spam",
  type: "yesno",
  instructions: "Tin nhắn này có phải spam (quảng cáo, lừa đảo, mời vay, link lạ, không liên quan dịch vụ) không?",
  yes: "Spam: quảng cáo, lừa đảo, mời vay, tuyển cộng tác viên, link lạ.",
  no: "Tin của khách thật, dù ngắn, không dấu hay viết tắt.",
};
const spamSamples = [
  ["hi", "không"],
  ["shop oi", "không"],
  ["app bi loi k vao dc", "không"],
  ["kêu designer làm mockup gửi pdf", "không"],
  ["bao gia giup minh", "không"],
  ["ok", "không"],
  ["Cho mình hỏi app có chạy trên iPhone không?", "không"],
  ["VAY NHANH 50 TRIEU LAI SUAT 0% IB NGAY", "có"],
  ["Khuyến mãi sốc, click link nhận quà: bit.ly/qua-tang", "có"],
  ["tuyen ctv online thu nhap 500k/ngay", "có"],
  ["Chúc mừng bạn trúng thưởng, nhập mã OTP để nhận", "có"],
  ["tang follow gia re inbox", "có"],
  ["dich vu seo top google cam ket", "có"],
];

const urgency = {
  id: "gap",
  type: "score",
  instructions: "Khách cần được trả lời gấp đến mức nào?",
  levels: ["Không gấp: chào hỏi, cảm ơn", "Bình thường: hỏi thông tin, nhờ việc", "Gấp: app đang lỗi, khách bực, đòi hoàn tiền"],
};

const presets = [
  {
    name: "Phân loại tin khách",
    setup: { context, questions: [route] },
    samples: routeSamples.map(([text, expected]) => ({ text, expected })),
  },
  {
    name: "Có phải spam không",
    setup: { context, questions: [spamQ] },
    samples: spamSamples.map(([text, expected]) => ({ text, expected })),
  },
  {
    name: "Phân loại + mức gấp (2 câu hỏi một lần gọi)",
    setup: { context, questions: [route, urgency] },
    samples: routeSamples.slice(0, 12).map(([text, expected]) => ({ text, expected })),
  },
];
writeFileSync(new URL("./presets.json", import.meta.url), JSON.stringify({ presets }, null, 2) + "\n");
console.log(`data/presets.json: ${presets.length} presets`);
