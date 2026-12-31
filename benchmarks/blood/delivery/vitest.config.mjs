/**
 * PAN-8104: runs advisory.test.ts, and only that file. Its 11 cases are red
 * while their rule is broken, so the root config must never pick them up.
 *
 *   npx vitest run --config benchmarks/blood/delivery/vitest.config.mjs -t stray-enter-143
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const root = resolve(fileURLToPath(import.meta.url), '../../../..');

export default defineConfig({
  root,
  cacheDir: '.cache/vitest-blood-delivery',
  resolve: { alias: { '@overdeck/contracts': resolve(root, 'packages/contracts/src/index.ts') } },
  test: {
    name: 'blood-delivery-advisory',
    environment: 'node',
    pool: 'forks',
    allowOnly: false,
    include: ['benchmarks/blood/delivery/advisory.test.ts'],
    globalSetup: ['benchmarks/blood/delivery/vitest.setup.mjs'],
    setupFiles: ['tests/setup/overdeck-home.ts', 'tests/setup/no-real-home-writes.ts', 'tests/setup/no-worker-signals.ts', 'tests/setup/no-live-dashboard.ts'],
  },
});
