/* exported sharepointFileName, keyOfSharepointHref */

const SHAREPOINT_OUTPUT_DOC_ASPX_RE = /\/doc\.aspx$/i;
const SHAREPOINT_OUTPUT_FALLBACK_BASENAME = 'file';

function sharepointOutputDecode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function sharepointOutputExt(name) {
  const match = /\.([A-Za-z0-9]+)$/.exec(name);
  return match ? match[1].toLowerCase() : '';
}

function sharepointOutputBasename(url) {
  if (SHAREPOINT_OUTPUT_DOC_ASPX_RE.test(url.pathname)) return url.searchParams.get('file') ?? '';
  return sharepointOutputDecode(url.pathname).split('/').pop();
}

/**
 * File name for the page's attachments/ folder. Basename of the decoded path
 * (or the `file` parameter of Doc.aspx links); fallback "file". The extension
 * always equals ref.ext.
 */
function sharepointFileName(ref) {
  const raw = sharepointOutputRawName(ref.url);
  const base = sharepointOutputExt(raw) ? raw.replace(/\.[A-Za-z0-9]+$/, '') : '';
  const safeBase = sanitizeZipPathSegment(base, SHAREPOINT_OUTPUT_FALLBACK_BASENAME);
  return `${safeBase}.${ref.ext.toLowerCase()}`;
}

function sharepointOutputRawName(href) {
  try {
    return sharepointOutputBasename(new URL(href));
  } catch {
    return '';
  }
}

/** Key of the file a link points to (see classifySharepointUrl), or null. */
function keyOfSharepointHref(href) {
  return classifySharepointUrl(href)?.key ?? null;
}
