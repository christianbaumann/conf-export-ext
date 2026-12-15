/* exported findSharepointFiles */
// SharePoint link forms: direct /sites/.../X.pptx, sharing /:p:/r/sites/.../X.pptx,
// opaque sharing /:p:/s/Site/EQ..., /_layouts/15/Doc.aspx?sourcedoc={GUID}&file=X.pptx.
// key = "<host>/<lowercased decoded server-relative path>" or "<host>/guid:<sourcedoc>".

const SHAREPOINT_URL_IN_HTML_RE = /https?:\/\/[^\s"'<>]+/gi;
const SHAREPOINT_TRAILING_PUNCTUATION_RE = /[.,;:!?)\]]+$/;
const SHAREPOINT_URLDEFENSE_RE = /^https?:\/\/urldefense\.com\/v3\/__(.+?)__;/i;
const SHAREPOINT_HOST_RE = /(^|\.)sharepoint\.com$/i;
const SHAREPOINT_SHARING_PATH_RE = /^\/:([a-z]):\/([a-z])(\/.*)?$/i;
const SHAREPOINT_DIRECT_ACCESS_MODE = 'r';
const SHAREPOINT_DOC_VIEWER_EXT = 'aspx';
const SHAREPOINT_GUID_PREFIX = 'guid:';
const SHAREPOINT_FILE_EXTENSIONS = ['pptx', 'pdf', 'docx', 'xlsx'];
const SHAREPOINT_EXT_BY_TYPE_LETTER = { p: 'pptx', b: 'pdf', w: 'docx', x: 'xlsx' };

function sharepointSafeDecode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function sharepointExtOf(name) {
  const m = name.match(/\.([A-Za-z0-9]+)$/);
  return m ? m[1].toLowerCase() : '';
}

function sharepointResolveExt(pathExt, fileParam, typeLetter) {
  if (SHAREPOINT_FILE_EXTENSIONS.includes(pathExt)) return pathExt;
  if (pathExt && pathExt !== SHAREPOINT_DOC_VIEWER_EXT) return null;
  const paramExt = sharepointExtOf(fileParam);
  if (SHAREPOINT_FILE_EXTENSIONS.includes(paramExt)) return paramExt;
  if (paramExt) return null;
  return SHAREPOINT_EXT_BY_TYPE_LETTER[typeLetter] || null;
}

function sharepointPathOfKey(pathname, sharing) {
  const rest = sharing && sharing[2].toLowerCase() === SHAREPOINT_DIRECT_ACCESS_MODE
    ? sharing[3] || ''
    : pathname;
  return sharepointSafeDecode(rest).replace(/\/+$/, '').toLowerCase();
}

function classifySharepointUrl(rawUrl) {
  const unwrapped = rawUrl.match(SHAREPOINT_URLDEFENSE_RE);
  let url;
  try {
    url = new URL(unwrapped ? unwrapped[1] : rawUrl);
  } catch {
    return null;
  }
  if (!SHAREPOINT_HOST_RE.test(url.hostname)) return null;
  const sharing = url.pathname.match(SHAREPOINT_SHARING_PATH_RE);
  const typeLetter = sharing ? sharing[1].toLowerCase() : '';
  if (sharing && !SHAREPOINT_EXT_BY_TYPE_LETTER[typeLetter]
      && !SHAREPOINT_FILE_EXTENSIONS.includes(sharepointExtOf(url.pathname))) return null;
  const fileParam = sharepointSafeDecode(url.searchParams.get('file') || '');
  const lastSegment = sharepointSafeDecode(url.pathname.split('/').pop());
  const ext = sharepointResolveExt(sharepointExtOf(lastSegment), fileParam, typeLetter);
  if (!ext) return null;
  const sourcedoc = (url.searchParams.get('sourcedoc') || '').replace(/[{}]/g, '').toLowerCase();
  const path = sourcedoc ? SHAREPOINT_GUID_PREFIX + sourcedoc : sharepointPathOfKey(url.pathname, sharing);
  return {
    host: url.hostname.toLowerCase(),
    key: `${url.hostname.toLowerCase()}/${path.replace(/^\//, '')}`,
    url: unwrapped ? unwrapped[1] : rawUrl,
    ext,
  };
}

function findSharepointFiles(html) {
  const files = new Map();
  for (const match of html.replace(/&amp;/gi, '&').matchAll(SHAREPOINT_URL_IN_HTML_RE)) {
    const rawUrl = SHAREPOINT_URLDEFENSE_RE.test(match[0])
      ? match[0]
      : match[0].replace(SHAREPOINT_TRAILING_PUNCTUATION_RE, '');
    const file = classifySharepointUrl(rawUrl);
    if (file && !files.has(`${file.host}\n${file.key}`)) files.set(`${file.host}\n${file.key}`, file);
  }
  return [...files.values()];
}
