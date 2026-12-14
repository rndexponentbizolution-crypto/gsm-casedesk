import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'e2e',
  testMatch: '*.e2e.mjs',
  outputDir: 'e2e/.output/results',
  globalSetup: './e2e/global-setup.mjs',
  // One story, in order, on one database.
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 20_000 },
  forbidOnly: Boolean(process.env.CI),
  reporter: 'list',
  use: {
    baseURL: 'http://localhost:3300',
    // Installed Chrome (GitHub's runners have it too), so nothing is downloaded.
    channel: process.env.E2E_CHANNEL || 'chrome',
    viewport: { width: 1440, height: 1000 },
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
});
