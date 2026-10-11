// Chromium registers with macOS as a Dock app at launch, even headless, and only then switches to background,
// so every test flashes an icon in the Dock. A copy of the app bundle with LSBackgroundOnly never registers as one.
import { chromium } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CACHE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../node_modules/.cache/background-chromium');
const APP_BUNDLE = /^(.*\/([^/]+)\/chrome-mac[^/]*\/([^/]+\.app))\/(.+)$/;
const PLIST_BUDDY = '/usr/libexec/PlistBuddy';

function hasBackgroundFlag(plist) {
  try {
    return execFileSync(PLIST_BUDDY, ['-c', 'Print :LSBackgroundOnly', plist], { encoding: 'utf8' }).trim() === 'true';
  } catch {
    return false;
  }
}

export default async function globalSetup() {
  const match = process.platform === 'darwin' && chromium.executablePath().match(APP_BUNDLE);
  if (!match) {
    return;
  }
  const [, appPath, revision, appName, binary] = match;
  const copy = path.join(CACHE_DIR, revision, appName);
  const plist = path.join(copy, 'Contents/Info.plist');
  if (!hasBackgroundFlag(plist)) {
    // Built aside and renamed when complete, so a failed build is never reused; drops older revisions too.
    const partial = path.join(CACHE_DIR, `${revision}.partial`, appName);
    await rm(CACHE_DIR, { recursive: true, force: true });
    await mkdir(path.dirname(partial), { recursive: true });
    // -c clones on APFS instead of copying the whole bundle.
    execFileSync('cp', ['-Rc', appPath, partial]);
    execFileSync(PLIST_BUDDY, ['-c', 'Add :LSBackgroundOnly bool true', path.join(partial, 'Contents/Info.plist')]);
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', partial], { stdio: 'ignore' });
    await rename(path.dirname(partial), path.dirname(copy));
  }
  // Workers inherit the environment of the global setup.
  process.env.E2E_BACKGROUND_CHROMIUM = path.join(copy, binary);
}
