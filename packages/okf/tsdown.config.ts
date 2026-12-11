import { readFileSync } from 'node:fs';
import { defineConfig } from 'tsdown';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

export default defineConfig({
  entry: { cli: 'src/bin.ts' },
  format: 'esm',
  dts: false,
  clean: true,
  target: 'node22',
  outDir: 'dist',
  outExtensions: () => ({ js: '.js' }),
  define: { __OKF_VERSION__: JSON.stringify(version) },
  // D2: everything is bundled, so the published package needs no dependencies.
  // onlyBundle is an allowlist: the build fails if anything but yaml gets inlined.
  deps: { alwaysBundle: () => true, onlyBundle: ['yaml'] },
});
