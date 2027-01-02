/** PAN-8319 WI-4: what the simple conversation shows, by the row and the transcript. */
import { describe, expect, it } from 'vitest';
import type { ChatMessage, WorkLogEntry } from '../../../chat/chat-types';
import { conversationPhase, simpleTurns, textToSendAgain, transcriptWorks, turnChanged, workSteps } from '../conversationPhase';

const at = (minute: number, second = 0) => new Date(Date.UTC(2027, 0, 2, 10, minute, second)).toISOString();
const now = Date.parse(at(30));
const said = (text: string, minute: number, extra: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id: `u${minute}`, role: 'user', text, createdAt: at(minute), ...extra });
const answer = (text: string, minute: number, done = true): ChatMessage =>
  ({ id: `a${minute}`, role: 'assistant', text, createdAt: at(minute), ...(done ? { completedAt: at(minute, 5) } : {}) });
const work = (minute: number, extra: Partial<WorkLogEntry> = {}): WorkLogEntry =>
  ({ id: `w${minute}-${extra.toolTitle}`, createdAt: at(minute), label: 'tool', tone: 'tool', ...extra });

const alive = { sessionAlive: true, spawnError: null, providerError: null };
const phase = (
  messages: ChatMessage[],
  { workLog = [], ...rest }: Partial<Parameters<typeof conversationPhase>[0]> & { workLog?: WorkLogEntry[] } = {},
) => conversationPhase({ row: alive, transcript: { messages, workLog }, asks: false, sendFailed: false, ended: true, changed: true, now, ...rest });
const made = [said('A small game', 0), answer('Press Enter.', 2)];

describe('conversationPhase', () => {
  it('works while the last message is the person\'s, an answer is open, or a message is on its way', () => {
    expect(phase([said('A small game', 0)])).toBe('working');
    expect(phase([said('A small game', 0), answer('I am', 1, false)])).toBe('working');
    expect(phase([...made, said('Slower', 29, { deliveryState: 'accepted' })])).toBe('working');
    expect(phase([])).toBe('working');
  });

  it('still works after ten quiet minutes', () => {
    expect(phase([said('A small game', 20)])).toBe('working');
    expect(phase([said('A small game', 15), answer('First the sky.', 16)], { workLog: [work(20, { toolTitle: 'Bash' })] })).toBe('working');
  });

  it('is ready or answered only when the server says that the turn has ended', () => {
    expect(phase(made, { ended: false })).toBe('working');
    expect(phase(made)).toBe('ready');
    expect(phase(made, { changed: false })).toBe('answered');
  });

  it('has failed after an error, a start that failed, or a session that ended without an answer', () => {
    const failedTurn = { workLog: [work(1, { tone: 'error', label: 'Turn failed' })] };
    expect(phase([said('A small game', 0)], failedTurn)).toBe('failed');
    expect(phase([said('A small game', 0)], { row: { ...alive, spawnError: 'no' } })).toBe('failed');
    expect(phase(made, { row: { ...alive, providerError: { message: 'limit', at: at(2, 1) } } })).toBe('failed');
    expect(phase([said('A small game', 0)], { row: { ...alive, sessionAlive: false } })).toBe('failed');
    expect(phase([said('A small game', 0), answer('I am', 1, false)], { row: { ...alive, sessionAlive: false } })).toBe('failed');
    expect(phase(made, { sendFailed: true })).toBe('failed');
  });

  it('forgets an old error once the person has written again, and never calls a finished thing failed', () => {
    const again = [said('A small game', 0), said('A small game', 5, { deliveryState: 'pending' })];
    expect(phase(again, { workLog: [work(1, { tone: 'error', label: 'Turn failed' })] })).toBe('working');
    expect(phase([...made, said('Slower', 20)], { row: { ...alive, providerError: { message: 'limit', at: at(3) } } })).toBe('working');
    expect(phase(made, { row: { ...alive, sessionAlive: false } })).toBe('ready');
    expect(transcriptWorks({ ...alive, sessionAlive: false }, { messages: made, workLog: [work(1)] }, now)).toBe(false);
  });

  it('waits for the start of a new conversation, and has failed when its first message never went out', () => {
    const first = (status: 'starting' | 'waiting' | 'missing' | 'unsent') =>
      [said('A small game', 29, { deliveryState: 'first-message', firstMessage: { conversationName: 'c', status } })];
    const ended = { ...alive, sessionAlive: false };
    expect(phase(first('starting'), { row: ended })).toBe('working');
    expect(phase(first('waiting'))).toBe('working');
    expect(phase(first('missing'), { row: ended })).toBe('failed');
    expect(phase(first('unsent'))).toBe('failed');
  });

  it('puts a question before everything else', () => {
    expect(phase([said('A small game', 0)], { asks: true, sendFailed: true })).toBe('question');
  });
});

describe('simpleTurns', () => {
  it('shows each message of the person and the last answer of its turn', () => {
    const turns = simpleTurns({
      messages: [
        said('You are the successor', 0, { kind: 'handoff' }),
        said('@/home/me/a picture.png\nA small game', 1), answer('First the sky.', 2), answer('Press Enter.', 3),
        said('a note', 4, { kind: 'system' }), said('from a program', 5, { kind: 'agent' }),
        said('Make it slower', 6, { kind: 'typed' }),
      ],
      workLog: [],
    });
    expect(turns.map((turn) => [turn.said, turn.answer?.text ?? null])).toEqual([
      ['A small game', 'Press Enter.'],
      ['Make it slower', null],
    ]);
  });

  it('makes one of two equal messages without an answer between them', () => {
    const turns = simpleTurns({ messages: [said('A game', 0), said('A game', 2), answer('Done.', 3), said('A game', 4)], workLog: [] });
    expect(turns.map((turn) => turn.said)).toEqual(['A game', 'A game']);
    expect(turns[0]!.answer?.text).toBe('Done.');
  });

  it('takes an error of the provider for no answer, so the message that was sent again stays one', () => {
    const turns = simpleTurns({ messages: [said('A game', 0), { ...answer('API Error: 500', 1), apiError: true }, said('A game', 2), answer('Done.', 3)], workLog: [] });
    expect(turns).toMatchObject([{ said: 'A game', answer: { text: 'Done.' } }]);
    expect(turns[0]!.parts).toHaveLength(1);
  });

  it('keeps an answer that no person asked for', () => {
    expect(simpleTurns({ messages: [answer('I go on.', 1)], workLog: [] })[0]).toMatchObject({ said: null, answer: { text: 'I go on.' } });
  });
});

describe('turnChanged and workSteps', () => {
  const messages = [said('A small game', 0), answer('First the sky.', 1), answer('Press Enter.', 9), said('Why?', 10), answer('So.', 11)];
  const workLog = [
    work(2, { toolTitle: 'Read', toolInput: { file_path: 'C:\\Users\\Me\\Overdeck\\Game\\notes.txt' } }),
    work(3, { toolTitle: 'Bash', toolInput: { command: 'ls' } }), work(4, { toolTitle: 'Grep' }), work(5, { tone: 'thinking' }),
    work(6, { toolTitle: 'Write', changedFiles: ['/home/me/Overdeck/Game/index.html'] }), work(7, { toolTitle: 'Bash' }),
  ];
  const [first, second] = simpleTurns({ messages, workLog });

  it('finds an earlier turn by the file that a call of Claude Code wrote, and not by one that it read', () => {
    const wrote = (tool: string, more: object = {}) =>
      turnChanged(simpleTurns({ messages, workLog: [work(2, { toolTitle: tool, toolInput: { file_path: '/home/me/Overdeck/Game/index.html' }, ...more })] })[0]!, false, at(20));
    expect(wrote('Write')).toBe(true);
    expect(wrote('Read')).toBe(false);
    expect(wrote('Write', { tone: 'error' })).toBe(false);
  });

  it('finds the turn that changed the thing', () => {
    expect(turnChanged(first!, false, at(6))).toBe(true);
    expect(turnChanged(second!, true, at(6))).toBe(false);
    expect(turnChanged(second!, true, at(10, 30))).toBe(true);
    expect(turnChanged(first!, false, null)).toBe(false);
  });

  it('lists the steps in plain words, without a command and without a path', () => {
    expect(workSteps(first!, first!.answer)).toEqual(['First the sky.', 'Looked at notes.txt', 'Did 2 steps', 'Wrote index.html', 'Did a step']);
    expect(workSteps(first!, null).at(-1)).toBe('Press Enter.');
  });
});

describe('textToSendAgain', () => {
  it('is the last message of the person with its files, without what a program put around it', () => {
    expect(textToSendAgain([said('@/home/me/a.png\nA small game', 0), answer('So.', 1), said('a note', 2, { kind: 'system' })])).toBe('@/home/me/a.png\nA small game');
    expect(textToSendAgain([said('<overdeck-memory-context>x</overdeck-memory-context>\nA small game', 0)])).toBe('A small game');
    expect(textToSendAgain([])).toBeNull();
  });
});
