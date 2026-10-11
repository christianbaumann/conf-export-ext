import { test as base, chromium } from '@playwright/test';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const extensionPath = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export const test = base.extend({
  // Persistent Chromium context with the extension loaded. channel 'chromium' is the full
  // Chromium build: chromium-headless-shell (the default for headless) does not load extensions.
  context: async ({ headless }, use) => {
    const context = await chromium.launchPersistentContext('', {
      channel: 'chromium',
      headless,
      // Headless only: the background-only copy hides windows.
      executablePath: headless ? process.env.E2E_BACKGROUND_CHROMIUM : undefined,
      acceptDownloads: true,
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
        '--no-sandbox',
      ],
    });
    await use(context);
    await context.close();
  },

  // Extension ID derived from the registered service worker URL
  extensionId: async ({ context }, use) => {
    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceworker');
    const extensionId = new URL(sw.url()).hostname;
    await use(extensionId);
  },
});

// Brings `tab` to front, then opens popup.html in a separate, unfocused window.
// Unlike a tab in the same window, this leaves `tab` active in the last focused
// window — as the real action popup does. chrome.action.openPopup() works too, but Playwright
// does not expose the popup page.
export async function openPopup(context, extensionId, tab) {
  await tab.bringToFront();
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker');
  const pagePromise = context.waitForEvent('page');
  await sw.evaluate((url) => chrome.windows.create({ url, type: 'popup', focused: false }),
    `chrome-extension://${extensionId}/popup.html`);
  const popup = await pagePromise;
  await popup.waitForLoadState();
  return popup;
}

export { expect } from '@playwright/test';
