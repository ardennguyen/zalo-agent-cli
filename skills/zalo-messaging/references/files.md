# Files to and from a Zalo MCP server

A path in a tool input is a path on the machine the server runs on. The server reads it only for a caller on that machine (a stdio client, or an HTTP client on loopback) or inside the roots the deployment allows. Everyone else sends the file itself, in one of three forms, wherever a tool takes a file (`files`, `voice`, `video.source`, `video.thumbnail`, `file` of `zalo_group`/`zalo_profile` `avatar` and `zalo_catalog` `upload_photo`, `fileArgs` of `zalo_official`):

| Form | When |
|---|---|
| `{data: <base64>, name, mimeType?}` | small files; all `data` of one call together up to 10 MB by default; a `data:` URL works too |
| `{url, name?}` | a file on the public web; the server downloads it (public addresses only, no web pages) |
| `{fileId}` | a file already in the account's upload store |

`name` keeps its extension (`photo.jpg`): Zalo decides by it how to show the file.

## The upload store (`zalo_file`)

- `upload_begin` `{name, mimeType?, size?}`: a one-time `uploadUrl` (15 minutes) and the `fileId` the file will have. PUT (or POST) the raw bytes to it, no token needed: `curl -T report.pdf "<uploadUrl>"`. Use it for large files, up to the account's Zalo file limit.
- `upload` `{data, name}` or `{url}`: store a file now, so several sends can use it.
- `info` `{fileId}`: name, size and expiry, or whether the upload link is still waiting; `consumed` with the `msgId` once a send used it.
- `list`, `delete`.

A file is removed once a send used it and the message is recorded. A file whose send failed is kept for a retry with the same `fileId`; an unused one is kept for a day.

## Received media

`zalo_view_media` `{msgId, deliver?}` returns a received photo, sticker, voice message, video or file, downloading it first when needed:

- `inline`: the picture or voice itself as MCP image or audio content (up to about 5 MB);
- `link`: a `url` on the server that works for 10 minutes (it may need the server's Authorization);
- `tempfile`: a private decrypted copy on the server's machine (`path`, deleted at `expiresAt`), only for a client on that machine.

By default pictures and voice come inline, videos and files as a link. The deployment can forbid a mode (`notes` in the reply says when the delivery differs from the one asked for).
