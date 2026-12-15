import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { parseHTML } from 'linkedom';

const __dir = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(__dir, '../../jira-links.js'), 'utf8');
const ctx = { URL };
runInNewContext(src + '\nthis.findJiraTickets = findJiraTickets;\n', ctx);
const find = html => JSON.parse(JSON.stringify(ctx.findJiraTickets(html)));
const page = body => parseHTML(`<html><body>${body}</body></html>`).document.body.innerHTML;

const HOST = 'https://jira.example.com';
const link = href => `<a href="${href}">x</a>`;

describe('findJiraTickets', () => {
  it('returns [] for html without Jira links', () => {
    assert.deepEqual(find(page('<p>Hi <a href="https://example.com/a">a</a></p>')), []);
  });

  it('finds an a[href] ticket link', () => {
    assert.deepEqual(find(page(link(`${HOST}/browse/PROJ-12`))), [
      { host: 'jira.example.com', key: 'PROJ-12', url: `${HOST}/browse/PROJ-12` },
    ]);
  });

  it('finds a bare URL in text', () => {
    const result = find(page(`<p>See ${HOST}/browse/PROJ-12.</p>`));
    assert.deepEqual(result.map(t => t.key), ['PROJ-12']);
  });

  it('dedupes links to one ticket and strips query and fragment', () => {
    const html = page(
      link(`${HOST}/browse/PROJ-12`) +
      link(`${HOST}/browse/PROJ-12?focusedCommentId=5&amp;page=x#comment-5`));
    assert.deepEqual(find(html), [
      { host: 'jira.example.com', key: 'PROJ-12', url: `${HOST}/browse/PROJ-12` },
    ]);
  });

  it('keeps the same key on two hosts as two entries', () => {
    const html = page(link(`${HOST}/browse/PROJ-1`) + link('https://other.example.org/browse/PROJ-1'));
    assert.deepEqual(find(html).map(t => `${t.host}/${t.key}`),
      ['jira.example.com/PROJ-1', 'other.example.org/PROJ-1']);
  });

  it('ignores a project path without a number', () => {
    assert.deepEqual(find(page(link(`${HOST}/browse/PROJ`))), []);
  });

  it('supports a context path', () => {
    const result = find(page(link(`${HOST}/jira/browse/PROJ-3`)));
    assert.equal(result[0].url, `${HOST}/jira/browse/PROJ-3`);
  });

  it('unwraps urldefense.com links', () => {
    const wrapped = `https://urldefense.com/v3/__${HOST}/browse/ABC-7__;!!token$`;
    assert.deepEqual(find(page(link(wrapped))).map(t => t.key), ['ABC-7']);
  });

  it('keeps first-appearance order', () => {
    const html = page(link(`${HOST}/browse/BB-2`) + link(`${HOST}/browse/AA-1`) + link(`${HOST}/browse/BB-2`));
    assert.deepEqual(find(html).map(t => t.key), ['BB-2', 'AA-1']);
  });
});
