import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const __dir = dirname(fileURLToPath(import.meta.url));
const read = file => readFileSync(join(__dir, '../..', file), 'utf8');
const ctx = { URL };
runInNewContext(
  `${read('utils.js')}\n${read('sharepoint-links.js')}\n${read('sharepoint-output.js')}\nthis.sharepointFileName = sharepointFileName;\nthis.keyOfSharepointHref = keyOfSharepointHref;\nthis.findSharepointFiles = findSharepointFiles;\n`,
  ctx,
);
const { sharepointFileName, keyOfSharepointHref } = ctx;

const HOST = 'https://contoso.sharepoint.com';
const DIRECT = `${HOST}/sites/Team/Shared%20Documents/Slides/Q1%20Review.pptx`;
const SHARING = `${HOST}/:p:/r/sites/Team/Shared%20Documents/Slides/Q1%20Review.pptx?d=w123&csf=1&web=1&e=AbC`;
const KEY = 'contoso.sharepoint.com/sites/team/shared documents/slides/q1 review.pptx';
const { findSharepointFiles } = ctx;

describe('sharepointFileName', () => {
  it('uses the decoded basename of the path', () => {
    assert.equal(sharepointFileName({ url: DIRECT, ext: 'pptx' }), 'Q1-Review.pptx');
  });

  it('sanitizes unsafe characters and percent-encoded slashes', () => {
    const url = `${HOST}/sites/T/Docs/a%3Ab%2Fc%3F.pdf`;
    const name = sharepointFileName({ url, ext: 'pdf' });
    assert.match(name, /\.pdf$/);
    assert.doesNotMatch(name, /[:/?\\*"<>|%]/);
  });

  it('falls back to file.<ext> without a path basename', () => {
    const url = `${HOST}/:w:/r/sites/T/_layouts/15/Doc.aspx?sourcedoc=%7BABC%7D`;
    assert.equal(sharepointFileName({ url, ext: 'docx' }), 'file.docx');
  });

  it('takes the name from the file query parameter of Doc.aspx', () => {
    const url = `${HOST}/sites/T/_layouts/15/Doc.aspx?sourcedoc=%7BABC%7D&file=Plan%20X.xlsx`;
    assert.equal(sharepointFileName({ url, ext: 'xlsx' }), 'Plan-X.xlsx');
  });

  it('forces the extension to match ext', () => {
    assert.equal(sharepointFileName({ url: `${HOST}/sites/T/D/report`, ext: 'pdf' }), 'file.pdf');
    assert.equal(sharepointFileName({ url: `${HOST}/sites/T/D/a.PPTX`, ext: 'pptx' }), 'a.pptx');
    assert.equal(sharepointFileName({ url: `${HOST}/sites/T/D/a.txt`, ext: 'pdf' }), 'a.pdf');
  });

  it('survives a malformed url', () => {
    assert.equal(sharepointFileName({ url: 'not a url', ext: 'pdf' }), 'file.pdf');
  });
});

describe('keyOfSharepointHref', () => {
  it('gives sharing and direct links to one file the same key', () => {
    assert.equal(keyOfSharepointHref(DIRECT), KEY);
    assert.equal(keyOfSharepointHref(SHARING), KEY);
  });

  it('gives null for folders, videos, other extensions and non-links', () => {
    assert.equal(keyOfSharepointHref(`${HOST}/:f:/r/sites/T/Shared%20Documents/Folder?csf=1`), null);
    assert.equal(keyOfSharepointHref(`${HOST}/:v:/r/sites/T/D/clip.mp4`), null);
    assert.equal(keyOfSharepointHref(`${HOST}/sites/T/D/notes.txt`), null);
    assert.equal(keyOfSharepointHref(`${HOST}/sites/T/SitePages/Home.aspx`), null);
    assert.equal(keyOfSharepointHref('https://example.com/a.pdf'), null);
    assert.equal(keyOfSharepointHref('mailto:a@b.c'), null);
    assert.equal(keyOfSharepointHref('not a url'), null);
    assert.equal(keyOfSharepointHref(''), null);
  });
});

describe('with refs from findSharepointFiles', () => {
  it('names the file and matches the key of its own link', () => {
    const [ref] = findSharepointFiles(`<a href="${SHARING.replace(/&/g, '&amp;')}">x</a>`);
    assert.equal(sharepointFileName(ref), 'Q1-Review.pptx');
    assert.equal(keyOfSharepointHref(SHARING), ref.key);
    assert.equal(keyOfSharepointHref(DIRECT), ref.key);
  });
});
