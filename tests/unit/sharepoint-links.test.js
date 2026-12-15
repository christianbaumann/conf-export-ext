import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { parseHTML } from 'linkedom';

const __dir = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(__dir, '../../sharepoint-links.js'), 'utf8');
const ctx = { URL };
runInNewContext(src + '\nthis.findSharepointFiles = findSharepointFiles;\n', ctx);
const find = html => JSON.parse(JSON.stringify(ctx.findSharepointFiles(html)));
const page = body => parseHTML(`<html><body>${body}</body></html>`).document.body.innerHTML;
const link = href => `<a href="${href}">x</a>`;

const TENANT = 'https://acme.sharepoint.com';
const PATH = '/sites/Team/Shared%20Documents/Deck.pptx';

describe('findSharepointFiles', () => {
  it('returns [] for html without SharePoint links', () => {
    assert.deepEqual(find(page(link('https://example.com/a.pdf') + '<p>text</p>')), []);
  });

  it('detects a direct link with host, key, url and ext', () => {
    const url = `${TENANT}/sites/Team/Docs/Report.pdf`;
    assert.deepEqual(find(page(link(url))), [
      { host: 'acme.sharepoint.com', key: 'acme.sharepoint.com/sites/team/docs/report.pdf', url, ext: 'pdf' },
    ]);
  });

  it('gives one entry for a sharing link and a direct link to the same path', () => {
    const result = find(page(
      link(`${TENANT}/:p:/r${PATH}?d=wabc&csf=1&web=1&e=Xy12`) + link(`${TENANT}${PATH}`),
    ));
    assert.equal(result.length, 1);
    assert.equal(result[0].ext, 'pptx');
    assert.equal(result[0].key, 'acme.sharepoint.com/sites/team/shared documents/deck.pptx');
  });

  it('ignores tracking params when building the key', () => {
    const a = find(page(link(`${TENANT}${PATH}?d=w1&csf=1&web=1&e=A`)));
    const b = find(page(link(`${TENANT}${PATH}?d=w2&e=B`)));
    assert.equal(a[0].key, b[0].key);
  });

  it('reads ext from the file param of Doc.aspx and keys by sourcedoc GUID', () => {
    const url = `${TENANT}/sites/Team/_layouts/15/Doc.aspx?sourcedoc=%7B1A2B3C4D-0000-1111-2222-ABCDEF123456%7D&file=Plan.pptx&action=edit`;
    const result = find(page(link(url)));
    assert.equal(result.length, 1);
    assert.equal(result[0].ext, 'pptx');
    assert.equal(result[0].key, 'acme.sharepoint.com/guid:1a2b3c4d-0000-1111-2222-abcdef123456');
  });

  it('falls back to the type letter when the path has no extension', () => {
    const cases = { p: 'pptx', b: 'pdf', w: 'docx', x: 'xlsx' };
    for (const [letter, ext] of Object.entries(cases)) {
      const result = find(page(link(`${TENANT}/:${letter}:/s/Team/EQabc123?e=1`)));
      assert.equal(result.length, 1, letter);
      assert.equal(result[0].ext, ext);
    }
  });

  it('prefers the path extension over the type letter', () => {
    assert.equal(find(page(link(`${TENANT}/:b:/r/sites/T/Sheet.xlsx`)))[0].ext, 'xlsx');
  });

  it('ignores folder and video links', () => {
    assert.deepEqual(find(page(
      link(`${TENANT}/:f:/r/sites/Team/Shared%20Documents/Folder?csf=1`)
      + link(`${TENANT}/:v:/r/sites/Team/Clips/Demo.mp4?e=1`)
      + link(`${TENANT}/:f:/s/Team/EQfolder`),
    )), []);
  });

  it('ignores :o: and :u: links without a known extension', () => {
    assert.deepEqual(find(page(
      link(`${TENANT}/:o:/s/Team/EQone`) + link(`${TENANT}/:u:/s/Team/EQlink`),
    )), []);
  });

  it('ignores legacy and other file types', () => {
    assert.deepEqual(find(page(
      link(`${TENANT}/sites/T/Old.ppt`) + link(`${TENANT}/sites/T/Old.doc`)
      + link(`${TENANT}/sites/T/Old.xls`) + link(`${TENANT}/sites/T/pic.png`)
      + link(`${TENANT}/:p:/r/sites/T/Old.ppt`),
    )), []);
  });

  it('detects -my.sharepoint.com hosts', () => {
    const url = 'https://acme-my.sharepoint.com/personal/jane_doe_acme_com/Documents/Notes.docx';
    const result = find(page(link(url)));
    assert.equal(result[0].host, 'acme-my.sharepoint.com');
    assert.equal(result[0].key, 'acme-my.sharepoint.com/personal/jane_doe_acme_com/documents/notes.docx');
    assert.equal(result[0].ext, 'docx');
  });

  it('gives two entries for two tenants with the same path', () => {
    const result = find(page(
      link(`${TENANT}${PATH}`) + link(`https://other.sharepoint.com${PATH}`),
    ));
    assert.deepEqual(result.map(r => r.host), ['acme.sharepoint.com', 'other.sharepoint.com']);
  });

  it('ignores non-SharePoint hosts that merely contain the name', () => {
    assert.deepEqual(find(page(link(`https://sharepoint.com.evil.example/sites/T/A.pdf`))), []);
  });

  it('decodes percent-encoded paths and unwraps urldefense links', () => {
    const wrapped = `https://urldefense.com/v3/__${TENANT}${PATH}__;!!abc$`;
    const result = find(page(link(wrapped)));
    assert.equal(result.length, 1);
    assert.equal(result[0].url, `${TENANT}${PATH}`);
  });

  it('finds links in plain text and keeps first-appearance order', () => {
    const result = find(page(
      `<p>see ${TENANT}/sites/T/B.pdf, and</p>` + link(`${TENANT}/sites/T/A.xlsx`),
    ));
    assert.deepEqual(result.map(r => r.ext), ['pdf', 'xlsx']);
  });
});
