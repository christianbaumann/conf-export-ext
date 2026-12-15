/* exported findJiraTickets */
// Key pattern and browse-path matching adapted from jira-ticket-exporter (utils.js).

const URL_IN_HTML_RE = /https?:\/\/[^\s"'<>]+/gi;
const URL_TRAILING_PUNCTUATION_RE = /[.,;:!?)\]]+$/;
const URLDEFENSE_WRAPPED_RE = /^https?:\/\/urldefense\.com\/v3\/__(.+?)__;/i;
const TICKET_KEY_PATTERN = '[A-Z][A-Z0-9]+-\\d+';
const BROWSE_PATH_RE = new RegExp(`^(?:/[^/]+)*?/browse/(${TICKET_KEY_PATTERN})/?$`);

function unwrapUrldefense(url) {
  const m = url.match(URLDEFENSE_WRAPPED_RE);
  return m ? m[1] : url;
}

function classifyJiraUrl(rawUrl) {
  let url;
  try {
    url = new URL(unwrapUrldefense(rawUrl));
  } catch {
    return null;
  }
  const m = url.pathname.match(BROWSE_PATH_RE);
  if (!m) return null;
  return {
    host: url.host,
    key: m[1],
    url: `${url.origin}${url.pathname.replace(/\/$/, '')}`,
  };
}

function findJiraTickets(html) {
  const tickets = new Map();
  for (const match of html.replace(/&amp;/gi, '&').matchAll(URL_IN_HTML_RE)) {
    const rawUrl = unwrapUrldefense(match[0]) === match[0]
      ? match[0].replace(URL_TRAILING_PUNCTUATION_RE, '')
      : match[0];
    const ticket = classifyJiraUrl(rawUrl);
    if (!ticket) continue;
    const id = `${ticket.host}/${ticket.key}`;
    if (!tickets.has(id)) tickets.set(id, ticket);
  }
  return [...tickets.values()];
}
