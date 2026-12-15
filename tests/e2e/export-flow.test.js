import { test, expect, openPopup } from './fixtures.js';
import JSZip from 'jszip';

const MOCK_BASE = 'http://confluence.mock';

function mockConfluenceHtml({ pageId = '100', pageTitle = 'Home' } = {}) {
  return `<!DOCTYPE html><html><head></head><body>
<script>
window.AJS = {
  contextPath: () => '',
  Meta: {
    get: (k) => ({
      'space-key': 'TEST',
      'space-name': 'Test Space',
      'content-type': 'page',
      'page-id': '${pageId}',
      'page-title': '${pageTitle}',
    })[k] ?? null,
  },
};
</script>
<h1>Mock Confluence Page</h1>
</body></html>`;
}

const MOCK_CONFLUENCE_HTML = mockConfluenceHtml();

function mockPageMetadata(pageId) {
  return {
    history: { createdBy: { displayName: 'Anna Kurz' }, createdDate: '2025-11-12T09:14:00.000+01:00' },
    version: { by: { displayName: 'Meyer, Bob' }, when: '2026-06-03T16:02:00.000+02:00', number: 14 },
    metadata: { labels: { results: [{ name: 'release' }, { name: 'howto' }] } },
    _links: { base: MOCK_BASE, webui: `/display/TEST/${pageId}` },
  };
}

function expectedFrontmatter({ pageId, title, ancestors }) {
  return [
    '---',
    `title: "${title}"`,
    `url: "${MOCK_BASE}/display/TEST/${pageId}"`,
    `page_id: "${pageId}"`,
    'space_key: "TEST"',
    'space_name: "Test Space"',
    `ancestors: ["${ancestors.join('", "')}"]`,
    'created_by: "Anna Kurz"',
    'created: "2025-11-12T09:14:00.000+01:00"',
    'updated_by: "Meyer, Bob"',
    'updated: "2026-06-03T16:02:00.000+02:00"',
    'version: 14',
    'tags: ["release", "howto"]',
  ];
}

const EXPORTED_LINE = /^exported: "\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z"$/;

function expectFrontmatter(markdown, page, bodyStart) {
  const lines = markdown.split('\n');
  const expected = expectedFrontmatter(page);
  expect(lines.slice(0, expected.length)).toEqual(expected);
  const [exported, end, blank, body] = lines.slice(expected.length);
  expect(exported).toMatch(EXPORTED_LINE);
  expect([end, blank, body]).toEqual(['---', '', bodyStart]);
}

const SIMPLE_PAGES = [
  { id: '100', title: 'Home', ancestors: [] },
  { id: '101', title: 'Child Page', ancestors: [{ id: '100', title: 'Home' }] },
];

const SIMPLE_CONTENT = {
  '100': '<h1>Home</h1><p>Welcome to the home page.</p>',
  '101': '<h2>Child Page</h2><p>This is a child page.</p>',
};

function buildMockRouter(pages, content, { attachmentBodies = {}, pageAttachments = {}, pageComments = {}, tabHtml = MOCK_CONFLUENCE_HTML } = {}) {
  return async (route) => {
    const url = new URL(route.request().url());

    if (/^\/rest\/api\/space\//.test(url.pathname)) {
      const key = url.pathname.split('/').pop();
      await route.fulfill({ json: { key, name: 'Test Space' } });
    } else if (/^\/rest\/api\/content\/(\d+)\/child\/attachment/.test(url.pathname)) {
      const pageId = url.pathname.match(/\/rest\/api\/content\/(\d+)\/child\/attachment/)[1];
      const results = pageAttachments[pageId] ?? [];
      await route.fulfill({ json: { results } });
    } else if (/^\/rest\/api\/content\/(\d+)\/child\/comment/.test(url.pathname)) {
      const pageId = url.pathname.match(/\/rest\/api\/content\/(\d+)\/child\/comment/)[1];
      await route.fulfill({ json: { results: pageComments[pageId] ?? [], _links: {} } });
    } else if (/^\/rest\/api\/content\/\d+$/.test(url.pathname) && url.searchParams.get('expand') === 'ancestors') {
      const pageId = url.pathname.split('/').pop();
      await route.fulfill({ json: pages.find(p => p.id === pageId) });
    } else if (/^\/rest\/api\/content\/\d+$/.test(url.pathname)) {
      const pageId = url.pathname.split('/').pop();
      await route.fulfill({
        json: { body: { view: { value: content[pageId] ?? '<p>Empty.</p>' } }, ...mockPageMetadata(pageId) },
      });
    } else if (url.pathname === '/rest/api/content') {
      await route.fulfill({ json: { results: pages, _links: {} } });
    } else if (/^\/download\/(attachments|thumbnails)\//.test(url.pathname)) {
      const filename = decodeURIComponent(url.pathname.split('/').pop());
      const body = attachmentBodies[filename] ?? Buffer.from(`binary-${filename}`);
      const ext = filename.split('.').pop();
      const types = { png: 'image/png', jpg: 'image/jpeg', pdf: 'application/pdf', drawio: 'application/xml' };
      await route.fulfill({ contentType: types[ext] ?? 'application/octet-stream', body });
    } else {
      await route.fulfill({ contentType: 'text/html', body: tabHtml });
    }
  };
}

async function interceptDownloads(context) {
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker');
  await sw.evaluate(() => {
    globalThis.__capturedDownloads = [];
    globalThis.__pendingChunks = [];
    const origSendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = async (msg) => {
      if (msg.action === 'trigger-download') {
        const binary = atob(msg.base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        globalThis.__capturedDownloads.push({
          filename: msg.filename,
          data: Array.from(bytes),
          url: 'blob:intercepted',
        });
        return { ok: true };
      }
      if (msg.action === 'blob-chunk') {
        // Each chunk is independently base64-encoded — decode and accumulate bytes.
        const binary = atob(msg.chunk);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        globalThis.__pendingChunks.push(bytes);
        return { ok: true };
      }
      if (msg.action === 'trigger-download-from-chunks') {
        const parts = globalThis.__pendingChunks;
        globalThis.__pendingChunks = [];
        let total = 0;
        for (const p of parts) total += p.length;
        const bytes = new Uint8Array(total);
        let off = 0;
        for (const p of parts) { bytes.set(p, off); off += p.length; }
        globalThis.__capturedDownloads.push({
          filename: msg.filename,
          data: Array.from(bytes),
          url: 'blob:intercepted-chunked',
        });
        return { ok: true };
      }
      return origSendMessage(msg);
    };
  });
  return sw;
}

async function triggerExportAndCapture(context, extensionId, { button = '#space-btn', path = '/spaces/TEST/pages/100/Home' } = {}) {
  const mockPage = await context.newPage();
  await mockPage.goto(`${MOCK_BASE}${path}`);

  const sw = await interceptDownloads(context);

  const popup = await openPopup(context, extensionId, mockPage);

  await popup.locator(button).click();

  await popup.waitForFunction(
    () => document.getElementById('status').textContent.startsWith('Done!'),
    { timeout: 10000 },
  );

  // The log is downloaded after the done message.
  await expect.poll(
    () => sw.evaluate(() => globalThis.__capturedDownloads.some(d => d.filename.endsWith('.log'))),
  ).toBe(true);

  // Extract captured downloads — separate zips, the log and other files (e.g. extract script)
  const downloads = await sw.evaluate(() => globalThis.__capturedDownloads);
  const zips = [];
  const otherFiles = [];
  let log;
  for (const dl of downloads) {
    if (dl.filename.endsWith('.zip')) {
      zips.push({ zip: await JSZip.loadAsync(Buffer.from(dl.data)), filename: dl.filename, url: dl.url });
    } else if (dl.filename.endsWith('.log')) {
      log = { filename: dl.filename, text: Buffer.from(dl.data).toString('utf-8') };
    } else {
      otherFiles.push({ filename: dl.filename, data: Buffer.from(dl.data), url: dl.url });
    }
  }

  // For backward compat: return first zip as `zip` and `filename`
  return { zip: zips[0].zip, filename: zips[0].filename, zips, otherFiles, log, popup, mockPage };
}

test.describe('Export flow — mock Confluence server', () => {
  test('downloads the debug log as UTF-8, also with non-Latin1 titles', async ({ context, extensionId }) => {
    const pages = [{ id: '100', title: 'Zürich 🚀 Привет', ancestors: [] }];
    await context.route(`${MOCK_BASE}/**`, buildMockRouter(pages, { '100': '<p>x</p>' }));

    const { log } = await triggerExportAndCapture(context, extensionId);

    expect(log.filename).toBe('Test-Space-export.log');
    expect(log.text).toContain(pages[0].title);
  });

  test('completes full export and shows done message', async ({ context, extensionId }) => {
    await context.route(`${MOCK_BASE}/**`, buildMockRouter(SIMPLE_PAGES, SIMPLE_CONTENT));

    const { popup } = await triggerExportAndCapture(context, extensionId);

    await expect(popup.locator('#status')).toHaveText(`Done! ${SIMPLE_PAGES.length} pages in 1 zip`);
    await expect(popup.locator('#space-btn')).toBeEnabled({ timeout: 500 });
    await expect(popup.locator('#progress-bar-wrap')).toBeHidden({ timeout: 500 });
  });
});

test.describe('Zip content verification', () => {
  const PAGES = [
    { id: '100', title: 'Home', ancestors: [] },
    { id: '101', title: 'Child Page', ancestors: [{ id: '100', title: 'Home' }] },
    { id: '102', title: 'Grandchild', ancestors: [{ id: '100', title: 'Home' }, { id: '101', title: 'Child Page' }] },
  ];

  const CONTENT = {
    // Root page: has internal link to child + an embedded image
    '100': '<h1>Home</h1>'
      + '<p>See <a href="/spaces/TEST/pages/101/Child-Page">Child Page</a></p>'
      + '<img src="/download/attachments/100/diagram.png" alt="Diagram">',
    // Child page: has internal link to grandchild + an attached PDF
    '101': '<h2>Child</h2>'
      + '<p>Go to <a href="/pages/viewpage.action?pageId=102">Grandchild</a></p>'
      + '<p>Download <a href="/download/attachments/101/report.pdf">Report</a></p>',
    // Grandchild: has link back to root + image
    '102': '<h3>Grandchild</h3>'
      + '<p>Back to <a href="/spaces/TEST/pages/100/Home">Home</a></p>'
      + '<img src="/download/attachments/102/photo.jpg" alt="Photo">',
  };

  test('zip filename uses sanitized space name', async ({ context, extensionId }) => {
    await context.route(`${MOCK_BASE}/**`, buildMockRouter(PAGES, CONTENT));
    const { filename } = await triggerExportAndCapture(context, extensionId);
    expect(filename).toBe('Test-Space.zip');
  });

  test('download is intercepted correctly', async ({ context, extensionId }) => {
    await context.route(`${MOCK_BASE}/**`, buildMockRouter(PAGES, CONTENT));
    const { zips } = await triggerExportAndCapture(context, extensionId);
    expect(zips[0].url).toMatch(/^blob:/);
  });

  test('zip has correct hierarchical folder structure', async ({ context, extensionId }) => {
    await context.route(`${MOCK_BASE}/**`, buildMockRouter(PAGES, CONTENT));
    const { zip } = await triggerExportAndCapture(context, extensionId);

    const paths = Object.keys(zip.files).filter(p => p.endsWith('.md'));
    expect(paths).toContain('Home.md');
    expect(paths).toContain('Home/Child-Page.md');
    expect(paths).toContain('Home/Child-Page/Grandchild.md');
  });

  test('internal links are rewritten to relative .md paths', async ({ context, extensionId }) => {
    await context.route(`${MOCK_BASE}/**`, buildMockRouter(PAGES, CONTENT));
    const { zip } = await triggerExportAndCapture(context, extensionId);

    const homeMd = await zip.file('Home.md').async('string');
    // Root → Child: relative path from root
    expect(homeMd).toContain('Home/Child-Page.md');
    expect(homeMd).not.toContain('/spaces/TEST/pages/101');

    const childMd = await zip.file('Home/Child-Page.md').async('string');
    // Child → Grandchild: relative path within same parent folder
    expect(childMd).toContain('Child-Page/Grandchild.md');
    expect(childMd).not.toContain('pageId=102');

    const grandchildMd = await zip.file('Home/Child-Page/Grandchild.md').async('string');
    // Grandchild → Root: two levels up
    expect(grandchildMd).toContain('../../Home.md');
    expect(grandchildMd).not.toContain('/spaces/TEST/pages/100');
  });

  test('images are downloaded and stored with correct zip paths', async ({ context, extensionId }) => {
    await context.route(`${MOCK_BASE}/**`, buildMockRouter(PAGES, CONTENT));
    const { zip } = await triggerExportAndCapture(context, extensionId);

    const allPaths = Object.keys(zip.files);

    // Root-level page image
    expect(allPaths).toContain('images/diagram.png');
    const imgData = await zip.file('images/diagram.png').async('string');
    expect(imgData).toBe('binary-diagram.png');

    // Grandchild image
    expect(allPaths).toContain('Home/Child-Page/images/photo.jpg');
  });

  test('image references in markdown use relative local paths', async ({ context, extensionId }) => {
    await context.route(`${MOCK_BASE}/**`, buildMockRouter(PAGES, CONTENT));
    const { zip } = await triggerExportAndCapture(context, extensionId);

    const homeMd = await zip.file('Home.md').async('string');
    expect(homeMd).toContain('./images/diagram.png');
    expect(homeMd).not.toContain('/download/attachments/100');

    const grandchildMd = await zip.file('Home/Child-Page/Grandchild.md').async('string');
    expect(grandchildMd).toContain('./images/photo.jpg');
    expect(grandchildMd).not.toContain('/download/attachments/102');
  });

  test('file attachments are downloaded and referenced correctly', async ({ context, extensionId }) => {
    await context.route(`${MOCK_BASE}/**`, buildMockRouter(PAGES, CONTENT));
    const { zip } = await triggerExportAndCapture(context, extensionId);

    const allPaths = Object.keys(zip.files);
    expect(allPaths).toContain('Home/attachments/report.pdf');

    const pdfData = await zip.file('Home/attachments/report.pdf').async('string');
    expect(pdfData).toBe('binary-report.pdf');

    const childMd = await zip.file('Home/Child-Page.md').async('string');
    expect(childMd).toContain('./attachments/report.pdf');
    expect(childMd).not.toContain('/download/attachments/101');
  });

  test('markdown contains readable content (headings, paragraphs)', async ({ context, extensionId }) => {
    await context.route(`${MOCK_BASE}/**`, buildMockRouter(PAGES, CONTENT));
    const { zip } = await triggerExportAndCapture(context, extensionId);

    const homeMd = await zip.file('Home.md').async('string');
    expect(homeMd).toMatch(/^# Home/m);

    const childMd = await zip.file('Home/Child-Page.md').async('string');
    expect(childMd).toMatch(/^## Child/m);
  });

  test('page files start with the frontmatter, followed by the Markdown body', async ({ context, extensionId }) => {
    await context.route(`${MOCK_BASE}/**`, buildMockRouter(PAGES, CONTENT));
    const { zip } = await triggerExportAndCapture(context, extensionId);

    const md = await zip.file('Home/Child-Page/Grandchild.md').async('string');
    expectFrontmatter(md, { pageId: '102', title: 'Grandchild', ancestors: ['Home', 'Child Page'] }, '### Grandchild');
  });

  test('progress bar fills during export', async ({ context, extensionId }) => {
    await context.route(`${MOCK_BASE}/**`, buildMockRouter(PAGES, CONTENT));

    const mockPage = await context.newPage();
    await mockPage.goto(`${MOCK_BASE}/spaces/TEST/pages/100/Home`);

    await interceptDownloads(context);

    const popup = await openPopup(context, extensionId, mockPage);

    // Install observers BEFORE triggering export to catch transient progress bar
    await popup.evaluate(() => {
      const wrap = document.getElementById('progress-bar-wrap');
      const bar = document.getElementById('progress-bar');
      globalThis.__progressSeen = { shown: false, maxWidth: 0 };
      const check = () => {
        if (!wrap.hidden) {
          globalThis.__progressSeen.shown = true;
          const w = parseInt(bar.style.width, 10);
          if (w > globalThis.__progressSeen.maxWidth) globalThis.__progressSeen.maxWidth = w;
        }
      };
      new MutationObserver(check).observe(wrap, { attributes: true });
      new MutationObserver(check).observe(bar, { attributes: true, attributeFilter: ['style'] });
    });

    await popup.locator('#space-btn').click();

    await popup.waitForFunction(
      () => document.getElementById('status').textContent.startsWith('Done!'),
      { timeout: 10000 },
    );

    const progress = await popup.evaluate(() => globalThis.__progressSeen);
    expect(progress.shown).toBe(true);
    expect(progress.maxWidth).toBeGreaterThan(0);
    await expect(popup.locator('#progress-bar-wrap')).toBeHidden({ timeout: 500 });
  });

  test('zip paths are ASCII-safe for accented page and attachment names', async ({ context, extensionId }) => {
    const unicodePages = [
      { id: '200', title: 'Equipe', ancestors: [] },
      { id: '201', title: '202603 João Santos', ancestors: [{ id: '200', title: 'Equipe' }] },
    ];
    const unicodeContent = {
      '200': '<h1>Equipe</h1>',
      '201': '<p><a href="/download/attachments/201/Überblick final.pdf">PDF</a></p>',
    };

    await context.route(
      `${MOCK_BASE}/**`,
      buildMockRouter(unicodePages, unicodeContent, {
        attachmentBodies: { 'Überblick final.pdf': Buffer.from('pdf-body') },
      }),
    );

    const { zip } = await triggerExportAndCapture(context, extensionId);
    const allPaths = Object.keys(zip.files);

    expect(allPaths).toContain('Equipe/202603-Joao-Santos.md');
    expect(allPaths).toContain('Equipe/attachments/Uberblick-final.pdf');
  });
});

test.describe('Page export', () => {
  const PAGES = [
    { id: '100', title: 'Home', ancestors: [] },
    { id: '101', title: 'Child Page', ancestors: [{ id: '100', title: 'Home' }] },
    { id: '102', title: 'Sibling', ancestors: [{ id: '100', title: 'Home' }] },
  ];
  const CONTENT = {
    '100': '<h1>Home</h1>',
    '101': '<h2>Child</h2>'
      + '<p>Up to <a href="/spaces/TEST/pages/100/Home">Home</a></p>'
      + '<p>See <a href="/pages/viewpage.action?pageId=102">Sibling</a></p>'
      + '<img src="/download/attachments/101/diagram.png" alt="Diagram">'
      + '<p>Get <a href="/download/attachments/101/report.pdf">Report</a></p>',
    '102': '<h2>Sibling</h2>',
  };
  const TAB_HTML = mockConfluenceHtml({ pageId: '101', pageTitle: 'Child Page' });
  const CHILD_PAGE_PATH = '/spaces/TEST/pages/101/Child-Page';

  async function exportChildPage(context, extensionId) {
    await context.route(`${MOCK_BASE}/**`, buildMockRouter(PAGES, CONTENT, { tabHtml: TAB_HTML }));
    return triggerExportAndCapture(context, extensionId, { button: '#page-btn', path: CHILD_PAGE_PATH });
  }

  test('exports only the current page into {Space}-{PageTitle}.zip with its ancestor folders', async ({ context, extensionId }) => {
    const { zips, filename, popup } = await exportChildPage(context, extensionId);

    expect(zips).toHaveLength(1);
    expect(filename).toBe('Test-Space-Child-Page.zip');
    const mdPaths = Object.keys(zips[0].zip.files).filter(p => p.endsWith('.md'));
    expect(mdPaths).toEqual(['Home/Child-Page.md']);
    await expect(popup.locator('#status')).toHaveText('Done! 1 page in 1 zip');
  });

  test('the page file starts with the frontmatter', async ({ context, extensionId }) => {
    const { zip } = await exportChildPage(context, extensionId);

    const md = await zip.file('Home/Child-Page.md').async('string');
    expectFrontmatter(md, { pageId: '101', title: 'Child Page', ancestors: ['Home'] }, '## Child');
  });

  test('page attachments land in the page folder, as in a space export', async ({ context, extensionId }) => {
    const { zip } = await exportChildPage(context, extensionId);

    const files = Object.keys(zip.files).filter(p => !zip.files[p].dir).sort();
    expect(files).toEqual(['Home/Child-Page.md', 'Home/attachments/report.pdf', 'Home/images/diagram.png']);
    const md = await zip.file('Home/Child-Page.md').async('string');
    expect(md).toContain('diagram.png');
    expect(md).toContain('report.pdf');
  });

  test('links to other pages keep their original Confluence hrefs', async ({ context, extensionId }) => {
    const { zip } = await exportChildPage(context, extensionId);

    const md = await zip.file('Home/Child-Page.md').async('string');
    expect(md).toContain('(/spaces/TEST/pages/100/Home)');
    expect(md).toContain('(/pages/viewpage.action?pageId=102)');
    expect(md).not.toContain('.md)');
  });

  test('both buttons are disabled while the export runs', async ({ context, extensionId }) => {
    let release;
    const held = new Promise(r => { release = r; });
    const router = buildMockRouter(PAGES, CONTENT, { tabHtml: TAB_HTML });
    await context.route(`${MOCK_BASE}/**`, async (route) => {
      if (new URL(route.request().url()).searchParams.get('expand') === 'ancestors') await held;
      return router(route);
    });
    const mockPage = await context.newPage();
    await mockPage.goto(`${MOCK_BASE}${CHILD_PAGE_PATH}`);
    await interceptDownloads(context);
    const popup = await openPopup(context, extensionId, mockPage);

    await popup.locator('#page-btn').click();
    await expect(popup.locator('#status')).toHaveText('Fetching page…');
    await expect(popup.locator('#page-btn')).toBeDisabled();
    await expect(popup.locator('#space-btn')).toBeDisabled();
    release();

    await expect(popup.locator('#status')).toHaveText('Done! 1 page in 1 zip', { timeout: 10000 });
    await expect(popup.locator('#page-btn')).toBeEnabled();
    await expect(popup.locator('#space-btn')).toBeEnabled();
  });
});

test.describe('Error handling', () => {
  test('shows session-expired error when content fetch returns 401', async ({ context, extensionId }) => {
    // Mock router that returns 401 on individual page content fetch
    await context.route(`${MOCK_BASE}/**`, async (route) => {
      const url = new URL(route.request().url());

      if (/^\/rest\/api\/space\//.test(url.pathname)) {
        await route.fulfill({ json: { key: 'TEST', name: 'Test Space' } });
      } else if (/\/child\/attachment/.test(url.pathname)) {
        await route.fulfill({ json: { results: [] } });
      } else if (/^\/rest\/api\/content\/\d+$/.test(url.pathname)) {
        await route.fulfill({ status: 401, json: { message: 'Unauthorized' } });
      } else if (url.pathname === '/rest/api/content') {
        await route.fulfill({ json: { results: SIMPLE_PAGES, _links: {} } });
      } else {
        await route.fulfill({ contentType: 'text/html', body: MOCK_CONFLUENCE_HTML });
      }
    });

    const mockPage = await context.newPage();
    await mockPage.goto(`${MOCK_BASE}/spaces/TEST/pages/100/Home`);

    const popup = await openPopup(context, extensionId, mockPage);

    await popup.locator('#space-btn').click();

    await expect(popup.locator('#status')).toHaveText(
      'Session expired. Reload Confluence and retry.',
      { timeout: 5000 },
    );
    await expect(popup.locator('#space-btn')).toBeEnabled({ timeout: 500 });
    await expect(popup.locator('#progress-bar-wrap')).toBeHidden({ timeout: 500 });
  });
});

test.describe('Emoji replacement', () => {
  test('Confluence emoticons and Twitter emojis are replaced with Unicode', async ({ context, extensionId }) => {
    const pages = [
      { id: '100', title: 'Home', ancestors: [] },
    ];
    const content = {
      '100': '<h1>Status</h1>'
        + '<p>Approved <img class="emoticon" src="/s/abc/images/icons/emoticons/check.svg" alt="(tick)"></p>'
        + '<p>Celebrate <img class="emoji" src="/plugins/servlet/twitterEmojiRedirector?shortname=:tada:&size=16" alt="tada"></p>',
    };

    await context.route(`${MOCK_BASE}/**`, buildMockRouter(pages, content));
    const { zip } = await triggerExportAndCapture(context, extensionId);

    const homeMd = await zip.file('Home.md').async('string');
    expect(homeMd).toContain('✅');
    expect(homeMd).toContain('🎉');
    expect(homeMd).not.toContain('emoticons/check');
    expect(homeMd).not.toContain('twitterEmojiRedirector');
  });
});

test.describe('Cross-space and unknown links', () => {
  test('preserves links to pages not in the exported space', async ({ context, extensionId }) => {
    const pages = [
      { id: '100', title: 'Home', ancestors: [] },
    ];
    const content = {
      // Link to pageId 999 which is not in this space's page index
      '100': '<h1>Home</h1>'
        + '<p>See <a href="/spaces/OTHER/pages/999/External-Page">External Page</a></p>'
        + '<p>And <a href="https://example.com">External Site</a></p>',
    };

    await context.route(`${MOCK_BASE}/**`, buildMockRouter(pages, content));
    const { zip } = await triggerExportAndCapture(context, extensionId);

    const homeMd = await zip.file('Home.md').async('string');
    // Unknown pageId link should be preserved as original Confluence URL
    expect(homeMd).toContain('/spaces/OTHER/pages/999/External-Page');
    // External links should also be preserved
    expect(homeMd).toContain('https://example.com');
  });
});

test.describe('Duplicate-title pages', () => {
  test('exports pages with identical titles using -2 suffix', async ({ context, extensionId }) => {
    const pages = [
      { id: '100', title: 'Home', ancestors: [] },
      { id: '101', title: 'FAQ', ancestors: [{ id: '100', title: 'Home' }] },
      { id: '102', title: 'FAQ', ancestors: [{ id: '100', title: 'Home' }] },
    ];
    const content = {
      '100': '<h1>Home</h1><p>Welcome.</p>',
      '101': '<h2>FAQ</h2><p>First FAQ page.</p>',
      '102': '<h2>FAQ</h2><p>Second FAQ page.</p>',
    };

    await context.route(`${MOCK_BASE}/**`, buildMockRouter(pages, content));
    const { zip } = await triggerExportAndCapture(context, extensionId);

    const paths = Object.keys(zip.files).filter(p => p.endsWith('.md'));
    expect(paths).toContain('Home/FAQ.md');
    expect(paths).toContain('Home/FAQ-2.md');

    // Verify both have distinct content
    const faq1 = await zip.file('Home/FAQ.md').async('string');
    const faq2 = await zip.file('Home/FAQ-2.md').async('string');
    expect(faq1).toContain('First FAQ page');
    expect(faq2).toContain('Second FAQ page');
  });
});

test.describe('Chunked zip export', () => {
  const CHUNK_SIZE = 50;
  const PAGE_COUNT = CHUNK_SIZE + 3; // 53 pages → 2 zips

  function generatePages(count) {
    const pages = [];
    const content = {};
    for (let i = 0; i < count; i++) {
      const id = String(200 + i);
      pages.push({ id, title: `Page ${id}`, ancestors: [] });
      content[id] = `<p>Content of page ${id}.</p>`;
    }
    return { pages, content };
  }

  test('splits export into multiple zips when pages exceed chunk size', async ({ context, extensionId }) => {
    const { pages, content } = generatePages(PAGE_COUNT);
    await context.route(`${MOCK_BASE}/**`, buildMockRouter(pages, content));

    const { zips, popup } = await triggerExportAndCapture(context, extensionId);

    expect(zips.length).toBe(2);
    expect(zips[0].filename).toBe('Test-Space-1.zip');
    expect(zips[1].filename).toBe('Test-Space-2.zip');

    const firstZipMds = Object.keys(zips[0].zip.files).filter(p => p.endsWith('.md'));
    const secondZipMds = Object.keys(zips[1].zip.files).filter(p => p.endsWith('.md'));
    expect(firstZipMds.length).toBe(CHUNK_SIZE);
    expect(secondZipMds.length).toBe(PAGE_COUNT - CHUNK_SIZE);

    await expect(popup.locator('#status')).toHaveText(`Done! ${PAGE_COUNT} pages in 2 zips`);
  });

  test('downloads extract script alongside chunked zips', async ({ context, extensionId }) => {
    const { pages, content } = generatePages(PAGE_COUNT);
    await context.route(`${MOCK_BASE}/**`, buildMockRouter(pages, content));

    const { zips, otherFiles } = await triggerExportAndCapture(context, extensionId);

    expect(zips.length).toBe(2);
    expect(otherFiles.length).toBe(1);

    const script = otherFiles[0];
    expect(script.filename).toBe('Test-Space-extract.sh');
    const scriptContent = script.data.toString('utf-8');
    expect(scriptContent).toContain('#!/bin/bash');
    expect(scriptContent).toContain('FOLDER="Test-Space"');
    expect(scriptContent).toContain('Test-Space-*.zip');
    expect(scriptContent).toContain('unzip -o "$f" -d "$FOLDER"');
  });

  test('does not download extract script for single-chunk export', async ({ context, extensionId }) => {
    const { pages, content } = generatePages(CHUNK_SIZE);
    await context.route(`${MOCK_BASE}/**`, buildMockRouter(pages, content));

    const { zips, otherFiles } = await triggerExportAndCapture(context, extensionId);

    expect(zips.length).toBe(1);
    expect(otherFiles.length).toBe(0);
  });

  test('export completes without error when popup closes mid-export', async ({ context, extensionId }) => {
    const { pages, content } = generatePages(CHUNK_SIZE);
    await context.route(`${MOCK_BASE}/**`, buildMockRouter(pages, content));

    const mockPage = await context.newPage();
    await mockPage.goto(`${MOCK_BASE}/spaces/TEST/pages/200/Page-200`);

    const sw = await interceptDownloads(context);
    await sw.evaluate(() => {
      globalThis.__swErrors = [];
      self.addEventListener('error', (e) => { globalThis.__swErrors.push(e.message); });
      self.addEventListener('unhandledrejection', (e) => { globalThis.__swErrors.push(e.reason?.message ?? String(e.reason)); });
    });

    const popup = await openPopup(context, extensionId, mockPage);
    await popup.locator('#space-btn').click();

    // Wait briefly for export to start, then close the popup (disconnects port)
    await popup.waitForFunction(
      () => document.getElementById('status').textContent.includes('pages'),
      { timeout: 5000 },
    );
    await popup.close();

    // Give the service worker time to finish the export with the disconnected port
    await sw.evaluate(() => new Promise(r => setTimeout(r, 3000)));

    const errors = await sw.evaluate(() => globalThis.__swErrors);
    const disconnectErrors = errors.filter(e => e.includes('disconnected'));
    expect(disconnectErrors).toEqual([]);

    const downloads = await sw.evaluate(() => globalThis.__capturedDownloads);
    expect(downloads.filter(d => d.filename.endsWith('.zip')).length).toBe(1);
  });

  test('produces single zip without part suffix when pages fit in one chunk', async ({ context, extensionId }) => {
    const { pages, content } = generatePages(CHUNK_SIZE);
    await context.route(`${MOCK_BASE}/**`, buildMockRouter(pages, content));

    const { zips } = await triggerExportAndCapture(context, extensionId);

    expect(zips.length).toBe(1);
    expect(zips[0].filename).toBe('Test-Space.zip');
  });
});

test.describe('Large zip chunked transfer', () => {
  test('downloads correctly when base64 exceeds message chunk size', async ({ context, extensionId }) => {
    // Create a page with a large attachment that forces the chunked transfer path
    const largeBody = Buffer.alloc(4096, 0x42); // 4 KB attachment
    const pages = [{ id: '100', title: 'Home', ancestors: [] }];
    const content = {
      '100': '<h1>Home</h1><img src="/download/attachments/100/big.png" alt="big">',
    };

    await context.route(`${MOCK_BASE}/**`, buildMockRouter(pages, content, {
      attachmentBodies: { 'big.png': largeBody },
    }));

    // Override the chunk size to a tiny value to force the chunked code path
    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceworker');
    await sw.evaluate(() => { globalThis.__msgChunkBytes = 100; });

    const { zip, zips } = await triggerExportAndCapture(context, extensionId);

    expect(zips.length).toBe(1);
    const imgData = await zip.file('images/big.png').async('uint8array');
    expect(imgData.length).toBe(4096);
    expect(imgData[0]).toBe(0x42);

    // Clean up override
    await sw.evaluate(() => { delete globalThis.__msgChunkBytes; });
  });
});

test.describe('Draw.io diagram export', () => {
  const DRAWIO_PAGES = [
    { id: '300', title: 'Architecture', ancestors: [] },
  ];

  const DRAWIO_PLACEHOLDER_HTML = '<h1>Architecture</h1>'
    + '<span id="drawio-macro-content-abc123" class="ap-container">Loading...</span>'
    + '<p>See diagram above.</p>';

  const DRAWIO_CONTENT = {
    '300': DRAWIO_PLACEHOLDER_HTML,
  };

  const DRAWIO_ATTACHMENTS = {
    '300': [
      { title: 'arch.drawio', _links: { download: '/download/attachments/300/arch.drawio?version=1' } },
      { title: 'arch.drawio.png', _links: { download: '/download/attachments/300/arch.drawio.png?version=1' } },
    ],
  };

  test('page with draw.io diagram: zip contains source, PNG, and markdown references PNG', async ({ context, extensionId }) => {
    await context.route(`${MOCK_BASE}/**`, buildMockRouter(DRAWIO_PAGES, DRAWIO_CONTENT, {
      pageAttachments: DRAWIO_ATTACHMENTS,
      attachmentBodies: {
        'arch.drawio': Buffer.from('<mxfile>diagram-xml</mxfile>'),
        'arch.drawio.png': Buffer.from('PNG-binary-data'),
      },
    }));

    const { zip } = await triggerExportAndCapture(context, extensionId);
    const allPaths = Object.keys(zip.files);

    // .drawio source in zip
    expect(allPaths).toContain('images/arch.drawio');
    const drawioData = await zip.file('images/arch.drawio').async('string');
    expect(drawioData).toBe('<mxfile>diagram-xml</mxfile>');

    // .drawio.png in zip
    expect(allPaths).toContain('images/arch.drawio.png');
    const pngData = await zip.file('images/arch.drawio.png').async('string');
    expect(pngData).toBe('PNG-binary-data');

    // Markdown references the PNG
    const md = await zip.file('Architecture.md').async('string');
    expect(md).toContain('./images/arch.drawio.png');

    // Draw.io placeholder HTML is not in the Markdown output
    expect(md).not.toContain('drawio-macro-content');
    expect(md).not.toContain('Loading...');
  });

  test('page with draw.io diagram and regular image: both appear correctly', async ({ context, extensionId }) => {
    const pages = [
      { id: '400', title: 'Mixed', ancestors: [] },
    ];
    const content = {
      '400': '<h1>Mixed</h1>'
        + '<span id="drawio-macro-content-xyz" class="ap-container">Loading diagram...</span>'
        + '<img src="/download/attachments/400/photo.png" alt="Photo">',
    };
    const pageAttachments = {
      '400': [
        { title: 'flow.drawio', _links: { download: '/download/attachments/400/flow.drawio' } },
        { title: 'flow.drawio.png', _links: { download: '/download/attachments/400/flow.drawio.png' } },
      ],
    };

    await context.route(`${MOCK_BASE}/**`, buildMockRouter(pages, content, {
      pageAttachments,
      attachmentBodies: {
        'flow.drawio': Buffer.from('<mxfile>flow</mxfile>'),
        'flow.drawio.png': Buffer.from('flow-png'),
        'photo.png': Buffer.from('photo-bytes'),
      },
    }));

    const { zip } = await triggerExportAndCapture(context, extensionId);
    const allPaths = Object.keys(zip.files);

    // Draw.io files present
    expect(allPaths).toContain('images/flow.drawio');
    expect(allPaths).toContain('images/flow.drawio.png');

    // Regular image also present
    expect(allPaths).toContain('images/photo.png');

    // Markdown references both
    const md = await zip.file('Mixed.md').async('string');
    expect(md).toContain('./images/flow.drawio.png');
    expect(md).toContain('./images/photo.png');
  });
});

test.describe('PlantUML export', () => {
  const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47];

  function plantumlMacro(id, name, label) {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="120px" height="60px" viewBox="0 0 120 60">'
      + `<rect x="5" y="5" width="110" height="50" fill="#fee"/><text x="15" y="35">${label}</text></svg>`;
    const escaped = svg.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    return `<div class="plantuml-macro"><div id="viewer-${id}"></div>`
      + `<script type="text/javascript">//<![CDATA[ createViewer('${id}', '${name}', 'fit', 'bottom', \`${escaped}\`); //]]></script></div>`;
  }

  const PAGES = [{ id: '600', title: 'Flows', ancestors: [] }, { id: '601', title: 'Plain', ancestors: [] }];
  const CONTENT = {
    '600': `<h1>Flows</h1>${plantumlMacro('aa11', 'login flow', 'One')}<p>between</p>${plantumlMacro('bb22', 'login flow', 'Two')}`,
    '601': '<p>No diagrams here.</p>',
  };

  test('page with two diagrams: zip has svg and png per diagram and the markdown links them', async ({ context, extensionId }) => {
    await context.route(`${MOCK_BASE}/**`, buildMockRouter(PAGES, CONTENT));

    const { zip } = await triggerExportAndCapture(context, extensionId);
    const allPaths = Object.keys(zip.files);

    for (const name of ['login-flow', 'login-flow-2']) {
      expect(allPaths).toContain(`images/${name}.svg`);
      expect(allPaths).toContain(`images/${name}.png`);
      const png = await zip.file(`images/${name}.png`).async('uint8array');
      expect([...png.slice(0, PNG_SIGNATURE.length)]).toEqual(PNG_SIGNATURE);
    }
    expect(await zip.file('images/login-flow.svg').async('string')).toContain('One</text>');

    const md = await zip.file('Flows.md').async('string');
    expect(md).toContain('[![login flow](./images/login-flow.png)](./images/login-flow.svg)');
    expect(md).toContain('[![login flow](./images/login-flow-2.png)](./images/login-flow-2.svg)');
    expect(md).not.toContain('createViewer');
    expect(md).not.toContain('&lt;svg');
  });

  test('page without diagrams is exported unchanged', async ({ context, extensionId }) => {
    await context.route(`${MOCK_BASE}/**`, buildMockRouter(PAGES, CONTENT));

    const { zip } = await triggerExportAndCapture(context, extensionId);

    const md = await zip.file('Plain.md').async('string');
    expect(md).toContain('No diagrams here.');
    expect(md).not.toContain('images/');
  });
});

test.describe('Comment export', () => {
  function comment(id, author, date, body, parentId) {
    return {
      id,
      type: 'comment',
      body: { view: { value: body } },
      history: { createdBy: { displayName: author }, createdDate: date },
      ancestors: parentId ? [{ id: parentId, type: 'comment' }] : [],
      extensions: { location: 'footer' },
    };
  }

  test('page comments with replies appear in a Comments section', async ({ context, extensionId }) => {
    const pages = [{ id: '500', title: 'Discussed', ancestors: [] }];
    const content = { '500': '<p>Page body.</p>' };
    const pageComments = {
      '500': [
        comment('1', 'Bob Meyer', '2026-03-02T10:00:00.000+01:00', '<p>Nice page</p>'),
        comment('2', 'Anna Kurz', '2026-03-03T09:00:00.000+01:00', '<p>Agreed</p>', '1'),
      ],
    };
    await context.route(`${MOCK_BASE}/**`, buildMockRouter(pages, content, { pageComments }));

    const { zip } = await triggerExportAndCapture(context, extensionId);
    const md = await zip.file('Discussed.md').async('string');

    expect(md).toContain('Page body.');
    expect(md).toContain('## Comments');
    expect(md).toMatch(/-\s+\*\*Bob Meyer\*\* \(2026-03-02\): Nice page\n\s+-\s+\*\*Anna Kurz\*\* \(2026-03-03\): Agreed/);
  });

  test('inline comments become footnotes at the marked text', async ({ context, extensionId }) => {
    const pages = [{ id: '501', title: 'Annotated', ancestors: [] }];
    const content = {
      '501': '<p>The <span class="inline-comment-marker" data-ref="abc">budget</span> is fixed.</p>',
    };
    const inlineComment = {
      ...comment('10', 'Anna Kurz', '2026-03-01T10:00:00.000+01:00', '<p>Which budget?</p>'),
      extensions: {
        location: 'inline',
        inlineProperties: { markerRef: 'abc', originalSelection: 'budget' },
        resolution: { status: 'resolved' },
      },
    };
    await context.route(`${MOCK_BASE}/**`, buildMockRouter(pages, content, { pageComments: { '501': [inlineComment] } }));

    const { zip } = await triggerExportAndCapture(context, extensionId);
    const md = await zip.file('Annotated.md').async('string');

    expect(md).toContain('The budget[^c1] is fixed.');
    expect(md).toContain('[^c1]: **Anna Kurz** (2026-03-01, resolved): Which budget?');
    expect(md).not.toContain('## Comments');
  });
});
