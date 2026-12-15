import { test, expect } from './fixtures.js';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const STUB_HTML = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), 'stubs/figma.html'), 'utf8');
const STUB_URL = 'http://figma.stub/design/KEY/stub';
const TEST_TIMEOUT_MS = 40000;
const SHORT_EXPORT_TIMEOUT_MS = 1500;

async function openStub(context) {
  await context.route('http://figma.stub/**', (route) => route.fulfill({ contentType: 'text/html', body: STUB_HTML }));
  const page = await context.newPage();
  await page.goto(STUB_URL);
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker');
  return { page, sw };
}

function runDriver(sw, url, options) {
  return sw.evaluate(async ({ url, options }) => {
    const [tab] = await chrome.tabs.query({ url: 'http://figma.stub/*' });
    try {
      const files = await exportFigmaFile(tab.id, { tool: 'figma', key: 'KEY', name: 'stub', url }, options);
      const text = (bytes) => new TextDecoder().decode(bytes);
      return { files: files.map((f) => ({ name: f.name, text: text(f.bytes) })), skipped: files.skipped };
    } catch (e) {
      return { error: e.name, step: e.step };
    }
  }, { url, options });
}

test.describe('exportFigmaFile', () => {
  test.setTimeout(TEST_TIMEOUT_MS);

  test('returns the .fig and a PDF per page with frames, naming skipped pages', async ({ context }) => {
    const { sw } = await openStub(context);
    const result = await runDriver(sw, STUB_URL, { settleMs: 0 });
    expect(result.files).toEqual([
      { name: 'Design File.fig', text: 'fig-bytes' },
      { name: 'Thumbnail.pdf', text: 'pdf-of-Thumbnail' },
      { name: 'Wireframes _ III.pdf', text: 'pdf-of-Wireframes / III' },
    ]);
    expect(result.skipped).toEqual(['Notes']);
  });

  test('rejects with FigmaExportTimeout when a page export never finishes', async ({ context }) => {
    const { sw } = await openStub(context);
    const result = await runDriver(sw, `${STUB_URL}#${encodeURIComponent('Wireframes / III')}`,
      { settleMs: 0, exportTimeoutMs: SHORT_EXPORT_TIMEOUT_MS });
    expect(result.error).toBe('FigmaExportTimeout');
    expect(result.step).toContain('Wireframes / III');
  });
});
