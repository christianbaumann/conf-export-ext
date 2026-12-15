/* exported shortenXml */
/* global DOMParser, XMLSerializer, NodeFilter, TurndownService */

const EPIC_LINK_IDS = ['customfield_10101', 'customfield_22600'];
const KEPT_CUSTOMFIELD_IDS = ['customfield_11307', 'customfield_12712'];
const TAGS_TO_REMOVE_FIRST = [
  'environment', 'statusCategory', 'resolution', 'assignee', 'reporter',
  'labels', 'fixVersion', 'due', 'votes', 'watchers', 'issuelinks', 'subtasks',
];
const MARKDOWN_TAGS = ['description', 'comment', 'customfieldvalue'];
const TICKET_KEY_RE_SOURCE = '[A-Z][A-Z0-9]+-\\d+';
const NODE_TYPE_TEXT = 3;
const NODE_TYPE_CDATA = 4;
const NBSP = '\u00A0';
const BULLET_LIST_MARKER = '-';
const INDENT = '  ';
const STRIKETHROUGH_TAGS = ['DEL', 'S', 'STRIKE'];

function decodeHtmlEntities(s) {
  if (!s) return '';
  const decoded = s
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
  // A plain space is the readable form and avoids the serialiser re-escaping U+00A0.
  return decoded.split(NBSP).join(' ');
}

function cleanMarkdownArtifacts(text) {
  if (!text) return '';
  let t = text;
  t = t.replace(/&#x[0-9a-fA-F]+;/g, '');
  t = t.replace(/&#\d+;/g, '');
  t = t.replace(/&amp;/g, '&');
  t = t.replace(/&gt;/g, '>');
  t = t.replace(/&lt;/g, '<');
  t = t.replace(/&quot;/g, '"');
  t = t.replace(/&apos;/g, "'");
  t = t.replace(/&[a-zA-Z]+;/g, '');
  t = t.replace(/\{\..*?\}/g, '');
  t = t.replace(/\{height.*?\}/g, '');
  t = t.replace(/\{width.*?\}/g, '');
  t = t.replace(/\{style.*?\}/g, '');
  t = t.replace(/\\(#+)/g, '$1');
  t = t.replace(/\\(-|\*|>|\s|$)/g, '$1');
  t = t.replace(/\\/g, '');
  return t;
}

function htmlToMarkdown(html, turndown) {
  const decoded = decodeHtmlEntities(html);
  const md = turndown.turndown(decoded)
    .split('\n')
    .filter(line => !line.startsWith(':::'))
    .join('\n');
  return cleanMarkdownArtifacts(md);
}

function removeComments(doc) {
  const root = doc.documentElement || doc;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_COMMENT, null);
  const comments = [];
  let n = walker.nextNode();
  while (n) {
    comments.push(n);
    n = walker.nextNode();
  }
  for (const c of comments) c.parentNode?.removeChild(c);
}

function extractItemAsRoot(doc) {
  const items = doc.getElementsByTagName('item');
  return items.length > 0 ? items[0] : null;
}

function removeFirstDescendant(item, tag) {
  const matches = item.getElementsByTagName(tag);
  if (matches.length > 0) matches[0].parentNode?.removeChild(matches[0]);
}

function stripAllAttributes(item, tag) {
  const matches = item.getElementsByTagName(tag);
  for (const el of Array.from(matches)) {
    for (const name of el.getAttributeNames()) el.removeAttribute(name);
  }
}

function removeAttributeFromTag(item, tag, attr) {
  for (const el of Array.from(item.getElementsByTagName(tag))) {
    if (el.hasAttribute(attr)) el.removeAttribute(attr);
  }
}

function removeCustomfieldsExcept(item, keep) {
  const containers = Array.from(item.children).filter(c => c.tagName === 'customfields');
  for (const container of containers) {
    for (const field of Array.from(container.children)) {
      if (field.tagName !== 'customfield') continue;
      const id = field.getAttribute('id');
      if (!keep.includes(id)) container.removeChild(field);
    }
  }
}

function extractEpicLink(doc) {
  for (const id of EPIC_LINK_IDS) {
    const fields = doc.getElementsByTagName('customfield');
    for (const field of Array.from(fields)) {
      if (field.getAttribute('id') !== id) continue;
      const values = field.getElementsByTagName('customfieldvalue');
      if (values.length === 0) continue;
      const text = (values[0].textContent ?? '').trim();
      if (text) return text;
    }
  }
  return null;
}

function serializeInner(element) {
  const xs = new XMLSerializer();
  let out = '';
  for (const child of Array.from(element.childNodes)) {
    if (child.nodeType === NODE_TYPE_TEXT || child.nodeType === NODE_TYPE_CDATA) {
      // Mirror Nokogiri's inner_html: raw text, no CDATA wrapper, no re-escaping.
      out += child.data ?? '';
    } else {
      out += xs.serializeToString(child);
    }
  }
  return out;
}

function replaceTagContentWithMarkdown(item, tag, turndown) {
  const doc = item.ownerDocument;
  for (const el of Array.from(item.getElementsByTagName(tag))) {
    const inner = serializeInner(el);
    const md = htmlToMarkdown(inner, turndown);
    while (el.firstChild) el.removeChild(el.firstChild);
    el.appendChild(doc.createTextNode(md));
  }
}

function relativeBrowsePath(sourcePrefix, targetPrefix, key) {
  const sourceParts = sourcePrefix.split('/');
  const targetParts = targetPrefix.split('/');
  let common = 0;
  while (common < sourceParts.length && common < targetParts.length && sourceParts[common] === targetParts[common]) {
    common++;
  }
  const ups = sourceParts.length - common + 1;
  const downs = targetParts.slice(common);
  return [...Array(ups).fill('..'), ...downs, key, `${key}.xml`].join('/');
}

function rewriteBrowseLinksInDom(item, baseUrl, downloadedKeys, sourcePrefix, keyToPrefix) {
  const origin = new URL(baseUrl).origin;
  const browseRe = new RegExp(
    `${origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:/[^/]*)*?/browse/(${TICKET_KEY_RE_SOURCE})`,
    'g',
  );
  const replace = (str) => str.replace(browseRe, (match, key) => {
    if (!downloadedKeys.has(key)) return match;
    const targetPrefix = keyToPrefix[key] ?? keyToPrefix.get?.(key);
    if (!targetPrefix) return match;
    return relativeBrowsePath(sourcePrefix, targetPrefix, key);
  });

  for (const el of Array.from(item.querySelectorAll('*'))) {
    for (const name of el.getAttributeNames()) {
      const value = el.getAttribute(name);
      if (value && value.includes('/browse/')) {
        el.setAttribute(name, replace(value));
      }
    }
  }
  const doc = item.ownerDocument;
  const walker = doc.createTreeWalker(item, NodeFilter.SHOW_TEXT, null);
  const textNodes = [];
  let n = walker.nextNode();
  while (n) { textNodes.push(n); n = walker.nextNode(); }
  for (const t of textNodes) {
    if (t.nodeValue && t.nodeValue.includes('/browse/')) {
      t.nodeValue = replace(t.nodeValue);
    }
  }
}

function hasNonBlankTextChild(el) {
  return Array.from(el.childNodes).some(child => (
    (child.nodeType === NODE_TYPE_TEXT || child.nodeType === NODE_TYPE_CDATA)
    && /\S/.test(child.data ?? '')
  ));
}

// Mirrors Nokogiri's `noblanks`: indentation text between elements is dropped, while text
// inside leaf elements (markdown content, possibly blank) is left alone.
function removeBlankTextNodes(item) {
  const doc = item.ownerDocument;
  const walker = doc.createTreeWalker(item, NodeFilter.SHOW_TEXT, null);
  const blanks = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const parentHasElementChildren = (n.parentNode?.children?.length ?? 0) > 0;
    if (parentHasElementChildren && !/\S/.test(n.nodeValue ?? '')) blanks.push(n);
  }
  for (const n of blanks) n.parentNode?.removeChild(n);
}

function serializeStartTag(el) {
  // Shallow-clone so the engine does the attribute escaping, then reopen the tag.
  const shallow = new XMLSerializer().serializeToString(el.cloneNode(false));
  if (shallow.endsWith('/>')) return `${shallow.slice(0, -2).trimEnd()}>`;
  const closeTag = `</${el.tagName}>`;
  if (shallow.endsWith(closeTag)) return shallow.slice(0, shallow.length - closeTag.length);
  return shallow;
}

// Nokogiri-style formatting: 2 spaces per level, leaf elements inline with their text so
// multi-line markdown is never reflowed or re-indented.
function serializePretty(el, depth = 0) {
  const pad = INDENT.repeat(depth);
  const hasElementChildren = el.children.length > 0;
  if (!hasElementChildren || hasNonBlankTextChild(el)) {
    return pad + new XMLSerializer().serializeToString(el);
  }
  const inner = Array.from(el.children)
    .map(child => serializePretty(child, depth + 1))
    .join('\n');
  return `${pad}${serializeStartTag(el)}\n${inner}\n${pad}</${el.tagName}>`;
}

function configureTurndown() {
  const turndown = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: BULLET_LIST_MARKER,
  });

  turndown.addRule('strikethrough', {
    filter: (node) => STRIKETHROUGH_TAGS.includes(node.nodeName),
    replacement: (content) => (content ? `~~${content}~~` : ''),
  });

  turndown.addRule('autolink', {
    filter: (node) => node.nodeName === 'A'
      && !!node.getAttribute('href')
      && (node.textContent ?? '').trim() === node.getAttribute('href').trim(),
    replacement: (_content, node) => `<${node.getAttribute('href').trim()}>`,
  });

  return turndown;
}

function shortenXml(xmlString, opts) {
  const turndown = configureTurndown();
  const doc = new DOMParser().parseFromString(xmlString, 'application/xml');
  if (!doc || !doc.documentElement || doc.getElementsByTagName('parsererror').length > 0) {
    throw new Error('XML parse error');
  }

  removeComments(doc);
  const item = extractItemAsRoot(doc);
  if (!item) return { shortenedXml: null, epicLink: null };

  const epicLink = extractEpicLink(doc);
  if (epicLink) {
    const node = doc.createElement('epic-link');
    node.textContent = epicLink;
    item.appendChild(node);
  }

  removeFirstDescendant(item, 'environment');
  stripAllAttributes(item, 'status');
  for (const tag of TAGS_TO_REMOVE_FIRST.filter(t => t !== 'environment')) {
    removeFirstDescendant(item, tag);
  }
  removeAttributeFromTag(item, 'key', 'id');
  removeAttributeFromTag(item, 'type', 'id');
  removeAttributeFromTag(item, 'type', 'iconUrl');
  removeAttributeFromTag(item, 'priority', 'id');
  removeAttributeFromTag(item, 'priority', 'iconUrl');
  removeAttributeFromTag(item, 'customfield', 'key');

  for (const tag of MARKDOWN_TAGS) replaceTagContentWithMarkdown(item, tag, turndown);
  removeCustomfieldsExcept(item, KEPT_CUSTOMFIELD_IDS);

  const downloadedKeys = opts.downloadedKeys instanceof Set
    ? opts.downloadedKeys
    : new Set(opts.downloadedKeys);
  rewriteBrowseLinksInDom(item, opts.baseUrl, downloadedKeys, opts.sourcePrefix, opts.keyToPrefix);

  removeBlankTextNodes(item);

  return { shortenedXml: serializePretty(item), epicLink };
}

globalThis.shortenXml = shortenXml;
globalThis.configureTurndown = configureTurndown;
globalThis.decodeHtmlEntities = decodeHtmlEntities;
globalThis.cleanMarkdownArtifacts = cleanMarkdownArtifacts;
globalThis.htmlToMarkdown = htmlToMarkdown;
globalThis.removeComments = removeComments;
globalThis.extractItemAsRoot = extractItemAsRoot;
globalThis.removeFirstDescendant = removeFirstDescendant;
globalThis.stripAllAttributes = stripAllAttributes;
globalThis.removeAttributeFromTag = removeAttributeFromTag;
globalThis.removeCustomfieldsExcept = removeCustomfieldsExcept;
globalThis.extractEpicLink = extractEpicLink;
globalThis.serializeInner = serializeInner;
globalThis.replaceTagContentWithMarkdown = replaceTagContentWithMarkdown;
globalThis.rewriteBrowseLinksInDom = rewriteBrowseLinksInDom;
globalThis.removeBlankTextNodes = removeBlankTextNodes;
globalThis.serializePretty = serializePretty;
