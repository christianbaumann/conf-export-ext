import { test, expect } from './fixtures.js';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const STUB_HTML = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), 'stubs/download-stub.html'), 'utf8');
const STUB_URL = 'http://design.stub/';
const HTTPS_FILE_URL = 'http://files.stub/export/Board-2.pdf';
const SMALL_LENGTH = 1500;
const LARGE_LENGTH = 5 * 1024 * 1024 + 17;
const HTTPS_FILE_LENGTH = 700;
const SHORT_TIMEOUT_MS = 800;
const TEST_TIMEOUT_MS = 30000;

function pattern(length) {
  const bytes = Buffer.alloc(length);
  for (let i = 0; i < length; i++) bytes[i] = (i * 31 + 7) % 256;
  return bytes;
}

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

async function openStub(context) {
  await context.route(`${STUB_URL}**`, (route) => route.fulfill({ contentType: 'text/html', body: STUB_HTML }));
  await context.route(HTTPS_FILE_URL, (route) => route.fulfill({
    contentType: 'application/pdf',
    headers: { 'content-disposition': 'attachment; filename="Board-2.pdf"' },
    body: pattern(HTTPS_FILE_LENGTH),
  }));
  const page = await context.newPage();
  await page.goto(STUB_URL);
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker');
  return { page, sw };
}

// Runs captureDownload in the service worker, clicking `buttonId` as the trigger.
function capture(sw, buttonId, timeoutMs) {
  return sw.evaluate(async ({ buttonId, timeoutMs }) => {
    const [tab] = await chrome.tabs.query({ url: 'http://design.stub/*' });
    const click = (id) => { document.getElementById(id).click(); };
    const trigger = () => chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func: click, args: [buttonId] });
    try {
      const { name, bytes } = await captureDownload(tab.id, trigger, timeoutMs);
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const sha = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
      return { name, length: bytes.length, sha };
    } catch (e) {
      return { error: e.name };
    }
  }, { buttonId, timeoutMs });
}

const savedDownloads = (sw) => sw.evaluate(() => chrome.downloads.search({}).then((items) => items.length));

test.describe('captureDownload', () => {
  test.setTimeout(TEST_TIMEOUT_MS);

  test('returns bytes and name of a blob download without saving it', async ({ context }) => {
    const { page, sw } = await openStub(context);
    const downloadEvents = [];
    page.on('download', (d) => downloadEvents.push(d.suggestedFilename()));
    const result = await capture(sw, 'blob-small');
    expect(result).toEqual({ name: 'Board-1.csv', length: SMALL_LENGTH, sha: sha256(pattern(SMALL_LENGTH)) });
    expect(downloadEvents).toEqual([]);
    expect(await savedDownloads(sw)).toBe(0);
  });

  test('transfers a file larger than one slice intact', async ({ context }) => {
    const { sw } = await openStub(context);
    const result = await capture(sw, 'blob-large');
    expect(result).toEqual({ name: 'Big File.zip', length: LARGE_LENGTH, sha: sha256(pattern(LARGE_LENGTH)) });
  });

  test('captures an http download and cancels the browser save', async ({ context }) => {
    const { sw } = await openStub(context);
    const result = await capture(sw, 'https-file');
    expect(result).toEqual({ name: 'Board-2.pdf', length: HTTPS_FILE_LENGTH, sha: sha256(pattern(HTTPS_FILE_LENGTH)) });
    expect(await savedDownloads(sw)).toBe(0);
  });

  test('rejects on timeout and removes the page hooks', async ({ context }) => {
    const { page, sw } = await openStub(context);
    const result = await capture(sw, 'nothing', SHORT_TIMEOUT_MS);
    expect(result).toEqual({ error: 'CaptureTimeoutError' });
    const hooks = await page.evaluate(() => ({
      state: window.__ceeDownloadCapture,
      click: HTMLAnchorElement.prototype.click.toString(),
      create: URL.createObjectURL.toString(),
    }));
    expect(hooks.state).toBeUndefined();
    expect(hooks.click).toContain('[native code]');
    expect(hooks.create).toContain('[native code]');
  });
});
