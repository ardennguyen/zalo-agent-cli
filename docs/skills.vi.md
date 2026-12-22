# Agent Skill cho các AI client

[English](skills.md)

Gói kèm theo các [Agent Skill](https://agentskills.io) nhỏ trong `skills/`: mỗi việc một thư mục, mỗi thư mục một `SKILL.md` mà AI client nạp khi gặp việc đó, và các `references/*.md` chỉ được đọc khi cần. Tám skill viết cho các MCP tool `zalo_*`; `zalo-cli` dành cho agent chạy CLI trong shell. Client chỉ đọc trước tên và mô tả của từng skill, phần còn lại khi cần, nên mô tả của tool được giữ ngắn và hướng dẫn chỉ tốn ngữ cảnh khi được dùng.

| Skill | Dùng cho |
|---|---|
| `zalo-messaging` | đọc tin mới, trả lời, trích dẫn, nhắc tên, thả cảm xúc, tệp, tin thoại, video, thẻ, VietQR |
| `zalo-history-search` | tìm cuộc trò chuyện và người, lịch sử, tìm theo nội dung, kiểm tra độ phủ trước khi nói "không có tin" |
| `zalo-sync-media` | các stage và job của `zalo_sync`, media đã nhận, chỉ mục và dọn dẹp zCloud |
| `zalo-groups-friends` | nhóm, bạn bè, trạng thái cuộc trò chuyện, nhãn, bình chọn, ghi chú, ghim, nhắc hẹn |
| `zalo-guarded-actions` | `dryRun` / `confirm` / `ticket`, link duyệt, `zalo_read` và `zalo_write` |
| `zalo-routing-agents` | nhiều agent trên một tài khoản: `zalo_inbox`, mức quyền của lời gọi và `forMsgId`, dấu, quy tắc, chuyển tin |
| `zalo-official` | các API chính thức qua `zalo_official`: OA, ZBS, Social API, Zalo Bot |
| `zalo-account-settings` | hồ sơ của tài khoản, trả lời tự động, tin nhắn nhanh, danh mục sản phẩm, tài khoản ngân hàng |
| `zalo-cli` | dùng CLI `zalo-agent` trong shell, kèm tham chiếu lệnh đầy đủ trong `references/` (cũng là skill cho OpenClaw / ClawHub). Không dành cho client MCP: không được đưa qua MCP, chỉ cài khi có `--cli` |

## Cài đặt

Các skill có trong gói npm (`node_modules/@ardennguyen/zalo-agent-cli/skills/`) và trong repo này. Wrapper chép giúp bạn:

```bash
zalo-mcp init --skills claude                 # <dự án>/.claude/skills  (Claude Code)
zalo-mcp init --skills agents                 # <dự án>/.agents/skills  (Codex, Antigravity)
zalo-mcp init --skills both --scope user      # ~/.claude/skills và ~/.agents/skills
zalo-mcp init --skills agents --only zalo-messaging,zalo-guarded-actions
zalo-mcp init --skills agents --cli           # thêm zalo-cli, cho agent trong shell
```

`init --skills` cài tám skill MCP; `zalo-cli` chỉ khi có `--cli` hoặc được ghi tên trong `--only`. `--dir <đường dẫn>` chỉ thư mục dự án (mặc định: thư mục hiện tại). Chạy lại sẽ thay bản chép bằng bản của engine đang cài; một thư mục cùng tên mà không phải skill đó được giữ nguyên trừ khi có `--force`.

Chép tay các thư mục cần dùng:

| Client | Dự án | Người dùng |
|---|---|---|
| Claude Code | `.claude/skills/<tên>/` | `~/.claude/skills/<tên>/` |
| Codex | `.agents/skills/<tên>/` | `~/.agents/skills/<tên>/` |
| Antigravity | `.agents/skills/<tên>/` | `~/.gemini/config/skills/<tên>/` hoặc `~/.agents/skills/<tên>/` |
| OpenClaw | thư mục skill của nó: `zalo-cli` (đăng trên ClawHub với tên `zalo-agent`, từ `skills/zalo-cli`) | |

Antigravity dùng chung một ngân sách 20.000 token cho skill, subagent, workflow và MCP tool, và bỏ mục lớn nhất trước: chỉ cài các skill agent của nó cần (`--only`).

## Qua MCP

Đặc tả MCP ngày 2026-07-28 cho phép server tự cung cấp skill (extension skills), và client hỗ trợ nó nạp chúng khi cần. Server cung cấp tám skill MCP theo cách này (`skills/list`); nó không bao giờ cung cấp `zalo-cli`, vì client MCP đã có các lệnh đó dưới dạng tool `zalo_*`. Skill nào có `metadata` trong frontmatter ghi `"mcp": "false"` đều không được đưa qua MCP như vậy, và `zalo-mcp init` chỉ cài nó khi được yêu cầu. Client không có extension này, và Claude Code chạy không giao diện (`claude -p`), cần skill nằm trên đĩa.

## Tham chiếu lệnh

Tham chiếu CLI đầy đủ là [`references/`](../skills/zalo-cli/references/commands.md) của skill `zalo-cli`: mỗi nhóm lệnh một file độc lập (`msg.md`, `group.md`, `sync.md`, `fleet.md`, `official.md`, …) và file mục lục `commands.md`, nên agent chỉ đọc nhóm nó cần. Đây là nguồn chuẩn cho bề mặt lệnh. Hướng dẫn CLI theo việc, cho người đọc, là [cli-guide.md](cli-guide.md) (tiếng Anh).

## Viết hoặc sửa một skill

- `name` trong frontmatter là tên thư mục (chữ thường, chữ số, dấu gạch ngang, bắt đầu bằng `zalo-`); `description` nói skill làm gì và khi nào dùng ("Use it when …"), tối đa 1.024 ký tự.
- Giữ `SKILL.md` khoảng 8 KB (test cho phép 10 KB); danh sách dài để trong `references/*.md` (mỗi file tối đa 64 KB), file nào cũng được dẫn từ `SKILL.md`. Một skill MCP dưới 32 KB tính cả thư mục.
- Skill chỉ chứa hướng dẫn cho AI agent; hướng dẫn cho người đọc thuộc về `docs/`.
- Viết cho các MCP tool, đúng tên của chúng; `tests/unit/skills.test.js` báo lỗi khi có tool mà server không đăng ký, tool không skill nào dạy, hoặc có id, số điện thoại, email, token hay máy chủ nội bộ.
