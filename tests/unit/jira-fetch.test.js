import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const __dir = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(__dir, '../../jira-fetch.js'), 'utf8');

const HOST = 'jira.example.com';
const TAB_ID = 7;
const FAST_TIMEOUT_MS = 1;

function xml(key, { links = [], description = '', comments = [] } = {}) {
  const linkXml = links.length
    ? `<issuelinks><issuelinktype><outwardlinks>${links
      .map(k => `<issuelink><issuekey id="1">${k}</issuekey></issuelink>`).join('')}</outwardlinks></issuelinktype></issuelinks>`
    : '';
  const commentXml = comments.map(c => `<comment id="1">${c}</comment>`).join('');
  return `<rss><channel><item><key id="9">${key}</key><description>${description}</description>${linkXml}<comments>${commentXml}</comments></item></channel></rss>`;
}

const browse = key => `&lt;a href="https://${HOST}/browse/${key}"&gt;${key}&lt;/a&gt;`;

// responses: key -> { text } | { error } | 'hang'
function load(responses) {
  const requested = [];
  const chrome = {
    scripting: {
      executeScript: async ({ target, world, args }) => {
        const key = args[0].match(/issue-xml\/([A-Z0-9-]+)\//)[1];
        requested.push({ key, tabId: target.tabId, world, url: args[0] });
        const r = responses[key] ?? { error: 'HTTP 404' };
        if (r === 'throw') throw new Error('No tab with id');
        if (r === 'hang') return new Promise(() => {});
        return [{ result: r }];
      },
    },
  };
  const ctx = {
    chrome, Promise, Set, Map, URL, clearTimeout,
    setTimeout: fn => setTimeout(fn, FAST_TIMEOUT_MS),
  };
  runInNewContext(`${src}\nthis.fetchJiraTickets = fetchJiraTickets;`, ctx);
  const fetchJira = async (...a) => JSON.parse(JSON.stringify(await ctx.fetchJiraTickets(...a)));
  return { fetchJira, requested };
}

describe('fetchJiraTickets', () => {
  it('fetches each input key once in the MAIN world of the given tab', async () => {
    const { fetchJira, requested } = load({ 'AA-1': { text: xml('AA-1') } });
    const r = await fetchJira(TAB_ID, HOST, ['AA-1', 'AA-1']);
    assert.deepEqual(r.tickets.map(t => t.key), ['AA-1']);
    assert.equal(r.tickets[0].referenced, false);
    assert.equal(requested.length, 1);
    assert.equal(requested[0].tabId, TAB_ID);
    assert.equal(requested[0].world, 'MAIN');
    assert.equal(requested[0].url, `https://${HOST}/si/jira.issueviews:issue-xml/AA-1/AA-1.xml`);
  });

  it('fetches linked tickets from issuelinks, description and comments as referenced', async () => {
    const { fetchJira } = load({
      'AA-1': { text: xml('AA-1', { links: ['BB-2'], description: browse('CC-3'), comments: [browse('DD-4')] }) },
      'BB-2': { text: xml('BB-2') },
      'CC-3': { text: xml('CC-3') },
      'DD-4': { text: xml('DD-4') },
    });
    const r = await fetchJira(TAB_ID, HOST, ['AA-1']);
    const byKey = Object.fromEntries(r.tickets.map(t => [t.key, t.referenced]));
    assert.deepEqual(byKey, { 'AA-1': false, 'BB-2': true, 'CC-3': true, 'DD-4': true });
  });

  it('does not duplicate a linked key that is also an input', async () => {
    const { fetchJira, requested } = load({
      'AA-1': { text: xml('AA-1', { links: ['AA-2'] }) },
      'AA-2': { text: xml('AA-2', { links: ['AA-1'] }) },
    });
    const r = await fetchJira(TAB_ID, HOST, ['AA-1', 'AA-2']);
    assert.equal(requested.length, 2);
    assert.deepEqual(r.tickets.map(t => t.referenced), [false, false]);
  });

  it('does not fetch level-2 keys', async () => {
    const { fetchJira, requested } = load({
      'AA-1': { text: xml('AA-1', { links: ['BB-2'] }) },
      'BB-2': { text: xml('BB-2', { links: ['CC-3'] }) },
      'CC-3': { text: xml('CC-3') },
    });
    await fetchJira(TAB_ID, HOST, ['AA-1']);
    assert.deepEqual(requested.map(q => q.key).sort(), ['AA-1', 'BB-2']);
  });

  it('collects 404 and 401 as failed and keeps going', async () => {
    const { fetchJira } = load({
      'AA-1': { error: 'HTTP 404' },
      'AA-2': { error: 'HTTP 401' },
      'AA-3': { text: xml('AA-3') },
    });
    const r = await fetchJira(TAB_ID, HOST, ['AA-1', 'AA-2', 'AA-3']);
    assert.deepEqual(r.tickets.map(t => t.key), ['AA-3']);
    assert.deepEqual(r.failed, [
      { key: 'AA-1', reason: 'HTTP 404' },
      { key: 'AA-2', reason: 'signed out' },
    ]);
  });

  it('collects a hung request as failed after the timeout', async () => {
    const { fetchJira } = load({ 'AA-1': 'hang', 'AA-2': { text: xml('AA-2') } });
    const r = await fetchJira(TAB_ID, HOST, ['AA-1', 'AA-2']);
    assert.deepEqual(r.tickets.map(t => t.key), ['AA-2']);
    assert.deepEqual(r.failed, [{ key: 'AA-1', reason: 'timeout' }]);
  });

  it('collects an executeScript rejection as failed', async () => {
    const { fetchJira } = load({ 'AA-1': 'throw' });
    const r = await fetchJira(TAB_ID, HOST, ['AA-1']);
    assert.deepEqual(r.failed, [{ key: 'AA-1', reason: 'tab unavailable' }]);
  });

  it('returns empty results for no keys', async () => {
    const { fetchJira, requested } = load({});
    assert.deepEqual(await fetchJira(TAB_ID, HOST, []), { tickets: [], failed: [] });
    assert.equal(requested.length, 0);
  });

  it('reports progress up to the total including linked tickets', async () => {
    const { fetchJira } = load({
      'AA-1': { text: xml('AA-1', { links: ['BB-2'] }) },
      'BB-2': { text: xml('BB-2') },
    });
    const calls = [];
    await fetchJira(TAB_ID, HOST, ['AA-1'], (done, total) => calls.push([done, total]));
    assert.deepEqual(calls.at(-1), [2, 2]);
    assert.ok(calls.every(([d, t]) => d <= t));
  });
});
