import { resolve } from 'node:path';
import { defineConfig, type UserConfig } from 'tsdown';

const shared: UserConfig = {
  platform: 'node',
  shims: true,
  // PAN-6079: build output, never committed. Every writer of ~/.overdeck/bin/
  // copies the bundles from <packageRoot>/dist/hooks/ (BUILT_HOOKS_DIR).
  outDir: resolve(import.meta.dirname, '../../dist/hooks'),
  dts: false,
  clean: false,
  // Bundle all dependencies inline — this script runs standalone at ~/.overdeck/bin/
  // with no node_modules, so imports like 'yaml' must be embedded.
  deps: { alwaysBundle: [/.*/] },
  // PAN-5879: resolve the workspace contracts package from source, like the root
  // build does. Without this the bundle depends on packages/contracts/dist being
  // built first; when it is missing, tsdown leaves a bare `@overdeck/contracts`
  // import in the output, which cannot resolve at ~/.overdeck/bin/.
  alias: {
    '@overdeck/contracts': resolve(import.meta.dirname, '../../packages/contracts/src/index.ts'),
  },
};

export default defineConfig([
  {
    ...shared,
    entry: ['record-cost-event.ts', 'gh-issue-trailer-hook.ts', 'semgrep-edit-hook.ts'],
    format: 'esm',
    outExtensions: () => ({ js: '.js' }),
  },
  // PAN-8130: the hook program starts twice for every tool call and the status line with every update,
  // and an ES module starts 3 to 6 ms later. One build each: entries of one build share code in a third file.
  ...['overdeck-hook.ts', 'statusline.ts'].map((entry): UserConfig => ({
    ...shared,
    entry: [entry],
    format: 'cjs',
    outExtensions: () => ({ js: '.cjs' }),
  })),
]);
