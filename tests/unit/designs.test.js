import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const __dir = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(__dir, '../../designs.js'), 'utf8');
const ctx = { URL, URLSearchParams };
runInNewContext(src + '\nthis.findDesignGroups = findDesignGroups;\nthis.designKeyOf = designKeyOf;\n', ctx);
const find = html => JSON.parse(JSON.stringify(ctx.findDesignGroups(html)));

const MURAL = 'https://app.mural.co/t/acme/m/acme/1700000000001/abcdef0123';
const FIGMA = 'https://www.figma.com/design/AbC123xyz/My-File';
const link = href => `<a href="${href}">x</a>`;

describe('findDesignGroups', () => {
  it('returns [] for html without design links', () => {
    assert.deepEqual(find('<p>Hi <a href="https://example.com/a">a</a></p>'), []);
  });

  it('groups two links to one Mural board with different wid', () => {
    const html = link(`${MURAL}?wid=0-1&sender=u1`) + link(`${MURAL}?wid=0-2`);
    assert.deepEqual(find(html), [
      { tool: 'mural', key: 'acme/1700000000001', name: '', url: MURAL },
    ]);
  });

  it('groups Figma links with different node-id and returns slug as name', () => {
    const html = link(`${FIGMA}?node-id=1-2&t=abc-0&mode=design`) + link(`${FIGMA}?node-id=3-4`);
    assert.deepEqual(find(html), [
      { tool: 'figma', key: 'AbC123xyz', name: 'My-File', url: FIGMA },
    ]);
  });

  it('accepts legacy /file links and decodes &amp; in hrefs', () => {
    const [group] = find(link('https://www.figma.com/file/K1/Old?node-id=1&amp;t=x'));
    assert.equal(group.key, 'K1');
    assert.equal(group.url, 'https://www.figma.com/file/K1/Old');
  });

  it('unwraps urldefense.com links', () => {
    const wrapped = `https://urldefense.com/v3/__${MURAL}?sender=u1__;!!abc$`;
    assert.deepEqual(find(link(wrapped)).map(g => g.key), ['acme/1700000000001']);
  });

  it('ignores unsupported Figma and Mural links and other hosts', () => {
    const html = [
      'https://www.figma.com/pricing',
      'https://www.figma.com/proto/K1/Name',
      'https://www.figma.com/make/K1/Name',
      'https://app.mural.co/invitation/mural/acme.1700000000001?code=x',
      'https://example.com/design/K1/Name',
    ].map(link).join('');
    assert.deepEqual(find(html), []);
  });

  it('finds one group for an image wrapped in a Figma link', () => {
    const html = `<a href="${FIGMA}"><img src="/download/a.png"></a>`;
    assert.equal(find(html).length, 1);
  });

  it('finds bare URLs in text without trailing punctuation', () => {
    const groups = find(`<p>See ${FIGMA}, and ${MURAL}.</p>`);
    assert.deepEqual(groups.map(g => g.url), [FIGMA, MURAL]);
  });

  it('keeps order of first appearance', () => {
    const html = link(MURAL) + link(FIGMA) + link(MURAL);
    assert.deepEqual(find(html).map(g => g.tool), ['mural', 'figma']);
  });
});

describe('designKeyOf', () => {
  const keyOf = url => ctx.designKeyOf(url);

  it('returns tool:key for design links, ignoring tracking params', () => {
    assert.equal(keyOf(`${MURAL}?wid=0-1`), 'mural:acme/1700000000001');
    assert.equal(keyOf(`${FIGMA}?node-id=1-2`), 'figma:AbC123xyz');
  });

  it('unwraps urldefense links', () => {
    assert.equal(keyOf(`https://urldefense.com/v3/__${FIGMA}__;!!abc$`), 'figma:AbC123xyz');
  });

  it('returns null for other and unsupported links', () => {
    assert.equal(keyOf('https://example.com/a'), null);
    assert.equal(keyOf('https://www.figma.com/proto/K1/Name'), null);
    assert.equal(keyOf('not a url'), null);
  });
});
