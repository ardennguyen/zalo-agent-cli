# Sync qua MCP

[English](mcp-sync.md)

Engine cung cấp 39 MCP tool, bao gồm `zalo_sync` và `zalo_sync_status` (có từ
`@ardennguyen/zalo-agent-cli` v2.1.0+ và `@ardennguyen/zalo-mcp` v2.0.0+).
`mcp start --account <ID>` (hoặc `ZALO_ACCOUNT=<ID>`) ghim tiến trình vào đúng
tài khoản đã đăng ký lúc khởi động và qua các lần reconnect; hai tool sync chỉ
dùng runner và khóa của tài khoản đó, không nhận tham số đổi tài khoản theo
từng request.

## Cách dùng

> **3.0 đã đổi hợp đồng MCP.** Từ `zalo-agent-cli` 3.0.0 (wrapper `zalo-mcp` 2.1.0), mọi tool gọi id tin nhắn là `msgId` và id người dùng là `userId` (không còn `id`, `messageId` hay `uid`), `threadType` là `"dm"` hoặc `"group"` (số bị từ chối), và mọi id là chuỗi. Bản thân `zalo_sync` không đổi; phần còn lại xem mục usage notices của 3.0.0 trong CHANGELOG.

Ngoài `messages` và `reactions`, `stage` nhận `cloud` (đi qua chỉ mục zCloud, như `sync-cloud`; `full: true` đi lại từ đầu; một lần "xóa cuộc trò chuyện" mà hàng đợi ghi là do một thiết bị của tài khoản thực hiện cũng xóa các tin đã lưu của hội thoại đó tới tin mốc, như sự kiện xóa trực tiếp; xem trước từ terminal bằng `sync-cloud --full --dry-run`), `media` (tải các tệp đính kèm mà lần khôi phục đã ghi, như `sync-media`: `threadId`, `kinds`, `days`, và `limit` số tệp lần này; mọi tệp đều được yêu cầu tải bất kể tuổi, như `sync-media`: tệp cũ có trong chỉ mục zCloud được lấy từ zCloud khi khóa cloud của tài khoản đã được lưu (lần đăng nhập hoặc `cloud key setup` lưu nó), nếu không thì từ máy chủ Zalo, và một tệp chỉ bị tính là đã mất sau một lần 404 thật; khóa cấp lúc chạy chỉ dùng được từ terminal, `sync-media --from-zcloud --key-stdin`/`--key-prompt`; stage dừng lại trước khi ổ đĩa xuống dưới `quota.minFree` hoặc tài khoản vượt hạn mức, và để phần còn lại ở trạng thái chờ) và `boards` (ghi chú, ghim, bình chọn, nhắc hẹn, như `sync-boards`: `threadId`, `limit` số hội thoại; hội thoại tài khoản không còn có thì bỏ qua, hội thoại Zalo trả lời là không có bảng tin cho tài khoản thì tính `gone` và bỏ khỏi các lượt sau cho tới khi nó quay lại; kết quả cho `done`, `gone`, `skipped`, `failed` và `rateLimited`: stage chỉ `partial` khi có lỗi thật hoặc dừng vì giới hạn tần suất). Chỉ `messages` cần xác nhận trên điện thoại; tham số không thuộc stage đã chọn bị từ chối.

Chỉ gọi `zalo_sync` khi chủ tài khoản yêu cầu đồng bộ rõ ràng. Kết quả coverage
hoặc tìm kiếm thiếu tin tự nó không cho phép gửi yêu cầu xác nhận tới điện thoại.

```json
{"requestId":"restore-october-1","stage":"messages","from":"2026-10-01"}
```

Tool trả ngay `jobId`, `state: "running"` và `phoneConfirmationRequired: true`.
Báo chủ tài khoản xác nhận trong ứng dụng Zalo trên điện thoại. Gọi
`zalo_sync_status` với `{"jobId":"<jobId vừa nhận>"}` mỗi vài giây. Bỏ jobId để
xem job mới nhất hoặc `{"state":"idle"}`. Job messages còn có `eventLoop` (`maxMs`,
`p99Ms`): lâu nhất mà event loop của daemon phải chờ trong lúc job chạy. Con số này thấp vì
restore giải mã và lưu các lô trong một worker thread riêng; `store` trong kết quả cho biết
các lô được lưu ở đâu, bao nhiêu transaction và transaction dài nhất.

`progress` cho biết job đang ở đâu, dưới dạng dữ liệu (để client vẽ thông báo): `phase`
(`waiting-for-phone`, `preparing`, `running`, `paused` khi Zalo trên điện thoại đang nghỉ,
rồi `done`, `nothing-to-do`, `cancelled` hoặc `failed`), `percent` cùng `done` và `total`
(số hội thoại điện thoại đã trả lời; `null` khi chưa biết, không bao giờ đoán), `askedAt`
và `askEndsAt` (lúc hỏi điện thoại và lúc yêu cầu đó hết hạn), `resendAt` (từ lúc nào có thể
hỏi lại bằng `zalo_sync` chỉ với `resend: <jobId>`), `confirmedAt`, `pausedAt`,
`complete` và `code`; thời gian là epoch ms. Các bước media và boards đếm tệp và hội thoại
theo cùng cách.

Messages nhận `days` (số nguyên dương, tối đa 36500) **hoặc** `from` (ngày UTC
hợp lệ YYYY-MM-DD). Bỏ cả hai để lấy mọi lịch sử điện thoại còn giữ. Khoảng
thời gian áp dụng cho tất cả hội thoại, không giới hạn một nhóm. `waitMs` tùy
chọn từ 30000–600000 ms là ngân sách chờ mỗi giai đoạn, không phải toàn job.

Job messages còn nhận `fullResync` (hỏi điện thoại toàn bộ mọi hội thoại, bỏ qua phần các
lần chạy trước đã chốt: chạy lâu, dùng khi cache có vẻ thiếu) và `shardSize` (1 đến 30 hội
thoại mỗi lô, mặc định 30; ít hơn thì lô đầu về sớm hơn và mất ít hơn khi đứt kết nối). Cả hai
bị từ chối với reactions.

Đồng bộ hàng đợi phản ứng:

```json
{"requestId":"reactions-october-1","stage":"reactions","applyRemovals":true}
```

Reactions không có khoảng ngày hay prompt khôi phục trên điện thoại.
`applyRemovals` mặc định true, chỉ áp dụng sự kiện gỡ phản ứng đã nhận vào cache
cục bộ. Không gửi phản ứng hay sửa tin trên Zalo. Kết quả là các bộ đếm runner
và `socketAlive`. Các bước `cloud`, `media` và `boards` bao quát cloud index, tệp đính
kèm và board; trạng thái hội thoại (ghim, lưu trữ, dấu chưa đọc) chỉ được khôi phục
bằng lệnh tổng hợp `zalo-agent sync` của CLI.

## Khi daemon chạy theo nhu cầu (3.0)

Máy chủ `mcp start --http` tạm nghỉ socket khi không có gì cần đến nó (hiện diện theo
nhu cầu, mặc định của 3.0; máy chủ stdio luôn kết nối). `zalo_sync` cần socket: gọi
vào máy chủ đang tạm nghỉ sẽ đánh thức nó và chờ tối đa `presence.warmWait` (10 giây)
cho kết nối; nếu vẫn đang kết nối, lệnh gọi báo lỗi có thể thử lại `WARMING` kèm
`retryAfterSec`. Gọi lại với **cùng `requestId` và tham số** sau số giây đó. Khi một
bước đã chạy, daemon không tạm nghỉ cho đến khi bước đó xong. Mọi tool, kể cả
`zalo_sync_status`, bị từ chối với `YIELDED` khi một phiên khác của cùng lần đăng nhập
đang giữ tài khoản (chủ tài khoản xác nhận `presence resume`) và với `SIGNED_OUT` sau khi
một lần đăng nhập Zalo trên trình duyệt ở nơi khác đã thu hồi lần đăng nhập này (thêm lại tài khoản
bằng QR). Xem
[configuration.vi.md](configuration.vi.md#người-dùng-giới-hạn-luôn-kết-nối-và-hiện-diện-theo-nhu-cầu).

## Kết quả và thử lại

`completed` nghĩa là stage đã trả kết quả, không chứng minh khôi phục đầy đủ.
Kiểm tra `result.reason`, `confirmed`, số tin đã lưu và `zalo_coverage` sau đó.
Phải báo đúng kết quả `partial`, `timeout`, `socket-lost` hoặc chưa xác nhận.
Runner giữ dữ liệu đã nhận; bộ theo dõi job không thêm thao tác ghi database.
Lỗi trả `state: "failed"` và `error`; luôn nhả khóa stage.
Điện thoại từ chối yêu cầu, hủy, đang bận, thiếu dung lượng hoặc đã đăng xuất
cũng làm job thất bại, với lý do đó trong `error` và một mã trong `errorCode`
(`PHONE_REJECTED`, `PHONE_CANCELLED`, `PHONE_BUSY`, `PHONE_LOW_STORAGE`,
`PHONE_SIGNED_OUT`, `PHONE_IDLE`, `PHONE_NOT_CONFIRMED` khi không ai trả lời kịp,
`NO_SPACE` khi ổ đĩa phía này đầy): không khôi phục gì và không
ghi nhận là đã đồng bộ. Chỉ các xác nhận từ điện thoại mới tính là `confirmed`,
và thời gian chờ xác nhận là mười phút.

`zalo_coverage` còn cho biết vì sao nên đồng bộ (`syncReasons`: `COVERAGE_GAPS`,
`QUEUE_OVERFLOW`, `LAST_SYNC_UNFINISHED`, `NEVER_SYNCED`, `UNREADABLE_MESSAGES`, mỗi mục có
`count` và `since`), lần chạy gần nhất (`lastRun`), `sinceLastConnectedMs`, và trong
`unknown` những gì máy chủ này không thể biết.

Dùng `requestId` riêng dài 1–64 ký tự (`A-Z a-z 0-9 . _ : -`) cho lần chạy mới.
Sau timeout phía client, thử lại cùng khóa **và tham số**: khi job còn được giữ,
tool trả job cũ, không khởi động sync hay gửi prompt lần nữa. Đổi tham số với
cùng khóa sẽ báo lỗi. Stage đang bận trả lỗi MCP ngay, không xếp hàng hay tự retry.
Khóa chia theo loại dữ liệu: job `messages` chạy được trong khi job `media` hoặc `cloud`
đang chạy (media không bao giờ chặn tin nhắn văn bản), còn hai job cùng loại vẫn chạy lần lượt.

Process chỉ giữ mười job gần nhất và hai mươi sự kiện tiến độ gần nhất mỗi job
trong RAM. Job, kết quả và chống lặp mất khi restart hoặc bị thay thế. Nếu mất
response khởi động, xem job mới nhất. Sau khi daemon restart, kiểm tra coverage
trước khi quyết định sync lại. Đóng request MCP không hủy job. Không có tool hủy;
không tạo job mới để hủy job cũ. Dừng
daemon ngắt công việc và có thể để lại restore dở. Mất socket thì khác: stage chờ daemon tự kết nối lại (tối đa 120 giây) rồi chạy tiếp, tối đa ba lần, chỉ hỏi điện thoại phần chưa về.

## Kiến trúc và bảo mật

`mcp start` giữ một bộ theo dõi job sync dùng chung cho stdio và HTTP (HTTP tạo MCP
server mới mỗi request nhưng giữ chung bộ theo dõi job). Hai tool chạy đúng các bước
sync của daemon channel CLI, dùng phiên hiện tại cho mỗi lần chạy và giữ chung khóa
stage với việc lấy lịch sử và self-heal (theo loại dữ liệu: các stage dùng socket chạy
lần lượt, `media` và `cloud` mỗi loại chạy song song với chúng). Không thêm login hay WebSocket thứ hai; restore messages lưu các lô qua store worker của
daemon (một worker thread có kết nối database riêng, ghi theo transaction ngắn), nên daemon
vẫn phục vụ trong lúc chạy. Mất socket giữa restore thì chờ daemon tự kết nối lại và chạy tiếp,
tối đa ba lần, rồi mới kết thúc dở, như CLI sync qua daemon.

Tool dùng quyền MCP hiện có: cùng bearer token HTTP cho phép sync; stdio dùng
quyền process cục bộ của client. Không có ranh giới quyền riêng từng bot.
`zalo_sync_status` chỉ đọc, không liên hệ Zalo. Log vẫn ở stderr; job không được
lưu bền vững. Rollback bằng engine đã phát hành trước đó và restart client theo
[hướng dẫn deploy](deployment.vi.md).
