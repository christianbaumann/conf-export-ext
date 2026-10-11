const spaceBtn = document.getElementById('space-btn');
const status = document.getElementById('status');
const contextBox = document.getElementById('context');
const spaceLine = document.getElementById('space-line');
const pageLine = document.getElementById('page-line');
const progressWrap = document.getElementById('progress-bar-wrap');
const progressBar = document.getElementById('progress-bar');

let tab;

function renderContext({ context, error }) {
  if (error) {
    status.textContent = error;
    return;
  }
  spaceLine.textContent = `Space: ${context.spaceName}`;
  pageLine.textContent = context.pageId ? `Page: ${context.pageTitle}` : 'No page open';
  contextBox.hidden = false;
  status.textContent = 'Ready';
  spaceBtn.disabled = false;
}

function onExportMessage({ type, current, total, message }) {
  if (type === 'progress') {
    status.textContent = message ?? 'Working…';
    if (typeof current === 'number' && typeof total === 'number' && total > 0) {
      progressWrap.hidden = false;
      progressBar.style.width = `${Math.round((current / total) * 100)}%`;
      status.textContent = `${message} (${current}/${total})`;
    }
  } else if (type === 'done') {
    status.textContent = message ?? 'Done!';
    progressWrap.hidden = true;
    spaceBtn.disabled = false;
  } else if (type === 'error') {
    status.textContent = message ?? 'An error occurred.';
    progressWrap.hidden = true;
    spaceBtn.disabled = false;
  }
}

spaceBtn.addEventListener('click', () => {
  spaceBtn.disabled = true;
  progressWrap.hidden = true;
  progressBar.style.width = '0%';
  // New port per export: an idle port from popup open may already be
  // disconnected because Chrome terminated the service worker.
  const port = chrome.runtime.connect({ name: 'export' });
  port.onMessage.addListener(onExportMessage);
  port.postMessage({ action: 'start', tabId: tab?.id, tabUrl: tab?.url });
});

async function init() {
  // The popup knows the active tab; the service worker's chrome.tabs.query may
  // return the wrong tab after a CDP evaluate call in Playwright E2E tests.
  [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const port = chrome.runtime.connect({ name: 'export' });
  port.onMessage.addListener((msg) => {
    renderContext(msg);
    port.disconnect();
  });
  port.postMessage({ action: 'detect', tabId: tab?.id, tabUrl: tab?.url });
}

init();
