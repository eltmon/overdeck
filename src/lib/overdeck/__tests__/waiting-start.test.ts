/** PAN-8316 WI-3: the one message that the first screen shows until it has gone out. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { useTestHome } from './kept-start-harness.js';

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../infra.js');
const { archiveConversation, markConversationEnded } = await import('../conversations.js');
const { cancelScheduledMessage, listScheduledMessages } = await import('../conversation-scheduled-messages.js');
const kept = await import('../kept-start.js');
const { setStartWait } = await import('../start-wait-registry.js');
const { readWaitingStart } = await import('../waiting-start.js');

const QUESTION = { state: 'needs-you', line: 'Which account do you have?', action: { kind: 'account' } };
let home: string;
let restore: () => void;
let created = 0;

beforeEach(() => {
  closeOverdeckDatabase();
  ({ home, restore } = useTestHome());
});
afterEach(() => {
  for (const name of ['one', 'two', 'full']) setStartWait(name, null);
  closeOverdeckDatabase();
  restore();
});

function create(name: string, text = `text of ${name}`, beganInSimpleView = true) {
  kept.createKeptConversation({ name, tmuxSession: `conv-${name}`, cwd: home, harness: 'claude-code', model: 'claude-opus-5-5', title: `title of ${name}`, titleSource: 'default' }, text, beganInSimpleView);
  getOverdeckDatabase().prepare('UPDATE conversations SET created_at = ? WHERE name = ?').run(1_800_000_000_000 + (created += 1_000), name);
}
const waitingName = () => readWaitingStart().waiting?.name ?? null;

describe('readWaitingStart', () => {
  it('is null when nothing waits', () => {
    expect(readWaitingStart()).toEqual({ waiting: null });
  });

  it('gives the newest message of the simple view', () => {
    create('one');
    create('two');
    create('full', 'from the full view', false);
    kept.changeStartAccount('two', null);
    expect(readWaitingStart()).toEqual({ waiting: { name: 'two', text: 'text of two', wait: QUESTION, account: 'claude', canChangeAccount: true } });
  });

  it.each<[string, () => void]>([
    ['was stopped', () => markConversationEnded('two')],
    ['was archived', () => archiveConversation('two')],
    ['has no kept message any more', () => cancelScheduledMessage('two', listScheduledMessages('two')[0]!.id)],
    ['started', () => {
      kept.answerAccountQuestion('two', null);
      const token = kept.beginStartAttempt('two')!;
      kept.claimKeptMessages('two', token);
      kept.finishStart('two', token);
    }],
  ])('leaves out one that %s', (_case, end) => {
    create('one');
    create('two');
    expect(waitingName()).toBe('two');
    end();
    expect(waitingName()).toBe('one');
  });

  it('joins several messages, and shows the title instead of paths', () => {
    create('one', 'A small game');
    kept.keepMessageForStart('one', 'with a cat');
    expect(readWaitingStart().waiting?.text).toBe('A small game\n\nwith a cat');
    create('two', `Like this\n\n@${home}/conversation-attachments/two/cat.png`);
    expect(readWaitingStart().waiting?.text).toBe('title of two');
  });

  it('says when the account cannot change any more, and which one it goes to', () => {
    create('one');
    kept.answerAccountQuestion('one', { harness: 'codex', model: 'gpt-6.1-terra', effort: null });
    expect(readWaitingStart().waiting).toMatchObject({ account: 'chatgpt', canChangeAccount: true });
    kept.claimKeptMessages('one', kept.beginStartAttempt('one')!);
    expect(readWaitingStart().waiting).toMatchObject({ name: 'one', canChangeAccount: false });
  });
});
