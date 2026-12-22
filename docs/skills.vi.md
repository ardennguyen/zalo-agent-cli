# Agent Skill cho các AI client

[English](skills.md)

Gói kèm theo các [Agent Skill](https://agentskills.io) nhỏ trong `skills/`: mỗi việc một thư mục, mỗi thư mục một `SKILL.md` mà AI client nạp khi gặp việc đó, viết cho các MCP tool `zalo_*`. Client chỉ đọc trước tên và mô tả của từng skill, phần còn lại khi cần, nên mô tả của tool được giữ ngắn và hướng dẫn chỉ tốn ngữ cảnh khi được dùng.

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
| `zalo-cli` | dùng CLI `zalo-agent` trong shell (cũng là skill cho OpenClaw / ClawHub) |

## Cài đặt

Các skill có trong gói npm (`node_modules/@ardennguyen/zalo-agent-cli/skills/`) và trong repo này. Wrapper chép giúp bạn:

```bash
zalo-mcp init --skills claude                 # <dự án>/.claude/skills  (Claude Code)
zalo-mcp init --skills agents                 # <dự án>/.agents/skills  (Codex, Antigravity)
zalo-mcp init --skills both --scope user      # ~/.claude/skills và ~/.agents/skills
zalo-mcp init --skills agents --only zalo-messaging,zalo-guarded-actions
```

`--dir <đường dẫn>` chỉ thư mục dự án (mặc định: thư mục hiện tại). Chạy lại sẽ thay bản chép bằng bản của engine đang cài; một thư mục cùng tên mà không phải skill đó được giữ nguyên trừ khi có `--force`.

Chép tay các thư mục cần dùng:

| Client | Dự án | Người dùng |
|---|---|---|
| Claude Code | `.claude/skills/<tên>/` | `~/.claude/skills/<tên>/` |
| Codex | `.agents/skills/<tên>/` | `~/.agents/skills/<tên>/` |
| Antigravity | `.agents/skills/<tên>/` | `~/.gemini/config/skills/<tên>/` hoặc `~/.agents/skills/<tên>/` |
| OpenClaw | thư mục skill của nó: `zalo-cli` (đăng trên ClawHub) | |

Antigravity dùng chung một ngân sách 20.000 token cho skill, subagent, workflow và MCP tool, và bỏ mục lớn nhất trước: chỉ cài các skill agent của nó cần (`--only`).

## Qua MCP

Đặc tả MCP ngày 2026-07-28 cho phép server tự cung cấp skill (extension skills), và Claude nạp chúng khi cần. Engine này hiện phục vụ giao thức 2025-11-25, nên hãy cài skill lên đĩa; khi engine phục vụ giao thức mới, nó sẽ cung cấp chính thư mục `skills/` qua MCP cho client nào yêu cầu. Claude Code chạy không giao diện (`claude -p`) không nạp skill qua MCP trong mọi trường hợp: ở đó hãy giữ skill trên đĩa.

## Tài liệu tham chiếu CLI không phải là skill

`skill/` (skill duy nhất trước đây) là tài liệu tham chiếu của CLI: [`skill/README.md`](../skill/README.md) là hướng dẫn CLI và [`skill/references/command-reference.md`](../skill/references/command-reference.md) là tham chiếu lệnh đầy đủ. Chúng quá lớn để nạp vào ngữ cảnh của AI client và không còn được cài như một skill; skill `zalo-cli` dẫn tới chúng.

## Viết hoặc sửa một skill

- `name` trong frontmatter là tên thư mục (chữ thường, chữ số, dấu gạch ngang, bắt đầu bằng `zalo-`); `description` nói skill làm gì và khi nào dùng ("Use it when …"), tối đa 1.024 ký tự.
- Giữ `SKILL.md` khoảng 8 KB (test cho phép 10 KB) và cả skill dưới 32 KB; danh sách dài để trong `references/*.md`, dẫn từ `SKILL.md`.
- Viết cho các MCP tool, đúng tên của chúng; `tests/unit/skills.test.js` báo lỗi khi có tool mà server không đăng ký, tool không skill nào dạy, hoặc có id, số điện thoại, email, token hay máy chủ nội bộ.
