# Upload store — `file` (4 commands)

Part of the [zalo-agent command reference](commands.md). Global flags, exit codes, the confirmation guard and ids per account: [global.md](global.md).

The account's upload store (`accounts/<ownId>/uploads/`): files kept under an unguessable `fileId` (`f_` + 24 characters) until a send uses them, each at most `uploads.maxBytes`: by default the largest file Zalo lets this account send, read from the session's settings (the share-file limit, bounded by the zCloud upload limit: 1 GB on current settings, free and paid plans alike through this engine's chat upload; zBusiness packages set no file limit), never above it. The store holds `uploads.quota` (two such files) at once. **A file a send used is removed as soon as the message is recorded** (the listener stored the echo and the media store has its file; after `uploads.recordWait`, 10 min, at the latest); a failed send keeps it for a retry; an unused one goes after `uploads.ttl` (24 h). `info` then says `consumed` and names the msgId. It is how a caller on another machine hands an MCP server a file (`zalo_file`, `POST /zalo/files`); the CLI's `--file-id` flags read the same store and consume the same way.

| Command | Description |
|---------|-------------|
| `put [path] [--url <url>] [--name <name>]` | Store a file (a path, or `--url`: downloaded here, public addresses only) and print its `fileId`. |
| `list` | The stored files (newest first) and the space they use against the quota. |
| `info <fileId>` | A stored file's name, size, type and expiry. |
| `delete <fileId>` | Delete a stored file. |
