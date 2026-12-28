import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  outputDir: './results',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  // The tests share one server; voice tests in particular would disturb each other.
  workers: 1,
  use: {
    baseURL: process.env.BASE_URL ?? 'http://localhost:8082',
    channel: process.env.BROWSER_CHANNEL ?? 'chrome',
    launchOptions: {
      args: [
        // A beeping test microphone instead of the real one, and no permission prompts.
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream',
      ],
    },
  },
});
