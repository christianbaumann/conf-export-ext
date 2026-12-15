import { test, expect } from './fixtures.js';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_WIDTH_OFFSET = 16;
const PNG_HEIGHT_OFFSET = 20;
const OVERSIZED_PX = 40000;
const MAX_DIMENSION_PX = 8192;
const TEST_TIMEOUT_MS = 30000;

const RED_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect x="10" y="10" width="20" height="20" fill="red"/></svg>';

async function renderer(context, extensionId) {
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker');
  await sw.evaluate(() => chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: [chrome.offscreen.Reason.BLOBS],
    justification: 'e2e',
  }));
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  const send = (message) => page.evaluate(async (msg) => {
    for (let i = 0; i < 50; i++) {
      const res = await chrome.runtime.sendMessage({ action: 'ping' }).catch(() => null);
      if (res?.ready) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return chrome.runtime.sendMessage(msg);
  }, message);
  return send;
}

function decodePng(base64) {
  const bytes = Buffer.from(base64, 'base64');
  return {
    signature: [...bytes.subarray(0, PNG_SIGNATURE.length)],
    width: bytes.readUInt32BE(PNG_WIDTH_OFFSET),
    height: bytes.readUInt32BE(PNG_HEIGHT_OFFSET),
  };
}

test.describe('render-svg-png', () => {
  test.setTimeout(TEST_TIMEOUT_MS);

  test('renders a PNG at the SVG size', async ({ context, extensionId }) => {
    const send = await renderer(context, extensionId);
    const res = await send({ action: 'render-svg-png', svg: RED_SVG });
    expect(res.error).toBeUndefined();
    expect(decodePng(res.base64)).toEqual({ signature: PNG_SIGNATURE, width: 120, height: 80 });
  });

  test('returns an error for malformed SVG', async ({ context, extensionId }) => {
    const send = await renderer(context, extensionId);
    const res = await send({ action: 'render-svg-png', svg: '<svg width="10" height="10"><rect></svg' });
    expect(res.base64).toBeUndefined();
    expect(res.error).toBeTruthy();
  });

  test('scales an oversized SVG down', async ({ context, extensionId }) => {
    const send = await renderer(context, extensionId);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${OVERSIZED_PX}" height="${OVERSIZED_PX / 2}"><rect width="10" height="10"/></svg>`;
    const res = await send({ action: 'render-svg-png', svg });
    expect(res.error).toBeUndefined();
    const png = decodePng(res.base64);
    expect(png.width).toBe(MAX_DIMENSION_PX);
    expect(png.height).toBe(MAX_DIMENSION_PX / 2);
  });

  test('other offscreen actions still work', async ({ context, extensionId }) => {
    const send = await renderer(context, extensionId);
    const res = await send({ action: 'convert-html', html: '<h1>Hi</h1>' });
    expect(res.markdown).toBe('# Hi');
  });
});
