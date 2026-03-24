import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const __dir = dirname(fileURLToPath(import.meta.url));
const backgroundSrc = readFileSync(join(__dir, '../../background.js'), 'utf8');

const EXPOSE_INTERNALS = `
this.htmlToMarkdown = htmlToMarkdown;
this.ensureOffscreenDocument = ensureOffscreenDocument;
this.runExport = runExport;
this.safePostMessage = safePostMessage;
this.buildExtractScript = buildExtractScript;
this.triggerTextDownload = triggerTextDownload;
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

  const ctx = {
    importScripts() {},
    console: { log() {}, warn() {} },
    performance: { now: () => 0 },
    setTimeout(fn) { fn(); return 0; },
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
    },

    // Globals normally loaded via importScripts
    JSZip: class {
      file() {}
      async generateAsync() { return 'base64data'; }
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

    // Test inspection helpers
    _sendMessageResponses: sendMessageResponses,
    _sendMessageCalls: sendMessageCalls,
    _hasDocumentResults: hasDocumentResults,
    _createDocumentCalls: createDocumentCalls,
    _onConnectListeners: onConnectListeners,
    _intervals: intervals,
    _clearedIntervals: clearedIntervals,
  };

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
        if (url.includes('/rest/api/content/')) {
          return { ok: true, status: 200, json: async () => ({ body: { view: { value: '<p>Hello</p>' } } }) };
        }
        return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
      },
    });
    // Responses for ensureOffscreenDocument ping + convert-html + trigger-download
    ctx._sendMessageResponses.push(
      { ready: true },
      { markdown: '# Home' },
      { ok: true },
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

    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);
    const port = { postMessage() {} };
    await ctx.runExport(port, 1, 'https://confluence.example.com/wiki/page');

    const downloadCalls = ctx._sendMessageCalls.filter(m => m.action === 'trigger-download');
    assert.equal(downloadCalls.length, 3, 'should have 2 zip downloads + 1 script download');

    const scriptCall = downloadCalls[2];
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

    runInNewContext(backgroundSrc + EXPOSE_INTERNALS, ctx);
    const port = { postMessage() {} };
    await ctx.runExport(port, 1, 'https://confluence.example.com/wiki/page');

    const downloadCalls = ctx._sendMessageCalls.filter(m => m.action === 'trigger-download');
    assert.equal(downloadCalls.length, 1, 'should have only 1 zip download, no script');
    assert.ok(downloadCalls[0].filename.endsWith('.zip'), 'should be a zip file');
  });
});
