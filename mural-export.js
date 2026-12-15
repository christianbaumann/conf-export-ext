/* exported exportMuralBoard, MuralMenuError, MuralExportTimeout */

const MURAL_NAVIGATION_TIMEOUT_MS = 30000;
const MURAL_MENU_TIMEOUT_MS = 30000;
const MURAL_BANNER_TIMEOUT_MS = 3000;
const MURAL_NO_WAIT_MS = 0;

const MURAL_BANNER_REJECT_LABEL = 'Reject All';
const MURAL_OPTIONS_LABEL = 'Mural options';
const MURAL_DOWNLOAD_MENU_LABEL = 'Download mural';
const MURAL_SCOPE_LABEL = 'All content';
const MURAL_DOWNLOAD_LABEL = 'Download';

// One entry per "Download mural" format; `timeoutMs` is the wait for the file after the
// Download click (seen on a large real board: PDF ~1 s, CSV ~2 s, PNG and zip ~20 s).
const MURAL_FORMATS = [
  { option: 'PDF file', fileName: 'board.pdf', timeoutMs: 90000 },
  { option: 'PNG image', fileName: 'board.png', timeoutMs: 180000 },
  { option: 'HTML and data files, zipped', fileName: 'board-data.zip', timeoutMs: 180000 },
  { option: 'CSV spreadsheet (sticky notes)', fileName: 'stickies.csv', timeoutMs: 90000 },
];

class MuralMenuError extends Error {
  constructor(label) {
    super(`Mural control not found: ${label}`);
    this.name = 'MuralMenuError';
  }
}

class MuralExportTimeout extends Error {
  constructor(fileName, timeoutMs) {
    super(`Mural did not deliver ${fileName} within ${timeoutMs} ms`);
    this.name = 'MuralExportTimeout';
  }
}

// Serialized into the tab by chrome.scripting: must not reference anything outside its body.
// Finds a control by ARIA role and visible name (never by position) and clicks it, or, for a
// native <select> combobox, picks the option whose text equals `name`.
async function muralDriveUi(step) {
  const POLL_MS = 200;
  const ROLE_SELECTORS = {
    button: 'button, [role="button"]',
    menuitem: '[role="menuitem"]',
    combobox: 'select, [role="combobox"]',
    option: '[role="option"]',
    radio: 'input[type="radio"], [role="radio"]',
  };
  const norm = (text) => (text || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const nameOf = (el) => norm(el.getAttribute('aria-label')
    || (el.labels && el.labels.length ? el.labels[0].textContent : '')
    || el.textContent);
  const visible = (el) => el.getClientRects().length > 0;
  const find = (role, name, prefix) => {
    const wanted = norm(name);
    return [...document.querySelectorAll(ROLE_SELECTORS[role])].find((el) => {
      const actual = nameOf(el);
      return visible(el) && (prefix ? actual.startsWith(wanted) : actual === wanted);
    });
  };
  const click = (el) => {
    ['pointerdown', 'mousedown', 'pointerup', 'mouseup'].forEach((type) => el.dispatchEvent(new MouseEvent(type, { bubbles: true })));
    el.click();
  };
  const deadline = Date.now() + step.timeoutMs;
  let el = find(step.role, step.name, step.prefix);
  while (!el && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    el = find(step.role, step.name, step.prefix);
  }
  if (!el) return false;
  if (step.action === 'exists') return true;
  if (step.action === 'select' && el.tagName === 'SELECT') {
    const option = [...el.options].find((o) => norm(o.textContent) === norm(step.option));
    if (!option) return false;
    el.value = option.value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }
  click(el);
  if (step.action === 'select') {
    const target = find('option', step.option, false);
    if (!target) return false;
    click(target);
  }
  return true;
}

function muralRun(tabId, step) {
  return chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: muralDriveUi, args: [step] })
    .then((results) => results[0].result);
}

async function muralClick(tabId, role, name, { prefix = false, timeoutMs = MURAL_MENU_TIMEOUT_MS } = {}) {
  const found = await muralRun(tabId, { action: 'click', role, name, prefix, timeoutMs });
  if (!found) throw new MuralMenuError(name);
}

function muralPanelOpen(tabId) {
  return muralRun(tabId, { action: 'exists', role: 'combobox', name: '', prefix: true, timeoutMs: MURAL_NO_WAIT_MS });
}

async function muralChooseFormat(tabId, option) {
  const found = await muralRun(tabId, { action: 'select', role: 'combobox', name: '', prefix: true, option, timeoutMs: MURAL_MENU_TIMEOUT_MS });
  if (!found) throw new MuralMenuError(option);
}

function muralNavigate(tabId, url) {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    };
    const onUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') finish();
    };
    const timer = setTimeout(finish, MURAL_NAVIGATION_TIMEOUT_MS);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.update(tabId, { url });
  });
}

async function muralDismissBanner(tabId) {
  await muralRun(tabId, { action: 'click', role: 'button', name: MURAL_BANNER_REJECT_LABEL, prefix: false, timeoutMs: MURAL_BANNER_TIMEOUT_MS })
    .catch(() => {});
}

async function muralOpenDownloadPanel(tabId) {
  if (await muralPanelOpen(tabId)) return;
  await muralClick(tabId, 'button', MURAL_OPTIONS_LABEL);
  await muralClick(tabId, 'menuitem', MURAL_DOWNLOAD_MENU_LABEL, { prefix: true });
}

async function muralExportFormat(tabId, format, capture) {
  await muralOpenDownloadPanel(tabId);
  await muralChooseFormat(tabId, format.option);
  await muralClick(tabId, 'radio', MURAL_SCOPE_LABEL);
  const trigger = () => muralClick(tabId, 'button', MURAL_DOWNLOAD_LABEL);
  try {
    const { bytes } = await capture(tabId, trigger, format.timeoutMs);
    return { name: format.fileName, bytes };
  } catch (error) {
    if (error.name === 'CaptureTimeoutError') throw new MuralExportTimeout(format.fileName, format.timeoutMs);
    throw error;
  }
}

// Returns the DesignFile[] of the formats that worked (names board.pdf, board.png,
// board-data.zip, stickies.csv). The array has an extra `failures` property:
// [{ name, error }] for each format that failed (empty when all worked). Rejects with the
// first failure (MuralMenuError, MuralExportTimeout or the capture's own typed error)
// when no format worked. `capture` is injectable for tests.
async function exportMuralBoard(tabId, group, { capture = captureDownload } = {}) {
  await muralNavigate(tabId, group.url);
  await muralDismissBanner(tabId);
  const files = [];
  const failures = [];
  for (const format of MURAL_FORMATS) {
    try {
      files.push(await muralExportFormat(tabId, format, capture));
    } catch (error) {
      failures.push({ name: format.fileName, error });
    }
  }
  if (files.length === 0) throw failures[0].error;
  files.failures = failures;
  return files;
}
