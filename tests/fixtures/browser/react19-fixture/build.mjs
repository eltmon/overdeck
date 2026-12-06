// PAN-6040 (WI-9, CP-3): bundles App.tsx with the dashboard's React 19 as a development
// build (NODE_ENV=development, JSX dev runtime) and answers a self-contained HTML page.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..', '..', '..');
const FRONTEND_MODULES = join(REPO_ROOT, 'src', 'dashboard', 'frontend', 'node_modules');

export async function buildReactFixtureHtml() {
  const { build } = await import('tsdown');
  const outDir = mkdtempSync(join(tmpdir(), 'react19-fixture-'));
  try {
    await build({
      config: false,
      cwd: REPO_ROOT,
      entry: [join(HERE, 'App.tsx')],
      format: 'iife',
      platform: 'browser',
      target: 'es2022',
      minify: false,
      dts: false,
      sourcemap: false,
      hash: false,
      clean: false,
      report: false,
      logLevel: 'error',
      outDir,
      outExtensions: () => ({ js: '.js' }),
      tsconfig: false,
      define: { 'process.env.NODE_ENV': '"development"' },
      alias: { react: join(FRONTEND_MODULES, 'react'), 'react-dom': join(FRONTEND_MODULES, 'react-dom') },
      deps: { alwaysBundle: [/.*/] },
      inputOptions: { transform: { jsx: { runtime: 'automatic', development: true } } },
    });
    const [bundle] = readdirSync(outDir).filter((name) => name.endsWith('.js'));
    const script = readFileSync(join(outDir, bundle), 'utf8').replace(/<\/script/gi, '<\\/script');
    return `<!doctype html><title>React 19 fixture</title><div id="root"></div><script>${script}</script>`;
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}
