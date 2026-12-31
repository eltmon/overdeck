import { existsSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { defineConfig } from 'vitest/config';
import path from 'path';
import { fileURLToPath } from 'url';
import { reactCompilerOptions } from './reactCompiler';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const packageResolutionRoots = [
  __dirname,
  path.resolve(__dirname, '../../..'),
  path.resolve(__dirname, '../../../node_modules/.bun/node_modules'),
  path.resolve(__dirname, '../../../../..'),
  path.resolve(__dirname, '../../../../../node_modules/.bun/node_modules'),
];

function resolvePackage(specifier: string): string {
  return require.resolve(specifier, { paths: packageResolutionRoots });
}

function resolvePackageDir(specifier: string): string {
  if (specifier === '@overdeck/contracts') {
    return path.resolve(__dirname, '../../../packages/contracts');
  }
  if (specifier === '@overdeck/timelapse') {
    return path.resolve(__dirname, '../../../packages/timelapse');
  }
  try {
    return path.dirname(resolvePackage(`${specifier}/package.json`));
  } catch {
    try {
      const entryPath = resolvePackage(specifier);
      const nodeModulesPart = `/node_modules/${specifier}/`;
      const index = entryPath.lastIndexOf(nodeModulesPart);
      if (index !== -1) return entryPath.slice(0, index + nodeModulesPart.length - 1);
    } catch {
      // Fall through to filesystem probing below.
    }
    for (const root of packageResolutionRoots) {
      const packagePath = path.join(root, ...specifier.split('/'));
      if (existsSync(packagePath)) return packagePath;
    }
    throw new Error(`Unable to resolve package root for ${specifier}`);
  }
}

function resolvePackageStoreRoot(): string {
  for (const root of packageResolutionRoots) {
    try {
      require.resolve('react/package.json', { paths: [root] });
      return root;
    } catch {
      // Try the next candidate.
    }
  }
  throw new Error('Unable to resolve frontend package store root');
}

function ensureFrontendNodeModules(): void {
  const nodeModulesPath = path.join(__dirname, 'node_modules');
  if (!existsSync(nodeModulesPath)) {
    symlinkSync(resolvePackageStoreRoot(), nodeModulesPath, 'dir');
    return;
  }

  const packageJson = JSON.parse(readFileSync(path.join(__dirname, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const dependencies = Object.keys({
    ...packageJson.dependencies,
    ...packageJson.devDependencies,
  });
  for (const dependency of dependencies) {
    const packagePath = path.join(nodeModulesPath, ...dependency.split('/'));
    if (existsSync(packagePath)) continue;
    if (dependency.startsWith('@')) {
      mkdirSync(path.join(nodeModulesPath, dependency.split('/')[0]), { recursive: true });
    }
    symlinkSync(resolvePackageDir(dependency), packagePath, 'dir');
  }
}

ensureFrontendNodeModules();
// Load the plugin natively, not through `--configLoader runner`: with the React
// Compiler on, its `config` hook lazily imports `oxc-transform-react`, and the
// runner that evaluated this file has closed by then (PAN-4561). Node 22
// `require()` of this ESM package returns its `module.exports` export, the plugin.
const react = require(resolvePackage('@vitejs/plugin-react')) as typeof import('@vitejs/plugin-react').default;

export default defineConfig({
  plugins: [react({ compiler: reactCompilerOptions })],
  cacheDir: '../../../.cache/vitest-frontend',
  server: { watch: null },
  test: {
    // Vitest 5 clears mock history before each test by default; our tests rely on the old behavior.
    clearMocks: false,
    // On by default since Vitest 5; only the root config uses the cache.
    fsModuleCache: false,
    globals: true,
    environment: 'happy-dom',
    pool: 'threads',
    // Without an explicit cap, the threads pool defaults to CPU count (~24 on
    // the dev box). Several agents run this suite concurrently during
    // verification, so unbounded threads multiply into a machine-wide CPU
    // storm. Mirror the root vitest.config.ts cap.
    maxWorkers: process.env.CI ? 2 : 4,
    // PAN-3847 (FR-12): vitest refuses .only in every gate run.
    allowOnly: false,
    globalSetup: [path.resolve(__dirname, '../../../tests/vitest-cpu-admission.ts')],
    // canvas-setup.ts must load first — it stubs canvas before test-setup.ts
    // imports @xterm/xterm (which probes canvas on import). See PAN-1989.
    setupFiles: [
      path.resolve(__dirname, './src/canvas-setup.ts'),
      path.resolve(__dirname, './src/test-setup.ts'),
    ],
    include: [
      path.resolve(__dirname, 'src/**/__tests__/**/*.test.{ts,tsx}'),
      path.resolve(__dirname, 'src/**/*.{test,spec}.{ts,tsx}'),
    ],
    exclude: ['**/node_modules/**', '**/dist/**', '**/tests/**'],
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      '@overdeck/contracts': path.resolve(__dirname, '../../../packages/contracts/src/index.ts'),
      '@overdeck/timelapse': path.resolve(__dirname, '../../../packages/timelapse/src/core/index.ts'),
    },
  },
});
