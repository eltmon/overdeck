import { describe, it, expect } from 'vitest';
import { usersHomeInUse } from '../../../../tests/helpers/users-home.js';
import { buildSequencerPrompt, spawnSequencerAgent } from '../sequencer-agent.js';
import type { CollectOpenBacklogResult } from '../backlog-input.js';

const MANIFEST_ENTRY = {
  id: 'PAN-1',
  title: 'Issue One',
  labels: [],
  priority: 1,
  ageMs: 86400000,
  inPipeline: false,
  hasPrd: false,
  ready: false,
  updatedAt: '2026-06-19T12:00:00Z',
};

const EMPTY_INPUT: CollectOpenBacklogResult = {
  manifest: [MANIFEST_ENTRY],
  bodies: { count: 1, getBatch: () => [{ id: 'PAN-1', body: 'Body.' }] },
  priorSequence: null,
};

const INPUT_WITH_PRIOR: CollectOpenBacklogResult = {
  ...EMPTY_INPUT,
  priorSequence: {
    version: 1, project: 'overdeck', generatedAt: '2026-06-18T00:00:00Z',
    model: 'claude-opus-4-8', pass: 'creation', openCount: 1,
    nodes: [{ issue: 'PAN-1', rank: 1, size: 'M', importance: 'high', score: 80, condition: 'ok', dependsOn: [], why: 'Core.', gate: 'auto', planning: 'auto' }],
    edges: [],
  },
};

describe('buildSequencerPrompt', () => {
  it('incremental pass contains preserve-prior-order instruction', () => {
    const prompt = buildSequencerPrompt('incremental', {
      projectRoot: '/tmp/proj', projectKey: 'overdeck', backlogDir: '/tmp/proj/.pan/backlog', input: INPUT_WITH_PRIOR,
    });
    expect(prompt).toContain('Preserve existing ranks');
    expect(prompt).toContain('operator-owned fields');
    expect(prompt).toContain('operator-sourced edges VERBATIM');
  });

  it('incremental pass instructs agent to use updatedAt to identify changed issues', () => {
    const prompt = buildSequencerPrompt('incremental', {
      projectRoot: '/tmp/proj', projectKey: 'overdeck', backlogDir: '/tmp/proj/.pan/backlog', input: INPUT_WITH_PRIOR,
    });
    expect(prompt).toContain('updatedAt');
    expect(prompt).toContain('generatedAt');
    expect(prompt).toContain('2026-06-18T00:00:00Z');
    expect(prompt).toContain('Read bodies ONLY for those issues');
  });

  it('creation pass instructs batched body reads and forbids inlining', () => {
    const prompt = buildSequencerPrompt('creation', {
      projectRoot: '/tmp/proj', projectKey: 'overdeck', backlogDir: '/tmp/proj/.pan/backlog', input: EMPTY_INPUT,
    });
    expect(prompt).toContain('NEVER request all bodies at once');
    expect(prompt).toContain('Read batch 0');
    expect(prompt).toContain('do NOT inline the entire backlog');
  });

  it('all passes contain condition assignment instruction', () => {
    for (const pass of ['creation', 'incremental', 'review'] as const) {
      const prompt = buildSequencerPrompt(pass, {
        projectRoot: '/tmp/proj', projectKey: 'overdeck', backlogDir: '/tmp/proj/.pan/backlog', input: EMPTY_INPUT,
      });
      expect(prompt).toContain('condition');
      expect(prompt).toContain('ok / needs-refinement / stale');
    }
  });

  it('all passes contain operator gate/planning preservation instruction', () => {
    for (const pass of ['creation', 'incremental', 'review'] as const) {
      const prompt = buildSequencerPrompt(pass, {
        projectRoot: '/tmp/proj', projectKey: 'overdeck', backlogDir: '/tmp/proj/.pan/backlog', input: EMPTY_INPUT,
      });
      expect(prompt).toContain('operator-owned gate and planning fields verbatim');
    }
  });

  it('all passes contain operator-sourced edge preservation instruction', () => {
    for (const pass of ['creation', 'incremental', 'review'] as const) {
      const prompt = buildSequencerPrompt(pass, {
        projectRoot: '/tmp/proj', projectKey: 'overdeck', backlogDir: '/tmp/proj/.pan/backlog', input: EMPTY_INPUT,
      });
      expect(prompt).toContain('operator-sourced edges verbatim');
    }
  });

  it('all passes contain rank-by-impact instruction treating priority as input only', () => {
    for (const pass of ['creation', 'incremental', 'review'] as const) {
      const prompt = buildSequencerPrompt(pass, {
        projectRoot: '/tmp/proj', projectKey: 'overdeck', backlogDir: '/tmp/proj/.pan/backlog', input: EMPTY_INPUT,
      });
      expect(prompt).toContain('Rank by IMPACT toward shipping');
      expect(prompt).toContain('GitHub priority and issue age are inputs, not determinants');
    }
  });

  it('review pass also forbids inlining', () => {
    const prompt = buildSequencerPrompt('review', {
      projectRoot: '/tmp/proj', projectKey: 'overdeck', backlogDir: '/tmp/proj/.pan/backlog', input: INPUT_WITH_PRIOR,
    });
    expect(prompt).toContain('NEVER inline the entire backlog');
    expect(prompt).toContain('read them batch by batch');
  });

  it('the prompt tells the agent an unchanged result is success', () => {
    const prompt = buildSequencerPrompt('incremental', {
      projectRoot: '/tmp/proj', projectKey: 'overdeck', backlogDir: '/tmp/proj/.pan/backlog', input: INPUT_WITH_PRIOR,
    });
    expect(prompt).toContain('not committed');
    expect(prompt).toContain('Do not retry');
  });
});

// PAN-6394: projectRoot /srv/proj, not /tmp/proj — the old fixture would put
// /tmp in the prompt by itself, defeating the "no /tmp" assertion below.
describe('buildSequencerPrompt (PAN-6394 dependencies, zones, ranks)', () => {
  for (const pass of ['creation', 'incremental', 'review'] as const) {
    const input = pass === 'creation' ? EMPTY_INPUT : INPUT_WITH_PRIOR;

    it(`${pass} pass contains neither "informs" nor "/tmp" (sequencer-prompt.ac1)`, () => {
      const prompt = buildSequencerPrompt(pass, { projectRoot: '/srv/proj', projectKey: 'overdeck', backlogDir: '/srv/proj/.pan/backlog', input });
      expect(prompt).not.toContain('informs');
      expect(prompt).not.toContain('/tmp');
    });

    it(`${pass} pass states that from is the blocker, the 0.7 rule for dependencies and zones, and never unblocks for same files (sequencer-prompt.ac2)`, () => {
      const prompt = buildSequencerPrompt(pass, { projectRoot: '/srv/proj', projectKey: 'overdeck', backlogDir: '/srv/proj/.pan/backlog', input });
      expect(prompt).toContain('`from` is the blocker');
      expect(prompt).toContain('At confidence 0.7 or more it holds the issue back; below 0.7 it is only shown to the operator as a suggestion');
      expect(prompt).toContain('At 0.7 or more the zone holds the issue back');
      expect(prompt).toContain('Never use `unblocks` to say "same files"');
    });

    it(`${pass} pass states the three-issue rule for a new zone, the no-prior-zones rule, and the 16.5 rank example (sequencer-prompt.ac3)`, () => {
      const prompt = buildSequencerPrompt(pass, { projectRoot: '/srv/proj', projectKey: 'overdeck', backlogDir: '/srv/proj/.pan/backlog', input });
      expect(prompt).toContain('Propose a new zone only when at least three open issues touch an area that no zone covers');
      expect(prompt).toContain('If the prior sequence has no zones, build the catalog in this pass');
      expect(prompt).toContain('give it 16.5');
    });

    it(`${pass} pass states the cycle-recovery rule and the result-path command (sequencer-prompt.ac4)`, () => {
      const prompt = buildSequencerPrompt(pass, { projectRoot: '/srv/proj', projectKey: 'overdeck', backlogDir: '/srv/proj/.pan/backlog', input });
      expect(prompt).toContain('remove one edge of that cycle that is not an operator edge');
      expect(prompt).toContain('pan backlog write-sequence "/srv/proj/.pan/backlog/sequence-result.json"');
    });
  }
});

// PAN-1999: the prompt names the plan-home backlog dir's files and never `gh`.
describe('buildSequencerPrompt (PAN-1999 files, not gh)', () => {
  const opts = {
    projectRoot: '/srv/myn', projectKey: 'mind-your-now', backlogDir: '/srv/myn/infra/.pan/backlog', input: EMPTY_INPUT,
  };

  for (const pass of ['creation', 'incremental', 'review'] as const) {
    it(`${pass} pass reads bodies from the bodies dir and the absolute manifest path`, () => {
      const prompt = buildSequencerPrompt(pass, opts);
      expect(prompt).toContain('/srv/myn/infra/.pan/backlog/bodies/<ISSUE-ID>.md');
      expect(prompt).toContain('/srv/myn/infra/.pan/backlog/bodies/PAN-42.md');
      expect(prompt).toContain('/srv/myn/infra/.pan/backlog/manifest.json');
    });

    it(`${pass} pass names no gh issue view and submits with --project-root`, () => {
      const prompt = buildSequencerPrompt(pass, opts);
      expect(prompt).not.toContain('gh issue view');
      expect(prompt).toContain(
        'pan backlog write-sequence "/srv/myn/infra/.pan/backlog/sequence-result.json" --project-root "/srv/myn"',
      );
    });
  }
});

it('spawnSequencerAgent refuses a project of another dashboard (PAN-7850)', async () => {
  const restore = usersHomeInUse();
  try {
    await expect(spawnSequencerAgent('incremental', { projectKey: 'overdeck', projectRoot: '/srv/proj' })).rejects.toThrow('only looks at /srv/proj');
  } finally {
    restore();
  }
});
