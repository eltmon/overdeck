/**
 * PAN-7471: the repo's own Vitest config, with the real admission global setup
 * and a probe after it. It keeps `experimental.fsModuleCache`: with it, a
 * config import that works elsewhere throws under `globalSetup`.
 */
import { defineConfig } from 'vitest/config';
import repoConfig from '../../../vitest.config.js';

export default defineConfig({
  ...repoConfig,
  test: {
    ...repoConfig.test,
    include: ['tests/fixtures/gate-admission-start/*.fixture.ts'],
    globalSetup: ['tests/vitest-cpu-admission.ts', 'tests/fixtures/gate-admission-start/probe.ts'],
    setupFiles: [],
    runner: undefined,
  },
});
