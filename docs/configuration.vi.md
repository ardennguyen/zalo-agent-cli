# Sổ tay cấu hình — `.env`, `mcp-config.json` và các mô hình triển khai nên dùng

> **Trạng thái:** đã đối chiếu với `zalo-agent-cli` `3.0.0`. Mọi tệp nêu ở đây đều có sẵn để sao chép trong [`docs/config-samples/`](config-samples/), và `tests/unit/config-samples.test.js` buộc từng tệp khớp với mã nguồn: mọi khóa `mcp-config.json` đều là khóa trình nạp thực sự gộp, mọi biến môi trường đều được một tệp nguồn đọc, và bộ nhận CRM xác minh được chữ ký do chính bộ gửi webhook tạo ra. Bản tiếng Anh: [`configuration.md`](configuration.md).

Hai loại tệp cấu hình một máy chủ, trả lời hai câu hỏi khác nhau:

| Tệp | Chứa | Định dạng |
|---|---|---|
| `.env` | **Tiến trình chạy ở đâu và thế nào**: thư mục lưu trữ, host, port, token, TLS, URL và khóa webhook. Mọi thứ theo máy, theo tài khoản, và mọi thứ bí mật | các dòng `TEN=giá_trị` |
| `mcp-config.json` | **Máy chủ theo dõi gì và hành xử ra sao**: thread nào, kích thước bộ đệm, thông báo, các consumer OAuth, ghi đè theo tài khoản | JSON |

Bí mật đặt trong `.env` (quyền `0600`), không đặt trong `mcp-config.json`, và không bao giờ đặt trên dòng lệnh: **cờ dòng lệnh hiện cho mọi người dùng trên máy trong `ps`**, biến môi trường thì không.

---

## 1. Mỗi tệp nằm ở đâu và ai đọc nó

| Vị trí | Ai đọc | Dùng cho |
|---|---|---|
| `<CONFIG_DIR>/.env` — mặc định `~/.zalo-agent-cli/.env` | **mọi** lệnh `zalo-agent` / `zalo-mcp` trên máy, từ bất kỳ thư mục nào | cài đặt theo máy: thư mục dữ liệu, `ZALO_AGENT_NO_UPDATE_CHECK`, mặc định cho mọi tài khoản. [`env/config-dir.env`](config-samples/env/config-dir.env) |
| `--env-file <path>` (hoặc `ZALO_ENV_FILE`) | đúng lệnh đó | tệp riêng của một dịch vụ: `/etc/zalo-mcp/<tên>.env`, `--env-file` của container. [`env/lan-server.env`](config-samples/env/lan-server.env), [`env/internet-server.env`](config-samples/env/internet-server.env), [`env/crm-backend.env`](config-samples/env/crm-backend.env) |
| `./.env` trong thư mục làm việc | mọi `zalo-agent` chạy từ thư mục đó | nên tránh: nó lặng lẽ đổi hành vi tùy bạn `cd` đi đâu. Không đặt bí mật ở đây |
| `zalo-mcp/.env` trong thư mục của wrapper | launcher `zalo-mcp`, trước khi khởi động engine | **chỉ port**: [`env/wrapper-folder.env`](config-samples/env/wrapper-folder.env) |
| `EnvironmentFile=` của systemd, `export` trong shell, `-e` của container | tiến trình, như biến môi trường thật | cùng các tên đó; luôn thắng mọi tệp ở trên |
| `<CONFIG_DIR>/mcp-config.json` | `mcp start` (và `mcp wait` / các tool nó phục vụ) | nền chung cho mọi tài khoản trên máy |
| `mcp start --config <path>` | máy chủ đó | cấu hình thứ hai cho một dịch vụ. Phải tồn tại và là JSON hợp lệ, nếu không máy chủ **từ chối khởi động** (thiếu tệp sẽ có nghĩa "theo dõi mọi thread"). Nó thay thế tệp nền và tệp theo tài khoản bên dưới |
| khối `accounts.<ownId>` trong `mcp-config.json` | máy chủ của tài khoản đó | ghi đè theo tài khoản trong một tệp: [`mcp-config/multi-account.json`](config-samples/mcp-config/multi-account.json) |
| `<accountDir>/mcp-config.json` — `~/.zalo-agent-cli/accounts/<ownId>/` | máy chủ của tài khoản đó | tệp theo tài khoản; bị từ chối khi khởi động nếu có mà không đọc được |
| `<CONFIG_DIR>/storage.json` | mọi lệnh đọc hay ghi phiên đăng nhập đã lưu | bộ cung cấp khóa và lớp dkey bảo vệ các file đã lưu (ở cấp trên cùng, hoặc theo từng tài khoản trong `accounts.<ownId>`, ví dụ khóa KMS của một tenant trong `accounts.<ownId>.kms.key`, mà mọi lệnh đều đọc), và `rowMac.verifyOnRead` (`actions` (mặc định) hoặc `off`: thao tác có kiểm tra tin nhắn trong bộ nhớ đệm mà nó tác động với row MAC của tin đó hay không) ([security.vi.md](security.vi.md)); `retention.*` và `quota.*` của bộ nhớ đệm (xem [Hạn mức dung lượng và thời gian lưu giữ](#hạn-mức-dung-lượng-và-thời-gian-lưu-giữ)) và `groups.onLeave` (xem [Rời nhóm](#rời-nhóm-groupsonleave)); không chứa bí mật |

### Thứ tự ưu tiên

**Các tệp môi trường** được gộp mà không ghi đè: nguồn đầu tiên định nghĩa một tên là thắng, theo thứ tự: môi trường tiến trình thật, `--env-file`, `./.env`, `<CONFIG_DIR>/.env`. (`zalo-mcp/.env` được launcher nạp theo cùng cách: chỉ điền các tên chưa có.)

**Một cài đặt** được xác định theo từng tài khoản, cao nhất trước:

1. cờ dòng lệnh (`--http`, `--host`, `--auth`, `--webhook`, …)
2. `TEN_<ownId>` trong môi trường, ví dụ `ZALO_MCP_HTTP_PORT_1000000000000000001`
3. `TEN` trong môi trường
4. `mcp-config.json`, lớp sau đè lớp trước: tệp nền, rồi khối `accounts.<ownId>` của nó, rồi `<accountDir>/mcp-config.json`
5. giá trị mặc định có sẵn

[`env/multi-account.env`](config-samples/env/multi-account.env) minh họa quy tắc 2 thắng 3 trong một tệp.

### Chính sách chạy (đổi trực tiếp, không cần khởi động lại)

Trên tất cả các lớp trên là **chính sách chạy** (runtime policy): những cài đặt mà console hay người vận hành đổi trong lúc
máy chủ đang chạy. Tệp và biến môi trường chỉ được đọc một lần khi khởi động; chính sách được đọc lại ở mỗi lần gọi tool.

| Lớp (thấp nhất trước) | Ở đâu |
|---|---|
| mặc định có sẵn | mã nguồn |
| tệp | `mcp-config.json`, `storage.json` |
| môi trường | `.env`, `--env-file`, `EnvironmentFile` của systemd (chỉ để khởi động: port, địa chỉ bind, `publicUrl`, bộ cung cấp khóa, *tham chiếu* tới thông tin xác thực admin) |
| **chính sách** | theo tenant `<CONFIG_DIR>/tenants/<tenantId>.json` (cho tài khoản của các người dùng thuộc tenant và các tài khoản liệt kê trong `quota.tenant.accounts`), rồi theo người dùng `<CONFIG_DIR>/users/<userId>.json` (cho các tài khoản người đó sở hữu), rồi theo tài khoản `<accountDir>/policy.json` |

Chính sách nhận `confirmMode`, `hiddenChats`, `allowPinArgument`, `ownMyDocuments`, `clientEvents`, `preapproveVoiceToText`, `readMarks`, `routing.*`, `approval.*`, `media.store`, `media.photos`, `media.onOpen.*`, `media.deliver`, `media.inlineMaxBytes`,
`media.allowDeliver`, `media.linkTtl`, `media.tempfileTtl`, `media.linkAuth`, `media.linkRateLimit`,
`media.capability.*`, `media.autoOpen`, `webhook`, `webhookBatchSize`, `webhookMaxAge`, `webhookOwnMoved`, `quota.*`, `retention.*`,
`groups.onLeave`, `presence.*`, `session.renew.*`, `pages.brand`, `bots`, `botEvents` và `logging.supportContent` (chỉ trong chính sách riêng của tài khoản) và các giới hạn `uploads.*` (trừ `uploads.localPaths`, `localPathRoots` và `allowPrivateUrls`) (`presence.alwaysOn.*` chỉ có trong chính sách của tenant hoặc người dùng;
`quota.tenant.*` chỉ có trong chính sách của tenant). Khóa chỉ đọc khi khởi động (`httpPort`, `host`, `publicUrl`, `tls`,
`oauth`, `trustedProxies`, `localPeers`, `admin`, `media.downloadDir`, bộ cung cấp khóa và các tùy chọn của nó, `accounts`) và mọi bí
mật (`webhookSecret`) bị từ chối với `restartRequired`; khóa khác bị từ chối vì không biết. Các tệp được niêm phong bằng
khóa boot của tài khoản (của tenant và người dùng thì bằng `keyring.json` trong thư mục của chúng) và có số phiên bản
(`rev`) tăng sau mỗi lần đổi.

Ba nơi ghi, cùng một cách kiểm tra:

1. **Admin API** trên máy chủ MCP HTTP: `GET|PUT|PATCH /zalo/admin/policy` (tài khoản này),
   `/zalo/admin/policy/<ownId>`, `/zalo/admin/policy/tenants/<tenantId>`, và `GET /zalo/admin/usage`. Nó dùng **thông tin
   xác thực riêng**, không bao giờ là của agent: `Authorization: Bearer <admin token>` hoặc chứng chỉ client
   (`admin.clientCa`). Bearer token MCP, secret OAuth và access token do máy chủ ký đều bị từ chối (401), nên agent không
   bao giờ tự đổi giới hạn của chính nó. `PATCH` là JSON merge patch (`null` xóa một khóa); `PUT` thay cả chính sách.
   `If-Match: "<rev>"` làm lệnh ghi có điều kiện: rev khác thì trả `412` và không đổi gì; phản hồi có `ETag: "<rev>"` và
   các cài đặt đang có hiệu lực. `400` nêu từng khóa sai; `422` liệt kê `restartRequired`. Khi chưa đặt thông tin xác thực
   admin nào thì API không tồn tại (`404`). Cùng thông tin xác thực đó khởi chạy việc xuất dữ liệu của tài khoản máy chủ
   này (`POST /zalo/admin/export/<ownId>`, [deployment.vi.md](deployment.vi.md) "Xuất dữ liệu của tôi"); link tải về theo
   các cài đặt link `media.*`. `GET /zalo/admin/usage` trả lời ngay từ lần đo gần nhất của daemon: số byte của cơ sở dữ
   liệu là số sống; media, uploads và outbox lấy từ một lượt duyệt thư mục của tài khoản chạy ngầm (không bao giờ trên
   event loop của daemon) khi con số đã cũ hơn 10 phút, và được cộng trừ theo mỗi lần tải media và mỗi lần dọn ở giữa hai
   lượt. Daemon đang chạy tự kiểm tra con số của nó mỗi 10 phút và tự duyệt lại khi đã cũ (3.17.0), nên tệp ghi ra bên
   cạnh nó (một lệnh `sync-media` chạy từ dòng lệnh) vẫn được tính mà không cần ai mở trang dung lượng, và con số đã lưu
   mà fleet controller đọc (`quota-state.json`) cũng theo kịp. `usage.measuredAt` (ms tính từ epoch) cho biết lần duyệt thư mục gần nhất, `usage.stale: true` cho biết một lượt
   mới đang chạy; lần gọi đầu tiên sau khi daemon khởi động mà chưa có con số đã lưu thì chờ lượt duyệt đầu tiên.
   `zalo_profile` `usage` và `account status` đọc cùng con số này.
   `?media=days` thêm `mediaByDay: [{day, bytes, files}]` vào tài khoản: ảnh và tệp đã lưu theo ngày UTC của tin nhắn, cũ
   nhất trước (một tệp mà nhiều tin nhắn cùng dùng chỉ tính một lần, vào ngày của tin nhắn mới nhất).
2. **`zalo-agent policy set|unset <key> [<value>] [--tenant <id>|--user <id>] [--if-match <rev>]`** (và `policy get
   [key] [--effective]`): đi qua daemon đang chạy của tài khoản (áp dụng ngay), nếu không thì ghi vào tệp cho lần khởi
   động sau.
3. **Thả tệp** bằng công cụ quản lý cấu hình: ghi tệp dạng JSON thường (`{"policy": {...}}`), ghi nguyên tử. Daemon đang
   chạy nhận trong vòng một giây, kiểm tra và niêm phong với rev kế tiếp. Tệp không hợp lệ được chuyển thành
   `policy.json.rejected` và ghi log, chính sách hợp lệ cuối cùng vẫn giữ nguyên. Daemon không khởi động với tệp chính
   sách không dùng được.

Mỗi thay đổi và mỗi lần từ chối là một dòng trong `<CONFIG_DIR>/policy-audit.log`: khi nào, ai, tệp nào, khóa nào, rev cũ
và mới. Không bao giờ ghi giá trị (URL webhook có thể chứa token) và không bao giờ ghi thông tin xác thực.

Tác dụng ngay của một thay đổi: `media.linkAuth` / `media.capability` thu hồi mọi link media đang mở; `hiddenChats` thu
hồi link vào các chat vừa bị ẩn; `webhook*` chuyển việc gửi sang nơi nhận hoặc cài đặt mới (sự kiện đang xếp hàng vẫn
còn); `quota.*` thấp hơn được kiểm tra ngay.

### Hạn mức dung lượng và thời gian lưu giữ

Daemon đang giữ một tài khoản (`listen` hoặc `mcp start`) đo dung lượng của nó (các trang đang dùng của cơ sở dữ liệu
tin nhắn, các file media, outbox webhook) sau mỗi `retention.purgeEvery` và áp dụng các quy tắc dưới đây. Thấp nhất
trước: mặc định, `storage.json` (cấp trên cùng, rồi `accounts.<ownId>`), `ZALO_RETENTION_MESSAGES[_<ownId>]` /
`ZALO_RETENTION_MEDIA[_<ownId>]`, rồi chính sách chạy.

| Khóa | Mặc định | Ý nghĩa |
|---|---|---|
| `quota.account.limit` | `null` (không giới hạn) | số byte, hoặc `"2GB"` (1 GB = 1024³ byte), hoặc `"unlimited"` (thắng giới hạn của lớp thấp hơn) |
| `quota.tenant.limit`, `quota.tenant.accounts` | không có | chỉ trong chính sách của tenant: một giới hạn chung cho các tài khoản được liệt kê. Trên một host, engine chỉ cộng các tài khoản nó chạy. Một tài khoản thành viên có daemon đang tắt được đo lại ở mỗi lần kiểm tra theo đúng cách daemon đo (số trang đang dùng của cơ sở dữ liệu, đọc bằng chính khóa của nó từ một bản sao tạm, cộng thư mục media), chứ không lấy con số daemon của nó để lại lần cuối; nếu cơ sở dữ liệu không mở được thì dùng kích thước file, và log của daemon ghi rõ đã dùng cách nào. Không ghi gì vào thư mục của tài khoản đó. Với tenant trải trên nhiều host thì console là nguồn sự thật (nó đọc `/zalo/admin/usage` và các sự kiện, rồi đẩy giới hạn cho từng tài khoản) |
| `quota.graceDays` | `45` | số ngày giữ lại sau khi vượt trước khi xóa |
| `quota.warnAt` | `0.8` | tỉ lệ của giới hạn thì gửi `warn` |
| `quota.purgeOrder` | `media-first` | media đã lưu bị xóa trước, còn tin nhắn chỉ bị xóa khi bật `quota.purgeMessages` |
| `quota.purgeMessages` | `false` | `true`: khi vượt giới hạn và media cũ đã hết, tin nhắn cũ nhất cũng bị xóa. `false`: hạn mức không bao giờ xóa tin nhắn |
| `quota.keepMediaDays` | `14` | lần xóa theo hạn mức không đụng tới N ngày gần nhất, cả media lẫn tin nhắn; `0`: không bảo vệ như vậy. `db purge-media` và các quy tắc `retention.*` không xét khóa này |
| `quota.minFree` | `2GB` | dung lượng trống luôn chừa lại trên ổ đĩa chứa dữ liệu và media của tài khoản: số byte, hoặc `"2GB"`, hoặc `0` để tắt. `ZALO_STORAGE_MIN_FREE` thắng nó, rồi tới chính sách chạy, rồi `storage.json`. Xem [chừa chỗ trước khi tải](#chừa-chỗ-trước-khi-tải-quotaminfree) |
| `retention.messages` | `keep` | `keep`, hoặc `<N>d`: tin nhắn từ N ngày tuổi trở lên bị xóa |
| `retention.media` | `keep` | `keep`, hoặc `<N>d`: file media của tin nhắn từ N ngày tuổi trở lên bị xóa (tin nhắn vẫn giữ) |
| `retention.leftovers` | `keep` | `keep`, hoặc `<N>d`: file đã lưu mà không tin nhắn nào dùng bị xóa khi file từ N ngày tuổi trở lên. Xem [file không tin nhắn nào dùng](#file-không-tin-nhắn-nào-dùng-retentionleftovers) |
| `retention.outboxDead` | `30d` | lượt gửi webhook đã chết bị xóa sau thời gian này |
| `retention.purgeEvery` | `6h` | daemon kiểm tra bao lâu một lần (ít nhất `1m`); `fleet purge` (chạy theo timer) yêu cầu daemon nào chưa kiểm tra trong khoảng gấp đôi thời gian này chạy ngay, và tự xóa cho tài khoản không có daemon |
| `quota.user.limit` | không có | trong chính sách tenant (mặc định cho mỗi người dùng) hoặc của người dùng: phần của người dùng, cộng trên các tài khoản nó sở hữu ở máy này; vượt mức thì mỗi tài khoản nhả phần của mình trong lượng vượt như với tenant (sự kiện mang `scope: "user"`, `userId`) |
| `retention.mediaTempCap` | không có | số byte, hoặc `"1GB"`: dung lượng tối đa của các bản giải mã tạm (`deliver: "tempfile"`); vượt mức thì bản cũ nhất bị xóa trước. Thư mục tạm là của cả máy, nên giới hạn tính bản tạm của mọi tài khoản |

**Vượt giới hạn thì vẫn tiếp tục lưu đệm.** Daemon gửi sự kiện `storage_quota` tới webhook (`listen` in ra, và
`mcp start` còn đưa chúng tới client MCP dưới dạng sự kiện hệ thống trong `zalo_get_messages` / `zalo_wait_for_message`):
`{event: "storage_quota", accountId, scope: "account"|"tenant", tenantId?, level, usedBytes, limitBytes, overReason,
overSince, purgeAt}` với `level` là `warn`, `over`, `grace_ending` (`daysLeft` 7 và 1), `purged` (`freedBytes`, `media`,
`messages`) và `ok` (đã về dưới giới hạn: nâng giới hạn hoặc gia hạn sẽ xóa đồng hồ ân hạn). Sau `quota.graceDays` nó
giải phóng dung lượng bằng media đã lưu cho tới khi bằng hoặc dưới giới hạn; mỗi tài khoản của tenant nhường phần vượt
tương ứng với dung lượng của nó. File cũng có trong zCloud của tài khoản đi trước, rồi tới các file khác, trong mỗi nhóm
cũ nhất trước, và media của tin nhắn không có ngày đi cuối cùng. `quota.keepMediaDays` (14) ngày gần nhất được giữ lại,
và mọi tin nhắn cũng vậy, trừ khi bật `quota.purgeMessages`: khi đó tin nhắn cũ nhất bị xóa tiếp (kèm mục tìm kiếm,
reaction và row MAC; các trang được `secure_delete` ghi đè số 0 và WAL được checkpoint). Lần xóa như vậy nâng mốc lưu giữ
(retention floor) của cơ sở dữ liệu: không lần sync hay lấy lịch sử nào lưu lại tin nhắn ở hoặc trước mốc đó.

**Khi một file đặt các quy tắc này không đọc được thì không xóa gì.** Đó là `storage.json`, hoặc một file chính sách (của
tài khoản, của bất kỳ tenant nào, hoặc của một người dùng khi chưa biết ai sở hữu tài khoản). Khi đó lần kiểm tra của
daemon, `db purge`, `fleet purge` và `db purge-media` từ chối với `CONFIG_UNREADABLE`; cũng vậy khi `quota.graceDays`
hay `quota.keepMediaDays` trong `storage.json` không phải là số ngày nguyên. Daemon đang chạy tiếp tục dùng chính sách
đọc được gần nhất.

**Một tài khoản có thể vẫn vượt giới hạn.** Khi những gì được phép xóa không đủ, `level` vẫn là `over`, việc lưu đệm vẫn
tiếp tục, thêm một sự kiện `over` được gửi, và `overReason` nói lý do:

| `overReason` | Ý nghĩa |
|---|---|
| `grace` | thời gian ân hạn chưa hết; chưa xóa gì |
| `recent-media` | media còn lại thuộc `quota.keepMediaDays` ngày gần nhất |
| `messages` | không còn media nào được phép xóa, và tin nhắn được giữ (`quota.purgeMessages` đang tắt) |
| `recent-messages` | khi bật `quota.purgeMessages`: những gì còn lại thuộc các ngày gần nhất |
| `other-accounts` | giới hạn dùng chung: tài khoản này đã nhường phần của mình, các tài khoản khác thì chưa |

**Cũng có trong zCloud** được xác định từ những gì máy này đã biết, không hỏi Zalo: tài khoản có gói zCloud trả phí (theo
lần đọc gần nhất), khóa cloud của nó được lưu ở đây, chỉ mục cục bộ (`sync-cloud`) đã khớp với Zalo trong 30 ngày qua, và
chỉ mục có đúng mục của tin nhắn này kèm kích thước, checksum và khóa. Nếu không thì thứ tự chỉ theo tuổi. `db purge-media`
dùng cùng thứ tự đó, trong phạm vi ngày và số byte của nó.

File cơ sở dữ liệu giữ nguyên kích thước (SQLite dùng lại
các trang đã giải phóng); dung lượng tính theo các trang đang dùng. `zalo-agent db usage` (và `zalo_profile` `usage` qua MCP) cho xem tất cả,
`db purge --dry-run` đếm những gì đến hạn, và `db purge --yes` chạy ngay (qua daemon nếu có daemon đang chạy).

#### File không tin nhắn nào dùng (`retention.leftovers`)

Một file đã lưu có thể mất tin nhắn của nó: một lượt tải ghi hai lần, một lần xóa bị ngắt giữa chừng. Những file như vậy
vẫn tính vào dung lượng. Daemon đếm chúng nhiều nhất mỗi ngày một lần, từng thư mục một và có nghỉ giữa chừng
(`fleet purge` làm việc này cho tài khoản đã dừng), và mọi câu trả lời về dung lượng cho xem lần đếm gần nhất:
`leftover: {files, bytes, measuredAt}`, là `null` khi chưa đếm lần nào. Mặc định không xóa gì.
`retention.leftovers: "30d"` xóa những file từ 30 ngày tuổi trở lên, trước mọi thứ khác, nhiều nhất mỗi ngày một lần và chỉ sau khi đếm lại mọi file; `db purge --dry-run` đếm chúng.
File được niêm phong cho tài khoản khác thì giữ nguyên, và ngoài thư mục riêng của tài khoản (`media.downloadDir`) chỉ
file niêm phong cho chính tài khoản này mới được tính hay bị xóa. Khi bộ đệm tin nhắn trống, hoặc hơn một nửa số file đã
lưu không thuộc tin nhắn nào, thì không xóa gì: khi đó chính bộ đệm mới là thứ bị thiếu.

#### Chừa chỗ trước khi tải (`quota.minFree`)

Trước một lần tải media (`sync-media`, bước media của `sync`, lần tải sau khi khôi phục, `zalo_view_media`) và trước
mỗi file được lưu, engine kiểm tra còn chỗ: ổ đĩa vẫn trống ít nhất `quota.minFree`, và tài khoản vẫn dưới
`quota.account.limit` khi có đặt giới hạn. Khi một trong hai sắp bị vượt, lần tải dừng lại và nói rõ lý do; các file
chưa lưu vẫn ở trạng thái chờ, và chạy lại đúng lệnh đó sẽ tải tiếp khi đã có chỗ (dọn bớt dung lượng, hoặc nâng giới
hạn). Lần khôi phục được đề nghị sau khi đăng nhập QR cũng bị bỏ qua như vậy khi không còn chỗ, và lệnh đăng nhập ghi
rõ lệnh `sync` để chạy sau. Đặt `quota.minFree` là `0` (hoặc `ZALO_STORAGE_MIN_FREE=0`) để tắt kiểm tra ổ đĩa.

Token admin: `zalo-agent policy token --rotate` tạo một token và hiện nó đúng một lần; chỉ SHA-256 của nó được giữ, niêm
phong trong `<CONFIG_DIR>/admin/admin-token.json`, và lần xoay mới làm token cũ hết hiệu lực ngay. Hoặc trỏ
`ZALO_MCP_ADMIN_TOKEN_FILE` (`admin.tokenFile`) tới tệp do bộ cung cấp của bạn điền (credential của systemd, mount giải
mã bằng KMS). `ZALO_MCP_ADMIN_TOKEN` chỉ dùng khi phát triển.

### Rời nhóm (`groups.onLeave`)

Khi tài khoản **rời** một nhóm, bị **xóa** hoặc bị **chặn** khỏi nhóm, hoặc nhóm bị **giải tán**, Zalo xóa
ngay lịch sử cục bộ của nhóm đó. Engine này cũng làm vậy theo mặc định:

| Giá trị | Điều gì xảy ra |
|---|---|
| `purge` (mặc định) | Ngay khi rời: tin nhắn của nhóm (kèm row MAC và mục tìm kiếm; `secure_delete` ghi đè trang bằng số 0), cảm xúc, mục bảng tin (ghim, ghi chú, bình chọn), nhắc hẹn, chỉ mục cloud và trạng thái hội thoại (ghim, đánh dấu chưa đọc, mốc đã đọc) bị xóa theo từng đợt giới hạn có nhường vòng lặp sự kiện, cùng media đã tải của nhóm: các tệp tin nhắn trỏ tới và mọi tệp khác trong thư mục `media/<threadId>/` của nhóm (ảnh thu nhỏ, tệp đính kèm thứ hai trở đi của một tin nhắn; trong thư mục gốc dùng chung `--media-dir` / `media.downloadDir` chỉ các tệp được niêm phong cho tài khoản này), rồi chính thư mục đó, trừ tệp mà một hội thoại khác còn trỏ tới; link media và link export vào nhóm bị thu hồi. Nhóm biến mất khỏi `conv recent`, `zalo_list_conversations` và `zalo_search_threads`. |
| `keep` | Không xóa gì. Nhóm vẫn đọc được và được liệt kê kèm cờ: `gone: true`, `leftAt` (epoch ms), `goneReason` (`leave`, `removed`, `blocked`, `disbanded`) trong `conv recent`, `zalo_list_conversations`, `zalo_list_threads` và `zalo_search_threads`; `db export` chép các cột đó của `threads`. Gửi vào nhóm (`msg send` và các `msg send-*`, `zalo_send_message`) bị từ chối kèm lý do và ngày. Nhóm được giữ tuân theo thứ tự hạn mức/thời gian lưu giữ thông thường. |

Trong cả hai trường hợp nhóm giữ một **mốc xóa** (`threads.deleteMarkerAt`, như tombstone `deleteAllPrior` của Zalo):
không bên ghi nào -- listener, khôi phục từ điện thoại (`sync`), `msg history`, đồng bộ bù khi offline hay kéo từ cloud --
lưu lại tin nhắn của nhóm có thời điểm bằng hoặc trước mốc đó. Khi nhóm đã rời, các sự kiện nhóm sau đó bị bỏ qua cho
đến khi có một `join` nêu tên tài khoản này (quy tắc của Zalo); một tin nhắn chat có thời điểm sau khi rời, hoặc danh
sách hội thoại của một lần khôi phục có chứa nhóm, cũng chứng tỏ tài khoản đã quay lại. Vào lại nhóm không bao giờ mang
về những gì đã xóa.

Những gì được phát hiện: sự kiện `leave` / `remove_member` / `block_member` của chính mình (khi `listen` hoặc `mcp start`
đang chạy); `group leave` / `group disperse` của chính mình (và `zalo_group` `leave` / `disperse`) khi Zalo báo thành
công, **không cần listener đang chạy**, vẫn sau bước xác nhận thường lệ (`--yes`; `confirmMode` của MCP); nhóm bị giải
tán theo thông tin nhóm -- nhóm nằm trong `removedsGroup`, hoặc bị trả lỗi 161 (hoặc không phải thành viên) khi hỏi riêng
(`group info`, `group members`, `zalo_group` `info`, `zalo_get_group_members`, bộ nhớ tên hội thoại của MCP lúc khởi
động, bước lấy nhóm của `sync`). Mỗi lần rời là một sự kiện `group_gone`: `{event: "group_gone", accountId, threadId,
reason, leftAt, mode, source, purged: {messages, reactions, boardItems, reminders, cloudItems, convState, files,
filesShared, fileErrors, links}|null}` -- `listen` in ra và ghi vào JSONL và webhook, `mcp start` gửi tới webhook và bộ
đệm trực tiếp (một sự kiện hệ thống trong `zalo_get_messages` / `zalo_wait_for_message`).

**`conversation_gone`** (engine 3.8.1), cho bên tiêu thụ giữ bản sao riêng các cuộc trò chuyện của tài khoản: một sự kiện
khi một cuộc trò chuyện không còn là của tài khoản, chỉ có id: `{event: "conversation_gone", accountId, threadId,
threadType: "dm"|"group", reason: "deleted"|"disbanded"|"left"|"removed", at}` (`at` theo ISO-8601 UTC, lúc việc xảy ra).
`deleted`: cuộc trò chuyện bị xóa (trực tiếp, trên thiết bị khác của chủ, thấy trong hàng đợi zCloud, hoặc do chính
`zalo_conversation` `delete` của server này); cùng một lần xóa thấy lại thì không báo nữa. `disbanded`, `left`, `removed`
(bị xóa hoặc bị chặn khỏi nhóm): một lần rời nhóm như trên, báo ngay, trước khi dọn; chuyển `keep` -> `purge` không báo gì
mới. Không có `threadType` khi bộ nhớ đệm chưa biết cuộc trò chuyện. `mcp start` gửi tới webhook (cùng bộ nhận có ký và
cùng hàng đợi gửi như sự kiện tin nhắn) và bộ đệm trực tiếp (sự kiện hệ thống); `listen` in ra và ghi vào JSONL và
webhook. Sự kiện của cuộc trò chuyện ẩn bị bỏ qua, trừ khi cấu hình cho hiện cuộc trò chuyện ẩn.

**`own_moved`** (engine 4.7.0, `webhookOwnMoved: true`, mặc định tắt), cho ứng dụng chat đứng sau webhook: một sự kiện mỗi
khi một tin do chính tài khoản gửi đã có trong bộ nhớ đệm, dù gửi từ thiết bị hay qua server này, và khi một tin như vậy bị
thu hồi: `{event: "own_moved", accountId, threadId, threadType: "dm"|"group", at}`. Chỉ có id: ứng dụng tự đọc lại cuộc trò
chuyện. Sự kiện không cần `clientEvents`, và không tới agent, bộ đệm trực tiếp hay notifier. Sau một lần bù, mỗi cuộc trò
chuyện có một sự kiện, kèm `catchUp: true` và `recovered: true`. Bộ lọc theo dõi có hiệu lực; cuộc trò chuyện ẩn bị bỏ qua
trừ khi các cuộc ẩn được hiện. Chỉ `mcp start`.

Đây là khóa chính sách runtime **áp dụng ngay** (tenant < user < account), được đọc tại thời điểm mỗi lần rời nhóm,
không cần khởi động lại. Thấp nhất trước: mặc định, `storage.json` `groups.onLeave` rồi `accounts.<ownId>.groups.onLeave`,
`ZALO_GROUPS_ON_LEAVE[_<ownId>]`, rồi chính sách. Khi một trong các file này không đọc được mà không lớp nào cao hơn quyết
định, hoặc giá trị không phải một trong hai từ đó, thì lịch sử được giữ lại. **Chuyển `keep` -> `purge`** sẽ xóa các nhóm đã giữ tới nay ở lần kiểm
tra hạn mức/thời gian lưu giữ kế tiếp (`retention.purgeEvery`; `db purge`, hoặc `fleet purge` cho tài khoản đang dừng).
**Chuyển `purge` -> `keep`** chỉ áp dụng cho các lần rời nhóm sau này: **lịch sử đã xóa không bao giờ quay lại.**
`policy set` và admin API nói rõ điều này trong phản hồi (`notes`).

### Người dùng, giới hạn luôn-kết-nối và hiện diện theo nhu cầu

Một triển khai là **tenant > người dùng > tài khoản**, bằng các id mờ do CRM cấp (chữ, số, `-`, `_`; không bao giờ là
tên hay email). Một người dùng nằm ở `<CONFIG_DIR>/users/<userId>.json` (niêm phong, có số phiên bản, như tệp của
tenant): tenant của họ (đúng một), các tài khoản họ sở hữu, và chính sách riêng. **Mỗi tài khoản có đúng một người dùng
sở hữu**; người khác truy cập qua CRM. Một lần ghi đặt một tài khoản dưới hai người dùng, hoặc dưới hai tenant (qua người
dùng, hoặc qua danh sách cũ `quota.tenant.accounts`), bị từ chối với `409 MEMBERSHIP` (trước đây hai tenant chỉ cảnh
báo). Tài khoản của một tenant là tài khoản của các người dùng của nó cộng danh sách cũ, nên hạn mức tính cho người sở
hữu. Thứ tự trong chính sách: tenant < người dùng < tài khoản.

Các khóa `presence` (trong `mcp-config.json` `presence`, `accounts.<ownId>.presence`, và chính sách, áp dụng ngay):

| Khóa | Mặc định | Ý nghĩa |
|---|---|---|
| `presence.mode` | `on-demand` (`always-on` với MCP stdio và `listen` chạy tiền cảnh in ra stdout) | `on-demand`: chỉ giữ socket khi có việc cần; `always-on`: thời gian thực |
| `presence.idleTimeout` | `5m` (tối thiểu `30s`) | không có nhu cầu trong khoảng này thì socket tạm nghỉ (park) |
| `presence.minConnected` | `60s` | không bao giờ tạm nghỉ sớm hơn sau khi kết nối |
| `presence.maxWakesPerHour` | `12` | vượt quá thì thời gian chờ nhân đôi mỗi lần thức (tối đa một giờ) |
| `presence.warmWait` | `10s` | một lệnh đọc cache chờ socket đang thức bao lâu |
| `presence.connectOnStart` | `true` | bắt kịp một lần khi khởi động, rồi tạm nghỉ |
| `presence.catchUpEvery` | `off` | bắt kịp định kỳ khi đang tạm nghỉ (vd. `6h`) |
| `presence.maxLeases`, `presence.leaseTtl`, `presence.leaseTtlMax` | `64`, `90s`, `600s` | lease của CRM cho mỗi tài khoản |
| `presence.waitHoldsSocket` | `true` | một `zalo_wait_for_message` / `/events/wait` đang chờ giữ socket (một gói có thể tắt; thời gian giữ được tính) |
| `presence.onKick` | `yield` | chỉ on-demand: khi một phiên khác **của cùng lần đăng nhập** (một bản sao khác của thông tin đăng nhập này, một tab thứ hai của cùng trình duyệt) lấy socket, nhường lại và từ chối mọi yêu cầu cho đến khi người dùng xác nhận `presence resume` (`yield`), hoặc dừng daemon với mã 3 (`exit`) |
| `presence.alwaysOn.maxPerUser` | `1` | chính sách tenant hoặc người dùng: số tài khoản luôn-kết-nối mỗi người dùng |
| `presence.alwaysOn.maxPerTenant` | không | chính sách tenant: số tài khoản luôn-kết-nối mỗi tenant |
| `presence.alwaysOn.onCap` | `demote` | chính sách tenant hoặc người dùng: một lần ghi làm vượt giới hạn thì sao. `demote`: tài khoản luôn-kết-nối cũ nhất chuyển sang on-demand (bên dưới); `refuse`: lần ghi bị từ chối với `409 ALWAYS_ON_CAP` và không gì thay đổi. Hạ giới hạn thì vẫn hạ cấp ở cả hai chế độ |

`ZALO_PRESENCE_MODE[_<ownId>]` và `ZALO_PRESENCE_IDLE_TIMEOUT[_<ownId>]` nằm giữa các tệp và chính sách.

**Giới hạn hạ tài khoản cũ nhất.** Khi một lần ghi (tài khoản, người dùng hoặc tenant) làm một người dùng hay tenant
vượt giới hạn, hoặc giới hạn bị hạ, tài khoản trở thành luôn-kết-nối sớm nhất được đặt về `on-demand` (một lần ghi chính
sách cấp tài khoản bởi `presence-cap`, một dòng nhật ký `capDemoted`, và `demoted: [...]` trong phản hồi của admin
API). Việc kiểm tra chạy dưới một khóa của máy, nên hai lần ghi đồng thời không thể cùng vượt qua. Chỉ tính các tài khoản
trên máy này.

Admin API (thông tin xác thực riêng): `GET|PUT|PATCH /zalo/admin/policy/users/<userId>` với thân
`{tenant?, accounts?, policy?}`, và `GET /zalo/admin/presence/always-on` (tài khoản luôn-kết-nối theo người dùng và
tenant có giới hạn, so với giới hạn). CLI: `zalo-agent policy get|set|unset ... --user <userId>`; thành viên được đặt
bằng `policy set tenant <tenantId> --user <id>` và `policy set accounts <ownId,ownId> --user <id>`.

### Giới hạn, quyền truy cập và bí mật cho một console

Các giới hạn chung mà một console (control plane, CRM) đặt cho từng tenant hoặc người dùng; engine không biết gói hay giá.

| Khóa | Đặt ở | Ý nghĩa |
|---|---|---|
| `limits.accountsPerUser` | tenant (mặc định cho mỗi người dùng) hoặc người dùng | số tài khoản tối đa một người dùng được sở hữu: lần ghi thêm một tài khoản nữa bị từ chối (`409 ACCOUNTS_PER_USER_LIMIT`), một lần thêm bằng QR cũng vậy, trước khi đăng nhập bắt đầu. Hạ giới hạn thì không xóa gì |
| `limits.usersPerTenant` | tenant | số người dùng tối đa của một tenant: người dùng mới hoặc chuyển vào khi đã đủ bị từ chối (`409 USERS_PER_TENANT_LIMIT`) |
| `media.store` | mọi nơi | `all` (mặc định), `none` (chỉ lưu chữ) hoặc danh sách loại (`["photo", "voice"]`): bộ tải media duy nhất không tải loại nào khác, dù cho listener, `sync-media`, một lần khôi phục hay `zalo_view_media` (trả `MEDIA_NOT_STORED`); các dòng tin nhắn vẫn được lưu như thường |
| `media.photos` | `one` | giữ gì của một ảnh HD: `one` là một ảnh, `both` là ảnh tiêu chuẩn dạng JPEG mà thiết bị nào cũng xem được và ảnh HD dạng JPEG XL bên cạnh, áp dụng cho ảnh tải từ lúc đó. Tốn thêm khoảng 600 KB cho mỗi ảnh HD gửi dạng JPEG XL; cả hai bản đều tính vào hạn mức và được xóa cùng nhau. `zalo_view_media` trả bản HD khi lấy dạng link (`deliver: "link"`), trừ khi có `size: "standard"` |
| `media.onOpen.threads` | không có (tắt) | các cuộc trò chuyện (id dạng chữ, `["<threadId>"]`) mà video, tệp lớn hơn `media.onOpen.maxBytes` và tệp không rõ dung lượng được để lại trên Zalo cho tới khi có người mở tin nhắn: `zalo_view_media`, hoặc `zalo-agent sync-media --msg <msgId>`. Mọi lần tải khác đều để chúng ở trạng thái chờ, kể cả bước media của một lần sync; ảnh và tin thoại dưới giới hạn vẫn được tải như thường. **Link của Zalo có hạn: tệp để lâu mới mở lần đầu có thể đã mất.** Zalo không có quy tắc riêng cho từng cuộc trò chuyện như vậy. Chỉ đặt trong chính sách riêng của tài khoản: `zalo-agent policy set media.onOpen.threads <id>,<id>` |
| `media.onOpen.maxBytes` | `"30MB"` | tệp lớn nhất được tải khi chưa ai mở trong các cuộc trò chuyện đó (30 MB là mức chính Zalo tải sẵn) |

Các route của admin API (cùng thông tin xác thực admin; mọi lần từ chối có một `code` ổn định bên cạnh `error`):

- `GET /zalo/admin/policy/users`, `GET /zalo/admin/policy/tenants`: mọi người dùng (`userId`, `tenant`, `accounts`,
  `rev`) và mọi tenant (`tenantId`, `users`, `accounts`, `rev`, `file`). `DELETE /zalo/admin/policy/users/<userId>` và
  `DELETE /zalo/admin/policy/tenants/<tenantId>` xóa tệp, bị từ chối với `409 USER_HAS_ACCOUNTS` hoặc
  `409 TENANT_HAS_MEMBERS` khi còn thành viên (`404 USER_NOT_FOUND` / `TENANT_NOT_FOUND`).
- `/zalo/admin/access/<ownId>`: quyền truy cập và bí mật của tài khoản, trên fleet controller cũng như trên server của
  chính tài khoản. Daemon đang chạy nhận mỗi thay đổi ở yêu cầu kế tiếp.
  - `GET` (tất cả bên dưới cùng lúc, không bao giờ có bí mật hay hash); `GET .../oauth/clients`, `GET .../oauth/grants`,
    `DELETE .../oauth/grants/<grantId>`, `POST .../oauth/revoke-all` `{clientId?}`, `DELETE .../oauth/clients/<clientId>`
    (client đã đăng ký và các grant của nó; client cấu hình sẵn trả `409 CLIENT_CONFIGURED`). Client cấu hình sẵn là
    những client mà daemon của tài khoản phục vụ: client chính lấy từ môi trường của chính nó
    (`ZALO_MCP_OAUTH_CLIENT_ID[_<ownId>]`, kể cả `<env-dir>/<ownId>.env` của fleet) hoặc `mcp-config.json`, và `oauth.clients[]`.
    Mỗi client trong danh sách có `source`: `config`, `dynamic` (tự đăng ký) hoặc `account` (tạo tại đây).
  - **Dùng lần cuối và tự dọn** (hành vi cố định, không có cài đặt). Mỗi grant có `lastUsedAt` (lần cuối một access
    token mở `/mcp` hoặc làm mới; `null`: chưa dùng từ khi được duyệt), mỗi client và khóa API cũng có `lastUsedAt`, ghi
    nhiều nhất mỗi giờ một lần, không ghi theo từng lệnh. Daemon đang chạy dọn ngay sau khi khởi động rồi mỗi ngày: grant
    không dùng 30 ngày bị thu hồi, client tự đăng ký (`dynamic`) không còn grant nào và không dùng 30 ngày bị xóa (client
    tạo tại đây hoặc cấu hình sẵn thì không bao giờ), khóa API không dùng 90 ngày bị thu hồi trừ khi có `keep`. Mỗi mục có
    `removeAfter`, thời điểm nó bị gỡ nếu không dùng lại (`null`: không bao giờ), để console báo trước. Mỗi lần gỡ là một
    dòng trong nhật ký audit chính sách (chỉ id) và một mục trong `GET .../removals` (và `removals` của bản tổng hợp), mới
    nhất trước, giữ 90 ngày: `{at, kind: grant|client|apiKey, id, reason, clientId, name, agent, lastUsedAt}`, `reason` là
    `unused`, `expired` (grant có refresh token đã hết hạn: cũng là không dùng) hoặc `replaced`. Một ứng dụng đăng ký lại
    với cùng tên và cùng redirect URI, không có secret (URI http loopback với cổng bất kỳ), nhận lại client cũ của nó, và
    grant nó nhận sau đó thay thế (thu hồi) grant cũ của nó cho cùng agent (`reason: replaced`); vì vậy cùng một ứng dụng
    đăng nhập trên hai máy cho cùng agent chỉ giữ một lần đăng nhập.
  - `GET|PUT .../oauth/settings` (`{mode}`: `off`, `automatic` hoặc `specific`) -> `{mode, source, approverSet,
    publicUrl}`, cách các ứng dụng AI đăng nhập vào MCP server của tài khoản, được daemon đang chạy áp dụng ở yêu cầu kế
    tiếp (không cần khởi động lại). `off`: mọi route OAuth trả 404 như server chỉ dùng bearer; các grant đã cấp được giữ
    nhưng bị từ chối khi đang tắt, còn khóa API và bearer token vẫn dùng được. `automatic`: bật và công bố đăng ký client
    động (`/register`). `specific`: chỉ biết các client cấu hình sẵn và client tạo tại đây; `/register` trả 404. Mỗi kết
    nối vẫn phải được duyệt bằng mật khẩu xác nhận. `source` là `account` khi đã lưu một chế độ (`oauth-settings.json`
    trong thư mục tài khoản, 0600), ngược lại là `config`: `automatic` khi `oauth.allowDynamicRegistration` /
    `ZALO_MCP_OAUTH_DYNAMIC_REGISTRATION` bật, nếu không thì `specific` khi có client cấu hình sẵn, nếu không thì `off`.
    Bật lên bị từ chối `409 APPROVER_REQUIRED` khi chưa có mật khẩu xác nhận và `409 PUBLIC_URL_REQUIRED` khi chưa có
    `publicUrl` (issuer phải cố định); chế độ khác trả `400 INVALID_OAUTH_MODE`. Các route OAuth có mặt trên mọi server có
    `publicUrl`, nên việc này chạy được cả trên daemon khởi động với OAuth tắt; server không có token `--auth` và không có
    client secret ký token bằng khóa riêng của nó (`oauth-signing-key.json`, 0600). Khi đã lưu một chế độ, kiểm tra bearer
    luôn bật, kể cả `off`.
  - `POST .../oauth/clients` (`{name, clientId?, redirectUris}`: tên 1-60 ký tự, id tùy chọn 3-64 ký tự
    `[A-Za-z0-9._-]`, nếu không có sẽ được tạo, và 1-10 URL callback https) -> `201 {clientId, clientSecret, name,
    redirectUris, createdAt}`: một client bí mật (`client_secret_post` hoặc `client_secret_basic` ở `/token`) mà secret chỉ
    hiện lần này; chỉ giữ SHA-256 của nó. `409 CLIENT_EXISTS` khi id đã dùng, `409 CLIENT_LIMIT` khi quá 50.
    `DELETE .../oauth/clients/<clientId>` xóa nó và các grant của nó.
  - `GET|POST .../api-keys` (`{label, expiresAt?, keep?}` -> `201 {keyId, label, createdAt, expiresAt, lastUsedAt,
    keep, removeAfter, key}`: khóa, dạng `zak_<keyId>_<secret>`, chỉ hiện một lần; chỉ giữ SHA-256 của nó, niêm phong
    trong `api-keys.json`), `PUT .../api-keys/<keyId>` (`{keep: true|false}`: `keep` miễn cho khóa riêng của một dịch vụ
    khỏi việc tự dọn), `DELETE .../api-keys/<keyId>`. Một khóa là bearer cho MCP server của tài khoản bên cạnh `ZALO_MCP_AUTH_TOKEN` (khóa cũ, vẫn
    dùng được); khóa đầu tiên bật kiểm tra bearer cho server chưa có.
  - `GET|PUT .../webhook` (`{url}` hoặc `{url: null}`: khóa chính sách `webhook` của tài khoản), `POST|DELETE
    .../webhook/secret` (xoay: bí mật mới hiện một lần và ký lần gửi kế tiếp, đứng trước `ZALO_WEBHOOK_SECRET` và
    `webhookSecret`; xóa: quay về chúng), `POST .../webhook/test` (một sự kiện `webhook_test` có ký:
    `{delivered, status, signed, ms}`; `409 WEBHOOK_NOT_SET`).
  - `GET|PUT|DELETE .../approver` (`{password}`, ít nhất 8 ký tự, lưu dạng hash scrypt), `GET|DELETE .../cloud-key`
    (có lưu khóa zCloud hay không; xóa nó).
  - Mỗi thay đổi là một dòng nhật ký với tài khoản, một mã hành động (`apiKey.create`, `oauth.grant.revoke`,
    `webhook.secret.rotate`, ...) và id bị tác động, không bao giờ có giá trị.

Fleet controller có thêm `GET /zalo/admin/usage` (dung lượng của mọi tài khoản, cộng theo người dùng và tenant so với
giới hạn, và đĩa), `GET /zalo/admin/accounts/<ownId>/usage` (của một tài khoản, đang chạy hay đã dừng, cả với
`?media=days`) và `GET /zalo/admin/routes` (id tài khoản -> port loopback và đường dẫn `/a/<id>`, các rewrite cho
OAuth discovery, các đường dẫn phải chặn, và với `--domain` là Caddyfile mà `fleet generate --domain` viết) cho một host
agent quản reverse proxy; bản thân controller không sửa cấu hình proxy nào. Một lần thêm bằng QR
(`POST /zalo/admin/accounts/qr`) bị từ chối trước khi đăng nhập bắt đầu với người dùng không tồn tại
(`404 USER_NOT_FOUND`), người dùng đã đủ `limits.accountsPerUser` (`409 ACCOUNTS_PER_USER_LIMIT`) hoặc thêm luôn-kết-nối
vượt một giới hạn kiểu refuse (`409 ALWAYS_ON_CAP`); `accountId` trong thân chỉ một tài khoản người dùng đã sở hữu (đăng
nhập lại), thì được qua.

**Ai chạy on-demand.** `mcp start --http` và `listen --daemon` theo `presence.mode` (mặc định on-demand); MCP stdio và
`listen` chạy tiền cảnh in ra stdout luôn là always-on dù khóa nói gì. Socket đang tạm nghỉ thức dậy khi có một lệnh gọi
công cụ MCP, một `zalo_wait_for_message` / `GET /events/wait`, một lease của CRM (`/zalo/presence/leases`), một yêu cầu
CLI chuyển qua daemon (gửi tệp, một bước `sync`, `mcp wait`) và `presence wake`; sau `idleTimeout` không có gì thì lại tạm
nghỉ. Những gì đến khi đang tạm nghỉ được lấy lại từ hàng đợi offline của Zalo ở lần kết nối kế tiếp, gắn `catchUp: true`
(cả webhook): thời gian thực là gói always-on. `--no-self-heal` cùng on-demand bị từ chối khi khởi động (bắt kịp là cách
khoảng tạm nghỉ quay lại). Thay đổi chính sách của một khóa `presence.*` áp dụng ngay.

**Công cụ khi đang thức.** Mỗi công cụ MCP có một lớp: `none` (gửi, tra cứu) chạy ngay bên cạnh lần thức; `fresh` (đọc
cache: `zalo_get_messages`, `zalo_get_history`, `zalo_search_messages`, `zalo_list_conversations`, `zalo_coverage`) chờ
tối đa `warmWait` cho kết nối và lần bắt kịp, rồi trả lời kèm khối `presence: {state, catchUp, coveredUntil}`; `socket`
(`zalo_sync`, `zalo_forward_message`, gửi kèm tệp hoặc video) chờ tối đa `warmWait`, rồi báo lỗi có thể thử lại `WARMING`
(`retryAfterSec`); `wait` (`zalo_wait_for_message`) giữ socket trong lúc chờ (`waitHoldsSocket`). Một yêu cầu CLI chuyển
qua daemon cư xử như lớp `socket`. Daemon không bao giờ tạm nghỉ giữa chừng một bước sync đang chạy.

**Đã nhường (yielded) và đã bị đăng xuất (signed out).** Zalo chỉ giữ một lần đăng nhập web cho mỗi tài khoản: đăng nhập
QR trên bất kỳ trình duyệt nào sẽ thu hồi lần trước, còn điện thoại và ứng dụng Zalo trên máy tính chạy song song với máy chủ được. **Đừng mở tài khoản trên
trình duyệt khi đã có máy chủ giữ nó**; hãy đọc và trả lời trên điện thoại hoặc ứng dụng trên máy tính. Có ba trạng thái không tự hồi phục, và trong cả ba daemon **vẫn chạy** (trạng thái, admin API, thêm lại bằng QR vẫn hoạt
động) và **từ chối** mọi lệnh gọi công cụ, lease, lệnh chờ và yêu cầu CLI:

| Trạng thái (`account_state`) | Khi nào | Từ chối | Kết thúc bằng |
|---|---|---|---|
| `yielded` | on-demand, `onKick: "yield"`: một phiên khác của cùng lần đăng nhập lấy socket (đóng 3000) | `YIELDED` | người dùng đóng phiên đó và xác nhận: `zalo-agent presence resume --yes`, `POST /zalo/admin/presence/resume`, `POST /zalo/admin/accounts/<ownId>/presence/resume` của fleet controller, hoặc MCP `zalo_profile` `presence_resume` (theo confirmMode) |
| `signed_out` (presence `signed-out`) | mọi chế độ: Zalo từ chối lần đăng nhập đã lưu ba lần (một trình duyệt khác đăng nhập Zalo bằng QR) | `SIGNED_OUT` | thêm lại tài khoản bằng QR (`zalo-agent login`, hoặc thêm bằng QR qua fleet controller, sẽ khởi động lại daemon) |
| `locked` (presence `locked`) | mọi chế độ: Zalo khóa hoặc hạn chế chính tài khoản Zalo (lần đăng nhập nhận mã 210 hoặc 212), lúc khởi động hay khi đang chạy; không thử lại | `ACCOUNT_LOCKED` | chủ tài khoản liên hệ bộ phận hỗ trợ của Zalo, rồi thêm lại tài khoản bằng QR; trước đó khởi động lại vẫn ở `locked` (dấu `revoked.json` có `via: "account-locked"`) |
| `client_check_required` (presence `client-check-required`) | mọi chế độ: Zalo từ chối một lần đăng nhập trong khi máy chủ của họ đang bật một bước kiểm tra mà công cụ này không qua được (có thể là nguyên nhân), lúc khởi động hay khi đang chạy. Thử một lần rồi không thử lại; đăng nhập và thiết bị đã lưu được giữ nguyên. Riêng việc bước kiểm tra được bật không chặn gì cả | `CLIENT_CHECK_REQUIRED` | xem có bản `zalo-agent-cli` mới hơn không, rồi thử một lần bằng cách lấy lại tài khoản (`fleet restart <account> --take-back`, lệnh start của fleet controller, hoặc `ZALO_TAKE_BACK=1`); nếu một trình duyệt khác đã đăng nhập tài khoản thì thêm lại bằng QR. Trước đó khởi động lại vẫn bị giữ (dấu `revoked.json` với `via: "client-check"`) |

Tất cả được gửi tới webhook, bộ đệm MCP, `/status` (`socket.state` `yielded` / `signed-out` / `locked` / `client-check-required`, kèm cảnh báo), `/metrics`
và `presence status`. Trước đây daemon bị đăng xuất dừng với mã 4; `ZALO_EXIT_ON_SIGNED_OUT=1` giữ cách dừng đó (unit
systemd với `RestartPreventExitStatus=3 4 5` vẫn giữ unit ở trạng thái dừng). Always-on vẫn dừng với mã 3 khi bị đá, trừ khi daemon `mcp start` always-on đang chạy một Zalo Bot thì ở lại chỉ cho bot (`kicked`, `account_state` có detail `botsOnly: true`): socket Zalo đóng và không bao giờ tự mở lại, mọi yêu cầu cần tài khoản bị từ chối với `KICKED`, `kicked.json` vẫn được ghi như trước, và bot trả lời bằng một thông báo ([zalo-bot.vi.md](zalo-bot.vi.md)); khởi động lại thì lấy lại tài khoản (`start` của fleet controller với tài khoản đó sẽ khởi động lại nó).

**Nhiều tài khoản thức cùng lúc.** `ZALO_CONNECT_SLOTS` (mặc định `0`, không giới hạn; mẫu fleet `16`) giới hạn số daemon
trên máy đang thức cùng lúc: một lần thức giữ một suất (`<CONFIG_DIR>/connect-slots/`) cho đến khi lần bắt kịp đầu tiên
xong, tối đa 60 giây; `ZALO_CONNECT_SLOT_WAIT` (giây, mặc định `120`) là thời gian một lần thức chờ suất trước khi cứ
tiếp tục. Cả hai có dạng `_<ownId>`. `/status` và `/metrics` có `lastWakeMs` / `lastCatchUpMs`
(`zalo_presence_last_wake_seconds`, `zalo_presence_last_catch_up_seconds`) và thời gian kết nối được tính.

### Nhiều agent dùng chung một tài khoản (`routing`)

Nhiều agent có thể dùng cùng lúc máy chủ MCP của một tài khoản (trợ lý chạy sẵn, một phiên Claude Code, một connector
của ứng dụng Claude). Khối `routing` đặt tên cho chúng, để máy chủ biết mỗi lời gọi đến từ agent nào, thêm **dấu** của
agent vào đầu những gì nó gửi, và ghi lại agent nào đã gửi tin nào. Đây là phần đầu của Companion Router (Phân công phản
hồi); chưa có gì được phân công hay bị từ chối, và mọi người gọi vẫn thấy mọi tin nhắn.

```json
"routing": {
  "marks": "shown",
  "presenceWindow": "90s",
  "aiMarkRequired": false,
  "unmarkedCredentials": [],
  "agents": [
    {"slug": "dev", "name": "Dev", "credential": "apikey:0123456789ab"},
    {"slug": "ai", "name": "AI", "kind": "companion", "credential": "apikey:ba9876543210", "mark": "🤖 AI:"},
    {"slug": "claude", "name": "Claude", "credential": "oauth:claude-app", "voice": "me"}
  ]
}
```

- **`credential`** gắn agent với một thông tin xác thực máy chủ vốn đã kiểm tra: `apikey:<keyId>` (một API key có tên;
  API `access` hoặc `mcp agents` liệt kê các id), `oauth:<clientId>` hoặc `oauth:<clientId>/<grantId>` (một connector,
  hoặc một lần cấp quyền của nó), `connector:<slug>` (địa chỉ connector riêng của agent, xem bên dưới), `legacy` (token
  triển khai `--auth`), `open` (máy chủ không đòi token), `stdio` hoặc `stdio:<tên>` (máy chủ stdio cục bộ chạy với
  `ZALO_MCP_AGENT=<tên>`). Agent không bao giờ là cái tên người gọi tự gõ; `consumer` của tool chỉ là tên phụ (một nhãn,
  không phải ranh giới).
- **Mỗi agent một connector.** `<publicUrl>/mcp/a/<slug>` là chính máy chủ MCP này dưới địa chỉ riêng của một agent.
  Thêm nó làm connector (ví dụ của một project trong ứng dụng Claude) sẽ chạy OAuth cho resource
  `<publicUrl>/mcp/a/<slug>`: trang duyệt cho chủ biết đang kết nối agent nào, và token của lần cấp quyền đó có địa chỉ ấy
  làm audience. Token như vậy mở được địa chỉ đó và `/mcp`, không bao giờ mở địa chỉ của agent khác; nó là agent gắn bằng
  `connector:<slug>`, hoặc không là agent nào khi chưa có agent như thế (từ chối mặc định). Các thông tin xác thực khác
  (API key, token triển khai) dùng ở địa chỉ này như ở `/mcp`.
- **`voice`** (4.0.0): agent nói với mọi người trừ chủ theo giọng nào, `assistant` (là trợ lý của chủ: **`mark`** của
  nó, mặc định `🤖 <name>:`, được thêm vào đầu mọi văn bản và chú thích nó gửi bằng `zalo_send_message`, trừ khi văn
  bản đã bắt đầu bằng nó) hoặc `me` (là chính chủ: không có dấu). Với chủ luôn là `assistant`, kể cả trong My
  Documents. `voice` riêng của một nhóm Hành vi (`routing.access.groups[j].voice`, bên dưới) thắng cho những người gửi
  thuộc nhóm đó. Mỗi tin agent nhận mang giọng của nó với người gửi trong `call.voice`, và tin gửi để trả lời một tin
  (`forMsgId`) được gắn dấu theo giọng với người gửi đó (không nêu tin nào: theo nhóm Hành vi của những người trong
  cuộc trò chuyện). Agent không có `voice` giữ đúng điều các thiết lập cũ nói, đọc một lần: **`marks`** của tài khoản
  (`shown`, mặc định, hoặc `hidden`) và **`markDisplay`** của agent (`inherit`, mặc định, `everywhere`, `owner`,
  `none`): `everywhere`, hoặc `inherit` khi dấu hiện, là `assistant`; `none`, `owner`, hoặc `inherit` khi dấu ẩn, là
  `me`.
- **`aiMarkRequired`** (4.1.0; `true` hoặc `false`, mặc định `false`: không gì thay đổi): với `true`, mọi văn bản
  một bên gọi MCP gửi đều bắt đầu bằng `🤖`, để không ai nhầm lời của AI là lời của người. Giọng `assistant` dùng dấu của
  agent, thêm `🤖 ` vào trước dấu riêng chưa bắt đầu bằng nó; giọng `me`, bên gọi không gắn với agent nào và bên gọi gắn
  với agent đang tắt chỉ có `🤖`, không có tên. Máy chủ tự thêm và không bên gọi nào tắt được; văn bản đã bắt đầu bằng
  đúng dấu đó không bị thêm lần nữa, và phần chữ sau `🤖` trơn mà đọc như một cái tên (`Lưu ý: …`) được xuống dòng. Ngoài
  `zalo_send_message`, dấu có ở ghi chú, tiêu đề nhắc hẹn, câu hỏi bình chọn và các lựa chọn thêm vào sau, lời nhắn kết
  bạn, tin trả lời tự động, và văn bản, chú thích của `oa msg`, `oa group send`, `bot send…` qua `zalo_official`
  (`request-info`: tiêu đề). Không gắn được vào nội dung không có chữ riêng (sticker, tin thoại, danh thiếp, thẻ ngân
  hàng, GIF, tệp không có chú thích trên Zalo Bot), tin chuyển tiếp, mẫu ZBS, bài viết OA, nội dung chuyển khoản, tên hay
  mục hồ sơ, và tin nhắn nhanh đã lưu. Khi văn bản bị tách thành nhiều tin, tin đầu có dấu và mỗi
  tin sau có `🤖` trơn, vẫn trong giới hạn của Zalo. Agent được báo điều này khi kết nối, và không bao giờ được
  chối mình là AI khi có người thật lòng hỏi.
- **`unmarkedCredentials`** (4.1.0; danh sách tối đa 50, mặc định rỗng): khi bật `aiMarkRequired`, các thông tin
  xác thực mà con người hoặc chính dịch vụ dùng để viết, theo dạng `credential` của agent; văn bản của chúng giữ như khi
  không có `aiMarkRequired`. Một client OAuth bao gồm các lần cấp quyền của nó, trừ lần đăng nhập cho địa chỉ riêng của
  một agent (ghi `connector:<slug>` của nó). Trong policy đang chạy, chỉ đặt được ở policy riêng của tài khoản. Chỉ ghi
  kết nối mà con người dùng để viết: kết nối đó cũng gửi được lời chủ tự gõ (`typedByOwner`, 4.11.1), và lời đó gọi agent
  như chính chủ gọi.
- **`powers`** (4.2.0; tùy chọn): agent được tự làm những gì. Nó chỉ thu hẹp những gì quy tắc Hành vi và chế độ xác nhận
  của tài khoản cho; agent không có mục này, và kết nối chưa gắn agent, không bị giới hạn ở đây.

  ```json
  "powers": {"work": true, "workUntil": "2026-12-26T03:00:00Z", "risky": ["msg", "label"], "riskyUntil": "2026-12-26T03:00:00Z"}
  ```

  - **`work`** (`true` hoặc `false`, bắt buộc): agent có được làm việc trên tài khoản, không chỉ trả lời? `true`: khi
    không nêu tin nào, nó làm thay chủ như mọi kết nối đã đăng nhập. `false`: nó chỉ trả lời. Lệnh nêu một tin
    (`forMsgId`) chỉ tới cuộc trò chuyện của tin đó, tối đa mức `reply`, dù ai viết, kể cả chủ, và chỉ khi tin của cuộc đó
    đã được gửi tới agent (của nó, nó quan sát hoặc được chuyển cho nó, trong 30 ngày gần nhất). Được gửi vào My Documents
    khi đang trả lời một tin. Không nêu tin nào thì chỉ được tra tên (một người, danh sách cuộc trò chuyện theo quy tắc).
    Nó chỉ thấy các tin gửi tới nó, kể cả với `view: "all"`. Những gì chạy qua nhiều cuộc trò chuyện hoặc trên cả tài
    khoản bị từ chối: đồng bộ, zCloud, tool API chính thức, đọc và ghi thô (`zalo_read` trừ sticker và GIF,
    `zalo_write`), danh sách bạn bè, tự động trả lời, cài đặt và thiết bị của hồ sơ. Điều chỉ quyền này mới cho phép bị từ
    chối **`NO_WORK_POWER`**.
  - **`workUntil`** (tùy chọn, chỉ khi `work: true`): từ lúc này, `work` tắt.
  - **`risky`**: ai xác nhận các thao tác phải hỏi trước. `"ask"` (mặc định): chủ, mỗi lần, như `confirmMode` `human` hỏi,
    dù tài khoản đặt chế độ nào; `confirm: true` của chính agent không tính. `"account"`: theo `confirmMode` của tài khoản.
    Một danh sách loại: các loại này chạy với `confirm: true` của chính agent; mọi loại khác vẫn hỏi. Loại là phần đầu
    trong khóa của thao tác: `msg`, `conv`, `group`, `friend`, `poll`, `reminder`, `label`, `catalog`, `cloud`, `bank`,
    `autoReply`, `quickMsg`, `profile`, `presence`, `oa`, `write`, và `account`, `db`, `fleet`, `logout`, `webhook` (chỉ
    CLI có các thao tác này). Cho phép `write` thì `zalo_write` theo đúng chế độ của tài khoản. `dryRun` luôn tự do, và
    bước xác nhận của CLI không đổi. Agent mở được trang duyệt thì có thể duyệt ở đó: hãy đặt `approval.secret` hoặc
    `approval.deliver`, như với `human`.
  - **`riskyUntil`** (tùy chọn, chỉ khi là danh sách): từ lúc này, mọi loại đều hỏi.

  Thời gian theo ISO 8601 có múi giờ và được đọc ở mỗi lệnh: không cần khởi động lại. Trường hay loại lạ, hoặc thời gian
  sai, làm policy bị từ chối. Agent được báo quyền của nó khi kết nối, và `zalo_inbox` `whoami` cho biết quyền ngay lúc
  này (`agent.powers`). Mỗi lần dùng là một sự kiện phân công **`power`**, chỉ có id: `{agent, power: "work"|"risky",
  action, threadId?, outcome: "used"|"asked"|"refused"}`, `action` là tool kèm thao tác (`zalo_conversation mute`) hoặc
  khóa của thao tác phải hỏi (`msg.undo`): mọi thao tác rủi ro và mọi thay đổi, còn đọc thì tối đa mỗi giờ một lần cho
  mỗi agent, tool và cuộc trò chuyện.
- **`type`**: `service` (mặc định cho loại `companion`) hoặc `client` (mặc định cho mọi loại khác). Dịch vụ được đánh
  thức khi có tin: luôn `ready` (sẵn sàng), không bao giờ vắng, và chỉ khi tắt (`enabled: false`) thì tin của nó mới
  không tới. Client (ứng dụng tương tác, như một phiên MCP có thể đóng) có thể ngoại tuyến (bên dưới). Đặt trên bản ghi, không bao giờ đoán
  từ các lần gọi của agent.
- **`delivery`**: `live` (mặc định) hoặc `onDemand` (mặc định cho connector OAuth): agent theo nhu cầu lâu không thấy
  hiện `onDemand`, không bao giờ là offline. **`enabled`**: `false` hiện agent là `disabled`.
- **`presenceWindow`** (mặc định `90s`, tối thiểu `10s`): agent được thấy gần đây như vậy, hoặc đang mở
  `zalo_wait_for_message`, là `listening`; `zalo_inbox` `status` đặt `away`.
- **Ai gửi gì** được giữ niêm phong trong `accounts/<ownId>/sent-by.json` (id và tên agent, không có nội dung; 30 ngày,
  5.000 lần gửi mới nhất). `zalo_get_history` và `zalo_search_messages` trả `sentBy: {agent, name, sub}` cho tin của
  chính tài khoản. Trạng thái hiện diện được ghi vào `accounts/<ownId>/agents-presence.json` (tên agent và thời gian).
- `routing.agents`, `routing.marks` và `routing.presenceWindow` trong policy đang chạy thắng tệp và đổi không cần khởi
  động lại (`routing.agents` chỉ trong policy riêng của tài khoản). Xem chúng bằng `zalo-agent mcp agents`, API admin
  `GET /access/<ownId>/agents`, hoặc, với vai trò agent, `zalo_inbox`.

**Phân công.** Với `routing.enabled: true` mỗi tin đến có đúng một người xử lý, do engine quyết định một lần
(src/core/message-router.js) và gắn vào tin dưới dạng `route: {to, by, ruleId, observers}` (cả trong
webhook). Trước hết là các **lệnh gọi**: **từ kích hoạt** của một luồng (`word` và danh sách `words`, tối đa 10: `@từ` ở vị trí gọi, `#từ` ở vị trí gọi
hoặc, khi không từ nào ở vị trí gọi nêu một người xử lý, ở bất kỳ đâu ngoài ngoặc kép,
từ chủ, hoặc từ bất kỳ ai nếu luồng cho phép; từ kích hoạt được bỏ khỏi `text` và giữ trong `rawText`), tên gọi của
Trợ lý (`routing.callNames`), và **tin trả lời** trích một tin agent đã gửi hoặc một tin đã gọi agent đó (tin trả lời của
chính chủ chỉ gọi một agent khi trích một tin agent đó đã gửi, 3.17.0: xem **Tin trả lời là một cuộc gọi** bên dưới).
**Agent được phân công chỉ được gọi bằng từ kích hoạt của các luồng tới nó** (4.0.0): tên ngắn của nó (`@dev`, `#dev`)
là địa chỉ MCP và không gọi ai. **Trong nhóm, lệnh gọi gõ tay cần nhắc thật tới tài khoản trước** (4.0.0): từ bất kỳ ai
ngoài chính tài khoản (kể cả các tài khoản khác của chủ), từ kích hoạt, tên gọi hay `#từ` chỉ được tính khi tin mang một
đoạn mention Zalo của tài khoản này (`@TàiKhoản #dev …`), thẻ đó được bỏ đi trước khi đọc lệnh gọi; gõ trên chính tài
khoản thì chỉ cần từ kích hoạt; lệnh gọi không được tính thì tin là tin không gọi ai (bảng luồng và mặc định, không bao
giờ `by: "trigger"`). Tin trả lời trích tin của một người xử lý không cần nhắc. **Trong tin nhắn riêng** không cần nhắc
và ai cũng gọi được: Trợ lý bằng tên gọi của nó (nó được làm gì cho người gửi là theo mức Hành vi của người đó trên
`call`), một agent khi `who` của từ kích hoạt cho người gửi dùng. Tin của chính tài khoản trích tin của một người xử lý
trong tin nhắn riêng (ngoài My Documents) là chủ trả lời người ở đó, không phải lệnh gọi: chỉ lệnh gọi rõ ràng trong tin
mới tính (4.0.0). Tin của Zalo Bot không gọi ai tiếp theo đi tới agent vừa trả lời người đó trong cuộc trò chuyện
ấy trong `followUpMinutes` của bot (`route.by: "followUp"`; Bot API không cho dữ liệu trả lời;
[zalo-bot.vi.md](zalo-bot.vi.md)). Sau đó là bảng **luồng** (khớp
đầu tiên: `threads`, `threadType`, `myDocuments`, `senders`, nhãn Zalo `labels`, `kinds`, khung giờ `window`,
`mentionsAccount` cho tin nhóm nhắc tới tài khoản hoặc @All; xem **Luồng nhận ai** bên dưới), rồi người xử lý riêng của một Zalo Bot (bot có `handler`
là một agent: `route.by: "bot"`), rồi, với tin của Zalo Bot, **Trợ lý (Companion)** của tài khoản khi nó đang bật (không bị
tắt), bất kể đích của luồng mặc định (`route.by: "bot"`: luồng mặc định, thường là chủ trong ứng dụng Zalo, không
bao giờ trả lời trong cuộc trò chuyện của bot), rồi **mặc định**. Ai trả lời một tin là chuyện giao tin: nó không bao
giờ cho hay lấy quyền, quyền chỉ do các quy tắc Hành vi của chủ quyết định (bên dưới). `@end` của chủ không gọi ai và
không kết thúc gì (không còn gì đang mở để kết thúc). `ownership` của một luồng (`thread`, `message`, `auto`) vẫn được
nhận nhưng bị bỏ qua. Trạng thái hiện diện không bao giờ làm tin
đổi hướng. **Dịch vụ** luôn nhận tin. **Client** đang ngoại tuyến vẫn giữ tin của nó: tin được phân cho nó với
`route.queued: true` (sự kiện `queued` và một dòng log), và client đọc chúng theo thứ tự khi kết nối lại. Client trực
tuyến khi có một lệnh `zalo_wait_for_message` của nó đang mở, và thêm 10 giây sau khi lệnh cuối kết thúc (thời gian để
đọc kết quả và chờ tiếp); ngoài ra là ngoại tuyến, kể cả giữa các lần gọi của client chỉ hỏi định kỳ. Thời gian từ lần
gọi cuối không bao giờ được tính. Tin đầu tiên của mỗi lần vắng trong một cuộc trò chuyện còn mang
`route.absence: {agent, name, notifier, guidance?}`: agent của luồng mặc định (`notifier`, thường là Trợ lý) tự viết
thông báo cho người gửi, theo quy tắc của chính nó, rằng client đang ngoại tuyến và tin đã được xếp hàng; nó nhận tin
kèm quy tắc của người gửi đúng như vậy, như mọi người xử lý khác. Engine không tự gửi câu chữ nào cho việc này;
**`routing.awayNotice`** (tài khoản, tối đa 500 ký tự) là gợi ý của chủ cho thông báo đó. Chỉ agent bị tắt
(`enabled: false`, hoặc vượt hạn mức của gói) mới chuyển tin đi: theo danh sách `fallback` riêng của luồng đúng như chủ
viết (agent khác, `human`, hoặc `{autoReply: text}`), rồi tới **Trợ lý** của tài khoản khi nó đang bật (4.0.0), rồi tới
đích của luồng mặc định, rồi danh sách `fallback` của luồng mặc định, và chỉ sau cùng tới chủ (`human`); mỗi lần như vậy
được ghi log, giữ thành sự kiện `fallback` kèm `before` và `reason`, và báo cho chủ trong My Documents. Tin giữ nguyên
lệnh gọi vốn có (4.0.0): `route.by` là `fallback` và `route.before` là agent bị tắt, còn `call.by` của người xử lý kế
tiếp giữ đúng cách tin đã tới agent đó (`trigger`, `mention`, `reply`, `rule`, …) kèm `call.before: <agent>`. Trả lời
theo tin và dự phòng luôn áp dụng. **Từ 3.9.0**
`routing.claims`, `routing.isolation`, `routing.settings` (`claimTtl`, `humanPause`, `stickyTtl`, `affinityTtl`) và
`sticky` của từ kích hoạt vẫn được nhận nhưng bị bỏ qua: tạm dừng khi chủ trả lời, tập trung, nhận việc và riêng tư theo
agent không còn nữa. Không gì được giao, nhận hay sở hữu: các quy tắc Hành vi bên dưới quyết định agent nào được làm
gì.

**Tin của chính tài khoản.** Mỗi tin tài khoản đã gửi có `isSelf: true` và **`sentFrom`**: `"engine"` khi chính engine
này gửi (một agent qua tool, một thông báo, tin chuyển của nhân viên: client id của nó do phiên của daemon này cấp, hoặc
bản ghi gửi của agent hay `sent-by.json` ghi nhận nó), `"device"` khi chủ tự gõ trên điện thoại, PC hoặc web,
`"console"` (4.11.1) khi chủ gõ trong một ứng dụng chat gửi qua engine này và ứng dụng đó báo như vậy. Daemon
giữ các client id của mình, đã mã hóa, trong `engine-ids.json` 30 ngày (3.14.0), nên lần bù tin sau khi rớt kết nối hay
khởi động lại, kể cả trong My Documents, vẫn nhận ra tin của chính nó. Lệnh CLI chạy bên cạnh daemon (`msg send` và mọi
lệnh gửi khác) báo từng client id cho daemon trước khi gửi (3.14.0), nên tin đó cũng là `engine`; trong hai phút sau một
lần báo như vậy, tin của chính tài khoản có id chưa biết chờ tối đa 3 giây để được báo. Một chương trình khác không phải
engine này gửi bằng đăng nhập của tài khoản thì không báo gì và vẫn được tính là `device`. Tin
`device` ngoài My Documents chỉ tới agent khi nó gọi một agent (từ kích hoạt, `@agent`, trả lời tin của agent), theo
mức của chủ; mọi tin khác là chủ nói chuyện với người khác và không tới ai. Tin `engine` không bao giờ được
phân công. Điều này đúng cả khi tắt phân công.

**Ứng dụng chat mà chủ gõ vào** (4.11.1) truyền `typedByOwner: true` cho `zalo_send_message` với những gì chủ tự gõ. Khi
đó tin là của chính chủ, như tin gõ trên thiết bị: `console` theo mọi quy tắc nói về `device` ở trên và không có
`sentBy`. Chỉ thông tin xác thực có trong `routing.unmarkedCredentials` và không gắn với agent nào được truyền, và không
đi cùng `forMsgId`; mọi trường hợp khác bị từ chối (`NOT_A_PERSONS_CREDENTIAL`) và không gửi gì, nên agent không bao giờ
mạo nhận là chủ được. Tin ứng dụng tự gửi (một thông báo) thì không kèm cờ này và vẫn là `engine`. Văn bản bị tách thành
nhiều tin là một lần gọi: chỉ tin đầu tới người xử lý, kèm `splitInto` (tổng số tin; phần còn lại nằm trong lịch sử).
Gửi lại cùng `clientId` thì không gửi gì và không gọi ai, và tin đầu giữ nguyên là tin của ai, dù lần gửi lại có kèm cờ
hay không. Trong cuộc trò chuyện của Zalo Bot, cờ này không thay đổi gì.

`zalo_group` `upgrade_community` (nâng cấp nhóm lên cộng đồng, không hoàn tác được) và `verify_message` (Zalo gửi cho chủ
tài khoản tin nhắn để định danh tài khoản) cần cùng cờ và cùng loại thông tin xác thực đó. Thiếu thì bị từ chối
(`ONLY_THE_OWNER`), dù có `confirm` hay không và ở mọi chế độ xác nhận: không agent hay ứng dụng nào làm được hai việc này.
CLI có cả hai, kèm `--yes`. Mỗi nhóm chỉ chạy một lần nâng cấp: trong lúc đó, và trong năm phút sau một lần không nhận
được trả lời, lần khác bị từ chối (`UPGRADE_UNDER_WAY`); trong hai phút sau khi nâng cấp
xong, câu trả lời là `ALREADY_COMMUNITY`. Mỗi tiến trình chỉ biết các lần nâng cấp của chính nó: lệnh CLI chạy bên cạnh
máy chủ không thấy lần của máy chủ và ngược lại, nên đừng yêu cầu ở cả hai nơi. `community_check` và `verify_status` cho biết về tài khoản của
chủ, nên agent đang trả lời tin của người khác thì không nhận được.

**`routing.myDocuments`** (tài khoản) `{handler: "companion" | "routes" | "agent:<slug>", words: [...]}`: tin của chủ
trong My Documents đi đâu. My Documents cũng là thư mục ghi chú và tệp của chủ, nên khi có khóa này chỉ tin được gắn thẻ
mới tới agent: với handler là một agent, đúng các cách gọi agent đó ở nơi khác: `@` ở vị trí gọi và `#` ở bất
kỳ đâu ngoài ngoặc kép, với slug của nó, tên của nó (cả tên nhiều từ: `@Shop AI …`, `#Shop AI`, `#ShopAI`), các
`callNames` của nó hoặc một từ trong `words`, và tên hay tên gọi viết trơn khi là cả tin hoặc theo sau là `,` hoặc `:`;
không phân biệt hoa thường và dấu tiếng Việt (`@tro ly` gọi "Trợ lý"). `routing.callForms` của agent cũng áp dụng ở
đây (3.14.0): chỉ `#` thì không dạng `@` nào gọi được trong My Documents, chỉ `@` thì không dạng `#` nào gọi được; tên
trơn luôn gọi được. Với `routes`, từ kích hoạt của một luồng hoặc
`@<agent>`. Mọi tin khác, kể cả tin trả lời, tới `nobody` (`route.by: "myDocuments"`, chỉ được ghi nhận). `route_test`
của `zalo_inbox` và ô thử của console đi đúng đường đó cho cuộc trò chuyện của chính tài khoản hoặc `me`. Không đặt: My Documents được
định tuyến như mọi cuộc trò chuyện. `owners` của một Zalo Bot (`bots.<tên>.owners`) làm tin của chủ gửi bot được tính
là của chủ với `senders: owner`.

**`routing.callNames`** (tài khoản, 3.9.2) `{"<slug của Trợ lý>": ["@AI", "Shop AI", ...]}`, tối đa 50 mục, mỗi mục 20
tên: tên gọi (handle) và các từ gọi của Trợ lý, như console hiển thị. Mỗi tên gọi nó: `@Tên` hoặc `#Tên` trong ba từ
đầu, `#Tên` ở cuối, hoặc tên trơn là cả tin nhắn hoặc theo sau là "," hay ":" ("AI, …", "Shop AI: …"), kể cả tên nhiều
từ ("@Shop AI chào"); không phân biệt hoa thường và dấu tiếng Việt, và các từ có thể viết liền (4.1.0: `@BeNa`,
`@Bé Na` và `#bena` đều gọi "Bé Na"; từ kích hoạt của luồng vẫn so đúng như đã viết); không bao giờ trong dấu ngoặc kép. Tên trơn chỉ mở đầu một câu ("AI là gì…") là lời của chính
người gửi. Từ bất kỳ ai (4.0.0), theo các quy tắc gọi ở trên (trong nhóm, sau khi nhắc tới tài khoản, trừ khi chính tài
khoản gửi). Tên ở đầu tin được bỏ khỏi văn bản như `strip` của từ kích hoạt. **Từ 4.0.0 tên ghi cho agent khác không gọi
ai**: agent được phân công chỉ được gọi bằng từ kích hoạt của các luồng tới nó (chúng vẫn dùng được trong My Documents
với người xử lý `agent:<slug>`).

**`routing.peers`** (tài khoản, 3.9.2) `{rank, accounts: [{phone, rank, names}]}`, tối đa 20 tài khoản, mỗi tài khoản 60
tên: các tài khoản khác của chủ trên dịch vụ, mỗi tài khoản theo số điện thoại (tra qua tài khoản này, như
`ownerPhones`), kèm các tên gọi responder của nó và thứ tự (tài khoản chính trước). Khi một lời gọi trong nhóm sẽ được
nhiều tài khoản nhận (cả hai đều trả lời `@AI`), chỉ đúng một tài khoản trả lời: tài khoản gửi tin, nếu nó có responder
được gọi; nếu không, tài khoản được @nhắc trong tin; nếu không, tài khoản đầu tiên theo thứ tự trong số các tài khoản
có trong nhóm (thành viên đọc từ Zalo tối đa 10 phút một lần, hoặc đã thấy nhắn ở đó). Các tài khoản còn lại chuyển tin
tới `nobody` (`route.by: "peer"`); khi tắt định tuyến, tin mang `elsewhere: true` và không có `calls`.

**`routing.callForms`** (tài khoản, 3.13.0) `{<tên ngắn của Trợ lý>: ["@", "#"]}`: các dạng gọi của các
`routing.callNames` của Trợ lý, như `forms` của từ kích hoạt một luồng: `@` (ở đầu tin hoặc trong vài từ đầu),
`#` (ở bất kỳ đâu ngoài phần trích dẫn), hoặc cả hai. Bỏ trống thì responder nhận cả hai. Tên trơn ("AI, …") luôn gọi
được. Một dấu mà responder không nhận, ở vị trí gọi, thì không gọi ai ở tài khoản này, nên trong nhóm là tin gửi cho nơi khác.

**`routing.mentionCalls`** (tài khoản, 3.13.0) `{self, all}`, mỗi khóa `true` hoặc `false`: một lần nhắc (mention) thật
của Zalo tới tài khoản trong nhóm (một đoạn mention mang đúng user id của tài khoản, không phải "@Tên" gõ tay) có gọi
Companion của nó như khi gọi tên hay không (`self`, từ 4.0.0 mặc định `false`: "Để tôi tự trả lời"; `true`: "Để trợ lý
trả lời"), lần nhắc do người khác gửi; và @All của người khác có gọi hay không (`all`, từ 4.0.0 mặc định `true`: Trợ lý
đọc cuộc trò chuyện và có thể không nói gì); `route.by` và `call.by` ghi `mention`. @All của chính chủ, từ tài khoản này
hay tài khoản khác của chủ, không bao giờ gọi. Nhắc tới tài khoản vẫn mở lệnh gọi gõ sau nó (`@TàiKhoản #dev`) dù `self`
thế nào. Tin trả lời trích một tin do một agent của tài khoản gửi thì tới
đúng agent đó (`by: "reply"`) kể cả khi tin cũng nhắc tới tài khoản (3.17.0): lời gọi rõ ràng trong tin vẫn được ưu
tiên, và chỉ lần nhắc không trích tin của agent nào mới gọi Companion. Nhắc chính id của người gửi không bao giờ tính. **Trong nhóm, mỗi tài
khoản chỉ trả lời tin gửi tới nó** (3.13.0): sau các lời gọi của chính nó, lần nhắc tới nó và tin trả lời một responder
của nó, tin nhóm gửi cho nơi khác (mở đầu bằng lần nhắc một người dùng khác, một `@từ` hoặc `#từ` ở vị trí gọi không
gọi responder nào của tài khoản, tên của một tài khoản khác của chủ trong `routing.peers`, dạng `@` hay `#` ở bất kỳ đâu;
và, từ 3.14.0, tên mà trợ lý của một người dùng khác dùng trong nhóm đó, ở vị trí gọi, kể cả tên trơn, "Bot B, …") tới `nobody`
(`route.by: "elsewhere"`), không bao giờ tới luồng không có từ kích hoạt hay luồng mặc định; mọi tin nhóm khác của chủ
(bất kỳ tài khoản hay id nào của chủ) tới `nobody` (`route.by: "own"`). Hashtag nằm sau trong tin của khách (`#donhang`,
`#sale`) là lời của khách: vẫn đi theo bảng luồng và luồng mặc định. Tin gọi đúng responder mà một luồng hoặc luồng
mặc định giao cho được ghi `by: "trigger"`. Khi tắt định tuyến, Companion chỉ nhận tin nhóm gửi tới nó hoặc không gửi
riêng cho ai (`call.by`: `trigger`, `mention`, `reply` hoặc `companion`); tin khác mang `elsewhere: true` và không có
`calls`. Trợ lý của một người dùng khác được biết trong một nhóm khi nó đã nhắn ở đó và tin của nó được biết là của một
AI (lần gửi được báo qua dịch vụ, hoặc từ một tài khoản của chủ): theo tên trong dấu của nó (`🤖 <tên>:`) và tên Zalo của
tài khoản nó nhắn từ đó. Các tên này giữ trong bộ nhớ 30 ngày kể từ tin cuối của nó ở đó, theo từng nhóm; sau khi khởi
động lại, daemon học lại khi trợ lý đó nhắn lần sau. Tên của các responder của chính tài khoản này mà không trợ lý
nào của chủ khác trong nhóm dùng thì được ưu tiên hơn tên của họ. **Tên cả hai cùng dùng** (4.0.0; cả hai Companion
đều tên "AI"): một lời gọi gõ tay `@AI …`, `#AI` hay `AI, …` không gọi responder nào của tài khoản này, kể cả lời gọi
gõ tay của chủ: tin đi tiếp như tin không gọi ai (bảng luồng và luồng mặc định, `route.by` và `call.by` như tin không
gọi ai) và mang `route.ambiguous: {name}` (khi bật định tuyến) và `ambiguous: {name}` trên `call` của mỗi responder
(bật hay tắt định tuyến); sự kiện định tuyến của nó mang `ambiguous: true` (chỉ id). Lần nhắc thật tới tài khoản, tin
trả lời trích tin của một agent của nó và từ kích hoạt riêng của một luồng vẫn gọi. Tên học từ một tài khoản của chính
chủ không bao giờ làm lời gọi thành mơ hồ (`routing.peers` chọn tài khoản trả lời).

```json
"routing": {
  "enabled": true,
  "owners": ["<user id Zalo khác của chủ>", "bot:<tên bot>:<id của chủ trên bot đó>"],
  "routes": [
    {"id": "dev", "target": "dev", "match": {"trigger": {"word": "@dev"}}},
    {"id": "tickets", "target": "staff:lan", "match": {"trigger": {"word": "#ticket", "who": "anyone"}}},
    {"id": "dms", "target": "ai", "match": {"threadType": "dm"}, "fallback": ["dev", "human"]}
  ],
  "default": {"target": "human"},
  "staff": [{"id": "lan", "name": "Lan", "channels": ["zalo"], "zaloUserId": "<user id Zalo của Lan>"}],
  "access": {"groups": [{"id": "me", "who": "owner", "level": "full"}], "default": "read"}
}
```

- **Luồng nhận ai (3.9.0).** **`who`** của từ kích hoạt: `owner` (mặc định), `anyone`, `people` (kèm `users` và/hoặc
  `phones`, tra qua tài khoản như `ownerPhones`) hoặc `labels` (kèm `labels`: nhãn Zalo trên tin nhắn riêng của người
  gửi, dù họ viết ở đâu); chủ luôn dùng được từ kích hoạt (từ 4.0.0 `@slug`/`#slug` của chính agent không gọi ai).
  **`match.senders`**: một danh sách (`owner`, `anyone`, user
  id) hoặc `{users, phones}`. **`match.labels`** (nhãn Zalo của cuộc trò chuyện, tối đa 50): mỗi nhãn là `{id, text}`
  hoặc chỉ phần chữ. Nhãn được khớp **theo id trước**, nên đổi tên nhãn trong Zalo vẫn giữ luồng; theo chữ (không phân
  biệt hoa thường) khi luồng không ghi id, hoặc id đó không còn là nhãn của tài khoản; nhãn có id mà tài khoản vẫn còn
  thì không bao giờ khớp một nhãn khác cùng chữ. Ví dụ:
  `{"id": "partners", "target": "dev", "match": {"labels": [{"id": "5", "text": "Partner"}], "trigger": {"word": "#dev", "who": "labels", "labels": [{"id": "3", "text": "VIP"}]}}}`.
  Hộp thử của console (`route-test`) nhận `labels` (của cuộc trò chuyện) và `senderLabels` (của tin nhắn riêng người gửi).
- **Từ kích hoạt chỉ là lệnh gọi khi ở vị trí gọi (3.9.0)**, một quy tắc chung cho `@từ` và `#tag`. Trước hết bỏ
  qua các lượt nhắc tên ở đầu tin (theo dữ liệu nhắc tên của Zalo: trả lời trích dẫn trong nhóm bắt đầu bằng @Tên của
  người được trích; có thể có nhiều lượt liền nhau), và thẻ của chính tài khoản ở bất kỳ chỗ nào. Sau đó lệnh gọi là
  **`@từ` hoặc `#tag` đầu tiên trong 3 từ đầu** (`CALL_WINDOW_WORDS`), cùng các từ kích hoạt đứng ngay sau nó
  (`@dev #dev`), cộng với **chuỗi `#tag` ở cuối tin** (sau nó chỉ còn tag, khoảng trắng và dấu câu). Vậy `#dev chào`,
  `Hi #dev, can you…`, `Chào anh @dev …`, `chào #dev`, `… cảm ơn #dev #gấp` là lệnh gọi; từ kích hoạt nằm sâu hơn trong
  câu (`khi khách hỏi thì trả lời kèm #dev`) là đang nói về luồng, không bao giờ là lệnh gọi; từ trong dấu ngoặc kép,
  dấu backtick, hoặc trong tin được trả lời cũng vậy. Khi các từ ở vị trí gọi nêu **hai người xử lý khác nhau trở
  lên** (`#dev #helper giúp với`), tin không gọi ai: nó đi theo bảng luồng và mặc định (trace `several responders
  named: not a call`); hai từ kích hoạt của cùng một người xử lý vẫn là một lệnh gọi. Từ kích hoạt là từ đầu tiên thì
  được bỏ khỏi `text` (`strip`); từ ở sau thì giữ nguyên. Hộp thử của console (`route-test`) nhận `mentions` (các
  khoảng `{pos, len}`) để bỏ qua các lượt nhắc tên ở đầu như vậy.
- **Tin đã phân cho người khác** (I8): mỗi tin đã phân công có `route.to` (người xử lý được chọn) và `route.by`
  (`trigger`, `reply`, `rule`, `bot`, `default`, `fallback`, ...); tin phân cho agent khác không có mục của Trợ lý trong
  `calls` và không nằm trong khung nhìn riêng của nó. Quy tắc của Trợ lý định đánh thức với tin như vậy đọc `route.to` và im
  lặng trừ khi nó là Trợ lý (hoặc `route.by` là `default`, người xử lý của luồng mặc định).
- Mỗi agent đọc tin của mình: `zalo_get_messages` và `zalo_wait_for_message` nhận `view: "mine"` (mặc định khi bật phân
  luồng: tin phân cho nó, tin nó quan sát có `role: "observe"`) hoặc `"all"` (thêm mọi tin khác quy tắc cho nó đọc, mỗi tin
  có `forMe`). Kết nối không gắn với agent nào (khóa của chính chủ, CLI hay stdio của tài khoản) thấy mọi tin, đã phân hay
  chưa (4.0.0).
- **Nhân viên** `staff:<id>` với `channels` `console` (trả lời trong console) và/hoặc `zalo` (tin được chuyển tới Zalo của
  nhân viên; câu trả lời của họ được gửi lại cho khách từ tài khoản này kèm dấu của họ).
- **`@agents`** chủ gõ ở bất kỳ cuộc trò chuyện nào được trả lời trong My Documents của chủ: các agent, cách gọi từng
  agent (từ kích hoạt của các luồng tới nó, tên gọi của Trợ lý, mỗi dạng gọi ghi một lần: `build · @ hoặc #`) và trạng
  thái của chúng.
- `zalo_inbox` có `route_test`, `origin` và, từ 3.17.0, `handoff`: Trợ lý (Companion) của tài khoản chuyển một tin
  đến (`threadId`, `msgId`) cho agent khác (`to`, `reason` tùy chọn), agent đó nhận tin trong hàng đợi như được định
  tuyến cho nó (`route.by: "handoff"`, `route.handoff: {from, reason}`, `call.by: "handoff"`; tin trả lời trích tin đó
  tới agent đó), không gì được gửi vào cuộc trò chuyện, mỗi tin một lần; agent ngoại tuyến thì tin chờ nó kèm thông báo vắng mặt (`calls`, trả về `[]`, và `done`, trả về `{closed: [], open: []}`, vẫn
  được nhận thêm một phiên bản). `resend` (kết nối của Trợ lý, hoặc kết nối không gắn agent nào) đưa lại vào hàng đợi
  những tin đã vào dead-letter chỉ vì bên nhận webhook vắng mặt lâu hơn `webhookMaxAge`: chúng được giao lại sau các tin
  mới, kèm `recovered: true`, và câu trả lời cho biết số tin (`resent`). API admin trả lời cùng phép thử ở `POST /access/<ownId>/route-test`
  (với luồng chưa lưu, cho ô thử của console; `message` nhận `threadId`, `threadType`, `senderId`, `fromOwner`,
  `fromDevice`, `text`, `kind`, `channel`, `myDocuments`, `mentionsMe`, `bareText`, `labels`).
- **Bảng điều khiển xem bộ phân công đang chạy** (`POST /access/<ownId>/routing`, `{action, ...}`, do daemon của tài
  khoản trả lời; 409 `DAEMON_NOT_RUNNING` khi không có daemon): `events` (quyết định phân công, chuyển giao, lệnh tool
  bị từ chối; chỉ có id, không bao giờ có nội dung tin; lưu niêm phong trong `routing-events.json` ở
  thư mục tài khoản `routing.logDays` ngày, mặc định 7, ít nhất một, tối đa 5.000 sự kiện mới nhất, giữ qua các lần khởi
  động lại), `calls` (trả về `{calls: []}`: không còn gì đang mở; giữ cho console cũ), `pass` (chuyển
  giao của một quy tắc Trợ lý: một tin và tin nó trích, cho một agent, một nhân viên hoặc `human`; chạy cả khi tắt phân
  công; chỉ là giao tin, không bao giờ nâng mức, `read` vẫn là `read`; kết quả có `callId: null`, `forMsgId`, `level`), và
  hộp thư của nhân viên trả lời trong bảng điều khiển: `inbox`, `thread` (tin đã lưu của cuộc trò chuyện), `send` (gửi từ
  tài khoản này kèm dấu của nhân viên). Nhân viên chỉ thấy các cuộc đã được gửi cho mình (`NOT_ROUTED`: "This
  conversation was not sent to you."). Fleet controller phát mỗi sự kiện mới trên `GET /zalo/admin/events` dưới tên
  `routing` (không gửi qua webhook admin).

**Mức quyền (`routing.access`, tài khoản; 3.9.0, 3.11.0).** Agent nào được đọc và làm gì trong một cuộc trò chuyện
chỉ do các quy tắc Hành vi của chủ cho những người ở đó quyết định, như nhau cho Trợ lý và mọi agent được phân công. Ai
trả lời một tin (từ kích hoạt, tên gọi của Trợ lý, trả lời tin của nó, một luồng trong bảng, luồng mặc định, người
xử lý của Zalo Bot, chuyển giao của một quy tắc Trợ lý, agent quan sát, thông báo vắng) là chuyện giao tin, không bao giờ
cho hay lấy quyền: không gì được giao, nhận, sở hữu hay ràng buộc, và không gì còn mở. Mỗi tin agent nhận mang **quy tắc
của người gửi** (mức của người gửi, bên dưới), và lệnh tool nêu tin mà nó trả lời (**`forMsgId`**) được quyết định theo
đó: **trong cuộc trò chuyện của tin** theo mức của người gửi (tin của chủ: mức của chủ); **ở nơi khác, và việc của cả
tài khoản**, chỉ những gì quy tắc của người đó cho phép bên ngoài: chủ theo mức của chủ, người gửi `full` thì `full`,
người khác thì không gì cả (`OUTSIDE_SENDER_RULE`). Điều này đúng cả trên khóa riêng của chủ. **Lệnh tool không nêu tin
nào** (chủ, 2026-12-10): **mọi kết nối đã đăng nhập đều làm thay chủ**, theo mức của chủ, ở mọi nơi, kể cả My
Documents: khóa riêng của chủ, CLI và stdio của chủ, khóa API của bất kỳ agent nào, mọi lần đăng nhập OAuth chủ đã duyệt
(trên địa chỉ của tài khoản `/mcp` hay của một agent `/mcp/a/<slug>`), khóa của Trợ lý (có hay không có header, bên
dưới) và của mọi agent được phân công. Không kết nối nào vào được nếu chủ chưa duyệt, nên lệnh không nêu tin nào là
chính chủ đang làm việc; agent trả lời tin của người khác thì nêu tin đó (`forMsgId`) và bị giới hạn theo quy tắc của
người gửi. Ngoại lệ duy nhất là agent gắn với thông tin `open` (máy chủ không đòi token: ai vào được cũng là agent đó):
nó không bao giờ có quyền của chủ và, khi không nêu tin nào, chỉ được tra cứu: đọc ở mức cả tài khoản (tên, hồ sơ, tra
cứu), và danh sách cuộc trò chuyện chỉ hiện những cuộc mà quy tắc cho những người ở đó cho phép đọc (tin nhắn riêng:
nhóm của người kia; nhóm: quy tắc của nhóm; My Documents: không gì), không kèm nội dung tin. Khi đó đọc, tìm hay gửi
trong bất kỳ cuộc trò chuyện nào, kể cả My Documents, và mọi thay đổi tài khoản đều bị từ chối **`FOR_MSG_REQUIRED`**
(hãy nêu tin bạn đang trả lời). Kết nối không gắn agent trên máy chủ như vậy là người gọi của chính máy chủ và làm thay
chủ. Gửi vào My Documents khi trả lời một tin, hoặc từ kết nối của chủ, luôn được phép (đó là báo cho chủ).

Các mức là các nhóm Hành vi của tài khoản, theo thứ tự, nhóm đầu tiên khớp người gọi được dùng:

```json
"access": {
  "groups": [
    {"id": "me", "who": "owner", "level": "full"},
    {"id": "vip", "who": "people", "users": ["<user id>"], "phones": ["0901234567"], "level": "reply", "voice": "assistant"},
    {"id": "whole", "who": "labels", "labels": [{"id": "3", "text": "Khách sỉ"}], "level": "reply", "voice": "me"},
    {"id": "team", "who": "everyone", "where": {"kind": "threads", "threads": ["<group id>"]}, "level": "full"},
    {"id": "dms", "who": "everyone", "where": {"kind": "dm"}, "level": "reply"},
    {"id": "all", "who": "everyone", "level": "read"}
  ],
  "default": "read"
}
```

- Mỗi nhóm hỏi **ai** viết tin và **ở đâu** (3.9.0). **`who`**: `owner` (danh sách chủ bên dưới; chủ luôn nhận mức của
  nhóm owner đầu tiên có `where` chứa cuộc trò chuyện, dù nó đứng ở đâu, `full` nếu không có), `people` (`users`, và
  `phones` tra qua tài khoản như `ownerPhones`), `labels` (`labels`, mỗi nhãn `{id, text}` hoặc phần chữ: nhãn Zalo trên
  tin nhắn riêng của người gửi, dù họ viết ở đâu; khớp theo id trước, như luồng khớp nhãn), `everyone`. **`where`**
  (mặc định `{"kind": "any"}`): `any`, `dm` (mọi tin nhắn riêng), `group` (mọi nhóm), `threads` (`threads`: các cuộc trò
  chuyện liệt kê, riêng hay nhóm đều được) hoặc `labels` (`labels`: cuộc trò chuyện có một trong các nhãn đó).
  **`who: "groups"`** kèm `groups` (id cuộc trò chuyện) vẫn được đọc như `who: "everyone"` với
  `where: {"kind": "threads"}`; cách viết này **đã lỗi thời** và không nhận `where`. **`level`**: `none`, `read`,
  `reply` hoặc `full`. **`default`**: mức của người gọi không khớp nhóm nào
  (`read` nếu không đặt). **`voice`** (không bắt buộc, 4.0.0): `assistant` hoặc `me`, mọi người xử lý nói với người gửi
  thuộc nhóm này theo giọng nào (có dấu hay không), thay cho `voice` riêng của từng agent; nhóm của chủ không nhận (với chủ
  luôn là `assistant`). Tối đa 100 nhóm; `id` gồm 1 tới 64 chữ, số, `_` hoặc `-`. **Không có khối này thì chủ là
  `full`, mọi người gọi khác là `reply`** (được trả lời trong chính cuộc trò chuyện của họ, không gì ngoài đó). Khối không hợp lệ thì đóng chặt (không nhóm nào,
  `default: read`) và được ghi log.
- **Người gọi** của một tin: người kia trong tin nhắn riêng, người gửi trong nhóm (nếu không có thì chính nhóm); là chủ
  với tin của chính tài khoản và mọi người trong danh sách chủ.
- **Danh sách chủ** (một danh sách cho phân công, mức quyền, quy tắc và bot): chính tài khoản, `routing.owners` (các user
  id Zalo khác của chủ, và `bot:<tên bot>:<id>` cho id của chủ trên một Zalo Bot của tài khoản; tối đa 200), các id tìm
  được cho `routing.ownerPhones`, và `bots.<bot>.owners` của từng bot.
- **AI trên tài khoản khác của chủ không phải là chủ.** Tin từ một tài khoản khác của chủ (một id trong `routing.owners`
  hoặc tìm được cho `routing.ownerPhones`, không bao giờ là chính tài khoản này) mà chữ bắt đầu bằng một dấu AI là tin
  của AI: `🤖` (mọi dấu mặc định của agent `🤖 <tên>:` và dấu riêng của Companion), một dấu trong **`routing.aiMarks`**
  (tài khoản; tối đa 200 dấu, mỗi dấu 1 đến 40 ký tự: dấu của các agent trên các tài khoản khác của chủ, do SAGENT điền)
  hoặc dấu của một agent của chính tài khoản này. Tin đó không gọi ai (`route.by: "ai"`), không bao giờ có quy tắc của chủ, dù bật
  hay tắt phân công, và tin trả lời trích nó cũng không là cuộc gọi, nên hai tài khoản của cùng một chủ trong một cuộc
  trò chuyện không bao giờ trả lời nhau. Tin chủ tự gõ không có dấu và vẫn là của chủ. Chỉ engine của tài khoản gửi mới
  biết chính xác tin nào nó gửi: `zalo_inbox` `origin` trả lời, với các id tin nhắn, engine này có gửi chúng không (một
  agent, một thông báo, một tin nhân viên chuyển), để một chương trình phục vụ nhiều tài khoản (Companion) hỏi.
- **AI không bao giờ là một người, trên mọi tài khoản của hệ thống.** Mỗi tin AI gửi qua một tài khoản (của một agent
  hay Companion qua các công cụ, một tin tự trả lời khi vắng; không bao giờ là lời nhân viên được chuyển) là một sự kiện
  phân công **`aiSent`** (các id tin nhắn, không gì khác). Fleet controller báo ngay cho mọi daemon khác cùng máy
  (`/routing` `aiSent` trên kênh daemon) và nhận các tin từ máy khác qua **`POST /zalo/admin/ai-sent`** `{msgIds}`
  (khoá quản trị), do control plane (SAGENT) chuyển tiếp. Id tin nhắn giống nhau với mọi thành viên, nên daemon biết
  chính xác tin đến nào do AI gửi qua một tài khoản khác, có dấu hay không, dù ai sở hữu tài khoản đó: tin đó mang
  **`ai`** (`{by: "owner"}` từ một tài khoản của chủ: không gọi ai, `route.by: "ai"`; `{by: "service"}` từ tài khoản
  của người khác: không bao giờ là chủ, áp dụng quy tắc của chính người gửi). **Không có chuỗi AI nói với AI:** AI ở đây
  trả lời AI của tài khoản khác một lần; tin AI tiếp theo trong cuộc trò chuyện đó không gọi ai (`ai.loop`,
  `route.by: "aiLoop"`) cho tới khi một người viết vào đó. Tin có thể là của AI (từ một tài khoản đã từng gửi tin AI,
  hoặc bắt đầu bằng một dấu AI) chờ tối đa 8 giây để nhận báo cáo về lần gửi đó; báo cáo đến sau khi tin đã được quyết
  định vẫn được tính, và lấy lại quyền của chủ mà quy tắc người gửi của tin đó đã cho (`forMsgId` nêu tin đó không còn
  làm thay chủ).
- **Tin trả lời là một cuộc gọi** khi nó trích tin của một agent, hoặc một tin đã gọi agent đó (từ kích hoạt, tin trả
  lời agent, tin My Documents có gắn thẻ). Tin mà một luồng trong bảng, handler của Zalo Bot hay luồng mặc định giao
  cho agent thì không gọi ai: tin trả lời trích nó được phân công như mọi tin khác. **Tin trả lời của chính chủ** (từ
  chính tài khoản hoặc các id khác của chủ) chỉ gọi một agent khi trích một tin agent đó đã gửi (3.17.0): chủ và các
  agent của chủ dùng chung tài khoản, nên khi chủ trích tin của chính mình, hoặc tin của một người đã gọi Companion (nhắc
  tên chủ, một `#thẻ`), là chủ đang trả lời mọi người, không phải một cuộc gọi. Tin agent đã gửi được nhận ra theo
  `msgId`, hoặc theo `cliMsgId` khi tin được trích không có `msgId`. Tin trả lời của người khác gọi như trên.
- **Một lệnh tool cần gì**: đọc cần `read`; gửi, chuyển tiếp, thả cảm xúc, thu hồi, đang gõ và đánh dấu đã đọc cần
  `reply`; mọi thứ thay đổi tài khoản hay cuộc trò chuyện cần `full`. Bảng tin của một cuộc trò chuyện xét theo từng
  action (`BOARD_ACTION_NEEDS`, src/mcp/routed-threads.js): `zalo_reminder` `list`, `info`, `responses`, `zalo_note`
  `list` và `zalo_poll` `info` cần `read`; `zalo_reminder` `create` (trong tin nhắn riêng hay nhóm), `zalo_note`
  `create` và `zalo_poll` `create`, `vote`, `unvote`, `add_options`, `share` cần `reply`, cả `zalo_reminder` `answer`;
  `zalo_reminder` `edit`, `remove`, `zalo_note` `edit`, `remove`, `pin_item`, `unpin_item`, `pin_message`,
  `unpin_message`, `pin_top`, `star`, `unstar` và `zalo_poll` `lock` cần `full` (`remove` và `lock`
  còn được hỏi lại trước). Mọi tool và danh sách dùng cùng một quyết định: cuộc
  trò chuyện mà lệnh nêu được kiểm ở đó (tin nhắn, bình chọn hay nhắc hẹn nêu không kèm cuộc trò chuyện thì theo cuộc bộ
  nhớ đệm biết; cuộc bộ nhớ đệm không biết bị từ chối trừ khi bên gọi có quyền của chủ, `OUTSIDE_SENDER_RULE`,
  `FOR_MSG_REQUIRED` hoặc `CALLER_LEVEL`); lệnh không nêu cuộc nào là việc
  của cả tài khoản (hồ sơ, bạn bè, tra cứu); các danh sách và tìm kiếm (`zalo_list_conversations`, `zalo_list_threads`,
  `zalo_search_threads`, `zalo_search_messages`, các danh sách của `zalo_conversation`) được lọc theo những gì người gọi
  được đọc (`zalo_search_messages`, có nội dung tin trong kết quả, cần `forMsgId` với kết nối không phải của chủ: agent trên
  máy chủ không đòi token), kể cả
  cuộc trò chuyện Zalo Bot (`zb:`).
- **Từ chối** (không gì tới Zalo): `CALLER_LEVEL` (mức không cho phép), `OUTSIDE_SENDER_RULE` (ngoài cuộc trò chuyện
  của tin đã nêu, quy tắc của người gửi không tới), `UNKNOWN_MESSAGE` (`forMsgId` đã nêu không được biết ở đây), `FOR_MSG_REQUIRED` (kết nối không phải của chủ, tức agent trên máy chủ không đòi
  token, không nêu tin nào mà đòi nội dung một cuộc trò chuyện, gửi tin hay thay đổi), `CONVERSATION_HELD` (một người
  đang nhận cuộc trò chuyện, bên dưới). Mỗi lần
  là một sự kiện `refusedSend` kèm `code`; `NO_WORK_POWER` (agent có `powers.work` tắt, ở trên) là một sự kiện `power`. `CALL_CLOSED` và `OUTSIDE_CALL` không bao giờ được gửi nữa.
  Hai câu trả lời không thuộc các quy tắc này và giống nhau với mọi bên gọi: `BAD_ID` (một tham số không được viết như một
  id, hoặc không đúng dạng mà lệnh đó mô tả; tham số đó được nêu tên) và `WRONG_CONVERSATION` (`threadId` hoặc `groupId` đã cho không phải cuộc trò chuyện của tin
  nhắn, nhắc hẹn, bình chọn hay ghi chú nêu cùng).
- **Cuộc trò chuyện đã có người nhận: `routing.held`** (4.10.0; chính sách riêng của tài khoản; tối đa 2000) liệt kê
  `{"threadId": "<id>", "since": "<giờ ISO>", "until": "<giờ ISO>"}`. Khi một cuộc đang được giữ, mọi lệnh của kết nối AI
  cần mức `reply` hoặc `full` ở đó bị từ chối với `CONVERSATION_HELD`, có nêu tin hay không, kể cả ở cuộc trò chuyện của
  Zalo Bot (`zb:`), và tin tự động báo vắng không được gửi. Vẫn được: đọc, `zalo_sync`, các thông tin xác thực trong
  `unmarkedCredentials` (con người), câu trả lời của nhân viên được chuyển tiếp, và lệnh nêu một tin mà chính chủ tài
  khoản gọi agent (từ kích hoạt, nhắc tên, trả lời tin của agent, hoặc mọi tin trong My Documents). Tin nhắn vẫn được
  phân công và chuyển tới như thường. `until` được so với đồng hồ của máy này ở mỗi lệnh; không có thì giữ tới khi danh
  sách không còn nêu cuộc đó. Việc kiểm tra diễn ra khi lệnh bắt đầu và lại một lần nữa
  trước mỗi tin: một lượt tải tệp lên đang chạy vẫn chạy hết, nhưng tin của nó không được gửi, phần còn lại của một lần gửi
  nhiều tin cũng vậy.
- **Trên mỗi tin** agent đọc: **`call: {id: null, level, owner, group, callerId, by, forMsgId}`**, quy tắc của người gửi
  như khi tin tới agent này: `level` là mức của người gửi, `by` là cách tin tới nó (`trigger`, `rule`, `observe`,
  `absence`, `pass`, `companion`, ...), `forMsgId` là `msgId` của tin; `id` luôn là null (giữ thêm một phiên bản cho
  client cũ). Không giới hạn theo vai trò: agent quan sát và agent báo vắng nhận đúng mức của người gửi. Webhook và bộ
  đệm mang của mọi agent dưới dạng **`calls: {<slug>: {...như trên}}`**. Khi tắt phân công, Trợ lý của tài khoản (agent
  loại `companion`, đang bật) vẫn nhận mọi tin kèm quy tắc của người gửi.
- **Mọi tool nhận `forMsgId` tùy chọn**: tin mà lệnh tool trả lời, quyết định theo quy tắc của người gửi tin đó (ở
  trên), cả trên khóa riêng của chủ. Engine nhớ kết quả quy tắc của mỗi tin chỉ trong bộ nhớ, nếu không thì tính lại từ
  bộ nhớ đệm (sau khi khởi động lại chỉ tin của chính tài khoản mà không agent nào gửi mới được tính là của chủ).
  **`callId`** (3.9 tới 3.10) đã lỗi thời và còn được nhận thêm một phiên bản: chỉ được ánh xạ tới tin của nó khi daemon
  đọc được trạng thái phân công của 3.10 có cuộc gọi đó, nếu không thì bị bỏ qua (không bao giờ bị từ chối). `zalo_inbox`
  `whoami` trả `calls: []` và lệnh không nêu tin nào làm thay ai (`actsFor`: `owner` với mọi kết nối đã đăng nhập,
  `rules` với agent trên máy chủ không đòi token hoặc agent có `powers.work` tắt).
- **Việc riêng của Trợ lý** (3.9.1): một yêu cầu từ Trợ lý của tài khoản (agent loại `companion`) trên khóa riêng của nó
  có header **`X-Zalo-Call: none`** là việc hệ thống của runtime (tên của tài khoản và của chủ, My Documents của chủ,
  danh sách cuộc trò chuyện cho các bản tóm tắt, thông báo cho chủ, việc của chủ) và làm thay chủ. Nó không bao giờ là
  của một lượt AI. Từ 3.11 khóa của Trợ lý làm thay chủ cả khi không có header (mọi kết nối đã đăng nhập đều vậy, khi
  không nêu tin nào), nên header không đổi gì về quyền của chủ; nó vẫn được giữ và vô hại.
  Header chỉ được chấp nhận từ kết nối riêng của Trợ lý; yêu cầu khác có header này vẫn là yêu cầu thường, và yêu cầu
  nêu `forMsgId` luôn được quyết định theo quy tắc của người gửi tin đó.
- **Giữ qua khởi động lại**: trạng thái phân công (`routing-state.json`, phiên bản 3) giữ tin nào đã phân cho ai và hộp
  thư nhân viên, không gì về quyền. Trạng thái phiên bản 2 (3.9 tới 3.10) vẫn đọc được và các cuộc gọi đang mở trong đó
  bị bỏ. Trạng thái của 3.8 (phiên bản 1) vẫn đọc được: giữ tin nào đã phân cho ai và hộp thư nhân viên; bỏ các quyền
  cuộc trò chuyện vĩnh viễn, nhận việc, tạm dừng và tập trung. Tệp `owner-proofs.json` còn sót được xóa.
- Các sự kiện phân công `callOpened` và `callClosed` không còn được phát.

**Quy tắc của chủ cho các agent (`routing.guidelines`, tài khoản).** Quy tắc chủ viết cho Trợ lý cũng có thể tới các
agent khác gắn với tài khoản. Khối này gồm `items` (tối đa 400: `id`, `title`, `text` tối đa 65.536 ký tự, tổng
1.048.576, `scope`, `routed`, `except`), các nhóm quyền của tài khoản `groups` (tối đa 100, theo thứ tự: nhóm đầu tiên khớp với
một cuộc trò chuyện là nhóm của nó, như Trợ lý khớp người gửi) và `instructionsMax` (mặc định **4000** ký tự, 500 đến
16.000):

```json
"guidelines": {
  "items": [
    {"id": "tone", "title": "Giọng văn", "text": "Câu ngắn, lịch sự.", "scope": "all"},
    {"id": "dev1", "title": "Ticket", "text": "Luôn gắn link ticket.", "scope": "agent:dev"},
    {"id": "vip", "title": "VIP", "text": "Ưu tiên trả lời khách VIP.", "scope": "group:g1"},
    {"id": "own", "title": "Chỉ Trợ lý", "text": "…", "scope": "chat:<id cuộc trò chuyện>", "routed": false},
    {"id": "whole", "title": "Khách sỉ", "text": "Báo giá sỉ.",
     "scope": {"who": {"kind": "labels", "labels": [{"id": "3", "text": "Khách sỉ"}]}, "where": {"kind": "dm"}}}
  ],
  "groups": [
    {"id": "g0", "who": "owner"},
    {"id": "g1", "who": "people", "users": ["<user id>"], "phones": ["0901234567"]},
    {"id": "g2", "who": "everyone", "where": {"kind": "threads", "threads": ["<id nhóm>"]}},
    {"id": "g3", "who": "everyone"}
  ]
}
```

- **Phạm vi**: `all` (cả tài khoản), `agents` (mọi agent gắn với tài khoản), `agent:<slug>` (một agent),
  `chat:<id cuộc trò chuyện>`, `group:<id nhóm quyền>`, và (3.9.0) một **đối tượng** `{who, where}`: `who`
  `{kind: owner | people | labels | everyone, users?, phones?, labels?}` (hoặc chỉ tên loại, `"owner"`; mặc định
  everyone) và `where` như ở nhóm Hành vi (mặc định any). **`except`** (4.10.0; id cuộc trò chuyện, tối đa 200, không dùng với
  quy tắc `chat:`) nêu các cuộc trò chuyện không dùng quy tắc này, kể cả với yêu cầu của chủ tài khoản ở đó. **`routed`** (mặc định `true`): `false` giữ một quy tắc `all`,
  `chat`, `group` hoặc đối tượng chỉ cho Trợ lý; `agents` và `agent:` vốn dành cho các agent. Bản thân Trợ lý (agent loại
  `companion`) không nhận quy tắc qua engine: quy tắc của nó đi cùng cài đặt riêng.
- **Nhóm quyền**: cùng dạng với các nhóm của `routing.access` nhưng không có `level`: `who` `owner` (chủ:
  `routing.owners`, các id tìm được cho `routing.ownerPhones`, chính tài khoản), `people` (`users`, và `phones` tra qua
  tài khoản như `ownerPhones`), `labels`, `everyone` (cách viết cũ `groups` vẫn đọc được, đã lỗi thời), và `where`.
  Người gửi quyết định nhóm (tin riêng: người kia; tin nhóm: người gửi, nếu không có thì chính nhóm).
- **Thứ tự (I3)**: hẹp trước, cùng mức thì theo thứ tự trong danh sách: của một cuộc trò chuyện (`chat:`, đối tượng có
  `where` là `threads`), của một người hoặc một nhãn (đối tượng có `who` là `owner`, `people` hoặc `labels`, hoặc
  `where` là `labels`), của một nhóm quyền (`group:`), của riêng agent (`agent:`), rồi của mọi agent và cả tài khoản
  (`agents`, `all`, đối tượng mọi người ở mọi cuộc trò chuyện, mọi tin riêng hoặc mọi nhóm). Trợ lý dùng cùng thứ tự
  (ở đó quy tắc được kích hoạt và quy tắc của một việc đứng đầu); các ca mẫu cả hai cùng kiểm là
  `docs/guideline-order.fixtures.json`. Khi hai quy tắc mâu thuẫn, quy tắc hẹp hơn (đứng trước) thắng. Quy tắc không
  bao giờ nới rộng những gì nhóm Hành vi của người gửi cho phép.
- **Yêu cầu của chính chủ nhận mọi quy tắc** (khi người gửi là chủ): dù `who`, `where`, nhóm quyền hay nhãn là gì, chỉ
  quy tắc của agent khác (`agent:`) và quy tắc riêng của Trợ lý (`routed: false`) bị bỏ ra. Chúng đi theo ba tầng, mỗi
  tầng theo thứ tự ở trên: những quy tắc áp dụng cho cuộc trò chuyện (như với mọi người gửi, cộng mọi quy tắc có `where`
  nêu cuộc trò chuyện này theo id hoặc nhãn), rồi những quy tắc áp dụng cho người kia của cuộc trò chuyện (của tin
  riêng, trong nhóm quyền của người đó), rồi phần còn lại; khi cắt, phần còn lại bị bỏ trước. Người gửi khác vẫn được
  so như trước. `zalo_inbox` `guidelines` trả danh sách của chủ khi `senderId` là của chủ.
- **Khi kết nối**, chỉ dẫn MCP của agent có phần `YOUR GUIDELINES` với các quy tắc của cả tài khoản và của riêng nó
  (không bao giờ của một cuộc trò chuyện), hẹp trước, cắt ở `instructionsMax` (cả quy tắc, nên quy tắc rộng nhất bị bỏ
  trước); tên các quy tắc không vừa được liệt kê. Phần này nói rằng quy tắc không bao giờ nới rộng những gì quyền của
  người gửi cho phép, và khi hai quy tắc mâu thuẫn thì làm theo quy tắc hẹp hơn, đứng trước.
- **`zalo_inbox` `guidelines`** (`threadId`, `threadType`, `senderId` tùy chọn) trả các quy tắc đang áp dụng cho agent
  gọi, hẹp trước (thứ tự ở trên), kèm `group` của cuộc trò chuyện và `rev` (12 ký tự hex, đổi
  khi một quy tắc được thêm, xóa hoặc sửa). Cuộc trò chuyện người gọi không được đọc bị từ chối bằng mã của quyết định
  quyền (`CALLER_LEVEL`, `OUTSIDE_SENDER_RULE`, `UNKNOWN_MESSAGE`, `FOR_MSG_REQUIRED`); kết nối chưa gắn agent không nhận gì.
- **Mỗi tin đã phân công** mà agent đọc (`zalo_get_messages`, `zalo_wait_for_message`) có `route.guidelines: [ids]` và
  `route.guidelinesRev` cho agent đó, không bao giờ có nội dung: agent đọc lại khi rev đổi.
- Khối không hợp lệ bị bỏ qua toàn bộ và được ghi log một lần; không agent nào nhận nửa danh sách.

**Tóm tắt lịch sử trò chuyện.** Mọi agent gắn với tài khoản, trừ Trợ lý, mà quy tắc cho đọc một cuộc trò chuyện đều
được đọc bản tóm tắt của Trợ lý về cuộc đó (trí nhớ của nó) bằng **`zalo_inbox` `brief`** (`threadId`; `forMsgId` khi
trả lời một tin, chỉ bắt buộc với agent trên máy chủ không đòi token); không có công tắc riêng cho từng agent (`routing.briefAgents` vẫn được nhận nhưng bị bỏ qua). Từ chối:
`NOT_BOUND`, `NOT_FOR_ASSISTANT` (Trợ lý tự có các bản tóm tắt), các mã của quyết định quyền (`CALLER_LEVEL`,
`OUTSIDE_SENDER_RULE`, `UNKNOWN_MESSAGE`, `FOR_MSG_REQUIRED`: quy tắc không cho agent đọc cuộc đó). Engine không bao giờ đọc tệp của Trợ lý: nó phát sự kiện phân công
`briefRequest` (`requestId`, `threadId`, `agent`; chỉ có id) và chờ tối đa 20 giây câu trả lời, gửi về qua
`POST /access/<ownId>/routing` `{action: "brief", requestId, threadId, text, rev}` hoặc `{…, code}` (`NO_BRIEF`,
`COMPANION_DID_NOT_ANSWER`, `TOO_LARGE`, `COMPANION_ERROR`); bản tóm tắt tối đa 48 KB (UTF-8). Kết quả là
`{brief: {text, rev, at}}`, `{brief: null, code}`, hoặc `{status: "pending", requestId, retryAfterSec}` khi chưa có
câu trả lời kịp (hỏi lại; yêu cầu mở 10 phút). Câu trả lời chỉ giữ trong bộ nhớ 5 phút, không bao giờ ghi ra đĩa.

**Tính năng của Trợ lý cho các agent (`routing.assistant`, tài khoản).** `{url}`: địa chỉ http(s) (không chứa thông tin
đăng nhập) nhận các lệnh gọi tính năng của Trợ lý từ agent. Có khóa này, mọi kết nối MCP trừ của chính Trợ lý (agent đã
gắn, hoặc kết nối không gắn agent nào: routing tắt, khóa hay ứng dụng cấp tài khoản) dùng được **`zalo_inbox`
`assistant`**: không có `tool` thì liệt kê các tool được dùng (`{tools: [{name, description, inputSchema}]}`), có `tool`
và `args` thì gọi một tool (`{result}`; kết quả lỗi được đánh dấu lỗi). Mỗi yêu cầu mang **`actingFor`**, quyết định quyền
của chính engine (ở trên), không bao giờ do bên gọi khai: `{owner, callId: null, forMsgId, level, group, callerId,
threadId}`. Nêu một tin (`forMsgId`): quy tắc của người gửi tin đó (`owner` true với tin của chính chủ). Không nêu tin
nào: chủ (`owner` true, `forMsgId` null) với mọi kết nối đã đăng nhập; agent trên máy chủ không đòi token chỉ khi
không nêu cuộc nào (`owner` false, `level` read), có `threadId` thì bị từ chối `FOR_MSG_REQUIRED`. `callId` luôn là null (giữ thêm một phiên bản). Bên nhận
cho đúng các quyền đó. Bằng chứng của chủ ở 3.8 không còn
(`ownerRequest`, op `verify`, `msgId`, `zalo_inbox` `owner_access`, `owner-proofs.json`), dấu chủ trên grant OAuth của
console cũng vậy: `PUT /access/<ownId>/oauth/grants/<grantId>/owner` trả 200 `{grantId, owner: false, retired: true}` và
không lưu gì. Mỗi yêu cầu là một JSON POST ký như webhook (`Authorization: Bearer <secret>`, `X-Zalo-Signature:
sha256=<HMAC-SHA256 của body>`, secret webhook của tài khoản): `{op: "list", accountId, agent, sub?, threadId?,
actingFor}` hoặc `{op: "call", accountId, agent, sub?, threadId?, actingFor, tool, args}` (`agent` là null với kết nối
không gắn agent, kèm `connection: {credential, name}`); từ chối là `{code, message}` và tới agent dưới dạng `<code>:
<message>`. Liệt kê chờ 20 giây, gọi chờ 90 giây (nếu không thì `ASSISTANT_UNREACHABLE`; lệnh gọi khi đó có thể đã được
làm). Engine từ chối: `NOT_FOR_ASSISTANT` (kết nối của chính Trợ lý), `ASSISTANT_OFF` (không có khóa), và các mã của
quyết định quyền (`CALLER_LEVEL`, `OUTSIDE_SENDER_RULE`, `UNKNOWN_MESSAGE`, `FOR_MSG_REQUIRED`). Mặc định: không có (không cung cấp). Agent đã gắn được
cho biết trong chỉ dẫn MCP của nó.

### Nội dung riêng tư trong log (`logging.supportContent`)

Log của daemon (`daemon.log`, hoặc journal của `mcp start`, `listen` hay `fleet serve` chạy foreground) được bất kỳ ai
vận hành máy chủ đọc, nên nó không chứa nội dung riêng tư: không có nội dung hay bản xem trước tin nhắn, không có tên
người gửi, liên hệ, nhóm hay cuộc trò chuyện, không có số điện thoại hay email, không có tên tệp của người dùng, không có
đầu ra của mô hình và không có trường hồ sơ nào. Một dòng log chỉ ghi id (thread, tin nhắn, tài khoản, người dùng), loại,
số lượng, kích thước, thời lượng và mã. Chỗ nào lẽ ra có nội dung như vậy (dòng sự kiện của `listen`, query string của
dòng HTTP request, một trường văn bản trong tham số hay kết quả của một giai đoạn sync) thì ghi `‹private N chars›`.

**Quyền hỗ trợ (`logging.supportContent`, tài khoản).** Khi cần hỗ trợ, chủ tài khoản có thể cho log của tài khoản hiện
nội dung đó trong một thời gian giới hạn:

```json
{ "logging": { "supportContent": { "until": "2026-12-31T18:00:00Z", "grant": "0a1b2c3d4e5f60718293a4b5c6d7e8f9" } } }
```

- `until`: thời điểm ISO-8601 theo UTC (`Z`), tối đa 31 ngày kể từ lúc đặt. `grant`: id của lần cấp quyền (32 ký tự
  hex) cho biết ai đã cho phép, để đối chiếu. Trường nào khác đều bị từ chối; `null` (hoặc không có khóa) là tắt.
- Chỉ chính sách riêng của tài khoản nhận khóa này (không phải của người dùng hay tenant), qua các đường ghi thông
  thường (`policy set`, admin API, thả tệp); daemon đang chạy áp dụng ngay.
- Khi `until` còn ở phía trước, daemon của tài khoản đó ghi nội dung, và mọi dòng có nội dung đều bắt đầu bằng
  `[support-content]` (với `ZALO_LOG_FORMAT=json`, `msg` bắt đầu bằng nó và đối tượng có `"supportContent": true`).
  Khi `until` qua đi, việc che nội dung tự quay lại theo đồng hồ: không cần đổi chính sách, đẩy hay khởi động lại.
- Các dòng tin nhắn đến (mỗi tin nhắn và mỗi lần thu hồi mà daemon chuyển cho agent hoặc báo ra, kèm tên người gửi
  và nội dung) là dòng `debug`, nên mức mặc định (`info`) không ghi chúng. Khi quyền của tài khoản đó còn hiệu lực,
  chúng được ghi ở mức `info`, nên quyền hỗ trợ hiện được tin nhắn mà không cần đổi mức log; khi quyền hết, chúng lại
  là `debug`. Dòng của các tài khoản khác giữ nguyên mức. Dòng `stored; handed to` của Zalo Bot (luôn ở mức `info`)
  chỉ kèm tên người gửi và nội dung khi quyền còn hiệu lực.
- Log ghi lúc bật và lúc tắt, không kèm nội dung:
  `[logging] support content on for this account until <until> (grant <8 ký tự hex đầu>)` và
  `[logging] support content off for this account`.
- Quyền của tài khoản khác không bao giờ làm hiện nội dung của tài khoản này. Một tiến trình phục vụ nhiều tài khoản
  (fleet controller) chỉ hiện nội dung của một dòng khi dòng đó gắn với một tài khoản mà nó biết đang có quyền; nếu không
  thì che.

### Thương hiệu trên các trang trình duyệt (`pages.brand`)

Các trang bảo mật dùng một lần (đồng ý cho ứng dụng kết nối, duyệt một thao tác, mã PIN trò chuyện ẩn) có phần đầu trang
mang biểu tượng và tên sản phẩm, và tên đó đứng sau tiêu đề trang. Khi chưa đặt, đó là **zalo-agent-cli** với biểu
tượng bong bóng chat, và tiêu đề là tiêu đề riêng của trang. Một hệ thống phục vụ engine dưới tên sản phẩm của mình đặt
`pages.brand` trong chính sách chạy (tenant < người dùng < tài khoản, áp dụng ngay: trang kế tiếp hiện nó):

```json
{ "pages": { "brand": { "name": "Example Desk", "mark": "<svg viewBox=\"0 0 32 32\">...</svg>", "color": "#0068ff", "colorDark": "#4d94ff" } } }
```

| Trường | Giá trị |
|---|---|
| `name` | bắt buộc: văn bản thuần, 1-40 ký tự, hiện ở đầu trang và sau tiêu đề (" · Example Desk") |
| `mark` | không bắt buộc: một tài liệu SVG (`<svg ...>...</svg>`, tối đa 16 KB) hoặc một URI `data:image/(svg+xml\|png\|webp\|jpeg\|gif)` (tối đa 48 KB). Được lưu dưới dạng URI `data:` và luôn hiện như một ảnh, nên không gì bên trong được chạy hay tải; CSP của trang khi đó cho phép `img-src data:`. Chưa đặt: biểu tượng mặc định |
| `color`, `colorDark` | không bắt buộc: `#rgb` hoặc `#rrggbb`, màu thương hiệu của đầu trang, nút và liên kết ở giao diện sáng và tối (chỉ có `color` thì dùng cho cả hai). Chưa đặt: màu xanh mặc định |

`zalo-agent policy set pages.brand '{"name":"Example Desk"}'` đặt giá trị; `policy unset pages.brand` trở về mặc
định. Giá trị không đúng các dạng trên bị từ chối, kèm tên trường sai. Trang đăng nhập QR giữ mặc định.

### Gia hạn phiên đăng nhập đã lưu (`session.renew`)

Một lần đăng nhập QR kéo dài khoảng 90 ngày và Zalo không bao giờ tự gia hạn: chỉ một lần quét QR mới bằng điện thoại
của tài khoản mới gia hạn được. Một máy chủ `mcp start --http` có địa chỉ công khai (`publicUrl`, `--public-url`,
`ZALO_MCP_PUBLIC_URL[_<ownId>]`) tự lo việc này. Trong vòng `daysBefore` ngày trước khi hết hạn, nó mở một **liên kết
gia hạn**, trang đăng nhập QR dùng một lần tại `<publicUrl>/zalo/qr/<token>` trên chính cổng HTTP của nó, và đưa liên
kết vào các sự kiện `session_expiring` dưới tên `renewUrl` (kèm `renewExpiresAt`). Một liên kết sống `linkTtl`; khi hết,
một liên kết mới được mở và thêm một `session_expiring` mang nó được gửi, mặc định mỗi ngày, cho đến khi đăng nhập được
gia hạn. Sự kiện mốc 14 ngày vẫn được gửi, không kèm liên kết.

| Khóa (`session.renew.*`) | Mặc định | Ý nghĩa |
|---|---|---|
| `enabled` | `true` | `false` (hoặc `ZALO_SESSION_RENEW[_<ownId>]=off`): không mở liên kết; các sự kiện giữ như cũ |
| `daysBefore` | `7` | mở liên kết từ bấy nhiêu ngày trước khi hết hạn (1-14; `ZALO_SESSION_RENEW_DAYS[_<ownId>]`), và cả sau khi đã hết hạn |
| `linkTtl` | `"24h"` | thời gian sống của một liên kết (10m-7d) |

Các lớp: `mcp-config.json` `session.renew` < `accounts.<ownId>.session.renew` < biến môi trường < chính sách chạy
(`session.renew.*`, áp dụng ngay). `zalo-agent session renew [--account <id>] [--fresh]` mở một liên kết bằng tay.
Không có địa chỉ công khai thì không liên kết nào đến được điện thoại: sự kiện mang `renewHint` thay vào đó. `listen`
không phục vụ trang nào nên không mở liên kết.

Trang xin Zalo một mã mới khi được mở, cho biết nó gia hạn tài khoản nào (tên và id), và chỉ cần quét rồi xác nhận
trên điện thoại của tài khoản đó. Lần đăng nhập giữ device id đã lưu của tài khoản, nên hàng đợi offline của Zalo vẫn
tiếp tục. Một lần quét bằng **tài khoản khác** bị từ chối trước khi phiên của nó được mở, và trang nói rõ điều đó. Khi
thành công, máy chủ lưu lần đăng nhập mới, được niêm phong bằng keyring của tài khoản, chuyển sang nó **ngay tại chỗ**
(không khởi động lại; daemon đang `signed_out` hoặc `yielded` quay lại, daemon đang tạm nghỉ giữ nó cho lần thức kế
tiếp) và gửi `session_renewed` `{event, accountId, expiresAt, daysLeft, deviceKept, at}`; liên kết khi đó đã dùng xong.
Token là 128 bit ngẫu nhiên chỉ nằm trong bộ nhớ (khởi động lại thì mở liên kết mới, liên kết cũ chết) và không bao giờ
được ghi log; trang có `no-store`, `nosniff`, `no-referrer`, không cho nhúng khung, CSP theo nonce, tối đa 120 yêu cầu
mỗi phút (sau đó 429) và 12 lần đăng nhập QR mỗi giờ. `fleet status` hiện `renewing` ở cột LOGIN ENDS khi có liên kết
đang mở.

---

## 2. Tra cứu

### Biến môi trường

Dấu "có" ở cột `_<ownId>` nghĩa là tên đó còn tồn tại với id tài khoản nối vào cuối (quy tắc 2 ở trên).

| Biến | `_<ownId>` | Ý nghĩa | Cờ | `mcp-config.json` |
|---|:-:|---|---|---|
| `ZALO_CONFIG_DIR` |  | gốc: `accounts.json`, `mcp-config.json`, credentials. Mặc định `~/.zalo-agent-cli` | `--config-dir` |  |
| `ZALO_CREDENTIALS_DIR` |  | tệp credentials. Mặc định `<CONFIG_DIR>/credentials` | `--credentials-dir` |  |
| `ZALO_DATA_DIR` (bí danh `ZALO_DB_DIR`) |  | cơ sở dữ liệu và tệp chạy theo tài khoản. Mặc định `<CONFIG_DIR>/accounts` | `--data-dir` |  |
| `ZALO_MEDIA_DIR` |  | thư mục gốc media tải về | `--media-dir` | `media.downloadDir` (chỉ MCP server) |
| `ZALO_OA_DIR` |  | thư mục credentials của các API chính thức. Mặc định `~/.zalo-agent` (không có `-cli`): `oa-credentials.json` (đăng nhập OA, mỗi `--oa-id` một bản ghi, `zbs` dùng chung) và `social-credentials.json` (đăng nhập Social API, mỗi `--profile` một bản ghi), cả hai ở quyền `0600`. File OA được niêm phong dưới `keyring.json` riêng của thư mục ([official-account.vi.md](official-account.vi.md#credentials)) | `--oa-dir` |  |
| `ZALO_OFFICIAL_LOGINS` | có | `zalo_official` của tài khoản này được dùng những lần đăng nhập chính thức nào, ngăn bởi dấu phẩy: `oa:<--oa-id>` (cả cho `zbs`), `social:<--profile>`, `bot:<--bot>`; `none` là không có gì. Mặc định: mọi lần đăng nhập trên máy của riêng bạn; không có gì trên host phục vụ nhiều người dùng (có file trong `users/` hoặc `tenants/`). CLI không bị giới hạn |  |  |
| `ZALO_OA_APP_SECRET`, `ZALO_SOCIAL_APP_SECRET` |  | app secret cho `oa login` / `oa init`, và cho `social setup` / `social login`, khi không truyền `--secret` (cờ hiện ra trong danh sách tiến trình). Không có cả hai thì hỏi tại một dấu nhắc không hiện ký tự trong terminal | `--secret` |  |
| `ZALO_BOT_TOKEN`, `ZALO_BOT_WEBHOOK_SECRET`, `ZALO_BOT_API_BASE` |  | Zalo Bot: token mà `bot login` lưu (nếu không có thì `--token-stdin` hoặc lời nhắc không hiện ký tự; không bao giờ là cờ), secret mà `bot webhook set` đăng ký (nếu không có thì `--secret-stdin`, nếu không thì tạo mới và hiện một lần), và địa chỉ Bot API khác (Mặc định: `https://bot-api.zaloplatforms.com`; https, hoặc http trên host loopback). Xem [zalo-bot.vi.md](zalo-bot.vi.md) | | |
| `ZALO_ACCOUNT` |  | tài khoản cho lệnh chạy một lần | `--account` |  |
| `ZALO_ENV_FILE` |  | thêm một `.env` để nạp | `--env-file` |  |
| `ZALO_MCP_HTTP_PORT` | có | phục vụ HTTP/HTTPS trên port này thay vì stdio | `--http` | `httpPort` |
| `ZALO_MCP_HOST` | có | địa chỉ bind. Mặc định `127.0.0.1` | `--host` | `host` |
| `ZALO_MCP_AUTH_TOKEN` | có | bearer token cho `/mcp` và `/events/wait` | `--auth` (hiện trong `ps`; nên dùng biến) |  |
| `ZALO_MCP_TLS_CERT`, `ZALO_MCP_TLS_KEY` | có | phục vụ HTTPS; có cả hai hoặc không có | `--cert`, `--key` | `tls.cert`, `tls.key` |
| `ZALO_MCP_OAUTH_CLIENT_ID`, `ZALO_MCP_OAUTH_CLIENT_SECRET` | có | OAuth client chính (§3.4). Đặt secret là bật OAuth; secret chỉ xác thực client đó tại `/token` và không phải bearer token (từ 3.0.1). `--auth` không bao giờ là client secret | `--client-id`, `--client-secret` | `oauth.clientId`, `oauth.clientSecret` |
| `ZALO_MCP_OAUTH_REDIRECT_URIS` | có | các callback URL của client chính, ngăn bởi dấu phẩy (`https://claude.ai/api/mcp/auth_callback`). So khớp chính xác, trừ URL `http://127.0.0.1`, `[::1]` hoặc `localhost` khớp với mọi port; chỉ `https`, hoặc `http` trên loopback | | `oauth.redirectUris` |
| `ZALO_MCP_OAUTH_DYNAMIC_REGISTRATION` | có | `true` mở `/register` (RFC 7591) và bật OAuth: client tự đăng ký (Claude Code, MCP Inspector). Mặc định `false` | | `oauth.allowDynamicRegistration` |
| `ZALO_MCP_OAUTH_SECRETS_AS_BEARER` | có | `true` giữ hành vi 3.0.0: client secret đã cấu hình cũng dùng được làm bearer token cho `/mcp`. Mặc định `false` | | `oauth.secretsAsBearer` |
| `ZALO_MCP_PUBLIC_URL` | có | địa chỉ công khai duy nhất của server khi đứng sau reverse proxy hoặc TLS (`https://zalo.example.com`, có thể kèm base path như `https://zalo.example.com/a/<ownId>`): endpoint MCP, OAuth issuer, và link tới trang nhập bảo mật dùng một lần (`/zalo/secure/<token>`) và trang đăng nhập QR (`/zalo/qr/<token>`). Phải là `https`, trừ `http` trên `localhost`, `127.0.0.1` hoặc `[::1]`; không có query hay fragment; dấu `/` cuối bị bỏ. Giá trị sai quy tắc làm server từ chối khởi động. Không đặt: link dùng địa chỉ của chính server và chỉ metadata OAuth còn suy từ header `Host` của request | `--public-url` (`mcp start`, `login`, `account login`) | `publicUrl` |
| `ZALO_MCP_ISSUER_URL` | có | tên cũ (deprecated) của `ZALO_MCP_PUBLIC_URL`, vẫn được đọc sau mọi nguồn `publicUrl`, kèm một ghi chú mỗi tiến trình | `--issuer-url` (deprecated) | `oauth.issuerUrl` (deprecated) |
| `ZALO_WEBHOOK_URL` | có | POST mỗi tin nhắn đến tới đây | `-w`, `--webhook` | `webhook` |
| `ZALO_WEBHOOK_SECRET` | có | ký webhook (`Authorization: Bearer` + `X-Zalo-Signature: sha256=…`) | `--webhook-secret` (hiện trong `ps`) | `webhookSecret` |
| `ZALO_WEBHOOK_BATCH_SIZE` | có | số sự kiện mỗi POST webhook, 1–100. Mặc định 1: mỗi sự kiện một POST | | `webhookBatchSize` |
| `ZALO_WEBHOOK_MAX_AGE` | có | thời gian thử lại một sự kiện chưa giao được trước khi chuyển vào dead-letter (`6h`, `24h`; tối thiểu `1m`). Mặc định `24h` | | `webhookMaxAge` |
| `ZALO_WEBHOOK_OWN_MOVED` | có | `true` báo cho webhook bằng sự kiện `own_moved` (chỉ có id) rằng một tin do chính tài khoản gửi đã được lưu hoặc bị thu hồi, cho ứng dụng chat đứng sau nó ([các trường](#rời-nhóm-groupsonleave)). Agent không nhận gì. Mặc định `false` | | `webhookOwnMoved` |
| `ZALO_MCP_CONFIRM_MODE` | có | ai xác nhận một thao tác không hoàn tác được của tool (thu hồi, xóa, rời nhóm, …): `agent` (mặc định; bên gọi gửi `confirm: true`), `human` (server tự hỏi người dùng: ngay trong lệnh gọi với client 2026-07-28 hỗ trợ form, qua stdio hay HTTP; qua MCP form elicitation khi chạy stdio với client cũ hơn; còn lại qua một trang duyệt dùng một lần có link trong kết quả, dùng được cả qua HTTP) hoặc `off` (không hỏi; `zalo_write` vẫn cần `confirm`) | | `confirmMode` |
| `ZALO_MCP_HIDDEN_CHATS` | có | MCP server cho thấy gì về các cuộc trò chuyện ẩn: `exclude` (mặc định: bỏ khỏi mọi danh sách, tìm kiếm, lịch sử và sự kiện), `contentless` (bỏ khỏi danh sách; sự kiện trong đó chỉ đến dưới dạng `{event, hidden: true}`, không có thread id hay nội dung) hoặc `include` (hiện như mọi cuộc khác: giao chúng cho agent). Nếu không phải `include` thì cũng không ghi gì vào đó: gửi tin, thả cảm xúc, thu hồi, nhắc hẹn, nhãn hay mọi thay đổi khác đều bị từ chối như khi đọc. Bình chọn hoặc nhắc hẹn mà máy này chưa biết (chưa có gì lưu ở đây cho biết nó thuộc cuộc trò chuyện nào) thì không kiểm tra được: lệnh chỉ nêu id của nó vẫn được thực hiện. Ẩn và bỏ ẩn một cuộc trò chuyện, và `zalo_sync`, dùng được với mọi giá trị | | `hiddenChats` |
| `ZALO_MCP_OWN_MY_DOCUMENTS` | có | `true` chuyển tin nhắn chính tài khoản gửi trong My Documents của mình (Cloud của tôi, `me`) tới agent: `zalo_get_messages`, `zalo_wait_for_message`, notifier và webhook, mỗi tin có `isSelf: true`, để chủ tài khoản trò chuyện với trợ lý ở đó. Mọi tin tự gửi khác vẫn bị bỏ, và tin trả lời của chính agent qua `zalo_send_message` không quay lại agent. Mặc định `false`: không tin tự gửi nào tới agent | | `ownMyDocuments` |
| `ZALO_MCP_CLIENT_EVENTS` | có | `true` thêm vào bộ đệm trực tiếp những gì một ứng dụng chat cần: mọi tin chính tài khoản gửi (`isSelf: true`, `sentFrom` là `device`, `engine` hoặc `console`), và các sự kiện hệ thống `reaction` (`threadId`, `threadType`, `msgIds`, `userId`, `isSelf`, `removed`, `icon`, `count`: số cảm xúc của tin lúc này), `read_state` (`threadId`, `threadType`, `lastReadMsgId`, `marked`) và `typing` (`threadId`, `threadType`, `userId`, `action`: `typing`, hoặc `fsending` khi gửi tệp; chỉ giữ sự kiện mới nhất của mỗi người, hết hiệu lực sau 10 hoặc 20 giây), chỉ có id, cùng `coverage` sau một lần bù (`recovered`, `recoveredFromTs`, `recoveredToTs`: các tin bị lỡ đã lấy lại được; `pending`, `pendingFromTs`, `pendingToTs`: các khoảng hở có thể vẫn còn thiếu tin), chỉ có số lượng và thời gian: đọc chính các tin đó bằng `zalo_get_history`. Còn có những gì người khác và các thiết bị khác của tài khoản thay đổi: `receipt`, `recall`, `message_changed`, `message_deleted`, `conversation_deleted`, `friend`, `group`, `board`, `reminder_due`, `conversation_state`, `account_state_changed`, `presence` và `resync` (các trường: [Sự kiện cho ứng dụng chat](#sự-kiện-cho-ứng-dụng-chat)). Mỗi mục có `forClient: true` và chỉ tới kết nối của chính chủ tài khoản không gắn với agent nào (`zalo_get_messages`, `zalo_wait_for_message`) và `mcp wait --client-events`; agent, Companion, `/events/wait` và webhook nhận đúng như trước. Tin của chat ẩn theo `hiddenChats`, sự kiện của chat ẩn chỉ có khi `include`. Mặc định `false` | | `clientEvents` |
| `ZALO_MCP_PREAPPROVE_VOICE_TO_TEXT` | có | `true` cho `zalo_write` `voice-to-text` chạy với `confirm: true` của chính lệnh gọi, không hỏi người nào kể cả khi `confirmMode: "human"`. Mọi lệnh ghi khác vẫn phải xác nhận. Không công cụ MCP nào đổi được thiết lập này. Mặc định `false` | | `preapproveVoiceToText` |
| `ZALO_MCP_READ_MARKS` | có | Agent và add-on làm việc trên tài khoản có được tự đánh dấu đã đọc trên Zalo hay không: `off` (mặc định) để mọi cuộc trò chuyện vẫn chưa đọc cho chủ tài khoản trên điện thoại và máy tính, `on` dành cho tài khoản tự động hoàn toàn. Engine không tự đánh dấu đã đọc trong cả hai trường hợp: `zalo_conversation` `read` và `seen` chỉ đánh dấu khi được gọi, và phản hồi ghi rõ cài đặt (`readMarks`, `readMarksSource`). Không phải con trỏ cục bộ: `zalo_mark_read` không đánh dấu gì trên Zalo. CLI không đọc biến này (`conv read` và `msg seen` cần `--read`) | | `readMarks` |
| `ZALO_MCP_AGENT` | không | Tên người gọi của máy chủ stdio cục bộ: là `stdio:<tên>` cho khối `routing` (chữ thường, số, `-`). Chưa đặt: `stdio` | | |
| `ZALO_MCP_SKILLS_DIR` | không | Thư mục skill (mỗi skill là một thư mục có `SKILL.md`) mà máy chủ MCP phục vụ cho client hỗ trợ skill qua MCP (skills extension). Chưa đặt: thư mục `skills/` của gói (tám skill MCP; `zalo-cli`, dành cho shell, không được phục vụ). Skill nào có `metadata` trong frontmatter ghi `"mcp": "false"` thì bị bỏ ra. Thư mục không có hoặc rỗng thì không phục vụ skill nào | | |
| `ZALO_MCP_ALLOW_PIN_ARGUMENT` | có | `true` cho phép các tool trò chuyện ẩn nhận mã PIN qua input `pin`. Mặc định `false`: input bị ghi vào log của MCP client và ngữ cảnh của mô hình. Chỉ dành cho client không phải AI | | `allowPinArgument` |
| `ZALO_MCP_APPROVAL_SECRET` | có | trang duyệt (`confirmMode: "human"`) hỏi thêm gì ngoài một cú bấm, để một agent mở được link cũng không tự duyệt được hành động của chính nó: `pin` (mã PIN trò chuyện ẩn, có khóa tạm khi sai), `password` (mật khẩu xác nhận đặt bằng `zalo-agent mcp approver set`, chỉ lưu dạng băm scrypt có salt), `none` (bấm là duyệt: yếu hơn) hoặc `auto` (mặc định: mật khẩu xác nhận khi đã đặt và link đi qua agent, nếu không thì không hỏi gì và kết quả ghi `approverSecret: false`) | | `approval.secret` |
| `ZALO_MCP_APPROVAL_DELIVER` | có | link của trang duyệt hoặc trang PIN được gửi đi đâu: `result` (mặc định: trong kết quả của tool), `webhook` (chỉ gửi tới webhook MCP, dạng sự kiện `approval_requested`; kết quả của tool không có link) hoặc `both` | | `approval.deliver` |
| `ZALO_MCP_MEDIA_DELIVER` | có | cách `zalo_view_media` trả media đã lưu, cho mọi loại (`link`) hoặc theo từng loại (`photo=inline,video=link`): `inline` (nội dung image/audio của MCP), `link` (`<publicUrl>/zalo/media/<token>`) hoặc `tempfile` (bản giải mã riêng tư trên máy này). Ghi đè `media.deliver` theo từng loại; `deliver` của chính lời gọi được ưu tiên hơn | | `media.deliver` |
| `ZALO_MCP_MEDIA_LINK_AUTH` | có | ai được tải link media: `bearer` (yêu cầu kèm `Authorization` của máy chủ này: `--auth`, `ZALO_MCP_AUTH_TOKEN` hoặc token OAuth), `capability` (chỉ cần link, giới hạn `media.capability.maxClients` địa chỉ client khi ra ngoài máy này) hoặc `auto` (mặc định: `bearer` khi `publicUrl` là máy khác, ngược lại `capability`) | | `media.linkAuth` |
| `ZALO_MCP_ADMIN_TOKEN_FILE` | có | tệp chứa token của admin API (ít nhất 16 ký tự): credential của systemd, mount giải mã bằng KMS. Đọc khi khởi động. Admin API cũng nhận token niêm phong do `zalo-agent policy token --rotate` tạo | | `admin.tokenFile` |
| `ZALO_MCP_ADMIN_TOKEN` | có | chính token của admin API (khi phát triển; nên dùng tệp hoặc token niêm phong). Token của agent luôn bị từ chối ở đó, kể cả khi hai token trùng nhau | | |
| `ZALO_MCP_ADMIN_CLIENT_CA` | có | chứng chỉ CA (PEM): chứng chỉ client do CA này ký được vào admin API (mTLS). Cần `--cert`/`--key` | | `admin.clientCa` |
| `ZALO_MCP_TRUSTED_PROXIES` | có | danh sách địa chỉ reverse proxy (phân tách bằng dấu phẩy) mà `X-Forwarded-For` của nó được tin (`127.0.0.1`, hoặc `loopback`). Mặc định không có: địa chỉ client là đầu kia của kết nối | | `trustedProxies` |
| `ZALO_MCP_LOCAL_PEERS` | có | chỉ cho máy chủ **không có token**: danh sách (phân tách bằng dấu phẩy) những địa chỉ là chính máy này dù nhìn không giống: một địa chỉ, một mạng (`172.18.0.0/16`), `interface:<tên>` (mạng của một card mạng trên máy) hoặc `gateway` (máy chứa container hay máy ảo NAT mà máy chủ chạy bên trong). Mặc định không có; xem mục 3.2 | | `localPeers` |
| `ZALO_MCP_GROUP_CONFIRM` |  | đã lỗi thời: `0` nghĩa là chế độ `off`, `1` là `agent`; chế độ xác nhận đặt rõ được ưu tiên | | `groupConfirm` |
| `ZALO_SYNC_NAME_REFRESH_MAX` |  | giới hạn tùy chọn số tên DM không phải bạn bè mà một lần restore tra. Không đặt (mặc định) = tra tất cả, mỗi yêu cầu 500 id như Zalo; khi bị từ chối mã 221 thì dừng làm mới trong lần đó và tạm gác các id bị từ chối một giờ (hoặc đến `nextTs` của máy chủ) | | |
| `ZALO_SYNC_CODECS` |  | cách một lần restore giải mã và đọc dữ liệu điện thoại gửi. Không đặt (mặc định) = `own`: mọi chunk được giải mã bằng bộ giải mã riêng của engine (có kiểm tra chữ ký và tag) và đọc bằng schema protobuf riêng của engine; chunk nào bộ giải mã của engine không mở được thì được giải mã bằng module giải mã tải từ Zalo (chạy bằng bộ nạp riêng của engine sau khi đã đối chiếu import và export, glue tải về đứng chờ), và chunk nào schema không đọc được thì đọc bằng các module protobuf tải về. Khi không nạp được module, bộ giải mã của engine chạy một mình. `wasm` = module tải về giải mã mọi chunk (chạy bằng bộ nạp riêng của engine, đọc bằng schema riêng của engine). `zalo` = chỉ dùng glue và các module protobuf tải về, như trước 3.17.0. Lựa chọn được ghi một dòng `sync codecs: …` trong log của lần restore, và mỗi lần chạy có một dòng `sync decrypt: …` đếm số chunk mỗi bộ giải mã đã mở | | |
| `ZALO_SEND_FORMAT` |  | `markdown` hoặc `plain`: định dạng mặc định khi gửi tin chữ. Không đặt: `msg send` gửi nguyên văn (người gõ), `zalo_send_message` chuyển Markdown (mô hình viết). `--md`/`--markdown` hoặc `format` của tool, khi có, sẽ thắng | | |
| `ZALO_START_JITTER` | có | chờ một khoảng ngẫu nhiên tối đa chừng này giây (0–600, mặc định 0) trước khi đăng nhập, để một đội daemon khởi động lại cùng lúc không đăng nhập cùng lúc | | |
| `ZALO_CONNECT_SLOTS` | có | tối đa chừng này daemon trên máy cùng đánh thức socket đang tạm nghỉ một lúc (hiện diện on-demand; 0–64, mặc định 0, không giới hạn; mẫu fleet 16): một lần thức giữ suất cho đến khi lần bắt kịp đầu tiên xong, tối đa 60 giây. `ZALO_CONNECT_SLOT_WAIT` (giây, mặc định 120) là thời gian chờ tối đa trước khi cứ tiếp tục | | |
| `ZALO_EXIT_ON_SIGNED_OUT` | có | `1`: lần đăng nhập Zalo liên tục từ chối sẽ dừng daemon với mã 4, như trước 3.0 (`ZALO_EXIT_ON_SIGNED_OUT_<ownId>` cho riêng một tài khoản). Mặc định: daemon vẫn chạy ở trạng thái `signed_out` và từ chối yêu cầu cho đến khi tài khoản được thêm lại bằng QR. Daemon dừng với mã 4 để lại `revoked.json` trong thư mục tài khoản (xoá ở lần đăng nhập hoặc kết nối kế tiếp), nên `fleet status` và fleet controller báo `signed_out` chứ không phải `stopped` | | |
| `ZALO_TAKE_BACK` | không | `1`: lần khởi động này lấy lại tài khoản bị đá ra hoặc bị đăng xuất (đăng nhập lại); không có nó, daemon khởi động khi `kicked.json` hoặc `revoked.json` của tài khoản còn đó không mở kết nối Zalo nào (start hoặc restart của fleet controller, và `fleet start|restart --take-back`, lấy lại giúp bạn) |
| `ZALO_SESSION_RENEW`, `ZALO_SESSION_RENEW_DAYS` | có | `off` tắt liên kết gia hạn; số ngày trước khi đăng nhập hết hạn thì mở liên kết (1-14, mặc định 7). Nằm giữa các tệp và chính sách chạy (xem [gia hạn phiên đăng nhập đã lưu](#gia-hạn-phiên-đăng-nhập-đã-lưu-sessionrenew)) | | `session.renew.enabled`, `session.renew.daysBefore` |
| `ZALO_PRESENCE_MODE`, `ZALO_PRESENCE_IDLE_TIMEOUT` | có | `on-demand` hoặc `always-on`; thời gian rảnh trước khi socket tạm đóng (`5m`, tối thiểu `30s`). Nằm giữa các tệp và chính sách chạy (xem [hiện diện theo nhu cầu](#người-dùng-giới-hạn-luôn-kết-nối-và-hiện-diện-theo-nhu-cầu)) | | `presence.mode`, `presence.idleTimeout` |
| `ZALO_LOGIN_SLOTS` | có | tối đa chừng này daemon trên máy cùng đăng nhập và nạp danh sách một lúc (0–64; mặc định 0, không giới hạn); phần còn lại chờ một slot. `ZALO_LOGIN_SLOT_WAIT` (giây, mặc định 900) là thời gian chờ tối đa trước khi cứ tiếp tục | | |
| `ZALO_SQLITE_JOURNAL` |  | kiểu nhật ký (journal) mà mọi cơ sở dữ liệu SQLite được mở: `auto` (mặc định) chọn rollback journal (`TRUNCATE`) khi thư mục tài khoản nằm trên hệ thống tệp mạng (NFS, SMB/CIFS, 9p, FUSE và các hệ thống tệp dùng chung khác), còn lại là WAL; `wal` hoặc `truncate` thì quyết định luôn. WAL ánh xạ tệp `-shm` vào bộ nhớ, và một trang đã ánh xạ của tệp mạng bị mất đi (máy chủ NFS chuyển sang bản sao) làm tiến trình chết với SIGBUS. Cơ sở dữ liệu WAL có sẵn được chuyển khi mở (checkpoint, không mất dòng nào; nếu tiến trình khác đang giữ thì chuyển ở lần mở sau); phiên bản engine cũ hơn tự đưa nó về WAL | | |
| `ZALO_FLEET_LEASE_FILE` |  | **chế độ thuê (leased mode)**, cho một engine trong pool có thư mục tài khoản dùng chung: tệp thuê do lease client ghi (`{"kind":"zalo-fleet-leases","v":1,"holder","at","accounts":{"<ownId>":{"token","deadline"}}}`). `fleet serve` chỉ chạy các tài khoản có lease ở đây và dừng mỗi tài khoản muộn nhất 5 giây trước hạn; mỗi daemon lấy token từ tệp, ghi `accounts/<ownId>/lease-fence.json` (token thấp hơn fence thì không bao giờ chạy) và thoát mã 5 ngay khi mất lease, token đổi, quá hạn hoặc fence cao hơn; đăng nhập bằng phiên đã lưu, start, restart hay job đều bị từ chối (`LEASE_NOT_HELD`) khi không có lease. Không đặt: không áp dụng gì | | |
| `ZALO_FLEET_LEASE_STATE_FILE` |  | chế độ thuê: nơi `fleet serve` ghi những gì đang chạy ở đây (`{"kind":"zalo-fleet-lease-state","v":1,"at","accounts":{"<ownId>":{"token","running","state"}}}`, mỗi 2 giây và mỗi khi thay đổi), để lease client báo lên | | |
| `ZALO_FLEET_CONTROLLER_PORT` |  | port mà `fleet serve` dùng khi không có `--http`. Mặc định `3899` | `fleet serve --http` | |
| `ZALO_FLEET_ACCOUNTS_DIR` |  | thư mục mount chứa dữ liệu các tài khoản của máy (phải có sẵn): tài khoản thêm bằng QR qua `fleet serve` giữ dữ liệu ở `<dir>/<ownId>`, `accounts/<ownId>` trong thư mục cấu hình là liên kết tới đó, và file env của nó được ghi `ZALO_DATA_DIR=<dir>` | `fleet serve --accounts-dir` | |
| `ZALO_FLEET_DOMAIN` |  | tên miền proxy của `fleet generate --domain`: tài khoản thêm bằng QR qua `fleet serve` được ghi `ZALO_MCP_PUBLIC_URL=https://<host>/a/<ownId>` vào file env của nó | `fleet serve --domain` | |
| `ZALO_FLEET_QR_FLOWS` |  | số lần đăng nhập QR fleet controller chạy cùng lúc (vượt thì `429`). Mặc định `4` | | |
| `ZALO_FLEET_JOBS` |  | số tác vụ tài khoản (đồng bộ, tải media, dọn dữ liệu, khóa zCloud) fleet controller chạy cùng lúc (vượt thì `429 JOBS_BUSY`). Mặc định `2` | | |
| `ZALO_FLEET_SUPERVISOR` |  | `systemd` hoặc `spawn`: ai khởi động, dừng và khởi động lại từng tài khoản cho `fleet start\|stop\|restart` và `fleet serve`. Không đặt: systemd với tài khoản có unit `zalo-mcp@<ownId>` đã nạp và đang chạy, lỗi hoặc được bật, còn lại thì tự spawn daemon. `common.env` do `fleet generate` tạo đặt `systemd` | | |
| `ZALO_FLEET_WEBHOOK`, `ZALO_FLEET_WEBHOOK_SECRET` |  | webhook admin của fleet controller: mọi sự kiện `account_state` và sự kiện thêm bằng QR được POST dạng JSON, ký giống webhook của daemon (`Authorization: Bearer` + `X-Zalo-Signature`) khi có secret | | |
| `ZALO_LOG_LEVEL` | có | `error`, `warn`, `info` (mặc định) hoặc `debug` (thêm một dòng cho mỗi HTTP request và mỗi tin nhắn: id, nội dung riêng tư ghi là `‹private N chars›`, xem [Nội dung riêng tư trong log](#nội-dung-riêng-tư-trong-log-loggingsupportcontent)) | `--log-level` | |
| `ZALO_LOG_FORMAT` | có | `text` (mặc định, mỗi dòng có thời gian) hoặc `json` (mỗi dòng một đối tượng) | | |
| `ZALO_LOG_MAX_SIZE`, `ZALO_LOG_KEEP` | có | xoay `daemon.log` khi đạt dung lượng này (mặc định `50m`, tối thiểu `4k`) và giữ chừng này file (mặc định 3) | | |
| `ZALO_AGENT_NO_UPDATE_CHECK` |  | giá trị bất kỳ: không bao giờ chạy kiểm tra cập nhật `npm view` | | |
| `ZALO_API_VERSION` |  | phiên bản giao thức báo cho Zalo. Để trống: phiên bản mà trang chat công khai của Zalo đang khai báo (đọc từ trang đó, tối đa 6 giờ một lần, lưu trong `zalo-web-version.json`), không thấp hơn mặc định 700 | | |
| `ZALO_API_VERSION_AUTO` |  | `0` để không đọc phiên bản từ trang web của Zalo (khi đó dùng 700 có sẵn). Mặc định bật | | |
| `ZALO_QR_FLOW` |  | cách `login` đăng nhập bằng QR: `official` (mặc định: đúng trình tự đăng nhập mà Zalo dùng, không gọi `verify-client`, đi theo mọi bước chuyển hướng phiên của trình tự đó, kèm mã QR thứ hai mà tài khoản có thiết bị tin cậy phải quét, khiến client này thành một thiết bị tin cậy đi kèm), là cách đăng nhập QR duy nhất. `legacy` đã bị bỏ ở 3.0.0; nó và mọi giá trị khác bị từ chối trước khi liên hệ Zalo | | |
| `ZALO_NET_PROBE` |  | thứ daemon hỏi để biết mạng còn hoạt động hay không khi socket đang đứt (mỗi 10 giây): một URL, mặc định là một trang nhẹ của công cụ tìm kiếm toàn cầu, hoặc `off` để coi như mạng luôn hoạt động và không liên hệ nơi nào ngoài Zalo | | |
| `ZALO_STORAGE_PROVIDER` |  | bộ cung cấp khóa bảo vệ các file đã lưu trên đĩa: `dpapi`, `keychain`, `secret-service`, `systemd-creds`, `kms`, `passphrase`, `env`. Mặc định theo nền tảng; server Linux không có desktop keyring phải đặt. Xem [security.vi.md](security.vi.md) | | |
| `ZALO_RETENTION_MESSAGES`, `ZALO_RETENTION_MEDIA` | có | `keep` hoặc `<N>d`: quy tắc theo tuổi của bộ nhớ đệm, đè lên `retention.messages` / `retention.media` của `storage.json` (xem mục Hạn mức dung lượng và thời gian lưu giữ) | | |
| `ZALO_STORAGE_MIN_FREE` |  | dung lượng trống mà một lần tải chừa lại trên ổ đĩa (mặc định `2GB`, `0` để tắt), đè lên `quota.minFree` của chính sách chạy và của `storage.json` (xem mục Chừa chỗ trước khi tải) | | |
| `ZALO_GROUPS_ON_LEAVE` | có | `purge` (mặc định) hoặc `keep`: lịch sử cục bộ của nhóm đã rời, bị xóa, bị chặn hoặc bị giải tán sẽ ra sao, đè lên `groups.onLeave` của `storage.json` (xem mục Rời nhóm) | | |
| `ZALO_STORAGE_DKEY_LAYER` |  | `1` / `0`: khóa thêm mọi thứ không cần cho việc đăng nhập bằng `dkey` của lần đăng nhập. Mặc định tắt | | |
| `ZALO_DPAPI_SCOPE`, `ZALO_SYSTEMD_CREDS_WITH_KEY`, `ZALO_KMS_BACKEND`, `ZALO_KMS_KEY`, `ZALO_STORAGE_PASSPHRASE_FILE`, `ZALO_STORAGE_KEY` |  | tùy chọn của bộ cung cấp khóa đã chọn (`ZALO_STORAGE_KEY`: khóa của bộ `env`, yếu theo thiết kế). Backend KMS `vault` còn đọc `VAULT_ADDR`, `VAULT_TOKEN` và `VAULT_NAMESPACE` khi `storage.json` không ghi chúng | | |

### Sự kiện cho ứng dụng chat

Những gì `clientEvents` thêm bên cạnh `reaction`, `read_state`, `typing` và `coverage`. Mỗi mục là một sự kiện hệ thống
cùng một dạng: `{system: true, forClient: true, type, threadId, threadType, …, text, timestamp}`, id là chữ, `threadId`
là null khi sự kiện thuộc về tài khoản chứ không thuộc một cuộc trò chuyện. `catchUp: true` là thay đổi xảy ra khi máy
chủ vắng mặt: hiện ra, đừng báo chuông. Sự kiện của chat ẩn chỉ có khi `hiddenChats: "include"`.

| `type` | Trường | Khi nào |
|---|---|---|
| `receipt` | `userId`, `status` (`delivered`, `seen`), `upToMsgId` | Ai đó đã nhận hoặc đã xem cuộc trò chuyện đến tin đó. Chỉ giữ mục mới nhất của mỗi người và trạng thái |
| `recall` | `msgIds`, `cliMsgId`, `isSelf: true` | Tài khoản thu hồi tin của mình, trên bất kỳ thiết bị nào (tin của người khác đến dạng `undo`, cho mọi bên đọc) |
| `message_changed` | `msgIds`, `change` | Một tin đã lưu nay hiển thị khác: `live_location_ended` hoặc `live_video_ended` (dừng trước giờ). Hãy đọc lại tin đó |
| `message_deleted` | `msgIds`, `forEveryone`, `removedBy` | Tin bị xóa chỉ ở phía tài khoản này; có `forEveryone: true` là do trưởng nhóm hoặc phó nhóm xóa với mọi người (`removedBy` là user id của người xóa, `null` khi Zalo không cho biết) |
| `conversation_deleted` | `upToMsgId` | Cuộc trò chuyện bị xóa ở phía tài khoản này, đến tin đó |
| `friend` | `action`, `userId`, `userIds`, `name`, `message`, `source`, `isSelf` | `action`: `added`, `removed`, `request`, `request_undone`, `request_rejected`, `requests_seen`, `blocked`, `unblocked`, `call_blocked`, `call_unblocked`, `close_added`, `close_removed`, `list_changed`. `isSelf`: chính tài khoản làm |
| `group` | `action`, `actorId`, `memberIds`, `isSelf`, và `name`, `avatar`, `settings`, `link`, `community`, `pending` hoặc `sendFrozen` theo thay đổi | `action`: `joined`, `left`, `removed`, `blocked`, `admin_added`, `admin_removed`, `renamed`, `avatar`, `settings`, `link`, `join_request`, `type` (`community: true`: nhóm đã thành cộng đồng), `invitations`, `status` (`sendFrozen`: tạm thời không ai được viết trong nhóm, hoặc đã viết lại được; không có khi Zalo không nói: khi đó nhóm được đọc lại và `account_state_changed` `names` theo sau) |
| `board` | `action`, `kind`, `itemId`, `title`, `userId`, `isSelf` | `action`: `created`, `updated`, `removed`, `pinned`, `unpinned`, `reordered`, `changed` (đọc lại bảng tin), `accepted`, `declined`; `kind`: `note`, `link`, `pinned_message`, `poll`, `reminder` hoặc null |
| `reminder_due` | `reminderId`, `when` (`now`, `in_30_minutes`, `in_1_day`), `title`, `startTime` | Nhắc hẹn đến giờ |
| `conversation_state` | chỉ các trường đã đổi: `pinned` và `pinnedAt`, `archived`, `mutedUntil` (epoch ms, -1 là đến khi bật lại, null là không tắt), `labels`, `markedUnread`, `autoDeleteTtl` (ms, 0 là tắt), `blockSharing` | Cuộc trò chuyện được ghim, tắt thông báo, lưu trữ, gắn nhãn, đặt tự xóa, hoặc chặn sao chép và chuyển tiếp. Đánh dấu chưa đọc từ thiết bị khác đến qua `read_state` |
| `account_state_changed` | `what`, và `changed` (`[{setting, value}]`) với `settings` | Đọc lại danh sách đó. `what`: `settings`, `labels`, `quick_messages`, `auto_reply`, `catalog`, `devices`, `aliases`, `names`, `profile`, `bank_accounts`, `blocked_official_accounts`, `stickers`, `emoji_statuses` (các trạng thái đang giữ đã khác trước), `hidden_chats` (chỉ khi `hiddenChats: "include"`) |
| `presence` | `userId`, `lastOnline` | Lần cuối trực tuyến của một người, mỗi người tối đa một lần mỗi phút; không có khi tài khoản ẩn trạng thái của mình |
| `emoji_status` | `userId`, `action` (`set`, `removed`), `isSelf`, `emojiStatus` | Một người bạn, hoặc chính tài khoản, đặt hoặc gỡ biểu tượng cảm xúc cạnh ảnh đại diện. `emojiStatus`: `{emoji, pictureUrl, text, endsAt}`, null khi đã gỡ, không có khi Zalo không nói. `pictureUrl` là null cho đến khi đọc được danh sách biểu tượng. Chưa thấy trên tài khoản thật |
| `resync` | | Không đọc lại được hết các thay đổi lúc máy chủ vắng mặt: đọc lại bạn bè, nhóm, nhãn và cài đặt |

### API chính thức (`oa`, `zbs`, `social`, `bot`)

Các API chính thức không có khóa `mcp-config.json` nào; biến môi trường của chúng chỉ có `ZALO_OA_DIR`, `ZALO_OFFICIAL_LOGINS`, các app secret dưới đây và `ZALO_OA_SECRET`. Các thiết lập khác là cờ dòng lệnh, còn đăng nhập là các file trong thư mục `ZALO_OA_DIR` (ở trên, tạo với quyền `0700`), tách khỏi `~/.zalo-agent-cli/` của tài khoản cá nhân.

- `oa login` / `oa init` lưu App ID, secret key và token của OA vào `oa-credentials.json` theo `--oa-id` (mặc định `default`); mọi lệnh gọi OA và ZBS sau đó gửi kèm `appsecret_proof`, tính từ secret key đó, nên sau khi đặt lại secret key của app hãy đăng nhập lại với khóa mới (`oa login` hoặc `oa init`). App secret lấy từ `--secret`, nếu không thì biến môi trường `ZALO_OA_APP_SECRET`, nếu không nữa thì hỏi tại một dấu nhắc không hiện ký tự (khi chạy trong terminal): biến môi trường hoặc dấu nhắc giữ nó khỏi danh sách tiến trình và lịch sử shell.
- `bot login` lưu token Zalo Bot vào `bots/bots.json` theo `--bot` (mặc định `default`), được lớp khóa niêm phong bằng keyring riêng của thư mục đó; `bot webhook set` cũng lưu URL và secret webhook ở đó. Các lệnh `bot` đọc `ZALO_BOT_TOKEN`, `ZALO_BOT_WEBHOOK_SECRET` và `ZALO_BOT_API_BASE` (ở trên).
- `oa login` và `social login` chờ callback 5 phút (`--timeout <giây>`, từ 10 đến 3600). Chỉ câu trả lời cho đúng lần đăng nhập này mới kết thúc nó: request mang `state` khác, hoặc không có `state` khi bắt buộc, hoặc không có code, nhận `400` và lần đăng nhập vẫn tiếp tục chờ. `social login` bắt buộc callback có `state`; `oa login` vẫn nhận callback không có `state`, vì ví dụ trong tài liệu OA của Zalo không có. Một request lấy token bỏ cuộc sau 30 giây.
- `social setup` và `social login` đọc app secret từ `--secret`, nếu không thì `ZALO_SOCIAL_APP_SECRET`, nếu không nữa thì (chỉ `social setup`) hỏi tại dấu nhắc không hiện ký tự; `social login` sau đó dùng secret đã lưu.
- `social login` lưu một đăng nhập người dùng Social API vào `social-credentials.json` theo `--profile` (mặc định `default`); `--dpop` gắn token với một cặp khóa (mỗi proof mang một `jti` ngẫu nhiên).
- `oa listen` phục vụ webhook OA và ZBS: `--port` (mặc định 3000; engine không đọc `ZALO_OA_WEBHOOK_PORT`), `--path` (mặc định `/webhook`), `--secret <OA secret key>` hoặc, tốt hơn cho một dịch vụ, biến môi trường `ZALO_OA_SECRET` (cờ hiện ra trong danh sách tiến trình) để kiểm tra `X-ZEvent-Signature` (`--no-verify` bỏ qua bước này), `--app-id` cho sự kiện không có `app_id` trong body (mặc định: App ID đã lưu), và xác thực domain bằng `--verify-file <file.html>` (phục vụ nguyên văn theo tên file) hoặc `--verify-meta '<meta …>'` (chèn vào phần head của trang chủ). Chạy `oa init` không kèm cờ sẽ hỏi các khóa một cách tương tác, nên chúng không nằm trong lịch sử shell.

### Các khóa của `mcp-config.json`

| Khóa | Mặc định | Ý nghĩa |
|---|---|---|
| `watchThreads` | `["dm:*", "group:*"]` | hội thoại nào được đưa vào bộ đệm: `dm:*`, `group:*`, `dm:<id>`, `group:<id>` |
| `triggerKeywords` | `["@bot"]` | từ khóa đánh dấu tin cần chú ý |
| `limits.autoDigestThreshold` | 50 | số tin chưa đọc vượt mức này thì tool trả bản tóm tắt |
| `limits.bufferMaxAge` | `"2h"` | tin nằm trong bộ đệm live bao lâu |
| `limits.bufferMaxSize` | 500 | số tin giữ trong bộ đệm live **cho mỗi thread** |
| `media.downloadDir` | `null` | thư mục gốc media của máy chủ này (file trong đó được niêm phong bằng khóa media của tài khoản, như thư mục mặc định) |
| `media.autoOpen` | không đặt (= `true` khi stdio, `false` khi HTTP) | `zalo_view_media` mở file bằng trình xem của máy này (qua tempfile). Qua HTTP thì không bao giờ mở |
| `media.deliver` | photo, gif, doodle, sticker, voice, audio `inline`; video, file `link` | theo từng loại: `inline`, `link` hoặc `tempfile` (xem `ZALO_MCP_MEDIA_DELIVER`). Inline lớn hơn `inlineMaxBytes`, hoặc kiểu client không hiển thị được, chuyển thành link. Kiểu tệp được đọc từ chính các byte của tệp, không theo kiểu máy chủ tệp của Zalo khai báo: ảnh gửi inline khi là JPEG, PNG, GIF hoặc WebP (ảnh JPEG XL gửi inline bằng bản JPEG mà Zalo phục vụ, hoặc đi dạng link khi không có bản đó; HEIC/HEIF và AVIF đi dạng link), âm thanh khi là MP3, WAV, AAC, MP4, Ogg, WebM hoặc FLAC (AMR đi dạng link); tệp mà byte không cho biết kiểu đi dạng link; tempfile cho client ở máy khác chuyển thành link |
| `media.inlineMaxBytes` | `5242880` | ảnh hoặc tin nhắn thoại lớn nhất gửi inline (5 MB là khoảng 6,7 MB base64 trong ngữ cảnh của model) |
| `media.allowDeliver` | `["inline","link","tempfile"]` | các cách một lời gọi, hoặc mặc định, được chọn. Máy chủ CRM có thể bỏ `tempfile` |
| `media.linkTtl` | `"10m"` | link media dùng được bao lâu |
| `media.tempfileTtl` | `"10m"` | bản giải mã được giữ bao lâu trước khi bị xóa |
| `media.linkAuth` | không đặt (= `auto`) | `auto`, `bearer` hoặc `capability` (xem `ZALO_MCP_MEDIA_LINK_AUTH`) |
| `media.linkRateLimit` | `60` | số yêu cầu mỗi phút một địa chỉ client được gửi tới link media (và 10 token lạ mỗi phút), sau đó `429` |
| `media.capability.maxClients`, `.ttl` | `3`, `"15m"` | link capability ra ngoài máy này phục vụ tối đa chừng này địa chỉ client khác nhau, mỗi địa chỉ trong chừng này thời gian kể từ yêu cầu đầu tiên (load balancer, kết nối lại trên mạng khác, các yêu cầu range của trình phát video). Nâng theo tài khoản trong `accounts.<ownId>.media.capability` |
| `uploads.inlineMaxBytes` | `"10MB"` | tổng số byte (đã giải mã) của mọi tệp `{data}` trong một lời gọi MCP (tối đa `32MB`); giới hạn thân request MCP theo nó (base64 bằng 4/3 số byte, cộng 1 MB) |
| `uploads.maxBytes` | không đặt (= giới hạn tệp Zalo của tài khoản) | một lần tải lên kho của tài khoản (`POST /zalo/files`, link tải lên của `zalo_file`, `file put`). Mặc định là tệp lớn nhất Zalo cho tài khoản này gửi, đọc từ cài đặt của chính phiên (giới hạn gửi tệp, không vượt giới hạn tải lên zCloud; 1 GB với cài đặt hiện tại, như nhau cho gói miễn phí và trả phí qua đường tải lên của engine). Giá trị đặt ở đây chỉ hạ được nó; báo cáo dung lượng hiện giá trị đang áp dụng và nguồn của nó (`sources.maxBytes`). Giới hạn đã biết: gói zCloud trả phí cho phép tệp lớn hơn qua đường tải lên zCloud riêng của Zalo, mà engine chưa làm, nên cũng dừng ở giới hạn gửi tệp |
| `uploads.urlMaxBytes`, `uploads.urlTimeout` | không đặt (= giới hạn tệp Zalo của tài khoản), `"60s"` | một tệp `{url}` mà máy chủ tự tải về, kiểm tra ngay khi đang tải |
| `uploads.quota` | không đặt (= hai tệp cỡ `maxBytes`, 2 GB với cài đặt hiện tại) | dung lượng tối đa kho tải lên của tài khoản (`accounts/<ownId>/uploads/`) giữ cùng lúc; vượt thì bị từ chối với `507` |
| `uploads.ttl` | `"24h"` | tệp tải lên chưa ai gửi được giữ bao lâu |
| `uploads.recordWait` | `"10m"` | tệp đã được một lần gửi dùng sẽ bị xóa ngay khi tin nhắn được ghi lại (listener đã lưu và kho media đã có tệp); nếu không bao giờ được ghi thì xóa sau chừng này thời gian. Lần gửi thất bại thì tệp được giữ để gửi lại |
| `uploads.uploadLinkTtl` | `"15m"` | link `upload_begin` của `zalo_file` chờ tệp bao lâu |
| `uploads.warnAt` | `0.8` | tỷ lệ của `uploads.quota` mà từ đó `level` của kho (trong báo cáo dung lượng) chuyển thành `warn` |
| `uploads.localPaths` | `"loopback"` | ai được ghi một đường dẫn trên máy này vào input của tool: `loopback` (client stdio, client HTTP trên cùng máy), `any` hoặc `none`. Chỉ trong tệp, không bao giờ là chính sách |
| `uploads.localPathRoots` | `[]` | các thư mục mà mọi client đều được ghi đường dẫn bên trong (thư mục một container khác chia sẻ với máy chủ). Chỉ trong tệp |
| `uploads.allowPrivateUrls` | `false` | tệp `{url}` được trỏ tới địa chỉ private, loopback hoặc link-local (một mạng LAN tự phục vụ tệp). Chỉ trong tệp |
| `trustedProxies` | `null` (không có) | các reverse proxy mà `X-Forwarded-For` được tin (xem `ZALO_MCP_TRUSTED_PROXIES`). Ghi địa chỉ proxy của bạn, nếu không giới hạn theo client chỉ thấy một client |
| `localPeers` | `null` (không có) | các địa chỉ là chính máy này dù nhìn không giống, cho máy chủ không có token (xem `ZALO_MCP_LOCAL_PEERS`) |
| `notify.enabled`, `.thread`, `.on`, `.cooldown` | tắt | báo vào một nhóm Zalo khi agent vắng mặt |
| `webhook`, `webhookSecret` | `null` | đẩy mỗi tin tới một URL, có ký (nên dùng `ZALO_WEBHOOK_SECRET`) |
| `webhookBatchSize` | `1` | số sự kiện mỗi POST webhook (1–100) |
| `webhookMaxAge` | `"24h"` | sự kiện webhook chưa giao quá thời gian này sẽ chuyển vào dead-letter |
| `webhookOwnMoved` | chưa đặt (= `false`) | `true` thêm sự kiện `own_moved` vào webhook: một tin do chính tài khoản gửi đã được lưu hoặc bị thu hồi, chỉ có id (xem biến ở trên) |
| `httpPort`, `host` | `null` | port HTTP và địa chỉ bind |
| `tls.cert`, `tls.key` | `null` | HTTPS |
| `publicUrl` | `null` | địa chỉ công khai duy nhất của server (xem `ZALO_MCP_PUBLIC_URL`): endpoint MCP, OAuth issuer, link trang bảo mật và trang QR. Theo tài khoản: `accounts.<ownId>.publicUrl` |
| `oauth.clientId`, `.clientSecret`, `.redirectUris` | `null`, `null`, `[]` | OAuth client chính (§3.4 "OAuth cho connector từ xa"). Có secret thì là client bảo mật (confidential); không secret mà có `redirectUris` thì là client công khai (chỉ PKCE). Cả hai đều bật OAuth |
| `oauth.clients[]` | `[]` | thêm OAuth client: mỗi mục `{clientId, clientSecret?, redirectUris?}` |
| `oauth.allowDynamicRegistration` | chưa đặt (= `false`) | xem `ZALO_MCP_OAUTH_DYNAMIC_REGISTRATION` |
| `oauth.secretsAsBearer` | chưa đặt (= `false`) | xem `ZALO_MCP_OAUTH_SECRETS_AS_BEARER` |
| `oauth.accessTokenTtl`, `.refreshTokenTtl` | chưa đặt (= `1h`, `30d`) | thời hạn token OAuth; của refresh token là trượt (mỗi lần refresh tính lại từ đầu). Tối thiểu `1m` |
| `oauth.issuerUrl` | `null` | tên cũ (deprecated) của `publicUrl`, vẫn được đọc khi không nguồn `publicUrl` nào được đặt |
| `confirmMode` | chưa đặt (= `agent`) | `agent`, `human` hoặc `off`: ai xác nhận một thao tác không hoàn tác được của tool. Đặt `agent` cho AI agent; `human` để server tự hỏi người dùng |
| `hiddenChats` | chưa đặt (= `exclude`) | `exclude`, `contentless` hoặc `include`: agent thấy gì về trò chuyện ẩn (xem biến ở trên) |
| `ownMyDocuments` | chưa đặt (= `false`) | `true` chuyển tin của chủ tài khoản trong My Documents của mình tới agent, có `isSelf: true` (xem biến ở trên) |
| `clientEvents` | chưa đặt (= `false`) | `true` thêm tin chính tài khoản gửi, cảm xúc trực tiếp, việc đọc trên thiết bị khác, ai đang gõ và những gì một lần bù lấy lại được vào bộ đệm, cho một ứng dụng chat (xem biến ở trên) |
| `preapproveVoiceToText` | chưa đặt (= `false`) | `true` duyệt trước `zalo_write` `voice-to-text`, và không lệnh ghi nào khác (xem biến ở trên) |
| `readMarks` | chưa đặt (= `"off"`) | `"on"` cho phép tự đánh dấu đã đọc các cuộc trò chuyện của tài khoản trên Zalo (tài khoản tự động hoàn toàn); `"off"` để chúng chưa đọc cho chủ tài khoản (xem biến ở trên) |
| `routing` | chưa đặt (không có agent, hiện dấu, `90s`) | `{agents, marks, presenceWindow, aiMarkRequired, unmarkedCredentials}`: các agent dùng chung tài khoản, gắn với thông tin xác thực, và dấu của chúng (§1 "Nhiều agent dùng chung một tài khoản") |
| `bots` | chưa đặt (không bot nào chạy, không gì thay đổi) | `{<bot>: {mode, handler, owners, enabled, pollTimeout, webhookUrl, pacing, quota, name, followUpMinutes}, kickedNotice?: {chat, owner, ownerSignedOut, timeZone}}`: các Zalo Bot của tài khoản mà daemon chạy, và các thông báo chúng gửi khi tài khoản đang mở ở nơi khác (`kickedNotice`, mặc định tiếng Anh trung tính) (mặc định: `webhook` khi bot có `webhookUrl`, nếu không thì `poll` (chỉ để phát triển và thử nghiệm: Zalo không giữ hàng đợi), `companion`, `30` (tối đa 50), `1s` mỗi cuộc trò chuyện, `10` lần mỗi giây mỗi bot, `3000` mỗi tháng, không `name`, `15` phút tiếp nối); token đến qua admin API, không bao giờ ở đây ([zalo-bot.vi.md](zalo-bot.vi.md#trong-daemon-của-tài-khoản-kênh-bot)) |
| `botEvents` | chưa đặt | `{url}`: luồng sự kiện của edge mà các bot chế độ webhook được kéo từ đó ([zalo-bot.vi.md](zalo-bot.vi.md#4-chế-độ-webhook-luồng-sự-kiện-của-edge)) |
| `allowPinArgument` | chưa đặt (= `false`) | `true` cho các tool trò chuyện ẩn nhận PIN qua input; khi đó PIN nằm trong log của client |
| `approval.secret` | không đặt (= `auto`) | `auto`, `pin`, `password` hoặc `none`: trang duyệt hỏi thêm gì ngoài một cú bấm (xem biến ở trên) |
| `approval.deliver` | không đặt (= `result`) | `result`, `webhook` hoặc `both`: link của trang dùng một lần được gửi đi đâu |
| `groupConfirm` | | đã lỗi thời: `false` nghĩa là `confirmMode: "off"` khi chưa đặt chế độ xác nhận |
| `admin.tokenFile` | `null` | xem `ZALO_MCP_ADMIN_TOKEN_FILE` |
| `admin.clientCa` | `null` | xem `ZALO_MCP_ADMIN_CLIENT_CA` |
| `presence.mode`, `.idleTimeout`, `.minConnected`, `.maxWakesPerHour`, `.warmWait`, `.connectOnStart`, `.catchUpEvery`, `.maxLeases`, `.leaseTtl`, `.leaseTtlMax`, `.waitHoldsSocket`, `.onKick` | xem [Người dùng, giới hạn luôn-kết-nối và hiện diện theo nhu cầu](#người-dùng-giới-hạn-luôn-kết-nối-và-hiện-diện-theo-nhu-cầu) | hiện diện theo nhu cầu của `mcp start --http` / `listen --daemon`; theo từng tài khoản trong `accounts.<ownId>.presence`; chính sách chạy thắng nó |
| `session.renew.enabled`, `.daysBefore`, `.linkTtl` | không đặt (= `true`, `7`, `"24h"`) | liên kết gia hạn mà máy chủ `mcp start --http` có `publicUrl` mở trước khi phiên đăng nhập đã lưu hết hạn (xem [gia hạn phiên đăng nhập đã lưu](#gia-hạn-phiên-đăng-nhập-đã-lưu-sessionrenew)) |
| `accounts.<ownId>` | | bất kỳ khóa nào ở trên, cho một tài khoản |

Khóa không có trong bảng này bị bỏ qua mà không báo. (Khóa `mode` trong các tệp cũ được chấp nhận nhưng không bao giờ được đọc.)

### Các khóa của `storage.json`

`<CONFIG_DIR>/storage.json` được **mọi** lệnh đọc, không chỉ máy chủ MCP: nó chọn cách niêm phong các tệp đã lưu, cơ sở dữ liệu tin nhắn và media, đồng thời đặt quy tắc hạn mức, lưu giữ và rời nhóm của bộ nhớ đệm cục bộ. Tệp không chứa bí mật nào. Mẫu cho từng nền tảng: [`storage/`](config-samples/storage/).

| Khóa | Mặc định | Ý nghĩa |
|---|---|---|
| `provider` | theo nền tảng: `dpapi` (Windows), `keychain` (macOS), `secret-service` (Linux desktop) | `dpapi`, `keychain`, `secret-service`, `systemd-creds`, `kms`, `passphrase` hoặc `env` (`ZALO_STORAGE_PROVIDER` được ưu tiên). Server Linux không có desktop keyring bắt buộc phải đặt; không bao giờ lùi về lưu dạng rõ. Trên VPS: `passphrase`, do systemd trao qua `LoadCredentialEncrypted=` ([security.vi.md](security.vi.md)) |
| `dkeyLayer` | `false` | khóa thêm mọi thứ không cần cho việc đăng nhập bằng khóa Zalo trả về ở mỗi lần đăng nhập (`ZALO_STORAGE_DKEY_LAYER`); khi đó dữ liệu cục bộ chỉ mở được sau khi đăng nhập |
| `dpapi.scope` | `CurrentUser` | hoặc `LocalMachine` (dịch vụ Windows) (`ZALO_DPAPI_SCOPE`) |
| `systemdCreds.withKey`, `systemdCreds.user` | `auto` | `host`, `tpm2`, `host+tpm2` hoặc `auto` (`ZALO_SYSTEMD_CREDS_WITH_KEY`); `user: true` cho unit có `User=` (cần systemd 256) |
| `kms.backend`, `kms.key` | | `aws`, `gcp`, `azure` hoặc `vault`, và id của khóa (`ZALO_KMS_BACKEND`, `ZALO_KMS_KEY`); SDK của dịch vụ đám mây là peer dependency tùy chọn, bạn tự cài |
| `passphrase.file` | | tệp chứa passphrase (`ZALO_STORAGE_PASSPHRASE_FILE`); dưới systemd, `$CREDENTIALS_DIRECTORY/zalo-storage-passphrase` được tự tìm thấy mà không cần đặt gì |
| `env.variable` | `ZALO_STORAGE_KEY` | biến chứa khóa của bộ `env` (yếu: bị cảnh báo ở mỗi lần khởi động) |
| `accounts.<ownId>.<mục của bộ cung cấp>`, `accounts.<ownId>.dkeyLayer` | | đặt riêng cho một tài khoản, ví dụ khóa KMS của một tenant (`accounts.<ownId>.kms.key`): thắng cả cấp trên cùng **lẫn** biến môi trường cho tài khoản đó, nên daemon, `za`, unit purge và unit sao lưu đều mở được keyring của nó. `account security provider kms <ownId> --key <id>` ghi khóa này |
| `rowMac.verifyOnRead` | `actions` | `off`: trích dẫn, chuyển tiếp, xóa, thu hồi, thả cảm xúc, ghim và `msg media` không còn kiểm tra MAC của dòng tin trong cache trước |
| `quota.*`, `retention.*` | không giới hạn, `minFree` `2GB`, `keep` | hạn mức dung lượng, phần đĩa chừa trống và quy tắc theo tuổi, đặt riêng theo tài khoản dưới `accounts.<ownId>`: [Hạn mức dung lượng và thời gian lưu giữ](#hạn-mức-dung-lượng-và-thời-gian-lưu-giữ) |
| `groups.onLeave` | `purge` | lịch sử cục bộ của nhóm đã rời sẽ ra sao, đặt riêng dưới `accounts.<ownId>.groups`: [Rời nhóm](#rời-nhóm-groupsonleave) |

`storage.json` không phải JSON hợp lệ sẽ chặn mọi lệnh cần khóa (một cài đặt có thể làm yếu lớp bảo vệ không bao giờ được đoán) và mọi lần xóa. Các khóa của bộ cung cấp chỉ được đọc khi khởi động: chính sách chạy từ chối chúng với `restartRequired`.

---

## 3. Các mô hình nên dùng

Mỗi mô hình nêu các tệp và lệnh. Thay `1000000000000000001` bằng id tài khoản lấy từ `zalo-agent account list`, và mọi `CHANGE_ME…` bằng giá trị từ `openssl rand -hex 32`.

### 3.1 Trên máy · AI agent · stdio

Cho Claude Code, Claude Desktop, Codex, Antigravity hoặc Cursor trên chính máy giữ tài khoản. Không port, không token: client tự khởi động máy chủ và nói chuyện qua stdin/stdout.

- Tệp: không bắt buộc. Tùy chọn [`mcp-config/local-agent.json`](config-samples/mcp-config/local-agent.json) tại `~/.zalo-agent-cli/mcp-config.json`.
- Client: mỗi client một mục như bảng dưới; `zalo-mcp init --client claude|codex|antigravity [--account <ID>]` ghi mục đó và giữ nguyên phần còn lại của tệp.
- Nhiều tài khoản: mỗi tài khoản một mục máy chủ, mỗi mục có `--account` riêng.
- Agent Skill: `zalo-mcp init --skills claude|agents|both` ([skills.vi.md](skills.vi.md)).

| Client | Ở đâu | Mẫu | Thiết lập quan trọng |
|---|---|---|---|
| Claude Code | `.mcp.json` ở thư mục gốc dự án, hoặc `claude mcp add --scope user zalo -- zalo-mcp --account <ID>` (không bao giờ là `~/.claude/settings.json`: ở đó không có MCP server nào được đọc) | [`claude-code-stdio.json`](config-samples/clients/claude-code-stdio.json), HTTP [`claude-code-http.json`](config-samples/clients/claude-code-http.json) | `"type": "http"` và `"Authorization": "Bearer ${ZALO_MCP_TOKEN}"` cho HTTP (`.mcp.json` thay biến môi trường) |
| Claude Desktop | `claude_desktop_config.json` | [`claude-desktop.json`](config-samples/clients/claude-desktop.json) | tệp này chỉ có stdio |
| Codex | `~/.codex/config.toml`, hoặc `.codex/config.toml` của một dự án đã tin cậy (`codex mcp add zalo -- zalo-mcp --account <ID>` thêm bảng) | [`codex-stdio.toml`](config-samples/clients/codex-stdio.toml), [`codex-http.toml`](config-samples/clients/codex-http.toml) | `tool_timeout_sec = 330` (mặc định 60: một `zalo_wait_for_message` 300 giây bị cắt ngang), `startup_timeout_sec = 30`, `default_tools_approval_mode = "writes"` với `[mcp_servers.zalo.tools.<tool>] approval_mode = "approve"` cho các tool đọc, `enabled_tools` để giao cho một agent ít tool hơn; HTTP: `url` + `bearer_token_env_var` |
| Antigravity | `~/.gemini/config/mcp_config.json`, hoặc `.agents/mcp_config.json` của một workspace | [`antigravity-stdio.json`](config-samples/clients/antigravity-stdio.json), [`antigravity-http.json`](config-samples/clients/antigravity-http.json) | `timeoutSeconds: 330` (mặc định 180 giây một lời gọi); HTTP: `serverUrl` và `headers` (ghi nguyên văn: không có biến, nên giữ tệp ở chế độ riêng tư); `permissions.allow` trong `~/.gemini/antigravity-cli/settings.json` ([`antigravity-permissions.json`](config-samples/clients/antigravity-permissions.json): các tool đọc; `mcp(zalo/*)` cho phép mọi tool, và thao tác được bảo vệ vẫn do server hỏi); tên server không có `_` |
| Cursor | `mcp.json` của Cursor | như Claude Code | |

Mỗi client nạp skill từ thư mục riêng (`.claude/skills` cho Claude Code, `.agents/skills` cho Codex và Antigravity). Khi chạy không người trông (`claude -p`, `codex exec`, `agy -p`), client không hiện được form xác nhận: thao tác được bảo vệ khi đó đi đường `confirm` hoặc link duyệt ([thao tác được bảo vệ](../skills/zalo-guarded-actions/SKILL.md)), và tool mà thiết lập duyệt của client không cho phép sẽ bị từ chối hoặc hủy, nên hãy cho phép những gì agent cần.

### 3.2 Trên máy · cùng máy · HTTP trên loopback

Cho backend, n8n hoặc container chạy cùng máy mà không dùng được stdio.

```bash
# port, địa chỉ bind và token nằm trong một tệp chỉ bạn đọc được:
install -m 600 docs/config-samples/env/loopback-server.env ~/.zalo-agent-cli/loopback.env
sed -i "s/CHANGE_ME_64_HEX_CHARACTERS/$(openssl rand -hex 32)/" ~/.zalo-agent-cli/loopback.env
zalo-agent --env-file ~/.zalo-agent-cli/loopback.env mcp start --account 1000000000000000001
```

- Tệp: [`env/loopback-server.env`](config-samples/env/loopback-server.env). Token không nằm trên dòng lệnh, nơi `ps` và lịch sử shell sẽ hiện nó.

- Bind mặc định là `127.0.0.1`: không gì từ ngoài máy kết nối được. **Vẫn nên đặt token**: không có token, mọi chương trình của mọi người dùng trên máy đều đọc được tài khoản và gửi tin thay tài khoản.
- **Khi không có token (và không có API key hay OAuth), máy chủ chỉ phục vụ chính máy của nó**, dù lắng nghe ở địa chỉ nào. Máy khác, trang web của site khác, request dùng tên miền công khai và request có header của proxy đều nhận `403` (`"error": "local_only"`, kèm lý do). **Đứng sau proxy, tunnel hay bộ chuyển tiếp port thì phải đặt token**: loại không thêm header nào trông giống hệt một chương trình trên máy này. Các link có token dùng một lần của riêng chúng (đăng nhập QR, trang bảo mật, media, link tải lên dùng một lần), `/health`, `/ready` và admin API vẫn truy cập được.
- **Chính máy của nó gồm cả container và máy ảo chạy trên máy**, tùy loại mạng chúng dùng. Có hai cài đặt cần để ý: địa chỉ máy chủ lắng nghe (`ZALO_MCP_HOST`; chỗ bảng ghi "mạng máy khách" là địa chỉ của chính máy chứa trong mạng đó, không phải `0.0.0.0`) và, với loại không tự nhận ra, `ZALO_MCP_LOCAL_PEERS`. Log ghi địa chỉ của mỗi nơi gọi bị từ chối. Token dùng được ở mọi trường hợp nơi gọi tới được máy chủ.

  | Máy chủ trên máy chứa, nơi gọi nằm trong | Lắng nghe ở | `ZALO_MCP_LOCAL_PEERS` |
  |---|---|---|
  | WSL 2, mạng mirrored | `127.0.0.1` | - |
  | WSL 2, NAT (mặc định) | mạng máy khách | - |
  | Hyper-V, Default Switch hoặc switch `nat` | mạng máy khách | - |
  | Hyper-V, internal switch | mạng máy khách | `interface:vEthernet (<tên switch>)` |
  | VirtualBox, NAT | `127.0.0.1` (máy khách gọi `10.0.2.2`; nếu máy khách không được phép tới loopback của máy chứa thì dùng địa chỉ của máy chứa) | - |
  | VirtualBox, host-only | mạng máy khách | - trên Windows và Linux; trên macOS `interface:<card mạng>` |
  | VMware, NAT hoặc host-only | mạng máy khách | -; nếu bị từ chối (macOS), `interface:<card mạng>` |
  | Docker Desktop (`host.docker.internal`) | `127.0.0.1` | - |
  | Docker hoặc Podman rootless trên Linux | địa chỉ của chính máy chứa (bridge không nằm trên máy chứa) | - |
  | Docker hoặc Podman trên Linux, mạng bridge | mạng máy khách, ví dụ `172.17.0.1` (Docker: `--add-host=host.docker.internal:host-gateway`) | -; bridge có tên tự đặt thì `interface:<tên>` |
  | Docker hoặc Podman, mạng host | `127.0.0.1` | - |
  | libvirt, LXC, LXD, Incus, bridge của chúng | mạng máy khách | -; bridge có tên tự đặt thì `interface:<tên>` |
  | sản phẩm bất kỳ, nối cầu ra LAN (WSL 2 bridged, external switch của Hyper-V) | địa chỉ LAN của máy chứa | địa chỉ của máy khách, hoặc token |
  | Docker macvlan hoặc ipvlan, macvtap | máy khách loại này không tới được chính máy chứa của nó qua mạng đó: thêm cho nó một mạng thứ hai | |

  | Máy chủ chạy trong | Nơi gọi | Lắng nghe ở | `ZALO_MCP_LOCAL_PEERS` |
  |---|---|---|---|
  | WSL 2 | Windows, `http://localhost:3847` | `127.0.0.1` | - |
  | WSL 2, NAT | Windows, địa chỉ của WSL | địa chỉ của chính máy khách | `gateway` |
  | container có publish port | máy chứa | `0.0.0.0` | `gateway`, hoặc địa chỉ ghi trong log (Docker Desktop, rootless) |
  | container | container khác cùng mạng | `0.0.0.0` | token (nên dùng), hoặc `interface:eth0` |
  | container dùng mạng host | máy chứa, `localhost` | `127.0.0.1` | -; không bao giờ dùng `gateway`, ở đó nó là router của LAN |
  | máy khách NAT của VirtualBox hoặc QEMU, có port forwarding | máy chứa | `0.0.0.0` | `gateway`, hoặc `10.0.2.2` |
  | máy khách NAT của VMware | máy chứa | địa chỉ của chính máy khách | địa chỉ của máy chứa trên VMnet8, thường kết thúc bằng `.1` (gateway là `.2`) |
  | máy khách host-only hoặc internal switch của Hyper-V | máy chứa | địa chỉ của chính máy khách | địa chỉ của máy chứa trong mạng đó (VirtualBox: mặc định `192.168.56.1`) |
  | máy khách bridged | máy chứa | địa chỉ của chính máy khách | địa chỉ LAN của máy chứa, hoặc token |

- Địa chỉ trong mạng máy khách chỉ tồn tại khi mạng đó đang chạy (của WSL xuất hiện khi WSL chạy, và có thể đổi), và máy chủ lắng nghe ở đó thì không còn trả lời ở `127.0.0.1`.
- `gateway` chỉ đọc được trên Linux: trong máy khách Windows hoặc macOS hãy ghi địa chỉ.
- **Chỉ publish hoặc forward port trên loopback của máy chứa** (`docker run -p 127.0.0.1:3847:3847 …`, địa chỉ host của rule là `127.0.0.1`): qua port mở ra mọi địa chỉ, cả LAN có thể đi vào dưới địa chỉ đã ghi mà máy chủ không phân biệt được. Podman rootless trước 3.0.1 chuyển những nơi gọi đó vào dưới địa chỉ `127.0.0.1`: hãy cập nhật. Ghi một mạng có nối cầu ra LAN là cho cả LAN vào: ở đó hãy dùng token.
- Lấy [`env/crm-backend.env`](config-samples/env/crm-backend.env) làm điểm xuất phát và bỏ các dòng webhook nếu không cần.

### 3.3 LAN · AI agent và CRM ở máy khác

```bash
zalo-agent --env-file /etc/zalo-mcp/lan.env mcp start --account 1000000000000000001
```

- Tệp: [`env/lan-server.env`](config-samples/env/lan-server.env) và, nếu muốn, [`mcp-config/lan.json`](config-samples/mcp-config/lan.json).
- Bind vào địa chỉ LAN (`ZALO_MCP_HOST=192.168.1.20`), không dùng `0.0.0.0` trên máy nhiều giao diện mạng. **Token là bắt buộc**: không có token, máy chủ chỉ trả lời chính máy của nó, các máy khác nhận `403`.
- Chặn port bằng firewall theo mạng con (`ufw allow from 192.168.1.0/24 to any port 3847`).
- HTTP trên LAN tin cậy là chấp nhận được; nếu LAN dùng chung, thêm TLS bằng `ZALO_MCP_TLS_CERT` / `ZALO_MCP_TLS_KEY` (chứng chỉ từ CA riêng hoặc `mkcert`).
- Client dùng `http://192.168.1.20:3847/mcp` với `Authorization: Bearer <token>`.

### 3.4 Internet · AI agent (claude.ai connector, agent từ xa)

Giữ engine trên loopback và đặt reverse proxy TLS phía trước.

- Tệp: [`env/internet-server.env`](config-samples/env/internet-server.env), [`mcp-config/internet.json`](config-samples/mcp-config/internet.json) và một mẫu proxy: [`proxy/Caddyfile.internet`](config-samples/proxy/Caddyfile.internet) hoặc [`proxy/nginx.internet.conf`](config-samples/proxy/nginx.internet.conf).
- Proxy không được đệm phản hồi và phải cho phép đọc tối thiểu 310 giây: `/events/wait` giữ một request tới 300 giây. Cả hai mẫu đều được kiểm thử điều này.
- **Xác thực:** bearer token cho script và backend; OAuth 2.1 cho các connector từ xa đòi hỏi nó (bên dưới). Đặt `ZALO_MCP_PUBLIC_URL` (hoặc `publicUrl`) là địa chỉ `https://` công khai: OAuth issuer, endpoint MCP và mọi link tới trang dùng một lần đều được dựng từ đó. Nếu không, link dùng địa chỉ của chính server, còn metadata OAuth và header `WWW-Authenticate` được dựng từ header `Host` của request (`X-Forwarded-Host` / `X-Forwarded-Proto` chỉ được tin khi đến từ một proxy trong `trustedProxies`); khi OAuth bật và server nghe ngoài loopback, server từ chối khởi động nếu thiếu nó. (`ZALO_MCP_ISSUER_URL`, `--issuer-url` và `oauth.issuerUrl` là tên cũ của nó từ 2.x, vẫn dùng được.)
- **Tệp từ agent ở xa.** Client ở máy khác không gửi được đường dẫn: nó gửi `{data, name}` (tệp nhỏ), `{url}` (máy chủ tự tải về, chỉ địa chỉ công khai) hoặc `{fileId}`. `upload_begin` của `zalo_file` trả về link dùng một lần `<publicUrl>/zalo/files/u/<token>` để `PUT` tệp lên, không cần token; client có bearer có thể `POST <publicUrl>/zalo/files?name=<tệp>`, hoặc gửi tệp lớn theo từng phần khoảng 8 MB, mất kết nối thì gửi tiếp từ chỗ dừng (`/zalo/files/parts`, xem `skills/zalo-cli/references/mcp-tools.md`). Cho proxy nhận thân request tới `uploads.maxBytes` (giới hạn tệp Zalo của tài khoản, 1 GB với cài đặt hiện tại) trên `/zalo/files` và khoảng 4/3 của `uploads.inlineMaxBytes` cộng 1 MB (15 MB với mặc định) trên endpoint MCP, và để các lần tải lên cùng thời gian đọc như `/events/wait`. Đường dẫn do client ở xa gửi bị từ chối kèm hướng dẫn gửi cách khác, trừ khi nó nằm trong `uploads.localPathRoots`.
- HTTPS gốc (`--cert` / `--key`) không qua proxy chạy được, nhưng engine **còn cố nghe thêm port 443** bên cạnh port của bạn. Nên dùng proxy.
- Thêm những gì engine không có: danh sách IP được phép tại proxy, và log không bao giờ ghi header `Authorization`. Engine chỉ giới hạn tốc độ request ở các endpoint OAuth. Khi có token, máy chủ trả `Access-Control-Allow-Origin: *` cho hầu hết origin (trừ câu trả lời `/register` có chứa client secret); xóa hoặc thay header này tại proxy nếu không muốn trình duyệt gọi.

#### OAuth cho connector từ xa (Claude.ai, Claude Desktop, Gemini)

OAuth **tắt trừ khi bạn bật** (từ 3.0.1): server chỉ có `--auth` / `ZALO_MCP_AUTH_TOKEN` phục vụ bearer token và trả `404` cho mọi route OAuth, kể cả các tài liệu discovery. OAuth bật khi có một client được cấu hình (`ZALO_MCP_OAUTH_CLIENT_SECRET`, `oauth.redirectUris`, hoặc một mục `oauth.clients[]`) hoặc khi bật đăng ký động.

**Trước lần kết nối đầu tiên**

1. Địa chỉ công khai: `ZALO_MCP_PUBLIC_URL=https://zalo.example.com`. Đó là issuer, và endpoint MCP là `<publicUrl>/mcp`. Base path cũng được (`https://zalo.example.com/a/<ownId>`): server trả lời cả các URL discovery chèn đường dẫn (`/.well-known/oauth-authorization-server/a/<ownId>`), và Caddyfile nhiều tài khoản (`fleet generate --domain`) chuyển chúng từ gốc host vào tài khoản.
2. Một secret của server để ký token: bearer token (`ZALO_MCP_AUTH_TOKEN`), nếu không có thì client secret đầu tiên. Khóa ký được dẫn xuất từ nó theo từng tài khoản, nên token của tài khoản này bị tài khoản khác từ chối. Đổi nó là đăng xuất mọi OAuth client.
3. Mật khẩu xác nhận: `zalo-agent mcp approver set --account <ownId>`. Mỗi lần kết nối mở một trang dùng một lần trên server này trong trình duyệt của người đang kết nối; trang cho biết client nào xin quyền và sẽ quay về đâu, rồi hỏi mật khẩu này (với `approval.secret: "pin"` thì hỏi PIN chat ẩn). Chỉ sau khi bấm **Approve** client mới nhận được code. Chưa đặt bí mật xác nhận thì `/authorize` từ chối và nói rõ lý do.

**Client tĩnh hay đăng ký động**

- **Client tĩnh** (khuyên dùng): bạn chọn id và secret, đưa cả hai cho connector, và liệt kê callback URL của connector. Một client: `ZALO_MCP_OAUTH_CLIENT_ID`, `ZALO_MCP_OAUTH_CLIENT_SECRET`, `ZALO_MCP_OAUTH_REDIRECT_URIS`. Nhiều hơn: `oauth.clients[]` trong `mcp-config.json`, mỗi mục `{clientId, clientSecret, redirectUris}`. Secret chỉ xác thực đúng client của nó tại `/token`: nó không phải bearer token cho `/mcp` (`oauth.secretsAsBearer: true` khôi phục hành vi 3.0.0). Client có `redirectUris` mà không có secret là client công khai.
- **Đăng ký động** (`ZALO_MCP_OAUTH_DYNAMIC_REGISTRATION=true`): connector tự đăng ký tại `/register` (RFC 7591) và nhận một client riêng, công khai trừ khi nó xin secret; secret đó ngẫu nhiên theo từng client và chỉ được lưu dạng hash. Bắt buộc có `redirect_uris`. Tối đa 100 client (client chưa từng dùng bị bỏ sau một ngày khi danh sách đầy) và 10 lần đăng ký mỗi giờ cho mỗi địa chỉ; đăng ký vẫn còn sau khi khởi động lại. Mỗi lần kết nối vẫn cần bạn duyệt.
- Redirect URI so khớp chính xác. Chỉ `https`, hoặc `http` trên `127.0.0.1`, `[::1]` hay `localhost`, nơi mọi port đều khớp (RFC 8252). `javascript:`, scheme tùy chỉnh và `http` ở nơi khác bị từ chối.

**Custom connector của Claude.ai, và Claude Desktop** (Claude Desktop dùng các connector của tài khoản Claude):

1. Trên server: `ZALO_MCP_OAUTH_CLIENT_ID=zalo-connector`, `ZALO_MCP_OAUTH_CLIENT_SECRET=<openssl rand -hex 20>`, `ZALO_MCP_OAUTH_REDIRECT_URIS=https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback`; khởi động lại.
2. Trong Claude: Settings → Connectors → Add custom connector. URL `https://zalo.example.com/mcp`; trong Advanced settings, điền OAuth Client ID và Client Secret ở trên. (Nếu bật đăng ký động thì để trống cả hai.)
3. Connect. Một tab mở trang duyệt của server này: nhập mật khẩu xác nhận, bấm Approve. Claude quay lại cuộc trò chuyện đã kết nối.

**Gemini** (custom MCP connector của Gemini Enterprise, Connected Apps):

1. Trên server, một client cho Gemini với callback mà form thiết lập của nó hiển thị (của Google là `https://vertexaisearch.cloud.google.com/oauth-redirect`), ví dụ trong `oauth.clients[]`: `{"clientId": "gemini", "clientSecret": "<ngẫu nhiên>", "redirectUris": ["https://vertexaisearch.cloud.google.com/oauth-redirect"]}`.
2. Trong form của Gemini: MCP URL `https://zalo.example.com/mcp`, authorization URL `https://zalo.example.com/authorize`, token URL `https://zalo.example.com/token`, client id và secret, scope `mcp:tools` (hoặc `ACCESS_VIEW_MANAGE_MCP_CONTENT` nếu nó yêu cầu scope đó).
3. Authorize: trang duyệt mở ra; nhập mật khẩu xác nhận, bấm Approve.

**Giao thức.** Authorization code với PKCE chỉ `S256` (`plain` và thiếu challenge bị từ chối); gửi lại `redirect_uri` tại `/token`; `iss` trong câu trả lời authorization (RFC 9207); `resource` (RFC 8707) nếu có phải là `<publicUrl>/mcp`. Scope: `mcp:tools`, `offline_access`, `ACCESS_VIEW_MANAGE_MCP_CONTENT`; scope nào cũng cấp toàn bộ tool của tài khoản này, không có scope hẹp hơn. `client_credentials` dành cho client bảo mật tự hành động (một backend). Route: `/.well-known/oauth-protected-resource[/mcp]`, `/.well-known/oauth-authorization-server`, `/authorize`, `/token`, `/register` (khi bật), `/revoke`. Không có OpenID Connect (`/.well-known/openid-configuration` là `404`). `/register`, `/authorize`, `/token` và `/revoke` bị giới hạn tốc độ theo địa chỉ client (`429` kèm `Retry-After`).

**Thời hạn token và thu hồi.** Access token sống 1 giờ (`oauth.accessTokenTtl`) và mang issuer cùng audience, cả hai đều được kiểm tra. Refresh token sống 30 ngày kể từ lần dùng cuối (`oauth.refreshTokenTtl`) và được xoay vòng mỗi lần refresh; một refresh token dùng hai lần sẽ thu hồi toàn bộ kết nối đó, và connector phải được cấp quyền lại. Để kết thúc một kết nối: `POST /revoke` (RFC 7009) kèm token và thông tin xác thực của client; hoặc bỏ client khỏi cấu hình rồi khởi động lại (token của nó ngừng hoạt động ngay); hoặc, khi server đã dừng, xóa `<thư mục tài khoản>/oauth-state.json` (mọi kết nối và đăng ký OAuth). File đó (`0600`) giữ các client đã đăng ký và một bản ghi cho mỗi kết nối, chỉ có hash; authorization code nằm trong bộ nhớ và không còn sau khi khởi động lại.

**Nâng cấp từ 3.0.0.** `--auth` một mình không còn bật OAuth, và client secret OAuth không còn mặc định lấy giá trị của nó: đặt `ZALO_MCP_OAUTH_CLIENT_SECRET` (và các redirect URI của nó) để giữ connector. Đăng ký động mặc định tắt. Client secret không còn là bearer token. Token do 3.0.0 cấp không còn được chấp nhận: mọi connector phải cấp quyền lại, qua trang duyệt.

### 3.5 Backend cho CRM

CRM cần ba thứ từ một tài khoản: **nghe** tin mới, **gửi**, và **bắt kịp** sau thời gian CRM ngừng. Đó là ba cơ chế khác nhau.

**Nghe: đẩy bằng webhook.** Tệp: [`env/crm-backend.env`](config-samples/env/crm-backend.env), [`mcp-config/crm-backend.json`](config-samples/mcp-config/crm-backend.json).

- `mcp start` gửi `{event: "message", accountId, msgId, threadId, threadType, senderId, senderName, text, timestamp, type, attachment, replyTo}` cho mỗi tin qua được `watchThreads`. `listen -w` gửi dạng khác, phong phú hơn (`{accountId, event, msgId, threadId, type, isSelf, uidFrom, dName, msgType, content, …}`) và cả sự kiện bạn bè, nhóm, reaction, đã đọc. Chọn một cách cho mỗi tài khoản.
- Mỗi lần gửi kèm `Authorization: Bearer <secret>` và `X-Zalo-Signature: sha256=<HMAC-SHA256 dạng hex của body gốc>`. Xác minh chữ ký trên **byte gốc**: [`clients/crm-webhook-receiver.mjs`](config-samples/clients/crm-webhook-receiver.mjs) (Node) và [`clients/crm_webhook_receiver.py`](config-samples/clients/crm_webhook_receiver.py) (Python) làm đúng việc đó.
- **Sự kiện trực tiếp đi trước.** Tin được lấy lại sau khi mất kết nối (lượt bắt kịp của self-heal, khôi phục khoảng trống, tin của Zalo Bot được giữ lại khi tài khoản đang mở ở nơi khác) mang `recovered: true` bên cạnh `catchUp: true`, giữ `timestamp` gốc, và chờ trong làn thứ hai của outbox, chỉ được gửi khi không còn sự kiện trực tiếp nào chờ: hàng nghìn tin cũ tồn đọng không bao giờ giữ chân một tin mới. Cả hai làn còn nguyên sau khi khởi động lại; `mcp webhook status` đếm riêng các tin được lấy lại (`pendingRecovered`).
- **Giao nhận bền vững, đúng thứ tự, ít nhất một lần.** Mỗi sự kiện được ghi vào `webhook-outbox.db` trong thư mục tài khoản trước khi gửi, nên bên nhận hỏng, chậm (mỗi POST có 10 giây) hoặc trả khác 2xx chỉ tạo ra tồn đọng chứ không mất tin: bên gửi thử lại với thời gian chờ 1 giây nhân đôi đến 30 giây (không bao giờ lâu hơn, nên hàng tồn bắt đầu được gửi trong vòng nửa phút sau khi bên nhận hoạt động lại), giữ mọi sự kiện phía sau sự kiện đang lỗi để không đảo thứ tự, và tiếp tục sau khi khởi động lại hoặc bị sập. Payload bị bên nhận từ chối vì sai định dạng (400, 413, 422) được chuyển vào **dead-letter**, sự kiện chưa giao quá `ZALO_WEBHOOK_MAX_AGE` (24 giờ) cũng vậy. Theo dõi bằng `zalo-agent mcp webhook status`, xem bằng `mcp webhook list --dead`, đưa trở lại hàng đợi bằng `mcp webhook retry`.
- **Trả 2xx ngay, xử lý sau, và loại trùng theo id tin nhắn.** Ít nhất một lần nghĩa là một tin có thể đến hai lần (sập sau khi bạn trả lời nhưng trước khi bên gửi kịp ghi nhận). Mỗi POST có `X-Zalo-Attempt` và `X-Zalo-Delivery: <đầu>-<cuối>` (số thứ tự trong outbox).
- **Gộp (batch).** Với `ZALO_WEBHOOK_BATCH_SIZE=10`, tối đa mười sự kiện đang chờ đi chung một POST dạng `{"event":"batch","accountId":…,"count":N,"events":[…]}`, chữ ký tính trên toàn bộ body; một sự kiện đơn lẻ vẫn là payload thường. Các bộ nhận mẫu xử lý được cả hai. Bật khi tồn đọng hoặc nhiều tài khoản khiến một POST mỗi tin là quá nhiều.
- **Sự kiện hệ thống** đi qua cùng webhook (chỉ id và số đếm, không bao giờ có tên): `account_state` (trạng thái của tài khoản: `stopped`, `idle`, `connecting`, `connected`, `kicked`, `yielded`, `login_needed`, `signed_out`, `locked`, `client_check_required`, `maintenance`; xem [hiện diện theo nhu cầu](#người-dùng-giới-hạn-luôn-kết-nối-và-hiện-diện-theo-nhu-cầu)), `storage_quota` ([hạn mức](#hạn-mức-dung-lượng-và-thời-gian-lưu-giữ)), `group_gone` ([rời nhóm](#rời-nhóm-groupsonleave)), `conversation_gone` (cuộc trò chuyện bị xóa, nhóm bị giải tán, đã rời hoặc bị xóa khỏi nhóm: `{event, accountId, threadId, threadType, reason, at}`, [cùng mục](#rời-nhóm-groupsonleave)), `own_moved` (khi bật `webhookOwnMoved`: một tin do chính tài khoản gửi đã được lưu hoặc bị thu hồi), `queue_overflow` (Zalo đã bỏ một phần hàng đợi offline: `{event, accountId, fromTs, toTs, queues, direct, groups, pending, command}`; tin nhắn nhóm được đọc lại từ kho cloud của nhóm, khoảng trống 1-1 vẫn chờ xử lý kèm lệnh `sync --from` để khôi phục), `session_expiring` (phiên đăng nhập đã lưu tự hết hạn khoảng 90 ngày sau lần đăng nhập QR và không gì gia hạn nó: `{event, accountId, expiresAt, daysLeft, expired, threshold, command, at}`, gửi một lần cho mỗi mốc vượt qua, còn 14, 7, 3 và 1 ngày, và `threshold: 0` khi đã hết hạn, được nhớ qua các lần khởi động lại; gia hạn bằng một lần đăng nhập QR, `zalo-agent --account <id> login` rồi khởi động lại daemon, hoặc thêm bằng QR qua fleet controller, vẫn giữ device id; khi đã hết hạn thì `account_state` `signed_out` theo sau; khi có `publicUrl`, từ 7 ngày trước khi hết hạn nó mang một liên kết gia hạn dùng một lần, `renewUrl` kèm `renewExpiresAt`, và được gửi lại với mỗi liên kết mới, xem [gia hạn phiên đăng nhập đã lưu](#gia-hạn-phiên-đăng-nhập-đã-lưu-sessionrenew)), `session_renewed` (điện thoại đã gia hạn đăng nhập qua liên kết đó và máy chủ đang dùng nó: `{event, accountId, expiresAt, daysLeft, deviceKept, at}`), `login_notice` (điều chủ tài khoản cần biết về việc đăng nhập trong khi phiên vẫn chạy: `{event, accountId, code, text, at}`; `code` là `CLIENT_CHECK_ENFORCED`: Zalo bật một bước kiểm tra khi đăng nhập mà công cụ này không qua được, `CLIENT_CHECK_CHANGED`: một cài đặt khác của bước kiểm tra đó thay đổi (cả hai kèm `changes`: `[{setting, from, to}]`), `DEVICE_REMOVED`: thiết bị này không còn trong danh sách thiết bị tin cậy của tài khoản, `PRIMARY_DEVICE_CHANGED`: điện thoại của tài khoản đã đổi; không đăng xuất gì) và, với `approval.deliver: "webhook"`, `approval_requested`. Tin nhắn đến khi socket đang tạm nghỉ được gửi ở lần kết nối kế tiếp với `catchUp: true`. Hãy định tuyến theo `event` và bỏ qua sự kiện bạn không biết.

**Nghe: kéo.** `GET /events/wait?timeout=55&since=<cursor>` trả về mọi tin đang chờ trong bộ đệm (`&limit=<n>` giới hạn số tin), hoặc `{"status":"timeout"}`, kèm cursor để tiếp tục. Phản hồi có `messages` (đúng thứ tự), `count`, `hasMore` và `cursor` là của tin **cuối**, nên `since=<cursor>` tiếp tục đúng chỗ lô vừa kết thúc; `message` là tin đầu. **Thay đổi không tương thích ở 3.0.0:** trước đây mặc định là một tin mỗi lần gọi; client chỉ đọc `message` rồi đi tiếp từ `cursor` giờ sẽ bỏ sót phần còn lại của lô: hãy đọc `messages`, hoặc gửi `limit=1`. Khi có `limit`, để xả một đống tồn, gọi lại ngay khi `hasMore` còn true; `settle=200` (ms, tối đa 5000) chờ thêm chừng đó sau tin đầu tiên để một đợt tin đến dồn vào một phản hồi. `limit` và `settleMs` cũng có ở tool `zalo_wait_for_message` và ở `mcp wait --limit --settle`. Bộ đệm phía sau giữ tối đa `limits.bufferMaxSize` tin cho mỗi thread trong `limits.bufferMaxAge` (mẫu CRM nâng cả hai lên 2.000 và 6 giờ). Quá mức đó, đọc cache bằng `zalo_get_history` / `zalo_get_messages`.

**Gửi.** Một lời gọi JSON-RPC tới `POST /mcp`: [`clients/crm-send-message.sh`](config-samples/clients/crm-send-message.sh). Gửi `Accept: application/json, text/event-stream` (thiếu một trong hai, máy chủ trả 406); phản hồi là một dòng SSE `data:`, và gửi thành công trả về `{"success":true,"msgId":…,"cliMsgId":…,"threadType":…}`. `threadId` là id người dùng cho tin nhắn riêng hoặc id nhóm cho nhóm. Mỗi request `/mcp` dựng một máy chủ mới với đủ 39 tool, tốn vài mili giây CPU: ổn cho CRM, và là lý do một tài khoản chạm trần khoảng 60–170 request/giây (xem [`docs/deployment.vi.md`](deployment.vi.md) §1.4).

**Bắt kịp.** Sau thời gian ngừng, hỏi những gì đã lỡ: `zalo_get_history` theo từng thread, hoặc `zalo-agent sync --from <date>` (có thể yêu cầu chủ tài khoản xác nhận trên điện thoại).

**Trò chuyện ẩn và trang nhập bảo mật.** Các cuộc trò chuyện ẩn của tài khoản bị bỏ khỏi mọi thứ CRM đọc (`hiddenChats: "exclude"`); `contentless` gửi sự kiện webhook `{event: "message", hidden: true, accountId}` không có thread id hay nội dung, như chấm chưa đọc mà Zalo hiện. Mọi thứ một người phải gõ hoặc duyệt (mã PIN trò chuyện ẩn, một lần duyệt của `confirmMode: "human"`) là một trang dùng một lần trên chính port của server, `/zalo/secure/<token>`: kết quả của tool có `secureUrl`, `ticketExpiresAt` (5 phút) và `retryWith.ticket`; CRM hiện link cho chủ tài khoản và gọi lại với `ticket` khi họ làm xong. Cho `/zalo/secure/` đi qua cùng proxy với `/mcp` và đặt `publicUrl` là địa chỉ công khai của nó (link không bao giờ được dựng từ header `Host` của request). Trang không cần bearer token (token của nó là chìa khóa), gửi `Cache-Control: no-store`, không tải gì từ nơi khác, và token bị che trong log request. Xem [`docs/deployment.vi.md`](deployment.vi.md) §5.5.

**Duyệt ngay trong giao diện của CRM.** Với `approval.deliver: "webhook"` link không bao giờ đi qua agent: server POST `{event: "approval_requested", accountId, kind, action, wouldDo, target, secureUrl, expiresAt, approverSecret}` tới webhook (xếp hàng và ký như sự kiện tin nhắn), CRM hiện `wouldDo` và link cho một người, còn kết quả của tool chỉ có `{confirmationRequired hoặc pinRequired: true, approvalPending: true, ticket, ticketExpiresAt, deliveredTo: "webhook"}`. CRM gọi lại với `ticket` đó khi người kia làm xong; ticket không phải token của trang, nên không gì trong kết quả mở được trang. Khi link buộc phải đi qua agent, hãy đặt mật khẩu xác nhận (`zalo-agent mcp approver set`) hoặc `approval.secret: "pin"`, để trang hỏi điều chỉ người đó biết.

### 3.6 Nhiều tài khoản

Một tài khoản là một tiến trình, một WebSocket, một tệp SQLite và một port: không có chế độ nhiều tài khoản trong một tiến trình. Chạy **một instance systemd cho mỗi tài khoản** với tệp env riêng:

- [`systemd/zalo-mcp@.service`](config-samples/systemd/zalo-mcp@.service): tên instance chính là id tài khoản; token và port lấy từ `/etc/zalo-mcp/accounts/<id>.env`, nên không có gì bí mật trên dòng lệnh. Các instance giãn thời điểm khởi động ngay trong daemon (`ZALO_START_JITTER=30` trong `common.env`: mỗi lần khởi động đều đăng nhập và nạp danh sách của tài khoản; cả đàn khởi động cùng lúc là thời điểm nặng nhất) và mỗi instance bị giới hạn 600 MB (instance nhàn rỗi khoảng 100 MB). `ReadWritePaths` duy nhất của nó là thư mục cấu hình của user dịch vụ; passphrase của bộ cung cấp khóa đến từ drop-in [`systemd/credentials.conf`](config-samples/systemd/credentials.conf) (`LoadCredentialEncrypted=`).
- [`systemd/common.env`](config-samples/systemd/common.env) cho phần chung của các unit (chỉ các unit đọc: không đặt đường dẫn ở đây), [`env/account.env`](config-samples/env/account.env) cho từng tài khoản (token, port và `ZALO_MCP_PUBLIC_URL`), và [`systemd/home.env`](config-samples/systemd/home.env), tức `~/.zalo-agent-cli/.env` của user dịch vụ: mọi lệnh đều đọc nó, nên các đường dẫn của máy (`ZALO_DATA_DIR`, `ZALO_MEDIA_DIR`) đặt ở đây và lệnh CLI chạy tay mở đúng các file mà unit dùng.
- [`systemd/za`](config-samples/systemd/za): chạy CLI dưới user dịch vụ, cùng home, `common.env` và credential như các unit; [`systemd/zalo-fleet-check.*`](config-samples/systemd/zalo-fleet-check.service) (`fleet status --check` mỗi 5 phút) và [`systemd/zalo-backup.*`](config-samples/systemd/zalo-backup.service) (`db backup` mỗi đêm); [`systemd/zalo-policy-audit.logrotate`](config-samples/systemd/zalo-policy-audit.logrotate).
- [`systemd/zalo-mcp-purge.service`](config-samples/systemd/zalo-mcp-purge.service) và [`systemd/zalo-mcp-purge.timer`](config-samples/systemd/zalo-mcp-purge.timer): chạy `fleet purge --yes` mỗi giờ, để tài khoản có daemon đang dừng vẫn được xóa theo hạn mức và thời gian lưu giữ (dưới `daemon.lock` của nó), và daemon có lịch riêng bị trễ được yêu cầu chạy ngay.
- **`zalo-agent fleet generate --out <dir>`** ghi toàn bộ những thứ trên cho các tài khoản được nêu tên, hoặc mọi tài khoản đã đăng ký (unit, timer, file env với token tự sinh cho từng tài khoản, `storage.json`, drop-in, `za`, bảng port, và với `--domain` thì Caddyfile và URL công khai của từng tài khoản), rồi in các bước cài đặt; `fleet status` cho xem mọi daemon trong một bảng, `fleet start` / `restart` khởi động theo từng lô được xáo trộn, và `fleet restart --unhealthy` chỉ khởi động lại những cái đang chết (xem [`docs/deployment.vi.md`](deployment.vi.md) §4.8).
- **`zalo-agent fleet serve`** là fleet controller cho CRM hoặc console: một admin API cho mỗi máy (`/zalo/admin/accounts`: liệt kê, kèm `name` và `phone` Zalo của chính tài khoản như daemon đọc lần gần nhất, khởi động, dừng, khởi động lại, presence wake/park/resume, đăng xuất và gỡ tài khoản có xác nhận, thêm tài khoản mới bằng QR, tác vụ tài khoản (`/zalo/admin/accounts/<ownId>/jobs`: đồng bộ, tải media, dọn dữ liệu, lấy khóa zCloud, chạy bằng chính CLI này; đồng bộ nhận `force` và `stages`, tải media nhận `retryDead`, `allHistory` và `fromZcloud` (3.17.0): [fleet.md](../skills/zalo-cli/references/fleet.md)), luồng SSE `account_state` ở `GET /zalo/admin/events`), chỉ nhận thông tin xác thực admin, trên `ZALO_FLEET_CONTROLLER_PORT` (mặc định 3899), cùng `ZALO_FLEET_SUPERVISOR`, `ZALO_FLEET_DOMAIN`, `ZALO_FLEET_ACCOUNTS_DIR`, `ZALO_FLEET_QR_FLOWS`, `ZALO_FLEET_JOBS` và `ZALO_FLEET_WEBHOOK[_SECRET]` ở bảng trên; unit mẫu [`systemd/zalo-fleet-controller.service`](config-samples/systemd/zalo-fleet-controller.service). Với hiện diện theo nhu cầu, `ZALO_CONNECT_SLOTS` (mẫu đặt 16) giữ cho nhiều tài khoản không thức cùng lúc.
- Một kế hoạch port, ví dụ `3900 + n`, ghi trong một bảng (`fleet ports` giữ bảng đó giúp bạn). Sau một tên miền: [`proxy/Caddyfile.multi-account`](config-samples/proxy/Caddyfile.multi-account) định tuyến `/a/<ownId>/…` tới đúng port; dùng bearer token, mỗi tài khoản một token.
- Cho mỗi tài khoản **proxy riêng** khi đăng nhập (`zalo-agent login --proxy …`) và dấu vân tay thiết bị riêng (tự động): hàng trăm tài khoản từ một địa chỉ là điều khiến tài khoản bị khóa.
- Cài đặt chung trong `mcp-config.json`, khác biệt theo tài khoản trong khối `accounts` của nó ([`mcp-config/multi-account.json`](config-samples/mcp-config/multi-account.json)).
- Đọc §1.4 và §3 của [`docs/deployment.vi.md`](deployment.vi.md) trước khi vượt quá vài chục tài khoản.
- Bộ file đầy đủ theo từng trường hợp sử dụng (desktop, LAN, VPS, CRM, SaaS), mỗi bộ có README: [`config-samples/use-cases/`](config-samples/use-cases/).

---

## 4. Danh sách kiểm tra trước khi mở một port

| Kiểm tra | Lý do |
|---|---|
| đã đặt token (`ZALO_MCP_AUTH_TOKEN`), 32+ byte ngẫu nhiên | không có token, máy chủ chỉ phục vụ chính máy của nó (nơi khác nhận `403`), và mọi chương trình trên máy đều dùng được tài khoản |
| token nằm trong tệp env quyền `0600`, không nằm trong cờ | cờ hiện trong `ps` và `/proc/<pid>/cmdline`; dòng log của daemon có che, `ps` thì không |
| `ZALO_MCP_HOST` là `127.0.0.1` sau proxy, hoặc một địa chỉ LAN cụ thể | `0.0.0.0` nghe trên mọi giao diện, kể cả giao diện công khai |
| TLS kết thúc tại proxy, hoặc đã đặt `--cert`/`--key` | bearer token qua HTTP thường đọc được trên đường truyền |
| proxy không ghi `Authorization` và không đệm `/events/wait` | token lọt vào log; long-poll bị cắt theo timeout của proxy |
| `GET /health` và `GET /ready` là hai route duy nhất không cần xác thực | chúng chỉ cho biết tiến trình có trả lời không và có phục vụ được tài khoản không (`/ready` trả 200 khi socket đang kết nối hoặc tạm nghỉ, 503 khi mất kết nối, đã nhường hoặc đã bị đăng xuất), không nói gì về bản thân tài khoản. `/status` và `/metrics` nằm sau token: đừng công bố chúng qua proxy |
| mỗi tài khoản một tiến trình, không bao giờ hai cho cùng tài khoản, và không đăng nhập trên trình duyệt cho tài khoản mà máy chủ đang giữ | phiên thứ hai của cùng lần đăng nhập đóng phiên thứ nhất (mã 3000); đăng nhập Zalo trên trình duyệt bằng QR thu hồi lần đăng nhập của máy chủ (`signed_out`). Điện thoại và ứng dụng Zalo trên máy tính thì không sao |

## 5. Kiểm tra một mô hình đã chạy đúng

```bash
# lên rồi, và token được thực thi (mong đợi 200, 401, 401):
curl -s -o /dev/null -w '%{http_code}\n' http://HOST:PORT/health
# tài khoản phục vụ được (200 khi kết nối hoặc tạm nghỉ; 503 khi mất kết nối, đã nhường hoặc bị đăng xuất), chi tiết nằm sau token:
curl -s -o /dev/null -w '%{http_code}\n' http://HOST:PORT/ready
curl -s -H "Authorization: Bearer $TOKEN" http://HOST:PORT/status | head -c 400
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://HOST:PORT/mcp
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://HOST:PORT/mcp -H 'Authorization: Bearer wrong'

# các tool được phục vụ (mong đợi 39 tên):
curl -s http://HOST:PORT/mcp -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | grep -o '"name":"zalo_[a-z_]*"' | wc -l

# daemon, log và socket của nó:
zalo-agent mcp start --account 1000000000000000001 --status
tail -f ~/.zalo-agent-cli/accounts/1000000000000000001/daemon.log   # khi chạy với -d
```

## Ghi chú

- Biểu mẫu custom connector của Claude từng cắt ngắn client secret dài 64 ký tự (khi đó yêu cầu token thất bại với `invalid_client`): hãy giữ `ZALO_MCP_OAUTH_CLIENT_SECRET` từ 40 ký tự trở xuống, ví dụ `openssl rand -hex 20`.
