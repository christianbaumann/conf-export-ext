import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8'));

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IHDR_TYPE_OFFSET = 12;
const PNG_WIDTH_OFFSET = 16;
const PNG_HEIGHT_OFFSET = 20;

function pngSize(path) {
  const buf = readFileSync(path);
  assert.ok(buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE), `${path} is not a PNG`);
  assert.equal(buf.toString('ascii', IHDR_TYPE_OFFSET, PNG_WIDTH_OFFSET), 'IHDR');
  return { width: buf.readUInt32BE(PNG_WIDTH_OFFSET), height: buf.readUInt32BE(PNG_HEIGHT_OFFSET) };
}

const iconSets = {
  icons: { icons: manifest.icons, sizes: ['16', '32', '48', '128'] },
  'action.default_icon': { icons: manifest.action.default_icon, sizes: ['16', '32'] },
};

describe('manifest icons', () => {
  for (const [key, { icons, sizes }] of Object.entries(iconSets)) {
    it(`${key} has sizes ${sizes.join(', ')}`, () => {
      assert.deepEqual(Object.keys(icons ?? {}), sizes);
    });

    for (const [size, path] of Object.entries(icons ?? {})) {
      it(`${key} ${size}: ${path} exists and is ${size}x${size}`, () => {
        const file = join(ROOT, path);
        assert.ok(existsSync(file), `${path} missing`);
        assert.deepEqual(pngSize(file), { width: Number(size), height: Number(size) });
      });
    }
  }
});
