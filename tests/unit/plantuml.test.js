import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { parseHTML } from 'linkedom';

const __dir = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(__dir, '../../plantuml.js'), 'utf8');
const ctx = {};
runInNewContext(`${src}\nthis.extractPlantumlDiagrams = extractPlantumlDiagrams;\nthis.fillPlantumlImages = fillPlantumlImages;`, ctx);
const { extractPlantumlDiagrams, fillPlantumlImages } = ctx;
const plain = value => JSON.parse(JSON.stringify(value));

const FIRST_ID = '35d24f2148a64bf99992d48081023960';
const SECOND_ID = '67c458ff3a96414b964b479323c2d729';

function escapedSvg(title) {
  return '&lt;svg xmlns=&quot;http://www.w3.org/2000/svg&quot; height=&quot;50px&quot; viewBox=&quot;0 0 100 50&quot; width=&quot;100px&quot;&gt;'
    + '&lt;?plantuml 5.2026.6.1?&gt;&lt;defs/&gt;&lt;g&gt;'
    + `&lt;text x=&quot;5&quot; y=&quot;20&quot;&gt;${title} &amp;#8212; A &amp;amp; B&lt;/text&gt;`
    + '&lt;/g&gt;&lt;/svg&gt;';
}

function macro(id, name, title) {
  return `<div class="plantuml-macro" id="wrap-${id}">
<style>.leaflet-container { line-height: 1.2; } .loader { border: 6px solid #f3f3f3; }</style>
<div id="overlay"><img class="loader" src="data:image/svg+xml;base64,AAAA"></div>
<div id="viewer-${id}"></div>
<script type="text/javascript">//<![CDATA[ createViewer('${id}', '${name}', 'fit', 'bottom', \`${escapedSvg(title)}\`); //]]></script>
</div>`;
}

const TWO_DIAGRAMS = `<h3>Current flow</h3>${macro(FIRST_ID, 'current flow', 'Current')}`
  + `<p>between</p><h3>Proposed flow</h3>${macro(SECOND_ID, 'new flow', 'New')}<p>after</p>`;

describe('extractPlantumlDiagrams', () => {
  it('returns one entry per diagram with valid SVG', () => {
    const { diagrams } = extractPlantumlDiagrams(TWO_DIAGRAMS);
    assert.deepEqual(plain(diagrams.map(d => [d.id, d.name])), [[FIRST_ID, 'current flow'], [SECOND_ID, 'new flow']]);
    for (const { svg } of diagrams) {
      assert.ok(svg.startsWith('<svg'));
      const { document } = parseHTML(`<?xml version="1.0"?>${svg}`, 'text/xml');
      assert.equal(document.documentElement.nodeName.toLowerCase(), 'svg');
    }
  });

  it('unescapes entities once', () => {
    const { diagrams } = extractPlantumlDiagrams(TWO_DIAGRAMS);
    assert.ok(diagrams[0].svg.includes('Current &#8212; A &amp; B</text>'));
    assert.ok(diagrams[0].svg.includes('xmlns="http://www.w3.org/2000/svg"'));
  });

  it('removes script text, escaped SVG and the viewer container', () => {
    const { html } = extractPlantumlDiagrams(TWO_DIAGRAMS);
    for (const leftover of ['createViewer', '&lt;svg', 'leaflet', 'overlay', '<script', '<style']) {
      assert.ok(!html.includes(leftover), `still contains ${leftover}`);
    }
  });

  it('leaves one placeholder per diagram in document order without src', () => {
    const { html } = extractPlantumlDiagrams(TWO_DIAGRAMS);
    const { document } = parseHTML(`<div id="root">${html}</div>`);
    const imgs = [...document.querySelectorAll('img')];
    assert.deepEqual(imgs.map(i => i.getAttribute('data-plantuml-id')), [FIRST_ID, SECOND_ID]);
    assert.deepEqual(imgs.map(i => i.getAttribute('alt')), ['current flow', 'new flow']);
    assert.ok(imgs.every(i => !i.hasAttribute('src')));
    const order = [...document.getElementById("root").children].map(e => e.textContent || e.tagName);
    assert.deepEqual(order, ['Current flow', 'IMG', 'between', 'Proposed flow', 'IMG', 'after']);
  });

  it('keeps surrounding text when the script has no container', () => {
    const html = `<p>x</p><script>createViewer('abc', 'n', 'fit', 'bottom', \`${escapedSvg('T')}\`);</script><p>y</p>`;
    const result = extractPlantumlDiagrams(html);
    assert.equal(result.diagrams.length, 1);
    assert.equal(result.html, '<p>x</p><img data-plantuml-id="abc" alt="n"><p>y</p>');
  });

  it('does not remove a container that holds other content', () => {
    const html = `<div><p>keep me</p><script>createViewer('abc', 'n', 'fit', 'bottom', \`${escapedSvg('T')}\`);</script></div>`;
    const { html: out } = extractPlantumlDiagrams(html);
    assert.equal(out, '<div><p>keep me</p><img data-plantuml-id="abc" alt="n"></div>');
  });

  it('returns HTML without the macro unchanged', () => {
    const html = '<p>Hello</p><script>var a = 1;</script>';
    assert.deepEqual(plain(extractPlantumlDiagrams(html)), { html, diagrams: [] });
  });
});

describe('fillPlantumlImages', () => {
  it('sets src per id', () => {
    const { html } = extractPlantumlDiagrams(TWO_DIAGRAMS);
    const out = fillPlantumlImages(html, { [FIRST_ID]: 'images/a.png', [SECOND_ID]: 'images/b.png' });
    assert.ok(out.includes(`<img data-plantuml-id="${FIRST_ID}" alt="current flow" src="images/a.png">`));
    assert.ok(out.includes('src="images/b.png"'));
  });

  it('removes the placeholder when the id is missing', () => {
    const { html } = extractPlantumlDiagrams(TWO_DIAGRAMS);
    const out = fillPlantumlImages(html, { [SECOND_ID]: 'images/b.png' });
    assert.ok(!out.includes(FIRST_ID));
    assert.ok(out.includes('images/b.png'));
  });

  it('ignores ids that only exist on the object prototype', () => {
    const out = fillPlantumlImages('<img data-plantuml-id="toString" alt="x">', {});
    assert.equal(out, '');
  });
});
