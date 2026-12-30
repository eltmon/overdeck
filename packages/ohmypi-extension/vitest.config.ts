import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Vitest 5 clears mock history before each test by default; our tests rely on the old behavior.
    clearMocks: false,
    // On by default since Vitest 5; only the root config uses the cache.
    fsModuleCache: false,
    name: 'ohmypi-extension',
    include: ['src/**/__tests__/**/*.test.ts'],
    environment: 'node',
  },
})
