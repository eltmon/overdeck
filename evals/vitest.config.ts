import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export default defineConfig({
  resolve: {
    alias: {
      '@overdeck/contracts': path.resolve(repoRoot, 'packages/contracts/src/index.ts'),
    },
  },
  test: {
    // Vitest 5 clears mock history before each test by default; our tests rely on the old behavior.
    clearMocks: false,
    // On by default since Vitest 5; only the root config uses the cache.
    fsModuleCache: false,
    environment: 'node',
    globalSetup: [],
    setupFiles: [],
    // Live evals call a real model at effort 'high' (adaptive thinking / reasoning.effort);
    // Evalite's default 30s testTimeout is too short for that and times out mid-run.
    // E3 asks for a full xBRIEF at effort high; 10 minutes covers a 48K-token response.
    testTimeout: 600_000,
  },
});
