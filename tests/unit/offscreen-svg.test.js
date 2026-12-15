import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const offscreenSrc = readFileSync(join(root, 'offscreen.js'), 'utf8');

describe('computeSvgRenderSize', () => {
  let render;
  let maxDimension;

  before(() => {
    const ctx = {
      TurndownService: class { use() {} addRule() {} },
      turndownPluginGfm: { gfm: {} },
      chrome: { runtime: { onMessage: { addListener() {} } } },
    };
    runInNewContext(`${offscreenSrc}\nthis.fn = computeSvgRenderSize; this.max = SVG_MAX_DIMENSION_PX;`, ctx);
    render = (svg) => { const size = ctx.fn(svg); return size && { ...size }; };
    maxDimension = ctx.max;
  });

  it('uses width and height attributes', () => {
    assert.deepEqual(render('<svg width="120" height="80"></svg>'), { width: 120, height: 80 });
  });

  it('accepts px and decimal values', () => {
    assert.deepEqual(render('<svg width="120.4px" height="79.6px"/>'), { width: 120, height: 80 });
  });

  it('falls back to the viewBox without width and height', () => {
    assert.deepEqual(render('<svg viewBox="0 0 300 150"></svg>'), { width: 300, height: 150 });
  });

  it('uses the viewBox for percentage sizes', () => {
    assert.deepEqual(
      render('<svg width="100%" height="100%" viewBox="0 0 64 32"></svg>'),
      { width: 64, height: 32 });
  });

  it('reads the root tag after an XML prolog and comments', () => {
    const svg = '<?xml version="1.0"?><!-- <svg width="1" height="1"> --><svg width="10" height="20"></svg>';
    assert.deepEqual(render(svg), { width: 10, height: 20 });
  });

  it('does not take width from a nested element', () => {
    assert.equal(render('<svg viewBox="0 0 50 40"><rect width="999" height="999"/></svg>').width, 50);
  });

  it('scales an oversized SVG down, keeping the aspect ratio', () => {
    const size = render(`<svg width="${maxDimension * 4}" height="${maxDimension * 2}"></svg>`);
    assert.deepEqual(size, { width: maxDimension, height: maxDimension / 2 });
  });

  it('returns null without usable dimensions', () => {
    assert.equal(render('<svg></svg>'), null);
    assert.equal(render('<svg width="0" height="0"></svg>'), null);
    assert.equal(render('not an svg'), null);
  });
});
