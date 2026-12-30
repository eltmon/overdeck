import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { readQuarantineList } from './src/lib/test-infra/quarantine.js';
import { CI_LIMIT_MS, LIMIT_MS } from './tests/setup/time-limits.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const includeBenchmarks = process.env['VITEST_INCLUDE_BENCH'] === '1';
const includeSlow = process.env['VITEST_INCLUDE_SLOW'] === '1';
const isCI = process.env['CI'] === 'true';
const isVerification = process.env['OVERDECK_VERIFICATION'] === '1';
const isFlakeLane = process.env['OVERDECK_FLAKE_LANE'] === '1';
const retryEnabled = isCI || isVerification || isFlakeLane;
const excludeQuarantined = (isCI || isVerification) && !isFlakeLane;
// PAN-6580: CI shards publish per-test timing against each test's timeout and PSI
// peaks (docs/TESTING.md, "Test timing headroom on CI"). Set reporters only then:
// an explicit list turns off Vitest's automatic github-actions and agent reporters.
const headroomReporters = isCI || process.env['OVERDECK_TEST_HEADROOM'] === '1'
  ? {
      reporters: [
        'default',
        ...(process.env['GITHUB_ACTIONS'] === 'true' ? ['github-actions'] : []),
        './tests/reporters/timeout-headroom.ts',
        // PAN-6932: lists every file whose worker exited without reporting a
        // result. No enabled check of its own — this list decides whether it loads.
        './tests/reporters/unfinished-files.ts',
      ],
    }
  : {};

const quarantined = readQuarantineList(__dirname);
const defaultInclude = ['tests/**/*.test.ts', 'tests/**/*.spec.ts', 'src/**/__tests__/**/*.test.ts', 'packages/**/src/__tests__/**/*.test.ts', 'packages/effect-acp/src/**/*.test.ts'];

export default defineConfig({
  cacheDir: '.cache/vitest',
  resolve: {
    alias: {
      // PAN-6443: the specific subpath must come before the bare package alias.
      '@overdeck/contracts/telemetry-cli-verbs': path.resolve(__dirname, 'packages/contracts/src/telemetry-cli-verbs.ts'),
      '@overdeck/contracts': path.resolve(__dirname, 'packages/contracts/src/index.ts'),
    },
  },
  test: {
    name: 'root',
    ...headroomReporters,
    globals: true,
    environment: 'node',
    pool: 'forks',
    // CI runs on GitHub's public-repo `ubuntu-latest` runner (4 vCPU, 16GB), so
    // it uses all four cores; ci.yml also shards the suite across jobs. Tests
    // that OOM under parallel forks need fixture/timer cleanup, not suite-wide
    // serialization. Verification runs preserve the normal local
    // worker count so PAN-2373 only changes retry/quarantine policy there.
    // Local development can use up to 4 workers.
    // Vitest 4 replaced the `forks: { minForks, maxForks }` shape with top-level
    // `maxWorkers`; the old shape is silently ignored and defaults to CPU count.
    maxWorkers: 4,
    // Retry once in CI, verification-gate, and flake-lane runs. Local dev stays
    // retry:0 so flakes remain visible during development. A retried-then-passed
    // test is still surfaced by vitest's default reporter.
    retry: retryEnabled ? 1 : 0,
    // PAN-3847 (FR-12): vitest refuses .only in every gate run — a focused test
    // must never shrink the suite silently.
    allowOnly: false,
    // Vitest 5 clears mock history before each test by default; our tests rely on the old behavior.
    clearMocks: false,
    // Persist transformed module cache across runs in node_modules/.vitest-cache: re-running a
    // subset (e.g. `npm test -- foo.test.ts`) skips re-transpilation of unchanged files.
    // Not on CI: each job starts empty, and a worker fails when the shared folder is removed
    // while it runs, as happened once there. Without it Vitest uses a private temporary folder.
    fsModuleCache: !isCI,
    include: defaultInclude,
    // Vitest 5 runs *.bench.ts in a project of its own, and only there a test may use `bench`.
    benchmark: { enabled: includeBenchmarks, include: ['tests/**/*.bench.ts', 'src/**/*.bench.ts'] },
    exclude: excludeQuarantined
      ? ['**/node_modules/**', '**/dist/**', 'src/dashboard/frontend/**', ...(includeSlow ? [] : ['**/*.slow.test.ts']), ...quarantined]
      : ['**/node_modules/**', '**/dist/**', 'src/dashboard/frontend/**', ...(includeSlow ? [] : ['**/*.slow.test.ts'])],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      include: ['src/**/*.ts'],
      exclude: [
        'src/dashboard/**',
        'src/index.ts',
        '**/*.d.ts',
      ],
    },
    globalSetup: ['tests/vitest-cpu-admission.ts', 'tests/global-setup.ts'],
    // PAN-7760: waits for the writes of a test before the test clears up.
    runner: './tests/setup/runner.ts',
    setupFiles: ['tests/setup/overdeck-home.ts', 'tests/setup/no-real-home-writes.ts', 'tests/setup/no-worker-signals.ts', 'tests/setup/no-live-dashboard.ts', 'tests/setup.ts'],
    // 5s is enough for unit/integration tests; tests that legitimately need
    // more time should opt in via `test('...', { timeout: 20_000 }, ...)`.
    // Pre-PAN-1062: 10s blanket timeout masked slow tests.
    // PAN-7760: on CI 20s, because its machine can be 4 to 6 times slower. The list of slow tests still measures against 5s.
    testTimeout: isCI ? CI_LIMIT_MS : LIMIT_MS,
    hookTimeout: isCI ? CI_LIMIT_MS : LIMIT_MS,
  },
});
