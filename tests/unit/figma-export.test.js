import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const __dir = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(__dir, '../../figma-export.js'), 'utf8');

const TAB_ID = 3;
const GROUP = { tool: 'figma', key: 'KEY', name: 'design', url: 'https://www.figma.com/design/KEY/design' };
const FAST = { stepTimeoutMs: 40, pollMs: 5, settleMs: 0, loadTimeoutMs: 100, exportTimeoutMs: 100 };
const BYTES = new Uint8Array([1, 2, 3]);

// Models the menu tree: Main menu > File > (Save local copy | Export frames to PDF) > dialog.
function makeFigma({ pages, missing = [], hangOn = null }) {
  const m = { menu: false, file: false, dialog: false, current: pages.length ? pages[0].name : '', reloaded: 0, pdfPages: [], listeners: [] };
  const frames = () => pages.find((p) => p.name === m.current).frames;
  const items = {
    'button:Main menu': () => { m.menu = !m.menu; return 'ok'; },
    'menuitem:File': () => (m.menu ? ((m.file = true), 'ok') : 'missing'),
    'menuitem:Save local copy…': () => (m.file ? ((m.menu = m.file = false), (m.last = 'fig'), 'ok') : 'missing'),
    'menuitem:Export frames to PDF…': () => {
      if (!m.file) return 'missing';
      if (!frames()) return 'disabled';
      m.menu = m.file = false; m.dialog = true;
      return 'ok';
    },
    'button:Export': () => (m.dialog ? ((m.dialog = false), (m.last = 'pdf'), m.pdfPages.push(m.current), 'ok') : 'missing'),
  };
  const executeScript = async ({ func, args }) => {
    if (func.name === 'figmaListPages') return [{ result: pages.map((p) => p.name) }];
    if (func.name === 'figmaPressEscape') { m.menu = m.file = false; return [{ result: undefined }]; }
    const spec = args[0];
    let state;
    if (spec.scope && spec.scope.role === 'region') {
      state = pages.some((p) => p.name === spec.name) ? 'ok' : 'missing';
      if (state === 'ok') m.current = spec.name;
    } else {
      const key = `${spec.role}:${spec.name}`;
      state = missing.includes(key) || !items[key] ? 'missing' : (spec.click ? items[key]() : 'ok');
    }
    return [{ result: state }];
  };
  const chromeFake = {
    scripting: { executeScript },
    tabs: {
      update: async () => { setTimeout(() => m.listeners.forEach((l) => l(TAB_ID, { status: 'complete' })), 0); },
      reload: async () => { m.reloaded++; },
      onUpdated: {
        addListener: (l) => m.listeners.push(l),
        removeListener: (l) => { m.listeners = m.listeners.filter((x) => x !== l); },
      },
    },
  };
  const capture = async (tabId, trigger) => {
    await trigger();
    if (hangOn && m.current === hangOn && m.last === 'pdf') {
      const e = new Error('timeout'); e.name = 'CaptureTimeoutError'; throw e;
    }
    return { name: m.last === 'fig' ? 'File.fig' : 'File.pdf', bytes: BYTES };
  };
  return { m, chromeFake, capture };
}

function load(chromeFake) {
  const ctx = { chrome: chromeFake, setTimeout, clearTimeout, Promise, Date, Set, Error };
  runInNewContext(`${src}\nthis.exportFigmaFile = exportFigmaFile;`, ctx);
  return ctx.exportFigmaFile;
}

async function run(setup) {
  const figma = makeFigma(setup);
  const exportFigmaFile = load(figma.chromeFake);
  const promise = exportFigmaFile(TAB_ID, GROUP, { ...FAST, capture: figma.capture });
  return { figma, promise };
}

describe('exportFigmaFile', () => {
  it('returns the .fig and one named PDF per page with frames', async () => {
    const { figma, promise } = await run({ pages: [
      { name: 'Cover', frames: true }, { name: 'Wire / III', frames: true }] });
    const files = await promise;
    assert.deepEqual(Array.from(files, (f) => f.name), ['File.fig', 'Cover.pdf', 'Wire _ III.pdf']);
    assert.deepEqual(figma.m.pdfPages, ['Cover', 'Wire / III']);
    assert.deepEqual(Array.from(files.skipped), []);
  });

  it('skips pages without frames and names them', async () => {
    const { figma, promise } = await run({ pages: [
      { name: 'Cover', frames: true }, { name: 'Notes', frames: false }] });
    const files = await promise;
    assert.deepEqual(Array.from(files, (f) => f.name), ['File.fig', 'Cover.pdf']);
    assert.deepEqual(Array.from(files.skipped), ['Notes']);
    assert.equal(figma.m.menu, false);
  });

  it('keeps colliding page names apart', async () => {
    const { promise } = await run({ pages: [{ name: 'A?', frames: true }, { name: 'A:', frames: true }] });
    assert.deepEqual(Array.from(await promise, (f) => f.name), ['File.fig', 'A_.pdf', 'A_-2.pdf']);
  });

  it('rejects with FigmaMenuError naming the missing step', async () => {
    const { promise } = await run({
      pages: [{ name: 'Cover', frames: true }],
      missing: ['menuitem:Save local copy…'],
    });
    await assert.rejects(promise, (e) => e.name === 'FigmaMenuError' && e.step === 'save local copy');
  });

  it('rejects with FigmaMenuError when the file has no pages panel', async () => {
    const { promise } = await run({ pages: [] });
    await assert.rejects(promise, (e) => e.name === 'FigmaMenuError' && e.step === 'list pages');
  });

  it('rejects with FigmaExportTimeout on a hung PDF export and reloads the tab', async () => {
    const { figma, promise } = await run({
      pages: [{ name: 'Cover', frames: true }, { name: 'Huge', frames: true }],
      hangOn: 'Huge',
    });
    await assert.rejects(promise, (e) => e.name === 'FigmaExportTimeout' && e.step.includes('Huge'));
    assert.equal(figma.m.reloaded, 1);
  });
});
