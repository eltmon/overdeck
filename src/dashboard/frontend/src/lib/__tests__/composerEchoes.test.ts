import { describe, expect, it } from 'vitest';
import { reconcileComposerEchoes } from '../composerEchoes';
import type { ChatMessage, FailedMessage, SubagentSummary } from '../../components/chat/chat-types';

describe('reconcileComposerEchoes clock skew tolerance (PAN-6644)', () => {
  it('matches an echo stamped 5 s before the bubble (phone clock ahead)', () => {
    const local = optimisticMessage({ createdAt: '2026-12-16T22:15:45.000Z' });
    const echo: ChatMessage = {
      id: 'main-1',
      role: 'user',
      text: local.text,
      createdAt: '2026-12-16T22:15:40.000Z',
    };

    const result = reconcileComposerEchoes(makeState([local]), [echo]);

    expect(result.optimistic).toEqual([]);
    expect(result.consumedEchoIds).toContain('main-1');
  });

  it('matches a queued_command record back-dated before the send', () => {
    const local = optimisticMessage({ createdAt: '2026-12-16T22:17:47.700Z' });
    const echo: ChatMessage = {
      id: 'main-2',
      role: 'user',
      text: local.text,
      createdAt: '2026-12-16T22:17:47.499Z',
    };

    const result = reconcileComposerEchoes(makeState([local]), [echo]);

    expect(result.optimistic).toEqual([]);
    expect(result.consumedEchoIds).toContain('main-2');
  });

  it('does not match a same-text record 10 minutes older than the bubble', () => {
    const local = optimisticMessage({ createdAt: '2026-12-16T22:15:45.000Z' });
    const echo: ChatMessage = {
      id: 'main-3',
      role: 'user',
      text: local.text,
      createdAt: '2026-12-16T22:05:45.000Z',
    };
    const input = makeState([local]);

    const result = reconcileComposerEchoes(input, [echo]);

    expect(result).toBe(input);
    expect(result.optimistic).toEqual([local]);
  });

  it('still refuses a record listed in echoBaselineIds within the tolerance', () => {
    const local = optimisticMessage({
      createdAt: '2026-12-16T22:15:45.000Z',
      echoBaselineIds: ['main-4'],
    });
    const echo: ChatMessage = {
      id: 'main-4',
      role: 'user',
      text: local.text,
      createdAt: '2026-12-16T22:15:40.000Z',
    };
    const input = makeState([local]);

    const result = reconcileComposerEchoes(input, [echo]);

    expect(result).toBe(input);
    expect(result.optimistic).toEqual([local]);
  });
});

function optimisticMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'optimistic-1',
    role: 'user',
    text: 'please pause and check the logs',
    createdAt: '2026-09-27T10:00:00.000Z',
    acknowledged: true,
    deliveryState: 'accepted',
    ...overrides,
  };
}

function subagent(overrides: Partial<SubagentSummary> = {}): SubagentSummary {
  return {
    agentId: 'agent-1',
    agentType: 'general-purpose',
    description: 'Investigate flaky test',
    toolUseId: 'toolu_1',
    spawnDepth: 1,
    status: 'running',
    background: true,
    ...overrides,
  };
}

function makeState(optimistic: ChatMessage[], failed: FailedMessage[] = [], consumedEchoIds: string[] = []) {
  return { optimistic, failed, consumedEchoIds };
}

describe('reconcileComposerEchoes subagent matching (PAN-4247)', () => {
  it('labels an accepted bubble delivered to a subagent when a later human input contains its text behind an @path prefix line (AC1)', () => {
    const local = optimisticMessage();
    const sub = subagent({
      humanInputs: [
        { id: 'sc-1', text: '@src/lib/foo.ts\nplease pause and check the logs', createdAt: '2026-09-27T10:00:05.000Z' },
      ],
    });

    const result = reconcileComposerEchoes(makeState([local]), [], [sub]);

    expect(result.optimistic).toEqual([{
      ...local,
      acknowledged: true,
      deliveryState: 'subagent',
      deliveredToSubagent: { agentId: 'agent-1', description: 'Investigate flaky test' },
    }]);
    expect(result.consumedEchoIds).toContain('sc-1');
  });

  it('leaves the bubble unchanged when the matching human input was created before it (AC2)', () => {
    const local = optimisticMessage({ createdAt: '2026-09-27T10:10:00.000Z' });
    const sub = subagent({
      humanInputs: [
        { id: 'sc-1', text: 'please pause and check the logs', createdAt: '2026-09-27T10:00:00.000Z' },
      ],
    });
    const input = makeState([local]);

    const result = reconcileComposerEchoes(input, [], [sub]);

    expect(result).toBe(input);
    expect(result.optimistic).toEqual([local]);
  });

  it('does not re-match a human input id already consumed by an earlier reconciliation', () => {
    const local = optimisticMessage();
    const sub = subagent({
      humanInputs: [
        { id: 'sc-1', text: 'please pause and check the logs', createdAt: '2026-09-27T10:00:05.000Z' },
      ],
    });
    const alreadyConsumed = makeState([local], [], ['sc-1']);

    const result = reconcileComposerEchoes(alreadyConsumed, [], [sub]);

    expect(result).toBe(alreadyConsumed);
    expect(result.optimistic[0]?.deliveryState).toBe('accepted');
  });

  it('leaves an entry already labeled subagent alone so a later main-transcript echo can still claim it', () => {
    const local = optimisticMessage({
      deliveryState: 'subagent',
      deliveredToSubagent: { agentId: 'agent-1', description: 'Investigate flaky test' },
    });
    const sub = subagent({
      humanInputs: [
        { id: 'sc-1', text: 'please pause and check the logs', createdAt: '2026-09-27T10:00:05.000Z' },
      ],
    });

    const result = reconcileComposerEchoes(makeState([local]), [], [sub]);

    // Not re-matched against the subagent pass (already labeled), but a real
    // main-transcript echo for the same text still clears it via the first pass.
    expect(result.optimistic).toEqual([local]);
    const clearedByMain = reconcileComposerEchoes(makeState([local]), [
      { id: 'main-1', role: 'user', text: local.text, createdAt: '2026-09-27T10:00:10.000Z' },
    ]);
    expect(clearedByMain.optimistic).toEqual([]);
  });
});

describe('reconcileComposerEchoes joined-message matching (PAN-4247)', () => {
  it('clears both bubbles and consumes the message id when two quick sends were joined with no separator (AC1)', () => {
    const first = optimisticMessage({
      id: 'optimistic-1',
      text: 'Ah ok that was it',
      createdAt: '2026-09-27T10:00:00.000Z',
    });
    const second = optimisticMessage({
      id: 'optimistic-2',
      text: 'I was sending to a subagent wasnt I?',
      createdAt: '2026-09-27T10:00:01.000Z',
    });
    const joined: ChatMessage = {
      id: 'main-joined',
      role: 'user',
      text: 'Ah ok that was itI was sending to a subagent wasnt I?',
      createdAt: '2026-09-27T10:00:05.000Z',
    };

    const result = reconcileComposerEchoes(makeState([first, second]), [joined]);

    expect(result.optimistic).toEqual([]);
    expect(result.consumedEchoIds).toContain('main-joined');
  });

  it('leaves the state unchanged when the message matches no contiguous concatenation of pending bubbles (AC2)', () => {
    const first = optimisticMessage({ id: 'optimistic-1', text: 'first message', createdAt: '2026-09-27T10:00:00.000Z' });
    const second = optimisticMessage({ id: 'optimistic-2', text: 'second message', createdAt: '2026-09-27T10:00:01.000Z' });
    const unrelated: ChatMessage = {
      id: 'main-unrelated',
      role: 'user',
      text: 'totally unrelated text',
      createdAt: '2026-09-27T10:00:05.000Z',
    };
    const input = makeState([first, second]);

    const result = reconcileComposerEchoes(input, [unrelated]);

    expect(result).toBe(input);
    expect(result.optimistic).toEqual([first, second]);
  });

  it('joins with a newline or space separator, and only consumes entries and the message once', () => {
    const first = optimisticMessage({ id: 'optimistic-1', text: 'part one', createdAt: '2026-09-27T10:00:00.000Z' });
    const second = optimisticMessage({ id: 'optimistic-2', text: 'part two', createdAt: '2026-09-27T10:00:01.000Z' });
    const joinedWithSpace: ChatMessage = {
      id: 'main-joined-space',
      role: 'user',
      text: 'part one part two',
      createdAt: '2026-09-27T10:00:05.000Z',
    };

    const result = reconcileComposerEchoes(makeState([first, second]), [joinedWithSpace]);

    expect(result.optimistic).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(result.consumedEchoIds).toEqual(expect.arrayContaining(['main-joined-space']));
  });
});

describe('reconcileComposerEchoes pasted and merged prompts (PAN-4305)', () => {
  const LANDED_WRAPPED_INNER = 'Sonnet 5.5 just released!! We need to add that and publish to NPM ASAP!\nFor the WSL related stuff, no.';
  const TWO_IMAGE_COMPOSER_TEXT = '@/tmp/att/bee4.png\n@/tmp/att/55f6.png\nWhat just happned here?';
  const QUEUED_MERGED = '@/tmp/att/bee4.png @/tmp/att/55f6.png\nWhat just happned here?';
  const ONE_IMAGE_COMPOSER_TEXT = '@/tmp/att/55f6.png\nWhat just happned here?';

  it('1. clears a bubble whose text equals the unwrapped pasted_content inner text', () => {
    const local = optimisticMessage({ text: LANDED_WRAPPED_INNER, createdAt: '2026-09-27T10:00:00.000Z' });
    const echo: ChatMessage = {
      id: 'main-1',
      role: 'user',
      text: LANDED_WRAPPED_INNER,
      createdAt: '2026-09-27T10:00:05.000Z',
    };

    const result = reconcileComposerEchoes(makeState([local]), [echo]);

    expect(result.optimistic).toEqual([]);
    expect(result.consumedEchoIds).toContain('main-1');
  });

  it('2. clears the two-image composer bubble against the space-joined merged record (whitespace collapse)', () => {
    const local = optimisticMessage({ text: TWO_IMAGE_COMPOSER_TEXT, createdAt: '2026-09-27T10:00:00.000Z' });
    const echo: ChatMessage = {
      id: 'main-merged',
      role: 'user',
      text: QUEUED_MERGED,
      createdAt: '2026-09-27T10:00:05.000Z',
    };

    const result = reconcileComposerEchoes(makeState([local]), [echo]);

    expect(result.optimistic).toEqual([]);
    expect(result.consumedEchoIds).toContain('main-merged');
  });

  it('3. clears the one-image bubble contained in the merged record via containment, consuming its id', () => {
    const local = optimisticMessage({ text: ONE_IMAGE_COMPOSER_TEXT, createdAt: '2026-09-27T10:00:00.000Z' });
    const echo: ChatMessage = {
      id: 'main-merged',
      role: 'user',
      text: QUEUED_MERGED,
      createdAt: '2026-09-27T10:00:05.000Z',
    };

    const result = reconcileComposerEchoes(makeState([local]), [echo]);

    expect(result.optimistic).toEqual([]);
    expect(result.consumedEchoIds).toContain('main-merged');
  });

  it('4. clears two leftover bubbles both contained in one record', () => {
    const first = optimisticMessage({ id: 'optimistic-1', text: 'partial one', createdAt: '2026-09-27T10:00:00.000Z' });
    const second = optimisticMessage({ id: 'optimistic-2', text: 'partial two', createdAt: '2026-09-27T10:00:01.000Z' });
    const containing: ChatMessage = {
      id: 'main-containing',
      role: 'user',
      text: 'partial one and also partial two',
      createdAt: '2026-09-27T10:00:05.000Z',
    };

    const result = reconcileComposerEchoes(makeState([first, second]), [containing]);

    expect(result.optimistic).toEqual([]);
    expect(result.consumedEchoIds).toContain('main-containing');
  });

  it('5. returns the identical state object for a truly missing bubble', () => {
    const local = optimisticMessage({ text: 'never landed anywhere', createdAt: '2026-09-27T10:00:00.000Z' });
    const unrelated: ChatMessage = {
      id: 'main-unrelated',
      role: 'user',
      text: 'completely different text',
      createdAt: '2026-09-27T10:00:05.000Z',
    };
    const input = makeState([local]);

    const result = reconcileComposerEchoes(input, [unrelated]);

    expect(result).toBe(input);
  });

  it('6. removes a failed notFoundInTranscript entry whose text is contained in a later record', () => {
    const failedEntry: FailedMessage = {
      id: 'failed-1',
      text: ONE_IMAGE_COMPOSER_TEXT,
      createdAt: '2026-09-27T10:00:00.000Z',
      kind: 'prompt',
      notFoundInTranscript: true,
    };
    const echo: ChatMessage = {
      id: 'main-merged',
      role: 'user',
      text: QUEUED_MERGED,
      createdAt: '2026-09-27T10:00:05.000Z',
    };

    const result = reconcileComposerEchoes(makeState([], [failedEntry]), [echo]);

    expect(result.failed).toEqual([]);
    expect(result.consumedEchoIds).toContain('main-merged');
  });

  it('7. does not clear a bubble when the containing record was created before it', () => {
    const local = optimisticMessage({ text: ONE_IMAGE_COMPOSER_TEXT, createdAt: '2026-09-27T10:10:00.000Z' });
    const earlierContaining: ChatMessage = {
      id: 'main-earlier',
      role: 'user',
      text: QUEUED_MERGED,
      createdAt: '2026-09-27T10:00:00.000Z',
    };
    const input = makeState([local]);

    const result = reconcileComposerEchoes(input, [earlierContaining]);

    expect(result).toBe(input);
    expect(result.optimistic).toEqual([local]);
  });
});

describe('reconcileComposerEchoes attachment messages rewritten for non-Claude harnesses (PAN-5087)', () => {
  const A = '/home/op/.overdeck/conversation-attachments/c1/a.png';
  const B = '/home/op/.overdeck/conversation-attachments/c1/b.png';

  it('clears a bubble whose @path references the server rewrote into a file list', () => {
    const local = optimisticMessage({ text: `@${A}\n@${B} We want duels to be the core`, createdAt: '2026-11-06T12:39:00.000Z' });
    const record: ChatMessage = {
      id: 'codex-user-1',
      role: 'user',
      text: `Use the Read tool to inspect these attached files:\n- ${A}\n- ${B}\n\nMessage:\nWe want duels to be the core`,
      createdAt: '2026-11-06T12:39:01.000Z',
    };

    const result = reconcileComposerEchoes(makeState([local]), [record]);

    expect(result.optimistic).toEqual([]);
    expect(result.consumedEchoIds).toContain('codex-user-1');
  });

  it('clears a bubble with quoted paths of Windows, as sent and as a file list (PAN-8238)', () => {
    const [a, b] = ['C:/Users/Jörg Test/.overdeck/conversation-attachments/c1/a.png', 'C:/Users/Jörg Test/.overdeck/conversation-attachments/c1/b.txt'];
    const text = `@"${a}"\n@"${b}"\nWhat is this?`;
    for (const recorded of [text, `Use the Read tool to inspect these attached files:\n- ${a}\n- ${b}\n\nMessage:\nWhat is this?`]) {
      const local = optimisticMessage({ text, createdAt: '2026-11-06T12:39:00.000Z' });
      const record: ChatMessage = { id: 'windows-user', role: 'user', text: recorded, createdAt: '2026-11-06T12:39:01.000Z' };
      expect(reconcileComposerEchoes(makeState([local]), [record]).optimistic).toEqual([]);
    }
  });

  it('clears an attachment-only bubble from the failed outbox', () => {
    const failed: FailedMessage = {
      id: 'failed-1',
      text: `@${A}`,
      createdAt: '2026-11-06T12:39:00.000Z',
      kind: 'prompt',
      error: 'No transcript record after 4 minutes.',
      notFoundInTranscript: true,
    };
    const record: ChatMessage = {
      id: 'codex-user-2',
      role: 'user',
      text: `Use the Read tool to inspect these attached files, then describe what you see:\n- ${A}`,
      createdAt: '2026-11-06T12:39:01.000Z',
    };

    const result = reconcileComposerEchoes(makeState([], [failed]), [record]);

    expect(result.failed).toEqual([]);
  });

  it('keeps the bubble when the record is missing one of its attachment paths', () => {
    const local = optimisticMessage({ text: `@${A} @${B} hello`, createdAt: '2026-11-06T12:39:00.000Z' });
    const record: ChatMessage = {
      id: 'codex-user-3',
      role: 'user',
      text: `Use the Read tool to inspect these attached files:\n- ${A}\n\nMessage:\nhello`,
      createdAt: '2026-11-06T12:39:01.000Z',
    };

    const result = reconcileComposerEchoes(makeState([local]), [record]);

    expect(result.optimistic).toEqual([local]);
  });
});

describe('reconcileComposerEchoes converted skills (PAN-7868)', () => {
  const at = '2026-12-29T10:00:00.000Z';
  const record = (text: string): ChatMessage => ({ id: 'main-1', role: 'user', text, createdAt: '2026-12-29T10:00:05.000Z' });

  it.each([
    ['as typed', '/docx last week'],
    ['as $name', '$docx last week'],
    ['as a sentence', 'Use the docx skill. last week'],
    ['inside added context', '<context>x</context>\n\nUse the docx skill. last week\n\nmore'],
  ])('clears the bubble when the record holds the skill %s', (_form, text) => {
    const result = reconcileComposerEchoes(makeState([optimisticMessage({ text: '/docx last week', createdAt: at })]), [record(text)]);

    expect(result.optimistic).toEqual([]);
    expect(result.consumedEchoIds).toContain('main-1');
  });

  it('clears a bubble whose upload and skill were both rewritten', () => {
    const local = optimisticMessage({ text: '@/up/a.txt\n/docx go', createdAt: at });
    const text = 'Use the Read tool to inspect these attached files:\n- /up/a.txt\n\nMessage:\n$docx go';

    expect(reconcileComposerEchoes(makeState([local]), [record(text)]).optimistic).toEqual([]);
  });

  it('labels a bubble whose converted text went to a subagent', () => {
    const local = optimisticMessage({ text: '/docx go', createdAt: at });
    const sub = subagent({ humanInputs: [{ id: 'sc-1', text: '$docx go', createdAt: '2026-12-29T10:00:05.000Z' }] });

    expect(reconcileComposerEchoes(makeState([local]), [], [sub]).optimistic[0]?.deliveryState).toBe('subagent');
  });

  it('keeps the bubble when the record holds a different skill', () => {
    const local = optimisticMessage({ text: '/docx last week', createdAt: at });

    expect(reconcileComposerEchoes(makeState([local]), [record('$xlsx last week')]).optimistic).toEqual([local]);
  });
});

describe('reconcileComposerEchoes slash commands (PAN-5690)', () => {
  it('clears a sent skill-form command against its normalised text', () => {
    const text = '/pan-consolidate-conversations And then recontinue the stream and dfai fort 3d gauntlet loop';
    const local = optimisticMessage({ text, createdAt: '2026-11-29T10:00:00.000Z' });
    const echo: ChatMessage = {
      id: 'main-1',
      role: 'user',
      text,
      createdAt: '2026-11-29T10:00:05.000Z',
    };

    const result = reconcileComposerEchoes(makeState([local]), [echo]);

    expect(result.optimistic).toEqual([]);
    expect(result.consumedEchoIds).toContain('main-1');
  });

  it('clears a built-in command with no args', () => {
    const local = optimisticMessage({ text: '/login', createdAt: '2026-11-29T10:00:00.000Z' });
    const echo: ChatMessage = {
      id: 'main-2',
      role: 'user',
      text: '/login',
      createdAt: '2026-11-29T10:00:05.000Z',
    };

    const result = reconcileComposerEchoes(makeState([local]), [echo]);

    expect(result.optimistic).toEqual([]);
    expect(result.consumedEchoIds).toContain('main-2');
  });

  it('clears a command bubble with multi-line args', () => {
    const local = optimisticMessage({ text: '/loop line one\nline two', createdAt: '2026-11-29T10:00:00.000Z' });
    const echo: ChatMessage = {
      id: 'main-3',
      role: 'user',
      text: '/loop line one\nline two',
      createdAt: '2026-11-29T10:00:05.000Z',
    };

    const result = reconcileComposerEchoes(makeState([local]), [echo]);

    expect(result.optimistic).toEqual([]);
    expect(result.consumedEchoIds).toContain('main-3');
  });
});
