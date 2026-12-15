/* global sanitizeZipFilename, sanitizeZipPathSegment, replaceDrawioPlaceholders, addCommentsToHtml, buildFrontmatter, extractPlantumlDiagrams, fillPlantumlImages, findDesignGroups, designKeyOf, designFolder, addLocalCopyLinks, ensureDesignSessions, exportMuralBoard, exportFigmaFile */

importScripts('utils.js', 'vendor/jszip.min.js', 'vendor/emoji-map.js', 'download-capture.js', 'designs.js', 'design-output.js', 'design-session.js', 'mural-export.js', 'figma-export.js', 'plantuml.js');

const PAGE_LIMIT = 50;
const FETCH_CONCURRENCY = 5;
// Max binary bytes per blob-chunk message. base64 expansion (~4/3) keeps the
// encoded payload well under Chrome's 64 MiB sendMessage limit.
const MSG_CHUNK_BYTES = 24 * 1024 * 1024;
// Base64-encode in 32 KB sub-chunks to avoid String.fromCharCode arg-count overflow.
const B64_ENCODE_SUB_BYTES = 0x8000;

// --- Debug logging (filter in SW console: "[CEE]", also persisted to chrome.storage.local) ---
const DEBUG = true;
const LOG_PREFIX = '[CEE]';
const LOG_STORAGE_KEY = 'ceeLogBuffer';
const LOG_FLUSH_INTERVAL_MS = 250;
const LOG_BUFFER = [];
let logFlushTimer = null;

function recordLog(level, args) {
  const text = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
  LOG_BUFFER.push(`${new Date().toISOString()} ${level} ${text}`);
  scheduleLogFlush();
}
function scheduleLogFlush() {
  if (logFlushTimer !== null) return;
  logFlushTimer = setTimeout(flushLog, LOG_FLUSH_INTERVAL_MS);
}
async function flushLog() {
  logFlushTimer = null;
  try { await chrome.storage.local.set({ [LOG_STORAGE_KEY]: LOG_BUFFER }); } catch { /* storage unavailable */ }
}
function dbg(...args) {
  if (!DEBUG) return;
  console.log(LOG_PREFIX, ...args);
  recordLog('LOG', args);
}
function dbgWarn(...args) {
  if (!DEBUG) return;
  console.warn(LOG_PREFIX, ...args);
  recordLog('WARN', args);
}
function elapsed(t0) { return `${(performance.now() - t0).toFixed(0)}ms`; }

function safePostMessage(port, msg) {
  try {
    port.postMessage(msg);
  } catch {
    // Port disconnected (popup closed) — nothing to report to.
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'export') return;
  port.onMessage.addListener(({ action, tabId, tabUrl, scope, designs }) => {
    if (action === 'detect') postContext(port, tabId, tabUrl);
    if (action === 'start') runExport(port, tabId, tabUrl, scope, designs === true);
  });
});

const NOT_CONFLUENCE_ERROR = 'Not a Confluence space page.';
const NO_PAGE_ERROR = 'No page open.';
const PAGE_REQUEST_FAILED = 'Page request failed';
const SCOPE_PAGE = 'page';
const SCOPE_SPACE = 'space';

async function detectConfluenceContext(tabId, tabUrl) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: () => {
      const meta = (key) => globalThis.AJS?.Meta?.get?.(key) ?? null;
      return {
        contextPath: globalThis.AJS?.contextPath?.() ?? '',
        spaceKey: meta('space-key'),
        spaceName: meta('space-name'),
        contentType: meta('content-type'),
        pageId: meta('page-id'),
        pageTitle: meta('page-title'),
      };
    },
  });
  const { contextPath, spaceKey, spaceName, contentType, pageId, pageTitle } = results[0].result;
  if (!spaceKey) throw new Error(NOT_CONFLUENCE_ERROR);
  const { origin } = new URL(tabUrl);
  const context = { baseUrl: origin + contextPath, spaceKey, spaceName: spaceName ?? spaceKey };
  if (contentType === 'page' && pageId && pageTitle) Object.assign(context, { pageId, pageTitle });
  return context;
}

// No dbg() here: detection runs on every popup open, and buffered log lines
// would be mistaken for a crashed export by recoverPriorRunLog().
async function postContext(port, tabId, tabUrl) {
  try {
    const context = await detectConfluenceContext(tabId, tabUrl);
    safePostMessage(port, { type: 'context', context });
  } catch (err) {
    // executeScript also throws on chrome://, extension and other restricted tabs.
    console.warn(LOG_PREFIX, 'detect failed', err.message);
    safePostMessage(port, { type: 'context', error: NOT_CONFLUENCE_ERROR });
  }
}

async function fetchSpaceName(baseUrl, spaceKey) {
  const url = `${baseUrl}/rest/api/space/${spaceKey}`;
  const res = await fetch(url, { credentials: 'include' });
  if (res.status === 401) throw new Error('Session expired. Reload Confluence and retry.');
  const data = await res.json();
  return data.name;
}

async function fetchAllPages(baseUrl, spaceKey, onProgress) {
  const pages = [];
  let start = 0;
  const t0 = performance.now();
  dbg('fetchAllPages start', { spaceKey });
  while (true) {
    const url = `${baseUrl}/rest/api/content?spaceKey=${spaceKey}&type=page` +
      `&expand=ancestors&limit=${PAGE_LIMIT}&start=${start}`;
    const tReq = performance.now();
    const res = await fetch(url, { credentials: 'include' });
    dbg(`  page-list batch start=${start}`, `status=${res.status}`, elapsed(tReq));
    if (res.status === 401) throw new Error('Session expired. Reload Confluence and retry.');
    const data = await res.json();
    pages.push(...data.results);
    onProgress(pages.length);
    if (!data._links?.next) break;
    start += data.results.length;
  }
  dbg('fetchAllPages done', `${pages.length} pages`, elapsed(t0));
  return pages;
}

async function fetchPage(baseUrl, pageId) {
  const url = `${baseUrl}/rest/api/content/${pageId}?expand=ancestors`;
  const t0 = performance.now();
  const res = await fetch(url, { credentials: 'include' });
  dbg(`fetchPage id=${pageId}`, `status=${res.status}`, elapsed(t0));
  if (res.status === 401) throw new Error('Session expired. Reload Confluence and retry.');
  if (!res.ok) throw new Error(`${PAGE_REQUEST_FAILED} (HTTP ${res.status}).`);
  return res.json();
}

async function fetchPageContent(baseUrl, pageId) {
  const url = `${baseUrl}/rest/api/content/${pageId}?expand=body.view,history,version,metadata.labels`;
  const t0 = performance.now();
  const res = await fetch(url, { credentials: 'include' });
  if (res.status === 401) throw new Error('Session expired. Reload Confluence and retry.');
  if (!res.ok) {
    dbgWarn(`fetchPageContent id=${pageId} FAILED`, `status=${res.status}`);
    const html = `<p><strong>Export of this page failed (HTTP ${res.status}).</strong></p>`;
    return { html, metadata: {}, failedStatus: res.status };
  }
  const data = await res.json();
  const html = data.body?.view?.value ?? '';
  dbg(`fetchPageContent id=${pageId}`, `status=${res.status}`, `html=${html.length}B`, elapsed(t0));
  return { html, metadata: toPageMetadata(data) };
}

function toPageMetadata({ _links, history, version, metadata }) {
  return {
    url: _links?.base && _links.webui ? _links.base + _links.webui : undefined,
    created_by: history?.createdBy?.displayName,
    created: history?.createdDate,
    updated_by: version?.by?.displayName,
    updated: version?.when,
    version: version?.number,
    tags: metadata?.labels?.results?.map(label => label.name),
  };
}

const ATTACHMENT_LIMIT = 200;
const ATTACHMENTS_FAILED_NOTE =
  '<p><strong>Export of this page is incomplete: its attachment list could not be loaded.</strong></p>';

async function fetchPageAttachments(baseUrl, pageId) {
  const url = `${baseUrl}/rest/api/content/${pageId}/child/attachment?limit=${ATTACHMENT_LIMIT}`;
  const t0 = performance.now();
  const res = await fetch(url, { credentials: 'include' });
  if (res.status === 401) throw new Error('Session expired. Reload Confluence and retry.');
  if (!res.ok) {
    dbgWarn(`fetchPageAttachments id=${pageId} FAILED`, `status=${res.status}`);
    return null;
  }
  const data = await res.json();
  dbg(`fetchPageAttachments id=${pageId}`, `count=${(data.results ?? []).length}`, elapsed(t0));
  return data.results ?? [];
}

const COMMENT_LIMIT = 100;
const COMMENT_EXPAND = 'body.view,history,ancestors,extensions.inlineProperties,extensions.resolution';

async function fetchPageComments(baseUrl, pageId) {
  const comments = [];
  let start = 0;
  const t0 = performance.now();
  while (true) {
    const url = `${baseUrl}/rest/api/content/${pageId}/child/comment` +
      '?location=footer&location=inline&location=resolved&depth=all' +
      `&expand=${COMMENT_EXPAND}&limit=${COMMENT_LIMIT}&start=${start}`;
    const res = await fetch(url, { credentials: 'include' });
    if (res.status === 401) throw new Error('Session expired. Reload Confluence and retry.');
    if (!res.ok) {
      dbgWarn(`fetchPageComments id=${pageId} FAILED`, `status=${res.status}`);
      break;
    }
    let data;
    try {
      data = await res.json();
    } catch (err) {
      dbgWarn(`fetchPageComments id=${pageId} invalid JSON`, err.message);
      break;
    }
    const results = data.results ?? [];
    comments.push(...results);
    if (!data._links?.next || results.length === 0) break;
    start += results.length;
  }
  dbg(`fetchPageComments id=${pageId}`, `count=${comments.length}`, elapsed(t0));
  return comments;
}

async function downloadDrawioDiagrams(attachments, html, baseUrl, zipFolderPath, zip) {
  const byTitle = new Map(attachments.map(a => [a.title, a]));
  const sources = attachments.filter(a =>
    a.title.endsWith('.drawio') &&
    !a.title.includes('.tmp') &&
    !a.title.startsWith('drawio-backup-')
  );
  if (sources.length === 0) return html;

  const diagramImages = [];

  for (const src of sources) {
    const baseName = src.title;
    const pngName = baseName + '.png';
    const altPngName = baseName.replace('.drawio', '.png');
    const pngAttachment = byTitle.get(pngName) ?? byTitle.get(altPngName);

    const subdir = 'images';
    const srcFilename = sanitizeZipFilename(baseName);
    const srcPath = zipFolderPath ? `${zipFolderPath}/${subdir}/${srcFilename}` : `${subdir}/${srcFilename}`;

    const srcUrl = baseUrl + src._links.download.split('?')[0];
    const t0 = performance.now();
    const srcRes = await fetch(srcUrl, { credentials: 'include' });
    if (srcRes.ok) {
      zip.file(srcPath, await srcRes.arrayBuffer(), { binary: true });
      dbg(`  drawio source ${srcPath}`, elapsed(t0));
    }

    if (pngAttachment) {
      const pngFilename = sanitizeZipFilename(pngAttachment.title);
      const pngPath = zipFolderPath ? `${zipFolderPath}/${subdir}/${pngFilename}` : `${subdir}/${pngFilename}`;
      const pngUrl = baseUrl + pngAttachment._links.download.split('?')[0];
      const t1 = performance.now();
      const pngRes = await fetch(pngUrl, { credentials: 'include' });
      if (pngRes.ok) {
        zip.file(pngPath, await pngRes.arrayBuffer(), { binary: true });
        dbg(`  drawio png ${pngPath}`, elapsed(t1));
      }

      const diagName = baseName.replace('.drawio', '');
      diagramImages.push({
        relativePath: `./${subdir}/${escapeParensForMarkdown(pngFilename)}`,
        name: diagName,
      });
    }
  }

  return replaceDrawioPlaceholders(html, diagramImages);
}

const OFFSCREEN_RETRY_LIMIT = 10;
const OFFSCREEN_RETRY_DELAY_MS = 100;

async function htmlToMarkdown(html) {
  for (let attempt = 0; attempt < OFFSCREEN_RETRY_LIMIT; attempt++) {
    const t0 = performance.now();
    const response = await chrome.runtime.sendMessage({
      action: 'convert-html',
      html,
    });
    if (response?.markdown !== undefined) {
      if (attempt > 0) dbg(`htmlToMarkdown recovered on attempt ${attempt + 1}`, elapsed(t0));
      return response.markdown;
    }
    dbgWarn(`htmlToMarkdown attempt ${attempt + 1}/${OFFSCREEN_RETRY_LIMIT} got no response, recreating offscreen doc`);
    await ensureOffscreenDocument();
    await new Promise(r => setTimeout(r, OFFSCREEN_RETRY_DELAY_MS));
  }
  throw new Error('Offscreen document did not respond to convert-html');
}

const ATTACHMENT_SRC_RE = /\/download\/(attachments|thumbnails)\/\d+\/([^?"]+)/;

// reservedPaths maps each zip path of the export to the attachment it holds. Pages in the same
// folder share images/ and attachments/, so the registry must outlive a single page.
function reserveUniqueZipPath(localPath, sourceKey, reservedPaths) {
  if (!reservedPaths.has(localPath) || reservedPaths.get(localPath) === sourceKey) {
    reservedPaths.set(localPath, sourceKey);
    return localPath;
  }

  const dotIndex = localPath.lastIndexOf('.');
  const hasExtension = dotIndex > localPath.lastIndexOf('/');
  const basename = hasExtension ? localPath.slice(0, dotIndex) : localPath;
  const extension = hasExtension ? localPath.slice(dotIndex) : '';
  let suffix = 2;
  let candidate = `${basename}-${suffix}${extension}`;

  while (reservedPaths.has(candidate) && reservedPaths.get(candidate) !== sourceKey) {
    suffix++;
    candidate = `${basename}-${suffix}${extension}`;
  }

  reservedPaths.set(candidate, sourceKey);
  return candidate;
}

const PLANTUML_RENDER_ATTEMPTS = 3;
const PLANTUML_IMAGE_DIR = 'images';
const PLANTUML_PNG_EXT = 'png';
const PLANTUML_SVG_EXT = 'svg';

function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function renderSvgToPng(svg, label) {
  try {
    for (let attempt = 0; attempt < PLANTUML_RENDER_ATTEMPTS; attempt++) {
      const response = await chrome.runtime.sendMessage({ action: 'render-svg-png', svg });
      if (response?.base64) return base64ToUint8Array(response.base64);
      if (response?.error) {
        dbgWarn(`  plantuml png FAILED ${label}`, response.error);
        return null;
      }
      await ensureOffscreenDocument();
    }
    dbgWarn(`  plantuml png FAILED ${label}`, 'offscreen document did not respond');
  } catch (err) {
    dbgWarn(`  plantuml png FAILED ${label}`, err.message);
  }
  return null;
}

function plantumlZipPath(zipFolderPath, filename, sourceKey, reservedPaths) {
  const prefix = zipFolderPath ? `${zipFolderPath}/` : '';
  return reserveUniqueZipPath(`${prefix}${PLANTUML_IMAGE_DIR}/${filename}`, sourceKey, reservedPaths);
}

function plantumlRelativePath(zipPath) {
  return `./${PLANTUML_IMAGE_DIR}/${escapeParensForMarkdown(zipPath.slice(zipPath.lastIndexOf('/') + 1))}`;
}

function linkPlantumlSvgs(html, svgById) {
  return html.replace(/<img data-plantuml-id="([^"]*)"[^>]*>/g, (tag, id) =>
    svgById.has(id) ? `<a href="${svgById.get(id)}">${tag}</a>` : tag);
}

async function exportPlantumlDiagrams(html, pageId, zipFolderPath, zip, reservedPaths) {
  const extracted = extractPlantumlDiagrams(html);
  if (extracted.diagrams.length === 0) return html;

  const srcById = {};
  const svgById = new Map();
  for (const [index, diagram] of extracted.diagrams.entries()) {
    const baseName = sanitizeZipPathSegment(diagram.name, `plantuml-${index + 1}`);
    const sourceKey = `plantuml:${pageId}:${diagram.id}`;
    const svgPath = plantumlZipPath(zipFolderPath, `${baseName}.${PLANTUML_SVG_EXT}`, sourceKey, reservedPaths);
    zip.file(svgPath, diagram.svg);
    const svgLink = plantumlRelativePath(svgPath);
    const png = await renderSvgToPng(diagram.svg, svgPath);
    if (!png) {
      srcById[diagram.id] = svgLink;
      continue;
    }
    const pngPath = plantumlZipPath(zipFolderPath, `${baseName}.${PLANTUML_PNG_EXT}`, sourceKey, reservedPaths);
    zip.file(pngPath, png, { binary: true });
    srcById[diagram.id] = plantumlRelativePath(pngPath);
    svgById.set(diagram.id, svgLink);
    dbg(`  plantuml ${pngPath}`, `${png.length}B`);
  }
  return linkPlantumlSvgs(fillPlantumlImages(extracted.html, srcById), svgById);
}

const IMG_TAG_RE = /<img\b[^>]*>/gi;
const IMG_SRC_ATTR_RE = /\ssrc="[^"]*"/i;
const DATA_IMAGE_SRC_RE = /\sdata-image-src="([^"]+)"/i;

function preferFullSizeImageSrc(html) {
  return html.replace(IMG_TAG_RE, (tag) => {
    const fullSize = tag.match(DATA_IMAGE_SRC_RE);
    return fullSize ? tag.replace(IMG_SRC_ATTR_RE, () => ` src="${fullSize[1]}"`) : tag;
  });
}

async function downloadAttachments(rawHtml, baseUrl, zipFolderPath, zip, reservedPaths = new Map()) {
  const html = preferFullSizeImageSrc(rawHtml);
  const urlsToDownload = new Map();
  const failedUrls = new Set();

  const srcRe = /(src|href)="([^"]*\/download\/(attachments|thumbnails)\/[^"]+)"/gi;
  let m;
  while ((m = srcRe.exec(html)) !== null) {
    const attr = m[1];
    const fullUrl = m[2];
    if (urlsToDownload.has(fullUrl)) continue;
    const match = fullUrl.match(ATTACHMENT_SRC_RE);
    if (!match) continue;
    const subdir = attr.toLowerCase() === 'src' ? 'images' : 'attachments';
    const localPath = reserveUniqueZipPath(
      `${zipFolderPath ? `${zipFolderPath}/` : ''}${subdir}/${sanitizeZipFilename(decodeURIComponent(match[2]))}`,
      fullUrl.split('?')[0],
      reservedPaths,
    );
    const filename = localPath.slice(localPath.lastIndexOf('/') + 1);
    urlsToDownload.set(fullUrl, { localPath, subdir, filename });
  }

  if (urlsToDownload.size > 0) dbg(`  attachments: ${urlsToDownload.size} to download`);
  for (const [originalUrl, { localPath }] of urlsToDownload) {
    const absoluteUrl = originalUrl.startsWith('http')
      ? originalUrl
      : baseUrl + originalUrl.split('?')[0];
    const t0 = performance.now();
    const res = await fetch(absoluteUrl, { credentials: 'include' });
    if (res.ok) {
      const buffer = await res.arrayBuffer();
      zip.file(localPath, buffer, { binary: true });
      dbg(`  attachment ${localPath}`, `${buffer.byteLength}B`, elapsed(t0));
    } else {
      failedUrls.add(originalUrl);
      dbgWarn(`  attachment FAILED ${localPath}`, `status=${res.status}`, elapsed(t0));
    }
  }

  let rewritten = html;
  for (const [originalUrl, { subdir, filename }] of urlsToDownload) {
    if (failedUrls.has(originalUrl)) continue;
    const relPath = `./${subdir}/${escapeParensForMarkdown(filename)}`;
    rewritten = rewritten.split(originalUrl).join(relPath);
  }

  return rewritten;
}

const DESIGN_DRIVERS = {
  figma: (tabId, group) => exportFigmaFile(tabId, group),
  mural: (tabId, group) => exportMuralBoard(tabId, group),
};

function designId(group) {
  return `${group.tool}:${group.key}`;
}

async function checkDesignSession(tool) {
  try {
    const sessions = await ensureDesignSessions([tool]);
    return sessions[tool] ?? { signedIn: false };
  } catch (err) {
    dbgWarn(`design session check failed for ${tool}`, err.message);
    return { signedIn: false };
  }
}

// Design files go straight into the zip of the first page that links the design, so a
// design of several hundred MB counts fully towards that chunk's memory.
function storeDesignFiles(files, folder, id, zip, reservedPaths) {
  files.forEach(({ name, bytes }, i) => {
    const path = reserveUniqueZipPath(`${folder}/${sanitizeZipFilename(name)}`, `${id}#${i}`, reservedPaths);
    zip.file(path, bytes, { binary: true });
    dbg(`  design file ${path}`, `${bytes.length}B`);
  });
}

// One design export per tool:key and run, shared by all pages and zip chunks. Exports run
// one after the other because each tool is driven in a single tab.
function createDesignRun(port, reservedPaths) {
  const exportsById = new Map();
  const sessions = new Map();
  const failed = [];
  let queue = Promise.resolve();
  let registered = 0;
  let started = 0;

  const sessionFor = (tool) => {
    if (!sessions.has(tool)) sessions.set(tool, checkDesignSession(tool));
    return sessions.get(tool);
  };

  function fail(group, reason) {
    failed.push(designId(group));
    dbgWarn(`design failed ${designId(group)} ${group.url}:`, reason);
    return null;
  }

  async function runDriver(group, session) {
    started++;
    safePostMessage(port, { type: 'progress', message: `Exporting design ${started}/${registered}` });
    const files = await DESIGN_DRIVERS[group.tool](session.tabId, group);
    const { failures = [], skipped = [] } = files;
    return { files: [...files], failures, skipped };
  }

  async function exportDesign(group, pageFolder, zip) {
    const id = designId(group);
    const session = await sessionFor(group.tool);
    if (!session.signedIn) return fail(group, `not signed in to ${group.tool}`);
    let result;
    try {
      result = await runDriver(group, session);
    } catch (err) {
      return fail(group, err.message);
    }
    const folder = [pageFolder, designFolder(group)].filter(Boolean).join('/');
    storeDesignFiles(result.files, folder, id, zip, reservedPaths);
    if (result.skipped.length) dbgWarn(`design ${id} pages without frames skipped:`, result.skipped.join(', '));
    if (result.failures.length) {
      failed.push(id);
      for (const { name, error } of result.failures) dbgWarn(`design incomplete ${id} ${name}:`, error.message);
    }
    return folder;
  }

  function exportOnce(group, pageFolder, zip) {
    const id = designId(group);
    if (!exportsById.has(id)) {
      registered++;
      const run = queue.then(() => exportDesign(group, pageFolder, zip));
      queue = run.catch(() => {});
      exportsById.set(id, run);
    }
    return exportsById.get(id);
  }

  return {
    get failedCount() { return failed.length; },
    async addLocalCopyLinks(html, pageFolder, zipPath, zip) {
      const groups = findDesignGroups(html);
      if (groups.length === 0) return html;
      const folders = await Promise.all(groups.map(group => exportOnce(group, pageFolder, zip)));
      const folderByKey = {};
      groups.forEach((group, i) => { if (folders[i]) folderByKey[designId(group)] = folders[i]; });
      return addLocalCopyLinks(html, folderByKey, zipPath, designKeyOf);
    },
  };
}

async function exportAllPages(pages, pageIndex, baseUrl, zip, port, runMetadata, reservedPaths, doneOffset = 0, totalPages = pages.length, designRun = null) {
  const total = totalPages;
  let done = doneOffset;
  let failed = 0;

  for (let i = 0; i < pages.length; i += FETCH_CONCURRENCY) {
    const batch = pages.slice(i, i + FETCH_CONCURRENCY);
    const batchT0 = performance.now();
    dbg(`batch ${i / FETCH_CONCURRENCY + 1}`, `pages ${i + 1}–${Math.min(i + FETCH_CONCURRENCY, pages.length)} of ${pages.length}`);
    await Promise.all(batch.map(async (page) => {
      const pageT0 = performance.now();
      const [{ html: rawHtml, metadata, failedStatus }, attachments, comments] = await Promise.all([
        fetchPageContent(baseUrl, page.id),
        fetchPageAttachments(baseUrl, page.id),
        fetchPageComments(baseUrl, page.id),
      ]);
      const { zipPath } = pageIndex.get(page.id);
      const zipFolder = zipPath.split('/').slice(0, -1).join('/');

      let html = await downloadDrawioDiagrams(attachments ?? [], rawHtml, baseUrl, zipFolder, zip);
      html = await exportPlantumlDiagrams(html, page.id, zipFolder, zip, reservedPaths);
      if (!attachments && !failedStatus) html = ATTACHMENTS_FAILED_NOTE + html;
      html = addCommentsToHtml(html, comments);
      html = rewriteInternalLinks(html, zipPath, pageIndex);
      if (designRun) html = await designRun.addLocalCopyLinks(html, zipFolder, zipPath, zip);
      html = replaceEmojis(html, EMOJI_SHORTCODE_MAP);
      html = await downloadAttachments(html, baseUrl, zipFolder, zip, reservedPaths);

      const markdown = await htmlToMarkdown(html);
      const frontmatter = buildFrontmatter({
        ...metadata,
        ...runMetadata,
        title: page.title,
        page_id: page.id,
        ancestors: page.ancestors?.map(ancestor => ancestor.title),
      });
      zip.file(zipPath, frontmatter + markdown);
      done++;
      if (failedStatus || !attachments) failed++;
      dbg(`page done id=${page.id} "${page.title}"`, `md=${markdown.length}B`, elapsed(pageT0));
      safePostMessage(port, { type: 'progress', current: done, total, message: page.title });
    }));
    dbg(`batch done`, elapsed(batchT0));
  }
  return failed;
}

const OFFSCREEN_READY_LIMIT = 50;
const OFFSCREEN_READY_DELAY_MS = 50;

async function ensureOffscreenDocument() {
  const existing = await chrome.offscreen.hasDocument();
  if (!existing) {
    dbgWarn('offscreen document missing — creating');
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: [chrome.offscreen.Reason.BLOBS],
      justification: 'HTML-to-Markdown conversion and zip download',
    });
  }
  for (let i = 0; i < OFFSCREEN_READY_LIMIT; i++) {
    const res = await chrome.runtime.sendMessage({ action: 'ping' });
    if (res?.ready) return;
    if (i > 0 && i % 10 === 0) dbgWarn(`offscreen ping attempt ${i}/${OFFSCREEN_READY_LIMIT} — still waiting`);
    await new Promise(r => setTimeout(r, OFFSCREEN_READY_DELAY_MS));
  }
  throw new Error('Offscreen document failed to initialize');
}

const ZIP_CHUNK_SIZE = 50;

function bytesSliceToBase64(bytes, start, end) {
  let binary = '';
  for (let i = start; i < end; i += B64_ENCODE_SUB_BYTES) {
    const stop = Math.min(i + B64_ENCODE_SUB_BYTES, end);
    binary += String.fromCharCode.apply(null, bytes.subarray(i, stop));
  }
  return btoa(binary);
}

async function triggerDownload(zip, filename) {
  const t0 = performance.now();
  const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
  dbg(`zip generated "${filename}"`, `bytes=${bytes.length}B`, elapsed(t0));
  const chunkBytes = globalThis.__msgChunkBytes ?? MSG_CHUNK_BYTES;

  const tSend = performance.now();
  if (bytes.length <= chunkBytes) {
    await chrome.runtime.sendMessage({
      action: 'trigger-download',
      base64: bytesSliceToBase64(bytes, 0, bytes.length),
      filename,
    });
  } else {
    const numChunks = Math.ceil(bytes.length / chunkBytes);
    dbg(`sending ${numChunks} message chunks for "${filename}"`);
    for (let i = 0; i < bytes.length; i += chunkBytes) {
      await chrome.runtime.sendMessage({
        action: 'blob-chunk',
        chunk: bytesSliceToBase64(bytes, i, Math.min(i + chunkBytes, bytes.length)),
      });
    }
    await chrome.runtime.sendMessage({
      action: 'trigger-download-from-chunks',
      filename,
    });
  }
  dbg(`download triggered "${filename}"`, elapsed(tSend));
}

function sanitizeSpaceName(spaceName) {
  return sanitizeZipPathSegment(spaceName, 'Confluence-Export');
}

function buildExtractScript(safeName, totalChunks) {
  const lines = [
    '#!/bin/bash',
    '# Extract all Confluence export ZIPs into a single folder.',
    '# Usage: bash ' + safeName + '-extract.sh',
    '',
    'cd "$(dirname "$0")"',
    `FOLDER="${safeName}"`,
    'mkdir -p "$FOLDER"',
    '',
    `for f in ${safeName}-*.zip; do`,
    '  [ -f "$f" ] && unzip -o "$f" -d "$FOLDER"',
    'done',
    '',
    `echo "Done! ${totalChunks} ZIPs extracted to $FOLDER/"`,
    '',
  ];
  return lines.join('\n');
}

async function triggerTextDownload(text, filename) {
  // btoa() only accepts Latin-1, page titles in the log can hold any character.
  const bytes = new TextEncoder().encode(text);
  const base64 = bytesSliceToBase64(bytes, 0, bytes.length);
  await chrome.runtime.sendMessage({
    action: 'trigger-download',
    base64,
    filename,
    mimeType: 'text/plain',
  });
}

const KEEPALIVE_INTERVAL_MS = 25000;

async function recoverPriorRunLog() {
  try {
    const stored = await chrome.storage.local.get(LOG_STORAGE_KEY);
    const prior = stored?.[LOG_STORAGE_KEY];
    if (Array.isArray(prior) && prior.length > 0) {
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const filename = `cee-crashed-${ts}.log`;
      dbgWarn(`recovered ${prior.length} log lines from prior run → ${filename}`);
      await triggerTextDownload(prior.join('\n') + '\n', filename);
      await chrome.storage.local.remove(LOG_STORAGE_KEY);
    }
  } catch (err) {
    dbgWarn('log recovery failed', err.message);
  }
}

async function downloadCurrentLog(safeName) {
  if (LOG_BUFFER.length === 0) return;
  if (logFlushTimer !== null) { clearTimeout(logFlushTimer); logFlushTimer = null; }
  const filename = `${safeName ?? 'cee'}-export.log`;
  try {
    await triggerTextDownload(LOG_BUFFER.join('\n') + '\n', filename);
    try { await chrome.storage.local.remove(LOG_STORAGE_KEY); } catch { /* ignore */ }
    LOG_BUFFER.length = 0;
  } catch (err) {
    dbgWarn('log download failed', err.message);
  }
}

function pluralize(count, word) {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

async function fetchExportPages(port, baseUrl, spaceKey, pageId, scope) {
  if (scope === SCOPE_PAGE) {
    if (!pageId) throw new Error(NO_PAGE_ERROR);
    safePostMessage(port, { type: 'progress', message: 'Fetching page…' });
    return [await fetchPage(baseUrl, pageId)];
  }
  safePostMessage(port, { type: 'progress', message: 'Fetching page list…' });
  return fetchAllPages(baseUrl, spaceKey, (count) => {
    safePostMessage(port, { type: 'progress', message: `Found ${count} pages…` });
  });
}

async function runExport(port, tabId, tabUrl, scope = SCOPE_SPACE, exportDesigns = false) {
  LOG_BUFFER.length = 0;
  const exportT0 = performance.now();
  const keepaliveId = setInterval(() => { chrome.runtime.getPlatformInfo(); }, KEEPALIVE_INTERVAL_MS);
  let safeName = null;
  try {
  safePostMessage(port, { type: 'progress', message: 'Detecting space…' });

  await ensureOffscreenDocument();
  await recoverPriorRunLog();
  dbg('=== EXPORT START ===', { tabId, tabUrl, scope });

  const { baseUrl, spaceKey, pageId } = await detectConfluenceContext(tabId, tabUrl);
  dbg('detected space', { baseUrl, spaceKey, pageId });
  const spaceName = await fetchSpaceName(baseUrl, spaceKey);
  dbg('space name:', spaceName);

  const pages = await fetchExportPages(port, baseUrl, spaceKey, pageId, scope);

  safeName = sanitizeSpaceName(spaceName);
  const zipBaseName = scope === SCOPE_PAGE
    ? `${safeName}-${pageToFolderName(pages[0].title)}`
    : safeName;
  const pageIndex = buildPageIndex(pages);
  dbg('offscreen document ready');
  const chunks = [];
  for (let i = 0; i < pages.length; i += ZIP_CHUNK_SIZE) {
    chunks.push(pages.slice(i, i + ZIP_CHUNK_SIZE));
  }
  const totalChunks = chunks.length;
  dbg(`${pages.length} pages → ${totalChunks} zip chunk(s)`);
  const runMetadata = { space_key: spaceKey, space_name: spaceName, exported: new Date().toISOString() };

  const reservedPaths = new Map();
  const designRun = exportDesigns ? createDesignRun(port, reservedPaths) : null;
  let globalDone = 0;
  let failedPages = 0;
  for (let c = 0; c < totalChunks; c++) {
    const chunk = chunks[c];
    const zip = new JSZip();
    const chunkLabel = totalChunks > 1 ? ` (part ${c + 1}/${totalChunks})` : '';

    dbg(`--- chunk ${c + 1}/${totalChunks} (${chunk.length} pages) ---`);
    safePostMessage(port, { type: 'progress', message: `Exporting pages${chunkLabel}…`, current: globalDone, total: pages.length });
    failedPages += await exportAllPages(chunk, pageIndex, baseUrl, zip, port, runMetadata, reservedPaths, globalDone, pages.length, designRun);
    globalDone += chunk.length;

    const filename = totalChunks > 1
      ? `${safeName}-${c + 1}.zip`
      : `${zipBaseName}.zip`;
    safePostMessage(port, { type: 'progress', message: `Building zip${chunkLabel}…` });
    await triggerDownload(zip, filename);
  }

  if (totalChunks > 1) {
    const script = buildExtractScript(safeName, totalChunks);
    dbg('downloading extract script');
    await triggerTextDownload(script, `${safeName}-extract.sh`);
  }

  dbg('=== EXPORT DONE ===', `${pages.length} pages`, `${totalChunks} zip(s)`, elapsed(exportT0));
  const failedNote = failedPages > 0 ? `, ${pluralize(failedPages, 'page')} failed` : '';
  const failedDesigns = designRun?.failedCount ?? 0;
  const failedDesignNote = failedDesigns > 0 ? `, ${pluralize(failedDesigns, 'design')} failed` : '';
  safePostMessage(port, { type: 'done', message: `Done! ${pluralize(pages.length, 'page')} in ${pluralize(totalChunks, 'zip')}${failedNote}${failedDesignNote}` });
  } catch (err) {
    dbgWarn('=== EXPORT FAILED ===', err.message, elapsed(exportT0));
    safePostMessage(port, { type: 'error', message: err.message });
  } finally {
    clearInterval(keepaliveId);
    await downloadCurrentLog(safeName);
  }
}
