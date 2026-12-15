import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const __dir = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(__dir, '../../download-capture.js'), 'utf8');

const TAB_ID = 7;
const SHORT_TIMEOUT_MS = 50;
const OVER_LIMIT_BYTES = 300 * 1024 * 1024;
const SLICE_BYTES = 4 * 1024 * 1024;
const BLOB_URL = 'blob:https://app.example/1';
const HOOK_KEY = '__ceeDownloadCapture';

class FakeAnchor {
  constructor(href, download) {
    this.href = href;
    this.download = download ?? '';
    this.clicked = 0;
  }
  hasAttribute(name) { return name === 'download' && this.download !== ''; }
}
FakeAnchor.prototype.click = function () { this.clicked++; };

function makePage() {
  const created = new Map();
  const URLfake = {
    createObjectURL(blob) { const u = `blob:https://app.example/${created.size + 1}`; created.set(u, blob); return u; },
  };
  return { window: {}, URL: URLfake, HTMLAnchorElement: FakeAnchor, Blob, created };
}

function load({ page = makePage(), downloads, fetchImpl } = {}) {
  const ctx = {
    ...page, Map, Promise, Uint8Array, Number, Error, Math, String, Object, Array,
    atob, btoa, clearTimeout, setTimeout, URLReal: URL,
    fetch: fetchImpl ?? (async () => { throw new Error('no fetch'); }),
    chrome: {
      scripting: {
        // The page functions run in the same context as the fake window.
        executeScript: async ({ func, args }) => [{ result: await func(...args) }],
      },
      downloads,
    },
  };
  ctx.URL = class extends URL {};
  ctx.URL.createObjectURL = page.URL.createObjectURL;
  page.URL = ctx.URL;
  runInNewContext(`${src}\nthis.captureDownload = captureDownload;
this.CaptureTimeoutError = CaptureTimeoutError; this.CaptureTooLargeError = CaptureTooLargeError;`, ctx);
  return { ctx, page };
}

function fakeDownloads() {
  const listeners = new Set();
  const cancelled = [];
  const erased = [];
  return {
    listeners, cancelled, erased,
    onCreated: {
      addListener: (l) => listeners.add(l),
      removeListener: (l) => listeners.delete(l),
    },
    cancel: async (id) => { cancelled.push(id); },
    erase: async (q) => { erased.push(q.id); },
    fire(item) { [...listeners].forEach((l) => l(item)); },
  };
}

function bytesOf(length) {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = (i * 31 + 7) % 256;
  return bytes;
}

// Simulates the app: creates a blob URL and clicks a download anchor.
function clickBlobDownload(page, bytes, name) {
  const url = page.URL.createObjectURL(new Blob([bytes]));
  const anchor = new FakeAnchor(url, name);
  anchor.click();
  return anchor;
}

describe('captureDownload', () => {
  it('returns exact bytes and name of a blob download without clicking for real', async () => {
    const { ctx, page } = load({ downloads: fakeDownloads() });
    const bytes = bytesOf(1000);
    let anchor;
    const result = await ctx.captureDownload(TAB_ID, async () => {
      anchor = clickBlobDownload(page, bytes, 'board.csv');
    });
    assert.equal(result.name, 'board.csv');
    assert.deepEqual([...result.bytes], [...bytes]);
    assert.equal(anchor.clicked, 0);
  });

  it('reassembles a file larger than one slice', async () => {
    const { ctx, page } = load({ downloads: fakeDownloads() });
    const bytes = bytesOf(SLICE_BYTES * 2 + 123);
    const result = await ctx.captureDownload(TAB_ID, async () => {
      clickBlobDownload(page, bytes, 'big.zip');
    });
    assert.equal(result.bytes.length, bytes.length);
    assert.ok(Buffer.from(result.bytes).equals(Buffer.from(bytes)));
  });

  it('lets anchors without blob href or download name click normally', async () => {
    const { ctx, page } = load({ downloads: fakeDownloads() });
    const plain = new FakeAnchor('https://x/y', 'a.txt');
    const noName = new FakeAnchor(BLOB_URL);
    await ctx.captureDownload(TAB_ID, async () => {
      plain.click();
      noName.click();
      clickBlobDownload(page, bytesOf(3), 'ok.bin');
    });
    assert.equal(plain.clicked, 1);
    assert.equal(noName.clicked, 1);
  });

  it('removes the hooks after a capture', async () => {
    const { ctx, page } = load({ downloads: fakeDownloads() });
    const origClick = FakeAnchor.prototype.click;
    const origCreate = page.URL.createObjectURL;
    await ctx.captureDownload(TAB_ID, async () => { clickBlobDownload(page, bytesOf(3), 'a'); });
    assert.equal(FakeAnchor.prototype.click, origClick);
    assert.equal(page.URL.createObjectURL, origCreate);
    assert.equal(page.window[HOOK_KEY], undefined);
  });

  it('rejects on timeout and leaves no hook or listener behind', async () => {
    const downloads = fakeDownloads();
    const { ctx, page } = load({ downloads });
    const origClick = FakeAnchor.prototype.click;
    await assert.rejects(
      ctx.captureDownload(TAB_ID, async () => {}, SHORT_TIMEOUT_MS),
      (e) => e.name === 'CaptureTimeoutError',
    );
    assert.equal(FakeAnchor.prototype.click, origClick);
    assert.equal(page.window[HOOK_KEY], undefined);
    assert.equal(downloads.listeners.size, 0);
  });

  it('rejects when the trigger fails and cleans up', async () => {
    const downloads = fakeDownloads();
    const { ctx, page } = load({ downloads });
    await assert.rejects(
      ctx.captureDownload(TAB_ID, async () => { throw new Error('click failed'); }),
      /click failed/,
    );
    assert.equal(page.window[HOOK_KEY], undefined);
    assert.equal(downloads.listeners.size, 0);
  });

  it('rejects a blob above the size limit without transferring it', async () => {
    const { ctx, page } = load({ downloads: fakeDownloads() });
    let sliced = false;
    await assert.rejects(
      ctx.captureDownload(TAB_ID, async () => {
        const blob = new Blob([bytesOf(3)]);
        Object.defineProperty(blob, 'size', { value: OVER_LIMIT_BYTES });
        blob.slice = () => { sliced = true; };
        new FakeAnchor(page.URL.createObjectURL(blob), 'huge.fig').click();
      }),
      (e) => e.name === 'CaptureTooLargeError',
    );
    assert.equal(sliced, false);
    assert.equal(page.window[HOOK_KEY], undefined);
  });

  it('captures an http download, cancels the browser save and reads name from the header', async () => {
    const downloads = fakeDownloads();
    const body = bytesOf(500);
    const fetchImpl = async (url) => {
      assert.equal(url, 'https://files.example/a/signed?x=1');
      return new Response(body, { headers: { 'content-disposition': 'attachment; filename="PI2606_1.pdf"' } });
    };
    const { ctx } = load({ downloads, fetchImpl });
    const result = await ctx.captureDownload(TAB_ID, async () => {
      downloads.fire({ id: 42, url: 'https://files.example/a/signed?x=1', filename: '' });
    });
    assert.equal(result.name, 'PI2606_1.pdf');
    assert.deepEqual([...result.bytes], [...body]);
    assert.deepEqual(downloads.cancelled, [42]);
    assert.deepEqual(downloads.erased, [42]);
    assert.equal(downloads.listeners.size, 0);
  });

  it('falls back to the suggested file name, then the URL name', async () => {
    const downloads = fakeDownloads();
    const fetchImpl = async () => new Response(bytesOf(2));
    const { ctx } = load({ downloads, fetchImpl });
    const first = await ctx.captureDownload(TAB_ID, async () => {
      downloads.fire({ id: 1, url: 'https://f.example/x/y.pdf', filename: '/Users/me/Downloads/Suggested.pdf' });
    });
    assert.equal(first.name, 'Suggested.pdf');
    const second = await ctx.captureDownload(TAB_ID, async () => {
      downloads.fire({ id: 2, url: 'https://f.example/x/My%20File.pdf', filename: '' });
    });
    assert.equal(second.name, 'My File.pdf');
  });

  it('ignores blob: downloads in the downloads listener', async () => {
    const downloads = fakeDownloads();
    const { ctx } = load({ downloads });
    await assert.rejects(
      ctx.captureDownload(TAB_ID, async () => {
        downloads.fire({ id: 5, url: BLOB_URL, filename: 'x' });
      }, SHORT_TIMEOUT_MS),
      (e) => e.name === 'CaptureTimeoutError',
    );
    assert.deepEqual(downloads.cancelled, []);
  });
});
