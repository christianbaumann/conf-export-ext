import { test, expect, openPopup } from './fixtures.js';

function confluenceHtml(meta) {
  return `<!DOCTYPE html><html><body><script>
window.AJS = { contextPath: () => '', Meta: { get: (k) => (${JSON.stringify(meta)})[k] ?? null } };
</script></body></html>`;
}

async function openTab(context, body) {
  const tab = await context.newPage();
  await tab.route('http://test.local/', route => route.fulfill({ contentType: 'text/html', body }));
  await tab.goto('http://test.local/');
  return tab;
}

test.describe('Popup — context detection', () => {
  test('shows space and page on a Confluence page', async ({ context, extensionId }) => {
    const tab = await openTab(context, confluenceHtml({
      'space-key': 'ENG', 'space-name': 'Engineering', 'content-type': 'page', 'page-id': '42', 'page-title': 'Onboarding',
    }));
    const popup = await openPopup(context, extensionId, tab);

    await expect(popup.locator('h1')).toHaveText('Conf Export Ext');
    await expect(popup.locator('#space-line')).toHaveText('Space: Engineering');
    await expect(popup.locator('#page-line')).toHaveText('Page: Onboarding');
    await expect(popup.locator('#status')).toHaveText('Ready');
    await expect(popup.locator('#page-btn')).toHaveText('Export this page');
    await expect(popup.locator('#page-btn')).toBeEnabled();
    await expect(popup.locator('#space-btn')).toHaveText('Export whole space');
    await expect(popup.locator('#space-btn')).toBeEnabled();
    await expect(popup.locator('#progress-bar-wrap')).toBeHidden();
  });

  test('shows "No page open" when content-type is not page', async ({ context, extensionId }) => {
    const tab = await openTab(context, confluenceHtml({
      'space-key': 'ENG', 'space-name': 'Engineering', 'content-type': 'blogpost', 'page-id': '43', 'page-title': 'News',
    }));
    const popup = await openPopup(context, extensionId, tab);

    await expect(popup.locator('#space-line')).toHaveText('Space: Engineering');
    await expect(popup.locator('#page-line')).toHaveText('No page open');
    await expect(popup.locator('#page-btn')).toBeDisabled();
    await expect(popup.locator('#space-btn')).toBeEnabled();
  });

  test('disables export on a non-Confluence tab', async ({ context, extensionId }) => {
    const tab = await openTab(context, '<h1>Not Confluence</h1>');
    const popup = await openPopup(context, extensionId, tab);

    await expect(popup.locator('#status')).toHaveText('Not a Confluence space page.');
    await expect(popup.locator('#context')).toBeHidden();
    await expect(popup.locator('#page-btn')).toBeDisabled();
    await expect(popup.locator('#space-btn')).toBeDisabled();
  });
});

test.describe('Popup — linked designs option', () => {
  const PAGE_META = {
    'space-key': 'ENG', 'space-name': 'Engineering', 'content-type': 'page', 'page-id': '42', 'page-title': 'Onboarding',
  };

  async function openReadyPopup(context, extensionId) {
    const tab = await openTab(context, confluenceHtml(PAGE_META));
    const popup = await openPopup(context, extensionId, tab);
    await expect(popup.locator('#status')).toHaveText('Ready');
    return popup;
  }

  async function captureStartMessage(popup, buttonSelector) {
    await popup.evaluate(() => {
      window.sentMessages = [];
      chrome.runtime.connect = () => ({
        onMessage: { addListener() {} },
        postMessage: (msg) => window.sentMessages.push(msg),
        disconnect() {},
      });
    });
    await popup.locator(buttonSelector).click();
    return popup.evaluate(() => window.sentMessages[0]);
  }

  test('checkbox is unchecked on open', async ({ context, extensionId }) => {
    const popup = await openReadyPopup(context, extensionId);

    await expect(popup.getByLabel('Export linked Figma and Mural designs')).not.toBeChecked();
  });

  for (const [name, button, scope] of [['page', '#page-btn', 'page'], ['space', '#space-btn', 'space']]) {
    test(`${name} export sends designs: false when unchecked`, async ({ context, extensionId }) => {
      const popup = await openReadyPopup(context, extensionId);
      const msg = await captureStartMessage(popup, button);

      expect(msg).toMatchObject({ action: 'start', scope, designs: false });
    });

    test(`${name} export sends designs: true when checked`, async ({ context, extensionId }) => {
      const popup = await openReadyPopup(context, extensionId);
      await popup.getByLabel('Export linked Figma and Mural designs').check();
      const msg = await captureStartMessage(popup, button);

      expect(msg).toMatchObject({ action: 'start', scope, designs: true });
    });
  }

  test('Jira and SharePoint boxes are unchecked on open', async ({ context, extensionId }) => {
    const popup = await openReadyPopup(context, extensionId);

    await expect(popup.getByLabel('Export linked Jira tickets')).not.toBeChecked();
    await expect(popup.getByLabel('Export linked SharePoint files')).not.toBeChecked();
  });

  for (const [name, button] of [['page', '#page-btn'], ['space', '#space-btn']]) {
    test(`${name} export sends jira and sharepoint: false when unchecked`, async ({ context, extensionId }) => {
      const popup = await openReadyPopup(context, extensionId);
      const msg = await captureStartMessage(popup, button);

      expect(msg).toMatchObject({ jira: false, sharepoint: false });
    });

    for (const [label, expected] of [
      ['Export linked Jira tickets', { jira: true, sharepoint: false }],
      ['Export linked SharePoint files', { jira: false, sharepoint: true }],
    ]) {
      test(`${name} export maps "${label}" to its own flag`, async ({ context, extensionId }) => {
        const popup = await openReadyPopup(context, extensionId);
        await popup.getByLabel(label).check();
        const msg = await captureStartMessage(popup, button);

        expect(msg).toMatchObject({ designs: false, ...expected });
      });
    }
  }

  test('Jira and SharePoint boxes are disabled while an export runs', async ({ context, extensionId }) => {
    const popup = await openReadyPopup(context, extensionId);
    await captureStartMessage(popup, '#space-btn');

    await expect(popup.getByLabel('Export linked Jira tickets')).toBeDisabled();
    await expect(popup.getByLabel('Export linked SharePoint files')).toBeDisabled();
  });

  test('checkbox is disabled while an export runs', async ({ context, extensionId }) => {
    const popup = await openReadyPopup(context, extensionId);
    await captureStartMessage(popup, '#space-btn');

    await expect(popup.getByLabel('Export linked Figma and Mural designs')).toBeDisabled();
  });
});
