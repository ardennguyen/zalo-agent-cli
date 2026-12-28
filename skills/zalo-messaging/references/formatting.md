# Text formatting

What `zalo_send_message` makes of a `text` (`format: "markdown"`, the default), and what a styled message looks like when you read it.

## What to write

| Write | Zalo shows | Code in `styles` |
|---|---|---|
| `**x**` or `__x__` | bold | `b` |
| `*x*` or `_x_` | italic | `i` |
| `~~x~~` | struck through | `s` |
| `{underline}x{/underline}` | underlined | `u` |
| `{red}x{/red}` | red | `c_db342e` |
| `{orange}x{/orange}` | orange | `c_f27806` |
| `{yellow}x{/yellow}` | yellow | `c_f7b503` |
| `{green}x{/green}` | green | `c_15a85f` |
| `{small}x{/small}`, `{big}x{/big}`, `{huge}x{/huge}` | small, large, very large | `f_13`, `f_18`, `f_20` |
| `# x` and `## x` | a large bold line | `f_18` and `b` |
| `### x` and deeper | a bold line | `b` |
| `- x` | a bullet; two more spaces in front for each level, three levels under the first | `lst_1`, with `ind_10` to `ind_30` |
| `1. x`, `2. x`, `3. x` on lines right under each other | Zalo's own numbered list, lists inside it included | `lst_2` |
| `> x` | an indented line, one level for each `>` | `ind_10` to `ind_50` |
| `` `x` `` and code blocks | the words as typed, without the marks | none |
| `[text](url)` | `text (url)`, which Zalo makes a link | none |
| `\*`, `\{`, `\-`, `\#`, `\\` | the character itself | none |

- Tags can hold each other, Markdown and several lines. Of two colors (or sizes) the inner one shows. A tag nobody closed stays as typed. `{red:x}` is the older form and still works.
- Any other number stays as typed: a list that does not start at 1, skips one or has an empty line inside, `1)`, the numbers of a caption, and those of a text too long for one message.
- No tables: Zalo shows them as typed.
- One message holds 3,000 bytes of text and styles; a longer text goes out as several (`parts`). A Zalo Bot's holds 2,000 characters.
- A caption has no styles: a styled one goes out first, as its own message. The names of notes, polls and reminders, and quick messages, are plain too.

## Reading

`text` has no bullets, numbers or colors. A styled message also has `styles` (`[{start, len, st}]`, UTF-16 offsets) and `markdown`: the same words written as above. Read `markdown`; to send the message on as it was, send that, or `text` with its `styles`.

## Examples

A short report:

```
**Đơn hôm nay**
- Đã giao: 12
- {red}Trễ: 2{/red}
```

Steps:

```
1. Mở cài đặt
  - trên điện thoại: tab Cá nhân
2. Chọn **Sao lưu**
```

A notice:

```
# {green}Đã xong{/green}
Bản cập nhật chạy từ 9:00.
> {small}Ai gặp lỗi thì trả lời tin này.{/small}
```
