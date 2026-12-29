/**
 * Web build of the phone app (PAN-4837 WI-1, D-1). The app imports dashboard frontend source by
 * relative path, so React and React Query are deduped to one copy. `@overdeck/contracts` maps to
 * its source because the package exports only `dist/`. The channel needs browser stand-ins for
 * Node built-ins: `events` → `bare-events` and `sodium-native` → `sodium-javascript`, resolved
 * from `packages/anywhere-channel` because bun's isolated layout hides them from other packages
 * (see `packages/anywhere-channel/cp1/vite.config.ts`). `@overdeck/timelapse` maps to its browser
 * core source for the same reason (PAN-6709). The frontend's `public/` is shared so the
 * stylesheet's `/fonts/*.woff2` URLs resolve inside the WebView. The React Compiler runs with the
 * dashboard's shared options (`src/dashboard/frontend/reactCompiler.ts`, PAN-4561), so the phone app
 * ships, and its Vitest suite tests, the same compiled components.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

import { reactCompilerOptions } from '../../src/dashboard/frontend/reactCompiler';
import { launchArtHtml } from './src/shell/launchArt';

const here = path.dirname(fileURLToPath(import.meta.url));
const channelRequire = createRequire(path.resolve(here, '../../packages/anywhere-channel/package.json'));

/** PAN-7943: the launch picture is in the page itself, so the WebView's first paint already shows it. */
const launchArtPlugin = {
  name: 'overdeck-launch-art',
  transformIndexHtml(html: string) {
    const { style, art } = launchArtHtml();
    return html.replace('<!-- launch-art-style -->', `<style>${style}</style>`).replace('<!-- launch-art -->', art);
  },
};

export default defineConfig({
  root: here,
  publicDir: path.resolve(here, '../../src/dashboard/frontend/public'),
  plugins: [react({ compiler: reactCompilerOptions }), launchArtPlugin],
  resolve: {
    dedupe: ['react', 'react-dom', '@tanstack/react-query'],
    alias: [
      { find: /^@overdeck\/contracts$/, replacement: path.resolve(here, '../../packages/contracts/src/index.ts') },
      // PAN-6709 D15: the timelapse player from source; CI never builds packages/timelapse/dist for the phone.
      { find: /^@overdeck\/timelapse$/, replacement: path.resolve(here, '../../packages/timelapse/src/core/index.ts') },
      { find: /^events$/, replacement: channelRequire.resolve('bare-events') },
      { find: /^sodium-native$/, replacement: channelRequire.resolve('sodium-javascript') },
    ],
  },
  build: { outDir: 'dist', emptyOutDir: true, target: 'es2020', sourcemap: 'hidden' },
});
