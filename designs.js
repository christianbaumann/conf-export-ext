/* exported findDesignGroups, designKeyOf */

const URL_IN_HTML_RE = /https?:\/\/[^\s"'<>]+/gi;
const URL_TRAILING_PUNCTUATION_RE = /[.,;:!?)\]]+$/;
const URLDEFENSE_WRAPPED_RE = /^https?:\/\/urldefense\.com\/v3\/__(.+?)__;/i;
const MURAL_HOST_RE = /(^|\.)mural\.co$/i;
const FIGMA_HOST_RE = /(^|\.)figma\.com$/i;
const MURAL_BOARD_PATH_RE = /^\/t\/([^/]+)\/m\/[^/]+\/(\d+)(?:\/([^/]+))?\/?$/;
const FIGMA_FILE_PATH_RE = /^\/(design|file)\/([A-Za-z0-9]+)(?:\/([^/]+))?\/?$/;
const TRACKING_PARAMS = ['sender', 'wid', 't', 'mode', 'node-id'];
const FIGMA_ORIGIN = 'https://www.figma.com';
const MURAL_ORIGIN = 'https://app.mural.co';

function decodeHtmlAmpersands(text) {
  return text.replace(/&amp;/gi, '&');
}

function unwrapUrldefense(url) {
  const m = url.match(URLDEFENSE_WRAPPED_RE);
  return m ? m[1] : url;
}

function withoutTrackingParams(url) {
  for (const param of TRACKING_PARAMS) url.searchParams.delete(param);
  url.hash = '';
  return url;
}

function canonicalUrl(origin, path, url) {
  const query = withoutTrackingParams(url).search;
  return `${origin}${path}${query}`;
}

function classifyMuralUrl(url) {
  const m = url.pathname.match(MURAL_BOARD_PATH_RE);
  if (!m) return null;
  const [path, tenant, boardId] = m;
  return {
    tool: 'mural',
    key: `${tenant}/${boardId}`,
    name: '',
    url: canonicalUrl(MURAL_ORIGIN, path.replace(/\/$/, ''), url),
  };
}

function classifyFigmaUrl(url) {
  const m = url.pathname.match(FIGMA_FILE_PATH_RE);
  if (!m) return null;
  const [path, , key, slug] = m;
  return {
    tool: 'figma',
    key,
    name: slug ?? '',
    url: canonicalUrl(FIGMA_ORIGIN, path.replace(/\/$/, ''), url),
  };
}

function classifyDesignUrl(rawUrl) {
  let url;
  try {
    url = new URL(unwrapUrldefense(rawUrl));
  } catch {
    return null;
  }
  if (MURAL_HOST_RE.test(url.hostname)) return classifyMuralUrl(url);
  if (FIGMA_HOST_RE.test(url.hostname)) return classifyFigmaUrl(url);
  return null;
}

function designKeyOf(url) {
  const group = classifyDesignUrl(url);
  return group ? `${group.tool}:${group.key}` : null;
}

function findDesignGroups(html) {
  const groups = new Map();
  for (const match of decodeHtmlAmpersands(html).matchAll(URL_IN_HTML_RE)) {
    const rawUrl = unwrapUrldefense(match[0]) === match[0]
      ? match[0].replace(URL_TRAILING_PUNCTUATION_RE, '')
      : match[0];
    const group = classifyDesignUrl(rawUrl);
    if (!group) continue;
    const id = `${group.tool}:${group.key}`;
    if (!groups.has(id)) groups.set(id, group);
  }
  return [...groups.values()];
}
