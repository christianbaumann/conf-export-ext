import { test, expect } from './fixtures.js';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const STUB_HTML = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), 'stubs/mural.html'), 'utf8');
const BOARD_URL = 'http://mural.stub/t/acme/m/acme/1/abc';
const PDF_URL = 'http://files.stub/export/PI-1.pdf';
const PDF_LENGTH = 900;
const FILE_SPECS = {
  'board.pdf': { seed: 1, length: PDF_LENGTH },
  'board.png': { seed: 2, length: 1200 },
  'board-data.zip': { seed: 3, length: 1500 },
  'stickies.csv': { seed: 4, length: 600 },
};
const TEST_TIMEOUT_MS = 90000;
const SHORT_TIMEOUT_MS = 1500;

function pattern(seed, length) {
  const bytes = Buffer.alloc(length);
  for (let i = 0; i < length; i++) bytes[i] = (i * 31 + seed) % 256;
  return bytes;
}

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const expectedFiles = (names) => names.map((name) => ({
  name, length: FILE_SPECS[name].length, sha: sha256(pattern(FILE_SPECS[name].seed, FILE_SPECS[name].length)),
}));

async function openStub(context) {
  await context.route('http://mural.stub/**', (route) => route.fulfill({ contentType: 'text/html', body: STUB_HTML }));
  await context.route(PDF_URL, (route) => route.fulfill({
    contentType: 'application/pdf',
    headers: { 'content-disposition': 'attachment; filename="PI-1.pdf"' },
    body: pattern(FILE_SPECS['board.pdf'].seed, PDF_LENGTH),
  }));
  const page = await context.newPage();
  await page.goto('http://mural.stub/');
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker');
  return { page, sw };
}

// Runs exportMuralBoard in the service worker against the stub with the given query.
function exportBoard(sw, query = '') {
  return sw.evaluate(async ({ url }) => {
    const [tab] = await chrome.tabs.query({ url: 'http://mural.stub/*' });
    try {
      const files = await exportMuralBoard(tab.id, { tool: 'mural', key: 'acme/1', name: '', url });
      const described = [];
      for (const { name, bytes } of files) {
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        const sha = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
        described.push({ name, length: bytes.length, sha });
      }
      return { files: described, failures: files.failures.map((f) => ({ name: f.name, error: f.error.name })) };
    } catch (e) {
      return { error: e.name };
    }
  }, { url: `${BOARD_URL}${query}` });
}

test.describe('exportMuralBoard', () => {
  test.setTimeout(TEST_TIMEOUT_MS);

  test('returns the four formats after rejecting the cookie banner', async ({ context }) => {
    const { sw } = await openStub(context);
    const result = await exportBoard(sw);
    expect(result.files).toEqual(expectedFiles(['board.pdf', 'board.png', 'board-data.zip', 'stickies.csv']));
    expect(result.failures).toEqual([]);
  });

  test('works when no cookie banner is shown', async ({ context }) => {
    const { sw } = await openStub(context);
    const result = await exportBoard(sw, '?banner=0');
    expect(result.files.map((f) => f.name)).toEqual(['board.pdf', 'board.png', 'board-data.zip', 'stickies.csv']);
    expect(result.failures).toEqual([]);
  });

  test('returns the other three formats when one format delivers nothing', async ({ context }) => {
    const { sw } = await openStub(context);
    await sw.evaluate(() => { MURAL_FORMATS.forEach((f) => { f.timeoutMs = 1500; }); });
    const result = await exportBoard(sw, '?banner=0&fail=PNG%20image');
    expect(result.files).toEqual(expectedFiles(['board.pdf', 'board-data.zip', 'stickies.csv']));
    expect(result.failures).toEqual([{ name: 'board.png', error: 'MuralExportTimeout' }]);
  });

  test('rejects with a typed error when every format fails', async ({ context }) => {
    const { sw } = await openStub(context);
    await sw.evaluate((ms) => { MURAL_FORMATS.forEach((f) => { f.timeoutMs = ms; }); }, SHORT_TIMEOUT_MS);
    expect(await exportBoard(sw, '?banner=0&fail=all')).toEqual({ error: 'MuralExportTimeout' });
  });
});
