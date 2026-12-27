/** What `/api/memory/inject` answers, message by message (PAN-7461). */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MemoryIdentity } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const refs = vi.hoisted(() => ({ project: '', pins: [] as string[] }));
vi.mock('../../../../lib/workspaces/resolver.js', async (original) => ({
  ...(await original<object>()),
  getProjectByKey: () => ({ primaryPath: refs.project }),
  listPinnedDocs: (scope: string) => scope === 'project' ? refs.pins.map((docPath) => ({ id: docPath, docPath, scope })) : [],
}));
vi.mock('../../../../lib/projects.js', async (original) => ({
  ...(await original<object>()),
  getProjectSync: () => ({ name: 'demo', path: refs.project, knowledge_repo: 'knowledge' }),
}));
vi.mock('../../../../lib/memory/settings.js', async (original) => ({
  ...(await original<object>()),
  isMemoryKnowledgeIndexEnabled: async () => true,
  isMemoryPromptTimeInjectionEnabled: async () => true,
}));

import { readSessionDelivery, recordBriefingSessionStart } from '../../../../lib/briefing-freshness.js';
import { COMPLIANCE_ADVISORY_WARNING } from '../../../../lib/compliance/advisory-warning.js';
import type { buildDocsInjectionContext } from '../../../../lib/docs/injection.js';
import type { searchMemory } from '../../../../lib/memory/search.js';
import { injectPromptTimeMemory, type PromptTimeMemoryCandidate } from '../../../../lib/memory/injection.js';
import { handleMemoryInjectBody, handleMemoryInjectFastPathBody, handleMemorySessionStartBody, type HandleMemoryInjectFastPathOptions } from '../hooks.js';

const identity: MemoryIdentity = {
  projectId: 'demo',
  workspaceId: 'main',
  issueId: null,
  runId: 'conv-1',
  sessionId: 's1',
  agentRole: 'conversation',
  agentHarness: 'claude-code',
};

const fact = (n: number, text: string): PromptTimeMemoryCandidate => ({
  key: 'facts',
  title: `Memory fact (project): feedback/fact-${n}`,
  text,
  source: { id: `fact:project:fact-${n}`, docType: 'fact', scope: 'project', score: 1, tokens: 1 },
});

const originalHome = process.env.OVERDECK_HOME;
let root: string;
let facts: PromptTimeMemoryCandidate[];
let hits: Awaited<ReturnType<typeof searchMemory>>;

const injectMemory: typeof injectPromptTimeMemory = (input) => injectPromptTimeMemory({
  ...input,
  loadFacts: async () => facts,
  search: async ({ crossWorkspace }) => (crossWorkspace ? [] : hits),
  expansion: async () => ({ status: 'dropped', reason: 'extraction-failed', error: new Error('no provider in test') }),
  logDecision: async () => {},
});

async function ask(prompt: string, options: HandleMemoryInjectFastPathOptions = {}): Promise<string> {
  const { context } = await handleMemoryInjectFastPathBody({ prompt, sessionId: 's1' }, {
    timeoutMs: 30_000,
    subject: { identity, transcriptPath: null },
    injectMemory,
    resolveComplianceWarning: async () => null,
    ...options,
  });
  return context;
}

const sessionStart = (source: string) => handleMemorySessionStartBody(
  { session_id: 's1', transcript_path: '/gone.jsonl', source },
  { areObservationsEnabled: async () => false },
);

const writeBriefing = (...statuses: string[]) => writeFile(
  join(process.env.OVERDECK_HOME!, 'session-context.md'),
  ['## Current Workspace', '- Running agents: 1', 'Recent workspace statuses:', ...statuses, '## Next', ''].join('\n'),
);

const writeConcepts = async (count: number) => {
  for (let n = 0; n < count; n += 1) {
    await writeFile(
      join(refs.project, 'knowledge', `concept-${n}.md`),
      `---\nid: concept-${String(n).padStart(2, '0')}\ntype: Module\ndescription: "Explains <part> ${'word '.repeat(40)}"\n---\n`,
    );
  }
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pan-hooks-memory-answer-'));
  process.env.OVERDECK_HOME = join(root, 'home');
  refs.project = join(root, 'project');
  refs.pins = [];
  facts = [fact(1, 'Always squash the wobblefrog.')];
  hits = [];
  await mkdir(join(root, 'home'), { recursive: true });
  await mkdir(join(refs.project, 'knowledge'), { recursive: true });
  await writeConcepts(1);
});

afterEach(async () => {
  vi.useRealTimers();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(root, { recursive: true, force: true });
});

describe('the answer to a prompt (PAN-7461)', () => {
  it('stays within 9,500 characters with every part, and within 2,000 on the next message', async () => {
    await writeConcepts(40);
    refs.pins = ['big.md'];
    await writeFile(join(refs.project, 'big.md'), 'pinned <text> '.repeat(300));
    facts = [1, 2, 3].map((n) => fact(n, `fact ${n} & ${'long text '.repeat(35)}`));
    await writeBriefing();
    await recordBriefingSessionStart({ sessionId: 's1' });
    await writeBriefing(...[1, 2, 3, 4].map((n) => `- PAN-${n}: ${'status '.repeat(30)}`));
    const rooms: number[] = [];
    const buildDocs: typeof buildDocsInjectionContext = async ({ maxChars }) => {
      rooms.push(maxChars!);
      if (maxChars! < 31) return { injected: false, context: null };
      return { injected: true, context: `<overdeck-docs>${'d'.repeat(maxChars! - 31)}</overdeck-docs>` };
    };

    const options = { resolveComplianceWarning: async () => COMPLIANCE_ADVISORY_WARNING, buildDocsInjectionContext: buildDocs };
    const first = await ask('one', options);
    expect(first.length).toBeLessThanOrEqual(9_500);
    expect(first).toMatch(/^<overdeck-memory-context format="json">/);
    expect(first.indexOf('fact 1')).toBeLessThan(first.indexOf(COMPLIANCE_ADVISORY_WARNING));
    expect(first).toContain('- concept-00 (Module): Explains &lt;part>');
    expect(first).toContain('(cut; read big.md)\n</overdeck-knowledge-index>');

    facts = [4, 5, 6].map((n) => fact(n, `fact ${n} & ${'long text '.repeat(35)}`));
    const plain = await ask('two', { resolveComplianceWarning: async () => COMPLIANCE_ADVISORY_WARNING });
    expect(plain.length).toBeLessThanOrEqual(2_000);
    expect(plain).toContain('fact 4');
    expect(plain).not.toContain('<overdeck-knowledge-index>');

    const withDocs = await ask('three', options);
    expect(rooms.at(-1)).toBeGreaterThan(7_000);
    expect(withDocs).toHaveLength(9_500);
    expect(withDocs.endsWith('</overdeck-docs>')).toBe(true);
  });

  it('sends the index with the first message only', async () => {
    const first = await ask('one');
    expect(first).toContain('<overdeck-knowledge-index>\nKnowledge bundle concept index:\n- concept-00');
    expect(await ask('two')).not.toContain('Knowledge bundle');
  });

  it('never sends the index when the spawn prompt has it', async () => {
    expect(await ask('… "id": "knowledge:demo", …')).not.toContain('Knowledge bundle');
    expect(await ask('two')).not.toContain('Knowledge bundle');
  });

  it('asks once for an index that does not exist', async () => {
    const loadKnowledge = vi.fn(async () => null);
    await ask('one', { loadKnowledge });
    await ask('two', { loadKnowledge });
    expect(loadKnowledge).toHaveBeenCalledTimes(1);
  });

  it('sends neither memory nor index while prompt memory is turned off, and the index once it is on', async () => {
    const off: typeof injectPromptTimeMemory = (input) => injectMemory({ ...input, loadPromptTimeEnabled: () => false });
    expect(await ask('one', { injectMemory: off })).toBe('');
    expect(await ask('two')).toContain('Knowledge bundle');
  });

  it('sends a fact once, again after a compaction, and not after a resume', async () => {
    const reasons: Array<string | null> = [];
    const logged: typeof injectPromptTimeMemory = async (input) => {
      const result = await injectMemory(input);
      reasons.push(result.reason);
      return result;
    };
    expect(await ask('how do I squash it?')).toContain('wobblefrog');
    expect(await ask('how do I squash it?', { injectMemory: logged })).toBe('');
    expect(reasons).toEqual(['already-sent']);

    await sessionStart('resume');
    expect(await ask('how do I squash it?')).toBe('');

    await sessionStart('compact');
    const afterCompaction = await ask('how do I squash it?');
    expect(afterCompaction).toContain('wobblefrog');
    expect(afterCompaction).not.toContain('Knowledge bundle');
    expect(await ask('how do I squash it?')).toBe('');
  });

  it('adds nothing for a repeated question, also when some matches did not fit the first time', async () => {
    facts = [1, 2, 3].map((n) => fact(n, `fact ${n} ${'long text '.repeat(41)}`));
    hits = [1, 2].map((n) => ({
      rowid: n, sessionId: 'another', docType: 'observation', scope: 'workspace', provenance: `note ${n}`,
      content: 'noted '.repeat(60), displayContent: '', rankScore: 1,
    })) as never;
    const first = await ask('how?', { loadKnowledge: async () => null });
    expect(first).toContain('fact 3');
    expect(first).not.toContain('note 2');
    expect(await ask('how?')).toBe('');
  });

  it('records what was sent only after the answer beat the time limit', async () => {
    const sent = async () => (await readSessionDelivery('s1')).memoryIds;
    const composed = await handleMemoryInjectBody({ prompt: 'one', sessionId: 's1' }, {
      subject: { identity, transcriptPath: null }, injectMemory, resolveComplianceWarning: async () => null,
    });
    expect(composed).toMatchObject({ delivery: { knowledge: true, memoryIds: ['fact:project:fact-1'] } });
    expect(await sent()).toEqual([]);
    expect(await ask('one')).toContain('wobblefrog');
    expect(await sent()).toEqual(['fact:project:fact-1']);
  });

  it('sends a fact again when the request says the thread was compacted', async () => {
    await ask('one');
    const { context } = await handleMemoryInjectFastPathBody({ prompt: 'two', sessionId: 's1', compacted: true }, {
      timeoutMs: 30_000,
      subject: { identity, transcriptPath: null },
      injectMemory,
      resolveComplianceWarning: async () => null,
    });
    expect(context).toContain('wobblefrog');
    expect(context).not.toContain('Knowledge bundle');
  });

  it('sends the fact, the index and the briefing line again after an answer that ran out of time', async () => {
    await writeBriefing();
    await recordBriefingSessionStart({ sessionId: 's1' });
    await writeBriefing('- PAN-1: merged');
    let finished!: () => void;
    const done = new Promise<void>((resolve) => { finished = resolve; });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const late = ask('one', {
      timeoutMs: 750,
      loadKnowledge: async () => { await held; return 'index'; },
      buildDocsInjectionContext: async () => { setImmediate(finished); return { injected: false, context: null }; },
    });
    await vi.advanceTimersByTimeAsync(750);
    expect(await late).toBe('');
    vi.useRealTimers();
    release();
    await done;

    const next = await ask('two');
    expect(next).toContain('wobblefrog');
    expect(next).toContain('Knowledge bundle');
    expect(next).toContain('- PAN-1: merged');
    expect(await ask('three')).toBe('');
  });
});
