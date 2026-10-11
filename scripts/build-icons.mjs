/**
 * Render icons/src/*.svg to the PNG sizes referenced in manifest.json.
 * 16px has its own simplified drawing; the larger sizes share icon.svg.
 * 128px keeps a transparent margin, as the Chrome Web Store guidelines ask for.
 *
 * Usage: npm run icons
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const STORE_ICON_MARGIN = 16;

const ICONS = [
  { src: 'icon-16.svg', size: 16, margin: 0 },
  { src: 'icon.svg', size: 32, margin: 0 },
  { src: 'icon.svg', size: 48, margin: 0 },
  { src: 'icon.svg', size: 128, margin: STORE_ICON_MARGIN },
];

function iconHtml(svg, size, margin) {
  const inner = size - 2 * margin;
  return `<!doctype html><html><body style="margin:0;background:transparent">
<div style="width:${size}px;height:${size}px;padding:${margin}px;box-sizing:border-box">
${svg.replace('<svg ', `<svg width="${inner}" height="${inner}" style="display:block" `)}
</div></body></html>`;
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  for (const { src, size, margin } of ICONS) {
    const svg = readFileSync(join(ROOT, 'icons/src', src), 'utf8');
    await page.setContent(iconHtml(svg, size, margin));
    const out = join(ROOT, 'icons', `icon${size}.png`);
    await page.screenshot({ path: out, omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
    console.log(`icons/src/${src} -> icons/icon${size}.png`);
  }
} finally {
  await browser.close();
}
