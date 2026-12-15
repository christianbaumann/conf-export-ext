import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const __dir = dirname(fileURLToPath(import.meta.url));
const backgroundSrc = readFileSync(join(__dir, '../../background.js'), 'utf8');
const plantumlSrc = readFileSync(join(__dir, '../../plantuml.js'), 'utf8');

const EXPOSE_INTERNALS = `
this.htmlToMarkdown = htmlToMarkdown;
this.ensureOffscreenDocument = ensureOffscreenDocument;
this.runExport = runExport;
this.detectConfluenceContext = detectConfluenceContext;
this.safePostMessage = safePostMessage;
this.buildExtractScript = buildExtractScript;
this.triggerTextDownload = triggerTextDownload;
this.triggerDownload = triggerDownload;
this.fetchPageContent = fetchPageContent;
this.fetchPageAttachments = fetchPageAttachments;
this.fetchPageComments = fetchPageComments;
this.downloadDrawioDiagrams = downloadDrawioDiagrams;
this.downloadAttachments = downloadAttachments;
this.exportPlantumlDiagrams = exportPlantumlDiagrams;
this.LOG_BUFFER = LOG_BUFFER;
this.LOG_STORAGE_KEY = LOG_STORAGE_KEY;
`;

function buildMockContext(overrides = {}) {
  const sendMessageResponses = [];
  const sendMessageCalls = [];
  const hasDocumentResults = [];
  const createDocumentCalls = [];
  const onConnectListeners = [];
  const intervals = [];
  let intervalIdCounter = 0;
  const clearedIntervals = [];

  const storage = new Map();
  const timeouts = new Map();
  let timeoutIdCounter = 0;

  const ctx = {
    importScripts() {},
    console: { log() {}, warn() {} },
    performance: { now: () => 0 },
    Uint8Array,
    TextEncoder,
    setTimeout(fn) {
      const id = ++timeoutIdCounter;
      // Fire synchronously to keep tests deterministic; clearTimeout becomes a no-op.
      fn();
      return id;
    },
    clearTimeout(id) { timeouts.delete(id); },
    setInterval(fn, delay) {
      const id = ++intervalIdCounter;
      intervals.push({ id, fn, delay });
      return id;
    },
    clearInterval(id) { clearedIntervals.push(id); },
    Promise,
    Map,
    Set,
    URL,
    console,
    fetch: overrides.fetch ?? (async () => ({ ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) })),
    btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
    atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
    globalThis: {},

    // Chrome API mocks
    chrome: {
      runtime: {
        onConnect: {
          addListener(fn) { onConnectListeners.push(fn); },
        },
        async sendMessage(msg) {
          sendMessageCalls.push(msg);
          if (sendMessageResponses.length > 0) {
            return sendMessageResponses.shift();
          }
          return undefined;
        },
        getPlatformInfo() { return Promise.resolve({ os: 'mac' }); },
      },
      offscreen: {
        Reason: { BLOBS: 'BLOBS' },
        async hasDocument() {
          if (hasDocumentResults.length > 0) return hasDocumentResults.shift();
          return true;
        },
        async createDocument(opts) {
          createDocumentCalls.push(opts);
        },
      },
      scripting: {
        async executeScript() {
          return [{ result: { contextPath: '', spaceKey: 'TEST' } }];
        },
      },
      storage: {
        local: {
          async get(key) {
            if (typeof key === 'string') return storage.has(key) ? { [key]: storage.get(key) } : {};
            return {};
          },
          async set(obj) { for (const k of Object.keys(obj)) storage.set(k, obj[k]); },
          async remove(key) { storage.delete(key); },
        },
      },
    },

    // Globals normally loaded via importScripts
    JSZip: class {
      file() {}
      async generateAsync(opts) {
        if (opts?.type === 'uint8array') return new Uint8Array([0x50, 0x4b, 0x05, 0x06]); // empty-zip EOCD sig
        return 'base64data';
      }
    },
    EMOJI_SHORTCODE_MAP: {},
    sanitizeZipFilename: (name) => name,
    sanitizeZipPathSegment: (name, fallback) => (name || fallback).replace(/\s+/g, '-'),
    pageToFilename: (title) => `${title}.md`,
    pageToFolderName: (title) => title,
    buildPageIndex: (pages, root) => {
      const index = new Map();
      for (const p of pages) {
        const path = root ? `${root}/${p.title}.md` : `${p.title}.md`;
        index.set(p.id, { zipPath: path });
      }
      return index;
    },
    computeRelativePath: () => './',
    rewriteInternalLinks: (html) => html,
    escapeParensForMarkdown: (s) => s,
    replaceEmojis: (html) => html,
    addCommentsToHtml: (html) => html,
    buildFrontmatter: () => '',
    replaceDrawioPlaceholders: (html, imgs) => {
      if (imgs.length === 0) return html;
      for (const { relativePath, name } of imgs) {
        html += `\n<img src="${relativePath}" alt="${name}">`;
      }
      return html;
    },

    // Test inspection helpers
    _sendMessageResponses: sendMessageResponses,
    _sendMessageCalls: sendMessageCalls,
    _hasDocumentResults: hasDocumentResults,
    _createDocumentCalls: createDocumentCalls,
    _onConnectListeners: onConnectListeners,
    _intervals: intervals,
    _clearedIntervals: clearedIntervals,
    _storage: storage,
    _timeouts: timeouts,
  };

  runInNewContext(plantumlSrc, ctx);
  return ctx;
}

describe('htmlToMarkdown offscreen recovery', () => {
  let ctx;

  beforeEach(() => {
    ctx = buildMockContext();
  });

  it('returns markdown on first successful response', async () => {
    ctx._sendMessageResponses.push(
      { markdown: '# Hello' },  // convert-html succeeds immediately
    );
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    const result = await ctx.htmlToMarkdown('<h1>Hello</h1>');
    assert.equal(result, '# Hello');
  });

  it('recreates offscreen doc when response is undefined and retries', async () => {
    // 1. convert-html returns undefined (offscreen closed by Chrome)
    // 2. ensureOffscreenDocument: hasDocument → false → creates doc → ping succeeds
    // 3. retry convert-html → succeeds
    ctx._sendMessageResponses.push(
      undefined,          // first convert-html — offscreen closed
      { ready: true },    // ensureOffscreenDocument ping after recreation
      { markdown: 'ok' }, // second convert-html — success
    );
    ctx._hasDocumentResults.push(
      false, // ensureOffscreenDocument check — doc was closed by Chrome
    );
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    const result = await ctx.htmlToMarkdown('<p>ok</p>');
    assert.equal(result, 'ok');

    // Verify ensureOffscreenDocument was called to recreate
    assert.ok(
      ctx._createDocumentCalls.length >= 1,
      'expected offscreen document to be recreated',
    );
  });

  it('throws after all retries exhausted when offscreen never responds', async () => {
    const RETRY_LIMIT = 10;
    for (let i = 0; i < RETRY_LIMIT; i++) {
      ctx._sendMessageResponses.push(undefined);       // convert-html fails
      ctx._sendMessageResponses.push({ ready: true });  // ensureOffscreenDocument ping
      ctx._hasDocumentResults.push(true);                // doc exists but not responding
    }
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    await assert.rejects(
      () => ctx.htmlToMarkdown('<p>fail</p>'),
      { message: 'Offscreen document did not respond to convert-html' },
    );
  });
});

describe('service worker keepalive during export', () => {
  it('starts keepalive interval during export and clears it on success', async () => {
    const ctx = buildMockContext({
      fetch: async (url) => {
        if (url.includes('/rest/api/space/')) {
          return { ok: true, status: 200, json: async () => ({ name: 'Test Space' }) };
        }
        if (url.includes('/rest/api/content?')) {
          return { ok: true, status: 200, json: async () => ({ results: [{ id: '1', title: 'Home', ancestors: [] }], _links: {} }) };
        }
        if (url.includes('/child/attachment')) {
          return { ok: true, status: 200, json: async () => ({ results: [] }) };
        }
        if (url.includes('/rest/api/content/')) {
          return { ok: true, status: 200, json: async () => ({ body: { view: { value: '<p>Hello</p>' } } }) };
        }
        return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
      },
    });
    // Responses for ensureOffscreenDocument ping + convert-html + trigger-download (zip + log)
    ctx._sendMessageResponses.push(
      { ready: true },
      { markdown: '# Home' },
      { ok: true }, // zip
      { ok: true }, // log file download in finally
    );
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    const messages = [];
    const port = {
      postMessage(msg) { messages.push(msg); },
    };

    await ctx.runExport(port, 1, 'https://confluence.example.com/wiki/page');

    assert.ok(
      ctx._intervals.length >= 1,
      'expected at least one keepalive interval to be started',
    );
    const keepaliveInterval = ctx._intervals[0];
    assert.ok(
      ctx._clearedIntervals.includes(keepaliveInterval.id),
      'expected keepalive interval to be cleared after export',
    );
  });

  it('clears keepalive interval even when export fails', async () => {
    const ctx = buildMockContext({
      fetch: async () => {
        throw new Error('Network error');
      },
    });
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    const messages = [];
    const port = {
      postMessage(msg) { messages.push(msg); },
    };

    await ctx.runExport(port, 1, 'https://confluence.example.com/wiki/page');

    // Export should have failed but keepalive should still be cleaned up
    const errorMsg = messages.find(m => m.type === 'error');
    assert.ok(errorMsg, 'expected an error message');

    if (ctx._intervals.length > 0) {
      const keepaliveInterval = ctx._intervals[0];
      assert.ok(
        ctx._clearedIntervals.includes(keepaliveInterval.id),
        'expected keepalive interval to be cleared after error',
      );
    }
  });
});

describe('detectConfluenceContext', () => {
  const META = {
    contextPath: '/wiki',
    spaceKey: 'ENG',
    spaceName: 'Engineering',
    contentType: 'page',
    pageId: '42',
    pageTitle: 'Onboarding',
  };

  function detect(meta) {
    const ctx = buildMockContext();
    ctx.chrome.scripting.executeScript = async () => [{ result: meta }];
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);
    return ctx.detectConfluenceContext(1, 'https://confluence.example.com/wiki/spaces/ENG');
  }

  it('returns space and page on a Confluence page', async () => {
    assert.deepEqual({ ...await detect(META) }, {
      baseUrl: 'https://confluence.example.com/wiki',
      spaceKey: 'ENG',
      spaceName: 'Engineering',
      pageId: '42',
      pageTitle: 'Onboarding',
    });
  });

  it('omits the page when content-type is not page', async () => {
    const result = await detect({ ...META, contentType: 'blogpost' });
    assert.equal(result.spaceName, 'Engineering');
    assert.equal(result.pageId, undefined);
    assert.equal(result.pageTitle, undefined);
  });

  it('omits the page on a space overview (no content-type)', async () => {
    const result = await detect({ ...META, contentType: null, pageId: null, pageTitle: null });
    assert.equal(result.spaceKey, 'ENG');
    assert.equal(result.pageId, undefined);
  });

  it('omits the page when page-title is missing', async () => {
    const result = await detect({ ...META, pageTitle: null });
    assert.equal(result.pageId, undefined);
  });

  it('falls back to the space key when space-name is missing', async () => {
    const result = await detect({ ...META, spaceName: null });
    assert.equal(result.spaceName, 'ENG');
  });

  it('throws on a non-Confluence tab', async () => {
    await assert.rejects(detect({ contextPath: '', spaceKey: null }), /Not a Confluence space page\./);
  });
});

describe('detect port action', () => {
  async function postDetect(executeScript) {
    const ctx = buildMockContext();
    ctx.chrome.scripting.executeScript = executeScript;
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);
    const messages = [];
    let onMessage;
    const port = {
      name: 'export',
      postMessage(msg) { messages.push(msg); },
      onMessage: { addListener(fn) { onMessage = fn; } },
    };
    ctx._onConnectListeners[0](port);
    onMessage({ action: 'detect', tabId: 1, tabUrl: 'https://confluence.example.com/x' });
    await new Promise(r => setImmediate(r));
    return { messages, ctx };
  }

  it('posts the detected context', async () => {
    const { messages } = await postDetect(async () => [{ result: { contextPath: '', spaceKey: 'TEST' } }]);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].type, 'context');
    assert.equal(messages[0].context.spaceKey, 'TEST');
  });

  it('posts the not-Confluence error when the script cannot run in the tab', async () => {
    const { messages, ctx } = await postDetect(async () => { throw new Error('Cannot access a chrome:// URL'); });
    assert.deepEqual({ ...messages[0] }, { type: 'context', error: 'Not a Confluence space page.' });
    assert.equal(ctx.LOG_BUFFER.length, 0);
  });
});

describe('page-scope export', () => {
  const PAGE_CONTEXT = {
    contextPath: '', spaceKey: 'TEST', spaceName: 'Test Space', contentType: 'page', pageId: '101', pageTitle: 'Child Page',
  };
  const CHILD_PAGE = { id: '101', title: 'Child Page', ancestors: [{ id: '100', title: 'Home' }] };

  async function runPageExport(opts = {}) {
    const { meta = PAGE_CONTEXT, pageStatus = 200 } = opts;
    const scope = 'scope' in opts ? opts.scope : 'page';
    const fetchedUrls = [];
    const zipFiles = [];
    const indexedPages = [];
    const ctx = buildMockContext({
      fetch: async (url) => {
        fetchedUrls.push(url);
        if (url.includes('/rest/api/space/')) {
          return { ok: true, status: 200, json: async () => ({ name: 'Test Space' }) };
        }
        if (url.includes('?expand=ancestors')) {
          return { ok: pageStatus === 200, status: pageStatus, json: async () => CHILD_PAGE };
        }
        if (url.includes('/rest/api/content?')) {
          return { ok: true, status: 200, json: async () => ({ results: [CHILD_PAGE, { id: '100', title: 'Home', ancestors: [] }], _links: {} }) };
        }
        if (url.includes('/child/')) {
          return { ok: true, status: 200, json: async () => ({ results: [], _links: {} }) };
        }
        return { ok: true, status: 200, json: async () => ({ body: { view: { value: '<p>Content</p>' } } }) };
      },
    });
    ctx.chrome.scripting.executeScript = async () => [{ result: meta }];
    ctx.JSZip = class {
      file(path) { zipFiles.push(path); }
      async generateAsync() { return new Uint8Array([0x50, 0x4b, 0x05, 0x06]); }
    };
    ctx.pageToFolderName = (title) => ctx.sanitizeZipPathSegment(title);
    const buildPageIndex = ctx.buildPageIndex;
    ctx.buildPageIndex = (pages, root) => { indexedPages.push(...pages); return buildPageIndex(pages, root); };
    ctx.chrome.runtime.sendMessage = async (msg) => {
      ctx._sendMessageCalls.push(msg);
      if (msg.action === 'convert-html') return { markdown: '# md' };
      return { ok: true, ready: true };
    };

    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);
    const portMsgs = [];
    await ctx.runExport({ postMessage(m) { portMsgs.push(m); } }, 1, 'https://confluence.example.com/x', scope);
    const downloads = ctx._sendMessageCalls.filter(m => m.action === 'trigger-download').map(m => m.filename);
    return { fetchedUrls, zipFiles, indexedPages, portMsgs, downloads };
  }

  it('fetches only the current page with its ancestors', async () => {
    const { fetchedUrls, indexedPages } = await runPageExport();
    assert.ok(fetchedUrls.includes('https://confluence.example.com/rest/api/content/101?expand=ancestors'));
    assert.ok(!fetchedUrls.some(u => u.includes('/rest/api/content?')), 'no space page list');
    assert.deepEqual(indexedPages.map(p => p.id), ['101']);
    assert.deepEqual(indexedPages[0].ancestors.map(a => a.title), ['Home']);
  });

  it('downloads one zip named {Space}-{PageTitle}.zip plus the log', async () => {
    const { downloads, zipFiles, portMsgs } = await runPageExport();
    assert.deepEqual(downloads, ['Test-Space-Child-Page.zip', 'Test-Space-export.log']);
    assert.equal(zipFiles.filter(f => f.endsWith('.md')).length, 1);
    assert.equal(portMsgs.at(-1).type, 'done');
    assert.equal(portMsgs.at(-1).message, 'Done! 1 page in 1 zip');
  });

  it('fails with "No page open." when the tab shows no page', async () => {
    const { portMsgs, downloads } = await runPageExport({ meta: { ...PAGE_CONTEXT, contentType: 'blogpost' } });
    assert.deepEqual({ ...portMsgs.at(-1) }, { type: 'error', message: 'No page open.' });
    assert.ok(!downloads.some(f => f.endsWith('.zip')));
  });

  it('reports an expired session when the page request returns 401', async () => {
    const { portMsgs } = await runPageExport({ pageStatus: 401 });
    assert.equal(portMsgs.at(-1).type, 'error');
    assert.match(portMsgs.at(-1).message, /Session expired/);
  });

  it('reports a failed page request (e.g. deleted page) instead of crashing', async () => {
    const { portMsgs, downloads } = await runPageExport({ pageStatus: 404 });
    assert.deepEqual({ ...portMsgs.at(-1) }, { type: 'error', message: 'Page request failed (HTTP 404).' });
    assert.ok(!downloads.some(f => f.endsWith('.zip')));
  });

  it('space scope still exports every page under the space name', async () => {
    const { downloads, fetchedUrls, portMsgs } = await runPageExport({ scope: 'space' });
    assert.ok(fetchedUrls.some(u => u.includes('/rest/api/content?spaceKey=TEST')));
    assert.ok(!fetchedUrls.some(u => u.includes('?expand=ancestors') && u.includes('/content/101')));
    assert.equal(downloads[0], 'Test-Space.zip');
    assert.equal(portMsgs.at(-1).message, 'Done! 2 pages in 1 zip');
  });

  it('defaults to space scope when the start message has no scope', async () => {
    const { downloads } = await runPageExport({ scope: undefined });
    assert.equal(downloads[0], 'Test-Space.zip');
  });
});

describe('frontmatter in exported pages', () => {
  const HOME = { id: '1', title: 'Home', ancestors: [] };
  const CHILD = { id: '2', title: 'Child Page', ancestors: [HOME] };

  function tickingDate() {
    let ms = 0;
    return class extends Date {
      toISOString() { return new Date(++ms).toJSON(); }
    };
  }

  async function runSpaceExport(pages) {
    const files = new Map();
    const metas = [];
    const ctx = buildMockContext({
      fetch: async (url) => {
        const ok = (json) => ({ ok: true, status: 200, json: async () => json });
        if (url.includes('/rest/api/space/')) return ok({ name: 'Test Space' });
        if (url.includes('/rest/api/content?')) return ok({ results: pages, _links: {} });
        if (url.includes('/child/')) return ok({ results: [], _links: {} });
        return ok({ body: { view: { value: '<p>Content</p>' } }, version: { number: 3 } });
      },
    });
    ctx.Date = tickingDate();
    ctx.JSZip = class {
      file(path, content) { files.set(path, content); }
      async generateAsync() { return new Uint8Array([0x50, 0x4b, 0x05, 0x06]); }
    };
    ctx.buildFrontmatter = (meta) => { metas.push(meta); return `---\n${meta.page_id}\n---\n\n`; };
    ctx.chrome.runtime.sendMessage = async (msg) => (
      msg.action === 'convert-html' ? { markdown: '# md' } : { ok: true, ready: true }
    );
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);
    await ctx.runExport({ postMessage() {} }, 1, 'https://wiki.example.com/x');
    return { files, metas };
  }

  it('prepends the frontmatter to the converted Markdown', async () => {
    const { files } = await runSpaceExport([HOME]);
    assert.equal(files.get('Home.md'), '---\n1\n---\n\n# md');
  });

  it('adds page, space and run values to the fetched metadata', async () => {
    const { metas } = await runSpaceExport([CHILD]);
    const meta = JSON.parse(JSON.stringify(metas[0]));
    assert.match(meta.exported, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
    delete meta.exported;
    assert.deepEqual(meta, {
      version: 3,
      title: 'Child Page',
      page_id: '2',
      ancestors: ['Home'],
      space_key: 'TEST',
      space_name: 'Test Space',
    });
  });

  it('uses one exported timestamp for all pages of a multi-chunk export', async () => {
    const pages = Array.from({ length: 53 }, (_, i) => ({ id: String(i), title: `Page-${i}`, ancestors: [] }));
    const { metas } = await runSpaceExport(pages);
    assert.equal(metas.length, pages.length);
    assert.equal(new Set(metas.map(m => m.exported)).size, 1);
  });
});

describe('failed page requests', () => {
  const PAGES = [
    { id: '1', title: 'Good', ancestors: [] },
    { id: '2', title: 'Broken', ancestors: [] },
  ];
  // An HTML error page, as sent by a proxy or an overloaded server.
  const errorPage = async () => ({
    ok: false, status: 500, json: async () => { throw new SyntaxError('Unexpected token <'); },
  });

  async function runExportWithBrokenPage(brokenUrlPart = '/content/2') {
    const files = new Map();
    const portMsgs = [];
    const ctx = buildMockContext({
      fetch: async (url) => {
        const ok = (json) => ({ ok: true, status: 200, json: async () => json });
        if (url.includes('/rest/api/space/')) return ok({ name: 'Test Space' });
        if (url.includes('/rest/api/content?')) return ok({ results: PAGES, _links: {} });
        if (url.includes(brokenUrlPart)) return errorPage();
        if (url.includes('/child/')) return ok({ results: [], _links: {} });
        return ok({ body: { view: { value: '<p>Content</p>' } } });
      },
    });
    ctx.JSZip = class {
      file(path, content) { files.set(path, content); }
      async generateAsync() { return new Uint8Array([0x50, 0x4b, 0x05, 0x06]); }
    };
    ctx.chrome.runtime.sendMessage = async (msg) => (
      msg.action === 'convert-html' ? { markdown: msg.html } : { ok: true, ready: true }
    );
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);
    await ctx.runExport({ postMessage(m) { portMsgs.push(m); } }, 1, 'https://wiki.example.com/x');
    return { files, portMsgs };
  }

  it('exports the other pages and marks the failed one', async () => {
    const { files } = await runExportWithBrokenPage();

    assert.equal(files.get('Good.md'), '<p>Content</p>');
    assert.equal(files.get('Broken.md'), '<p><strong>Export of this page failed (HTTP 500).</strong></p>');
  });

  it('marks a page whose attachment list fails, as its diagrams are missing', async () => {
    const { files, portMsgs } = await runExportWithBrokenPage('/content/2/child/attachment');

    assert.equal(
      files.get('Broken.md'),
      '<p><strong>Export of this page is incomplete: its attachment list could not be loaded.</strong></p><p>Content</p>',
    );
    assert.equal(portMsgs.at(-1).message, 'Done! 2 pages in 1 zip, 1 page failed');
  });

  it('reports the number of failed pages when done', async () => {
    const { portMsgs } = await runExportWithBrokenPage();

    assert.deepEqual(
      { ...portMsgs.at(-1) },
      { type: 'done', message: 'Done! 2 pages in 1 zip, 1 page failed' },
    );
  });
});

describe('attachment names across pages of one export', () => {
  const PAGES = [
    { id: '1', title: 'Alice', ancestors: [] },
    { id: '2', title: 'Bob', ancestors: [] },
  ];

  it('gives same-named attachments of sibling pages their own files, also across zips', async () => {
    const files = new Map();
    const ctx = buildMockContext({
      fetch: async (url) => {
        const ok = (json) => ({ ok: true, status: 200, json: async () => json, arrayBuffer: async () => new ArrayBuffer(4) });
        if (url.includes('/rest/api/space/')) return ok({ name: 'Test Space' });
        if (url.includes('/rest/api/content?')) return ok({ results: PAGES, _links: {} });
        if (url.includes('/child/')) return ok({ results: [], _links: {} });
        if (url.includes('/download/')) return ok({});
        const id = url.match(/content\/(\d+)/)[1];
        return ok({ body: { view: { value: `<img src="/download/attachments/${id}/user-avatar">` } } });
      },
    });
    ctx.ZIP_CHUNK_SIZE = 1;
    ctx.JSZip = class {
      file(path) { files.set(path, true); }
      async generateAsync() { return new Uint8Array([0x50, 0x4b, 0x05, 0x06]); }
    };
    ctx.chrome.runtime.sendMessage = async (msg) => (
      msg.action === 'convert-html' ? { markdown: msg.html } : { ok: true, ready: true }
    );
    runInNewContext(backgroundSrc.replace('const ZIP_CHUNK_SIZE = 50;', 'const ZIP_CHUNK_SIZE = 1;') + EXPOSE_INTERNALS, ctx);
    await ctx.runExport({ postMessage() {} }, 1, 'https://wiki.example.com/x');

    assert.deepEqual([...files.keys()].filter(f => f.startsWith('images/')).sort(), ['images/user-avatar', 'images/user-avatar-2']);
  });
});

describe('buildExtractScript', () => {
  it('generates a valid bash script with correct space name and chunk count', () => {
    const ctx = buildMockContext();
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    const script = ctx.buildExtractScript('My-Space', 3);

    assert.ok(script.startsWith('#!/bin/bash'), 'should start with shebang');
    assert.ok(script.includes('FOLDER="My-Space"'), 'should set folder to space name');
    assert.ok(script.includes('mkdir -p "$FOLDER"'), 'should create target folder');
    assert.ok(script.includes('My-Space-*.zip'), 'should glob for chunk ZIPs');
    assert.ok(script.includes('unzip -o "$f" -d "$FOLDER"'), 'should extract into folder');
    assert.ok(script.includes('3 ZIPs extracted'), 'should mention chunk count');
  });

  it('includes cd to script directory for safe execution', () => {
    const ctx = buildMockContext();
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    const script = ctx.buildExtractScript('Test', 2);

    assert.ok(script.includes('cd "$(dirname "$0")"'), 'should cd to script directory');
  });
});

describe('triggerTextDownload', () => {
  it('sends base64-encoded text with text/plain mimeType', async () => {
    const ctx = buildMockContext();
    ctx._sendMessageResponses.push({ ok: true });
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    await ctx.triggerTextDownload('hello world', 'test.sh');

    const call = ctx._sendMessageCalls.find(m => m.action === 'trigger-download');
    assert.ok(call, 'should send trigger-download message');
    assert.equal(call.filename, 'test.sh');
    assert.equal(call.mimeType, 'text/plain');
    assert.equal(Buffer.from(call.base64, 'base64').toString(), 'hello world');
  });
});

describe('triggerTextDownload with non-Latin1 text', () => {
  it('sends the text UTF-8 encoded', async () => {
    const ctx = buildMockContext();
    ctx._sendMessageResponses.push({ ok: true });
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);
    const text = 'Übersicht – 🚀 Zürich';

    await ctx.triggerTextDownload(text, 'export.log');

    const call = ctx._sendMessageCalls.find(m => m.action === 'trigger-download');
    assert.equal(Buffer.from(call.base64, 'base64').toString('utf8'), text);
  });
});

describe('extract script download in multi-chunk export', () => {
  function buildMultiChunkContext(pageCount) {
    return buildMockContext({
      fetch: async (url) => {
        if (url.includes('/rest/api/space/')) {
          return { ok: true, status: 200, json: async () => ({ name: 'Test Space' }) };
        }
        if (url.includes('/rest/api/content?')) {
          const pages = [];
          for (let i = 0; i < pageCount; i++) {
            pages.push({ id: String(i), title: `Page-${i}`, ancestors: [] });
          }
          return { ok: true, status: 200, json: async () => ({ results: pages, _links: {} }) };
        }
        if (url.includes('/child/attachment')) {
          return { ok: true, status: 200, json: async () => ({ results: [] }) };
        }
        if (url.includes('/rest/api/content/')) {
          return { ok: true, status: 200, json: async () => ({ body: { view: { value: '<p>Content</p>' } } }) };
        }
        return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
      },
    });
  }

  it('downloads extract script after multi-chunk export', async () => {
    const chunkSize = 50;
    const pageCount = chunkSize + 3; // 53 pages → 2 chunks
    const ctx = buildMultiChunkContext(pageCount);

    // Responses must be interleaved in exact call order:
    // 1. ping
    // 2. chunk 1: 50 convert-html
    // 3. zip 1 trigger-download
    // 4. chunk 2: 3 convert-html
    // 5. zip 2 trigger-download
    // 6. extract script trigger-download
    ctx._sendMessageResponses.push({ ready: true });
    for (let i = 0; i < chunkSize; i++) ctx._sendMessageResponses.push({ markdown: `# Page ${i}` });
    ctx._sendMessageResponses.push({ ok: true }); // zip 1
    for (let i = chunkSize; i < pageCount; i++) ctx._sendMessageResponses.push({ markdown: `# Page ${i}` });
    ctx._sendMessageResponses.push({ ok: true }); // zip 2
    ctx._sendMessageResponses.push({ ok: true }); // extract script
    ctx._sendMessageResponses.push({ ok: true }); // log file

    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);
    const portMsgs = [];
    const port = { postMessage(m) { portMsgs.push(m); } };
    await ctx.runExport(port, 1, 'https://confluence.example.com/wiki/page');

    const err = portMsgs.find(m => m.type === 'error');
    assert.ok(!err, `export errored: ${err?.message}`);
    const downloadCalls = ctx._sendMessageCalls.filter(m => m.action === 'trigger-download');
    const zipCalls = downloadCalls.filter(m => m.filename.endsWith('.zip'));
    const scriptCalls = downloadCalls.filter(m => m.filename.endsWith('-extract.sh'));
    const logCalls = downloadCalls.filter(m => m.filename.endsWith('.log'));
    assert.equal(zipCalls.length, 2, 'should have 2 zip downloads');
    assert.equal(scriptCalls.length, 1, 'should have 1 extract script');
    assert.equal(logCalls.length, 1, 'should have 1 log download');

    const scriptCall = scriptCalls[0];
    assert.equal(scriptCall.filename, 'Test-Space-extract.sh');
    assert.equal(scriptCall.mimeType, 'text/plain');
    const scriptContent = Buffer.from(scriptCall.base64, 'base64').toString();
    assert.ok(scriptContent.includes('#!/bin/bash'));
    assert.ok(scriptContent.includes('Test-Space'));
  });

  it('does not download extract script for single-chunk export', async () => {
    const pageCount = 5; // < ZIP_CHUNK_SIZE → 1 chunk
    const ctx = buildMultiChunkContext(pageCount);

    ctx._sendMessageResponses.push({ ready: true }); // ensureOffscreenDocument ping
    for (let i = 0; i < pageCount; i++) {
      ctx._sendMessageResponses.push({ markdown: `# Page ${i}` });
    }
    ctx._sendMessageResponses.push({ ok: true }); // single zip download
    ctx._sendMessageResponses.push({ ok: true }); // log file

    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);
    const port = { postMessage() {} };
    await ctx.runExport(port, 1, 'https://confluence.example.com/wiki/page');

    const downloadCalls = ctx._sendMessageCalls.filter(m => m.action === 'trigger-download');
    const zipCalls = downloadCalls.filter(m => m.filename.endsWith('.zip'));
    const scriptCalls = downloadCalls.filter(m => m.filename.endsWith('-extract.sh'));
    assert.equal(zipCalls.length, 1, 'should have 1 zip download');
    assert.equal(scriptCalls.length, 0, 'should have no extract script');
  });
});

describe('triggerDownload — Uint8Array encoding path', () => {
  function captureZipMock(bytes) {
    return class {
      file() {}
      async generateAsync(opts) {
        assert.equal(opts?.type, 'uint8array', 'must request uint8array, not base64 (memory fix)');
        return bytes;
      }
    };
  }

  it('requests uint8array from JSZip (no full base64 held in SW)', async () => {
    const ctx = buildMockContext();
    ctx.JSZip = captureZipMock(new Uint8Array([1, 2, 3, 4]));
    ctx._sendMessageResponses.push({ ok: true });
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    await ctx.triggerDownload(new ctx.JSZip(), 'small.zip');

    const call = ctx._sendMessageCalls.find(m => m.action === 'trigger-download');
    assert.ok(call, 'should send trigger-download');
    const decoded = Buffer.from(call.base64, 'base64');
    assert.deepEqual(Array.from(decoded), [1, 2, 3, 4], 'base64 must round-trip to original bytes');
  });

  it('chunks the binary into multiple blob-chunk messages when over threshold', async () => {
    const ctx = buildMockContext();
    // Force chunking with a tiny limit; mock zip is 10 bytes
    ctx.globalThis = { __msgChunkBytes: 4 };
    const payload = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
    ctx.JSZip = captureZipMock(payload);
    // Responses: 3 blob-chunk + 1 trigger-download-from-chunks
    for (let i = 0; i < 4; i++) ctx._sendMessageResponses.push({ ok: true });
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    await ctx.triggerDownload(new ctx.JSZip(), 'big.zip');

    const chunkCalls = ctx._sendMessageCalls.filter(m => m.action === 'blob-chunk');
    assert.equal(chunkCalls.length, 3, '10 bytes / 4-byte limit = 3 chunks (4+4+2)');
    // Verify chunk boundaries decode back to original bytes
    const reassembled = Buffer.concat(chunkCalls.map(c => Buffer.from(c.chunk, 'base64')));
    assert.deepEqual(Array.from(reassembled), Array.from(payload));

    const finalCall = ctx._sendMessageCalls.find(m => m.action === 'trigger-download-from-chunks');
    assert.ok(finalCall, 'should finalize with trigger-download-from-chunks');
    assert.equal(finalCall.filename, 'big.zip');
  });
});

describe('persistent debug log', () => {
  it('downloads the current run log file at end of successful export', async () => {
    const ctx = buildMockContext({
      fetch: async (url) => {
        if (url.includes('/rest/api/space/')) return { ok: true, status: 200, json: async () => ({ name: 'Logs Space' }) };
        if (url.includes('/rest/api/content?')) return { ok: true, status: 200, json: async () => ({ results: [{ id: '1', title: 'Home', ancestors: [] }], _links: {} }) };
        if (url.includes('/child/attachment')) return { ok: true, status: 200, json: async () => ({ results: [] }) };
        if (url.includes('/rest/api/content/')) return { ok: true, status: 200, json: async () => ({ body: { view: { value: '<p>x</p>' } } }) };
        return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
      },
    });
    ctx._sendMessageResponses.push({ ready: true }, { markdown: 'x' }, { ok: true }, { ok: true });
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    await ctx.runExport({ postMessage() {} }, 1, 'https://w.example.com/p');

    const logCall = ctx._sendMessageCalls
      .filter(m => m.action === 'trigger-download')
      .find(m => m.filename.endsWith('.log'));
    assert.ok(logCall, 'should download a .log file');
    assert.equal(logCall.mimeType, 'text/plain');
    const logText = Buffer.from(logCall.base64, 'base64').toString('utf8');
    assert.ok(logText.includes('EXPORT START'), 'log should include EXPORT START marker');
    assert.ok(logText.includes('EXPORT DONE'), 'log should include EXPORT DONE marker');
  });

  it('downloads log even when export fails', async () => {
    const ctx = buildMockContext({
      fetch: async () => { throw new Error('boom'); },
    });
    ctx._sendMessageResponses.push({ ok: true }); // log
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    const portMsgs = [];
    await ctx.runExport({ postMessage(m) { portMsgs.push(m); } }, 1, 'https://w.example.com/p');

    assert.ok(portMsgs.find(m => m.type === 'error'), 'export should error');
    const logCall = ctx._sendMessageCalls
      .filter(m => m.action === 'trigger-download')
      .find(m => m.filename.endsWith('.log'));
    assert.ok(logCall, 'log should still be downloaded on crash');
    const logText = Buffer.from(logCall.base64, 'base64').toString('utf8');
    assert.ok(logText.includes('EXPORT FAILED'), 'log should record the failure');
  });

  it('recovers a prior run log from storage at start of next export', async () => {
    const ctx = buildMockContext({
      fetch: async (url) => {
        if (url.includes('/rest/api/space/')) return { ok: true, status: 200, json: async () => ({ name: 'S' }) };
        if (url.includes('/rest/api/content?')) return { ok: true, status: 200, json: async () => ({ results: [{ id: '1', title: 'H', ancestors: [] }], _links: {} }) };
        if (url.includes('/child/attachment')) return { ok: true, status: 200, json: async () => ({ results: [] }) };
        if (url.includes('/rest/api/content/')) return { ok: true, status: 200, json: async () => ({ body: { view: { value: '<p>x</p>' } } }) };
        return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
      },
    });
    // Seed storage with a prior crashed-run log
    ctx._storage.set('ceeLogBuffer', ['prev-line-1', 'prev-line-2']);
    // Responses: ping + crashed-log download + markdown + zip + current-log
    ctx._sendMessageResponses.push({ ready: true }, { ok: true }, { markdown: 'x' }, { ok: true }, { ok: true });
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    await ctx.runExport({ postMessage() {} }, 1, 'https://w.example.com/p');

    const downloads = ctx._sendMessageCalls
      .filter(m => m.action === 'trigger-download')
      .map(m => m.filename);
    const crashedLog = downloads.find(f => f.startsWith('cee-crashed-') && f.endsWith('.log'));
    assert.ok(crashedLog, `should download crashed log, got: ${downloads.join(', ')}`);
    // Storage should be cleared after recovery + post-export
    assert.equal(ctx._storage.get('ceeLogBuffer'), undefined, 'storage cleared after recovery');
  });
});

describe('fetchPageAttachments', () => {
  it('constructs correct URL with pageId and limit parameter', async () => {
    const fetchedUrls = [];
    const ctx = buildMockContext({
      fetch: async (url) => {
        fetchedUrls.push(url);
        return { ok: true, status: 200, json: async () => ({ results: [] }) };
      },
    });
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    await ctx.fetchPageAttachments('https://wiki.example.com', '42');
    assert.equal(fetchedUrls.length, 1);
    assert.equal(fetchedUrls[0], 'https://wiki.example.com/rest/api/content/42/child/attachment?limit=200');
  });

  it('returns data.results array from API response', async () => {
    const mockAttachments = [
      { title: 'arch.drawio', _links: { download: '/download/attachments/42/arch.drawio' } },
    ];
    const ctx = buildMockContext({
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ results: mockAttachments }) }),
    });
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    const result = await ctx.fetchPageAttachments('https://wiki.example.com', '42');
    assert.equal(result.length, 1);
    assert.equal(result[0].title, 'arch.drawio');
  });

  it('returns empty array when API returns no results', async () => {
    const ctx = buildMockContext({
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    });
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    const result = await ctx.fetchPageAttachments('https://wiki.example.com', '42');
    assert.ok(Array.isArray(result), 'should return an array');
    assert.equal(result.length, 0, 'should be empty');
  });

  it('throws on 401 response', async () => {
    const ctx = buildMockContext({
      fetch: async () => ({ ok: false, status: 401, json: async () => ({}) }),
    });
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    await assert.rejects(
      () => ctx.fetchPageAttachments('https://wiki.example.com', '42'),
      { message: 'Session expired. Reload Confluence and retry.' },
    );
  });
});

describe('fetchPageContent', () => {
  const BASE_URL = 'https://wiki.example.com';
  const FULL_RESPONSE = {
    body: { view: { value: '<p>x</p>' } },
    history: { createdBy: { displayName: 'Ada' }, createdDate: '2025-11-12T09:14:00.000+01:00' },
    version: { by: { displayName: 'Grace' }, when: '2026-06-03T16:02:00.000+02:00', number: 14 },
    metadata: { labels: { results: [{ name: 'release' }, { name: 'howto' }] } },
    _links: { base: BASE_URL, webui: '/display/KEY/Page' },
  };

  function setup(data, status = 200) {
    const fetchedUrls = [];
    const ctx = buildMockContext({
      fetch: async (url) => {
        fetchedUrls.push(url);
        return { ok: status === 200, status, json: async () => data };
      },
    });
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);
    return { ctx, fetchedUrls };
  }

  it('requests body, history, version and labels in a single call', async () => {
    const { ctx, fetchedUrls } = setup(FULL_RESPONSE);

    await ctx.fetchPageContent(BASE_URL, '42');

    assert.deepEqual(fetchedUrls, [
      `${BASE_URL}/rest/api/content/42?expand=body.view,history,version,metadata.labels`,
    ]);
  });

  it('maps the response to html and metadata', async () => {
    const { ctx } = setup(FULL_RESPONSE);

    const result = await ctx.fetchPageContent(BASE_URL, '42');

    // JSON round-trip: objects from the vm context have foreign prototypes.
    assert.deepEqual(JSON.parse(JSON.stringify(result)), {
      html: '<p>x</p>',
      metadata: {
        url: `${BASE_URL}/display/KEY/Page`,
        created_by: 'Ada',
        created: '2025-11-12T09:14:00.000+01:00',
        updated_by: 'Grace',
        updated: '2026-06-03T16:02:00.000+02:00',
        version: 14,
        tags: ['release', 'howto'],
      },
    });
  });

  it('leaves metadata undefined when the response lacks the fields', async () => {
    const { ctx } = setup({ body: { view: { value: '<p>x</p>' } } });

    const { html, metadata } = await ctx.fetchPageContent(BASE_URL, '42');

    assert.equal(html, '<p>x</p>');
    assert.deepEqual(Object.values(metadata).filter(v => v !== undefined), []);
  });

  it('leaves url undefined when only one link part is present', async () => {
    for (const _links of [{ base: BASE_URL }, { webui: '/display/KEY/Page' }]) {
      const { ctx } = setup({ _links });

      const { metadata } = await ctx.fetchPageContent(BASE_URL, '42');

      assert.equal(metadata.url, undefined);
    }
  });

  it('returns a failure note instead of an empty page on an error response', async () => {
    const { ctx } = setup({ message: 'No permission' }, 403);

    const { html, metadata, failedStatus } = await ctx.fetchPageContent(BASE_URL, '42');

    assert.equal(html, '<p><strong>Export of this page failed (HTTP 403).</strong></p>');
    assert.equal(failedStatus, 403);
    assert.deepEqual(Object.keys(metadata), []);
  });

  it('throws on 401 response', async () => {
    const { ctx } = setup({}, 401);

    await assert.rejects(
      () => ctx.fetchPageContent(BASE_URL, '42'),
      { message: 'Session expired. Reload Confluence and retry.' },
    );
  });
});

describe('fetchPageComments', () => {
  const COMMENT_URL = 'https://wiki.example.com/rest/api/content/42/child/comment'
    + '?location=footer&location=inline&location=resolved&depth=all'
    + '&expand=body.view,history,ancestors,extensions.inlineProperties,extensions.resolution&limit=100';

  it('constructs URL with location, depth, expand, limit and start', async () => {
    const fetchedUrls = [];
    const ctx = buildMockContext({
      fetch: async (url) => {
        fetchedUrls.push(url);
        return { ok: true, status: 200, json: async () => ({ results: [], _links: {} }) };
      },
    });
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    await ctx.fetchPageComments('https://wiki.example.com', '42');
    assert.deepEqual(fetchedUrls, [`${COMMENT_URL}&start=0`]);
  });

  it('follows pagination until no next link is present', async () => {
    const fetchedUrls = [];
    const responses = [
      { results: [{ id: '1' }, { id: '2' }], _links: { next: '/rest/api/content/42/child/comment?start=2' } },
      { results: [{ id: '3' }], _links: {} },
    ];
    const ctx = buildMockContext({
      fetch: async (url) => {
        fetchedUrls.push(url);
        const data = responses.shift();
        return { ok: true, status: 200, json: async () => data };
      },
    });
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    const result = await ctx.fetchPageComments('https://wiki.example.com', '42');
    assert.deepEqual(Array.from(result, c => c.id), ['1', '2', '3']);
    assert.deepEqual(fetchedUrls, [`${COMMENT_URL}&start=0`, `${COMMENT_URL}&start=2`]);
  });

  it('returns empty array when API returns no results', async () => {
    const ctx = buildMockContext({
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    });
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    const result = await ctx.fetchPageComments('https://wiki.example.com', '42');
    assert.equal(result.length, 0);
  });

  it('returns comments collected so far when a later request fails', async () => {
    const responses = [
      { ok: true, status: 200, json: async () => ({ results: [{ id: '1' }], _links: { next: 'x' } }) },
      { ok: false, status: 500, json: async () => { throw new SyntaxError('Unexpected token <'); } },
    ];
    const ctx = buildMockContext({ fetch: async () => responses.shift() });
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    const result = await ctx.fetchPageComments('https://wiki.example.com', '42');
    assert.deepEqual(Array.from(result, c => c.id), ['1']);
  });

  it('returns empty array when the response is not JSON', async () => {
    const ctx = buildMockContext({
      fetch: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } }),
    });
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    const result = await ctx.fetchPageComments('https://wiki.example.com', '42');
    assert.equal(result.length, 0);
  });

  it('throws on 401 response', async () => {
    const ctx = buildMockContext({
      fetch: async () => ({ ok: false, status: 401, json: async () => ({}) }),
    });
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    await assert.rejects(
      () => ctx.fetchPageComments('https://wiki.example.com', '42'),
      { message: 'Session expired. Reload Confluence and retry.' },
    );
  });
});

describe('comment section placement in page HTML', () => {
  it('adds comments after unmatched draw.io diagrams were appended', async () => {
    const ctx = buildMockContext({
      fetch: async (url) => {
        if (url.includes('/rest/api/space/')) return { ok: true, status: 200, json: async () => ({ name: 'S' }) };
        if (url.includes('/rest/api/content?')) {
          return { ok: true, status: 200, json: async () => ({ results: [{ id: '1', title: 'P', ancestors: [] }], _links: {} }) };
        }
        if (url.includes('/child/attachment')) {
          return { ok: true, status: 200, json: async () => ({ results: [
            { title: 'd.drawio', _links: { download: '/download/attachments/1/d.drawio' } },
            { title: 'd.drawio.png', _links: { download: '/download/attachments/1/d.drawio.png' } },
          ] }) };
        }
        if (url.includes('/child/comment')) return { ok: true, status: 200, json: async () => ({ results: [{ id: 'c' }] }) };
        if (url.includes('/rest/api/content/')) {
          return { ok: true, status: 200, json: async () => ({ body: { view: { value: '<p>Body</p>' } } }) };
        }
        return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1) };
      },
    });
    ctx.addCommentsToHtml = (html, comments) => (comments.length ? `${html}<h2>Comments</h2>` : html);
    ctx._sendMessageResponses.push({ ready: true }, { markdown: '' }, { ok: true }, { ok: true });
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    await ctx.runExport({ postMessage() {} }, 1, 'https://wiki.example.com/x');

    const { html } = ctx._sendMessageCalls.find(m => m.action === 'convert-html');
    assert.ok(html.indexOf('d.drawio.png') < html.indexOf('<h2>Comments</h2>'), html);
  });
});

describe('downloadDrawioDiagrams', () => {
  function makeMockZip() {
    const files = {};
    return {
      file(path, data, opts) { files[path] = { data, opts }; },
      _files: files,
    };
  }

  function makeAttachment(title, downloadPath) {
    return { title, _links: { download: downloadPath ?? `/download/attachments/1/${title}` } };
  }

  it('downloads .drawio source and .drawio.png preview into zip', async () => {
    const zip = makeMockZip();
    const fetchedUrls = [];
    const ctx = buildMockContext({
      fetch: async (url) => {
        fetchedUrls.push(url);
        return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) };
      },
    });
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    const attachments = [
      makeAttachment('arch.drawio'),
      makeAttachment('arch.drawio.png'),
    ];

    await ctx.downloadDrawioDiagrams(attachments, '<p>test</p>', 'https://wiki.example.com', 'Home', zip);

    assert.ok(zip._files['Home/images/arch.drawio'], 'should have .drawio source in zip');
    assert.ok(zip._files['Home/images/arch.drawio.png'], 'should have .drawio.png in zip');
    assert.ok(fetchedUrls.some(u => u.includes('arch.drawio.png')));
  });

  it('matches fallback .png preview when .drawio.png not found', async () => {
    const zip = makeMockZip();
    const ctx = buildMockContext({
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(4) }),
    });
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    const attachments = [
      makeAttachment('flow.drawio'),
      makeAttachment('flow.png'),
    ];

    const result = await ctx.downloadDrawioDiagrams(attachments, '<p>test</p>', 'https://wiki.example.com', '', zip);

    assert.ok(zip._files['images/flow.drawio']);
    assert.ok(zip._files['images/flow.png']);
    assert.ok(result.includes('flow.png'), 'HTML should reference the PNG');
  });

  it('skips .drawio.tmp and drawio-backup- files', async () => {
    const zip = makeMockZip();
    const ctx = buildMockContext({
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(4) }),
    });
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    const attachments = [
      makeAttachment('arch.drawio.tmp'),
      makeAttachment('drawio-backup-arch.drawio'),
    ];

    const result = await ctx.downloadDrawioDiagrams(attachments, '<p>original</p>', 'https://wiki.example.com', '', zip);

    assert.equal(Object.keys(zip._files).length, 0, 'should not download any files');
    assert.equal(result, '<p>original</p>', 'HTML should be unchanged');
  });

  it('returns unmodified HTML when no .drawio attachments exist', async () => {
    const zip = makeMockZip();
    const ctx = buildMockContext();
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    const attachments = [
      makeAttachment('readme.txt'),
      makeAttachment('photo.png'),
    ];

    const result = await ctx.downloadDrawioDiagrams(attachments, '<p>hello</p>', 'https://wiki.example.com', '', zip);
    assert.equal(result, '<p>hello</p>');
  });

  it('downloads source even when no matching PNG preview exists', async () => {
    const zip = makeMockZip();
    const ctx = buildMockContext({
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(4) }),
    });
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    const attachments = [makeAttachment('solo.drawio')];

    const result = await ctx.downloadDrawioDiagrams(attachments, '<p>test</p>', 'https://wiki.example.com', 'Page', zip);

    assert.ok(zip._files['Page/images/solo.drawio'], 'should download .drawio source');
    assert.equal(Object.keys(zip._files).length, 1, 'should only have the source file');
    assert.equal(result, '<p>test</p>', 'HTML unchanged — no PNG to reference');
  });

  it('sanitizes filenames via sanitizeZipFilename', async () => {
    const zip = makeMockZip();
    const ctx = buildMockContext({
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(4) }),
    });
    // Override sanitizeZipFilename to verify it's called
    ctx.sanitizeZipFilename = (name) => name.replace(/\s+/g, '-');
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);

    const attachments = [
      makeAttachment('my diagram.drawio'),
      makeAttachment('my diagram.drawio.png'),
    ];

    await ctx.downloadDrawioDiagrams(attachments, '<p>test</p>', 'https://wiki.example.com', '', zip);

    assert.ok(zip._files['images/my-diagram.drawio'], 'source filename should be sanitized');
    assert.ok(zip._files['images/my-diagram.drawio.png'], 'PNG filename should be sanitized');
  });
});

describe('downloadAttachments', () => {
  const BASE_URL = 'https://wiki.example.com';

  function makeMockZip() {
    const files = {};
    return {
      file(path, data) { files[path] = data; },
      _files: files,
    };
  }

  async function runDownload(html, { failing = [], reserved = new Map(), zip = makeMockZip() } = {}) {
    const fetched = [];
    const ctx = buildMockContext({
      fetch: async (url) => {
        fetched.push(url);
        const ok = !failing.some(part => url.includes(part));
        return { ok, status: ok ? 200 : 404, arrayBuffer: async () => new ArrayBuffer(4) };
      },
    });
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);
    const result = await ctx.downloadAttachments(html, BASE_URL, 'Home', zip, reserved);
    const links = [...result.matchAll(/ src="\.\/([^"]+)"/g)].map(m => `Home/${m[1]}`);
    return { result, links, fetched, files: Object.keys(zip._files) };
  }

  it('links an image with identical src and data-image-src to the file it writes', async () => {
    const url = '/download/attachments/42/shot.png?version=1&api=v2';
    const { links, files } = await runDownload(`<img src="${url}" data-image-src="${url}">`);

    assert.deepEqual(files, ['Home/images/shot.png']);
    assert.deepEqual(links, ['Home/images/shot.png']);
  });

  it('writes one file for an image embedded twice on the same page', async () => {
    const url = '/download/attachments/42/shot.png?version=1';
    const { links, files } = await runDownload(`<img src="${url}"><p>x</p><img src="${url}">`);

    assert.deepEqual(files, ['Home/images/shot.png']);
    assert.deepEqual(links, ['Home/images/shot.png', 'Home/images/shot.png']);
  });

  it('links two distinct attachments with the same filename to their own files', async () => {
    const { links, files } = await runDownload(
      '<img src="/download/attachments/1/shot.png"><img src="/download/attachments/2/shot.png">',
    );

    assert.deepEqual(files, ['Home/images/shot.png', 'Home/images/shot-2.png']);
    assert.deepEqual(links, ['Home/images/shot.png', 'Home/images/shot-2.png']);
  });

  it('keeps the files of pages in the same folder apart when they share a registry', async () => {
    const zip = makeMockZip();
    const reserved = new Map();
    const first = await runDownload('<img src="/download/attachments/1/user-avatar">', { zip, reserved });
    const second = await runDownload('<img src="/download/attachments/2/user-avatar">', { zip, reserved });
    const again = await runDownload('<img src="/download/attachments/1/user-avatar?version=3">', { zip, reserved });

    assert.deepEqual(first.links, ['Home/images/user-avatar']);
    assert.deepEqual(second.links, ['Home/images/user-avatar-2']);
    assert.deepEqual(again.links, ['Home/images/user-avatar']);
    assert.deepEqual(Object.keys(zip._files), ['Home/images/user-avatar', 'Home/images/user-avatar-2']);
  });

  it('keeps the original link when the attachment cannot be downloaded', async () => {
    const url = '/download/attachments/42/gone.png?version=1';
    const { result, files } = await runDownload(`<img src="${url}">`, { failing: ['gone.png'] });

    assert.equal(result, `<img src="${url}">`);
    assert.deepEqual(files, []);
  });

  it('exports the full-size image instead of the thumbnail in src', async () => {
    const { links, fetched, files } = await runDownload(
      '<img src="/download/thumbnails/42/shot.png?version=1&api=v2"'
      + ' data-image-src="/download/attachments/42/shot.png?version=1&api=v2">',
    );

    assert.deepEqual(files, ['Home/images/shot.png']);
    assert.deepEqual(fetched, [`${BASE_URL}/download/attachments/42/shot.png`]);
    assert.deepEqual(links, ['Home/images/shot.png']);
  });

  it('writes one file for a resized image whose src differs from data-image-src', async () => {
    const { links, files } = await runDownload(
      '<img src="/download/attachments/42/shot.png?version=1&width=400"'
      + ' data-image-src="/download/attachments/42/shot.png?version=1">',
    );

    assert.deepEqual(files, ['Home/images/shot.png']);
    assert.deepEqual(links, ['Home/images/shot.png']);
  });
});

describe('exportPlantumlDiagrams', () => {
  const PNG_BYTES = [0x89, 0x50, 0x4e, 0x47];
  const PNG_BASE64 = Buffer.from(PNG_BYTES).toString('base64');

  function svgFor(title) {
    return `&lt;svg xmlns=&quot;http://www.w3.org/2000/svg&quot; width=&quot;10px&quot; height=&quot;10px&quot;&gt;&lt;text&gt;${title}&lt;/text&gt;&lt;/svg&gt;`;
  }

  function macro(id, name, title) {
    return `<div class="plantuml-macro"><div id="viewer-${id}"></div>`
      + `<script>//<![CDATA[ createViewer('${id}', '${name}', 'fit', 'bottom', \`${svgFor(title)}\`); //]]></script></div>`;
  }

  function makeMockZip() {
    const files = {};
    return { file(path, data) { files[path] = data; }, _files: files };
  }

  function setup({ render } = {}) {
    const renders = [];
    const ctx = buildMockContext();
    ctx.chrome.runtime.sendMessage = async (msg) => {
      renders.push(msg);
      return render ? render(msg, renders.length) : { base64: PNG_BASE64 };
    };
    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);
    return { ctx, renders };
  }

  it('writes svg and png per diagram and links the png to the svg', async () => {
    const { ctx } = setup();
    const zip = makeMockZip();
    const html = `<p>a</p>${macro('id1', 'flow-a', 'A')}${macro('id2', 'flow-b', 'B')}`;

    const result = await ctx.exportPlantumlDiagrams(html, '100', 'Home', zip, new Map());

    assert.deepEqual(Object.keys(zip._files).sort(), [
      'Home/images/flow-a.png', 'Home/images/flow-a.svg', 'Home/images/flow-b.png', 'Home/images/flow-b.svg',
    ]);
    assert.deepEqual([...zip._files['Home/images/flow-a.png']], PNG_BYTES);
    assert.ok(zip._files['Home/images/flow-a.svg'].startsWith('<svg'));
    assert.ok(result.includes('<a href="./images/flow-a.svg"><img data-plantuml-id="id1" alt="flow-a" src="./images/flow-a.png"></a>'));
    assert.ok(!result.includes('createViewer'));
  });

  it('gives diagrams with the same name distinct files', async () => {
    const { ctx } = setup();
    const zip = makeMockZip();

    await ctx.exportPlantumlDiagrams(`${macro('id1', 'flow', 'A')}${macro('id2', 'flow', 'B')}`, '100', 'Home', zip, new Map());

    assert.deepEqual(Object.keys(zip._files).sort(), [
      'Home/images/flow-2.png', 'Home/images/flow-2.svg', 'Home/images/flow.png', 'Home/images/flow.svg',
    ]);
  });

  it('names an unnamed diagram plantuml-<n>', async () => {
    const { ctx } = setup();
    const zip = makeMockZip();

    await ctx.exportPlantumlDiagrams(macro('id1', '', 'A'), '100', '', zip, new Map());

    assert.ok('images/plantuml-1.svg' in zip._files);
  });

  it('keeps names of different pages in one folder apart', async () => {
    const { ctx } = setup();
    const zip = makeMockZip();
    const reserved = new Map();

    await ctx.exportPlantumlDiagrams(macro('id1', 'flow', 'A'), '100', 'Home', zip, reserved);
    await ctx.exportPlantumlDiagrams(macro('id2', 'flow', 'B'), '101', 'Home', zip, reserved);

    assert.ok('Home/images/flow.svg' in zip._files && 'Home/images/flow-2.svg' in zip._files);
  });

  it('embeds the svg when the png render reports an error', async () => {
    const { ctx } = setup({ render: () => ({ error: 'SVG could not be loaded' }) });
    const zip = makeMockZip();

    const result = await ctx.exportPlantumlDiagrams(macro('id1', 'flow', 'A'), '100', 'Home', zip, new Map());

    assert.deepEqual(Object.keys(zip._files), ['Home/images/flow.svg']);
    assert.ok(result.includes('<img data-plantuml-id="id1" alt="flow" src="./images/flow.svg">'));
    assert.ok(!result.includes('<a href'));
  });

  it('embeds the svg when the offscreen document never answers', async () => {
    const { ctx } = setup({ render: () => undefined });
    const zip = makeMockZip();

    const result = await ctx.exportPlantumlDiagrams(macro('id1', 'flow', 'A'), '100', 'Home', zip, new Map());

    assert.deepEqual(Object.keys(zip._files), ['Home/images/flow.svg']);
    assert.ok(result.includes('src="./images/flow.svg"'));
  });

  it('returns pages without diagrams unchanged and renders nothing', async () => {
    const { ctx, renders } = setup();
    const zip = makeMockZip();

    const result = await ctx.exportPlantumlDiagrams('<p>plain</p>', '100', 'Home', zip, new Map());

    assert.equal(result, '<p>plain</p>');
    assert.deepEqual(Object.keys(zip._files), []);
    assert.equal(renders.length, 0);
  });
});

describe('linked design export', () => {
  const MURAL_URL = 'https://app.mural.co/t/acme/m/acme/1700000000001/abc';
  const FIGMA_URL = 'https://www.figma.com/design/AbC123/My-File';
  const link = href => `<p><a href="${href}">d</a></p>`;
  const file = (name) => ({ name, bytes: new Uint8Array([1, 2, 3]) });

  async function runDesignExport({ pages, bodies, designs = true, chunkSize = 50, mural, figma, sessions } = {}) {
    const files = new Map();
    const portMsgs = [];
    const calls = { mural: [], figma: [], sessions: [] };
    const ctx = buildMockContext({
      fetch: async (url) => {
        const ok = (json) => ({ ok: true, status: 200, json: async () => json, arrayBuffer: async () => new ArrayBuffer(0) });
        if (url.includes('/rest/api/space/')) return ok({ name: 'Test Space' });
        if (url.includes('/rest/api/content?')) return ok({ results: pages, _links: {} });
        if (url.includes('/child/')) return ok({ results: [], _links: {} });
        const id = url.match(/content\/(\d+)/)[1];
        return ok({ body: { view: { value: bodies[id] } } });
      },
    });
    ctx.JSZip = class {
      file(path, content) { files.set(path, content); }
      async generateAsync() { return new Uint8Array([0x50, 0x4b, 0x05, 0x06]); }
    };
    ctx.chrome.runtime.sendMessage = async (msg) => {
      ctx._sendMessageCalls.push(msg);
      return msg.action === 'convert-html' ? { markdown: msg.html } : { ok: true, ready: true };
    };
    for (const name of ['utils.js', 'designs.js', 'design-output.js']) {
      runInNewContext(readFileSync(join(__dir, '../../', name), 'utf8'), ctx);
    }
    ctx.buildFrontmatter = () => '';
    ctx.ensureDesignSessions = async (tools) => {
      calls.sessions.push([...tools]);
      return Object.fromEntries(tools.map(t => [t, sessions?.[t] ?? { tabId: 7, signedIn: true }]));
    };
    ctx.exportMuralBoard = async (tabId, group) => { calls.mural.push(group.key); return mural ? mural(group) : [file('board.pdf'), file('board.png')]; };
    ctx.exportFigmaFile = async (tabId, group) => { calls.figma.push(group.key); return figma ? figma(group) : [file('f.fig')]; };
    const src = backgroundSrc.replace('const ZIP_CHUNK_SIZE = 50;', `const ZIP_CHUNK_SIZE = ${chunkSize};`);
    runInNewContext(src + EXPOSE_INTERNALS, ctx);
    await ctx.runExport({ postMessage(m) { portMsgs.push(m); } }, 1, 'https://wiki.example.com/x', 'space', designs);
    const log = ctx._sendMessageCalls.filter(m => m.filename?.endsWith('-export.log'))
      .map(m => Buffer.from(m.base64, 'base64').toString('utf8')).join('');
    return { files, portMsgs, calls, log };
  }

  const PAGES = [{ id: '1', title: 'A', ancestors: [] }, { id: '2', title: 'B', ancestors: [] }];
  const BOARD_BODIES = { 1: link(MURAL_URL), 2: link(`${MURAL_URL}?wid=0-1`) };

  it('leaves the export unchanged when the option is off', async () => {
    const { files, calls, portMsgs } = await runDesignExport({ pages: PAGES, bodies: BOARD_BODIES, designs: false });

    assert.deepEqual([...files.keys()].sort(), ['A.md', 'B.md']);
    assert.equal(files.get('A.md'), link(MURAL_URL));
    assert.deepEqual(calls, { mural: [], figma: [], sessions: [] });
    assert.equal(portMsgs.at(-1).message, 'Done! 2 pages in 1 zip');
  });

  it('exports a board linked from two pages once and links both pages to it', async () => {
    const { files, calls } = await runDesignExport({ pages: PAGES, bodies: BOARD_BODIES });

    assert.deepEqual(calls.mural, ['acme/1700000000001']);
    assert.ok(files.has('designs/mural-1700000000001/board.pdf'));
    assert.ok(files.has('designs/mural-1700000000001/board.png'));
    assert.match(files.get('A.md'), /<a href="designs\/mural-1700000000001">\(local copy\)<\/a>/);
    assert.match(files.get('B.md'), /<a href="designs\/mural-1700000000001">\(local copy\)<\/a>/);
  });

  it('checks the login of only the tools that are linked', async () => {
    const { calls } = await runDesignExport({ pages: PAGES, bodies: BOARD_BODIES });

    assert.deepEqual(calls.sessions.flat(), ['mural']);
  });

  it('stores a design next to the first page that links it and links later pages relatively', async () => {
    const pages = [{ id: '1', title: 'A', ancestors: [{ title: 'Home' }] }, { id: '2', title: 'B', ancestors: [] }];
    const { files } = await runDesignExport({ pages, bodies: BOARD_BODIES });
    const stored = [...files.keys()].find(f => f.endsWith('board.pdf'));
    const folder = stored.slice(0, stored.lastIndexOf('/'));

    assert.match(stored, /^Home\/.*designs\/mural-1700000000001\/board\.pdf$/);
    assert.match(files.get('B.md'), new RegExp(`<a href="${folder.replace(/\//g, '\\/')}">\\(local copy\\)`));
  });

  it('exports a design linked from pages in different zip chunks once', async () => {
    const { files, calls } = await runDesignExport({ pages: PAGES, bodies: BOARD_BODIES, chunkSize: 1 });

    assert.equal(calls.mural.length, 1);
    assert.match(files.get('B.md'), /\(local copy\)/);
  });

  it('keeps the original link of a failed design, finishes the export and counts it', async () => {
    const mural = async () => { throw new Error('menu changed'); };
    const { files, portMsgs, log } = await runDesignExport({ pages: PAGES, bodies: BOARD_BODIES, mural });

    assert.equal(files.get('A.md'), link(MURAL_URL));
    assert.equal(portMsgs.at(-1).message, 'Done! 2 pages in 1 zip, 1 design failed');
    assert.match(log, /design failed.*mural:acme\/1700000000001.*menu changed/);
  });

  it('skips all designs of a signed-out tool and says so in the log', async () => {
    const bodies = { 1: link(MURAL_URL) + link(`${MURAL_URL.replace('1700000000001', '1700000000002')}`), 2: link(FIGMA_URL) };
    const { calls, portMsgs, log, files } = await runDesignExport({
      pages: PAGES, bodies, sessions: { mural: { tabId: 7, signedIn: false } },
    });

    assert.deepEqual(calls.mural, []);
    assert.deepEqual(calls.figma, ['AbC123']);
    assert.ok(files.has('designs/figma-My-File/f.fig'));
    assert.equal(portMsgs.at(-1).message, 'Done! 2 pages in 1 zip, 2 designs failed');
    assert.match(log, /not signed in to mural/i);
  });

  it('treats a failing session check as signed out', async () => {
    const ctxBodies = { 1: link(MURAL_URL), 2: '<p>x</p>' };
    const { portMsgs } = await runDesignExport({
      pages: PAGES, bodies: ctxBodies, sessions: { get mural() { throw new Error('tab gone'); } },
    });

    assert.equal(portMsgs.at(-1).message, 'Done! 2 pages in 1 zip, 1 design failed');
  });

  it('keeps the files of a partly failed board, links it and counts it', async () => {
    const mural = () => Object.assign([file('board.pdf')], { failures: [{ name: 'board.png', error: new Error('timeout') }] });
    const { files, portMsgs, log } = await runDesignExport({ pages: PAGES, bodies: BOARD_BODIES, mural });

    assert.ok(files.has('designs/mural-1700000000001/board.pdf'));
    assert.match(files.get('A.md'), /\(local copy\)/);
    assert.equal(portMsgs.at(-1).message, 'Done! 2 pages in 1 zip, 1 design failed');
    assert.match(log, /board\.png.*timeout/);
  });

  it('logs Figma pages without frames but does not count them as failures', async () => {
    const figma = () => Object.assign([file('f.fig')], { skipped: ['Cover'] });
    const { portMsgs, log } = await runDesignExport({ pages: PAGES, bodies: { 1: link(FIGMA_URL), 2: '' }, figma });

    assert.equal(portMsgs.at(-1).message, 'Done! 2 pages in 1 zip');
    assert.match(log, /Cover/);
  });

  it('numbers design progress', async () => {
    const { portMsgs } = await runDesignExport({ pages: PAGES, bodies: { 1: link(MURAL_URL) + link(FIGMA_URL), 2: '' } });

    assert.deepEqual(portMsgs.map(m => m.message).filter(m => /^Exporting design/.test(m)),
      ['Exporting design 1/2', 'Exporting design 2/2']);
  });

  it('gives same-named files of different designs their own paths', async () => {
    const { files } = await runDesignExport({ pages: PAGES, bodies: { 1: link(FIGMA_URL), 2: '' }, figma: () => [file('x.pdf'), file('x.pdf')] });

    assert.ok(files.has('designs/figma-My-File/x.pdf') && files.has('designs/figma-My-File/x-2.pdf'));
  });
});
