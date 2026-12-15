/* exported captureDownload, CaptureTimeoutError, CaptureTooLargeError */

const CAPTURE_TIMEOUT_MS = 330000;
const CAPTURE_MAX_BYTES = 256 * 1024 * 1024;
const CAPTURE_SLICE_BYTES = 4 * 1024 * 1024;
const CAPTURE_HOOK_KEY = '__ceeDownloadCapture';
const CAPTURE_FALLBACK_NAME = 'download';

class CaptureTimeoutError extends Error {
  constructor(timeoutMs) {
    super(`No download within ${timeoutMs} ms`);
    this.name = 'CaptureTimeoutError';
  }
}

class CaptureTooLargeError extends Error {
  constructor(size) {
    super(`Download of ${size} bytes exceeds the limit of ${CAPTURE_MAX_BYTES} bytes`);
    this.name = 'CaptureTooLargeError';
  }
}

// The four page functions below are serialized into the tab by chrome.scripting
// and must not reference anything outside their own body.
function installCaptureHook(key) {
  if (window[key]) window[key].uninstall();
  const origCreate = URL.createObjectURL;
  const origClick = HTMLAnchorElement.prototype.click;
  const blobs = new Map();
  const state = { claimed: false, blob: null, name: '', waiters: [] };
  const clickHook = function () {
    const href = this.href;
    if (state.claimed || !href.startsWith('blob:') || !this.hasAttribute('download')) {
      return origClick.apply(this, arguments);
    }
    state.claimed = true;
    const name = this.download;
    const known = blobs.get(href);
    (known ? Promise.resolve(known) : fetch(href).then((r) => r.blob())).then((blob) => {
      state.blob = blob;
      state.name = name;
      state.waiters.forEach((resolve) => resolve({ name, size: blob.size }));
    }).catch(() => {});
  };
  const createHook = function (obj) {
    const url = origCreate.apply(this, arguments);
    if (obj instanceof Blob) blobs.set(url, obj);
    return url;
  };
  state.uninstall = () => {
    if (HTMLAnchorElement.prototype.click === clickHook) HTMLAnchorElement.prototype.click = origClick;
    if (URL.createObjectURL === createHook) URL.createObjectURL = origCreate;
    state.waiters.forEach((resolve) => resolve(null));
    state.waiters = [];
    delete window[key];
  };
  HTMLAnchorElement.prototype.click = clickHook;
  URL.createObjectURL = createHook;
  window[key] = state;
}

function waitForCapturedBlob(key) {
  return new Promise((resolve) => {
    const state = window[key];
    if (!state) return resolve(null);
    if (state.blob) return resolve({ name: state.name, size: state.blob.size });
    state.waiters.push(resolve);
  });
}

async function readCapturedSlice(key, start, end) {
  const bytes = new Uint8Array(await window[key].blob.slice(start, end).arrayBuffer());
  const step = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function removeCaptureHook(key) {
  if (window[key]) window[key].uninstall();
}

function runInPage(tabId, func, args) {
  return chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func, args })
    .then((results) => results[0].result);
}

function decodeBase64Into(base64, target, offset) {
  const binary = atob(base64);
  for (let i = 0; i < binary.length; i++) target[offset + i] = binary.charCodeAt(i);
  return binary.length;
}

async function readCapturedBlob(tabId, { name, size }) {
  if (size > CAPTURE_MAX_BYTES) throw new CaptureTooLargeError(size);
  const bytes = new Uint8Array(size);
  for (let start = 0; start < size; start += CAPTURE_SLICE_BYTES) {
    const base64 = await runInPage(tabId, readCapturedSlice,
      [CAPTURE_HOOK_KEY, start, Math.min(start + CAPTURE_SLICE_BYTES, size)]);
    decodeBase64Into(base64, bytes, start);
  }
  return { name, bytes };
}

function basename(path) {
  return path.split(/[\\/]/).pop();
}

function nameFromResponse(response, item) {
  const disposition = response.headers.get('content-disposition') || '';
  const match = /filename\*=UTF-8''([^;]+)|filename="?([^";]+)"?/i.exec(disposition);
  if (match) return decodeURIComponent(match[1] || match[2]);
  if (item.filename) return basename(item.filename);
  const fromUrl = basename(new URL(item.url).pathname);
  return fromUrl ? decodeURIComponent(fromUrl) : CAPTURE_FALLBACK_NAME;
}

async function fetchHttpDownload(item) {
  const response = await fetch(item.url);
  if (!response.ok) throw new Error(`Download request failed with status ${response.status}`);
  const declared = Number(response.headers.get('content-length'));
  if (declared > CAPTURE_MAX_BYTES) throw new CaptureTooLargeError(declared);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > CAPTURE_MAX_BYTES) throw new CaptureTooLargeError(bytes.length);
  return { name: nameFromResponse(response, item), bytes };
}

// Resolves/rejects for the first http(s) download; the browser's own save is cancelled.
function watchHttpDownloads() {
  let listener;
  const promise = new Promise((resolve, reject) => {
    listener = (item) => {
      if (!/^https?:/i.test(item.url)) return;
      chrome.downloads.cancel(item.id)
        .then(() => chrome.downloads.erase({ id: item.id }))
        .catch(() => {});
      fetchHttpDownload(item).then(resolve, reject);
    };
    chrome.downloads.onCreated.addListener(listener);
  });
  const stop = () => chrome.downloads.onCreated.removeListener(listener);
  return { promise, stop };
}

// Runs `trigger` and resolves with the next download of the tab (blob download via anchor
// click, or http(s) download), without saving it to the Downloads folder.
async function captureDownload(tabId, trigger, timeoutMs = CAPTURE_TIMEOUT_MS) {
  const never = new Promise(() => {});
  let timer;
  let http;
  try {
    await runInPage(tabId, installCaptureHook, [CAPTURE_HOOK_KEY]);
    http = watchHttpDownloads();
    const fromPage = runInPage(tabId, waitForCapturedBlob, [CAPTURE_HOOK_KEY])
      .then((info) => (info ? readCapturedBlob(tabId, info) : never), () => never);
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new CaptureTimeoutError(timeoutMs)), timeoutMs);
    });
    const triggerFailed = Promise.resolve().then(trigger).then(() => never);
    return await Promise.race([fromPage, http.promise, timeout, triggerFailed]);
  } finally {
    clearTimeout(timer);
    if (http) http.stop();
    await runInPage(tabId, removeCaptureHook, [CAPTURE_HOOK_KEY]).catch(() => {});
  }
}
