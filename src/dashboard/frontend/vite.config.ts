import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { defineConfig, type Plugin, type ViteDevServer } from 'vite';
import react from '@vitejs/plugin-react';
import { compressAssets } from './compressAssets';
import { reactCompilerOptions } from './reactCompiler';
import { resolveDevUiHost } from '../../lib/dev-ui-host';
import pdfjsPkg from 'pdfjs-dist/package.json' with { type: 'json' };
import overdeckPkg from '../../../package.json' with { type: 'json' };

// "In container" and "behind Traefik" are two different things and must NOT be
// conflated (PAN-1153). Traefik routinely fronts the dev server while Vite runs
// on the *host* — the most common dev setup. Detect a real container only via
// the signals Docker actually provides; never via TRAEFIK_ENABLED.
//
// Use 127.0.0.1 (not `localhost`) for the host default: the dashboard server
// binds 0.0.0.0:3011 (IPv4 only), but `localhost` resolves to ::1 (IPv6) first
// on this stack, so the proxy got ECONNREFUSED and 502'd. Pinning IPv4 keeps the
// dev proxy reliable. Override with VITE_PROXY_TARGET to point at another backend
// (e.g. a workspace's own port before merge).
//
// PAN-6231: `uiHost` is the address this dev server binds. It is loopback unless
// Traefik has to reach the server: inside a container, or on a host with Traefik
// enabled, where the overdeck-traefik container connects through the Docker host
// gateway. Set OVERDECK_DEV_UI_HOST to bind another address; it is used as given.
export function resolveProxy(
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (p: string) => boolean = existsSync,
) {
  const isContainerMode = env.CONTAINER_MODE === 'true' || fileExists('/.dockerenv');
  // The browser reaches Vite over TLS (wss) whenever Traefik fronts it — true
  // both inside the container and on a Traefik-enabled host. This drives the HMR
  // client transport only, NOT the proxy target.
  const behindTraefik = env.TRAEFIK_ENABLED === 'true' || isContainerMode;
  const apiTarget =
    env.VITE_PROXY_TARGET ?? (isContainerMode ? 'http://server:3011' : 'http://127.0.0.1:3011');
  return {
    isContainerMode,
    behindTraefik,
    apiTarget,
    wsTarget: apiTarget.replace(/^http/, 'ws'),
    uiHost: resolveDevUiHost(env, isContainerMode),
  };
}

const { behindTraefik, apiTarget, wsTarget, uiHost } = resolveProxy();

/**
 * PAN-6444 Decision 2: named chunks for pre-bundled, always-eager vendor
 * libraries, so a page needing only one group doesn't also fetch the others
 * as one undifferentiated "vendor" blob. A group's `test` matches a module
 * id, which Rolldown resolves for a dynamically imported module too — a
 * lazily loaded library must never be listed here, or it would ship eager
 * again despite the lazy-loading work elsewhere in this PR.
 */
export const VENDOR_CODE_SPLITTING_GROUPS = [
  { name: 'vendor-react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 30 },
  { name: 'vendor-query', test: /node_modules[\\/](@tanstack[\\/](react-query|query-core)|zustand)[\\/]/, priority: 20 },
  { name: 'vendor-motion', test: /node_modules[\\/](framer-motion|motion-dom|motion-utils)[\\/]/, priority: 10 },
];

interface ModuleGraph { getModuleInfo(id: string): { importedIds: readonly string[] } | null }

/** What each page needs besides the boot files: its own module and all that it imports statically. */
const PAGE_MODULES = {
  deck: 'src/components/CommandDeck/index.tsx',
  settings: 'src/components/Settings/SettingsPage.tsx',
  phone: 'src/components/mobile/MobileApp.tsx',
};

/**
 * PAN-7369: the Command Deck in at most four scripts instead of 80. Its modules
 * are split by which of the two other large pages import them as well, so that
 * Settings and the phone page load nothing they do not need. (Rolldown's own
 * `entriesAware` splits by every lazy entry: 22 scripts, and with merged ones
 * those two pages doubled.)
 *
 * The groups go from the most shared to the least. What a shared module imports is
 * shared too, so a group never pulls in a module that belongs to a later one.
 */
export function makeCommandDeckGroups(pages: Record<keyof typeof PAGE_MODULES, string> = PAGE_MODULES) {
  const closures = new Map<string, Set<string>>();
  const imports = (page: keyof typeof PAGE_MODULES, id: string, graph: ModuleGraph): boolean => {
    let closure = closures.get(page);
    if (!closure) {
      closure = new Set([path.resolve(import.meta.dirname, pages[page])]);
      // A Set also visits the entries that are added while it is walked.
      for (const member of closure) for (const imported of graph.getModuleInfo(member)?.importedIds ?? []) closure.add(imported);
      closures.set(page, closure);
    }
    return closure.has(id);
  };
  const group = (name: string, priority: number, alsoOn: ReadonlyArray<keyof typeof PAGE_MODULES>) => ({
    debugName: name,
    name: (id: string, graph: ModuleGraph) => (['deck' as const, ...alsoOn].every((page) => imports(page, id, graph)) ? name : null),
    priority,
  });
  return [
    group('command-deck-settings-phone', 3, ['settings', 'phone']),
    group('command-deck-settings', 2, ['settings']),
    group('command-deck-phone', 1, ['phone']),
    group('command-deck', 0, []),
  ];
}

/**
 * PAN-7369: everything `index.html` needs in two files, one with the libraries
 * (which a deploy rarely changes) and one with the app. `$initial` is Rolldown's
 * tag for a module that the entry imports statically, so a library that only a
 * lazy page uses cannot get in.
 */
export const BOOT_CODE_SPLITTING_GROUPS = [
  { name: 'boot-vendor', test: /node_modules[\\/]/, tags: ['$initial' as const], priority: 5 },
  { name: 'boot-app', tags: ['$initial' as const], priority: 4 },
];

const execFileAsync = promisify(execFile);

/**
 * PAN-5236: the commit `vite build` compiles into the bundle as
 * __OVERDECK_FRONTEND_BUILD_COMMIT__. `vite serve` gets null: `pan dev`
 * hot-rebuilds only the server, so a dev tab would always look stale.
 */
export async function resolveFrontendBuildCommit(
  command: 'build' | 'serve',
  readHead: () => Promise<string> = async () =>
    (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: fileURLToPath(new URL('../../..', import.meta.url)), encoding: 'utf8' })).stdout,
): Promise<string | null> {
  if (command !== 'build') return null;
  try {
    const commit = (await readHead()).trim();
    return commit.length > 0 ? commit : null;
  } catch {
    return null;
  }
}

// PAN-1670: `pan dev` hot-reload restarts only the API child (3011); Vite (3010)
// stays up, so the index.html boot watchdog never fires (no asset 404) and the
// browser is left reconnecting through a Vite /ws proxy wedged on the dead
// upstream. The dev supervisor touches PAN_DEV_RELOAD_SIGNAL once the API child
// is healthy again; this plugin watches that file and pushes a full browser
// reload, which re-runs boot against the healthy stack and re-establishes the
// proxied WS — turning a frozen tab back into a brief "Reconnecting…" blip.
function panDevFullReloadOnSignal(): Plugin {
  const signalPath = process.env.PAN_DEV_RELOAD_SIGNAL;
  return {
    name: 'pan-dev-full-reload-on-signal',
    apply: 'serve',
    configureServer(server: ViteDevServer) {
      if (!signalPath) return;
      server.watcher.add(signalPath);
      const trigger = (file: string) => {
        if (file !== signalPath) return;
        server.ws.send({ type: 'full-reload', path: '*' });
        server.config.logger.info('[pan dev] API hot-reloaded → triggering full browser reload (PAN-1670)');
      };
      server.watcher.on('add', trigger);
      server.watcher.on('change', trigger);
    },
  };
}

// PAN-5188: the PDF viewer globs pdf.js fonts, cmaps and wasm through this
// alias. bun links packages from a store under the repo root, so a path
// relative to node_modules would match nothing; the alias is the real folder.
const pdfjsAssetsAlias = {
  find: 'pdfjs-dist-assets',
  replacement: path.dirname(realpathSync(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'))),
};

// PAN-4560: `vite build --mode profile` aliases react-dom to its profiling
// build, so React records per-fiber render timings in production mode. The
// output goes to the gitignored .tmp/dashboard-profile; it must never
// overwrite the normal dist/dashboard/public.
const profileOverrides = {
  resolve: {
    alias: [{ find: /^react-dom$/, replacement: 'react-dom/profiling' }, pdfjsAssetsAlias],
  },
  build: {
    outDir: '../../../.tmp/dashboard-profile',
    emptyOutDir: true,
    minify: false,
    sourcemap: false,
  },
} as const;

export default defineConfig(async ({ command, mode }) => ({
  plugins: [react({ compiler: reactCompilerOptions }), panDevFullReloadOnSignal(), ...(mode === 'profile' ? [] : [compressAssets()])],
  define: {
    __OVERDECK_FRONTEND_BUILD_COMMIT__: JSON.stringify(await resolveFrontendBuildCommit(command)),
    // PAN-7787: Overdeck's version, for build and serve. It is the root package.json's;
    // the frontend's own says 0.1.0.
    __OVERDECK_FRONTEND_VERSION__: JSON.stringify(overdeckPkg.version),
  },
  resolve: {
    alias: [pdfjsAssetsAlias],
  },
  server: {
    port: 3010,
    host: uiHost,
    hmr: behindTraefik ? {
      // For proxied setups (Traefik), use client's host for WebSocket
      clientPort: 443,
      protocol: 'wss',
    } : undefined,
    // PAN-6231: `xfwd` appends the address of the client this server accepted to
    // X-Forwarded-For, so the API can tell a browser on this machine from a
    // client on another one.
    proxy: {
      '/api': {
        target: apiTarget,
        changeOrigin: true,
        xfwd: true,
      },
      '/ws': {
        target: wsTarget,
        ws: true,
        xfwd: true,
      },
    },
  },
  build: {
    outDir: '../../../dist/dashboard/public',
    emptyOutDir: true,
    sourcemap: 'hidden',
    rolldownOptions: {
      output: {
        // PDF.js resolves its decoder modules relative to wasmUrl, so its wasm
        // assets keep stable names in one folder (t3code vite.config.ts, PAN-5188).
        assetFileNames: (asset) =>
          asset.originalFileNames.some((p) => /[/\\]pdfjs-dist[/\\]wasm[/\\]/.test(p))
            ? `assets/pdfjs-${pdfjsPkg.version}/[name][extname]`
            : 'assets/[name]-[hash][extname]',
        codeSplitting: {
          groups: [
            ...VENDOR_CODE_SPLITTING_GROUPS,
            ...BOOT_CODE_SPLITTING_GROUPS,
            ...makeCommandDeckGroups(),
          ],
        },
      },
    },
  },
  // Workers build as ES modules so they can code-split dynamic imports (sql.js, tiff; PAN-5188 D-8).
  worker: { format: 'es' },
  ...(mode === 'profile' ? profileOverrides : {}),
}));
