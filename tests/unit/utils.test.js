import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const __dir = dirname(fileURLToPath(import.meta.url));
const utilsSrc = readFileSync(join(__dir, '../../utils.js'), 'utf8');
const ctx = {};
runInNewContext(utilsSrc + '\nthis.CONFLUENCE_EMOTICON_MAP = CONFLUENCE_EMOTICON_MAP;\nthis.replaceEmojis = replaceEmojis;\nthis.replaceDrawioPlaceholders = replaceDrawioPlaceholders;\nthis.addCommentsToHtml = addCommentsToHtml;\n', ctx);
const {
  pageToFilename,
  pageToFolderName,
  buildPageIndex,
  computeRelativePath,
  rewriteInternalLinks,
  escapeParensForMarkdown,
  replaceEmojis,
  CONFLUENCE_EMOTICON_MAP,
  sanitizeZipPathSegment,
  sanitizeZipFilename,
  replaceDrawioPlaceholders,
  addCommentsToHtml,
  buildFrontmatter,
} = ctx;

describe('pageToFilename', () => {
  it('converts spaces to hyphens', () => {
    assert.equal(pageToFilename('My Page'), 'My-Page.md');
  });

  it('strips unsafe characters', () => {
    assert.equal(pageToFilename('Page: A/B'), 'Page-AB.md');
  });

  it('collapses multiple hyphens', () => {
    assert.equal(pageToFilename('A  B'), 'A-B.md');
  });

  it('trims leading and trailing whitespace', () => {
    assert.equal(pageToFilename('  Page  '), 'Page.md');
  });

  it('caps filename at 200 chars plus .md', () => {
    const long = 'A'.repeat(300);
    const result = pageToFilename(long);
    assert.equal(result, 'A'.repeat(200) + '.md');
  });

  it('strips null bytes and control characters', () => {
    assert.equal(pageToFilename('Page\x00Name'), 'PageName.md');
  });

  it('transliterates accented Latin characters to ASCII', () => {
    assert.equal(pageToFilename('202603 João Santos'), '202603-Joao-Santos.md');
  });

  it('removes replacement characters from broken titles', () => {
    assert.equal(pageToFilename('Jo\uFFFDo Santos'), 'Joo-Santos.md');
  });

  it('falls back to Untitled when title is undefined', () => {
    assert.equal(pageToFilename(undefined), 'Untitled.md');
  });

  it('falls back to Untitled when title is null', () => {
    assert.equal(pageToFilename(null), 'Untitled.md');
  });

  it('falls back to Untitled when title is empty string', () => {
    assert.equal(pageToFilename(''), 'Untitled.md');
  });

  it('falls back to Untitled when title is whitespace only', () => {
    assert.equal(pageToFilename('   '), 'Untitled.md');
  });
});

describe('pageToFolderName', () => {
  it('removes .md suffix', () => {
    assert.equal(pageToFolderName('My Page'), 'My-Page');
  });

  it('applies same sanitization as pageToFilename', () => {
    assert.equal(pageToFolderName('A/B'), 'AB');
  });
});

describe('sanitizeZipPathSegment', () => {
  it('keeps safe ASCII punctuation used in current exports', () => {
    assert.equal(
      sanitizeZipPathSegment('Industry integration standards & needs (US analysis)'),
      'Industry-integration-standards-&-needs-(US-analysis)',
    );
  });
});

describe('sanitizeZipFilename', () => {
  it('preserves the extension while transliterating the basename', () => {
    assert.equal(sanitizeZipFilename('Überblick final.pdf'), 'Uberblick-final.pdf');
  });

  it('falls back when the basename becomes empty', () => {
    assert.equal(sanitizeZipFilename('?.png'), 'file.png');
  });
});

describe('buildPageIndex', () => {
  it('indexes a root-level page with no ancestors', () => {
    const pages = [{ id: '1', title: 'Home', ancestors: [] }];
    const index = buildPageIndex(pages, 'Space');
    assert.equal(index.get('1').title, 'Home');
    assert.equal(index.get('1').zipPath, 'Space/Home.md');
  });

  it('builds nested path from ancestors', () => {
    const pages = [
      { id: '2', title: 'Child', ancestors: [{ title: 'Home' }, { title: 'Parent' }] },
    ];
    const index = buildPageIndex(pages, 'Space');
    assert.equal(index.get('2').title, 'Child');
    assert.equal(index.get('2').zipPath, 'Space/Home/Parent/Child.md');
  });

  it('handles pages with missing titles', () => {
    const pages = [
      { id: '1', title: undefined, ancestors: [] },
      { id: '2', title: 'Child', ancestors: [{ title: undefined }] },
    ];
    const index = buildPageIndex(pages, 'Space');
    assert.equal(index.get('1').zipPath, 'Space/Untitled.md');
    assert.equal(index.get('2').zipPath, 'Space/Untitled/Child.md');
  });

  it('handles pages with null titles', () => {
    const pages = [{ id: '1', title: null, ancestors: [] }];
    const index = buildPageIndex(pages, 'Space');
    assert.equal(index.get('1').zipPath, 'Space/Untitled.md');
  });

  it('indexes multiple pages', () => {
    const pages = [
      { id: '1', title: 'Home', ancestors: [] },
      { id: '2', title: 'Child', ancestors: [{ title: 'Home' }] },
    ];
    const index = buildPageIndex(pages, 'Space');
    assert.equal(index.size, 2);
    assert.equal(index.get('1').zipPath, 'Space/Home.md');
    assert.equal(index.get('2').zipPath, 'Space/Home/Child.md');
  });

  it('sanitizes titles in paths', () => {
    const pages = [
      { id: '1', title: 'My Page', ancestors: [] },
      { id: '2', title: 'Sub: Page', ancestors: [{ title: 'My Page' }] },
    ];
    const index = buildPageIndex(pages, 'Space');
    assert.equal(index.get('2').title, 'Sub: Page');
    assert.equal(index.get('2').zipPath, 'Space/My-Page/Sub-Page.md');
  });

  it('uses ASCII-safe paths for accented titles', () => {
    const pages = [
      { id: '1', title: 'Equipe', ancestors: [] },
      { id: '2', title: '202603 João Santos', ancestors: [{ title: 'Equipe' }] },
    ];
    const index = buildPageIndex(pages, 'Space');
    assert.equal(index.get('2').zipPath, 'Space/Equipe/202603-Joao-Santos.md');
  });

  it('appends suffix for duplicate filenames in same parent', () => {
    const pages = [
      { id: '1', title: 'Page', ancestors: [] },
      { id: '2', title: 'Page', ancestors: [] },
    ];
    const index = buildPageIndex(pages, 'Space');
    assert.equal(index.get('1').zipPath, 'Space/Page.md');
    assert.equal(index.get('2').zipPath, 'Space/Page-2.md');
  });

  it('appends incrementing suffixes for three duplicates', () => {
    const pages = [
      { id: '1', title: 'Page', ancestors: [] },
      { id: '2', title: 'Page', ancestors: [] },
      { id: '3', title: 'Page', ancestors: [] },
    ];
    const index = buildPageIndex(pages, 'Space');
    assert.equal(index.get('1').zipPath, 'Space/Page.md');
    assert.equal(index.get('2').zipPath, 'Space/Page-2.md');
    assert.equal(index.get('3').zipPath, 'Space/Page-3.md');
  });

  it('allows same filename in different parents without suffix', () => {
    const pages = [
      { id: '1', title: 'Page', ancestors: [{ title: 'A' }] },
      { id: '2', title: 'Page', ancestors: [{ title: 'B' }] },
    ];
    const index = buildPageIndex(pages, 'Space');
    assert.equal(index.get('1').zipPath, 'Space/A/Page.md');
    assert.equal(index.get('2').zipPath, 'Space/B/Page.md');
  });
});

describe('computeRelativePath', () => {
  it('computes path in the same directory', () => {
    assert.equal(computeRelativePath('Space/Home/A.md', 'Space/Home/B.md'), 'B.md');
  });

  it('computes path up one level', () => {
    assert.equal(computeRelativePath('Space/Home/Sub/Child.md', 'Space/Home/Sibling.md'), '../Sibling.md');
  });

  it('computes deep cross-tree path', () => {
    assert.equal(
      computeRelativePath('Space/Home/A/Deep.md', 'Space/Home/B/Other/Target.md'),
      '../B/Other/Target.md',
    );
  });

  it('computes path from space root to nested', () => {
    assert.equal(computeRelativePath('Space/Root.md', 'Space/Home/Child.md'), 'Home/Child.md');
  });

  it('computes path from nested to space root', () => {
    assert.equal(computeRelativePath('Space/Home/Child.md', 'Space/Root.md'), '../Root.md');
  });

  it('returns filename for self-reference in space root', () => {
    assert.equal(computeRelativePath('Space/Page.md', 'Space/Page.md'), 'Page.md');
  });
});

describe('rewriteInternalLinks', () => {
  it('rewrites known page link by pageId in path', () => {
    const pageIndex = new Map([['123', { title: 'Target', zipPath: 'Space/Home/Target.md' }]]);
    const html = '<a href="/spaces/SPACE/pages/123/Target">Target</a>';
    const result = rewriteInternalLinks(html, 'Space/Home/Source.md', pageIndex);
    assert.equal(result, '<a href="Target.md">Target</a>');
  });

  it('rewrites viewpage.action links', () => {
    const pageIndex = new Map([['456', { title: 'Other', zipPath: 'Space/Home/Sub/Other.md' }]]);
    const html = '<a href="/pages/viewpage.action?pageId=456">Other</a>';
    const result = rewriteInternalLinks(html, 'Space/Home/Source.md', pageIndex);
    assert.equal(result, '<a href="Sub/Other.md">Other</a>');
  });

  it('leaves unknown page links unchanged', () => {
    const pageIndex = new Map();
    const html = '<a href="/spaces/SPACE/pages/999/Unknown">Unknown</a>';
    const result = rewriteInternalLinks(html, 'Space/Home/Source.md', pageIndex);
    assert.equal(result, html);
  });

  it('leaves external links unchanged', () => {
    const pageIndex = new Map();
    const html = '<a href="https://example.com">External</a>';
    const result = rewriteInternalLinks(html, 'Space/Home/Source.md', pageIndex);
    assert.equal(result, html);
  });
});

describe('escapeParensForMarkdown', () => {
  it('encodes parentheses as percent-encoded equivalents', () => {
    assert.equal(
      escapeParensForMarkdown('E2E PoC draft (PI Planning).png'),
      'E2E PoC draft %28PI Planning%29.png',
    );
  });

  it('returns string unchanged when no parentheses', () => {
    assert.equal(escapeParensForMarkdown('image.png'), 'image.png');
  });

  it('handles multiple pairs of parentheses', () => {
    assert.equal(
      escapeParensForMarkdown('file (a) (b).png'),
      'file %28a%29 %28b%29.png',
    );
  });

  it('handles nested parentheses', () => {
    assert.equal(
      escapeParensForMarkdown('file ((nested)).png'),
      'file %28%28nested%29%29.png',
    );
  });
});

describe('replaceEmojis', () => {
  const mockShortcodeMap = { tada: '🎉', heart: '❤️', '+1': '👍' };

  it('replaces Confluence emoticon img with Unicode', () => {
    const html = '<p>Good <img class="emoticon" src="/s/abc/images/icons/emoticons/thumbs_up.svg" alt="thumbs up"> work</p>';
    assert.equal(replaceEmojis(html, {}), '<p>Good 👍 work</p>');
  });

  it('replaces Twitter emoji redirector img with Unicode', () => {
    const html = '<p>Party <img class="emoji" src="/plugins/servlet/twitterEmojiRedirector?shortname=:tada:&size=16" alt="tada"></p>';
    assert.equal(replaceEmojis(html, mockShortcodeMap), '<p>Party 🎉</p>');
  });

  it('replaces both types in the same HTML', () => {
    const html = '<img src="/s/x/images/icons/emoticons/smile.svg"> <img src="/x/twitterEmojiRedirector?shortname=:heart:&size=16">';
    const result = replaceEmojis(html, mockShortcodeMap);
    assert.equal(result, '🙂 ❤️');
  });

  it('handles .png emoticon extension', () => {
    const html = '<img src="/s/abc/images/icons/emoticons/check.png">';
    assert.equal(replaceEmojis(html, {}), '✅');
  });

  it('preserves unrecognized emoticon filenames', () => {
    const html = '<img src="/s/abc/images/icons/emoticons/unknown_thing.svg">';
    assert.equal(replaceEmojis(html, {}), html);
  });

  it('preserves unrecognized Twitter emoji shortcodes', () => {
    const html = '<img src="/x/twitterEmojiRedirector?shortname=:nonexistent_emoji_xyz:&size=16">';
    assert.equal(replaceEmojis(html, mockShortcodeMap), html);
  });

  it('handles emoticon img with extra attributes', () => {
    const html = '<img class="emoticon emoticon-tick" data-emoticon-name="tick" src="/s/abc/images/icons/emoticons/check.svg" alt="(tick)" title="(tick)">';
    assert.equal(replaceEmojis(html, {}), '✅');
  });

  it('replaces all 22 Confluence emoticons', () => {
    for (const [filename, emoji] of Object.entries(CONFLUENCE_EMOTICON_MAP)) {
      const html = `<img src="/s/x/images/icons/emoticons/${filename}.svg">`;
      assert.equal(replaceEmojis(html, {}), emoji, `${filename} should map to ${emoji}`);
    }
  });

  it('does not touch regular attachment images', () => {
    const html = '<img src="/download/attachments/123/diagram.png" alt="Diagram">';
    assert.equal(replaceEmojis(html, mockShortcodeMap), html);
  });
});

describe('replaceDrawioPlaceholders', () => {
  const img = (path, name) => ({ relativePath: path, name });

  it('replaces span placeholder with img tag', () => {
    const html = '<p>Before</p><span id="drawio-macro-content-abc123" class="ap-container">Loading...</span><p>After</p>';
    const result = replaceDrawioPlaceholders(html, [img('./images/arch.drawio.png', 'arch')]);
    assert.equal(result, '<p>Before</p><img src="./images/arch.drawio.png" alt="arch"><p>After</p>');
  });

  it('replaces old-style drawio-diagram-image img with new img tag', () => {
    const html = '<img class="drawio-diagram-image" src="data:image/png;base64,abc...">';
    const result = replaceDrawioPlaceholders(html, [img('./images/flow.drawio.png', 'flow')]);
    assert.equal(result, '<img src="./images/flow.drawio.png" alt="flow">');
  });

  it('replaces multiple placeholders in document order', () => {
    const html = '<span id="drawio-macro-content-1" class="x">A</span><p>text</p><span id="drawio-macro-content-2" class="y">B</span>';
    const result = replaceDrawioPlaceholders(html, [
      img('./images/first.drawio.png', 'first'),
      img('./images/second.drawio.png', 'second'),
    ]);
    assert.equal(result, '<img src="./images/first.drawio.png" alt="first"><p>text</p><img src="./images/second.drawio.png" alt="second">');
  });

  it('returns HTML unchanged when diagramImages is empty', () => {
    const html = '<p>No diagrams here</p>';
    assert.equal(replaceDrawioPlaceholders(html, []), html);
  });

  it('appends imgs when no placeholders exist in HTML', () => {
    const html = '<p>Content</p>';
    const result = replaceDrawioPlaceholders(html, [img('./images/d.drawio.png', 'd')]);
    assert.equal(result, '<p>Content</p>\n<p><img src="./images/d.drawio.png" alt="d"></p>');
  });

  it('returns HTML unchanged when no diagrams and no placeholders', () => {
    const html = '<p>Plain content</p>';
    assert.equal(replaceDrawioPlaceholders(html, []), html);
  });

  it('appends extra diagrams when more diagrams than placeholders', () => {
    const html = '<span id="drawio-macro-content-1" class="x">A</span>';
    const result = replaceDrawioPlaceholders(html, [
      img('./images/a.drawio.png', 'a'),
      img('./images/b.drawio.png', 'b'),
    ]);
    assert.equal(result, '<img src="./images/a.drawio.png" alt="a">\n<p><img src="./images/b.drawio.png" alt="b"></p>');
  });

  it('removes extra placeholders when more placeholders than diagrams', () => {
    const html = '<span id="drawio-macro-content-1" class="x">A</span><span id="drawio-macro-content-2" class="y">B</span>';
    const result = replaceDrawioPlaceholders(html, [img('./images/only.drawio.png', 'only')]);
    assert.equal(result, '<img src="./images/only.drawio.png" alt="only">');
  });

  it('handles span placeholder with nested content', () => {
    const html = '<span id="drawio-macro-content-nested" class="ap-container"><div><p>Loading diagram...</p></div></span>';
    const result = replaceDrawioPlaceholders(html, [img('./images/nested.drawio.png', 'nested')]);
    assert.equal(result, '<img src="./images/nested.drawio.png" alt="nested">');
  });

  it('removes drawio script blocks even without matching span', () => {
    const html = '<p>Before</p><script type="text/javascript">var drawioViewerInit = true;</script><p>After</p>';
    const result = replaceDrawioPlaceholders(html, []);
    assert.equal(result, '<p>Before</p><p>After</p>');
  });

  it('preserves non-drawio script blocks', () => {
    const html = '<p>Before</p><script type="text/javascript">console.log("hello");</script><p>After</p>';
    const result = replaceDrawioPlaceholders(html, []);
    assert.equal(result, html);
  });

  it('handles mixed: span placeholder + old-style img + unmatched diagram', () => {
    const html = '<span id="drawio-macro-content-1" class="x">X</span><p>gap</p><img class="drawio-diagram-image" src="data:image/png;base64,abc">';
    const result = replaceDrawioPlaceholders(html, [
      img('./images/a.drawio.png', 'a'),
      img('./images/b.drawio.png', 'b'),
      img('./images/c.drawio.png', 'c'),
    ]);
    assert.equal(
      result,
      '<img src="./images/a.drawio.png" alt="a"><p>gap</p><img src="./images/b.drawio.png" alt="b">\n<p><img src="./images/c.drawio.png" alt="c"></p>',
    );
  });
});

describe('addCommentsToHtml', () => {
  function comment(id, { author = 'Bob Meyer', date = '2026-03-02T10:00:00.000+01:00', body = '<p>Nice page</p>', parentId } = {}) {
    return {
      id,
      type: 'comment',
      body: { view: { value: body } },
      history: { createdBy: { displayName: author }, createdDate: date },
      ancestors: parentId ? [{ id: parentId, type: 'comment' }] : [],
      extensions: { location: 'footer' },
    };
  }

  it('returns html unchanged when there are no comments', () => {
    assert.equal(addCommentsToHtml('<p>Body</p>', []), '<p>Body</p>');
  });

  it('appends a comments section with author, date and single-paragraph body inline', () => {
    const result = addCommentsToHtml('<p>Body</p>', [comment('1')]);
    assert.equal(
      result,
      '<p>Body</p>\n<h2>Comments</h2><ul><li><strong>Bob Meyer</strong> (2026-03-02): Nice page</li></ul>',
    );
  });

  it('nests replies under their parent comment', () => {
    const result = addCommentsToHtml('', [
      comment('1'),
      comment('2', { author: 'Anna Kurz', date: '2026-03-03T09:00:00.000Z', body: '<p>Reply</p>', parentId: '1' }),
    ]);
    assert.equal(
      result,
      '\n<h2>Comments</h2><ul><li><strong>Bob Meyer</strong> (2026-03-02): Nice page'
        + '<ul><li><strong>Anna Kurz</strong> (2026-03-03): Reply</li></ul></li></ul>',
    );
  });

  it('uses the nearest comment ancestor as parent for deep replies', () => {
    const deep = comment('3', { body: '<p>Deep</p>' });
    deep.ancestors = [{ id: '1', type: 'comment' }, { id: '2', type: 'comment' }];
    const result = addCommentsToHtml('', [comment('1'), comment('2', { body: '<p>Mid</p>', parentId: '1' }), deep]);
    assert.ok(result.includes('Mid<ul><li><strong>Bob Meyer</strong> (2026-03-02): Deep</li></ul>'));
  });

  it('nests reply-to-reply under its direct parent regardless of ancestor order', () => {
    const c2 = comment('2', { body: '<p>Mid</p>' });
    c2.ancestors = [{ id: '1', type: 'comment' }];
    const c3 = comment('3', { body: '<p>Deep</p>' });
    c3.ancestors = [{ id: '2', type: 'comment' }, { id: '1', type: 'comment' }];
    const result = addCommentsToHtml('', [comment('1'), c2, c3]);
    assert.ok(result.includes('Mid<ul><li><strong>Bob Meyer</strong> (2026-03-02): Deep</li></ul>'));
  });

  it('omits parentheses when a comment has neither date nor flags', () => {
    const c = comment('1');
    delete c.history.createdDate;
    assert.ok(addCommentsToHtml('', [c]).includes('<li><strong>Bob Meyer</strong>: Nice page</li>'));
  });

  it('treats a reply whose parent is missing as a top-level comment', () => {
    const result = addCommentsToHtml('', [comment('2', { parentId: '99' })]);
    assert.equal(result, '\n<h2>Comments</h2><ul><li><strong>Bob Meyer</strong> (2026-03-02): Nice page</li></ul>');
  });

  it('keeps multi-paragraph bodies as block content', () => {
    const result = addCommentsToHtml('', [comment('1', { body: '<p>One</p><p>Two</p>' })]);
    assert.ok(result.includes('<li><strong>Bob Meyer</strong> (2026-03-02):<p>One</p><p>Two</p></li>'));
  });

  it('escapes HTML in author names', () => {
    const result = addCommentsToHtml('', [comment('1', { author: '<b>Eve</b> & Co' })]);
    assert.ok(result.includes('<strong>&lt;b&gt;Eve&lt;/b&gt; &amp; Co</strong>'));
  });

  it('falls back to Unknown when author is missing', () => {
    const c = comment('1');
    delete c.history.createdBy;
    assert.ok(addCommentsToHtml('', [c]).includes('<strong>Unknown</strong>'));
  });
});

describe('addCommentsToHtml — inline comments', () => {
  function inline(id, ref, { author = 'Anna Kurz', body = '<p>Remark</p>', selection = 'marked', resolved = false, parentId } = {}) {
    return {
      id,
      type: 'comment',
      body: { view: { value: body } },
      history: { createdBy: { displayName: author }, createdDate: '2026-03-01T10:00:00.000Z' },
      ancestors: parentId ? [{ id: parentId, type: 'comment' }] : [],
      extensions: {
        location: 'inline',
        inlineProperties: { markerRef: ref, originalSelection: selection },
        resolution: { status: resolved ? 'resolved' : 'open' },
      },
    };
  }
  const marker = (ref, text = 'marked') => `<span class="inline-comment-marker" data-ref="${ref}">${text}</span>`;

  it('annotates the marker and appends a footnote definition without a Comments section', () => {
    const result = addCommentsToHtml(`<p>A ${marker('r1')} b</p>`, [inline('1', 'r1')]);
    assert.equal(
      result,
      '<p>A <span class="inline-comment-marker" data-ref="r1" data-footnote="c1">marked</span> b</p>'
        + '\n<div class="cee-footnote" data-id="c1"><strong>Anna Kurz</strong> (2026-03-01): Remark</div>',
    );
  });

  it('numbers footnotes in document order, not API order', () => {
    const result = addCommentsToHtml(`${marker('first')}${marker('second')}`, [inline('1', 'second'), inline('2', 'first')]);
    assert.ok(result.includes('data-ref="first" data-footnote="c1"'));
    assert.ok(result.includes('data-ref="second" data-footnote="c2"'));
    assert.ok(result.indexOf('data-id="c1"') < result.indexOf('data-id="c2"'));
  });

  it('annotates only the last span when a selection spans several markers', () => {
    const result = addCommentsToHtml(`${marker('r1', 'a')}<strong>${marker('r1', 'b')}</strong>`, [inline('1', 'r1')]);
    assert.ok(result.startsWith('<span class="inline-comment-marker" data-ref="r1">a</span>'));
    assert.ok(result.includes('<strong><span class="inline-comment-marker" data-ref="r1" data-footnote="c1">b</span></strong>'));
  });

  it('puts replies to an inline comment into its footnote', () => {
    const result = addCommentsToHtml(marker('r1'), [
      inline('1', 'r1'),
      inline('2', 'r1', { author: 'Bob Meyer', body: '<p>Reply</p>', parentId: '1' }),
    ]);
    assert.ok(result.endsWith('<div class="cee-footnote" data-id="c1"><strong>Anna Kurz</strong> (2026-03-01): Remark'
      + '<ul><li><strong>Bob Meyer</strong> (2026-03-01): Reply</li></ul></div>'));
  });

  it('marks resolved comments', () => {
    const result = addCommentsToHtml(marker('r1'), [inline('1', 'r1', { resolved: true })]);
    assert.ok(result.includes('<strong>Anna Kurz</strong> (2026-03-01, resolved): Remark'));
  });

  it('lists inline comments without marker in the Comments section with their selection', () => {
    const result = addCommentsToHtml('<p>Body</p>', [inline('1', 'gone', { selection: 'old <text>' })]);
    assert.equal(
      result,
      '<p>Body</p>\n<h2>Comments</h2><ul><li><strong>Anna Kurz</strong> (2026-03-01, inline, anchor removed)'
        + ' on &quot;old &lt;text&gt;&quot;: Remark</li></ul>',
    );
  });

  it('does not claim a removed anchor for resolved inline comments without marker', () => {
    const result = addCommentsToHtml('', [inline('1', 'gone', { resolved: true })]);
    assert.ok(result.includes('<strong>Anna Kurz</strong> (2026-03-01, resolved, inline) on &quot;marked&quot;: Remark'));
  });

  it('handles location "resolved" like an inline comment', () => {
    const c = inline('1', 'r1', { resolved: true });
    c.extensions.location = 'resolved';
    const result = addCommentsToHtml(marker('r1'), [c]);
    assert.ok(result.includes('data-footnote="c1"'));
  });

  it('leaves markers without matching comment unchanged', () => {
    const html = `<p>${marker('r9')}</p>`;
    assert.equal(addCommentsToHtml(html, []), html);
  });

  it('references every inline thread anchored to the same marker', () => {
    const result = addCommentsToHtml(marker('r1'), [inline('1', 'r1'), inline('2', 'r1')]);
    assert.ok(result.includes('data-footnote="c1 c2"'));
    assert.ok(result.includes('data-id="c1"') && result.includes('data-id="c2"'));
  });

  it('places the Comments section before footnote definitions', () => {
    const footer = { ...inline('1', null), extensions: { location: 'footer' } };
    const result = addCommentsToHtml(marker('r1'), [footer, inline('2', 'r1')]);
    assert.ok(result.indexOf('<h2>Comments</h2>') < result.indexOf('class="cee-footnote"'));
  });
});

describe('buildFrontmatter', () => {
  const META = {
    title: 'Release Prozess: Übersicht',
    url: 'https://wiki.example.com/display/KEY/Release+Prozess',
    page_id: '123456',
    space_key: 'KEY',
    space_name: 'Team Space',
    ancestors: ['Home', 'Prozesse'],
    created_by: 'Baumann, Christian (EXTERN: TED)',
    created: '2025-11-12T09:14:00.000+01:00',
    updated_by: 'Baumann, Christian (EXTERN: TED)',
    updated: '2026-06-03T16:02:00.000+02:00',
    version: 14,
    tags: ['release', 'howto'],
    exported: '2026-12-14T08:43:26.000Z',
  };

  it('emits all keys in fixed order, followed by a blank line', () => {
    const reversed = Object.fromEntries(Object.entries(META).reverse());
    assert.equal(buildFrontmatter(reversed), [
      '---',
      'title: "Release Prozess: Übersicht"',
      'url: "https://wiki.example.com/display/KEY/Release+Prozess"',
      'page_id: "123456"',
      'space_key: "KEY"',
      'space_name: "Team Space"',
      'ancestors: ["Home", "Prozesse"]',
      'created_by: "Baumann, Christian (EXTERN: TED)"',
      'created: "2025-11-12T09:14:00.000+01:00"',
      'updated_by: "Baumann, Christian (EXTERN: TED)"',
      'updated: "2026-06-03T16:02:00.000+02:00"',
      'version: 14',
      'tags: ["release", "howto"]',
      'exported: "2026-12-14T08:43:26.000Z"',
      '---',
      '',
      '',
    ].join('\n'));
  });

  it('escapes quotes, backslashes and newlines in strings and list items', () => {
    const value = 'Say "hi": C:\\temp\nÄöü';
    const escaped = '"Say \\"hi\\": C:\\\\temp\\nÄöü"';
    assert.equal(
      buildFrontmatter({ title: value, tags: [value, 'a, b'] }),
      `---\ntitle: ${escaped}\ntags: [${escaped}, "a, b"]\n---\n\n`,
    );
  });

  it('escapes characters that JSON leaves raw but YAML rejects or folds', () => {
    const value = 'a\u007fb\u0085c\u0096d\u2028e\u2029f\ufffeg';
    const escaped = '"a\\u007fb\\u0085c\\u0096d\\u2028e\\u2029f\\ufffeg"';
    assert.equal(
      buildFrontmatter({ title: value, tags: [value] }),
      `---\ntitle: ${escaped}\ntags: [${escaped}]\n---\n\n`,
    );
  });

  // Confluence can deliver an ancestor without a title.
  it('omits list items without a value', () => {
    assert.equal(
      buildFrontmatter({ ancestors: ['Home', undefined, null, ''], tags: [undefined] }),
      '---\nancestors: ["Home"]\n---\n\n',
    );
  });

  it('omits keys without a value', () => {
    const result = buildFrontmatter({
      title: 'T',
      url: undefined,
      created_by: null,
      updated_by: '',
      ancestors: [],
      tags: [],
    });
    assert.equal(result, '---\ntitle: "T"\n---\n\n');
  });
});
