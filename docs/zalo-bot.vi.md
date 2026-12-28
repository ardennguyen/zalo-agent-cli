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
| `bot send <chat-id> <text> [--parse-mode markdown\|html] [--text-styles <json>]` | `sendMessage` | Văn bản, 1-2000 ký tự theo cách Zalo đếm (đơn vị UTF-16: một emoji tính 2) |
| `bot send-photo <chat-id> <file> [--caption <text>]` | `sendPhoto` | Tệp JPEG/PNG/WebP (tối đa 10 MB) hoặc URL https (tối đa 2 MB) |
| `bot send-file <chat-id> <file> [--name <tên-tệp>] [--caption <text>]` | `sendFile` | Tệp thuộc các loại Zalo liệt kê, tối đa 50 MB (URL: 20 MB) |
| `bot send-voice <chat-id> <file>` | `sendVoice` | Chỉ AAC (`.aac`), tối đa 16 MB, không có chú thích |
| `bot send-sticker <chat-id> <sticker-id>` | `sendSticker` | Id sticker từ trang sticker của Zalo |
| `bot typing <chat-id> [--action typing]` | `sendChatAction` | Hiện bot đang soạn tin |
| `bot poll [--timeout <giây>]` | `getUpdates` | Chờ cập nhật, 1-50 giây (Mặc định: 30 giây, như mặc định của Zalo) |
| `bot webhook set <url> [--secret-stdin]` | `setWebhook` | Đặt webhook (chỉ CLI) |
| `bot webhook delete` | `deleteWebhook` | Xóa webhook (polling hoạt động lại); chưa đặt webhook thì là `removed: false`, không phải lỗi |
| `bot webhook info` | `getWebhookInfo` | `url`, `updated_at`; chưa đặt webhook thì là `url: null`, không phải lỗi |
| `bot webhook test` | `testWebhook` | Zalo gọi webhook ngay và báo kết quả |

Mọi lệnh nhận `--bot <tên>` và cờ chung `--json`. `<file>` là đường dẫn cục bộ (tải lên bằng `multipart/form-data`) hoặc URL `https://` công khai (Zalo tự tải). Mỗi lần gửi được tính vào hạn mức tin hằng tháng của bot.

Được kiểm tra trước khi gửi, theo tài liệu của Zalo: văn bản 1-2000 ký tự, chú thích tối đa 2000 (đếm như Zalo đếm, theo đơn vị mã UTF-16: một emoji ngoài mặt phẳng cơ bản tính 2), `file_name` tối đa 255 với phần mở rộng khớp tệp, loại và dung lượng tệp được chấp nhận, URL `https`, `.aac` cho tin thoại, URL webhook là `https` công khai (không phải localhost hay địa chỉ nội bộ), secret webhook 8-256 ký tự, `--timeout` 1-50 (cổng của Zalo kết thúc lần chờ từ khoảng 60 giây trở lên bằng HTTP 504).

## Phản hồi JSON

| Lệnh | Phản hồi `--json` |
|---|---|
| `bot login` | `{ok, bot, botId, name, accountType, canJoinGroups, tokenHint, webhookUrl, webhookSecretHint, addedAt, updatedAt, replaced, checked}` |
| `bot list` | `[{bot, botId, name, accountType, canJoinGroups, tokenHint, webhookUrl, webhookSecretHint, addedAt, updatedAt}]` |
| `bot logout` | `{ok, bot, removed}` |
| `bot me`, `bot webhook info\|test` | `{ok, bot, result}` (`result` là của Zalo; `webhook info` khi chưa đặt webhook: `result.url` là `null`) |
| `bot webhook delete` | `{ok, bot, removed, result}` (`removed: false`: chưa đặt webhook nào) |
| `bot send`, `send-photo`, `send-file`, `send-voice`, `send-sticker` | `{ok, bot, chatId, result: {message_id, date, …}}` |
| `bot typing` | `{ok, bot, chatId, action, result}` |
| `bot poll` | `{ok, bot, updates: [ … ]}` (các đối tượng cập nhật của Zalo; không có gì trong thời gian chờ: `[]`) |
| `bot webhook set` | `{ok, bot, result: {url, updated_at, verification}, secretHint, secretGenerated, secretToken?}` |
| mọi lỗi | `{"error": "…"}`, mã thoát 1 |

`tokenHint` và `secretHint` hiện 4 ký tự cuối (`…a1b2`).

## Nhận tin: polling hoặc webhook

Zalo có hai cách và chúng loại trừ nhau: `getUpdates` không hoạt động khi đã đặt webhook (chạy `bot webhook delete` trước). **Polling chỉ dùng khi phát triển và thử nghiệm; khi chạy thật hãy dùng webhook.** Zalo không giữ hàng đợi cho bot: một sự kiện chỉ được giao cho lần gọi `getUpdates` đang mở lúc nó xảy ra, và sự kiện đến giữa hai lần gọi sẽ mất.

- **Polling** — `bot poll` thực hiện một lần gọi long-poll và in những gì Zalo trả về. Hết thời gian chờ mà không có sự kiện (mã 408 của Zalo, hoặc mã 504 cổng của Zalo trả khi chờ quá lâu) là danh sách rỗng, không phải lỗi. Sự kiện gửi tới lúc không có `bot poll` nào đang chạy sẽ không được giao sau.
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
| 400 | Request sai | không thử lại (`deleteWebhook` khi chưa đặt webhook: `removed: false`) |
| 401 | Token không hợp lệ hoặc đã bị đặt lại | đăng nhập lại: `bot login --bot <tên>` |
| 403 | Lỗi hệ thống của Zalo | thử lại sau |
| 404 | Không có phương thức này | `getWebhookInfo` khi chưa đặt webhook: `url: null` |
| 408 | `getUpdates` không có sự kiện | `bot poll` trả `[]` |
| 502 / 504 | Cổng của Zalo kết thúc một lần chờ `getUpdates` | `bot poll` trả `[]`; daemon gọi lại ngay |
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

## Trong daemon của tài khoản: kênh bot

Daemon MCP của một tài khoản (`mcp start`) có thể chạy các Zalo Bot của tài khoản đó, bên cạnh phiên cá nhân: tin người ta gửi cho bot đến các agent của tài khoản như mọi tin khác, và agent trả lời trong cuộc trò chuyện của bot bằng `zalo_send_message`. Bot thuộc về một tài khoản: không có bot nào không có tài khoản, và phiên đăng nhập của chính tài khoản quyết định bot có chạy hay không.

**Không có khối `bots` thì không gì thay đổi.** Khi không có (trong chính sách của tài khoản hay `mcp-config.json`), không worker nào khởi động và mọi đường đi như trước.

### 1. Gắn bot vào tài khoản (admin API)

Token đến tài khoản qua admin API (thông tin xác thực admin, không bao giờ của agent), chỉ trong body:

```
POST   /zalo/admin/access/<ownId>/bots/check  {"token": "<token>"}: bot mà token thuộc về, trước khi gắn (không lưu gì)
POST   /zalo/admin/access/<ownId>/bots        {"bot": "shop", "token": "<token>", "webhookSecret": "<8-256 ký tự>"?, "check": true?}
GET    /zalo/admin/access/<ownId>/bots        các bot và cách mỗi bot chạy (trạng thái của daemon; `running: false` khi không có daemon)
POST   /zalo/admin/access/<ownId>/bots/shop/reclaim   lấy lại bot từ một ứng dụng khác đã đặt webhook của nó
DELETE /zalo/admin/access/<ownId>/bots/shop   gỡ bot (webhook ở Zalo được xóa trước, cố gắng hết mức; không bao giờ khi ứng dụng khác đang giữ nó)
```

`POST` kiểm tra token bằng `getMe` (trừ khi `check` là `false`; lỗi 401 của Zalo thành `400 BOT_TOKEN_INVALID`), niêm phong nó trong thư mục tài khoản (`accounts/<ownId>/bots.json`, cạnh các bí mật khác của tài khoản; kho của `bot login` là riêng) và báo cho daemon đang chạy. Trả `201` cho bot mới, `200` cho token mới cùng tên (sau khi đặt lại trong Zalo Bot Creator), với `{bot, botId, name, accountType, canJoinGroups, tokenHint, webhookSecretHint, linkedAt, tokenAt, updatedAt, replaced, checked, applied}`. Không phản hồi, dòng log, sự kiện hay mục nhật ký nào chứa token hay secret. Một tài khoản gắn tối đa 10 bot (gói miễn phí của Zalo cho 3 bot mỗi tài khoản Zalo). Lần gắn đầu tiên và một token mới là hành động của chủ tài khoản: bot được nhận về daemon này kể cả khi một ứng dụng khác đang giữ webhook của nó, và dấu bị chiếm (nếu có) được xóa.

`POST …/bots/check` đọc bot đứng sau một token trước khi gắn, để tên dùng khi gắn có thể mặc định là tên Zalo của chính bot: gọi `getMe` và trả `200 {botId, name, accountType, canJoinGroups, suggestedBot, linkedAs}`. `name` là tên Zalo của bot (`account_name`); `suggestedBot` là tên bot tạo từ đó (bỏ dấu, chữ thường, các từ nối bằng `-`, tối đa 32; `null` khi không còn gì, ví dụ tên chỉ có emoji); `linkedAs` là tên mà cùng bot đó (theo `botId`) đã được gắn trên tài khoản này, nếu không thì `null`. Không lưu gì, không báo cho daemon, và token không có trong phản hồi hay dòng log nào. `400 INVALID_BOT_TOKEN` khi thiếu token hoặc sai dạng, `400 BOT_TOKEN_INVALID` khi Zalo từ chối (401), `502 BOT_CHECK_FAILED` cho lỗi khác của `getMe`. Khi gắn (`POST …/bots`), phản hồi cũng có tên Zalo của bot ở `name`.

`POST …/bots/<bot>/reclaim` lấy lại một bot ở trạng thái `taken_over`: yêu cầu được ghi vào hồ sơ của bot, daemon đang chạy đặt lại chế độ của bot ở Zalo một lần nữa (`setWebhook` hoặc `deleteWebhook`, bất kể ai đang giữ webhook), và phản hồi là trạng thái mới của bot (`{bot, state, …, reclaimed: true, applied}`; chờ tối đa 10 giây để bot rời `taken_over`). Khi không có daemon, `applied` là `false` và yêu cầu được thực hiện lúc daemon khởi động. `404 BOT_NOT_FOUND` cho bot chưa gắn. Một dòng nhật ký (`bot.reclaim`, chỉ tên bot).

### 2. Cách bot chạy (khối `bots`)

```json
"bots": {
  "shop": {
    "mode": "webhook",
    "handler": "companion",
    "enabled": true,
    "pollTimeout": 30,
    "webhookUrl": "https://edge.example.com/hooks/zbot/<ref>",
    "pacing": { "perChat": "1s", "perBot": 10 },
    "quota": { "monthly": 3000, "warnAt": 0.8 },
    "name": "Bot Shop",
    "followUpMinutes": 15
  }
},
"botEvents": { "url": "https://edge.example.com/engine/bot-events" }
```

| Khóa | Mặc định | Ý nghĩa |
|---|---|---|
| `mode` | `webhook` khi có `webhookUrl`, nếu không thì `poll` | `webhook` (chạy thật): Zalo gửi tới `webhookUrl` (một edge bạn chạy), nơi xếp hàng các sự kiện; engine kéo chúng từ `botEvents.url`. `poll` (chỉ để phát triển và thử nghiệm): engine gọi `getUpdates` (webhook ở Zalo được xóa trước); Zalo không giữ hàng đợi, nên sự kiện đến giữa hai lần poll, hay lúc các bot đang nghỉ, sẽ mất |
| `handler` | `companion` | ai nhận tin của bot: `companion` (agent companion của tài khoản; không có thì bảng tuyến quyết định), `agent:<slug>`, hoặc `routes` (bảng tuyến, với điều kiện `channel`). Khi tắt định tuyến, mọi agent đều thấy chúng, như mọi tin |
| `owners` | `[]` | mã của chủ tài khoản như bot thấy (mã riêng của bot, tối đa 10; bảng điều khiển cho chủ tự chọn mình trong số người vừa nhắn bot). Tin của chủ gửi bot được tính là của chủ với các tuyến (`senders: owner`); người khác là người dùng bot |
| `enabled` | `true` | `false` giữ bot đã gắn nhưng không chạy |
| `pollTimeout` | `30` | số giây Zalo giữ một lần gọi `getUpdates` (mặc định của chính Zalo), 1-50; giá trị lớn hơn được giữ ở 50 (cổng của Zalo kết thúc lần chờ từ khoảng 60 giây trở lên bằng HTTP 504) |
| `webhookUrl` | không có | URL https mà `setWebhook` đăng ký (cần ở chế độ webhook) cùng `webhookSecret` của bot |
| `pacing.perChat` | `1s` | tối thiểu khoảng này giữa hai lần gửi trong một cuộc trò chuyện (`0`: không) |
| `pacing.perBot` | `10` | tối đa số lần gửi mỗi giây cho mỗi bot |
| `quota.monthly` | `3000` | số lần gửi mỗi tháng của bot (Zalo Basic); đặt theo gói Zalo của bạn |
| `quota.warnAt` | `0.8` | tỷ lệ hạn mức chuyển trạng thái sang `warning` |
| `name` | không có | tên bot mà mọi người thấy (đặt trong Zalo Bot Creator; `getMe` chỉ cho handle `bot.…`), 1-100 ký tự. Trong nhóm, lời nhắc "@<tên>" ở đầu tin được bỏ ra trước khi đọc lời gọi, và tin trả lời của bot lặp lại trong các cuộc trò chuyện của tài khoản được nhận ra nhờ tên này (bên dưới) |
| `followUpMinutes` | `15` | 0 (tắt) đến 120: tin trong cuộc trò chuyện của bot không gọi ai sẽ quay về agent vừa trả lời người đó ở đó trong chừng ấy phút (`route.by: "followUp"`, bên dưới) |

Bên cạnh các bot, khối này nhận **`kickedNotice`** `{chat, owner, ownerSignedOut, timeZone}` (không phải bot: tên bot viết
thường), các câu chế độ chỉ-thông-báo gửi khi tài khoản đang mở ở nơi khác (bên dưới), mỗi câu 1-2000 ký tự.
`ownerSignedOut` là câu gửi chủ tài khoản khi tài khoản đã bị đăng xuất (không đặt: dùng `owner`). `{account}` là tên
tài khoản và `{since}` là lúc bắt đầu (`HH:mm dd/MM` theo `timeZone`, một múi giờ IANA như `Europe/Berlin`; không đặt:
`Asia/Ho_Chi_Minh`; múi giờ không hợp lệ bị từ chối). Không đặt thì dùng mặc định (tiếng Anh): `chat` "The assistant is
paused for now. Your message has been received.", `owner` "Zalo account {account} is open somewhere else, so the
assistant stopped at {since}. Sign the account in again to resume."

Đó là khóa `bots` của chính sách chạy (chính sách riêng của tài khoản; cả khối là một khóa) hoặc `bots` của `mcp-config.json` (hoặc `accounts.<ownId>.bots`); `botEvents` cũng vậy. Thay đổi có hiệu lực ngay. Khối có lỗi thì không bot nào chạy và `GET …/bots` nói lý do (`error`).

### 3. Daemon làm gì

- **Tiến trình riêng.** Các vòng nhận tin chạy trong một tiến trình con do daemon tạo (`zbot-worker.js`), nên Bot API chậm không bao giờ giữ listener cá nhân. Nó kết thúc cùng daemon. Daemon giữ kho, bộ đệm của agent, định tuyến và webhook.
- **Gắn với phiên đăng nhập còn tốt.** Khi phiên của tài khoản ổn (đang kết nối, hoặc đỗ theo nhu cầu), các bot chạy. Khi phiên hỏng (`login_needed`), bị đăng xuất, nhường cho phiên khác hoặc bị đá ra, chúng không làm gì: không `getUpdates`, không kéo sự kiện từ edge (edge giữ chúng), không gửi (`BOT_IDLE`). Trạng thái nói lý do (`reason`: `login_broken`, `signed_out`, `yielded`, `kicked`); chúng chạy lại khi phiên ổn trở lại. Tài khoản theo nhu cầu đang đỗ không đánh thức socket Zalo vì bot: bot không cần socket.
- **Chỉ thông báo khi tài khoản đang mở ở nơi khác** (`kicked`, `yielded`, `signed_out`, khi daemon vẫn chạy). Các bot vẫn nhận (poll, hoặc kéo từ edge) và mọi cập nhật vẫn được lưu như thường, nhưng không giao cho agent nào và không agent nào được gửi (`BOT_IDLE`). Thay vào đó: mỗi cuộc trò chuyện nhắn cho bot nhận `kickedNotice.chat` một lần trong cả đợt gián đoạn (không bao giờ là cuộc của chủ), và các cuộc của chủ với bot (cuộc nhắn riêng của các id trong `owners` của nó) nhận `kickedNotice.owner` khi bắt đầu và thêm một lần sau 30 phút nếu vẫn chưa xong. Thông báo được gửi dạng văn bản thường, theo nhịp gửi, tính vào hạn mức và được lưu như mọi tin gửi. Các tin được giữ lại, tối đa 2.000, và giao cho agent theo thứ tự khi phiên ổn trở lại, gắn `recovered: true` và `catchUp: true` với `timestamp` gốc (webhook gửi chúng sau mọi sự kiện trực tiếp). Đợt gián đoạn (lúc bắt đầu, các cuộc đã báo, số thông báo đã gửi chủ, các tin đang giữ) được niêm phong cùng trạng thái bot, nên khởi động lại không lặp thông báo và không mất tin. `GET …/bots` cho biết: `gate: {open: false, reason, noticeOnly: true, since}`. Daemon always-on bị phiên khác đá ra không còn kết thúc (mã thoát 3) khi có bot đang chạy: nó ở lại chỉ cho các bot, không có socket Zalo, không bao giờ kết nối lại hay thử lại, mọi yêu cầu cần tài khoản bị từ chối (`KICKED`), trạng thái tài khoản và `kicked.json` như trước (chủ, 2026-12-09). Khởi động lại thì lấy lại tài khoản. Không có bot thì nó kết thúc như trước. Daemon được khởi động khi `kicked.json` (hoặc `revoked.json`) của tài khoản còn đó (build lại, sập, khởi động lại máy) không mở kết nối Zalo nào và lên đúng như vậy, cho tới khi lấy lại: `start`/`restart` của fleet controller với tài khoản đó, `fleet start|restart --take-back <tài khoản>`, `ZALO_TAKE_BACK=1`, hoặc một lần đăng nhập hay thêm bằng QR.
- **Lease.** Ở chế độ lease, chỉ engine giữ lease của tài khoản chạy bot của nó; cập nhật lấy về đúng lúc lease hết thì không được lưu (người giữ tiếp theo tiếp quản).
- **Poll nối tiếp nhau.** Ở chế độ poll, lần `getUpdates` sau được mở ngay sau mỗi lần trả lời (có cập nhật, mã 408 của Zalo, hay mã 504/502 của cổng), không nghỉ: Zalo chỉ giao sự kiện cho lần gọi đang mở lúc nó xảy ra. Chỉ lỗi thật (không trả lời, 403, mã 5xx khác) mới chờ: 1 giây, gấp đôi tới 5 giây. Luồng sự kiện của edge (chế độ webhook) chờ 1 giây, gấp đôi tới 60 giây (edge giữ các sự kiện). Lỗi 401 dừng bot đó (`tokenState: "invalid"`) cho tới khi gắn token mới.
- **Một ứng dụng khác chiếm bot.** Mỗi bot chỉ có một URL webhook ở Zalo, và một lệnh `setWebhook` mới (của ứng dụng hay công cụ tạo bot khác được đưa token) thay thế nó mà không báo cho bên đang giữ; `getWebhookInfo` (`url`, `updated_at`) là cách duy nhất để thấy. Daemon không bao giờ giành lại:
  - trước khi đặt chế độ (`setWebhook`, hoặc `deleteWebhook` cho polling) nó đọc `getWebhookInfo`. Một URL không phải của nó (`webhookUrl` của bot, hoặc URL nó đăng ký gần nhất) dừng bot ngay: trạng thái `taken_over`, lý do `another_app`, không đặt hay xóa gì ở Zalo. Chỉ lần gắn đầu tiên, một token mới hoặc `reclaim` mới thay webhook của ứng dụng khác;
  - khi bot đang chạy nó đọc `getWebhookInfo` mỗi 5 phút (± 30 giây), và ngay khi 30 phút không có cập nhật nào sau khi từng có. URL lạ dừng bot; ở chế độ webhook, không có URL nào (đọc hai lần cách nhau 60 giây) cũng vậy (ứng dụng khác dùng polling sẽ xóa webhook);
  - ở chế độ polling, một lần `getUpdates` bị từ chối (không phải 401, 408 hay gateway hết giờ) cũng đọc `getWebhookInfo`, tối đa mỗi phút một lần; có webhook thì bot dừng, và webhook đó không bao giờ bị xóa;
  - dấu này được giữ trong hồ sơ niêm phong của bot (`takenOver: {at, host}`, chỉ tên máy chủ của URL kia, không bao giờ có đường dẫn hay tham số), nên khởi động lại vẫn dừng. Gỡ một bot đang bị ứng dụng khác giữ thì webhook của nó được để nguyên. Token đã đưa cho ứng dụng khác vẫn dùng được ở đó cho tới khi được đặt lại trong Zalo Bot Manager.
- **Nhận tin.** Mỗi cập nhật thành một tin trong cuộc trò chuyện `zb:<bot>:<chat>` (mã tin `zb:<bot>:<message_id>`), với `channel: {kind: "bot", bot, botId, event}`; `senderId` là mã Zalo cấp riêng cho bot (không phải mã của người đó trên tài khoản). Tin được chống trùng, lưu cùng cuộc trò chuyện (Bot API không giữ lịch sử: đây là bản duy nhất), ảnh, giọng nói hay tệp được tải ngay (URL tệp của Zalo có thể hết hạn) vào thư mục media của cuộc trò chuyện, rồi giao cho agent theo `handler` của bot; webhook của tài khoản nhận nó như mọi tin. Tin nhóm (beta: Zalo chỉ gửi tin nhắc tới bot và tin trả lời bot) được tính là tin nhắc tới tài khoản. `message.unsupported.received` (Zalo giữ lại nội dung của người gửi trong nhóm được bảo vệ) đến với `type: "unsupported"`, `unsupported: true` và `text` rỗng: được lưu và liệt kê, không bao giờ là một lời gọi, nên không đánh thức bên trả lời nào (handler của bot, một luồng hay Companion của tài khoản), và không có lỗi.
- **Lời gọi trong nhóm sau lời nhắc bot.** Zalo đặt lời nhắc trong nội dung tin (`@Bot Shop #dev …`), nên lời gọi của tin nhóm được đọc khi đã bỏ lời nhắc ra: theo `name` của bot khi đã đặt (có hoặc không có chữ "Bot " ở đầu), nếu không thì "@Bot" và các từ của tên ngay sau (tối đa 4, dừng trước từ bắt đầu bằng `@` hoặc `#` hay kết thúc bằng `:`). "@Bot Shop @dev …", "@Bot Shop dev: …" và "@Bot Shop #dev …" đều gọi `dev`. Chú thích của một liên kết (chữ gõ kèm liên kết) là phần đầu nội dung của nó, nên lời gọi gửi kèm liên kết cũng được tính.
- **Tên nhóm và người gửi.** Zalo không gửi tên nhóm cho bot. Nhóm của bot được đặt tên "<tên bot> group N" (N: thứ tự bot nghe từ các nhóm của nó lần đầu; "Bot group N" khi không có `name`) cho tới khi biết tên tốt hơn: khi tài khoản cũng ở trong nhóm đó, cùng một tin thấy ở đó trong vòng một phút (lời nhắc bot, hoặc tin bot tự gửi) cho nhóm của bot tên của nhóm ấy, và theo khi nhóm đổi tên. Tin trong cuộc trò chuyện của bot ghi người gửi bằng tên Zalo cho trong bản cập nhật (`senderDisplayName`); id theo bot không bao giờ được tra trên tài khoản cá nhân. `zalo_search_threads` tìm được cuộc trò chuyện của bot theo tên.
- **Tiếp nối.** Bot API không cho dữ liệu trả lời hay trích dẫn, nên tin không gọi ai (không trigger, `@agent` hay `#từ`) quay về agent vừa trả lời người đó trong cuộc trò chuyện ấy (trong nhóm: người gửi tin mà agent trả lời, theo `forMsgId`, nếu không thì người gửi tin cuối) trong `followUpMinutes` của bot, trước bảng định tuyến và handler của bot: `route.by: "followUp"`. Lời gọi rõ ràng vẫn thắng; quá thời hạn thì theo thứ tự thường; agent đã tắt chuyển tiếp như mọi tin cho nó (Trợ lý trước, `by: "fallback"`, `calledBy: "followUp"`). Chỉ giữ trong bộ nhớ (ai trả lời ai, lúc nào; không nội dung).
- **Tin trả lời của bot trong các cuộc trò chuyện của tài khoản.** Khi chủ tài khoản nhắn bot từ chính tài khoản này, mỗi tin trả lời của bot cũng đến các cuộc trò chuyện cá nhân của tài khoản, như tin từ bot. Tin như vậy (tin riêng, người gửi mang `name` của bot, hoặc khi chưa đặt thì một tên bắt đầu bằng "Bot ", nội dung là tin bot vừa gửi trong một phút qua) được lưu nhưng không giao cho agent như tin mới; người gửi đó được nhận là bot từ đó trở đi (cho tới khi daemon khởi động lại).
- **Gửi.** `zalo_send_message` với threadId `zb:` đi qua bot: `text` (Markdown và các thẻ `{red}x{/red}`, trừ khi `format: "plain"`, được chuyển đổi tại đây như tin của chính tài khoản và gửi kèm `text_styles`, không bao giờ dùng `parse_mode`; quá 2000 ký tự theo cách Zalo đếm, đơn vị UTF-16, thì tách thành nhiều tin, không bao giờ cắt giữa một emoji), `files`/`filePath` (JPEG/PNG/WebP qua `sendPhoto` với text làm chú thích, hoặc, vì chú thích không có định dạng, văn bản có định dạng đi trước thành tin riêng; `.aac` qua `sendVoice`, các loại khác được chấp nhận qua `sendFile`), `voiceUrl`, và `sticker` là mã sticker. Mỗi lần gửi chờ tới lượt theo nhịp gửi, được tính vào hạn mức tháng và được lưu cùng agent đã gửi. Bị từ chối trước khi hỏi Zalo: `BOT_UNSUPPORTED` (trích dẫn, nhắc tên, thẻ liên kết hay danh thiếp, video, thẻ ngân hàng, chuyển khoản QR, mức khẩn; mọi công cụ trừ gửi và đọc), `BOT_NO_CONTACT` (chưa ai trong cuộc trò chuyện đó nhắn cho bot: Zalo chỉ cho bot nhắn người đã nhắn nó), `BOT_IDLE`, `BOT_QUOTA` (đã dùng hết hạn mức tháng). Từ Zalo: 401 `BOT_TOKEN_INVALID`, 422 `BOT_NOT_ALLOWED`, 423 `BOT_CONTENT_REFUSED` (không thử lại), 429 `BOT_QUOTA` (không gửi cho tới tháng sau), 403, 503 hay không trả lời thì thử ba lần, rồi `BOT_UNAVAILABLE`.
- **Đang gõ.** `zalo_conversation {action: "typing", threadId: "zb:…"}` hiện bot đang gõ trong cuộc trò chuyện đó (`sendChatAction`), bị từ chối bằng `BOT_IDLE` như khi gửi lúc đăng nhập không ổn; thử một lần, không tính vào hạn mức. Các thao tác khác của công cụ này là `BOT_UNSUPPORTED`.
- **Đọc.** `zalo_get_messages`, `zalo_wait_for_message`, `zalo_mark_read`, `zalo_search_messages`, `zalo_view_media` và các danh sách cuộc trò chuyện dùng được cho cuộc trò chuyện của bot; `zalo_get_history` chỉ đọc kho. `zalo_wait_for_message` trên cuộc trò chuyện của bot không có `since` trả về ngay những tin chưa đọc đang chờ ở đó theo `consumer` của bên gọi. Lần gửi báo đúng `threadType` của cuộc trò chuyện (`group` cho nhóm của bot). `zalo_inbox route_test` trên cuộc trò chuyện `zb:` quyết định như tin thật (bỏ lời nhắc, chủ bot, handler và tiếp nối; không có `senderId`: chủ bot). `zalo_official` `bot me` trên bot liên kết với tài khoản đọc `getMe` qua kho bot của tài khoản (`canJoinGroups`, `accountType`) và giữ câu trả lời trong bản ghi của bot.
- **Trạng thái và sự kiện.** `GET …/bots` cho `state` của mỗi bot (`polling`, `webhook`, `idle` kèm `reason`, `taken_over` kèm `reason: "another_app"`, `token_invalid`, `backoff`, `error`, `disabled`, `not_linked`, `not_configured`), `mode`, `handler`, `tokenState`, `lastEventAt`, `lastPullAt`, `webhook` (kết quả kiểm tra của Zalo), `webhookCheckedAt` (lần `getWebhookInfo` gần nhất), `appliedAt` (lần gần nhất daemon này đặt chế độ ở Zalo), `takenOver` (`{at, host}` hoặc null; `host` null khi webhook bị xóa), `quota {month, used, limit, state}`, `users` (số người đã nhắn bot; gói miễn phí của Zalo: 50 mỗi bot) và `pacing` đang áp dụng, kèm `defaults`. Mỗi thay đổi trạng thái của bot là một sự kiện `bot` `{event: "bot", accountId, bot, state, previous, reason?, mode, tokenState, quota?, takenOver?, at}` (`takenOver` chỉ trên webhook của tài khoản, khi trạng thái là `taken_over`; tên máy chủ đọc từ `GET …/bots`) trên webhook của tài khoản và luồng của fleet controller (`GET /zalo/admin/events`). Log của daemon có một dòng cho mỗi tin bot đã lưu (cuộc trò chuyện và nơi tin được giao: `agent <slug>` hay các luồng; không bao giờ có nội dung), và nói rõ mỗi cập nhật bị bỏ qua hoặc không lưu được: bị lặp, của một bot daemon không chạy, còn chờ trong hàng khi các bot đang nghỉ, lưu muộn (quá 60 giây); `stream.lastPullAt` của luồng sự kiện cho lần kéo gần nhất từ edge (bot webhook).

### 4. Chế độ webhook: luồng sự kiện của edge

Zalo gửi mỗi cập nhật tới `webhookUrl` kèm `X-Bot-Api-Secret-Token`; edge của bạn kiểm tra nó, trả 2xx ngay và xếp hàng sự kiện theo tài khoản. Engine kéo từ `botEvents.url` bằng các POST JSON có ký (`Authorization: Bearer <secret>`, `X-Zalo-Signature: sha256=<HMAC của body>`, secret ký webhook của tài khoản, như webhook của nó):

```
{"op": "pull", "accountId": "<ownId>", "after": "<event id>"|null, "waitSec": 25, "bots": ["shop"]}
   -> {"events": [{"id": "<event id>", "bot": "shop", "update": {event_name, message}}]}
{"op": "ack", "accountId": "<ownId>", "upTo": "<event id>"}
```

Sự kiện chỉ được xác nhận khi đã lưu; sự kiện chưa lưu (phiên đăng nhập hỏng, kho lỗi) vẫn nằm trong hàng đợi của edge. Để sự kiện được xử lý ngay, edge gọi `POST /zalo/admin/accounts/<ownId>/bots/wake` của fleet controller sau khi xếp hàng: daemon đang chạy kéo ngay (`200`); daemon đã dừng được khởi động (`202`); `409 BOT_IDLE {reason}` khi phiên đăng nhập không ổn, tài khoản bị đá ra, hoặc bị dừng có chủ ý (`reason: "stopped"`: `stop` của admin API, giữ nguyên cho tới `start`) (sự kiện chờ; sự kiện bot không bao giờ giành lại tài khoản từ phiên khác, cũng không khởi động tài khoản bị dừng có chủ ý). Daemon đang chạy mà tài khoản đang mở ở nơi khác vẫn kéo sự kiện (`200`: chỉ thông báo).

## Giới hạn của Bot API

Không có lịch sử tin nhắn, thu hồi, sửa, thả cảm xúc, xác nhận đã đọc, trích dẫn hay nút bấm; nhóm đang ở giai đoạn beta (bot được thêm vào nhóm chỉ nhận tin nhắc tới bot và tin trả lời tin của bot). Các lệnh `bot` không lưu gì về tin bot gửi hay nhận (`bot poll` in các cập nhật và chỉ có vậy); daemon của tài khoản chạy bot thì lưu cả hai (ở trên).
