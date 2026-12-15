import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { DOMParser, NodeFilter } from 'linkedom';

const __dir = dirname(fileURLToPath(import.meta.url));
const shortenerSrc = readFileSync(join(__dir, '../../shortener.js'), 'utf8');
// Exercise the vendored build the extension actually ships, not the npm dist.
const turndownSrc = readFileSync(join(__dir, '../../vendor/turndown.js'), 'utf8');

// linkedom doesn't export XMLSerializer; nodes have toString() which serializes XML.
class XMLSerializer {
  serializeToString(node) { return node.toString(); }
}

function makeContext() {
  const ctx = {
    DOMParser,
    XMLSerializer,
    NodeFilter,
    URL,
    console,
    globalThis: {},
  };
  ctx.globalThis = ctx;
  // Turndown reads `window.DOMParser` to decide it can parse HTML natively.
  ctx.window = { DOMParser };
  runInNewContext(turndownSrc, ctx); // defines TurndownService in ctx
  runInNewContext(shortenerSrc, ctx);
  return ctx;
}

function makeTurndown() {
  return ctx.configureTurndown();
}

function parseXml(xml) {
  return new DOMParser().parseFromString(xml, 'application/xml');
}

let ctx;
beforeEach(() => { ctx = makeContext(); });

describe('decodeHtmlEntities', () => {
  it('decodes &amp;/&lt;/&gt;/&quot;/&apos;', () => {
    assert.equal(ctx.decodeHtmlEntities('&amp;&lt;&gt;&quot;&apos;'), `&<>"'`);
  });
  it('decodes numeric entities', () => {
    assert.equal(ctx.decodeHtmlEntities('&#65;&#x42;'), 'AB');
  });
  it('handles empty string', () => {
    assert.equal(ctx.decodeHtmlEntities(''), '');
  });
});

describe('cleanMarkdownArtifacts', () => {
  it('removes pandoc fenced-div markers and attribute spans', () => {
    const inp = 'hello {.classy} {height=10} {width=20} {style=red}';
    assert.equal(ctx.cleanMarkdownArtifacts(inp), 'hello    ');
  });
  it('strips escape backslashes from hash and special chars', () => {
    assert.equal(ctx.cleanMarkdownArtifacts('\\# heading'), '# heading');
    assert.equal(ctx.cleanMarkdownArtifacts('\\-item'), '-item');
  });
  it('handles empty string', () => {
    assert.equal(ctx.cleanMarkdownArtifacts(''), '');
  });
});

describe('htmlToMarkdown', () => {
  it('converts <p><strong>X</strong></p> to **X**', () => {
    const td = makeTurndown();
    const out = ctx.htmlToMarkdown('&lt;p&gt;&lt;strong&gt;X&lt;/strong&gt;&lt;/p&gt;', td);
    assert.match(out, /\*\*X\*\*/);
  });
  it('strips ::: lines', () => {
    const stub = { turndown: () => 'line1\n::: warn\nline2' };
    assert.equal(ctx.htmlToMarkdown('x', stub), 'line1\nline2');
  });
});

describe('removeComments', () => {
  it('removes every comment node', () => {
    const doc = parseXml('<root><!--a--><item><!--b--><x/></item></root>');
    ctx.removeComments(doc);
    const xml = new XMLSerializer().serializeToString(doc);
    assert.ok(!xml.includes('<!--'));
  });
});

describe('extractItemAsRoot', () => {
  it('returns the <item> element', () => {
    const doc = parseXml('<rss><channel><item id="1"/></channel></rss>');
    const item = ctx.extractItemAsRoot(doc);
    assert.equal(item.tagName, 'item');
  });
  it('returns null when no <item>', () => {
    const doc = parseXml('<root/>');
    assert.equal(ctx.extractItemAsRoot(doc), null);
  });
});

describe('removeFirstDescendant', () => {
  it('removes only the first match', () => {
    const doc = parseXml('<item><a/><b><a/></b></item>');
    const item = doc.getElementsByTagName('item')[0];
    ctx.removeFirstDescendant(item, 'a');
    const remaining = item.getElementsByTagName('a');
    assert.equal(remaining.length, 1);
  });
  it('no-op when tag absent', () => {
    const doc = parseXml('<item><a/></item>');
    const item = doc.getElementsByTagName('item')[0];
    ctx.removeFirstDescendant(item, 'z');
    assert.equal(item.getElementsByTagName('a').length, 1);
  });
});

describe('stripAllAttributes', () => {
  it('clears every attribute from every <status>', () => {
    const doc = parseXml('<item><status id="1" iconUrl="x"/><wrap><status id="2"/></wrap></item>');
    const item = doc.getElementsByTagName('item')[0];
    ctx.stripAllAttributes(item, 'status');
    for (const s of item.getElementsByTagName('status')) {
      assert.equal(s.attributes.length, 0);
    }
  });
  it('no-op when tag absent', () => {
    const doc = parseXml('<item/>');
    const item = doc.getElementsByTagName('item')[0];
    ctx.stripAllAttributes(item, 'status'); // no throw
  });
});

describe('removeAttributeFromTag', () => {
  it('drops named attribute, leaves others', () => {
    const doc = parseXml('<item><key id="1" name="K"/></item>');
    const item = doc.getElementsByTagName('item')[0];
    ctx.removeAttributeFromTag(item, 'key', 'id');
    const k = item.getElementsByTagName('key')[0];
    assert.equal(k.hasAttribute('id'), false);
    assert.equal(k.getAttribute('name'), 'K');
  });
});

describe('removeCustomfieldsExcept', () => {
  it('keeps only whitelisted direct children of <customfields>', () => {
    const xml = `<item><customfields>
      <customfield id="customfield_10101"/>
      <customfield id="customfield_11307"/>
      <customfield id="customfield_99999"/>
    </customfields></item>`;
    const doc = parseXml(xml);
    const item = doc.getElementsByTagName('item')[0];
    ctx.removeCustomfieldsExcept(item, ['customfield_11307', 'customfield_12712']);
    const remaining = Array.from(item.getElementsByTagName('customfield')).map(c => c.getAttribute('id'));
    assert.deepEqual(remaining, ['customfield_11307']);
  });
  it('removes all when none in whitelist', () => {
    const xml = `<item><customfields><customfield id="a"/></customfields></item>`;
    const doc = parseXml(xml);
    const item = doc.getElementsByTagName('item')[0];
    ctx.removeCustomfieldsExcept(item, ['x']);
    assert.equal(item.getElementsByTagName('customfield').length, 0);
  });
  it('does not affect <customfield> outside ./customfields/', () => {
    const xml = `<item><other><customfield id="a"/></other><customfields><customfield id="b"/></customfields></item>`;
    const doc = parseXml(xml);
    const item = doc.getElementsByTagName('item')[0];
    ctx.removeCustomfieldsExcept(item, []);
    // The one outside customfields/ should remain
    const remaining = Array.from(item.getElementsByTagName('customfield')).map(c => c.getAttribute('id'));
    assert.deepEqual(remaining, ['a']);
  });
});

describe('extractEpicLink', () => {
  it('returns customfield_10101 value when present', () => {
    const xml = `<rss><channel><item><customfields>
      <customfield id="customfield_10101"><customfieldvalues><customfieldvalue>EPIC-1</customfieldvalue></customfieldvalues></customfield>
      <customfield id="customfield_22600"><customfieldvalues><customfieldvalue>EPIC-2</customfieldvalues></customfieldvalues></customfield>
    </customfields></item></channel></rss>`;
    const doc = parseXml(xml);
    assert.equal(ctx.extractEpicLink(doc), 'EPIC-1');
  });
  it('falls back to 22600 when 10101 absent', () => {
    const xml = `<rss><item><customfields>
      <customfield id="customfield_22600"><customfieldvalues><customfieldvalue>EPIC-Z</customfieldvalue></customfieldvalues></customfield>
    </customfields></item></rss>`;
    const doc = parseXml(xml);
    assert.equal(ctx.extractEpicLink(doc), 'EPIC-Z');
  });
  it('falls back to 22600 when 10101 is empty', () => {
    const xml = `<rss><item><customfields>
      <customfield id="customfield_10101"><customfieldvalues><customfieldvalue>   </customfieldvalue></customfieldvalues></customfield>
      <customfield id="customfield_22600"><customfieldvalues><customfieldvalue>EPIC-Z</customfieldvalue></customfieldvalues></customfield>
    </customfields></item></rss>`;
    const doc = parseXml(xml);
    assert.equal(ctx.extractEpicLink(doc), 'EPIC-Z');
  });
  it('returns null when neither exists', () => {
    const doc = parseXml('<rss><item/></rss>');
    assert.equal(ctx.extractEpicLink(doc), null);
  });
  it('returns null when both are empty', () => {
    const xml = `<rss><item><customfields>
      <customfield id="customfield_10101"><customfieldvalues><customfieldvalue/></customfieldvalues></customfield>
      <customfield id="customfield_22600"><customfieldvalues><customfieldvalue/></customfieldvalues></customfield>
    </customfields></item></rss>`;
    const doc = parseXml(xml);
    assert.equal(ctx.extractEpicLink(doc), null);
  });
});

describe('serializeInner', () => {
  function inner(xml) {
    const doc = parseXml(xml);
    return ctx.serializeInner(doc.getElementsByTagName('x')[0]);
  }

  it('returns CDATA payload as text', () => {
    assert.equal(inner('<x><![CDATA[abc]]></x>'), 'abc');
  });
  it('does not double-escape markup inside CDATA', () => {
    const out = inner('<x><![CDATA[<p>Hi &amp; bye</p>]]></x>');
    assert.equal(out, '<p>Hi &amp; bye</p>');
    assert.ok(!out.includes(']]>'));
  });
  it('returns empty string for empty CDATA', () => {
    assert.equal(inner('<x><![CDATA[]]></x>'), '');
  });
  it('preserves whitespace-only CDATA', () => {
    assert.equal(inner('<x><![CDATA[   ]]></x>'), '   ');
  });
  it('concatenates mixed text, CDATA and element children in order', () => {
    assert.equal(inner('<x>a<![CDATA[b]]><b>c</b>d</x>'), 'ab<b>c</b>d');
  });
  it('serialises element-only children as markup', () => {
    assert.equal(inner('<x><b>c</b></x>'), '<b>c</b>');
  });
  it('returns empty string for a tag with no children', () => {
    assert.equal(inner('<x/>'), '');
  });
  it('returns literal & and < from a CDATA payload', () => {
    assert.equal(inner('<x><![CDATA[a & b < c]]></x>'), 'a & b < c');
  });
});

describe('replaceTagContentWithMarkdown', () => {
  function mdOf(xml, tag) {
    const doc = parseXml(xml);
    const item = doc.getElementsByTagName('item')[0];
    ctx.replaceTagContentWithMarkdown(item, tag, makeTurndown());
    return item.getElementsByTagName(tag)[0].textContent;
  }

  it('converts a CDATA description to markdown', () => {
    assert.match(mdOf('<item><description><![CDATA[<p>Hi</p>]]></description></item>', 'description'), /^Hi$/);
  });
  it('converts a CDATA comment to markdown', () => {
    assert.match(mdOf('<item><comments><comment><![CDATA[<p>Yo</p>]]></comment></comments></item>', 'comment'), /^Yo$/);
  });
  it('keeps a CDATA customfieldvalue', () => {
    const xml = '<item><customfields><customfield id="customfield_12712"><customfieldvalues>'
      + '<customfieldvalue><![CDATA[CustomerFunction]]></customfieldvalue>'
      + '</customfieldvalues></customfield></customfields></item>';
    assert.equal(mdOf(xml, 'customfieldvalue'), 'CustomerFunction');
  });

  it('replaces children with single text node containing MD', () => {
    const xml = '<item><description>&lt;p&gt;Hello&lt;/p&gt;</description></item>';
    const doc = parseXml(xml);
    const item = doc.getElementsByTagName('item')[0];
    const td = makeTurndown();
    ctx.replaceTagContentWithMarkdown(item, 'description', td);
    const desc = item.getElementsByTagName('description')[0];
    assert.equal(desc.childNodes.length, 1);
    assert.match(desc.textContent, /Hello/);
  });
});

describe('markdown rules', () => {
  function md(html) {
    return ctx.htmlToMarkdown(html, makeTurndown());
  }

  // Turndown pads list items with marker + 3 spaces; only the marker is configurable.
  it('renders unordered lists with a - marker', () => {
    assert.equal(md('<ul><li>one</li><li>two</li></ul>'), '-   one\n-   two');
  });
  it('keeps - markers at both levels of a nested list', () => {
    const out = md('<ul><li>one<ul><li>deep</li></ul></li></ul>');
    assert.match(out, /^-   one/);
    assert.match(out, /-   deep/);
    assert.ok(!out.includes('*'), out);
  });

  it('converts <del> to ~~…~~', () => {
    assert.equal(md('<p>press <del>Export</del> Download</p>'), 'press ~~Export~~ Download');
  });
  it('converts <s> and <strike> to ~~…~~', () => {
    assert.equal(md('<p><s>a</s> <strike>b</strike></p>'), '~~a~~ ~~b~~');
  });
  it('emits nothing for an empty <del>', () => {
    assert.equal(md('<p>x<del></del></p>'), 'x');
  });
  it('nests <del> inside a link', () => {
    assert.equal(
      md('<a href="https://x.test/1"><del>KEY-1</del></a>'),
      '[~~KEY-1~~](https://x.test/1)',
    );
  });

  it('autolinks a link whose text equals its href', () => {
    assert.equal(md('<a href="https://x.test/a">https://x.test/a</a>'), '<https://x.test/a>');
  });
  it('autolinks when text and href differ only by surrounding whitespace', () => {
    assert.equal(md('<a href="https://x.test/a"> https://x.test/a </a>'), '<https://x.test/a>');
  });
  it('keeps [text](href) when the text differs from the href', () => {
    assert.equal(md('<a href="https://x.test/a">label</a>'), '[label](https://x.test/a)');
  });
  it('leaves a link without href untouched', () => {
    assert.equal(md('<a>label</a>'), 'label');
  });

  it('turns &nbsp; into a plain space', () => {
    assert.equal(md('<p>a&nbsp;b</p>'), 'a b');
  });
  it('turns numeric &#160; and &#xA0; into plain spaces', () => {
    assert.equal(ctx.decodeHtmlEntities('a&#160;b&#xA0;c'), 'a b c');
    assert.equal(md('<p>a&#160;b&#xA0;c</p>'), 'a b c');
  });
});

describe('rewriteBrowseLinksInDom', () => {
  const baseUrl = 'https://jira.example.com';
  it('rewrites URLs in text nodes', () => {
    const doc = parseXml('<item><body>see https://jira.example.com/browse/FOO-1</body></item>');
    const item = doc.getElementsByTagName('item')[0];
    ctx.rewriteBrowseLinksInDom(item, baseUrl, new Set(['FOO-1']), 'exp/colA', { 'FOO-1': 'exp/colA' });
    const body = item.getElementsByTagName('body')[0];
    assert.match(body.textContent, /\.\.\/FOO-1\/FOO-1\.xml/);
  });
  it('rewrites URLs in attribute values', () => {
    const doc = parseXml('<item><a href="https://jira.example.com/browse/FOO-1">x</a></item>');
    const item = doc.getElementsByTagName('item')[0];
    ctx.rewriteBrowseLinksInDom(item, baseUrl, new Set(['FOO-1']), 'exp/colA', { 'FOO-1': 'exp/colA' });
    const a = item.getElementsByTagName('a')[0];
    assert.match(a.getAttribute('href'), /\.\.\/FOO-1\/FOO-1\.xml/);
  });
  it('leaves unknown keys untouched', () => {
    const url = 'https://jira.example.com/browse/UNKNOWN-9';
    const doc = parseXml(`<item><body>${url}</body></item>`);
    const item = doc.getElementsByTagName('item')[0];
    ctx.rewriteBrowseLinksInDom(item, baseUrl, new Set(['FOO-1']), 'exp/colA', { 'FOO-1': 'exp/colA' });
    const body = item.getElementsByTagName('body')[0];
    assert.equal(body.textContent, url);
  });
  it('does not rewrite URLs from a different origin', () => {
    const url = 'https://other.example.com/browse/FOO-1';
    const doc = parseXml(`<item><body>${url}</body></item>`);
    const item = doc.getElementsByTagName('item')[0];
    ctx.rewriteBrowseLinksInDom(item, baseUrl, new Set(['FOO-1']), 'exp/colA', { 'FOO-1': 'exp/colA' });
    const body = item.getElementsByTagName('body')[0];
    assert.equal(body.textContent, url);
  });
  it('produces cross-prefix relative paths (referenced folder)', () => {
    const doc = parseXml('<item><body>https://jira.example.com/browse/BAR-9</body></item>');
    const item = doc.getElementsByTagName('item')[0];
    ctx.rewriteBrowseLinksInDom(item, baseUrl, new Set(['BAR-9']), 'exp/colA', { 'BAR-9': 'exp/_referenced' });
    assert.match(item.getElementsByTagName('body')[0].textContent, /\.\.\/\.\.\/_referenced\/BAR-9\/BAR-9\.xml/);
  });
});

describe('removeBlankTextNodes', () => {
  const itemOf = (xml) => parseXml(xml).getElementsByTagName('item')[0];

  it('drops indentation text nodes between elements', () => {
    const item = itemOf('<item>\n  <a>1</a>\n  <b>2</b>\n</item>');
    ctx.removeBlankTextNodes(item);
    assert.equal(item.childNodes.length, 2);
  });

  it('preserves whitespace-only text in a leaf element', () => {
    const item = itemOf('<item><a>   </a></item>');
    ctx.removeBlankTextNodes(item);
    assert.equal(item.getElementsByTagName('a')[0].textContent, '   ');
  });

  it('does not strip mixed text+element content', () => {
    const item = itemOf('<item><p>keep <b>me</b> here</p></item>');
    ctx.removeBlankTextNodes(item);
    assert.match(item.getElementsByTagName('p')[0].textContent, /keep me here/);
  });
});

describe('serializePretty', () => {
  const itemOf = (xml) => parseXml(xml).getElementsByTagName('item')[0];
  const pretty = (xml) => {
    const item = itemOf(xml);
    ctx.removeBlankTextNodes(item);
    return ctx.serializePretty(item);
  };

  it('indents 2 spaces per depth', () => {
    const out = pretty('<item>\n  <a>\n    <b>x</b>\n  </a>\n</item>');
    assert.equal(out, '<item>\n  <a>\n    <b>x</b>\n  </a>\n</item>');
  });

  it('serialises a leaf-only item on one line', () => {
    assert.equal(pretty('<item>text</item>'), '<item>text</item>');
  });

  it('indents deeply nested customfields correctly', () => {
    const out = pretty('<item><customfields><customfield id="f"><customfieldvalues>'
      + '<customfieldvalue>v</customfieldvalue></customfieldvalues></customfield></customfields></item>');
    assert.equal(out, [
      '<item>',
      '  <customfields>',
      '    <customfield id="f">',
      '      <customfieldvalues>',
      '        <customfieldvalue>v</customfieldvalue>',
      '      </customfieldvalues>',
      '    </customfield>',
      '  </customfields>',
      '</item>',
    ].join('\n'));
  });

  it('preserves attributes', () => {
    const out = pretty('<item><project id="1" key="K">P</project></item>');
    assert.match(out, /<project id="1" key="K">P<\/project>/);
  });

  it('keeps newlines of multi-line text content', () => {
    const item = itemOf('<item><description/></item>');
    const desc = item.getElementsByTagName('description')[0];
    desc.appendChild(item.ownerDocument.createTextNode('line1\n\n-   b1\n-   b2'));
    ctx.removeBlankTextNodes(item);
    assert.match(ctx.serializePretty(item), /<description>line1\n\n-   b1\n-   b2<\/description>/);
  });

  it('keeps mixed text+element content inline', () => {
    const out = pretty('<item><p>keep <b>me</b> here</p></item>');
    assert.match(out, /<p>keep <b>me<\/b> here<\/p>/);
  });
});

describe('shortenXml', () => {
  const baseOpts = { baseUrl: 'https://jira.example.com', downloadedKeys: [], sourcePrefix: 'exp', keyToPrefix: {} };

  it('returns nulls on missing <item>', () => {
    const r = ctx.shortenXml('<root/>', baseOpts);
    assert.equal(r.shortenedXml, null);
    assert.equal(r.epicLink, null);
  });

  it('throws on malformed XML', () => {
    assert.throws(() => ctx.shortenXml('<not valid', baseOpts), /XML parse error/);
  });

  it('CDATA customfieldvalue survives the full pipeline', () => {
    const xml = '<rss><channel><item><key>FOO-1</key><customfields>'
      + '<customfield id="customfield_12712"><customfieldvalues>'
      + '<customfieldvalue><![CDATA[CustomerFunction]]></customfieldvalue>'
      + '</customfieldvalues></customfield></customfields></item></channel></rss>';
    const { shortenedXml } = ctx.shortenXml(xml, baseOpts);
    assert.ok(shortenedXml.includes('<customfieldvalue>CustomerFunction</customfieldvalue>'));
    assert.ok(!shortenedXml.includes(']]>'), 'no stray CDATA terminator');
  });

  it('rewrites browse links that arrived via CDATA content', () => {
    const xml = '<rss><channel><item><key>FOO-1</key>'
      + '<description><![CDATA[<p>see https://jira.example.com/browse/BAR-9</p>]]></description>'
      + '</item></channel></rss>';
    const { shortenedXml } = ctx.shortenXml(xml, {
      ...baseOpts,
      downloadedKeys: ['BAR-9'],
      sourcePrefix: 'exp/colA',
      keyToPrefix: { 'BAR-9': 'exp/colA' },
    });
    assert.match(shortenedXml, /\.\.\/BAR-9\/BAR-9\.xml/);
    assert.ok(!shortenedXml.includes('/browse/BAR-9'));
  });

  it('full pipeline produces <item> root, no rss/channel, strips forbidden tags, keeps whitelist customfields, appends <epic-link>', () => {
    const xml = `<?xml version="1.0"?>
<rss><channel><item>
  <key id="123">FOO-1</key>
  <type id="1" iconUrl="x">Story</type>
  <priority id="3" iconUrl="y">Low</priority>
  <status id="10">Done</status>
  <statusCategory id="x"/>
  <resolution id="r"/>
  <assignee>me</assignee>
  <reporter>you</reporter>
  <labels><label>x</label></labels>
  <fixVersion>1.0</fixVersion>
  <due>2026-01-01</due>
  <votes>0</votes>
  <watchers>2</watchers>
  <issuelinks/>
  <subtasks/>
  <environment>prod</environment>
  <description>&lt;p&gt;Hi&lt;/p&gt;</description>
  <comments><comment id="c1">&lt;p&gt;Yo&lt;/p&gt;</comment></comments>
  <customfields>
    <customfield id="customfield_10101" key="k"><customfieldvalues><customfieldvalue>EPIC-7</customfieldvalue></customfieldvalues></customfield>
    <customfield id="customfield_11307" key="k"><customfieldvalues><customfieldvalue>kept</customfieldvalue></customfieldvalues></customfield>
    <customfield id="customfield_99999" key="k"><customfieldvalues><customfieldvalue>drop</customfieldvalue></customfieldvalues></customfield>
  </customfields>
</item></channel></rss>`;
    const { shortenedXml, epicLink } = ctx.shortenXml(xml, baseOpts);
    assert.equal(epicLink, 'EPIC-7');
    assert.ok(shortenedXml.startsWith('<item'), 'starts with <item>');
    assert.ok(!shortenedXml.includes('<rss'), 'no rss');
    assert.ok(!shortenedXml.includes('<channel'), 'no channel');
    assert.ok(!shortenedXml.includes('<?xml'), 'no XML declaration');
    for (const tag of ['environment', 'statusCategory', 'resolution', 'assignee', 'reporter', 'labels', 'fixVersion', '<due', 'votes', 'watchers', 'issuelinks', 'subtasks']) {
      assert.ok(!shortenedXml.includes(`<${tag.replace('<','')}`), `${tag} removed`);
    }
    assert.ok(shortenedXml.includes('<epic-link>EPIC-7</epic-link>'));
    assert.ok(shortenedXml.includes('customfield_11307'));
    assert.ok(!shortenedXml.includes('customfield_99999'));
    assert.ok(!shortenedXml.includes('customfield_10101'));
    // status attributes stripped
    assert.match(shortenedXml, /<status>Done<\/status>/);
    // key/type/priority attributes stripped per spec
    assert.match(shortenedXml, /<key>FOO-1<\/key>/);
    assert.match(shortenedXml, /<type>Story<\/type>/);
    assert.match(shortenedXml, /<priority>Low<\/priority>/);
    // description converted to markdown text
    assert.match(shortenedXml, /<description>[^<]*Hi[^<]*<\/description>/);
  });

  it('emits compact pretty-printed XML without blank filler lines', () => {
    const xml = '<rss><channel><item>\n  <key>FOO-1</key>\n  <customfields>\n'
      + '    <customfield id="customfield_11307"><customfieldvalues>'
      + '<customfieldvalue>kept</customfieldvalue></customfieldvalues></customfield>\n'
      + '  </customfields>\n</item></channel></rss>';
    const { shortenedXml } = ctx.shortenXml(xml, baseOpts);
    assert.equal(shortenedXml, [
      '<item>',
      '  <key>FOO-1</key>',
      '  <customfields>',
      '    <customfield id="customfield_11307">',
      '      <customfieldvalues>',
      '        <customfieldvalue>kept</customfieldvalue>',
      '      </customfieldvalues>',
      '    </customfield>',
      '  </customfields>',
      '</item>',
    ].join('\n'));
  });

});
