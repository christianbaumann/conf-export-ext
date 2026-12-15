import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { parseHTML } from 'linkedom';

const __dir = dirname(fileURLToPath(import.meta.url));
const root = join(__dir, '../..');
const offscreenSrc = readFileSync(join(root, 'offscreen.js'), 'utf8');
const turndownSrc = readFileSync(join(root, 'vendor/turndown.js'), 'utf8');
const gfmSrc = readFileSync(join(root, 'vendor/turndown-plugin-gfm.js'), 'utf8');

function buildMockContext() {
  const createdAnchors = [];
  const revokedUrls = [];
  const blobsCreated = [];
  let blobCounter = 0;
  const listeners = [];

  const ctx = {
    // TurndownService stub
    TurndownService: class {
      use() {}
      addRule() {}
      turndown() { return ''; }
    },
    turndownPluginGfm: { gfm: {} },

    // DOM stubs
    atob(b64) { return Buffer.from(b64, 'base64').toString('binary'); },
    Uint8Array,
    Blob: class {
      constructor(parts, opts) {
        this.parts = parts;
        this.type = opts?.type;
        blobsCreated.push(this);
      }
    },
    URL: {
      createObjectURL() {
        blobCounter++;
        return `blob:chrome-extension://fake/${blobCounter}`;
      },
      revokeObjectURL(url) { revokedUrls.push(url); },
    },
    document: {
      createElement(tag) {
        const el = { tagName: tag, href: '', download: '', click() { this._clicked = true; }, remove() { this._removed = true; }, _clicked: false, _removed: false };
        createdAnchors.push(el);
        return el;
      },
      body: {
        appendChild() {},
      },
    },
    setTimeout(fn) { fn(); },

    // Chrome runtime stub
    chrome: {
      runtime: {
        onMessage: {
          addListener(fn) { listeners.push(fn); },
        },
      },
    },

    // Expose test helpers
    _createdAnchors: createdAnchors,
    _revokedUrls: revokedUrls,
    _blobsCreated: blobsCreated,
    _listeners: listeners,
  };

  return ctx;
}

/** Polyfill HTMLTableElement.rows and HTMLTableRowElement.cells for linkedom */
function polyfillTableApi(document) {
  const proto = Object.getPrototypeOf(document.createElement('div'));
  Object.defineProperty(proto, 'rows', {
    get() {
      if (this.tagName === 'TABLE') return this.querySelectorAll('tr');
      return undefined;
    },
    configurable: true,
  });
  Object.defineProperty(proto, 'cells', {
    get() {
      if (this.tagName === 'TR') return this.querySelectorAll('td, th');
      return undefined;
    },
    configurable: true,
  });
}

/** Build a context with real DOM (linkedom) + real Turndown + GFM plugin */
function buildDomContext() {
  const { document, Node } = parseHTML('<!DOCTYPE html><html><body></body></html>');
  polyfillTableApi(document);
  const listeners = [];

  const ctx = {
    document,
    Node,
    atob(b64) { return Buffer.from(b64, 'base64').toString('binary'); },
    Uint8Array,
    Blob: class {},
    URL: {
      createObjectURL() { return 'blob:fake'; },
      revokeObjectURL() {},
    },
    setTimeout(fn) { fn(); },
    Array,
    chrome: {
      runtime: {
        onMessage: {
          addListener(fn) { listeners.push(fn); },
        },
      },
    },
    _listeners: listeners,
  };

  // Load real Turndown + GFM plugin into context
  runInNewContext(turndownSrc, ctx);
  runInNewContext(gfmSrc, ctx);
  // Load offscreen.js
  runInNewContext(offscreenSrc, ctx);

  return ctx;
}

function sendMessage(ctx, msg) {
  return new Promise((resolve) => {
    for (const listener of ctx._listeners) {
      listener(msg, {}, resolve);
    }
  });
}

/** Helper: convert HTML to Markdown via the offscreen convert-html action */
async function convertHtml(ctx, html) {
  const result = await sendMessage(ctx, { action: 'convert-html', html });
  assert.ok(!result.error, `Conversion error: ${result.error}`);
  return result.markdown.trim();
}


describe('offscreen trigger-download', () => {
  let ctx;

  beforeEach(() => {
    ctx = buildMockContext();
    runInNewContext(offscreenSrc, ctx);
  });

  it('creates anchor with correct download filename', async () => {
    const base64 = Buffer.from('fake-zip-data').toString('base64');
    await sendMessage(ctx, { action: 'trigger-download', base64, filename: 'My-Space.zip' });

    assert.equal(ctx._createdAnchors.length, 1);
    const anchor = ctx._createdAnchors[0];
    assert.equal(anchor.download, 'My-Space.zip');
    assert.ok(anchor.href.startsWith('blob:'));
    assert.ok(anchor._clicked);
    assert.ok(anchor._removed);
  });

  it('revokes the blob URL after download', async () => {
    const base64 = Buffer.from('data').toString('base64');
    await sendMessage(ctx, { action: 'trigger-download', base64, filename: 'test.zip' });

    assert.equal(ctx._revokedUrls.length, 1);
    assert.ok(ctx._revokedUrls[0].startsWith('blob:'));
  });

  it('trigger-download-from-chunks assembles chunks and downloads', async () => {
    const part1 = Buffer.from('hello').toString('base64');
    const part2 = Buffer.from(' world').toString('base64');

    await sendMessage(ctx, { action: 'blob-chunk', chunk: part1 });
    await sendMessage(ctx, { action: 'blob-chunk', chunk: part2 });
    await sendMessage(ctx, { action: 'trigger-download-from-chunks', filename: 'Space-1.zip' });

    assert.equal(ctx._createdAnchors.length, 1);
    const anchor = ctx._createdAnchors[0];
    assert.equal(anchor.download, 'Space-1.zip');
    assert.ok(anchor._clicked);
  });

  it('multi-chunk Blob is assembled from per-chunk Uint8Arrays, not a joined base64 string', async () => {
    // Memory-safety regression: avoid the giant pendingChunks.join('') string.
    const part1 = Buffer.from([0x50, 0x4b, 0x03]).toString('base64');
    const part2 = Buffer.from([0x04, 0x14, 0x00]).toString('base64');

    await sendMessage(ctx, { action: 'blob-chunk', chunk: part1 });
    await sendMessage(ctx, { action: 'blob-chunk', chunk: part2 });
    await sendMessage(ctx, { action: 'trigger-download-from-chunks', filename: 'a.zip' });

    assert.equal(ctx._blobsCreated.length, 1, 'one Blob created');
    const blob = ctx._blobsCreated[0];
    assert.ok(Array.isArray(blob.parts), 'Blob constructed with array of parts');
    assert.equal(blob.parts.length, 2, 'one part per blob-chunk message — not a single joined buffer');
    for (const p of blob.parts) {
      assert.ok(p instanceof Uint8Array, 'each part is a Uint8Array (decoded before Blob assembly)');
    }
    assert.deepEqual(Array.from(blob.parts[0]), [0x50, 0x4b, 0x03]);
    assert.deepEqual(Array.from(blob.parts[1]), [0x04, 0x14, 0x00]);
  });

  it('clears pending chunks after trigger-download-from-chunks', async () => {
    const chunk = Buffer.from('data').toString('base64');

    await sendMessage(ctx, { action: 'blob-chunk', chunk });
    await sendMessage(ctx, { action: 'trigger-download-from-chunks', filename: 'a.zip' });

    // Second download with new chunks should not include old data
    const chunk2 = Buffer.from('other').toString('base64');
    await sendMessage(ctx, { action: 'blob-chunk', chunk: chunk2 });
    await sendMessage(ctx, { action: 'trigger-download-from-chunks', filename: 'b.zip' });

    assert.equal(ctx._createdAnchors.length, 2);
    assert.equal(ctx._createdAnchors[1].download, 'b.zip');
  });
});

describe('table header normalization', () => {
  let ctx;

  beforeEach(() => {
    ctx = buildDomContext();
  });

  it('Pattern A — table with <th> headers converts to Markdown pipe table', async () => {
    const html = '<table><tr><th>Name</th><th>Age</th></tr><tr><td>Alice</td><td>30</td></tr></table>';
    const md = await convertHtml(ctx, html);
    assert.ok(md.includes('| Name | Age |'), `Expected pipe table header, got:\n${md}`);
    assert.ok(md.includes('| Alice | 30 |'), `Expected pipe table row, got:\n${md}`);
    assert.ok(md.includes('---'), `Expected separator row, got:\n${md}`);
  });

  it('Pattern B — table with <td><strong> headers converts, bold stripped', async () => {
    const html = '<table><tr><td><strong>Name</strong></td><td><strong>Age</strong></td></tr><tr><td>Bob</td><td>25</td></tr></table>';
    const md = await convertHtml(ctx, html);
    assert.ok(md.includes('| Name | Age |'), `Expected stripped bold headers, got:\n${md}`);
    assert.ok(md.includes('| Bob | 25 |'), `Expected data row, got:\n${md}`);
    assert.ok(!md.includes('<table>'), `Should not contain raw HTML table, got:\n${md}`);
  });

  it('Pattern C — headerless table converts, first row promoted to header', async () => {
    const html = '<table><tr><td>X</td><td>Y</td></tr><tr><td>1</td><td>2</td></tr></table>';
    const md = await convertHtml(ctx, html);
    assert.ok(md.includes('| X | Y |'), `Expected first row as header, got:\n${md}`);
    assert.ok(md.includes('| 1 | 2 |'), `Expected data row, got:\n${md}`);
    assert.ok(md.includes('---'), `Expected separator, got:\n${md}`);
  });

  it('empty table (no rows) does not throw', async () => {
    const html = '<table></table>';
    const result = await sendMessage(ctx, { action: 'convert-html', html });
    // normalizeTableHeaders skips empty tables; Turndown may error on them
    // but the convert-html handler catches errors gracefully
    assert.ok(typeof result.markdown === 'string');
  });

  it('table with only one row (header, no data) converts correctly', async () => {
    const html = '<table><tr><td>Only</td></tr></table>';
    const md = await convertHtml(ctx, html);
    assert.ok(md.includes('| Only |'), `Expected single-row table, got:\n${md}`);
  });

  it('single-cell table', async () => {
    const html = '<table><tr><td>Cell</td></tr></table>';
    const md = await convertHtml(ctx, html);
    assert.ok(md.includes('| Cell |'), `Expected single-cell table, got:\n${md}`);
  });

  it('table inside <div class="table-wrap"> (Confluence wrapper)', async () => {
    const html = '<div class="table-wrap"><table><tr><td>A</td><td>B</td></tr><tr><td>1</td><td>2</td></tr></table></div>';
    const md = await convertHtml(ctx, html);
    assert.ok(md.includes('| A | B |'), `Expected table inside wrapper, got:\n${md}`);
  });

  it('table with <colgroup> elements', async () => {
    const html = '<table><colgroup><col><col></colgroup><tr><td>A</td><td>B</td></tr><tr><td>1</td><td>2</td></tr></table>';
    const md = await convertHtml(ctx, html);
    assert.ok(md.includes('| A | B |'), `Expected table with colgroup, got:\n${md}`);
  });

  it('<td><strong>Header</strong></td> with whitespace text nodes around <strong>', async () => {
    const html = '<table><tr><td> <strong>Name</strong> </td><td><strong>Age</strong></td></tr><tr><td>A</td><td>1</td></tr></table>';
    const md = await convertHtml(ctx, html);
    assert.ok(md.includes('| Name | Age |'), `Expected bold stripped with whitespace, got:\n${md}`);
  });

  it('mixed <th> and <td> in first row (partial headers)', async () => {
    const html = '<table><tr><th>Col1</th><td>Col2</td></tr><tr><td>A</td><td>B</td></tr></table>';
    const md = await convertHtml(ctx, html);
    // The mixed row should be normalized — all cells become <th>
    assert.ok(md.includes('---'), `Expected separator (all normalized to headers), got:\n${md}`);
    assert.ok(!md.includes('<table>'), `Should not contain raw HTML, got:\n${md}`);
  });

  it('table with <thead> containing <th> (already working pattern)', async () => {
    const html = '<table><thead><tr><th>H1</th><th>H2</th></tr></thead><tbody><tr><td>A</td><td>B</td></tr></tbody></table>';
    const md = await convertHtml(ctx, html);
    assert.ok(md.includes('| H1 | H2 |'), `Expected thead table, got:\n${md}`);
    assert.ok(md.includes('| A | B |'), `Expected data row, got:\n${md}`);
  });

  it('multiple tables in one page — all normalized', async () => {
    const html = `
      <table><tr><td>T1A</td></tr><tr><td>T1B</td></tr></table>
      <p>Some text</p>
      <table><tr><td><strong>T2A</strong></td></tr><tr><td>T2B</td></tr></table>
    `;
    const md = await convertHtml(ctx, html);
    assert.ok(md.includes('| T1A |'), `Expected first table, got:\n${md}`);
    assert.ok(md.includes('| T2A |'), `Expected second table, got:\n${md}`);
    assert.ok(md.includes('Some text'), `Expected paragraph preserved, got:\n${md}`);
  });

  it('empty cell in header row', async () => {
    const html = '<table><tr><td></td><td>B</td></tr><tr><td>1</td><td>2</td></tr></table>';
    const md = await convertHtml(ctx, html);
    assert.ok(md.includes('| B |'), `Expected table with empty cell, got:\n${md}`);
    assert.ok(!md.includes('<table>'), `Should not contain raw HTML, got:\n${md}`);
  });

  it('cell content with links and images preserved after normalization', async () => {
    const html = '<table><tr><td>Header</td></tr><tr><td><a href="http://example.com">Link</a></td></tr></table>';
    const md = await convertHtml(ctx, html);
    assert.ok(md.includes('[Link]'), `Expected link preserved, got:\n${md}`);
  });
});

describe('cell content sanitization', () => {
  let ctx;

  beforeEach(() => {
    ctx = buildDomContext();
  });

  it('cell with literal | is escaped to \\|', async () => {
    const html = '<table><tr><th>Col</th></tr><tr><td>a | b</td></tr></table>';
    const md = await convertHtml(ctx, html);
    assert.ok(md.includes('a \\| b'), `Expected escaped pipe, got:\n${md}`);
  });

  it('cell with newline is flattened to <br>', async () => {
    const html = '<table><tr><th>Col</th></tr><tr><td><p>line1</p><p>line2</p></td></tr></table>';
    const md = await convertHtml(ctx, html);
    assert.ok(md.includes('<br>'), `Expected <br> for newline, got:\n${md}`);
    assert.ok(!md.includes('\n| line1\n| line2'), `Should not have broken rows, got:\n${md}`);
  });

  it('pipe inside code span (backticks) is NOT escaped', async () => {
    const html = '<table><tr><th>Col</th></tr><tr><td><code>a | b</code></td></tr></table>';
    const md = await convertHtml(ctx, html);
    assert.ok(md.includes('`a | b`') || md.includes('`a \\| b`') === false, `Expected pipe preserved in code span, got:\n${md}`);
    // The code span should contain the raw pipe
    assert.ok(md.includes('`a | b`'), `Expected raw pipe in code span, got:\n${md}`);
  });

  it('multiple pipes in one cell', async () => {
    const html = '<table><tr><th>Col</th></tr><tr><td>a | b | c</td></tr></table>';
    const md = await convertHtml(ctx, html);
    assert.ok(md.includes('a \\| b \\| c'), `Expected all pipes escaped, got:\n${md}`);
  });

  it('cell with <br> tag', async () => {
    const html = '<table><tr><th>Col</th></tr><tr><td>line1<br>line2</td></tr></table>';
    const md = await convertHtml(ctx, html);
    // Both values should be in the same table cell row, joined by <br>
    const dataRows = md.split('\n').filter(l => l.includes('line1') || l.includes('line2'));
    assert.equal(dataRows.length, 1, `Expected both lines in one row, got:\n${md}`);
  });

  it('cell with <p> tags (multi-paragraph content)', async () => {
    const html = '<table><tr><th>Col</th></tr><tr><td><p>Para 1</p><p>Para 2</p></td></tr></table>';
    const md = await convertHtml(ctx, html);
    assert.ok(md.includes('Para 1'), `Expected para 1, got:\n${md}`);
    assert.ok(md.includes('Para 2'), `Expected para 2, got:\n${md}`);
    // Both paragraphs should be in the same table row
    const dataRows = md.split('\n').filter(l => l.includes('Para'));
    assert.equal(dataRows.length, 1, `Expected both paras in one row, got:\n${md}`);
  });

  it('cell with only whitespace', async () => {
    const html = '<table><tr><th>Col</th></tr><tr><td>   </td></tr></table>';
    const md = await convertHtml(ctx, html);
    assert.ok(md.includes('|'), `Expected table structure preserved, got:\n${md}`);
  });
});

describe('regression — existing functionality', () => {
  let ctx;

  beforeEach(() => {
    ctx = buildDomContext();
  });

  it('convert-html action still returns markdown', async () => {
    const result = await sendMessage(ctx, { action: 'convert-html', html: '<h1>Title</h1>' });
    assert.ok(!result.error);
    assert.ok(result.markdown.includes('# Title'), `Expected heading, got: ${result.markdown}`);
  });

  it('non-table HTML content is unaffected by preprocessing', async () => {
    const html = '<h2>Heading</h2><p>Paragraph with <a href="http://example.com">link</a> and <strong>bold</strong>.</p><ul><li>Item</li></ul>';
    const md = await convertHtml(ctx, html);
    assert.ok(md.includes('## Heading'), `Expected h2, got:\n${md}`);
    assert.ok(md.includes('[link]'), `Expected link, got:\n${md}`);
    assert.ok(md.includes('**bold**'), `Expected bold, got:\n${md}`);
    assert.ok(md.includes('Item'), `Expected list item, got:\n${md}`);
  });

  it('ping action still responds', async () => {
    const result = await sendMessage(ctx, { action: 'ping' });
    assert.equal(result.ready, true);
  });
});

describe('inline comment footnotes', () => {
  let ctx;

  beforeEach(() => {
    ctx = buildDomContext();
  });

  it('appends a footnote reference after the marked text', async () => {
    const md = await convertHtml(ctx, '<p>Some <span class="inline-comment-marker" data-ref="r1" data-footnote="c1">marked text</span> here.</p>');
    assert.equal(md, 'Some marked text[^c1] here.');
  });

  it('appends one reference per footnote id', async () => {
    const md = await convertHtml(ctx, '<p><span data-footnote="c1 c2">text</span></p>');
    assert.equal(md, 'text[^c1][^c2]');
  });

  it('renders a footnote definition with replies indented', async () => {
    const md = await convertHtml(ctx, '<p>Body</p><div class="cee-footnote" data-id="c1">'
      + '<strong>Anna Kurz</strong> (2026-03-01): Inline remark'
      + '<ul><li><strong>Bob Meyer</strong> (2026-03-01): Reply</li></ul></div>');
    assert.equal(md, 'Body\n\n[^c1]: **Anna Kurz** (2026-03-01): Inline remark\n\n    -   **Bob Meyer** (2026-03-01): Reply');
  });

  it('indents continuation paragraphs of a footnote definition', async () => {
    const md = await convertHtml(ctx, '<div class="cee-footnote" data-id="c2">'
      + '<strong>Anna Kurz</strong> (2026-03-01):<p>One</p><p>Two</p></div>');
    assert.equal(md, '[^c2]: **Anna Kurz** (2026-03-01):\n\n    One\n\n    Two');
  });
});

describe('offscreen shorten-xml', () => {
  const OPTS = { baseUrl: 'https://jira.example.com', downloadedKeys: [], sourcePrefix: 'X', keyToPrefix: {} };

  it('returns the shortened XML as a string', async () => {
    const ctx = buildMockContext();
    ctx.shortenXml = () => ({ shortenedXml: '<item/>', epicLink: null });
    runInNewContext(offscreenSrc, ctx);
    assert.equal(await sendMessage(ctx, { action: 'shorten-xml', xml: '<x/>', opts: OPTS }), '<item/>');
  });

  it('returns { error } when the shortener throws', async () => {
    const ctx = buildMockContext();
    ctx.shortenXml = () => { throw new Error('XML parse error'); };
    runInNewContext(offscreenSrc, ctx);
    const res = await sendMessage(ctx, { action: 'shorten-xml', xml: '<x', opts: OPTS });
    assert.equal(res.error, 'XML parse error');
  });

  it('returns { error } when the XML holds no ticket item', async () => {
    const ctx = buildMockContext();
    ctx.shortenXml = () => ({ shortenedXml: null, epicLink: null });
    runInNewContext(offscreenSrc, ctx);
    const res = await sendMessage(ctx, { action: 'shorten-xml', xml: '<rss/>', opts: OPTS });
    assert.ok(res.error);
  });
});
