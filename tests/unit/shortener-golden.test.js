import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { DOMParser, NodeFilter } from 'linkedom';

const __dir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dir, '../..');

const FIXTURE_NAMES = ['ACC-2220', 'from-jira', 'from-exporter'];
const MAX_OUTPUT_BYTES = 10000;
// The shortened file is the reason the export exists: it must be a large fraction smaller
// than the raw export it replaces (plan Phase 5: "visibly smaller zip").
const MAX_SHARE_OF_SOURCE = 0.07;
const OPTS = {
  baseUrl: 'https://jira.example.com',
  downloadedKeys: [],
  sourcePrefix: 'exp',
  keyToPrefix: {},
};

// linkedom doesn't export XMLSerializer; nodes have toString() which serializes XML.
class XMLSerializer {
  serializeToString(node) { return node.toString(); }
}

function makeContext() {
  const ctx = { DOMParser, XMLSerializer, NodeFilter, URL, console, globalThis: {} };
  ctx.globalThis = ctx;
  // Turndown reads `window.DOMParser` to decide it can parse HTML natively.
  ctx.window = { DOMParser };
  runInNewContext(readFileSync(join(repoRoot, 'vendor/turndown.js'), 'utf8'), ctx);
  runInNewContext(readFileSync(join(repoRoot, 'shortener.js'), 'utf8'), ctx);
  return ctx;
}

const fixturePath = (name) => join(repoRoot, 'tests/fixtures', `${name}.xml`);
const goldenPath = (name) => join(repoRoot, 'tests/golden', `${name}.shortened.xml`);

// Golden files guard *transform* regressions under linkedom. Chrome engine drift is
// covered separately by tests/e2e/offscreen-shortener.test.js over the same fixtures.
describe('shortener golden files', () => {
  const outputs = new Map();

  before(() => {
    const ctx = makeContext();
    for (const name of FIXTURE_NAMES) {
      const { shortenedXml } = ctx.shortenXml(readFileSync(fixturePath(name), 'utf8'), OPTS);
      outputs.set(name, shortenedXml);
      if (process.env.UPDATE_GOLDEN) writeFileSync(goldenPath(name), shortenedXml);
    }
  });

  for (const name of FIXTURE_NAMES) {
    it(`${name} matches golden output`, () => {
      const actual = outputs.get(name);
      assert.ok(actual, `${name} produced no output`);
      assert.ok(existsSync(goldenPath(name)), `missing golden file for ${name}; regenerate with UPDATE_GOLDEN=1`);
      assert.equal(actual, readFileSync(goldenPath(name), 'utf8'));
    });
  }

  it('no output contains a CDATA terminator', () => {
    for (const [name, xml] of outputs) {
      assert.ok(!xml.includes(']]>'), `${name} has a stray CDATA terminator`);
    }
  });

  it('no output contains a non-breaking-space entity', () => {
    for (const [name, xml] of outputs) {
      assert.ok(!/&#160;|&#xA0;/i.test(xml), `${name} still has a non-breaking-space entity`);
    }
  });

  // Phase 4 readability rules: asserted here so the "read the golden diff" review step
  // stays enforced instead of relying on a one-off human pass.
  it('every output uses - list markers and no * markers', () => {
    for (const [name, xml] of outputs) {
      assert.match(xml, /^-   \S/m, `${name} has no - list marker`);
      assert.ok(!/^\*   \S/m.test(xml), `${name} still has a * list marker`);
    }
  });

  it('every output preserves struck-through text as ~~…~~', () => {
    for (const [name, xml] of outputs) {
      assert.match(xml, /~~ACC-2189~~/, `${name} lost its struck issue key`);
    }
  });

  it('every output autolinks bare URLs instead of duplicating them', () => {
    for (const [name, xml] of outputs) {
      assert.match(xml, /&lt;https:\/\/\S+&gt;/, `${name} has no autolink`);
      assert.ok(
        !/\[(https?:\/\/\S+?)\]\(\1\)/.test(xml),
        `${name} still duplicates a bare URL as [url](url)`,
      );
    }
  });

  it('every output keeps its CDATA Epic Category value', () => {
    for (const [name, xml] of outputs) {
      assert.match(xml, /CustomerFunction/, `${name} lost its Epic Category value`);
    }
  });

  // Phase 5: compact, pretty-printed output.
  it('every output re-parses to a well-formed document', () => {
    for (const [name, xml] of outputs) {
      const doc = new DOMParser().parseFromString(xml, 'application/xml');
      assert.equal(doc.documentElement.tagName, 'item', `${name} lost its <item> root`);
      assert.equal(doc.getElementsByTagName('parsererror').length, 0, `${name} is not well-formed`);
    }
  });

  it('every output is indented 2 spaces per level and pretty-printing is idempotent', () => {
    const ctx = makeContext();
    for (const [name, xml] of outputs) {
      assert.match(xml, /^ {2}<key>/m, `${name} is not indented 2 spaces per level`);
      // Re-running the formatter over its own output must change nothing: any leftover
      // blank filler between elements would be stripped on the second pass.
      const item = new DOMParser().parseFromString(xml, 'application/xml').documentElement;
      ctx.removeBlankTextNodes(item);
      assert.equal(ctx.serializePretty(item), xml, `${name} is not stably formatted`);
    }
  });

  it('every output stays within the size budget', () => {
    for (const [name, xml] of outputs) {
      const bytes = Buffer.byteLength(xml);
      assert.ok(bytes < MAX_OUTPUT_BYTES, `${name} output is ${bytes} bytes`);
    }
  });

  it('every output is a small fraction of its source export', () => {
    for (const [name, xml] of outputs) {
      const sourceBytes = Buffer.byteLength(readFileSync(fixturePath(name), 'utf8'));
      const share = Buffer.byteLength(xml) / sourceBytes;
      assert.ok(
        share < MAX_SHARE_OF_SOURCE,
        `${name} shortened output is ${(share * 100).toFixed(1)}% of its source`,
      );
    }
  });

  it('multi-line markdown keeps its newlines', () => {
    for (const [name, xml] of outputs) {
      const description = /<description>([\s\S]*?)<\/description>/.exec(xml)?.[1];
      assert.ok(description, `${name} has no <description>`);
      assert.match(description, /\n\n/, `${name} lost the blank lines in its description`);
      assert.match(description, /\n-   /, `${name} lost its markdown bullet lines`);
    }
  });
});
