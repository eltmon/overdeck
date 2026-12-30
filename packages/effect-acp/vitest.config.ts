import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Vitest 5 no longer finds the root config from this folder.
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  test: {
    name: 'effect-acp',
    // Vitest 5 clears mock history before each test by default; our tests rely on the old behavior.
    clearMocks: false,
    // On by default since Vitest 5; only the root config uses the cache.
    fsModuleCache: false,
    include: ['src/**/*.test.ts'],
  },
});
