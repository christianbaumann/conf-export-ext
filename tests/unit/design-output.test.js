import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const __dir = dirname(fileURLToPath(import.meta.url));
const read = file => readFileSync(join(__dir, '../..', file), 'utf8');
const ctx = {};
runInNewContext(
  `${read('utils.js')}\n${read('design-output.js')}\nthis.designFolder = designFolder;\nthis.addLocalCopyLinks = addLocalCopyLinks;\n`,
  ctx,
);
const { designFolder, addLocalCopyLinks } = ctx;

const FIGMA_URL = 'https://www.figma.com/design/AbC123/My-File';
const keyOf = url => (url === FIGMA_URL ? 'figma:AbC123' : null);

describe('designFolder', () => {
  it('names a Figma file by its slug', () => {
    assert.equal(designFolder({ tool: 'figma', key: 'AbC123', name: 'My-File', url: FIGMA_URL }), 'designs/figma-My-File');
  });

  it('names a Mural board by its board id', () => {
    const group = { tool: 'mural', key: 'acme/1234567890', name: '', url: 'https://app.mural.co/t/acme/m/acme/1234567890/h' };
    assert.equal(designFolder(group), 'designs/mural-1234567890');
  });

  it('sanitizes odd characters in the slug', () => {
    const folder = designFolder({ tool: 'figma', key: 'k', name: 'Für: a/b?*', url: '' });
    assert.equal(folder, 'designs/figma-Fur-ab');
  });

  it('falls back to the file key for an empty slug', () => {
    assert.equal(designFolder({ tool: 'figma', key: 'AbC123', name: '', url: '' }), 'designs/figma-AbC123');
    assert.equal(designFolder({ tool: 'figma', key: '///', name: '??', url: '' }), 'designs/figma-Untitled');
  });
});

describe('addLocalCopyLinks', () => {
  const folders = { 'figma:AbC123': 'Space/Page/designs/figma-My-File' };

  it('keeps the original link and adds a relative local link after it', () => {
    const html = `<p>See <a href="${FIGMA_URL}">the design</a>.</p>`;
    const out = addLocalCopyLinks(html, folders, 'Space/Page/Page.md', keyOf);
    assert.equal(out, `<p>See <a href="${FIGMA_URL}">the design</a> <a href="designs/figma-My-File">(local copy)</a>.</p>`);
  });

  it('computes a ../ path from a nested page', () => {
    const html = `<a href="${FIGMA_URL}">d</a>`;
    const out = addLocalCopyLinks(html, folders, 'Space/Page/Child/Child.md', keyOf);
    assert.match(out, /<a href="\.\.\/designs\/figma-My-File">\(local copy\)<\/a>$/);
  });

  it('leaves a design without a map entry unchanged', () => {
    const html = `<a href="${FIGMA_URL}">d</a> <a href="https://example.com/">x</a>`;
    assert.equal(addLocalCopyLinks(html, {}, 'Space/Page/Page.md', keyOf), html);
  });

  it('decodes &amp; in the href before looking up the key', () => {
    const seen = [];
    addLocalCopyLinks('<a href="https://x/?a=1&amp;b=2">d</a>', folders, 'P.md', url => { seen.push(url); return null; });
    assert.deepEqual(seen, ['https://x/?a=1&b=2']);
  });

  it('links every occurrence of the same design', () => {
    const html = `<a href="${FIGMA_URL}">a</a><a href="${FIGMA_URL}">b</a>`;
    const out = addLocalCopyLinks(html, folders, 'Space/Page/Page.md', keyOf);
    assert.equal(out.match(/\(local copy\)/g).length, 2);
  });
});
