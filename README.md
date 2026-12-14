# Conf Export Ext

Chrome extension that exports a Confluence page or an entire Confluence space to Markdown files, packaged as `.zip` downloads.

## Features

- Converts Confluence HTML pages to Markdown (via Turndown)
- Starts every Markdown file with YAML frontmatter: `title`, `url`, `page_id`, `space_key`, `space_name`, `ancestors`, `created_by`, `created`, `updated_by`, `updated`, `version`, `tags` (Confluence labels) and `exported` (same value in all files of one export). Keys without a value are omitted. Names of page authors are therefore part of every export
- Continues when a page cannot be loaded: its file holds a note saying that the export failed or is incomplete and the popup reports the number of failed pages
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
npm run test:e2e     # Playwright E2E tests (headless Chromium)
npx playwright test --headed   # E2E tests with a visible browser window
npm run icons        # render icons/src/*.svg to icons/icon{16,32,48,128}.png
```

The extension icon is drawn in `icons/src/`: `icon.svg` for 32, 48 and 128px, `icon-16.svg` as a simplified version for the 16px toolbar size. After editing them, run `npm run icons` and commit the PNGs.

No build step required — plain `.js` files are loaded directly by the extension.

## Author

Christian Baumann — [mail@christianbaumann.dev](mailto:mail@christianbaumann.dev) — [www.christianbaumann.dev](https://www.christianbaumann.dev)
