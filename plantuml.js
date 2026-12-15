/* exported extractPlantumlDiagrams, fillPlantumlImages */

const VIEWER_SCRIPT_RE = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
const VIEWER_CALL_RE = /createViewer\(\s*'([^']*)'\s*,\s*'([^']*)'\s*,[^`]*`([\s\S]*?)`\s*\)/;
const VIEWER_CALL_MARKER = 'createViewer(';
const SCRIPT_OR_STYLE_RE = /<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi;
const TAG_RE = /<[^>]*>/g;
const DIV_TAG_RE = /<(\/?)div\b[^>]*>/gi;
const PLACEHOLDER_RE = /<img data-plantuml-id="([^"]*)" alt="[^"]*">/g;
const HTML_ENTITIES = [['&quot;', '"'], ['&lt;', '<'], ['&gt;', '>'], ['&amp;', '&']];

function unescapeHtml(text) {
  return HTML_ENTITIES.reduce((acc, [entity, char]) => acc.split(entity).join(char), text);
}

function escapeAttribute(text) {
  return text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function blankOut(html, re) {
  return html.replace(re, match => ' '.repeat(match.length));
}

function findDivRanges(masked) {
  const open = [];
  const ranges = [];
  for (const tag of masked.matchAll(DIV_TAG_RE)) {
    if (!tag[1]) {
      open.push(tag.index);
    } else if (open.length) {
      ranges.push({ start: open.pop(), end: tag.index + tag[0].length });
    }
  }
  return ranges.sort((a, b) => a.start - b.start);
}

function isViewerOnlyContainer(masked, html, range) {
  const inner = html.slice(range.start, range.end);
  const hasOtherViewer = (inner.match(/createViewer\(/g) || []).length !== 1;
  const text = blankOut(masked.slice(range.start, range.end), TAG_RE).trim();
  return !hasOtherViewer && text === '';
}

function widenToContainer(html, masked, script) {
  const enclosing = findDivRanges(masked)
    .filter(r => r.start < script.start && r.end > script.end)
    .sort((a, b) => b.start - a.start);
  let widest = script;
  for (const range of enclosing) {
    if (!isViewerOnlyContainer(masked, html, range)) break;
    widest = range;
  }
  return widest;
}

function extractPlantumlDiagrams(html) {
  const masked = blankOut(html, SCRIPT_OR_STYLE_RE);
  const scripts = [];
  for (const match of html.matchAll(VIEWER_SCRIPT_RE)) {
    if (!match[1].includes(VIEWER_CALL_MARKER)) continue;
    const call = match[1].match(VIEWER_CALL_RE);
    if (!call) continue;
    scripts.push({
      start: match.index,
      end: match.index + match[0].length,
      id: call[1],
      name: call[2],
      svg: unescapeHtml(call[3]).trim(),
    });
  }
  if (scripts.length === 0) return { html, diagrams: [] };

  const replacements = scripts.map(s => ({ ...widenToContainer(html, masked, s), script: s }));
  let out = '';
  let cursor = 0;
  for (const { start, end, script } of replacements) {
    out += html.slice(cursor, start)
      + `<img data-plantuml-id="${escapeAttribute(script.id)}" alt="${escapeAttribute(script.name)}">`;
    cursor = end;
  }
  out += html.slice(cursor);
  return {
    html: out,
    diagrams: scripts.map(({ id, name, svg }) => ({ id, name, svg })),
  };
}

function fillPlantumlImages(html, srcById) {
  return html.replace(PLACEHOLDER_RE, (match, id) => {
    const key = unescapeHtml(id);
    const src = Object.hasOwn(srcById, key) ? srcById[key] : undefined;
    return src ? match.replace(/>$/, ` src="${escapeAttribute(src)}">`) : '';
  });
}
