import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { defineConfig } from 'tsdown';
import { removeOldOutput } from '../../../scripts/old-server-output.mjs';

const execFileAsync = promisify(execFile);

function configYamlSingleChunkAssertion() {
  return {
    name: 'config-yaml-single-chunk-assertion',
    writeBundle(
      _outputOptions: unknown,
      bundle: Record<string, { type: string; fileName: string; modules?: Record<string, unknown> }>,
    ) {
      const chunks = Object.values(bundle).filter((output) => {
        if (output.type !== 'chunk' || !output.modules) return false;
        return Object.keys(output.modules).some((moduleId) => {
          const normalized = moduleId.replaceAll('\\', '/');
          return normalized.endsWith('/src/lib/config-yaml.ts');
        });
      });

      if (chunks.length !== 1) {
        const chunkList = chunks.map((chunk) => chunk.fileName).join(', ') || '(none)';
        throw new Error(
          `Expected src/lib/config-yaml.ts in exactly one dashboard chunk, found ${chunks.length}: ${chunkList}`,
        );
      }
    },
  };
}

function cliEntrypointExclusionAssertion() {
  return {
    name: 'cli-entrypoint-exclusion-assertion',
    writeBundle(
      _outputOptions: unknown,
      bundle: Record<string, { type: string; modules?: Record<string, unknown> }>,
    ) {
      const cliModules = Object.values(bundle)
        .filter(output => output.type === 'chunk' && output.modules)
        .flatMap(output => Object.keys(output.modules ?? {}))
        .filter(moduleId => moduleId.replaceAll('\\', '/').endsWith('/src/cli/index.ts'));

      if (cliModules.length > 0) {
        throw new Error(
          `Dashboard bundle must not import src/cli/index.ts; found ${cliModules.join(', ')}`,
        );
      }
    },
  };
}

// PAN-3917: the deacon child (`deacon-main.ts`) forks Cloister's patrol code
// into its own bundle so the heavy patrol-only modules never land in the
// main `server.js` chunk. `deacon.ts` (the old monolithic patrol runner) was
// replaced by `deacon-lite.ts`, but `deacon-lite.ts` and `hygiene-scheduler.ts`
// are imported by both `main.ts` and `deacon-main.ts` through the shared
// Cloister service, so they legitimately land in shared chunks rather than a
// deacon-exclusive one — there is nothing left to assert isolation for.
// The original subject of this assertion, the Deacon strike-landing patrol,
// was deleted (PAN-3973: strikes now open a PR the operator merges). If a
// future patrol module is deliberately forked into deacon-only code again,
// add an assertion for that module here.
function deaconEntryChunkAssertion() {
  return {
    name: 'deacon-entry-chunk-assertion',
    writeBundle(
      _outputOptions: unknown,
      bundle: Record<string, { type: string; fileName: string; modules?: Record<string, unknown> }>,
    ) {
      const deaconEntryChunks = Object.values(bundle).filter(
        (output) => output.type === 'chunk' && (output.fileName === 'deacon.js' || output.fileName?.startsWith('deacon-')),
      );

      if (deaconEntryChunks.length === 0) {
        throw new Error('Expected the deacon-main.ts entry to produce a deacon.js (or deacon-*) chunk; found none.');
      }
    },
  };
}

// PAN-5183 D-5 / NFR-A2: @parcel/watcher froze the dashboard when it shared a
// process with child-process spawning (SIGCHLD, PAN-4193). The explorer runs
// it only in the forked explorer-watch-child.js; this fails the build if any
// other chunk imports it, or if the child entry is missing.
const WATCH_CHILD_CHUNK = 'explorer-watch-child.js';

function parcelWatcherIsolationAssertion() {
  return {
    name: 'parcel-watcher-isolation-assertion',
    writeBundle(
      _outputOptions: unknown,
      bundle: Record<string, { type: string; fileName: string; imports?: string[]; dynamicImports?: string[] }>,
    ) {
      const chunks = Object.values(bundle).filter((output) => output.type === 'chunk');
      if (!chunks.some((chunk) => chunk.fileName === WATCH_CHILD_CHUNK)) {
        throw new Error(`Expected the explorer watcher entry to produce ${WATCH_CHILD_CHUNK}; found none.`);
      }
      for (const chunk of chunks) {
        const imported = [...(chunk.imports ?? []), ...(chunk.dynamicImports ?? [])].includes('@parcel/watcher');
        if (imported && chunk.fileName !== WATCH_CHILD_CHUNK) {
          throw new Error(
            `Only ${WATCH_CHILD_CHUNK} may import @parcel/watcher (PAN-5183 D-5); found it in ${chunk.fileName}`,
          );
        }
      }
    },
  };
}

function oldOutputRemoval(folder: string) {
  return {
    name: 'old-output-removal',
    writeBundle(_outputOptions: unknown, bundle: Record<string, { type: string; fileName: string; isEntry?: boolean }>) {
      const files = Object.values(bundle);
      removeOldOutput(folder, new Set(files.map((file) => file.fileName)), files.filter((file) => file.isEntry).map((file) => file.fileName));
    },
  };
}

export default defineConfig(async () => {
  const repoRoot = resolve(import.meta.dirname, '../../..');
  const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  const buildCommit = stdout.trim();
  const { stdout: statusOutput } = await execFileAsync('git', ['status', '--porcelain'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  const buildDirty = statusOutput.trim().length > 0;
  const { stdout: branchOutput } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  const branch = branchOutput.trim();
  const buildBranch = branch === 'HEAD' ? null : branch;
  const builtAt = new Date().toISOString();

  return {
    entry: {
      server: 'main.ts',
      deacon: 'deacon-main.ts',
      'dashboard-db-worker': 'services/dashboard-db-worker.ts',
      // PAN-5185: the explorer's @parcel/watcher runs only in this forked child (D-5).
      'explorer-watch-child': 'services/explorer/watch-child.ts',
      'checkpoint-worker': '../../lib/memory/checkpoint-worker.ts',
      'memory-fts-worker': '../../lib/memory/fts-worker.ts',
    },
    outDir: '../../../dist/dashboard',
    format: 'esm',
    platform: 'node',
    shims: true,
    define: {
      __OVERDECK_BUILD_COMMIT__: JSON.stringify(buildCommit),
      __OVERDECK_BUILD_TIME__: JSON.stringify(builtAt),
      __OVERDECK_BUILD_DIRTY__: JSON.stringify(buildDirty),
      __OVERDECK_BUILD_BRANCH__: JSON.stringify(buildBranch),
    },
    clean: false,
    sourcemap: true,
    outExtensions: () => ({ js: '.js' }),
    alias: {
      '@overdeck/contracts': resolve(import.meta.dirname, '../../../packages/contracts/src/index.ts'),
    },
    outputOptions: {
      codeSplitting: {
        groups: [
          {
            name: 'config-yaml',
            test: (moduleId: string) => moduleId.replaceAll('\\', '/').endsWith('/src/lib/config-yaml.ts'),
            priority: 10,
          },
        ],
      },
    },
    plugins: [
      cliEntrypointExclusionAssertion(),
      configYamlSingleChunkAssertion(),
      deaconEntryChunkAssertion(),
      parcelWatcherIsolationAssertion(),
      oldOutputRemoval(resolve(repoRoot, 'dist/dashboard')),
    ],
    deps: {
      alwaysBundle: [/^@overdeck\//, 'es-module-lexer'],
      neverBundle: [
        '@lydell/node-pty',
        '@parcel/watcher',
        'ssh2',
        // PAN-4645 (D-4645-2): the Noise stack resolves `sodium-native` prebuilds via
        // `require-addon`; bundling any of the four breaks that lookup. The pattern
        // also keeps subpaths such as `noise-handshake/dh` (PAN-4837) external.
        /^noise-handshake(\/.*)?$/,
        '@hyperswarm/secret-stream',
        'sodium-universal',
        'sodium-native',
        // PAN-1645: playwright is loaded only via a runtime `await import('playwright-core')`
        // (artifact thumbnails). Bundling it pulls in playwright-core's prebundled
        // coreBundle.js, which has an internal `require("chromium-bidi/...")` for a
        // package playwright does not ship — emitting UNRESOLVED_IMPORT warnings that
        // the workspace docker `init` guard turns into exit 1 (forcing --host).
        // Externalizing it keeps it resolved from node_modules at runtime and drops
        // a 5.6 MB browser chunk from the server bundle.
        'playwright',
        'playwright-core',
        /^chromium-bidi/,
        // PAN-2354: web-push (VAPID + RFC 8291) is CommonJS; keep it external so it
        // resolves from the root node_modules at runtime.
        'web-push',
        // PAN-7803: @grpc/grpc-js (Google voice, loaded when it is used) is CommonJS and
        // reads its .proto files beside itself; keep it resolved from node_modules at runtime.
        '@grpc/grpc-js',
        /^bun:/,
        /^@effect\/platform-bun/,
        // PAN-4644: jsonc-parser's package.json has no "exports" map, so Node
        // resolves it via "main" (the UMD/CJS build) at runtime. That build
        // does internal `require('./impl/format')` calls relative to its own
        // file. Bundling inlines that UMD source into a shared
        // rolldown-runtime chunk, so the relative require resolves against
        // dist/dashboard/ instead of node_modules/jsonc-parser/lib/umd/ and
        // fails with MODULE_NOT_FOUND. Externalizing keeps it resolved from
        // node_modules at runtime, where its sibling files are intact.
        'jsonc-parser',
      ],
    },
  };
});
