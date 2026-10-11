# Project: Conf Export Ext

## Stack
- **Language:** Vanilla JavaScript (no frameworks)
- **Bundling:** JSZip — used to package exported files into a `.zip` download
- **Markdown conversion:** Turndown — converts HTML to Markdown
- **API:** Confluence REST API — source of page content and metadata

## Conventions
- No build step, no transpilation. Plain `.js` files loaded directly by the extension.
- Runtime dependencies (JSZip, Turndown, …) are vendored in `vendor/` and loaded via `importScripts()` — not via npm.
- Dev tooling (ESLint, Playwright, …) lives in `package.json` devDependencies — npm is fine for tools that never ship in the extension.
- Icons: edit `icons/src/icon.svg` (32/48/128) and `icons/src/icon-16.svg` (16px, pixel-exact), then `npm run icons` (Playwright renders the PNGs). The PNGs are committed. `tests/unit/manifest-icons.test.js` checks every manifest icon path exists with the right size. The sibling extension `jira-ticket-exporter` is meant to share the tile and download badge (design: `.agents/changes/2026-10-11-extension-icons/design.md`).

## Standing Orders
- Update this file when learning something new about the project.
- Update README.md when relevant changes happen.
- Commit after every completed vertical slice (once checks pass).
- Before every commit, review all uncommitted files (`git status`). For each file, decide: commit it (if intentional) or delete it (if leftover/accidental). Do not leave unexplained uncommitted files behind.
- Before committing, check whether any new files or directories should be added to `.gitignore`.

## Programming Rules
- **Agile delivery:** minimal vertical slices, fully tested and working end-to-end before expanding.
- **YAGNI / KISS:** simplest solution that works.
- **Boy scout rule:** fix pre-existing issues (lint errors, broken behavior) even if not caused by current changes.
- No magic numbers — use named constants.
- No refactoring-context comments.

## Changes
Unless following the boy scout rule: only do modifications requested.

## Testing
- Every change needs appropriate test coverage — write tests as soon as the functionality is coded, not at the end.
- All tests must pass before committing.
- Always set reasonable timeouts on operations that might hang.
- Follow the **test automation pyramid** (Martin Fowler): test at the lowest layer that meaningfully covers the functionality — do not duplicate coverage at a higher layer.
  - **Unit tests** (Node.js, no browser): pure functions — filename sanitization, path computation, index building, link rewriting. Run with `npm test`.
  - **Integration tests** (Node.js, fetch mocked): only for behavior that cannot be verified at unit level — e.g. correct REST URL construction, pagination loop, 401 handling across the fetch boundary. Run with `npm test`.
  - **E2E tests** (Playwright, Chrome with extension loaded): popup UI, extension lifecycle, and flows that require a real browser context but not a live Confluence instance. Run with `npm run test:e2e`. Headless by default with `channel: 'chromium'` (full Chromium, new headless mode, loads extensions); without `channel`, headless uses `chromium-headless-shell`, which loads no extensions (`waitForEvent('serviceworker')` hangs). Do not use `channel: 'chrome'`: branded Chrome ignores `--load-extension`. To watch a run: `npx playwright test --headed` or `--debug`. A 10x repeated headless run (2026-10-11) showed no stall or flake; downloads are intercepted in the service worker (`interceptDownloads`), so no download is in progress at `context.close()` (which would open Chromium's "Downloads in progress" dialog and block close for 30 s). Apply the **Automation in Testing** pattern: automate setup and result verification; let the human perform only steps that need a real Confluence instance. Document every remaining manual step and why it cannot be automated.
  - **Visual debugging**: when automated assertions are insufficient to diagnose a failure, take a screenshot via Playwright's `page.screenshot()` (works headless and headed), then analyse the image. A whole-screen macOS `screencapture` (e.g. `screencapture -x /tmp/debug.png`) only shows the browser with `--headed`.
- Automate every testing step that can be automated. Steps requiring a live Confluence instance are the only acceptable residual manual steps.
- `npm test` runs lint + unit/integration tests. `npm run test:e2e` runs Playwright E2E tests. Both must pass before committing.

## Linting
- Use ESLint with a config committed to the repo.
- `npm test` runs lint + unit tests together.
- Fix all lint errors before committing; warnings must not increase.

## Architecture Notes
- **Download flow:** background.js (orchestration) → offscreen.js (HTML→MD conversion + download trigger). Downloads are triggered via anchor click in the offscreen document — not via `chrome.downloads.download()` in the service worker — because blob URLs created in one context don't honor the `filename` parameter when downloaded from a different context.
- **Zip chunking:** Large exports are split into multiple ZIPs (`ZIP_CHUNK_SIZE` pages each) because a single ZIP can exceed Chrome's memory limits in the service worker. Zip paths have no root folder prefix — the page hierarchy starts at the zip root. For multi-chunk exports, a `{SpaceName}-extract.sh` bash script is downloaded alongside the ZIPs. The script merges all chunks into a single folder using `unzip`, solving the macOS Archive Utility limitation where extracting multiple ZIPs with overlapping folder names creates " 2", " 3" suffixed duplicates.
- **Chrome MV3 lifecycle resilience:** The service worker and offscreen document can both be terminated by Chrome independently (e.g. when the popup closes on focus loss). `htmlToMarkdown()` re-creates the offscreen document on failed retries, and `runExport()` uses a keepalive interval to prevent service worker termination.
- **Zip transfer encoding:** `triggerDownload` requests `{ type: 'uint8array' }` from JSZip, not base64. Each blob-chunk message base64-encodes its own slice independently (with its own padding), so the receiver must decode each chunk separately and concatenate the resulting `Uint8Array`s — never join the base64 strings. This halves SW peak memory and avoids the giant `pendingChunks.join('')` mega-string in the offscreen doc, which was the trigger for OOM-related crashes on large exports.
- **Persistent debug log:** `dbg`/`dbgWarn` mirror to `chrome.storage.local` (throttled). At the end of every export, the buffered log is downloaded as `{SpaceName}-export.log`. If a prior run crashed before downloading, the next export start recovers its log from storage as `cee-crashed-{ts}.log`. Requires `"storage"` permission in `manifest.json`.
- **Comment export:** `fetchPageComments` loads footer, inline and resolved comments (`depth=all`). `addCommentsToHtml` (utils.js) runs after the draw.io step (so unmatched diagrams stay above the comments) and before link rewriting, emojis and attachments (so comment bodies get those too). Reply parents are resolved as the deepest known ancestor, because the `ancestors` order of comments is not reliable. A failing comment request (other than 401) is logged and the page is exported without comments. Inline comments are matched via `extensions.inlineProperties.markerRef` ↔ `span.inline-comment-marker[data-ref]`; the last span per ref gets `data-footnote="cN"`, definitions are emitted as `div.cee-footnote[data-id]`. Custom Turndown rules in offscreen.js turn both into GFM footnotes. Inline comments whose marker no longer exists go into the `## Comments` section with their `originalSelection`. Target is Confluence Data Center; a missing `extensions.resolution` means "not resolved". Verified on a live DC instance (2026-09-24): resolved inline comments keep their marker span in `body.view`, and nested replies (3 levels) resolve correctly.
- **Attachment links:** `downloadAttachments` matches `src=`/`href=` attributes, which also hits `data-image-src=` — Confluence DC `<img>` tags carry the same URL in both. Each distinct URL must be reserved once, and the Markdown link must use the basename of the reserved zip path (which may carry a `-2`, `-3` suffix), never the raw attachment filename. Before scanning, `preferFullSizeImageSrc` copies `data-image-src` into `src`: DC puts a thumbnail (`/download/thumbnails/…`) or resized (`?width=`) URL in `src` and the full-size attachment URL in `data-image-src`.
- **Context detection on popup open:** `popup.js` queries the active tab on open and sends `detect` over the `export` port; `postContext()` (background.js) runs `detectConfluenceContext()` and replies `{ type: 'context', context | error }`. The popup disconnects the detect port after the reply and opens a new port per `start` click: an idle port can be disconnected when Chrome terminates the service worker. `detectConfluenceContext()` reads raw `AJS.Meta` values in the tab and decides outside the injected function (unit-testable) — `pageId`/`pageTitle` only when `content-type === 'page'` and both are present, `spaceName` falls back to `spaceKey`. Any detection failure (also `executeScript` on `chrome://` tabs) maps to "Not a Confluence space page.". `postContext()` must not call `dbg()`: buffered lines would be recovered as a crashed-export log by the next export.
- **Page scope:** the popup sends `start` with `scope: 'page' | 'space'` (missing → `space`). `runExport()` re-detects the context; for `page` it fetches only `GET /rest/api/content/{id}?expand=ancestors` (`fetchPage`) instead of `fetchAllPages()` and runs the same pipeline (`buildPageIndex` → `exportAllPages` → `triggerDownload`), so the zip keeps the ancestor folders and links to pages outside the zip keep their original (root-relative) Confluence hrefs, as `rewriteInternalLinks` only rewrites indexed pages. Zip name `{Space}-{PageTitle}.zip` (both sanitized); one page is always one chunk, so no extract script. No `pageId` at click time → error "No page open.". The debug log is downloaded as for a space export.
- **E2E popup tab targeting:** `openPopup(context, extensionId, tab)` in `tests/e2e/fixtures.js` brings `tab` to front and opens `popup.html` in a separate, unfocused window (`chrome.windows.create`), so `chrome.tabs.query({ active: true, lastFocusedWindow: true })` returns the tested tab as with the real action popup. Rejected: `chrome.action.openPopup()` opens the popup, but Playwright does not expose the popup page; re-detecting on `visibilitychange` would put test-only behavior into production code. CSS gotcha: an element with an explicit `display` needs `[hidden] { display: none; }`.

## Output
Brief but precise, no bloat. Bullet points where appropriate.

## Manual Verification (needs live Confluence)
- Comment export: export a Data Center page with footer comments, replies, an inline comment, a resolved inline comment, an inline comment whose highlighted text was deleted, and a reply to a reply. Also check whether the marker of a resolved inline comment is still in `body.view` (if not, it shows up under `## Comments` as "resolved, inline"). Check the `.md` renders footnotes and the `## Comments` section correctly. Cannot be automated: the real REST response shape (`ancestors`, `extensions.*`, `location` filtering) is only observable against a live instance.
- Page export: export a nested page on a Data Center instance; check the zip name (`{Space}-{PageTitle}.zip`), the ancestor folder path and that the page's images and attachments are in the page folder. Expected (2026-10-11 live `AJS.Meta` check): on a blog post "Export this page" is disabled; the space overview is the space home page and offers it. Cannot be automated: needs the real `AJS.Meta` values and REST responses. Verified on a live DC instance (2026-10-11) via a scratch Playwright script (extension loaded, session cookies, popup click, downloads intercepted in the SW like `interceptDownloads`): nested page → one zip `{Space}-{PageTitle}.zip`, single `.md` under its 3 ancestor folders, all image links resolve to files in `images/`, links to other pages stay absolute Confluence URLs.
- Context detection: verified on a live DC instance (2026-10-11), nothing left to check manually. `AJS.Meta` values per view: page → `content-type: page` with `space-name`, `page-id`, `page-title` (popup shows space and page title). Blog post → `content-type: blogpost` ("No page open"). Space overview (`/spaces/KEY/overview`) is the space home page → `content-type: page`, so it counts as a page. Space-level views without content (`viewrecentblogposts.action`, `viewspacesummary.action`) have only `space-key` and `space-name` ("No page open"). Global dashboard (`/index.action`) has no `space-key` ("Not a Confluence space page.").
