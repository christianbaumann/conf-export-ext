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

const SVG_MAX_DIMENSION_PX = 8192;
const SVG_RENDER_TIMEOUT_MS = 10000;
const SVG_MIME = 'image/svg+xml;charset=utf-8';
const PNG_MIME = 'image/png';
const BASE64_SLICE_BYTES = 3 * 8192;
const SVG_ROOT_TAG = /<svg\b[^>]*>/i;
const SVG_COMMENT = /<!--[\s\S]*?-->/g;
const SVG_ABSOLUTE_LENGTH = /^\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*$/i;

function svgRootAttribute(rootTag, name) {
  const match = rootTag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
  return match ? (match[1] ?? match[2]) : null;
}

function svgAbsoluteLength(value) {
  const match = value === null ? null : value.match(SVG_ABSOLUTE_LENGTH);
  return match ? Number(match[1]) : null;
}

function svgViewBoxSize(viewBox) {
  if (viewBox === null) return null;
  const parts = viewBox.trim().split(/[\s,]+/).map(Number);
  return parts.length === 4 ? { width: parts[2], height: parts[3] } : null;
}

function computeSvgRenderSize(svg) {
  const rootTag = svg.replace(SVG_COMMENT, '').match(SVG_ROOT_TAG)?.[0];
  if (!rootTag) return null;
  const viewBox = svgViewBoxSize(svgRootAttribute(rootTag, 'viewBox'));
  const width = svgAbsoluteLength(svgRootAttribute(rootTag, 'width')) ?? viewBox?.width;
  const height = svgAbsoluteLength(svgRootAttribute(rootTag, 'height')) ?? viewBox?.height;
  if (!(width > 0) || !(height > 0)) return null;
  const scale = Math.min(1, SVG_MAX_DIMENSION_PX / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

function loadSvgImage(url) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    const timer = setTimeout(() => reject(new Error('SVG render timed out')), SVG_RENDER_TIMEOUT_MS);
    image.onload = () => { clearTimeout(timer); resolve(image); };
    image.onerror = () => { clearTimeout(timer); reject(new Error('SVG could not be loaded')); };
    image.src = url;
  });
}

function bytesToBase64(bytes) {
  let base64 = '';
  for (let i = 0; i < bytes.length; i += BASE64_SLICE_BYTES) {
    base64 += btoa(String.fromCharCode(...bytes.subarray(i, i + BASE64_SLICE_BYTES)));
  }
  return base64;
}

async function renderSvgToPngBase64(svg) {
  const size = computeSvgRenderSize(svg);
  if (!size) throw new Error('SVG has no usable size');
  const url = URL.createObjectURL(new Blob([svg], { type: SVG_MIME }));
  try {
    const image = await loadSvgImage(url);
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, size.width, size.height);
    context.drawImage(image, 0, 0, size.width, size.height);
    const png = await new Promise((resolve) => canvas.toBlob(resolve, PNG_MIME));
    if (!png) throw new Error('PNG encoding failed');
    return bytesToBase64(new Uint8Array(await png.arrayBuffer()));
  } finally {
    URL.revokeObjectURL(url);
  }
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
  if (msg.action === 'render-svg-png') {
    renderSvgToPngBase64(msg.svg)
      .then((base64) => sendResponse({ base64 }))
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }
  if (msg.action === 'shorten-xml') {
    try {
      const { shortenedXml } = shortenXml(msg.xml, msg.opts);
      sendResponse(shortenedXml ?? { error: 'No ticket item in XML' });
    } catch (err) {
      sendResponse({ error: err.message });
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
