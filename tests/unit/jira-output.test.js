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
  `${read('utils.js')}\n${read('design-output.js')}\n${read('jira-output.js')}\n`
  + 'this.jiraTicketPath = jiraTicketPath;\nthis.keyOfJiraHref = keyOfJiraHref;\n'
  + 'this.rewriteTicketLinks = rewriteTicketLinks;\nthis.addLocalCopyLinks = addLocalCopyLinks;\n',
  ctx,
);
const { jiraTicketPath, keyOfJiraHref, rewriteTicketLinks, addLocalCopyLinks } = ctx;

const HOST = 'jira.example.com';

describe('jiraTicketPath', () => {
  it('puts an input ticket in _jira of the page folder', () => {
    assert.equal(jiraTicketPath('Space/Page', { key: 'PROJ-1', referenced: false }), 'Space/Page/_jira/PROJ-1 shortened.xml');
  });

  it('puts a referenced ticket in _jira/_referenced', () => {
    assert.equal(jiraTicketPath('Space/Page', { key: 'PROJ-2', referenced: true }), 'Space/Page/_jira/_referenced/PROJ-2 shortened.xml');
  });

  it('gives input and referenced tickets distinct folders', () => {
    const a = jiraTicketPath('P', { key: 'X-1', referenced: false });
    const b = jiraTicketPath('P', { key: 'X-1', referenced: true });
    assert.notEqual(a, b);
  });
});

describe('keyOfJiraHref', () => {
  it('returns host/KEY for a browse URL', () => {
    assert.equal(keyOfJiraHref(`https://${HOST}/browse/PROJ-12`), `${HOST}/PROJ-12`);
  });

  it('strips query string, fragment and trailing slash', () => {
    assert.equal(keyOfJiraHref(`https://${HOST}/browse/PROJ-12/?focusedId=5#c`), `${HOST}/PROJ-12`);
  });

  it('supports a context path', () => {
    assert.equal(keyOfJiraHref(`https://${HOST}/jira/browse/PROJ-12`), `${HOST}/PROJ-12`);
  });

  it('returns null for non-ticket URLs', () => {
    assert.equal(keyOfJiraHref(`https://${HOST}/projects/PROJ`), null);
    assert.equal(keyOfJiraHref('https://example.com/page'), null);
    assert.equal(keyOfJiraHref('/relative/browse/PROJ-1'), null);
    assert.equal(keyOfJiraHref(''), null);
  });
});

describe('rewriteTicketLinks', () => {
  const fromPath = 'Space/Page/_jira/PROJ-1 shortened.xml';
  const pathByKey = {
    [`${HOST}/PROJ-1`]: fromPath,
    [`${HOST}/PROJ-2`]: 'Space/Page/_jira/_referenced/PROJ-2 shortened.xml',
    [`${HOST}/PROJ-3`]: 'Space/Other/_jira/PROJ-3 shortened.xml',
  };

  it('leaves a link to a ticket outside the zip unchanged', () => {
    const xml = `<link>https://${HOST}/browse/PROJ-9</link>`;
    assert.equal(rewriteTicketLinks(xml, pathByKey, fromPath), xml);
  });

  it('rewrites to a sibling file in the same folder', () => {
    const xml = `<link>https://${HOST}/browse/PROJ-1</link>`;
    assert.equal(rewriteTicketLinks(xml, pathByKey, 'Space/Page/_jira/PROJ-5 shortened.xml'), '<link>PROJ-1 shortened.xml</link>');
  });

  it('rewrites to a relative path into _referenced', () => {
    const xml = `<link>https://${HOST}/browse/PROJ-2</link>`;
    assert.equal(rewriteTicketLinks(xml, pathByKey, fromPath), '<link>_referenced/PROJ-2 shortened.xml</link>');
  });

  it('rewrites from _referenced up to the input folder', () => {
    const xml = `<link>https://${HOST}/browse/PROJ-1</link>`;
    assert.equal(rewriteTicketLinks(xml, pathByKey, pathByKey[`${HOST}/PROJ-2`]), '<link>../PROJ-1 shortened.xml</link>');
  });

  it('rewrites across page folders', () => {
    const xml = `<link>https://${HOST}/browse/PROJ-3</link>`;
    assert.equal(rewriteTicketLinks(xml, pathByKey, fromPath), '<link>../../Other/_jira/PROJ-3 shortened.xml</link>');
  });

  it('rewrites every occurrence and keeps other text', () => {
    const xml = `<a>https://${HOST}/browse/PROJ-2</a> x <b>https://${HOST}/browse/PROJ-9</b> <c>https://${HOST}/browse/PROJ-2</c>`;
    assert.equal(
      rewriteTicketLinks(xml, pathByKey, fromPath),
      `<a>_referenced/PROJ-2 shortened.xml</a> x <b>https://${HOST}/browse/PROJ-9</b> <c>_referenced/PROJ-2 shortened.xml</c>`,
    );
  });
});

describe('addLocalCopyLinks with Jira tickets', () => {
  it('adds a local copy link relative to the page', () => {
    const pathByKey = { [`${HOST}/PROJ-1`]: 'Space/Page/_jira/PROJ-1 shortened.xml' };
    const html = `<p><a href="https://${HOST}/browse/PROJ-1">PROJ-1</a></p>`;
    assert.equal(
      addLocalCopyLinks(html, pathByKey, 'Space/Page/Page.md', keyOfJiraHref),
      `<p><a href="https://${HOST}/browse/PROJ-1">PROJ-1</a> <a href="_jira/PROJ-1 shortened.xml">(local copy)</a></p>`,
    );
  });
});
