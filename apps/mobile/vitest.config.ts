/** Unit tests of the phone app (PAN-4837 D-4): the build's resolve block, in happy-dom. */
import { defineConfig, mergeConfig } from 'vitest/config';

import viteConfig from './vite.config.ts';

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      // Vitest 5 clears mock history before each test by default; our tests rely on the old behavior.
      clearMocks: false,
      // On by default since Vitest 5; only the root config uses the cache.
      fsModuleCache: false,
      environment: 'happy-dom',
      setupFiles: ['./src/test-setup.ts'],
      include: ['src/**/__tests__/**/*.test.{ts,tsx}'],
      globals: false,
    },
  }),
);
