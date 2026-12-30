import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { defineConfig } from 'tsdown';
import { BUILT_IN, CLI_ENTRIES } from './scripts/bundled-packages.mjs';

const buildCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
  cwd: import.meta.dirname,
  encoding: 'utf8',
}).trim();
const builtAt = new Date().toISOString();

/**
 * Packages that cost every CLI start much time from node_modules (PAN-7191).
 * `drizzle-orm` has a 179 KB package.json, and Node parses its `exports` map again
 * for each of the 112 files it loads; the other two load 80 files each. Bundled,
 * `pan task` starts in half the time. They stay in `dependencies`: the dashboard
 * server loads them from node_modules, and the type declarations refer to them.
 */
const SLOW_TO_LOAD = ['drizzle-orm', '@anthropic-ai/sdk', 'yaml'];
const isSlowToLoad = (id: string) => SLOW_TO_LOAD.some((name) => id === name || id.startsWith(`${name}/`));

/** The declaration build runs out of memory when it takes in the types of a large package. */
const isDeclaration = (importer: string | undefined) => /\.d\.[cm]?ts$/.test(importer ?? '');
// PAN-4645 (D-4645-2): the Noise stack resolves `sodium-native` prebuilds via
// `require-addon`; bundling any of the four breaks that lookup.
const NEVER_BUNDLE = /^(@lydell\/node-pty|noise-handshake(\/.*)?|@hyperswarm\/secret-stream|sodium-universal|sodium-native)$/;

export default defineConfig({
  entry: CLI_ENTRIES,
  format: 'esm',
  dts: true,
  clean: true,
  sourcemap: true,
  // A new name for new content, never for the same module list: a running process must not load half of a newer build.
  hash: 'content',
  target: 'node18',
  shims: true,
  define: {
    __OVERDECK_BUILD_COMMIT__: JSON.stringify(buildCommit),
    __OVERDECK_BUILD_TIME__: JSON.stringify(builtAt),
  },
  outExtensions: () => ({ js: '.js', dts: '.d.ts' }),
  alias: {
    // PAN-6443: the specific subpath must come before the bare package alias,
    // or it resolves to packages/contracts/src/index.ts/telemetry-cli-verbs.
    '@overdeck/contracts/telemetry-cli-verbs': resolve(import.meta.dirname, 'packages/contracts/src/telemetry-cli-verbs.ts'),
    '@overdeck/contracts': resolve(import.meta.dirname, 'packages/contracts/src/index.ts'),
  },
  deps: {
    // PAN-3209 follow-up: effect-acp is a private, unpublished workspace package
    // (packages/effect-acp, "private": true). Left external, dist/acp-host.js
    // imported a package no consumer can install, and its `workspace:*` entry in
    // `dependencies` made `npm install @overdeck/core` fail outright. Bundle it
    // like @overdeck/*; it stays a devDependency build input.
    // The boot preflight that detects an incomplete node_modules (PAN-4541)
    // must not itself need node_modules, so its lexer is bundled too.
    alwaysBundle: (id, importer) => id.startsWith('@overdeck/') || id === 'effect-acp' || id.startsWith('effect-acp/')
      || id === 'es-module-lexer'
      || ((isSlowToLoad(id) || BUILT_IN.test(id)) && !isDeclaration(importer)),
    // A built-in package is no `dependency`, so the declaration build would take in its types (PAN-7824).
    neverBundle: (id, importer) => NEVER_BUNDLE.test(id) || (BUILT_IN.test(id) && isDeclaration(importer)),
  },
  outDir: 'dist',
});
