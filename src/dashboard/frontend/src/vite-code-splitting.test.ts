import { describe, expect, it } from 'vitest';

import { BOOT_CODE_SPLITTING_GROUPS, makeCommandDeckGroups, VENDOR_CODE_SPLITTING_GROUPS } from '../vite.config';

interface Group { name: string; priority: number; test?: RegExp; tags?: readonly string[] }

/** Mirrors Rolldown's group selection: highest priority first; the module must have every tag, and `test` must match. */
function matchGroup(moduleId: string, tags: readonly string[] = []): string | null {
  const groups: Group[] = [...VENDOR_CODE_SPLITTING_GROUPS, ...BOOT_CODE_SPLITTING_GROUPS];
  for (const group of groups.sort((a, b) => b.priority - a.priority)) {
    if (group.tags?.some((tag) => !tags.includes(tag))) continue;
    if (!group.test || group.test.test(moduleId)) return group.name;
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

describe('the files of the first page (PAN-7369)', () => {
  it.each([
    ['a library', '/repo/node_modules/effect/dist/index.js', 'boot-vendor'],
    ['a library (windows)', 'C:\\repo\\node_modules\\effect\\dist\\index.js', 'boot-vendor'],
    ['a module of the app', '/repo/src/dashboard/frontend/src/App.tsx', 'boot-app'],
    ['React, which keeps its own file', '/repo/node_modules/react/index.js', 'vendor-react'],
  ])('%s that the entry imports goes to a boot file', (_label, moduleId, expected) => {
    expect(matchGroup(moduleId, ['$initial'])).toBe(expected);
  });

  describe('the Command Deck', () => {
    const imports: Record<string, string[]> = {
      '/deck': ['/tree', '/panel', '/form'],
      '/tree': ['/row', '/deck'], // a cycle
      '/panel': ['/chat', '/not-in-graph'],
      '/chat': ['/base'],
      '/form': ['/base'],
      '/row': [],
      '/base': [],
      '/settings': ['/form', '/settings-only'],
      '/phone': ['/chat'],
    };
    const asked: string[] = [];
    const graph = { getModuleInfo: (id: string) => { asked.push(id); return imports[id] ? { importedIds: imports[id] } : null; } };
    const groups = makeCommandDeckGroups({ deck: '/deck', settings: '/settings', phone: '/phone' });
    const groupOf = (id: string) => [...groups].sort((a, b) => b.priority - a.priority).map((group) => group.name(id, graph)).find((name) => name !== null) ?? null;

    it.each([
      ['/deck', 'command-deck'], ['/tree', 'command-deck'], ['/row', 'command-deck'], ['/panel', 'command-deck'],
      ['/form', 'command-deck-settings'], ['/chat', 'command-deck-phone'], ['/base', 'command-deck-settings-phone'],
      ['/settings', null], ['/settings-only', null], ['/phone', null], ['/elsewhere', null],
    ])('%s goes to %s', (id, expected) => {
      expect(groupOf(id)).toBe(expected);
    });

    it('never imports from a shared file into a less shared one, so Settings and the phone page load only their own', () => {
      const priority = new Map(groups.map((group) => [group.debugName, group.priority]));
      for (const [id, imported] of Object.entries(imports)) {
        const from = groupOf(id);
        if (!from) continue;
        for (const target of imported) {
          const to = groupOf(target);
          if (from.includes('settings')) expect(to, `${id} -> ${target}`).toContain('settings');
          if (from.includes('phone')) expect(to, `${id} -> ${target}`).toContain('phone');
          expect(priority.has(to!), target).toBe(true);
        }
      }
    });

    it('comes after the vendor and boot groups, and walks each page once', () => {
      const others = [...VENDOR_CODE_SPLITTING_GROUPS, ...BOOT_CODE_SPLITTING_GROUPS].map((group) => group.priority);
      expect(Math.max(...groups.map((group) => group.priority))).toBeLessThan(Math.min(...others));
      expect(asked.filter((id) => id === '/base')).toHaveLength(3);
    });
  });
});
