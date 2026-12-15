const chromeGlobal = { chrome: 'readonly' };
const browserGlobals = {
  document: 'readonly',
  window: 'readonly',
  Node: 'readonly',
  URL: 'readonly',
  Blob: 'readonly',
  Uint8Array: 'readonly',
  atob: 'readonly',
  fetch: 'readonly',
  console: 'readonly',
};
const offscreenGlobals = {
  TurndownService: 'readonly',
  turndownPluginGfm: 'readonly',
  shortenXml: 'readonly',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
  Image: 'readonly',
  btoa: 'readonly',
};
const swGlobals = {
  importScripts: 'readonly',
  JSZip: 'readonly',
  fetch: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  console: 'readonly',
  Promise: 'readonly',
  Map: 'readonly',
  Set: 'readonly',
  setTimeout: 'readonly',
  setInterval: 'readonly',
  clearInterval: 'readonly',
  performance: 'readonly',
  btoa: 'readonly',
  Uint8Array: 'readonly',
  TextEncoder: 'readonly',
  clearTimeout: 'readonly',
  AbortController: 'readonly',
  document: 'readonly',
  MouseEvent: 'readonly',
  Event: 'readonly',
  Blob: 'readonly',
  window: 'readonly',
  HTMLAnchorElement: 'readonly',
  atob: 'readonly',
  // from download-capture.js (loaded via importScripts)
  captureDownload: 'readonly',
  // from sharepoint-links.js (loaded via importScripts)
  classifySharepointUrl: 'readonly',
  // from utils.js (loaded via importScripts)
  pageToFilename: 'readonly',
  pageToFolderName: 'readonly',
  buildPageIndex: 'readonly',
  computeRelativePath: 'readonly',
  sanitizeZipPathSegment: 'readonly',
  rewriteInternalLinks: 'readonly',
  escapeParensForMarkdown: 'readonly',
  replaceEmojis: 'readonly',
  replaceDrawioPlaceholders: 'readonly',
  buildFrontmatter: 'readonly',
  CONFLUENCE_EMOTICON_MAP: 'readonly',
  // from vendor/emoji-map.js (loaded via importScripts)
  EMOJI_SHORTCODE_MAP: 'readonly',
};

export default [
  {
    ignores: ['vendor/**', 'node_modules/**'],
  },
  {
    files: ['popup.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
      globals: { ...chromeGlobal, ...browserGlobals },
    },
    rules: {
      'no-unused-vars': 'error',
      'no-undef': 'error',
      'eqeqeq': 'error',
      'no-var': 'error',
      'prefer-const': 'error',
    },
  },
  {
    files: ['offscreen.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
      globals: { ...chromeGlobal, ...browserGlobals, ...offscreenGlobals },
    },
    rules: {
      'no-unused-vars': 'error',
      'no-undef': 'error',
      'eqeqeq': 'error',
      'no-var': 'error',
      'prefer-const': 'error',
    },
  },
  {
    files: ['shortener.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
      globals: { globalThis: 'readonly', URL: 'readonly', Node: 'readonly' },
    },
    rules: {
      'no-unused-vars': 'error',
      'no-undef': 'error',
      'eqeqeq': 'error',
      'no-var': 'error',
      'prefer-const': 'error',
    },
  },
  {
    files: ['background.js', 'utils.js', 'design-output.js', 'designs.js', 'jira-links.js', 'jira-output.js', 'design-session.js', 'download-capture.js', 'mural-export.js', 'figma-export.js', 'plantuml.js', 'jira-fetch.js', 'sharepoint-links.js', 'sharepoint-output.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
      globals: { ...chromeGlobal, ...swGlobals },
    },
    rules: {
      'no-unused-vars': 'error',
      'no-undef': 'error',
      'eqeqeq': 'error',
      'no-var': 'error',
      'prefer-const': 'error',
    },
  },
  {
    files: ['tests/**/*.js', 'playwright.config.js', 'scripts/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        console: 'readonly',
        process: 'readonly',
      },
    },
    rules: {
      'no-unused-vars': 'error',
      'no-undef': 'off', // Playwright globals (test, expect) come from imports
      'eqeqeq': 'error',
      'no-var': 'error',
      'prefer-const': 'error',
    },
  },
];
