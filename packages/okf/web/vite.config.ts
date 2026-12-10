/**
 * Web build of the standalone wiki viewer page (PAN-6403 D3), the pattern of
 * apps/mobile/vite.config.ts: the page imports dashboard frontend source by
 * relative path, so React and React Query are deduped to one copy, and
 * `@overdeck/contracts` maps to its source. Output: dist/okf-viewer at the
 * repo root, which `pan knowledge open --native` serves and the package's
 * publish build copies to packages/okf/web-dist.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

import { reactCompilerOptions } from '../../../src/dashboard/frontend/reactCompiler';

const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: here,
  // The stylesheet loads /fonts/*.woff2 from the frontend's public folder.
  publicDir: path.resolve(here, '../../../src/dashboard/frontend/public'),
  plugins: [react({ compiler: reactCompilerOptions })],
  define: { __OVERDECK_FRONTEND_BUILD_COMMIT__: JSON.stringify('okf-viewer') },
  resolve: {
    dedupe: ['react', 'react-dom', '@tanstack/react-query'],
    alias: [{ find: /^@overdeck\/contracts$/, replacement: path.resolve(here, '../../contracts/src/index.ts') }],
  },
  build: { outDir: path.resolve(here, '../../../dist/okf-viewer'), emptyOutDir: true, sourcemap: false },
});
