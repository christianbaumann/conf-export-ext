import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  globalSetup: './tests/e2e/background-chromium.js',
  timeout: 15000,
  retries: 0,
  reporter: 'list',
});
