# Zalo Bot

[English](zalo-bot.md)

`zalo-agent bot …` điều khiển một **Zalo Bot** qua Bot API chính thức của Zalo ([bot.zapps.me/docs](https://bot.zapps.me/docs/)): gửi tin dưới tên bot, đọc tin người dùng gửi cho bot (long polling) và quản lý webhook của bot. Đây là API chính thức, như `oa`, `zbs` và `social`: không có cảnh báo API không chính thức, không dùng phiên tài khoản cá nhân, không có rủi ro bị khóa nếu tuân thủ điều khoản của Zalo.

Zalo Bot là một tài khoản riêng có tên bắt đầu bằng "Bot" (ví dụ "Bot MyShop"). Bot được tạo ngay trong Zalo, không qua API: mở OA "Zalo Bot Manager", chọn "Tạo bot", mini app "Zalo Bot Creator" sẽ gửi thông tin bot và **token** của bot vào tài khoản Zalo của bạn dưới dạng tin nhắn. Bạn cần một tài khoản Zalo cá nhân đã xác thực.

## Bắt đầu nhanh

```bash
# 1. Lưu token (không bao giờ là một cờ: lấy từ biến môi trường, đầu vào chuẩn hoặc lời nhắc ẩn)
zalo-agent bot login --bot shop                 # hỏi token trên terminal
export ZALO_BOT_TOKEN='<token>'; zalo-agent bot login --bot shop
zalo-agent bot login --bot shop --token-stdin < token.txt

# 2. Kiểm tra
zalo-agent bot me

# 3. Đọc cập nhật (chỉ khi chưa đặt webhook), rồi trả lời bằng chat id
zalo-agent bot poll --timeout 30
zalo-agent bot send <chat-id> "Xin chào từ bot"
```

`bot login` kiểm tra token bằng `getMe` trước khi lưu (`--no-check` bỏ qua bước này). Đăng nhập lại cùng tên sẽ thay token (khi token được đặt lại trong Zalo Bot Creator) và giữ thông tin webhook.

## Nhiều bot

Mỗi bot được lưu dưới một tên bạn chọn (`--bot <tên>`: chữ thường, chữ số, `-` và `_`, tối đa 32 ký tự). `bot login` lưu vào `default` khi không có tên. Mọi lệnh khác nhận `--bot <tên>`; khi chỉ lưu **một** bot thì dùng bot đó, khi có nhiều bot thì lệnh yêu cầu `--bot`.

```bash
zalo-agent bot login --bot shop
zalo-agent bot login --bot support
zalo-agent bot list                              # tên, bot id, gợi ý token, URL webhook
zalo-agent bot send <chat-id> "Chào" --bot support
zalo-agent bot logout --bot support              # chỉ xóa token trên máy này
```

Gói miễn phí của Zalo cho phép 3 bot mỗi tài khoản Zalo; mỗi bot trò chuyện với tối đa 50 người dùng và gửi tối đa 3.000 tin mỗi tháng (giới hạn của Zalo, không phải của engine).

## Lệnh

| Lệnh | Phương thức Bot API | Chức năng |
|---|---|---|
| `bot login [--bot <tên>] [--token-stdin] [--no-check]` | `getMe` | Lưu token của bot (chỉ CLI) |
| `bot list` | không | Các bot đã lưu (không hiện token) |
| `bot logout [--bot <tên>]` | không | Xóa token của bot trên máy này |
| `bot me` | `getMe` | id, `account_name`, `account_type`, `can_join_groups` |
| `bot send <chat-id> <text> [--parse-mode markdown\|html] [--text-styles <json>]` | `sendMessage` | Văn bản, 1-2000 ký tự |
| `bot send-photo <chat-id> <file> [--caption <text>]` | `sendPhoto` | Tệp JPEG/PNG/WebP (tối đa 10 MB) hoặc URL https (tối đa 2 MB) |
| `bot send-file <chat-id> <file> [--name <tên-tệp>] [--caption <text>]` | `sendFile` | Tệp thuộc các loại Zalo liệt kê, tối đa 50 MB (URL: 20 MB) |
| `bot send-voice <chat-id> <file>` | `sendVoice` | Chỉ AAC (`.aac`), tối đa 16 MB, không có chú thích |
| `bot send-sticker <chat-id> <sticker-id>` | `sendSticker` | Id sticker từ trang sticker của Zalo |
| `bot typing <chat-id> [--action typing]` | `sendChatAction` | Hiện bot đang soạn tin |
| `bot poll [--timeout <giây>]` | `getUpdates` | Chờ cập nhật (Mặc định: 30 giây, như mặc định của Zalo) |
| `bot webhook set <url> [--secret-stdin]` | `setWebhook` | Đặt webhook (chỉ CLI) |
| `bot webhook delete` | `deleteWebhook` | Xóa webhook (polling hoạt động lại) |
| `bot webhook info` | `getWebhookInfo` | `url`, `updated_at` |
| `bot webhook test` | `testWebhook` | Zalo gọi webhook ngay và báo kết quả |

Mọi lệnh nhận `--bot <tên>` và cờ chung `--json`. `<file>` là đường dẫn cục bộ (tải lên bằng `multipart/form-data`) hoặc URL `https://` công khai (Zalo tự tải). Mỗi lần gửi được tính vào hạn mức tin hằng tháng của bot.

Được kiểm tra trước khi gửi, theo tài liệu của Zalo: văn bản 1-2000 ký tự, chú thích tối đa 2000, `file_name` tối đa 255 với phần mở rộng khớp tệp, loại và dung lượng tệp được chấp nhận, URL `https`, `.aac` cho tin thoại, URL webhook là `https` công khai (không phải localhost hay địa chỉ nội bộ), secret webhook 8-256 ký tự, `--timeout` 1-600.

## Phản hồi JSON

| Lệnh | Phản hồi `--json` |
|---|---|
| `bot login` | `{ok, bot, botId, name, accountType, canJoinGroups, tokenHint, webhookUrl, webhookSecretHint, addedAt, updatedAt, replaced, checked}` |
| `bot list` | `[{bot, botId, name, accountType, canJoinGroups, tokenHint, webhookUrl, webhookSecretHint, addedAt, updatedAt}]` |
| `bot logout` | `{ok, bot, removed}` |
| `bot me`, `bot webhook delete\|info\|test` | `{ok, bot, result}` (`result` là của Zalo) |
| `bot send`, `send-photo`, `send-file`, `send-voice`, `send-sticker` | `{ok, bot, chatId, result: {message_id, date, …}}` |
| `bot typing` | `{ok, bot, chatId, action, result}` |
| `bot poll` | `{ok, bot, updates: [ … ]}` (các đối tượng cập nhật của Zalo; không có gì trong thời gian chờ: `[]`) |
| `bot webhook set` | `{ok, bot, result: {url, updated_at, verification}, secretHint, secretGenerated, secretToken?}` |
| mọi lỗi | `{"error": "…"}`, mã thoát 1 |

`tokenHint` và `secretHint` hiện 4 ký tự cuối (`…a1b2`).

## Nhận tin: polling hoặc webhook

Zalo có hai cách và chúng loại trừ nhau: `getUpdates` không hoạt động khi đã đặt webhook (chạy `bot webhook delete` trước). Zalo khuyên dùng polling khi chạy cục bộ và thử nghiệm, và webhook khi chạy thật để không bỏ lỡ sự kiện.

- **Polling** — `bot poll` thực hiện một lần gọi long-poll và in những gì Zalo trả về. Hết thời gian chờ mà không có sự kiện (mã 408 của Zalo) là danh sách rỗng, không phải lỗi.
- **Webhook** — `bot webhook set https://example.com/zbot` đăng ký URL kèm một secret. Zalo gửi secret đó trong header **`X-Bot-Api-Secret-Token`** của mọi lần gọi: kiểm tra nó ở mỗi request và trả `2xx` ngay (xử lý sau; endpoint chậm bị coi là không truy cập được). Secret lấy từ `ZALO_BOT_WEBHOOK_SECRET` hoặc `--secret-stdin`; nếu không có, engine tạo một secret 48 ký tự, gửi cho Zalo, lưu lại và hiện **một lần** (`secretToken` trong phản hồi JSON). Zalo lưu URL ngay cả khi lần gọi thử thất bại; `result.verification.outcome` cho biết kết quả (`webhook.ok`, `webhook.http.403`, `webhook.http.404`, `webhook.http.5xx`, `webhook.http.other` — không theo chuyển hướng —, `webhook.err.tls`, `webhook.err.unreachable`). `bot webhook test` gọi thử lại (vài lần mỗi ngày cho mỗi bot, quá giới hạn là lỗi 426).

Một cập nhật (kết quả polling hoặc nội dung webhook) có `event_name` (`message.text.received`, `.image.`, `.sticker.`, `.voice.`, `.file.`, `.link.`, `message.unsupported.received`) và `message` gồm `message_id`, `date`, `from {id, display_name, is_bot}`, `chat {id, chat_type}` cùng các trường nội dung. Trả lời bằng `chat.id`. `file_url` có thể hết hiệu lực: tải về sớm.

## Token và secret

- **Ở đâu**: `<thư mục oa>/bots/bots.json` — thư mục của các API chính thức (`~/.zalo-agent/`, hoặc `--oa-dir` / `ZALO_OA_DIR`), không bao giờ là `~/.zalo-agent-cli/` của tài khoản cá nhân.
- **Được niêm phong**: tệp được mã hóa bởi lớp khóa của engine, với keyring riêng trong thư mục đó và nhà cung cấp khóa của máy này (cùng cơ chế niêm phong phiên đăng nhập tài khoản cá nhân), ghi nguyên tử với quyền `0600`. Tệp bị sao chép sang máy khác không dùng được. Token bot không hết hạn cho đến khi được đặt lại trong Zalo, nên nó được niêm phong.
- **Không bao giờ hiện**: không lệnh nào in token; `bot list` và `bot login` hiện `tokenHint`. Bot API đặt token trong đường dẫn URL (`/bot<token>/<method>`): engine không bao giờ in URL request, và mọi thông báo lỗi, kể cả mô tả của Zalo, đều được xóa token trước khi hiện hay ghi log.
- **Không bao giờ là cờ**: token hay secret webhook đưa qua cờ sẽ nằm trong lịch sử shell và danh sách tiến trình, nên `bot login` đọc `ZALO_BOT_TOKEN`, đầu vào chuẩn (`--token-stdin`) hoặc lời nhắc không hiện ký tự, và `bot webhook set` đọc `ZALO_BOT_WEBHOOK_SECRET` hoặc đầu vào chuẩn (`--secret-stdin`).
- **Đặt lại**: nếu token bị lộ, đặt lại trong Zalo Bot Creator (cài đặt), rồi chạy `bot login --bot <tên>` với token mới. `bot logout` chỉ xóa token trên máy này.

## Qua MCP

`zalo_official` chạy các lệnh bot theo tên CLI, ví dụ `{"command": "bot send", "args": ["<chat-id>", "Xin chào"], "options": {"bot": "shop"}}`, và `fileArgs` cho `send-photo`, `send-file`, `send-voice` (`{"file": {"fileId": "f_..."}}`). `bot login` và `bot webhook set` chỉ có trên CLI: thông tin xác thực không bao giờ đi qua agent.

## Lỗi

| Mã | Ý nghĩa | Xử lý |
|---|---|---|
| 400 | Request sai | không thử lại |
| 401 | Token không hợp lệ hoặc đã bị đặt lại | đăng nhập lại: `bot login --bot <tên>` |
| 403 | Lỗi hệ thống của Zalo | thử lại sau |
| 404 | Không có phương thức này | — |
| 408 | `getUpdates` không có sự kiện | `bot poll` trả `[]` |
| 410 | `chat_id` không hợp lệ | — |
| 422 | Bot không được nhắn tin tới `chat_id` này | không thử lại |
| 423 | Zalo từ chối nội dung (từ ngữ nhạy cảm hoặc bị cấm) | không thử lại |
| 424 / 425 / 428 | Ảnh / sticker / âm thanh không hợp lệ | — |
| 426 | Hết lượt `testWebhook` trong ngày | thử lại ngày mai |
| 429 | Hết hạn mức tin hằng tháng của bot | không gửi được cho đến khi hạn mức đặt lại |
| 431 / 432 / 433 | `file_url` không hợp lệ / loại tệp không hỗ trợ / tệp quá lớn | — |
| 503 | Bảo trì | thử lại sau |

Thông báo lỗi ghi phương thức, mã, ý nghĩa và mô tả của Zalo, ví dụ `Bot API sendMessage failed (422): the bot may not message this chat_id; Zalo: …`.

## Thiết lập

| Biến | Ý nghĩa |
|---|---|
| `ZALO_BOT_TOKEN` | token mà `bot login` lưu (thay cho lời nhắc) |
| `ZALO_BOT_WEBHOOK_SECRET` | secret mà `bot webhook set` đăng ký (thay vì tạo mới) |
| `ZALO_BOT_API_BASE` | địa chỉ API khác (Mặc định: `https://bot-api.zaloplatforms.com`); `https`, hoặc `http` trên host loopback cho máy chủ thử nghiệm cục bộ |
| `ZALO_OA_DIR` / `--oa-dir` | thư mục chính thức chứa các bot (Mặc định: `~/.zalo-agent`) |

## Giới hạn của Bot API

Không có lịch sử tin nhắn, thu hồi, sửa, thả cảm xúc, xác nhận đã đọc, trích dẫn hay nút bấm; nhóm đang ở giai đoạn beta (bot được thêm vào nhóm chỉ nhận tin nhắc tới bot và tin trả lời tin của bot). Engine không lưu gì về tin bot gửi hay nhận: `bot poll` in các cập nhật và chỉ có vậy.
