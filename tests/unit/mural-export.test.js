import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const __dir = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(__dir, '../../mural-export.js'), 'utf8');

const GROUP = { tool: 'mural', key: 'acme/1', name: '', url: 'https://app.mural.co/t/acme/m/acme/1/abc' };
const FILE_NAMES = ['board.pdf', 'board.png', 'board-data.zip', 'stickies.csv'];
const TAB_ID = 7;

function load(chrome) {
  const ctx = { chrome, Promise, setTimeout, clearTimeout, Error };
  runInNewContext(`${src}
this.exportMuralBoard = exportMuralBoard;
this.MURAL_FORMATS = MURAL_FORMATS;
this.MuralMenuError = MuralMenuError;
this.MuralExportTimeout = MuralExportTimeout;`, ctx);
  return ctx;
}

// `respond(step)` decides the page's answer; steps are recorded in `steps`.
function fakeChrome(respond = () => true) {
  const steps = [];
  const listeners = [];
  const chrome = {
    tabs: {
      update(tabId, { url }) {
        steps.push({ action: 'navigate', url });
        queueMicrotask(() => listeners.slice().forEach((l) => l(tabId, { status: 'complete' })));
      },
      onUpdated: {
        addListener: (l) => listeners.push(l),
        removeListener: (l) => listeners.splice(listeners.indexOf(l), 1),
      },
    },
    scripting: {
      executeScript({ target, args: [step] }) {
        assert.strictEqual(target.tabId, TAB_ID);
        steps.push(step);
        return Promise.resolve().then(() => [{ result: respond(step) }]);
      },
    },
  };
  return { chrome, steps };
}

// A page where the panel is closed until opened and the format is tracked.
function fakePage({ bannerPresent = true, missing = [] } = {}) {
  const page = { panelOpen: false, format: null, downloadsClicked: [] };
  page.respond = (step) => {
    if (missing.includes(step.name)) return false;
    if (step.name === 'Reject All') return bannerPresent;
    if (step.action === 'exists') return page.panelOpen;
    if (step.name === 'Download mural') page.panelOpen = true;
    if (step.action === 'select') page.format = step.option;
    if (step.name === 'Download') page.downloadsClicked.push(page.format);
    return true;
  };
  return page;
}

// Fake capture: runs the trigger and returns bytes derived from the selected format.
function fakeCapture(page, { failFormats = [], error } = {}) {
  return async (tabId, trigger, timeoutMs) => {
    await trigger();
    const format = page.format;
    if (failFormats.includes(format)) throw error || Object.assign(new Error('x'), { name: 'CaptureTimeoutError' });
    return { name: 'whatever.bin', bytes: new Uint8Array([format.length, timeoutMs > 0 ? 1 : 0]) };
  };
}

describe('exportMuralBoard', () => {
  it('navigates, rejects the banner and returns the four files in order', async () => {
    const page = fakePage();
    const { chrome, steps } = fakeChrome(page.respond);
    const { exportMuralBoard } = load(chrome);
    const files = await exportMuralBoard(TAB_ID, GROUP, { capture: fakeCapture(page) });
    assert.deepStrictEqual([...files.map((f) => f.name)], FILE_NAMES);
    assert.ok(files.every((f) => f.bytes instanceof Uint8Array));
    assert.strictEqual(files.failures.length, 0);
    assert.deepStrictEqual(steps[0], { action: 'navigate', url: GROUP.url });
    assert.strictEqual(steps[1].name, 'Reject All');
  });

  it('selects each format and the scope All content before clicking Download', async () => {
    const page = fakePage();
    const { chrome, steps } = fakeChrome(page.respond);
    const { exportMuralBoard, MURAL_FORMATS } = load(chrome);
    await exportMuralBoard(TAB_ID, GROUP, { capture: fakeCapture(page) });
    assert.deepStrictEqual([...page.downloadsClicked], [...MURAL_FORMATS.map((f) => f.option)]);
    const scopeClicks = steps.filter((s) => s.role === 'radio');
    assert.strictEqual(scopeClicks.length, 4);
    assert.ok(scopeClicks.every((s) => s.name === 'All content'));
  });

  it('opens the menu path only when the panel is closed', async () => {
    const page = fakePage();
    const { chrome, steps } = fakeChrome(page.respond);
    const { exportMuralBoard } = load(chrome);
    await exportMuralBoard(TAB_ID, GROUP, { capture: fakeCapture(page) });
    assert.strictEqual(steps.filter((s) => s.name === 'Mural options').length, 1);
    assert.strictEqual(steps.filter((s) => s.name === 'Download mural').length, 1);
  });

  it('passes the per-format timeout to the capture', async () => {
    const page = fakePage();
    const { chrome } = fakeChrome(page.respond);
    const { exportMuralBoard, MURAL_FORMATS } = load(chrome);
    const seen = [];
    const capture = async (tabId, trigger, timeoutMs) => {
      seen.push(timeoutMs);
      return fakeCapture(page)(tabId, trigger, timeoutMs);
    };
    await exportMuralBoard(TAB_ID, GROUP, { capture });
    assert.deepStrictEqual([...seen], [...MURAL_FORMATS.map((f) => f.timeoutMs)]);
  });

  it('works without a cookie banner', async () => {
    const page = fakePage({ bannerPresent: false });
    const { chrome } = fakeChrome(page.respond);
    const { exportMuralBoard } = load(chrome);
    const files = await exportMuralBoard(TAB_ID, GROUP, { capture: fakeCapture(page) });
    assert.strictEqual(files.length, 4);
  });

  it('works when the banner step itself fails', async () => {
    const page = fakePage();
    const respond = (step) => {
      if (step.name === 'Reject All') throw new Error('script injection failed');
      return page.respond(step);
    };
    const { chrome } = fakeChrome(respond);
    const { exportMuralBoard } = load(chrome);
    const files = await exportMuralBoard(TAB_ID, GROUP, { capture: fakeCapture(page) });
    assert.strictEqual(files.length, 4);
  });

  it('returns the other formats and lists a timed-out format as failure', async () => {
    const page = fakePage();
    const { chrome } = fakeChrome(page.respond);
    const { exportMuralBoard } = load(chrome);
    const capture = fakeCapture(page, { failFormats: ['PNG image'] });
    const files = await exportMuralBoard(TAB_ID, GROUP, { capture });
    assert.deepStrictEqual([...files.map((f) => f.name)], ['board.pdf', 'board-data.zip', 'stickies.csv']);
    assert.strictEqual(files.failures.length, 1);
    assert.strictEqual(files.failures[0].name, 'board.png');
    assert.strictEqual(files.failures[0].error.name, 'MuralExportTimeout');
  });

  it('keeps other typed capture errors as they are', async () => {
    const page = fakePage();
    const { chrome } = fakeChrome(page.respond);
    const { exportMuralBoard } = load(chrome);
    const tooLarge = Object.assign(new Error('big'), { name: 'CaptureTooLargeError' });
    const capture = fakeCapture(page, { failFormats: ['PDF file'], error: tooLarge });
    const files = await exportMuralBoard(TAB_ID, GROUP, { capture });
    assert.strictEqual(files.failures[0].error, tooLarge);
  });

  it('collects a missing format option as MuralMenuError and exports the rest', async () => {
    const page = fakePage();
    const respond = (step) => (step.action === 'select' && step.option === 'CSV spreadsheet (sticky notes)' ? false : page.respond(step));
    const { chrome } = fakeChrome(respond);
    const { exportMuralBoard } = load(chrome);
    const files = await exportMuralBoard(TAB_ID, GROUP, { capture: fakeCapture(page) });
    assert.strictEqual(files.length, 3);
    assert.strictEqual(files.failures[0].name, 'stickies.csv');
    assert.strictEqual(files.failures[0].error.name, 'MuralMenuError');
  });

  it('rejects with MuralMenuError when the options menu is missing', async () => {
    const page = fakePage({ missing: ['Mural options'] });
    const { chrome } = fakeChrome(page.respond);
    const { exportMuralBoard } = load(chrome);
    await assert.rejects(exportMuralBoard(TAB_ID, GROUP, { capture: fakeCapture(page) }), { name: 'MuralMenuError' });
  });

  it('rejects with MuralExportTimeout when every format times out', async () => {
    const page = fakePage();
    const { chrome } = fakeChrome(page.respond);
    const { exportMuralBoard, MURAL_FORMATS } = load(chrome);
    const capture = fakeCapture(page, { failFormats: MURAL_FORMATS.map((f) => f.option) });
    await assert.rejects(exportMuralBoard(TAB_ID, GROUP, { capture }), { name: 'MuralExportTimeout' });
  });
});
