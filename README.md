# Conf Export Ext

Chrome extension that exports a Confluence page or an entire Confluence space to Markdown files, packaged as `.zip` downloads.

## Features

- Converts Confluence HTML pages to Markdown (via Turndown)
- Preserves the page hierarchy as a nested folder structure
- Downloads images and attachments into per-page subdirectories
- Rewrites internal Confluence links to relative Markdown paths
- Replaces Confluence emoticons and Twitter emojis with Unicode
- Exports comments with their replies: page comments go into a `## Comments` section, inline comments become Markdown footnotes (`[^c1]`) at the highlighted text; resolved comments are marked
- Automatically chunks large spaces into multiple zip files (50 pages each)
- Exports the current page alone, with the same folder structure as a space export; links to other pages keep their original Confluence hrefs (not rewritten to local files)

## Usage

1. Navigate to any page in the Confluence space you want to export.
2. Click the extension icon. The popup shows the detected space and page; on tabs that are not a Confluence space page, export is disabled.
3. Click **Export this page** (only on a page, including the space overview; disabled on blog posts) or **Export whole space**.
4. The download starts automatically:
   - Page: `<SpaceName>-<PageTitle>.zip`, containing `<Ancestor>/…/<PageTitle>.md` and the page's images and attachments.
   - Space: `<SpaceName>.zip` (or `<SpaceName>-1.zip`, `-2.zip`, etc.).

## Installation

1. Clone this repository.
2. Open `chrome://extensions` and enable **Developer mode**.
3. Click **Load unpacked** and select the repository folder.

## Development

```bash
npm install          # install dev tooling (ESLint, Playwright)
npm test             # lint + unit tests
npm run test:e2e     # Playwright E2E tests
```

No build step required — plain `.js` files are loaded directly by the extension.

## Author

Christian Baumann — [mail@christianbaumann.dev](mailto:mail@christianbaumann.dev) — [www.christianbaumann.dev](https://www.christianbaumann.dev)
