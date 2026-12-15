/* exported ensureDesignSessions, isSignInPage */

const DESIGN_SESSION_TIMEOUT_MS = 30000;

const DESIGN_TOOLS = {
  figma: {
    startUrl: 'https://www.figma.com/files',
    hostname: 'www.figma.com',
    signInPaths: ['/login', '/signup', '/oauth'],
  },
  mural: {
    startUrl: 'https://app.mural.co/',
    hostname: 'app.mural.co',
    signInPaths: ['/signin'],
  },
};

function isSignInPage(tool, url) {
  let pathname;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return true;
  }
  return DESIGN_TOOLS[tool].signInPaths.some(
    (path) => pathname === path || pathname.startsWith(`${path}/`),
  );
}

function waitForTabComplete(tabId) {
  return new Promise((resolve) => {
    const finish = (completed) => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve(completed);
    };
    const onUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') finish(true);
    };
    const timer = setTimeout(() => finish(false), DESIGN_SESSION_TIMEOUT_MS);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId).then((tab) => {
      if (tab.status === 'complete') finish(true);
    });
  });
}

async function openDesignTab(tool) {
  const { startUrl, hostname } = DESIGN_TOOLS[tool];
  const [existing] = await chrome.tabs.query({ url: `*://${hostname}/*` });
  return existing ?? chrome.tabs.create({ url: startUrl, active: false });
}

async function ensureDesignSession(tool) {
  const { id: tabId } = await openDesignTab(tool);
  const completed = await waitForTabComplete(tabId);
  if (!completed) return { tabId, signedIn: false };
  const tab = await chrome.tabs.get(tabId);
  return { tabId, signedIn: !isSignInPage(tool, tab.url) };
}

async function ensureDesignSessions(tools) {
  const sessions = {};
  for (const tool of tools) sessions[tool] = await ensureDesignSession(tool);
  return sessions;
}
