/* exported exportFigmaFile, FigmaMenuError, FigmaExportTimeout */
/* global document, KeyboardEvent */

// exportFigmaFile(tabId, group, options?) -> Promise<DesignFile[]>
// Resolves with the `.fig` copy followed by one `<page name>.pdf` per Figma page that has
// top-level frames. The array carries a `skipped` property: names of pages without frames
// (their "Export frames to PDF…" item is disabled). Pages are never an error when skipped.
// options: { capture, exportTimeoutMs, stepTimeoutMs, pollMs, settleMs } (tests inject fakes).

const FIGMA_EXPORT_TIMEOUT_MS = 300000;
const FIGMA_STEP_TIMEOUT_MS = 15000;
const FIGMA_LOAD_TIMEOUT_MS = 60000;
const FIGMA_POLL_MS = 250;
const FIGMA_PAGE_SETTLE_MS = 1000;
const FIGMA_FALLBACK_PAGE_NAME = 'page';

const FIGMA_LABEL_MAIN_MENU = 'Main menu';
const FIGMA_LABEL_FILE = 'File';
const FIGMA_LABEL_SAVE_COPY = 'Save local copy…';
const FIGMA_LABEL_EXPORT_PDF = 'Export frames to PDF…';
const FIGMA_LABEL_PDF_DIALOG = 'Export frames to PDF';
const FIGMA_LABEL_PDF_CONFIRM = 'Export';
const FIGMA_LABEL_PAGES_PANEL = 'Pages';

class FigmaMenuError extends Error {
  constructor(step) {
    super(`Figma step failed: ${step}`);
    this.name = 'FigmaMenuError';
    this.step = step;
  }
}

class FigmaExportTimeout extends Error {
  constructor(step, timeoutMs) {
    super(`Figma export did not finish within ${timeoutMs} ms: ${step}`);
    this.name = 'FigmaExportTimeout';
    this.step = step;
  }
}

class FigmaPageWithoutFrames extends Error {}

// The page functions below are serialized into the tab by chrome.scripting and must not
// reference anything outside their own body. Elements are found by role and visible text.
function figmaProbe(spec) {
  const text = (el) => (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim();
  const find = (root, role, name) => {
    const selector = role === 'button' ? 'button, [role="button"]' : `[role="${role}"], ${role}`;
    const all = [...root.querySelectorAll(selector)];
    return all.find((el) => text(el) === name)
      || all.find((el) => text(el).startsWith(`${name} `));
  };
  let root = document;
  if (spec.scope) {
    root = find(document, spec.scope.role, spec.scope.name);
    if (!root) return 'missing';
  }
  const el = find(root, spec.role, spec.name);
  if (!el) return 'missing';
  if (el.disabled || el.getAttribute('aria-disabled') === 'true') return 'disabled';
  if (spec.click) el.click();
  return 'ok';
}

function figmaListPages(panelName) {
  const panel = document.querySelector(`[aria-label="${panelName}"]`);
  if (!panel) return [];
  return [...panel.querySelectorAll('button, [role="button"]')]
    .map((el) => (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function figmaPressEscape() {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
}

function figmaRun(tabId, func, args) {
  return chrome.scripting.executeScript({ target: { tabId }, func, args })
    .then((results) => results[0].result);
}

const figmaSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function figmaNavigate(tabId, url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const done = (fn, value) => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      fn(value);
    };
    const listener = (id, info) => {
      if (id === tabId && info.status === 'complete') done(resolve);
    };
    const timer = setTimeout(() => done(reject, new FigmaMenuError('open file')), timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.update(tabId, { url }).catch((e) => done(reject, e));
  });
}

// Clicks the element once it shows up; resolves 'ok' or, when allowDisabled, 'disabled'.
async function figmaStep(ctx, step, spec, allowDisabled = false) {
  const deadline = Date.now() + ctx.stepTimeoutMs;
  for (;;) {
    const state = await figmaRun(ctx.tabId, figmaProbe, [{ click: true, ...spec }]);
    if (state === 'ok' || (state === 'disabled' && allowDisabled)) return state;
    if (Date.now() >= deadline) throw new FigmaMenuError(step);
    await figmaSleep(ctx.pollMs);
  }
}

async function figmaOpenFileMenu(ctx) {
  await figmaStep(ctx, 'open main menu', { role: 'button', name: FIGMA_LABEL_MAIN_MENU });
  await figmaStep(ctx, 'open File menu', { role: 'menuitem', name: FIGMA_LABEL_FILE });
}

function figmaSanitizePageName(name, taken) {
  const base = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim() || FIGMA_FALLBACK_PAGE_NAME;
  let candidate = base;
  for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = `${base}-${n}`;
  taken.add(candidate.toLowerCase());
  return candidate;
}

async function figmaCapture(ctx, step, trigger) {
  try {
    return await ctx.capture(ctx.tabId, trigger, ctx.exportTimeoutMs);
  } catch (e) {
    if (e.name !== 'CaptureTimeoutError') throw e;
    await chrome.tabs.reload(ctx.tabId).catch(() => {});
    throw new FigmaExportTimeout(step, ctx.exportTimeoutMs);
  }
}

function figmaSaveCopy(ctx) {
  return figmaCapture(ctx, 'save local copy', async () => {
    await figmaOpenFileMenu(ctx);
    await figmaStep(ctx, 'save local copy', { role: 'menuitem', name: FIGMA_LABEL_SAVE_COPY });
  });
}

async function figmaExportPagePdf(ctx, pageName) {
  await figmaStep(ctx, `select page "${pageName}"`,
    { role: 'button', name: pageName, scope: { role: 'region', name: FIGMA_LABEL_PAGES_PANEL } });
  await figmaSleep(ctx.settleMs);
  return figmaCapture(ctx, `export page "${pageName}" to PDF`, async () => {
    await figmaOpenFileMenu(ctx);
    const state = await figmaStep(ctx, 'open Export frames to PDF',
      { role: 'menuitem', name: FIGMA_LABEL_EXPORT_PDF }, true);
    if (state === 'disabled') {
      await figmaRun(ctx.tabId, figmaPressEscape, []);
      throw new FigmaPageWithoutFrames();
    }
    await figmaStep(ctx, 'confirm export dialog', {
      role: 'button',
      name: FIGMA_LABEL_PDF_CONFIRM,
      scope: { role: 'dialog', name: FIGMA_LABEL_PDF_DIALOG },
    });
  });
}

async function figmaPagePdfs(ctx, pageNames) {
  const files = [];
  const skipped = [];
  const taken = new Set();
  for (const pageName of pageNames) {
    try {
      const { bytes } = await figmaExportPagePdf(ctx, pageName);
      files.push({ name: `${figmaSanitizePageName(pageName, taken)}.pdf`, bytes });
    } catch (e) {
      if (!(e instanceof FigmaPageWithoutFrames)) throw e;
      skipped.push(pageName);
    }
  }
  return { files, skipped };
}

async function exportFigmaFile(tabId, group, options = {}) {
  const ctx = {
    tabId,
    capture: options.capture || captureDownload,
    exportTimeoutMs: options.exportTimeoutMs ?? FIGMA_EXPORT_TIMEOUT_MS,
    stepTimeoutMs: options.stepTimeoutMs ?? FIGMA_STEP_TIMEOUT_MS,
    pollMs: options.pollMs ?? FIGMA_POLL_MS,
    settleMs: options.settleMs ?? FIGMA_PAGE_SETTLE_MS,
  };
  await figmaNavigate(tabId, group.url, options.loadTimeoutMs ?? FIGMA_LOAD_TIMEOUT_MS);
  await figmaStep({ ...ctx, stepTimeoutMs: options.loadTimeoutMs ?? FIGMA_LOAD_TIMEOUT_MS }, 'wait for canvas',
    { role: 'button', name: FIGMA_LABEL_MAIN_MENU, click: false });
  const pageNames = await figmaRun(tabId, figmaListPages, [FIGMA_LABEL_PAGES_PANEL]);
  if (!pageNames.length) throw new FigmaMenuError('list pages');
  const copy = await figmaSaveCopy(ctx);
  const { files, skipped } = await figmaPagePdfs(ctx, pageNames);
  const result = [{ name: copy.name, bytes: copy.bytes }, ...files];
  result.skipped = skipped;
  return result;
}
