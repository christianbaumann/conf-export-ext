import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { test, expect } from './fixtures.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURE_NAMES = ['ACC-2220', 'from-jira', 'from-exporter'];

// Chrome writes `<x/>`, linkedom `<x />`: same XML, so compare without that space.
const normaliseEmptyTags = (xml) => xml.replace(/\s+\/>/g, '/>');

// Runs in the service worker: ensures the offscreen document exists, waits for it to
// answer `ping`, then round-trips the XML through the `shorten-xml` handler.
async function shortenInOffscreen(xmlPayload) {
  if (!(await chrome.offscreen.hasDocument())) {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: [chrome.offscreen.Reason.BLOBS],
      justification: 'test',
    });
  }
  for (let i = 0; i < 50; i++) {
    const r = await chrome.runtime.sendMessage({ action: 'ping' });
    if (r?.ready) break;
    await new Promise((res) => setTimeout(res, 50));
  }
  return chrome.runtime.sendMessage({
    action: 'shorten-xml',
    xml: xmlPayload,
    opts: { baseUrl: 'https://jira.example.com', downloadedKeys: [], sourcePrefix: 'X', keyToPrefix: {} },
  });
}

test('real Jira exports match their golden files in Chrome and keep CDATA text', async ({ context }) => {
  const sw = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  for (const name of FIXTURE_NAMES) {
    const xml = readFileSync(join(repoRoot, 'tests/fixtures', `${name}.xml`), 'utf8');
    const result = await sw.evaluate(shortenInOffscreen, xml);

    expect(typeof result, `${name}: ${JSON.stringify(result)}`).toBe('string');
    expect(result, `${name} lost its Epic Category value`).toContain('CustomerFunction');
    expect(result, `${name} has a stray CDATA terminator`).not.toContain(']]>');
    const golden = readFileSync(join(repoRoot, 'tests/golden', `${name}.shortened.xml`), 'utf8');
    expect(normaliseEmptyTags(result), `${name} differs from its golden file in Chrome`)
      .toBe(normaliseEmptyTags(golden));
  }
});

test('malformed XML returns { error } and other offscreen actions still work', async ({ context }) => {
  const sw = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const result = await sw.evaluate(shortenInOffscreen, '<rss><channel><item>');
  expect(result.error).toBeTruthy();

  const converted = await sw.evaluate(() => chrome.runtime.sendMessage({ action: 'convert-html', html: '<p><strong>Hi</strong></p>' }));
  expect(converted.markdown).toBe('**Hi**');
});
