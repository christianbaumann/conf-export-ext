/* exported designFolder, addLocalCopyLinks */

const DESIGNS_ROOT = 'designs';
const ANCHOR_RE = /<a\b[^>]*?\bhref="([^"]*)"[^>]*>[\s\S]*?<\/a>/gi;
const LOCAL_COPY_LABEL = '(local copy)';

function designFolder(group) {
  const keyFallback = sanitizeZipPathSegment(group.key.split('/').pop());
  const name = group.tool === 'mural' ? keyFallback : sanitizeZipPathSegment(group.name, keyFallback);
  return `${DESIGNS_ROOT}/${group.tool}-${name}`;
}

function addLocalCopyLinks(html, folderByKey, fromZipPath, keyOf) {
  return html.replace(ANCHOR_RE, (anchor, href) => {
    const folder = folderByKey[keyOf(href.replace(/&amp;/g, '&'))];
    if (!folder) return anchor;
    const rel = computeRelativePath(fromZipPath, folder);
    return `${anchor} <a href="${rel}">${LOCAL_COPY_LABEL}</a>`;
  });
}
