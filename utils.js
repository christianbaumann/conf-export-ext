/* exported pageToFilename, pageToFolderName, buildPageIndex, computeRelativePath, rewriteInternalLinks, escapeParensForMarkdown, replaceEmojis, CONFLUENCE_EMOTICON_MAP, sanitizeZipPathSegment, sanitizeZipFilename, replaceDrawioPlaceholders, addCommentsToHtml, buildFrontmatter */

const UNSAFE_CHARS = /[<>:"/\\|?*\x00-\x1F]/g;
const COMBINING_MARKS = /[\u0300-\u036f]/g;
const NON_ASCII_CHARS = /[^A-Za-z0-9!#$%&'()+,.;=@[\]^_`{}~ -]/g;
const FALLBACK_TITLE = 'Untitled';
const FALLBACK_ATTACHMENT_NAME = 'file';

function sanitizeZipPathSegment(value, fallback = FALLBACK_TITLE) {
  const safe = (value ?? '')
    .normalize('NFKD')
    .replace(COMBINING_MARKS, '')
    .replace(/\uFFFD/g, '')
    .replace(UNSAFE_CHARS, '')
    .replace(NON_ASCII_CHARS, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');

  return safe || fallback;
}

function sanitizeZipFilename(filename, fallback = FALLBACK_ATTACHMENT_NAME) {
  const safe = (filename ?? '').trim();
  const dotIndex = safe.lastIndexOf('.');
  const hasExtension = dotIndex > 0 && dotIndex < safe.length - 1;
  const basename = hasExtension ? safe.slice(0, dotIndex) : safe;
  const extension = hasExtension
    ? safe
      .slice(dotIndex + 1)
      .normalize('NFKD')
      .replace(COMBINING_MARKS, '')
      .replace(/\uFFFD/g, '')
      .replace(/[^A-Za-z0-9]/g, '')
    : '';
  const safeBasename = sanitizeZipPathSegment(basename, fallback);
  return extension ? `${safeBasename}.${extension}` : safeBasename;
}

function pageToFilename(title) {
  return sanitizeZipPathSegment(title)
    .slice(0, 200)
    + '.md';
}

function pageToFolderName(title) {
  return pageToFilename(title).replace(/\.md$/, '');
}

function buildPageIndex(pages, rootFolder) {
  const index = new Map();
  const pathsSeen = new Set();
  for (const page of pages) {
    const folderParts = page.ancestors.map(a => pageToFolderName(a.title));
    if (rootFolder) folderParts.unshift(rootFolder);
    let filename = pageToFilename(page.title);
    let candidate = [...folderParts, filename].join('/');
    let suffix = 2;
    while (pathsSeen.has(candidate)) {
      filename = pageToFilename(page.title).replace('.md', `-${suffix}.md`);
      candidate = [...folderParts, filename].join('/');
      suffix++;
    }
    pathsSeen.add(candidate);
    index.set(page.id, { title: page.title, zipPath: candidate });
  }
  return index;
}

function computeRelativePath(fromZipPath, toZipPath) {
  const fromParts = fromZipPath.split('/').slice(0, -1);
  const toParts = toZipPath.split('/');
  let shared = 0;
  for (let i = 0; i < Math.min(fromParts.length, toParts.length); i++) {
    if (fromParts[i] === toParts[i]) shared = i + 1;
    else break;
  }
  const up = fromParts.length - shared;
  const rel = [...Array(up).fill('..'), ...toParts.slice(shared)].join('/');
  return rel || './' + toParts.at(-1);
}

function escapeParensForMarkdown(str) {
  return str.replace(/\(/g, '%28').replace(/\)/g, '%29');
}

const PAGE_HREF_RE = /\/pages\/(\d+)|[?&]pageId=(\d+)/;

/**
 * Maps Confluence built-in emoticon image filenames (without extension)
 * to Unicode emoji characters. Covers all 22 built-in emoticons.
 */
const CONFLUENCE_EMOTICON_MAP = {
  'smile':         '\u{1F642}',  // 🙂
  'sad':           '\u{1F61E}',  // 😞
  'tongue':        '\u{1F61B}',  // 😛 (ac:name "cheeky")
  'biggrin':       '\u{1F603}',  // 😃 (ac:name "laugh")
  'wink':          '\u{1F609}',  // 😉
  'thumbs_up':     '\u{1F44D}',  // 👍
  'thumbs_down':   '\u{1F44E}',  // 👎
  'information':   '\u{2139}\u{FE0F}',  // ℹ️
  'check':         '\u{2705}',   // ✅ (ac:name "tick")
  'error':         '\u{274C}',   // ❌ (ac:name "cross")
  'warning':       '\u{26A0}\u{FE0F}',  // ⚠️
  'add':           '\u{2795}',   // ➕ (ac:name "plus")
  'forbidden':     '\u{26D4}',   // ⛔ (ac:name "minus")
  'help_16':       '\u{2753}',   // ❓ (ac:name "question")
  'lightbulb_on':  '\u{1F4A1}',  // 💡 (ac:name "light-on")
  'lightbulb':     '\u{1F4A1}',  // 💡 (ac:name "light-off", dim variant)
  'star_yellow':   '\u{2B50}',   // ⭐
  'star_red':      '\u{1F534}',  // 🔴
  'star_green':    '\u{1F7E2}',  // 🟢
  'star_blue':     '\u{1F535}',  // 🔵
  'heart':         '\u{2764}\u{FE0F}',  // ❤️
  'broken_heart':  '\u{1F494}',  // 💔
};

const EMOTICON_IMG_RE = /<img\s[^>]*src="[^"]*\/images\/icons\/emoticons\/([^."]+)\.[^"]*"[^>]*>/gi;
const TWITTER_EMOJI_IMG_RE = /<img\s[^>]*src="[^"]*twitterEmojiRedirector\?shortname=:([^:]+):[^"]*"[^>]*>/gi;

/**
 * Replace Confluence emoticon and Twitter emoji <img> tags with Unicode characters.
 * @param {string} html - Raw HTML from body.view
 * @param {Object} shortcodeMap - Map of shortcode → Unicode (from vendor/emoji-map.js)
 * @returns {string} HTML with emoji <img> tags replaced by Unicode characters
 */
function replaceEmojis(html, shortcodeMap) {
  html = html.replace(EMOTICON_IMG_RE, (_match, filename) => {
    return CONFLUENCE_EMOTICON_MAP[filename] ?? _match;
  });

  html = html.replace(TWITTER_EMOJI_IMG_RE, (_match, shortname) => {
    return shortcodeMap[shortname] ?? _match;
  });

  return html;
}

function replaceDrawioPlaceholders(html, diagramImages) {
  // 1. Remove draw.io script blocks (contain "drawio" or "DrawioViewer")
  html = html.replace(/<script[^>]*>[\s\S]*?[Dd]rawio[\s\S]*?<\/script>/g, '');

  if (diagramImages.length === 0) return html;

  let nextIdx = 0;
  function nextImgTag() {
    if (nextIdx >= diagramImages.length) return '';
    const { relativePath, name } = diagramImages[nextIdx++];
    return `<img src="${relativePath}" alt="${name}">`;
  }

  // 2. Replace <span id="drawio-macro-content-...">...</span> placeholders
  html = html.replace(
    /<span\s+id="drawio-macro-content-[^"]*"[^>]*>[\s\S]*?<\/span>/gi,
    () => nextImgTag(),
  );

  // 3. Replace old-style <img class="drawio-diagram-image" ...> inline base64
  html = html.replace(
    /<img\s+[^>]*class="drawio-diagram-image"[^>]*>/gi,
    () => nextImgTag(),
  );

  // 4. Append any remaining diagrams that couldn't be matched to a placeholder
  while (nextIdx < diagramImages.length) {
    const { relativePath, name } = diagramImages[nextIdx++];
    html += `\n<p><img src="${relativePath}" alt="${name}"></p>`;
  }

  return html;
}

function rewriteInternalLinks(html, sourceZipPath, pageIndex) {
  return html.replace(/<a\s+([^>]*href="([^"]*)"[^>]*)>/gi, (match, _attrs, href) => {
    const m = href.match(PAGE_HREF_RE);
    if (!m) return match;
    const pageId = m[1] ?? m[2];
    const target = pageIndex.get(pageId);
    if (!target) return match;
    const rel = computeRelativePath(sourceZipPath, target.zipPath);
    return match.replace(href, rel);
  });
}

const UNKNOWN_AUTHOR = 'Unknown';
const ISO_DATE_LENGTH = 10;
const SINGLE_PARAGRAPH_RE = /^\s*<p>((?:(?!<\/?p[\s>])[\s\S])*)<\/p>\s*$/;
const SPAN_OPEN_TAG_RE = /<span\b[^>]*>/gi;
const INLINE_MARKER_CLASS_RE = /\bclass="[^"]*\binline-comment-marker\b[^"]*"/i;
const DATA_REF_RE = /\bdata-ref="([^"]*)"/i;
const FOOTNOTE_ID_PREFIX = 'c';
const INLINE_LOCATIONS = new Set(['inline', 'resolved']);

function escapeHtml(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function ancestorDepth(byId, ancestor) {
  return byId.get(ancestor.id).comment.ancestors?.length ?? 0;
}

function isInlineComment(comment) {
  return INLINE_LOCATIONS.has(comment.extensions?.location);
}

function isResolved(comment) {
  return comment.extensions?.resolution?.status === 'resolved';
}

function buildCommentTree(comments) {
  const byId = new Map(comments.map(c => [c.id, { comment: c, replies: [] }]));
  const roots = [];
  for (const node of byId.values()) {
    // Direct parent = deepest known ancestor; the API's ancestor order is not reliable for comments.
    const parent = (node.comment.ancestors ?? [])
      .filter(a => a.type === 'comment' && byId.has(a.id))
      .reduce((deepest, a) => (!deepest || ancestorDepth(byId, a) > ancestorDepth(byId, deepest) ? a : deepest), null);
    if (parent) byId.get(parent.id).replies.push(node);
    else roots.push(node);
  }
  return roots;
}

function commentHeader(comment, extraMeta = []) {
  const author = escapeHtml(comment.history?.createdBy?.displayName ?? UNKNOWN_AUTHOR);
  const date = (comment.history?.createdDate ?? '').slice(0, ISO_DATE_LENGTH);
  const meta = [date, ...(isResolved(comment) ? ['resolved'] : []), ...extraMeta].filter(Boolean);
  return meta.length > 0 ? `<strong>${author}</strong> (${meta.join(', ')})` : `<strong>${author}</strong>`;
}

function commentBody(comment) {
  const body = comment.body?.view?.value ?? '';
  const single = body.match(SINGLE_PARAGRAPH_RE);
  return single ? ` ${single[1]}` : body;
}

function commentThreadHtml({ comment, replies }) {
  return `${commentHeader(comment)}:${commentBody(comment)}${commentListHtml(replies)}`;
}

function orphanThreadHtml({ comment, replies }) {
  const selection = escapeHtml(comment.extensions?.inlineProperties?.originalSelection ?? '');
  const header = commentHeader(comment, isResolved(comment) ? ['inline'] : ['inline', 'anchor removed']);
  return `${header} on &quot;${selection}&quot;:${commentBody(comment)}${commentListHtml(replies)}`;
}

function listHtml(items) {
  return items.length === 0 ? '' : `<ul>${items.map(item => `<li>${item}</li>`).join('')}</ul>`;
}

function commentListHtml(nodes) {
  return listHtml(nodes.map(commentThreadHtml));
}

function findInlineMarkers(html) {
  const markers = [];
  for (const m of html.matchAll(SPAN_OPEN_TAG_RE)) {
    const ref = INLINE_MARKER_CLASS_RE.test(m[0]) && m[0].match(DATA_REF_RE)?.[1];
    if (ref) markers.push({ ref, index: m.index, tag: m[0] });
  }
  return markers;
}

function annotateMarkers(html, markers, footnoteIdsByRef) {
  const lastByRef = new Map(markers.map(m => [m.ref, m]));
  let result = html;
  for (const marker of [...lastByRef.values()].sort((a, b) => b.index - a.index)) {
    const ids = footnoteIdsByRef.get(marker.ref);
    if (!ids) continue;
    const tag = marker.tag.replace(/>$/, ` data-footnote="${ids.join(' ')}">`);
    result = result.slice(0, marker.index) + tag + result.slice(marker.index + marker.tag.length);
  }
  return result;
}

/**
 * Add comments to the page HTML: inline comments become footnotes anchored at their
 * marker span, page comments and orphaned inline comments go into a "Comments" section.
 * @param {string} html - Page body.view HTML
 * @param {Object[]} comments - Comments from /rest/api/content/{id}/child/comment (depth=all)
 */
function addCommentsToHtml(html, comments) {
  if (comments.length === 0) return html;
  const markers = findInlineMarkers(html);
  const markerOrder = [...new Set(markers.map(m => m.ref))];
  const inlineByRef = new Map();
  const sectionItems = [];

  for (const node of buildCommentTree(comments)) {
    const inline = isInlineComment(node.comment);
    const ref = inline ? node.comment.extensions.inlineProperties?.markerRef : null;
    if (ref && markerOrder.includes(ref)) {
      if (!inlineByRef.has(ref)) inlineByRef.set(ref, []);
      inlineByRef.get(ref).push(node);
    } else if (inline) {
      sectionItems.push(orphanThreadHtml(node));
    } else {
      sectionItems.push(commentThreadHtml(node));
    }
  }

  const footnoteIdsByRef = new Map();
  const footnotes = [];
  for (const ref of markerOrder.filter(r => inlineByRef.has(r))) {
    const ids = inlineByRef.get(ref).map(node => {
      const id = `${FOOTNOTE_ID_PREFIX}${footnotes.length + 1}`;
      footnotes.push(`<div class="cee-footnote" data-id="${id}">${commentThreadHtml(node)}</div>`);
      return id;
    });
    footnoteIdsByRef.set(ref, ids);
  }

  const section = sectionItems.length > 0 ? `<h2>Comments</h2>${listHtml(sectionItems)}` : '';
  return `${annotateMarkers(html, markers, footnoteIdsByRef)}\n${section}${footnotes.join('')}`;
}

const FRONTMATTER_KEYS = [
  'title', 'url', 'page_id', 'space_key', 'space_name', 'ancestors',
  'created_by', 'created', 'updated_by', 'updated', 'version', 'tags', 'exported',
];

// DEL, C1 controls, line separators and non-characters: JSON.stringify keeps them raw, YAML rejects or folds them.
const YAML_UNSAFE_CHARS = /[\u007f-\u009f\u2028\u2029\ufffe\uffff]/g;

// JSON scalars are valid YAML, which keeps ':', quotes and newlines in names and titles safe.
function yamlScalar(value) {
  return JSON.stringify(value)
    .replace(YAML_UNSAFE_CHARS, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function yamlValue(value) {
  return Array.isArray(value) ? `[${value.map(yamlScalar).join(', ')}]` : yamlScalar(value);
}

function hasValue(value) {
  return value !== undefined && value !== null && value !== '' && !(Array.isArray(value) && value.length === 0);
}

// Confluence can deliver list entries without a value, e.g. an ancestor without a title.
function withoutEmptyItems(value) {
  return Array.isArray(value) ? value.filter(hasValue) : value;
}

function buildFrontmatter(meta) {
  const lines = FRONTMATTER_KEYS
    .map(key => [key, withoutEmptyItems(meta[key])])
    .filter(([, value]) => hasValue(value))
    .map(([key, value]) => `${key}: ${yamlValue(value)}`);
  return ['---', ...lines, '---', '', ''].join('\n');
}
