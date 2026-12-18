import { defineConfig } from 'tsdown';

// Three outputs: the ESM browser core, the classic-script IIFE bundle that sets
// globalThis.OverdeckTimelapse (used by the report and the standalone page), and
// the Node data builder. tsdown cleans dist/ once before all three builds run.
// File names are explicit so they match package.json "exports": tsdown would
// otherwise name the browser ESM build index.js and append ".iife" to the IIFE
// name, so the IIFE entry sets entryFileNames through outputOptions.
const esm = () => ({ js: '.mjs', dts: '.d.mts' });

export default defineConfig([
  {
    entry: { index: 'src/core/index.ts' },
    format: 'esm',
    platform: 'browser',
    dts: true,
    outDir: 'dist',
    outExtensions: esm,
    clean: true,
  },
  {
    entry: { 'timelapse.global': 'src/core/index.ts' },
    format: 'iife',
    globalName: 'OverdeckTimelapse',
    platform: 'browser',
    minify: true,
    outDir: 'dist',
    outputOptions: { entryFileNames: '[name].js' },
    clean: false,
  },
  {
    entry: { node: 'src/node/index.ts' },
    format: 'esm',
    platform: 'node',
    target: 'node22',
    dts: true,
    outDir: 'dist',
    outExtensions: esm,
    clean: false,
  },
]);
