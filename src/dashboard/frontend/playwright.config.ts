import { cpus } from 'node:os';
import { defineConfig } from '@playwright/test';

// PAN-7024: at most 4 workers locally, and never more than Playwright's own default (half the
// logical CPUs). CI keeps that default, and --workers overrides either.
const localWorkers = Math.min(4, Math.max(1, Math.floor(cpus().length / 2)));

export default defineConfig({
  testDir: './tests',
  timeout: 60000,
  retries: 0,
  // PAN-8511: the first page of a fresh dashboard took more than 5 s on a busy CI runner.
  expect: { timeout: process.env.CI ? 15_000 : 5_000 },
  workers: process.env.CI ? undefined : localWorkers,
  // PAN-7024: local runs wait in the shared gate queue (docs/PIPELINE-GATES.md). PAN-7768: each run ends what a killed one left.
  globalSetup: '../../../tests/playwright-global-setup.ts',
  use: {
    headless: true,
    viewport: { width: 1280, height: 720 },
    actionTimeout: 10000,
  },
  reporter: [
    ['list'],
    ['html', { open: 'never' }],
  ],
});
