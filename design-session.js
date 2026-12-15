/* exported ensureDesignSessions, ensureHostSessions, isSignInPage */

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

function onSignInPath(signInPaths, pathname) {
  return signInPaths.some((path) => pathname === path || pathname.startsWith(`${path}/`));
}

function parsePathname(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return null;
  }
}

function isSignInPage(tool, url) {
  const pathname = parsePathname(url);
  return pathname === null || onSignInPath(DESIGN_TOOLS[tool].signInPaths, pathname);
}

function isSignedIn(target, url) {
  const pathname = parsePathname(url);
  if (pathname === null || new URL(url).hostname !== target.hostname) return false;
  return !onSignInPath(target.signInPaths, pathname);
}

function waitForTabComplete(tabId) {
  return new Promise((resolve) => {
    const finish = (completed) => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      resolve(completed);
    };
    const onUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') finish(true);
    };
    const onRemoved = (removedTabId) => {
      if (removedTabId === tabId) finish(false);
    };
    const timer = setTimeout(() => finish(false), DESIGN_SESSION_TIMEOUT_MS);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    chrome.tabs.get(tabId).then(
      (tab) => { if (tab.status === 'complete') finish(true); },
      () => finish(false),
    );
  });
}

async function openHostTab({ startUrl, hostname }) {
  const [existing] = await chrome.tabs.query({ url: `*://${hostname}/*` });
  return existing ?? chrome.tabs.create({ url: startUrl, active: false });
}

async function ensureHostSession(target) {
  const { id: tabId } = await openHostTab(target);
  const completed = await waitForTabComplete(tabId);
  if (!completed) return { tabId, signedIn: false };
  try {
    const tab = await chrome.tabs.get(tabId);
    return { tabId, signedIn: isSignedIn(target, tab.url) };
  } catch {
    return { tabId, signedIn: false };
  }
}

async function ensureHostSessions(targets) {
  const sessions = {};
  for (const target of targets) sessions[target.id] = await ensureHostSession(target);
  return sessions;
}

function ensureDesignSessions(tools) {
  return ensureHostSessions(tools.map((tool) => ({ id: tool, ...DESIGN_TOOLS[tool] })));
}
