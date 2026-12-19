# jev-classify-poc

A small local tool to try **TypeSafe's Jev** classification model ("System One") on your own context, requirements and messages, and to see the numbers that matter: the decision, its confidence, the probability of every option, latency, tokens and cost.

Three ways to reach Jev, picked at the top of the page: **TypeSafe** directly, **OpenRouter**, or **Vercel AI Gateway**. Every result says which one it came from.

Built to judge one question: can Jev be a light classification layer in front of a chat assistant for a small shop whose customers write Vietnamese, often without diacritics and with abbreviations ("k", "tn", "vạy")? The page is in Vietnamese; the code and this README are in English.

> Not affiliated with TypeSafe, OpenRouter or Vercel. Messages you type are sent to the provider you pick (TypeSafe, OpenRouter or Vercel AI Gateway, which passes them on to TypeSafe). Do not paste real customer data you are not allowed to share.

## Run it

Needs Node.js 20 or later. No dependencies to install.

```bash
git clone https://github.com/chauvoluuhuong/jev-classify-poc.git
cd jev-classify-poc
npm start                 # opens http://127.0.0.1:4870, then add a key in "Khoá API"
```

`npm start -- --port 4871` picks another port; `--no-open` skips opening the browser.

The server serves the page it was started with. After `git pull` (or editing any file), stop it with Ctrl+C and run `npm start` again. If the page and the server are from different versions, the page says so in a red bar ("Máy chủ đang chạy bản cũ" or "Máy chủ đã chạy bản mới hơn trang này") and locks what would not work; the footer shows both version ids.

### The API key

1. Get a key at <https://console.typesafe.ai/keys> (you need a TypeSafe account).
2. On the page, open **Khoá API theo nhà cung cấp** (or click **Khoá API** at the top), paste the key in the TypeSafe field and click **Lưu**. It works at once; no restart.
3. The provider list then says "có khoá" and the badge turns from **MÔ PHỎNG** to **gọi thật**. **Xoá** removes it.

The page writes the key to `.env` in this folder (created if missing, file mode 0600, other lines kept). You can also edit `.env` yourself: copy `.env.example` and fill in `TYPESAFE_API_KEY=`, `OPENROUTER_API_KEY=` or `AI_GATEWAY_API_KEY=`. After saving, the page only learns that a key is set and its last 4 characters; the field is cleared. Only this page can change a key: requests from any other site or origin are refused. A key set in your shell's environment also works, but **Xoá** cannot remove it.

The key stays on your machine: the local server reads it from `.env` and sends it only in the `Authorization` header of requests to `api.typesafe.ai` (or `openrouter.ai` with `OPENROUTER_API_KEY`, or `ai-gateway.vercel.sh` with `AI_GATEWAY_API_KEY`). It never reaches the page, the console log, exported files or any other host, and it is scrubbed from error messages. `.env` is gitignored.

### Through Vercel AI Gateway

1. In the Vercel dashboard open **AI Gateway → API Keys** and click **Create key** (or `vercel ai-gateway api-keys create --name jev-poc`). Docs: <https://vercel.com/docs/ai-gateway/authentication-and-byok>.
2. Paste it in the Vercel AI Gateway field under **Khoá API** and click **Lưu** (or put it in `.env` as `AI_GATEWAY_API_KEY=`), then pick **Vercel AI Gateway**.

Caveats, from Vercel's own pages (18 Dec 2026):

- **Jev is not in the gateway's free tier.** The model page says Jev "needs purchased AI Gateway Credits"; the monthly free credit does not cover it. Using the free credit at all also needs a payment method on the team (`403 customer_verification_required` otherwise).
- The page uses the gateway's **TypeSafe-compatible route**, `POST https://ai-gateway.vercel.sh/typesafe/v1/systemone`, which "accepts TypeSafe's own request and response shapes", so the same typed answers (choice, confidence, probabilities, yes/no, score) come back. Jev is not available through chat completions. Docs: <https://vercel.com/docs/ai-gateway/sdks-and-apis/typesafe>.
- Model ids: `typesafe-ai/jev`, `typesafe-ai/jev-1.16.0`, `typesafe-ai/jev-1.14.0`, `typesafe-ai/jev-1.13.0`.
- Cost: the gateway reports it in `provider_metadata.gateway.cost` and the page shows that ("nhà cung cấp báo"). If it is missing, the page multiplies tokens by TypeSafe's list price and says it is an estimate. Vercel's catalog lists $0.04 per million input tokens ($0.02 for 1.16.0) and says the gateway adds no markup.
- **Latency through a gateway has an extra hop** (this laptop → Vercel → TypeSafe), so it is not Jev's own speed. The page shows a note and a "+ chặng gateway" badge on every such result. Vercel documents no per-request timing field.
- If an answer comes back without probabilities or confidence, the page says "không có qua nhà cung cấp này" instead of making one up.

**Without a key** the page runs in **mô phỏng** (simulated) mode: no call is made; answers, confidences, timings and tokens are made up so you can try the interface. Simulated results have a dashed orange frame, a "MÔ PHỎNG · số giả" badge, "(giả)" after every number, `simulated: yes` in exports and `mo-phong` in exported file names.

## What you set

- **State** (what Jev reads once and answers every question against), two ways:
  - **Đơn giản**: a free-text context; sent as `{"context": "…", "message": "<the message>"}`.
  - **State tự do**: any JSON the API accepts — a string, an object with any keys, or an array. Write `{{message}}` wherever the message being classified goes; every call (batch and repeat too) replaces it, in every string including keys. Invalid JSON is shown inline with its line and column, and nothing is sent.
- **Questions** ("+ Thêm câu hỏi", as many as you like), all answered in one call. Each has its own **name** (its key in `questions`, unique; letters without marks, digits, `_`, `-`), a **type**, the question in words (`instructions`), and the criteria for its type:
  - **Chọn một** (`choice`): up to 255 options, each with an optional description.
  - **Có / không** (`noul`): optionally what "true" and "false" mean.
  - **Thang điểm** (`score`): 1 to 10 ordered level descriptions, numbered from 0; the answer is the expected level.
  - Changing the type keeps the name and instructions and carries criteria across where they fit (options ↔ levels, yes/no texts ↔ two options); switching back restores exactly what was there. Duplicate, delete, move up and down.
  - **Khung trong ảnh** (`box`): instructions only; the answer is a box (`top`, `bottom`, `left`, `right`, fractions of the image's height and width) and a confidence that may be null. Needs an image in the request and Jev 1.14 or later; the choice is locked, with the reason, on `jev-1.13.0`, with no image, or through a gateway. The result draws the box over the image (the first image of the request when it has several: the API does not say which one it is on). There is no "not found" answer: pair it with a yes/no question.
- **Ảnh**: add PNG or JPEG images with the picker, by dragging them onto the drop area, or by pasting anywhere on the page. Each gets a placeholder (a UUID, as TypeSafe recommends) that the API replaces with the image wherever it appears — in the state, a question's instructions or its criteria. Ticking **Kèm tin nhắn** sends the image with every message (simple form: `"images": ["<placeholder>"]` in the state; free state: wherever it says `{{image}}`); **Chèn mã vào state** puts the placeholder at the cursor in the free state; **Chép mã** copies it for a question. Images work with every question type, not only box. Only images a request actually uses go in its `assets` (TypeSafe answers 400 to an unused one), and the page sends `TypeSafe-Danger-Zone-Images: true` whenever a request has an image or a box question.
  - Images stay on this laptop: browser → local server → TypeSafe. They are held in the page only (gone on reload), never written to disk, never in presets, and never in exports unless **Kèm ảnh khi chép / xuất** is ticked.
  - The page checks each image from its own bytes before sending, with TypeSafe's limits: PNG or still JPEG, 16 MiB per file, 280–1568 px on each side, 78,400–2,458,624 pixels, 32 MiB for the whole request (the API rejects rather than resizes). The local server checks again.
  - Image tokens: TypeSafe has not published how they are counted, so the cost is known only from `usage.input_tokens` after the call (billed at the input-token price). In simulated mode an image counts a made-up 300 tokens.
  - Gateways: Vercel's TypeSafe route documents no images; OpenRouter lists box for Jev but does not show how images are sent or whether the header passes. So images and box are offered only on TypeSafe's own endpoints.
  - TypeSafe marks images and box as not yet production-ready; the format and limits may change.
- **Ngữ cảnh dài**: sends `TypeSafe-Danger-Zone-Long-Context: true`, which raises both limits to 262k tokens (TypeSafe's docs: Jev "still gets slower and may become less accurate as a request gets longer"). Off by default; offered only for TypeSafe's own endpoints, because the OpenRouter and Vercel docs say nothing about passing the header on.
- **Messages**: one message, a batch (one per line; an expected answer after a tab or ` => `), or a CSV file (first column the message, optional second column the expected answer; a header row such as `tin nhắn,kỳ vọng` is recognised). A CSV whose header has columns named after questions (`message,route,spam`) grades each of those questions at once. A column `image` names each row's image by the file name of an image added on the page; it replaces the ticked image for that row, and a row naming an image that is not there is reported, not sent. Not supported: image paths or web addresses, several images on one row, expected answers for box questions.
- **Presets**: save the whole setup by name. Shipped presets live in `data/presets.json`; yours go to `data/my-presets.json` (gitignored).

Shipped presets: **Phân loại tin khách** (spam / tiếp nhận trả lời / giao designer / giao dev / giao architect / cần chủ shop), **Có phải spam không**, and one that asks two questions in one call. All sample messages are made up for this POC.

## Reading the numbers

Per call:

| Number | Meaning |
|---|---|
| Decision | The option with the highest probability (choice), yes if p ≥ 0.5 (yes/no), the expected level rounded (score). |
| Độ tin cậy (confidence) | As returned by the API. For yes/no the API returns no confidence; the page shows the probability of the decision and marks it with `*`. |
| Probability bars | The API's probability for every option (or level). |
| Tổng (total) | Measured in the browser: page → local server → API → back. |
| Gọi API | Measured in the local server: the time waiting for the API, **including the network from this laptop**. |
| Thời gian phía API | Shown only if the API sends a `Server-Timing` header. TypeSafe documents no server-side timing, so network and model time cannot be separated here. |
| Token đầu vào | `usage.input_tokens` from the API, with its share of the limit in force (64k per call, or 262k with long context). |
| Chi phí (cost) | The cost the provider reports when it sends one (OpenRouter `usage.cost`, Vercel `provider_metadata.gateway.cost`), labelled "nhà cung cấp báo". Otherwise input tokens × the price table in `lib/cost.mjs` (output tokens are free), labelled "ước tính". For an alias (`jev-latest`, `typesafe-ai/jev`) the price follows the model id the API says answered; if that is still an alias, no cost is shown. |

Per batch: count, errors, accuracy against the expected answers (graded on the question you choose in "Chấm theo"), a confusion table (rows: expected, columns: model), latency min / median / p95 / max for both "Tổng" and "Gọi API", a histogram, messages per second (successful calls ÷ wall time; raise "Gọi song song" to test throughput), total input tokens and cost. Labels are compared without case or Vietnamese marks.

**Chạy lại N lần** sends one message N times: how often the most common answer came back, how many different answers appeared, and the latency spread.

**Dữ liệu thô**, under every call (and per call in a batch, a repeat or a comparison: pick the call number, or click a row's number): the exact request body sent and the exact response body received, the HTTP status, and the response headers. Never shown: the `Authorization` header and any response header named like a credential (cookies, tokens, keys); the key itself is cut out of anything that would echo it. In simulated mode it shows the request that would be sent and a made-up response in TypeSafe's shape, marked as such. "Chép" copies the original text; "Xuống dòng cho dễ đọc" only re-formats what is shown. With images, each image's base64 is shown shortened as `<base64 · ảnh 1 · name · size>` (the page says so, and gives the size actually sent); "Chép" and "Xuất JSON" give the full body only when **Kèm ảnh khi chép / xuất** is ticked.

**So sánh 1 câu hỏi và tất cả** sends the same message once with only the first question and once with all of them (1, 3 or 5 rounds, alternating which goes first) and puts latency and input tokens side by side. TypeSafe's docs say the state is read once and the questions run in parallel, so more questions "usually" add little time; this is the owner's own measurement of that, from this laptop, not a TypeSafe figure.

Every run can be exported as JSON (setup, settings, every result with its raw request and response) or CSV.

## API facts used (checked against TypeSafe's docs on 18 and 19 Dec 2026)

- `POST https://api.typesafe.ai/v1/systemone`, `Authorization: Bearer <key>` — <https://docs.typesafe.ai/api/system-one>
- Body: `model`, `state` (here `{context, message}`), `questions` keyed by your ids; types `choice` (criteria: option → description), `noul`, `score` (criteria: 1–10 levels). Response: `model`, `answers`, `usage.input_tokens` / `output_tokens`.
- Models: `jev-latest` (= `jev-1.14.0` at the time of writing), `jev-1.16.0`, `jev-1.14.0`, `jev-1.13.0` — <https://docs.typesafe.ai/models>
- Price: $0.042 per million input tokens; output free. `jev-1.16.0` has an introductory $0.021 until 31 Dec 2026 (UTC). The US-only endpoint `api.us.typesafe.ai` costs 1.1×.
- Images (docs.typesafe.ai/images, read 19 Dec 2026): `assets` is an object keyed by placeholder, each `{type: "image", format: png|jpg|jpeg, data_base64}`; placeholders are replaced in `state`, `instructions` and `criteria`, whole or inside a string, not in object keys; an asset no one refers to is a 400. Header `TypeSafe-Danger-Zone-Images: true` for assets and for box. Box: `{type: "box", instructions}`, answer `{type: "box", box: {top, bottom, left, right}, confidence}` with confidence possibly null; Jev 1.14 and 1.16 have box, 1.13 does not (`jev-latest` is 1.14). All three accept images.
- Context: 64k tokens per request (state + every question), 32k per question (state + one question); with `TypeSafe-Danger-Zone-Long-Context: true`, 262k for both. Over the limit: `400 max_tokens_exceeded`. A rejected question: `422` with `detail: [{loc, msg, type, …}]`, shown per question.
- `state` may be a string, an object with any keys, or an array. Question fields: `type`, `instructions`, `criteria`; no cap on the number of questions beyond the context limits.
- OpenRouter: `POST https://openrouter.ai/api/v1/decisions`, models `typesafe/jev-1.13`, `typesafe/jev-1.14` — <https://openrouter.ai/docs/guides/features/decisions>
- Vercel AI Gateway: `POST https://ai-gateway.vercel.sh/typesafe/v1/systemone` (TypeSafe shapes), `Authorization: Bearer $AI_GATEWAY_API_KEY`; cost and `generationId` in `provider_metadata.gateway` — <https://vercel.com/docs/ai-gateway/sdks-and-apis/typesafe>, <https://vercel.com/ai-gateway/models/typesafe-ai/jev>

Not found in the docs: a $5-a-month figure for Vercel's free credit (and Jev is excluded from it anyway), a choice or score example in the gateway's TypeSafe-compatible shape, any statement about Vietnamese (or a language list), numeric rate limits (shown only in the console), a server-side timing field, a request id in TypeSafe's response.

## Limits

- Latency through OpenRouter or Vercel includes the gateway's own hop; compare providers only with that in mind.
- Latency depends on your network and where you are; it includes the trip from this laptop to the API. Compare runs made from the same place.
- Accuracy is only as good as your samples: the shipped ones are a few dozen made-up messages, not a benchmark.
- Prices are a table in the code; check <https://docs.typesafe.ai/models> if they change.
- The local server listens on 127.0.0.1 only and refuses requests from other sites (Host and Origin checks).

## Controls

`/controls.html` shows every control the page uses (buttons, text, password and number fields, selects, checkboxes, radios, text areas, the open/close raw-data block, the image drop area normal, while dragging and locked, added images used and unused, and a box drawn real and simulated), each also disabled, with the page's own stylesheet. The page draws all of them itself, in light and dark (it follows the system setting). Look at that page in both modes after changing the styles.

## Tests

```bash
npm test
```

Covers images (read from their own bytes and checked against the limits; `assets` only for images a request refers to, from the state, instructions, criteria or `{{image}}`; the Images header only with an image or a box question; base64 shortened in every raw view and error, rebuilt exactly when asked, never printed; refused through gateways and box refused on Jev 1.13, with nothing sent), box answers (including a null confidence), the CSV `image` column, requests with many questions of mixed types (one call, documented fields only), question names, type changes, duplicate and move, free state with `{{message}}` (also through the server, and refused when invalid), the long-context header (sent only to TypeSafe, refused for gateways), raw data (exact bodies, no key, no `Authorization`, credential-like headers dropped, simulated responses marked), 422 details per question, CSV columns per question, the numbers (percentiles, histogram, accuracy, confusion table, stability, cost), parsing (CSV, pasted lines, request and answer shapes), presets (load, save, replace, delete), `.env` parsing and writing, the version check between page and server (including a page served by an older server), that a key or preset save reports success only when the server confirms it, the key endpoints (saved with mode 0600, never sent back, refused from other origins), and the proxy for all three providers (the key goes only to that provider's host and never comes back, errors are scrubbed, other sites are refused, no key means no outbound call).

## License

MIT
