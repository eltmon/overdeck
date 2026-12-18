import { describe, expect, it } from 'vitest';

import { VENDOR_CODE_SPLITTING_GROUPS } from '../vite.config';

/** Mirrors Rolldown's group selection: highest priority first, test wins. */
function matchGroup(moduleId: string): string | null {
  const ordered = [...VENDOR_CODE_SPLITTING_GROUPS].sort((a, b) => b.priority - a.priority);
  for (const group of ordered) {
    if (group.test.test(moduleId)) return group.name;
  }
  return null;
}

describe('vite vendor code-splitting groups (PAN-6444 Decision 2)', () => {
  it.each([
    ['npm: react', '/repo/node_modules/react/index.js', 'vendor-react'],
    ['npm: react-dom', '/repo/node_modules/react-dom/client.js', 'vendor-react'],
    ['npm: scheduler', '/repo/node_modules/scheduler/index.js', 'vendor-react'],
    ['bun store: react', '/repo/node_modules/.bun/react@18.3.1/node_modules/react/index.js', 'vendor-react'],
    ['bun store: react-dom', '/repo/node_modules/.bun/react-dom@18.3.1/node_modules/react-dom/client.js', 'vendor-react'],
    ['windows: react', 'C:\\repo\\node_modules\\react\\index.js', 'vendor-react'],
    ['npm: @tanstack/react-query', '/repo/node_modules/@tanstack/react-query/build/lib/index.js', 'vendor-query'],
    ['npm: @tanstack/query-core', '/repo/node_modules/@tanstack/query-core/build/lib/index.js', 'vendor-query'],
    ['npm: zustand', '/repo/node_modules/zustand/index.js', 'vendor-query'],
    ['bun store: @tanstack/react-query', '/repo/node_modules/.bun/@tanstack+react-query@5.90.2/node_modules/@tanstack/react-query/build/lib/index.js', 'vendor-query'],
    ['bun store: zustand', '/repo/node_modules/.bun/zustand@5.0.3/node_modules/zustand/index.js', 'vendor-query'],
    ['windows: zustand', 'C:\\repo\\node_modules\\zustand\\index.js', 'vendor-query'],
    ['npm: framer-motion', '/repo/node_modules/framer-motion/dist/index.js', 'vendor-motion'],
    ['npm: motion-dom', '/repo/node_modules/motion-dom/dist/index.js', 'vendor-motion'],
    ['npm: motion-utils', '/repo/node_modules/motion-utils/dist/index.js', 'vendor-motion'],
    ['bun store: framer-motion', '/repo/node_modules/.bun/framer-motion@11.11.17/node_modules/framer-motion/dist/index.js', 'vendor-motion'],
    ['windows: framer-motion', 'C:\\repo\\node_modules\\framer-motion\\dist\\index.js', 'vendor-motion'],
  ])('%s is captured into %s', (_label, moduleId, expected) => {
    expect(matchGroup(moduleId)).toBe(expected);
  });

  it.each([
    ['monaco-editor', '/repo/node_modules/monaco-editor/esm/vs/editor/editor.api.js'],
    ['@excalidraw/excalidraw', '/repo/node_modules/@excalidraw/excalidraw/dist/index.js'],
    ['@pierre/diffs', '/repo/node_modules/@pierre/diffs/dist/index.js'],
    ['shiki', '/repo/node_modules/shiki/dist/index.mjs'],
    ['@shikijs/langs', '/repo/node_modules/@shikijs/langs/dist/index.mjs'],
    ['mermaid', '/repo/node_modules/mermaid/dist/mermaid.esm.mjs'],
    ['pdfjs-dist', '/repo/node_modules/pdfjs-dist/build/pdf.mjs'],
    ['@xterm/xterm', '/repo/node_modules/@xterm/xterm/lib/xterm.js'],
    ['chart.js', '/repo/node_modules/chart.js/dist/chart.js'],
    ['reactflow', '/repo/node_modules/reactflow/dist/esm/index.js'],
    ['react-markdown', '/repo/node_modules/react-markdown/lib/index.js'],
    ['react-rnd', '/repo/node_modules/react-rnd/lib/index.js'],
    ['@tanstack/react-virtual', '/repo/node_modules/@tanstack/react-virtual/dist/index.js'],
    ['effect', '/repo/node_modules/effect/dist/index.js'],
    ['an unknown package', '/repo/node_modules/some-unknown-package/index.js'],
    ['an app source file', '/repo/src/dashboard/frontend/src/App.tsx'],
  ])('%s matches no group', (_label, moduleId) => {
    expect(matchGroup(moduleId)).toBeNull();
  });
});
