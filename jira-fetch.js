/* exported fetchJiraTickets */

const JIRA_FETCH_CONCURRENCY = 5;
const JIRA_REQUEST_TIMEOUT_MS = 30000;
const JIRA_KEY_PATTERN = '[A-Z][A-Z0-9]+-\\d+';
const ISSUELINK_KEY_RE = new RegExp(`<issuekey[^>]*>(${JIRA_KEY_PATTERN})</issuekey>`, 'g');
const TEXT_BLOCK_RE = /<(description|comment)\b[^>]*>([\s\S]*?)<\/\1>/g;
const REASON_SIGNED_OUT = 'signed out';
const REASON_TIMEOUT = 'timeout';
const REASON_TAB_UNAVAILABLE = 'tab unavailable';

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractLinkedJiraKeys(xml, host) {
  const keys = new Set();
  for (const m of xml.matchAll(ISSUELINK_KEY_RE)) keys.add(m[1]);
  const browseRe = new RegExp(`${escapeRegExp(host)}(?:/[^/\\s"'<>&]*)*?/browse/(${JIRA_KEY_PATTERN})`, 'g');
  for (const block of xml.matchAll(TEXT_BLOCK_RE)) {
    for (const m of block[2].matchAll(browseRe)) keys.add(m[1]);
  }
  return keys;
}

async function fetchTicketXmlInTab(tabId, host, key) {
  const url = `https://${host}/si/jira.issueviews:issue-xml/${key}/${key}.xml`;
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: async (xmlUrl, timeoutMs) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(xmlUrl, { signal: controller.signal });
        if (!res.ok) return { error: `HTTP ${res.status}` };
        return { text: await res.text() };
      } catch (err) {
        return { error: err.name === 'AbortError' ? 'timeout' : 'network error' };
      } finally {
        clearTimeout(timer);
      }
    },
    args: [url, JIRA_REQUEST_TIMEOUT_MS],
  });
  return results[0].result;
}

function withTimeout(promise) {
  let timer;
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve({ error: REASON_TIMEOUT }), JIRA_REQUEST_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function fetchOneJiraTicket(tabId, host, key) {
  try {
    const result = await withTimeout(fetchTicketXmlInTab(tabId, host, key));
    if (result.error === 'HTTP 401') return { key, reason: REASON_SIGNED_OUT };
    if (result.error) return { key, reason: result.error };
    return { key, xml: result.text };
  } catch {
    return { key, reason: REASON_TAB_UNAVAILABLE };
  }
}

async function fetchJiraTicketLevel(tabId, host, keys, onDone) {
  const tickets = [];
  const failed = [];
  for (let i = 0; i < keys.length; i += JIRA_FETCH_CONCURRENCY) {
    const batch = keys.slice(i, i + JIRA_FETCH_CONCURRENCY);
    const results = await Promise.all(batch.map(async key => {
      const r = await fetchOneJiraTicket(tabId, host, key);
      onDone();
      return r;
    }));
    for (const r of results) {
      if (r.xml !== undefined) tickets.push({ key: r.key, xml: r.xml });
      else failed.push({ key: r.key, reason: r.reason });
    }
  }
  return { tickets, failed };
}

async function fetchJiraTickets(tabId, host, keys, onProgress = () => {}) {
  const inputKeys = [...new Set(keys)];
  const seen = new Set(inputKeys);
  let total = inputKeys.length;
  let done = 0;
  const tick = () => onProgress(++done, total);

  const level0 = await fetchJiraTicketLevel(tabId, host, inputKeys, tick);
  const linkedKeys = [];
  for (const t of level0.tickets) {
    for (const k of extractLinkedJiraKeys(t.xml, host)) {
      if (!seen.has(k)) {
        seen.add(k);
        linkedKeys.push(k);
      }
    }
  }
  total += linkedKeys.length;
  const level1 = await fetchJiraTicketLevel(tabId, host, linkedKeys, tick);

  return {
    tickets: [
      ...level0.tickets.map(t => ({ ...t, referenced: false })),
      ...level1.tickets.map(t => ({ ...t, referenced: true })),
    ],
    failed: [...level0.failed, ...level1.failed],
  };
}
