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
