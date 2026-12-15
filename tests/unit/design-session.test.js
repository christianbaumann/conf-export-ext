import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const __dir = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(__dir, '../../design-session.js'), 'utf8');

const FIGMA_FILE_URL = 'https://www.figma.com/design/AbC123/My-File';
const MURAL_BOARD_URL = 'https://app.mural.co/t/acme/m/acme/123/abc';
const SLOW_MS = 1000;
const MURAL_SIGNIN_URL = 'https://app.mural.co/signin?returnTo=%2F';

function load(chrome) {
  const ctx = {
    chrome, URL, Promise, Map, setTimeout, clearTimeout,
  };
  runInNewContext(`${src}
this.isSignInPage = isSignInPage;
this.ensureDesignSessions = ensureDesignSessions;
this.ensureHostSessions = ensureHostSessions;`, ctx);
  return ctx;
}

// landing: tool host -> final URL, or null for "never completes"
function fakeChrome({ existing = [], landing = {} } = {}) {
  const listeners = [];
  const removedListeners = [];
  const tabs = new Map(existing.map((t) => [t.id, { ...t }]));
  const created = [];
  let nextId = 100;
  return {
    created,
    tabs: {
      query: async ({ url }) => {
        const host = url.replace('*://', '').replace('/*', '');
        return [...tabs.values()].filter((t) => new URL(t.url).hostname === host);
      },
      create: async ({ url, active }) => {
        const tab = { id: nextId++, url, status: 'loading', active };
        tabs.set(tab.id, tab);
        created.push({ url, active });
        const target = landing[new URL(url).hostname];
        if (target) {
          setTimeout(() => {
            tab.url = target;
            tab.status = 'complete';
            listeners.forEach((l) => l(tab.id, { status: 'complete' }));
          }, 0);
        }
        return { ...tab };
      },
      get: async (id) => {
        if (!tabs.has(id)) throw new Error(`No tab with id: ${id}`);
        return { ...tabs.get(id) };
      },
      remove: (id) => {
        tabs.delete(id);
        removedListeners.forEach((l) => l(id));
      },
      onRemoved: {
        addListener: (l) => removedListeners.push(l),
        removeListener: (l) => removedListeners.splice(removedListeners.indexOf(l), 1),
      },
      onUpdated: {
        addListener: (l) => listeners.push(l),
        removeListener: (l) => listeners.splice(listeners.indexOf(l), 1),
      },
    },
  };
}

describe('isSignInPage', () => {
  const { isSignInPage } = load({});

  it('detects the Mural sign-in page', () => {
    assert.equal(isSignInPage('mural', MURAL_SIGNIN_URL), true);
  });

  it('detects Figma login, signup and oauth paths', () => {
    for (const path of ['login', 'signup', 'oauth']) {
      assert.equal(isSignInPage('figma', `https://www.figma.com/${path}?x=1`), true, path);
    }
  });

  it('does not flag file and board URLs', () => {
    assert.equal(isSignInPage('figma', FIGMA_FILE_URL), false);
    assert.equal(isSignInPage('mural', MURAL_BOARD_URL), false);
  });

  it('treats an unparsable URL as signed out', () => {
    assert.equal(isSignInPage('mural', ''), true);
    assert.equal(isSignInPage('mural', 'not a url'), true);
  });
});

describe('ensureDesignSessions', () => {
  it('reports signedIn false for a tab landing on /signin', async () => {
    const chrome = fakeChrome({ landing: { 'app.mural.co': MURAL_SIGNIN_URL } });
    const { ensureDesignSessions } = load(chrome);
    const result = await ensureDesignSessions(['mural']);
    assert.equal(result.mural.signedIn, false);
    assert.equal(typeof result.mural.tabId, 'number');
  });

  it('reports signedIn true for a tab landing on a file or board URL', async () => {
    const chrome = fakeChrome({
      landing: { 'app.mural.co': MURAL_BOARD_URL, 'www.figma.com': FIGMA_FILE_URL },
    });
    const { ensureDesignSessions } = load(chrome);
    const result = await ensureDesignSessions(['figma', 'mural']);
    assert.equal(result.figma.signedIn, true);
    assert.equal(result.mural.signedIn, true);
  });

  it('opens inactive tabs only for requested tools', async () => {
    const chrome = fakeChrome({ landing: { 'app.mural.co': MURAL_BOARD_URL } });
    const { ensureDesignSessions } = load(chrome);
    const result = await ensureDesignSessions(['mural']);
    assert.deepEqual(Object.keys(result), ['mural']);
    assert.equal(chrome.created.length, 1);
    assert.equal(chrome.created[0].active, false);
    assert.match(chrome.created[0].url, /^https:\/\/app\.mural\.co\//);
  });

  it('gives signedIn false after the timeout when a tab never completes', async () => {
    const chrome = fakeChrome();
    const { ensureDesignSessions } = loadWithFastTimeout(chrome);
    const result = await ensureDesignSessions(['figma']);
    assert.equal(result.figma.signedIn, false);
  });

  it('reuses an open tab of the same host without creating one', async () => {
    const chrome = fakeChrome({
      existing: [{ id: 7, url: MURAL_BOARD_URL, status: 'complete' }],
    });
    const { ensureDesignSessions } = load(chrome);
    const result = await ensureDesignSessions(['mural']);
    assert.equal(chrome.created.length, 0);
    assert.deepEqual({ ...result.mural }, { tabId: 7, signedIn: true });
  });

  it('reuses an open tab that sits on the sign-in page as signed out', async () => {
    const chrome = fakeChrome({
      existing: [{ id: 7, url: MURAL_SIGNIN_URL, status: 'complete' }],
    });
    const { ensureDesignSessions } = load(chrome);
    const result = await ensureDesignSessions(['mural']);
    assert.equal(result.mural.signedIn, false);
  });
});

const JIRA_HOST = 'jira.acme.com';
const SP_HOST = 'acme.sharepoint.com';
const JIRA_TARGET = {
  id: JIRA_HOST, startUrl: `https://${JIRA_HOST}/`, hostname: JIRA_HOST, signInPaths: ['/login.jsp'],
};
const SP_TARGET = {
  id: SP_HOST, startUrl: `https://${SP_HOST}/`, hostname: SP_HOST, signInPaths: [],
};
const SSO_URL = 'https://login.microsoftonline.com/common/oauth2/authorize';

describe('ensureHostSessions', () => {
  it('reports signedIn true for a tab that stays on its host', async () => {
    const chrome = fakeChrome({ landing: { [JIRA_HOST]: `https://${JIRA_HOST}/secure/Dashboard.jspa` } });
    const { ensureHostSessions } = load(chrome);
    const result = await ensureHostSessions([JIRA_TARGET]);
    assert.equal(result[JIRA_HOST].signedIn, true);
    assert.equal(chrome.created[0].active, false);
    assert.equal(chrome.created[0].url, JIRA_TARGET.startUrl);
  });

  it('reports signedIn false for a tab redirected to another host', async () => {
    const chrome = fakeChrome({ landing: { [SP_HOST]: SSO_URL } });
    const { ensureHostSessions } = load(chrome);
    const result = await ensureHostSessions([SP_TARGET]);
    assert.equal(result[SP_HOST].signedIn, false);
  });

  it('reports signedIn false for a tab on a listed sign-in path', async () => {
    const chrome = fakeChrome({ landing: { [JIRA_HOST]: `https://${JIRA_HOST}/login.jsp?os_destination=%2F` } });
    const { ensureHostSessions } = load(chrome);
    const result = await ensureHostSessions([JIRA_TARGET]);
    assert.equal(result[JIRA_HOST].signedIn, false);
  });

  it('gives signedIn false after the timeout when a tab never completes', async () => {
    const { ensureHostSessions } = loadWithFastTimeout(fakeChrome());
    const result = await ensureHostSessions([JIRA_TARGET]);
    assert.equal(result[JIRA_HOST].signedIn, false);
  });

  it('gives signedIn false without throwing when the tab is closed mid-check', async () => {
    const chrome = fakeChrome();
    const { ensureHostSessions } = load(chrome);
    const pending = ensureHostSessions([JIRA_TARGET]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    chrome.tabs.remove(100);
    const result = await pending;
    assert.equal(result[JIRA_HOST].signedIn, false);
  });

  it('reuses an open tab for the host', async () => {
    const chrome = fakeChrome({
      existing: [{ id: 9, url: `https://${SP_HOST}/sites/x`, status: 'complete' }],
    });
    const { ensureHostSessions } = load(chrome);
    const result = await ensureHostSessions([SP_TARGET]);
    assert.equal(chrome.created.length, 0);
    assert.deepEqual({ ...result[SP_HOST] }, { tabId: 9, signedIn: true });
  });

  it('checks several hosts keyed by target id', async () => {
    const chrome = fakeChrome({
      landing: { [JIRA_HOST]: `https://${JIRA_HOST}/`, [SP_HOST]: SSO_URL },
    });
    const { ensureHostSessions } = load(chrome);
    const result = await ensureHostSessions([JIRA_TARGET, SP_TARGET]);
    assert.equal(result[JIRA_HOST].signedIn, true);
    assert.equal(result[SP_HOST].signedIn, false);
  });
});

function loadWithFastTimeout(chrome) {
  const FAST_MS = 5;
  const fastSetTimeout = (fn, ms) => setTimeout(fn, ms >= SLOW_MS ? FAST_MS : ms);
  const ctx = { chrome, URL, Promise, Map, setTimeout: fastSetTimeout, clearTimeout };
  runInNewContext(`${src}\nthis.ensureDesignSessions = ensureDesignSessions;\nthis.ensureHostSessions = ensureHostSessions;`, ctx);
  return ctx;
}
