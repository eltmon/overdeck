/**
 * The dashboard's Tailwind config for the tests/e2e Vite harnesses, with absolute content globs
 * (PAN-6532, as in apps/mobile and packages/okf/web). The frontend's own globs are relative to
 * the process cwd. Vitest runs from the repo root, so they matched all of <repo>/src, including
 * src/dashboard/frontend/node_modules, and the first page load took minutes.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import frontendConfig from '../../../src/dashboard/frontend/tailwind.config.js';

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../src/dashboard/frontend');

/** @type {import('tailwindcss').Config} */
export default {
  ...frontendConfig,
  content: [
    path.join(frontendRoot, 'index.html'),
    path.join(frontendRoot, 'src/**/*.{js,ts,jsx,tsx}'),
  ],
};
