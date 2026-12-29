import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { projectPathRef, throwOnRead } = vi.hoisted(() => ({
  projectPathRef: { current: '' },
  throwOnRead: { current: false },
}));
vi.mock('../../../../../src/lib/projects.js', () => ({
  findProjectByPath: () => ({ name: 'P', path: projectPathRef.current }),
  resolveInfraRepo: (_project: unknown, root: string) => ({ repoPath: root, recordsPath: '.pan' }),
}));
vi.mock('../../../../../src/lib/memory/facts/store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../src/lib/memory/facts/store.js')>();
  return {
    ...actual,
    readMemoryFactsSync: (dir: string, scope: 'project' | 'user' | 'machine') => {
      if (throwOnRead.current) throw new Error('boom');
      return actual.readMemoryFactsSync(dir, scope);
    },
  };
});

const { checkThrows, childProcess } = vi.hoisted(() => ({ checkThrows: { current: false }, childProcess: { started: 0 } }));
vi.mock('../../../../../src/lib/memory/facts/citation-check.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../src/lib/memory/facts/citation-check.js')>();
  return {
    ...actual,
    factsToRecheck: (...args: Parameters<typeof actual.factsToRecheck>) => {
      if (checkThrows.current) throw new Error('check failed');
      return actual.factsToRecheck(...args);
    },
  };
});
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const counted = Object.fromEntries(Object.entries(actual).map(([name, value]) => [
    name,
    typeof value === 'function' && /^(?:exec|spawn|fork)/.test(name)
      ? (...args: unknown[]) => { childProcess.started += 1; return (value as (...rest: unknown[]) => unknown)(...args); }
      : value,
  ]));
  return { ...counted, default: counted };
});

import type { MemoryFact } from '../../../../../src/lib/memory/facts/store.js';
import { fingerprintLines } from '../../../../../src/lib/memory/facts/citations.js';
import {
  MACHINE_MEMORY_CHAR_BUDGET,
  OPERATOR_MEMORY_CHAR_BUDGET,
  PROJECT_MEMORY_CHAR_BUDGET,
  renderManagedMemorySections,
  renderMemoryIndexSection,
} from '../../../../../src/lib/memory/facts/render.js';

function fact(overrides: Partial<MemoryFact> & { id: string }): MemoryFact {
  return {
    scope: 'project',
    type: 'feedback',
    title: overrides.id,
    description: `${overrides.id} description.`,
    tags: [],
    created: null,
    updated: null,
    source: null,
    status: 'active',
    supersedes: [],
    supersededBy: null,
    review: [],
    extra: {},
    body: '',
    always: false,
    file: `/tmp/${overrides.id}.md`,
    ...overrides,
  };
}

describe('renderMemoryIndexSection', () => {
  it('renders the exact D7 header and one line per active fact', () => {
    const facts = [
      fact({ id: 'be-decisive', type: 'feedback', description: 'Make routine reversible calls yourself; ask only for irreversible or operator-owned ones.' }),
    ];
    const section = renderMemoryIndexSection({ scope: 'project', dir: '/repo/.overdeck/memory', facts, budget: PROJECT_MEMORY_CHAR_BUDGET });
    expect(section).toBe(
      [
        '## Project memory',
        '',
        'Source: /repo/.overdeck/memory (1 active facts, curated and committed with this repository)',
        'One line per fact. Open the fact (`pan memory show <id>`) before relying on its details.',
        'Record a new durable fact with `pan memory add`; never write harness-native memory.',
        '',
        '- feedback/be-decisive: Make routine reversible calls yourself; ask only for irreversible or operator-owned ones.',
      ].join('\n'),
    );
  });

  it('orders feedback, project, reference, then updated desc, then id', () => {
    const facts = [
      fact({ id: 'ref-a', type: 'reference', updated: '2026-01-01' }),
      fact({ id: 'proj-a', type: 'project', updated: '2026-01-01' }),
      fact({ id: 'fb-old', type: 'feedback', updated: '2026-01-01' }),
      fact({ id: 'fb-new', type: 'feedback', updated: '2026-06-01' }),
      fact({ id: 'fb-none', type: 'feedback', updated: null }),
      fact({ id: 'fb-aaa', type: 'feedback', updated: '2026-01-01' }),
    ];
    const section = renderMemoryIndexSection({ scope: 'project', dir: '/repo/.overdeck/memory', facts, budget: PROJECT_MEMORY_CHAR_BUDGET });
    const ids = section
      .split('\n')
      .filter((line) => line.startsWith('- '))
      .map((line) => line.match(/\/([a-z0-9-]+):/)?.[1]);
    expect(ids).toEqual(['fb-new', 'fb-aaa', 'fb-old', 'fb-none', 'proj-a', 'ref-a']);
  });

  it('lists always facts before other facts regardless of type', () => {
    const facts = [
      fact({ id: 'fb-a', type: 'feedback', updated: '2026-06-01' }),
      fact({ id: 'ref-always', type: 'reference', updated: '2020-01-01', always: true }),
      fact({ id: 'fb-b', type: 'feedback', updated: '2026-01-01' }),
    ];
    const section = renderMemoryIndexSection({ scope: 'project', dir: '/repo/.overdeck/memory', facts, budget: PROJECT_MEMORY_CHAR_BUDGET });
    const ids = section
      .split('\n')
      .filter((line) => line.startsWith('- '))
      .map((line) => line.match(/\/([a-z0-9-]+):/)?.[1]);
    expect(ids).toEqual(['ref-always', 'fb-a', 'fb-b']);
  });

  it('keeps an always fact when the budget omits later facts', () => {
    const filler = Array.from({ length: 300 }, (_, i) =>
      fact({
        id: `filler-fact-${String(i).padStart(3, '0')}`,
        type: 'feedback',
        description: `Filler fact number ${i} about everyday workspace housekeeping and routine upkeep tasks.`,
      }),
    );
    // Sorts last on type/updated/id alone (reference, no updated date) — only
    // the always-first rule keeps it on the page under a tight budget.
    const always = fact({
      id: 'always-last-sort',
      type: 'reference',
      updated: null,
      always: true,
      description: 'Always fact description that must survive the budget cut.',
    });
    const facts = [...filler, always];

    const section = renderMemoryIndexSection({ scope: 'project', dir: '/repo/.overdeck/memory', facts, budget: PROJECT_MEMORY_CHAR_BUDGET });
    expect(section).toContain('always-last-sort');
    expect(section).toMatch(/- … \d+ more facts: run `pan memory list`/);
  });

  it('excludes facts with a review marker', () => {
    const facts = [
      fact({ id: 'active-fact' }),
      fact({ id: 'marked-fact', review: ['unindexed'] }),
    ];
    const section = renderMemoryIndexSection({ scope: 'project', dir: '/repo/.overdeck/memory', facts, budget: PROJECT_MEMORY_CHAR_BUDGET });
    expect(section).toContain('active-fact');
    expect(section).not.toContain('marked-fact');
  });

  it('excludes a superseded fact from the index and the active count', () => {
    const facts = [
      fact({ id: 'new-rule', supersedes: ['old-rule'] }),
      fact({ id: 'old-rule', status: 'superseded', supersededBy: 'new-rule' }),
      fact({ id: 'retired-rule', status: 'retired' }),
    ];
    const section = renderMemoryIndexSection({ scope: 'project', dir: '/repo/.overdeck/memory', facts, budget: PROJECT_MEMORY_CHAR_BUDGET });
    expect(section).toContain('new-rule');
    expect(section).not.toContain('old-rule:');
    expect(section).not.toContain('retired-rule');
    expect(section).toContain('(1 active facts,');
  });

  it("returns '' when no active facts", () => {
    expect(renderMemoryIndexSection({ scope: 'project', dir: '/repo', facts: [], budget: PROJECT_MEMORY_CHAR_BUDGET })).toBe('');
    expect(
      renderMemoryIndexSection({
        scope: 'project',
        dir: '/repo',
        facts: [fact({ id: 'marked', review: ['unindexed'] })],
        budget: PROJECT_MEMORY_CHAR_BUDGET,
      }),
    ).toBe('');
  });

  it('stops at budget and appends the overflow line', () => {
    const facts = Array.from({ length: 300 }, (_, i) =>
      fact({ id: `fact-${String(i).padStart(4, '0')}`, description: 'x'.repeat(150) }),
    );
    const section = renderMemoryIndexSection({ scope: 'project', dir: '/repo', facts, budget: PROJECT_MEMORY_CHAR_BUDGET });
    expect(section.length).toBeLessThanOrEqual(PROJECT_MEMORY_CHAR_BUDGET);
    expect(section).toContain('more facts: run `pan memory list`');
  });

  it('operator section uses --user in its hints', () => {
    const facts = [fact({ id: 'op-fact' })];
    const section = renderMemoryIndexSection({ scope: 'user', dir: '/home/op/.overdeck/context/memory', facts, budget: OPERATOR_MEMORY_CHAR_BUDGET });
    expect(section).toContain('## Operator memory');
    expect(section).toContain('not synced; pan memory sync --setup <git-url> shares it across machines');
    expect(section).toContain('pan memory show --user <id>');

    const many = Array.from({ length: 200 }, (_, i) => fact({ id: `op-${String(i).padStart(4, '0')}`, description: 'x'.repeat(150) }));
    const overflowed = renderMemoryIndexSection({ scope: 'user', dir: '/home/op/.overdeck/context/memory', facts: many, budget: OPERATOR_MEMORY_CHAR_BUDGET });
    expect(overflowed).toContain('more facts: run `pan memory list --user`');
  });

  it('machine section is bounded at 2000 chars', () => {
    const facts = Array.from({ length: 300 }, (_, i) =>
      fact({ id: `m-${String(i).padStart(4, '0')}`, scope: 'machine', description: 'x'.repeat(150) }),
    );
    const section = renderMemoryIndexSection({ scope: 'machine', dir: '/m', facts, budget: MACHINE_MEMORY_CHAR_BUDGET });
    expect(MACHINE_MEMORY_CHAR_BUDGET).toBe(2_000);
    expect(section.length).toBeLessThanOrEqual(MACHINE_MEMORY_CHAR_BUDGET);
    expect(section).toContain('more facts: run `pan memory list --machine`');
  });
});

describe('renderManagedMemorySections', () => {
  let tmpRoot: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'overdeck-memory-render-'));
    previousHome = process.env.OVERDECK_HOME;
    process.env.OVERDECK_HOME = join(tmpRoot, 'overdeck-home');
    projectPathRef.current = join(tmpRoot, 'project');
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = previousHome;
    rmSync(tmpRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function writeFact(dir: string, id: string, body: string) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${id}.md`), body, 'utf8');
  }

  describe('cited evidence (PAN-7923)', () => {
    const LEGEND = '[recheck]: the code that this fact cites has changed, so it may be out of date; check it before you rely on it.';
    const SHA = '89643b3cebd0123456789abcdef0123456789abc';

    function citedProject(citation: string): string {
      const root = projectPathRef.current;
      mkdirSync(join(root, 'src'), { recursive: true });
      mkdirSync(join(root, '.git'), { recursive: true });
      writeFileSync(join(root, 'src', 'x.ts'), 'one\ntwo\nthree\n');
      const dir = join(root, '.overdeck', 'memory');
      writeFact(dir, 'cited', `---\ntype: project\ndescription: Two is two.\ncitations:\n  - ${citation}\n---\nBody.\n`);
      writeFact(dir, 'plain', '---\ntype: project\ndescription: Plain.\n---\nBody.\n');
      return root;
    }
    const lineTwo = `repo:src/x.ts@${SHA}#L2~${fingerprintLines(['two'])}`;
    const render = (root: string) => renderManagedMemorySections(root, { userDir: join(tmpRoot, 'none'), machineDir: join(tmpRoot, 'none') });

    afterEach(() => { checkThrows.current = false; });

    it('marks a fact whose cited lines changed, and explains the mark once', () => {
      const root = citedProject(lineTwo);
      const before = render(root);
      expect(before).not.toContain('[recheck]');

      writeFileSync(join(root, 'src', 'x.ts'), 'one\nTWO\nthree\n');
      expect(render(root)).toBe(
        before
          .replace('- project/cited: Two', '- project/cited: [recheck] Two')
          .replace('never write harness-native memory.\n', `never write harness-native memory.\n${LEGEND}\n`),
      );
      rmSync(join(root, 'src', 'x.ts'));
      expect(render(root)).toContain('- project/cited: [recheck] Two');
      writeFileSync(join(root, 'src', 'x.ts'), 'one\ntwo\nthree\n');
      expect(render(root)).toBe(before);
    });

    it('no legend without a mark in the section, and the mark counts against the budget', () => {
      const facts = [fact({ id: 'a', always: true }), ...Array.from({ length: 300 }, (_, i) => fact({ id: `b-${i}`, description: 'x'.repeat(150) }))];
      const input = { scope: 'project' as const, dir: '/repo', facts, budget: PROJECT_MEMORY_CHAR_BUDGET };
      expect(renderMemoryIndexSection({ ...input, recheck: new Set() })).toBe(renderMemoryIndexSection(input));
      const omitted = facts.find((entry) => !renderMemoryIndexSection(input).includes(`/${entry.id}:`))!;
      expect(renderMemoryIndexSection({ ...input, recheck: new Set([omitted.id]) })).toBe(renderMemoryIndexSection(input));
      const all = renderMemoryIndexSection({ ...input, recheck: new Set(facts.map(({ id }) => id)) });
      expect(all.split(LEGEND)).toHaveLength(2);
      expect(all.length).toBeLessThanOrEqual(PROJECT_MEMORY_CHAR_BUDGET);
    });

    it('a throwing check still renders the index', () => {
      const root = citedProject(lineTwo);
      writeFileSync(join(root, 'src', 'x.ts'), 'changed\n');
      checkThrows.current = true;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(render(root)).toContain('- project/cited: Two is two.');
      expect(warn).toHaveBeenCalledWith('[memory] cited evidence not checked: check failed');
    });

    it('starts no child process', () => {
      const root = citedProject(`repo:src/x.ts@${SHA}#L2`);
      childProcess.started = 0;
      expect(render(root)).toContain('- project/cited: Two is two.');
      expect(childProcess.started).toBe(0);
    });
  });

  it('composes project and operator sections separated by a divider', () => {
    const projectRoot = projectPathRef.current;
    writeFact(
      join(projectRoot, '.overdeck', 'memory'),
      'be-decisive',
      '---\ntype: feedback\ndescription: Make routine reversible calls yourself.\n---\nBody.\n',
    );
    const userDir = join(tmpRoot, 'operator-memory');
    writeFact(userDir, 'terse-answers', '---\ntype: user\ndescription: Keep answers terse.\n---\nBody.\n');

    const text = renderManagedMemorySections(projectRoot, { userDir });
    expect(text.indexOf('## Project memory')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('## Operator memory')).toBeGreaterThan(text.indexOf('## Project memory'));
    expect(text).toContain('\n\n---\n\n');
  });

  it('operator section says synced when the store has .git', () => {
    const userDir = join(tmpRoot, 'operator-memory');
    writeFact(userDir, 'terse-answers', '---\ntype: user\ndescription: Keep answers terse.\n---\nBody.\n');
    mkdirSync(join(userDir, '.git'));
    const text = renderManagedMemorySections(null, { userDir });
    expect(text).toContain('synced across your machines by pan memory sync');
    expect(text).not.toContain('not synced');
  });

  it('machine section renders after operator memory with --machine hints', () => {
    const userDir = join(tmpRoot, 'operator-memory');
    const machineDir = join(tmpRoot, 'machine-memory');
    writeFact(userDir, 'terse-answers', '---\ntype: user\ndescription: Keep answers terse.\n---\nBody.\n');
    writeFact(machineDir, 'gpu', '---\ntype: reference\ndescription: The GPU is an RTX 3090.\n---\nSee /home/op/gpu.\n');
    const text = renderManagedMemorySections(null, { userDir, machineDir });
    expect(text.indexOf('## Machine memory')).toBeGreaterThan(text.indexOf('## Operator memory'));
    expect(text).toContain(`Source: ${machineDir} (1 active facts, this machine only, never synced)`);
    expect(text).toContain('pan memory show --machine <id>');
    expect(text).toContain('- reference/gpu: The GPU is an RTX 3090.');
  });

  it('empty machine store renders no section', () => {
    const userDir = join(tmpRoot, 'operator-memory');
    writeFact(userDir, 'terse-answers', '---\ntype: user\ndescription: Keep answers terse.\n---\nBody.\n');
    const text = renderManagedMemorySections(null, { userDir, machineDir: join(tmpRoot, 'empty-machine') });
    expect(text).toContain('## Operator memory');
    expect(text).not.toContain('## Machine memory');
  });

  it('renders no section when both stores are empty', () => {
    const text = renderManagedMemorySections(projectPathRef.current, { userDir: join(tmpRoot, 'empty-user') });
    expect(text).toBe('');
  });

  it('returns null project section when projectRoot is null, still rendering operator memory', () => {
    const userDir = join(tmpRoot, 'operator-memory');
    writeFact(userDir, 'terse-answers', '---\ntype: user\ndescription: Keep answers terse.\n---\nBody.\n');
    const text = renderManagedMemorySections(null, { userDir });
    expect(text).not.toContain('## Project memory');
    expect(text).toContain('## Operator memory');
  });

  it('swallows a throwing reader and warns once', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    throwOnRead.current = true;
    try {
      const text = renderManagedMemorySections(projectPathRef.current, { userDir: join(tmpRoot, 'empty-user') });
      expect(text).toBe('');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).toContain('[memory] facts unavailable: boom');
    } finally {
      throwOnRead.current = false;
    }
  });
});
