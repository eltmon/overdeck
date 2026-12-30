/** PAN-7719 WI-3 and WI-4: what a card of an ask shows, what a click on it answers, and that the Worker takes it. */
import type { IntegrationChatCard } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';

import { chatCallOf } from '../../../../../services/connect/src/integrations/google-chat-call.ts';
import { askView, closedAskView } from '../chat-ask-message.js';
import type { PendingAsk } from '../chat-ask-sources.js';
import { askCard, parseCardAnswer } from '../google-chat-ask-card.js';

const NB = '\u00a0';
const ASK = { id: '00000000-0000-4000-8000-000000000001', issueId: 'PAN-123' };
const PERMISSION: Extract<PendingAsk, { kind: 'permission' }> = { kind: 'permission', ref: 'sha256:ab', tool: 'Bash command', details: 'npm run confidential', cut: false };
const question = (labels: string[], more: { multiSelect?: boolean; text?: string } = {}): Extract<PendingAsk, { kind: 'question' }>['questions'][number] => ({
  question: more.text ?? 'Which database?', header: '', multiSelect: more.multiSelect ?? false, options: labels.map((label) => ({ label, description: '' })),
});
const QUESTION: PendingAsk = { kind: 'question', ref: 'toolu_1', questions: [question(['Postgres', 'SQLite'])] };

/** The card, once the Worker's own decoder has taken it without a change. */
function card(pending: PendingAsk, view: { question?: number; waitedMs?: number | null } = {}): IntegrationChatCard {
  return accepted(askCard(ASK.id, askView(ASK, pending, { question: view.question ?? 0, waitedMs: view.waitedMs ?? null })));
}
function accepted(built: IntegrationChatCard): IntegrationChatCard {
  const call = chatCallOf({ op: 'post', postId: 'p1', space: 'AAAA', thread: null, viewer: null, message: { kind: 'card', card: built } });
  expect(call).toMatchObject({ message: { kind: 'card', card: { title: built.title, input: built.input } } });
  return built;
}
const labels = ({ buttons }: IntegrationChatCard): string[] => buttons.map(({ label }) => label);
const permission = (more: Partial<typeof PERMISSION>, waitedMs: number | null = null): IntegrationChatCard => card({ ...PERMISSION, ...more }, { waitedMs });

describe('the card of a permission request', () => {
  it('keeps the indentation of a command and the line breaks', () => {
    const built = permission({ details: 'if true; then\n  echo "a   b"\n\techo c\r\nfi' });
    expect(built.text).toBe(`Bash command.\n\nif true; then\n${NB}${NB}echo "a${NB}${NB}${NB}b"\n${NB}${NB}echo c\nfi`);
    expect(built.buttons).toEqual([{ label: 'Allow', value: `perm:${ASK.id}:allow` }, { label: 'Deny', value: `perm:${ASK.id}:deny` }]);
    expect(built.input).toBeNull();
  });

  it('the title holds neither the tool nor the command', () => {
    expect(permission({}).title).toBe('PAN-123 asks for permission');
    expect(card(QUESTION).title).toBe('PAN-123 has a question');
    expect(askCard('a', askView({ id: 'a', issueId: null }, QUESTION, { question: 0, waitedMs: null })).title).toBe('Your conversation has a question');
  });

  it('offers only Deny when the request is cut, too long, or has a hidden secret or a control character', () => {
    const token = ['xoxb', '1234567890', 'abcdefghijklmnop'].join('-');
    const HIDDEN = 'Part of it is hidden here. Open it in Overdeck to allow it.';
    const LONG = 'It is too long to show here. Open it in Overdeck to allow it.';
    for (const [more, note] of [
      [{ cut: true }, LONG],
      [{ details: 'x'.repeat(2_901) }, LONG],
      [{ details: `curl -H "Authorization: Bearer ${token}"` }, HIDDEN],
      [{ details: 'echo a\u001b[2K; echo b' }, HIDDEN],
      [{ details: 'echo a\recho b' }, HIDDEN],
      [{ details: 'echo a\u0085echo b' }, HIDDEN],
      [{ tool: 'Bash\u0008 command' }, HIDDEN],
    ] as const) {
      const built = permission(more);
      expect(labels(built), JSON.stringify(more)).toEqual(['Deny']);
      expect(built.text.split('\n\n')[0]).toMatch(new RegExp(`${note}$`));
      expect(built.text).not.toContain(token);
    }
    // A cut request with a control character says one thing.
    expect(permission({ cut: true, details: 'a\u0007' }).text).not.toContain(HIDDEN);
    expect(labels(permission({ details: 'x'.repeat(2_900) }))).toEqual(['Allow', 'Deny']);
  });

  it('says that a text from the screen may be incomplete', () => {
    const built = permission({ fromScreen: true });
    expect(built.text.split('\n\n')[0]).toBe('Bash command. This text was read from the terminal screen and may be incomplete.');
    expect(labels(built)).toEqual(['Allow', 'Deny']);
  });

  it('a late request has Allow anyway in place of Allow', () => {
    const built = permission({}, 3 * 3_600_000);
    expect(built.buttons.map(({ label, value }) => [label, value.split(':')[2]])).toEqual([['Allow anyway', 'confirm'], ['Deny', 'deny']]);
    expect(built.text).toContain('It has waited 3 hours');
  });
});

describe('the card of a question', () => {
  it('has the choices, a field and the button that sends it', () => {
    const built = card(QUESTION);
    expect(built).toEqual({
      title: 'PAN-123 has a question',
      text: 'Which database?\n\n- Postgres\n- SQLite',
      buttons: [
        { label: 'Postgres', value: `ask:${ASK.id}:0:0` }, { label: 'SQLite', value: `ask:${ASK.id}:0:1` }, { label: 'Send my answer', value: `ask:${ASK.id}:0:send` },
      ],
      input: { label: 'Or write your own answer' },
    });
    const second = card({ ...QUESTION, questions: [question(['a']), question(['b']), question(['c'])] }, { question: 1 });
    expect(second.text).toBe('Question 2 of 3.\n\nWhich database?\n\n- b');
    expect(second.buttons.at(-1)!.value).toBe(`ask:${ASK.id}:1:send`);
  });

  it('a question with several choices has a field and one button', () => {
    for (const asked of [question(['a', 'b'], { multiSelect: true }), question([]), question(Array.from({ length: 26 }, (_, i) => `c${i}`))]) {
      const built = card({ ...QUESTION, questions: [asked] });
      expect(labels(built)).toEqual(['Send my answer']);
      expect(built.input).toEqual({ label: 'Your answer' });
    }
  });

  it('an empty label gets a name', () => {
    const built = card({ ...QUESTION, questions: [question(['\u0007', 'two\nlines', 'x'.repeat(99) + '😀', ' '])] });
    expect(labels(built)).toEqual(['Choice 1', 'two lines', 'x'.repeat(99), 'Choice 4', 'Send my answer']);
  });

  it('a label shows no secret', () => {
    const token = ['xoxb', '1234567890', 'abcdefghijklmnop'].join('-');
    expect(JSON.stringify(card({ ...QUESTION, questions: [question([`use ${token}`])] }))).not.toContain(token);
  });
});

describe('every card', () => {
  it("every card is accepted by the Worker's `chatCallOf`", () => {
    const labelled = Array.from({ length: 25 }, () => '\u3042'.repeat(300));
    card({ ...QUESTION, questions: [question(labelled, { text: '&'.repeat(5_000) })] });
    card({ ...QUESTION, questions: [question([], { text: '\u0007 ' })] });
    card({ ...QUESTION, questions: [question(['\ud800'], { text: 'half \udc00 of it' })] });
    permission({ details: '' });
    permission({ details: '\t'.repeat(2_900) });
    for (const outcome of ['answered', 'allowed', 'denied', 'elsewhere', 'lost'] as const) accepted(askCard(ASK.id, closedAskView('PAN-123', outcome)));
  });

  it('a closed card keeps the question, without buttons and field', () => {
    const built = accepted(askCard(ASK.id, closedAskView('PAN-123', 'answered', {
      pending: { ...QUESTION, questions: [question(['alpha'], { text: 'alpha\tor  beta\u0007?' })] },
      given: { answers: ['alpha'] },
    })));
    expect(built).toEqual({ title: 'PAN-123', text: `alpha${NB}${NB}or${NB}${NB}beta?\nYou answered: alpha`, buttons: [], input: null });
  });

  it("the Worker's `chatCallOf` takes the longest closed cards", () => {
    const long = '&'.repeat(5_000);
    const pairs = accepted(askCard(ASK.id, closedAskView('PAN-123', 'answered', {
      pending: { ...QUESTION, questions: Array.from({ length: 4 }, () => question(['a'], { text: long })) },
      given: { answers: [long, long, long, long] },
    })));
    expect(pairs.text.match(/You answered: /g)).toHaveLength(4);
    const command = accepted(askCard(ASK.id, closedAskView('PAN-123', 'allowed', {
      pending: { ...PERMISSION, details: '\t'.repeat(1_450) + 'x'.repeat(1_450) },
      given: { behavior: 'allow' },
    })));
    expect(command.text.startsWith('Allowed.\n\n')).toBe(true);
  });

  it('sends no half of a surrogate pair', () => {
    const built = card({ ...QUESTION, questions: [question(['\ud800'], { text: 'half \udc00 of it' })] });
    expect(JSON.stringify(built)).not.toMatch(/\\ud[89a-f]/);
  });

  it('a closed ask without a remembered text keeps one line and nothing else', () => {
    expect(askCard(ASK.id, closedAskView('PAN-123', 'elsewhere'))).toEqual({ title: 'PAN-123', text: 'Answered in Overdeck, or no longer needed.', buttons: [], input: null });
  });
});

describe('a click', () => {
  it('names its answer, and the field counts only for Send my answer', () => {
    expect(parseCardAnswer('ask:a-1:2:1\nan old text')).toEqual({ kind: 'question', askId: 'a-1', question: 2, option: 1 });
    expect(parseCardAnswer('perm:a-1:confirm\nx')).toEqual({ kind: 'permission', askId: 'a-1', choice: 'confirm' });
    expect(parseCardAnswer('ask:a-1:2:send\ntwo\nlines')).toEqual({ kind: 'typed', askId: 'a-1', question: 2, text: 'two\nlines' });
    expect(parseCardAnswer('ask:a-1:0:send')).toEqual({ kind: 'typed', askId: 'a-1', question: 0, text: '' });
  });

  it('on another card is null, also when the field holds the value of a button', () => {
    for (const text of ['project:c1:web', 'project:c1:web\nask:a-1:0:send', 'hello', '', 'ask:a-1:0:send:x\ny']) expect(parseCardAnswer(text)).toBeNull();
  });
});
