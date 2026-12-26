# Catalog / zBusiness — `catalog` (11 commands)

Part of the [zalo-agent command reference](commands.md). Global flags, exit codes, the confirmation guard and ids per account: [global.md](global.md).

Requires a Zalo Shop / zBusiness account.

| Command | Description |
|---------|-------------|
| `list [-l, --limit <n>] [-p, --page <n>]` | List your catalogs: every page (while Zalo says `has_more`, each catalog once) unless `-l` or `-p` asks for one page (20 a page, page 0, by default). |
| `create <name>` | Create a new catalog; its name takes at most 36 characters. |
| `rename <catalogId> <name>` | Rename a catalog; its cover is kept. |
| `delete <catalogId>` | Delete a catalog. |
| `products <catalogId> [-l, --limit <n>] [-p, --page <n>]` | List products in a catalog: every page (while Zalo says `has_more`, each later page asked from the first product of the page before) unless `-l` or `-p` asks for one page (100 a page, page 0, by default). |
| `product <productId>` | One product by its id (`prodcatalog/product/view`). Needs a zBusiness catalog with a product (see Known limits). |
| `add-product <catalogId> <name> <price> <description> [--photos <urls...>]` | Add a product (up to 5 photo URLs — upload first with `upload-photo`). At most 120 characters for the name, 12 digits for the price and 3,000 characters for the description, or the numbers Zalo gives the account. |
| `update-product <catalogId> <productId> [name] [price] [description] [--name <text>] [--price <text>] [--description <text>] [--photos <urls...>] [--no-photos]` | Change a product. It is read first and what is not given is kept: photos, creation time and the other fields. The options change one field alone; `--photos` replaces the photos, `--no-photos` takes them away. |
| `delete-product <catalogId> <productIds...>` | Delete one or more products. |
| `upload-photo [filePath] [--url <url>] [--file-id <fileId>]` | Upload a product photo (a path, `--url` or `--file-id`), returns a URL for use with `--photos`. |
| `register <on\|off>` | Turn the Zalo Shop catalog feature on or off for this account. |
