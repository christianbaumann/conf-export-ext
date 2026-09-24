const FOOTNOTE_INDENT = '    ';

const turndown = (() => {
  const td = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
  });
  td.use(turndownPluginGfm.gfm);
  td.addRule('tableCell', {
    filter: ['th', 'td'],
    replacement: function (content, node) {
      const sanitized = content
        .replace(/\r?\n/g, '<br>')
        .replace(/(`.+?`)|(\|)/g, (match, codeSpan) => {
          if (codeSpan) return codeSpan;
          return '\\|';
        })
        .trim();
      const index = Array.prototype.indexOf.call(node.parentNode.childNodes, node);
      const prefix = index === 0 ? '| ' : ' ';
      return prefix + sanitized + ' |';
    },
  });
  td.addRule('footnoteReference', {
    filter: (node) => node.nodeName === 'SPAN' && node.hasAttribute('data-footnote'),
    replacement: (content, node) =>
      content + node.getAttribute('data-footnote').split(' ').map(id => `[^${id}]`).join(''),
  });
  td.addRule('footnoteDefinition', {
    filter: (node) => node.nodeName === 'DIV' && node.getAttribute('class') === 'cee-footnote',
    replacement: (content, node) =>
      `\n\n[^${node.getAttribute('data-id')}]: ${content.trim().replace(/\n(?=[^\n])/g, '\n' + FOOTNOTE_INDENT)}\n\n`,
  });
  return td;
})();

function normalizeTableHeaders(container) {
  for (const table of container.querySelectorAll('table')) {
    // Remove <colgroup> elements — they confuse the GFM plugin's firstChild check
    for (const cg of table.querySelectorAll('colgroup')) cg.remove();

    const firstRow = table.rows[0];
    if (!firstRow) continue;
    const cells = Array.from(firstRow.cells);
    if (cells.every(c => c.tagName === 'TH')) continue;

    for (const cell of cells) {
      const th = document.createElement('th');
      const nonWhitespaceChildren = Array.from(cell.childNodes).filter(
        n => !(n.nodeType === Node.TEXT_NODE && n.textContent.trim() === '')
      );
      if (nonWhitespaceChildren.length === 1 && nonWhitespaceChildren[0].tagName === 'STRONG') {
        th.innerHTML = nonWhitespaceChildren[0].innerHTML;
      } else {
        th.innerHTML = cell.innerHTML;
      }
      cell.parentNode.replaceChild(th, cell);
    }
  }
}

const BLOB_REVOKE_DELAY_MS = 1000;
const DEFAULT_MIME = 'application/zip';

function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), BLOB_REVOKE_DELAY_MS);
}

let pendingChunks = [];

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.action === 'ping') {
    sendResponse({ ready: true });
    return true;
  }
  if (msg.action === 'convert-html') {
    try {
      const container = document.createElement('div');
      container.innerHTML = msg.html;
      normalizeTableHeaders(container);
      const markdown = turndown.turndown(container);
      sendResponse({ markdown });
    } catch (err) {
      sendResponse({ markdown: '', error: err.message });
    }
    return true;
  }
  if (msg.action === 'blob-chunk') {
    pendingChunks.push(base64ToBytes(msg.chunk));
    sendResponse({ ok: true });
    return true;
  }
  if (msg.action === 'trigger-download-from-chunks') {
    const blob = new Blob(pendingChunks, { type: DEFAULT_MIME });
    pendingChunks = [];
    triggerBlobDownload(blob, msg.filename);
    sendResponse({ ok: true });
    return true;
  }
  if (msg.action === 'trigger-download') {
    const blob = new Blob([base64ToBytes(msg.base64)], { type: msg.mimeType ?? DEFAULT_MIME });
    triggerBlobDownload(blob, msg.filename);
    sendResponse({ ok: true });
    return true;
  }
});
