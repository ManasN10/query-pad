import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'e2e',
  globalSetup: './e2e/servers.ts',
  timeout: 60_000,
  workers: 2,
  forbidOnly: Boolean(process.env.CI),
  // CHROME_PATH uses a browser that is already installed instead of Playwright's own download.
  use: {
    launchOptions: { executablePath: process.env.CHROME_PATH || undefined },
    trace: 'retain-on-failure',
    permissions: ['clipboard-read', 'clipboard-write'],
  },
});
