// PAN-6932: a nested Vitest run used only by
// tests/integration/reporters/unfinished-files.test.ts to prove the
// unfinished-files reporter against real dead workers. Never picked up by
// the root project: its include glob matches *.test.ts/*.spec.ts, not
// *.fixture.ts, and this file sets its own `root` so the fixtures are found
// regardless of the caller's working directory.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const here = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  test: {
    root: here,
    globals: true,
    environment: 'node',
    pool: 'forks',
    include: ['*.fixture.ts'],
    // Runs in every forked worker before Vitest's own startup code; the hook
    // kills only the one worker assigned early.fixture.ts (PAN-6932).
    execArgv: ['--require', join(here, 'die-before-queue.cjs')],
    reporters: ['default', fileURLToPath(new URL('../../reporters/unfinished-files.ts', import.meta.url))],
    cacheDir: process.env['OVERDECK_WORKER_CRASH_FIXTURE_CACHE_DIR'],
  },
});
