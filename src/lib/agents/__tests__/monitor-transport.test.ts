import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  agentMailDir,
  agentMailReadDir,
  agentMailSendingDir,
  drainMailOnce,
  formatAgentMessageBlock,
  formatMailFileContent,
  listInboxMessages,
  parseMailFile,
} from '../monitor-transport.js';

const AGENT_ID = 'agent-pan-test';
let tmpHome: string;

beforeEach(() => {
  tmpHome = mkdtempSync(join(tmpdir(), 'overdeck-monitor-test-'));
  process.env.OVERDECK_HOME = tmpHome;
});

afterEach(() => {
  delete process.env.OVERDECK_HOME;
  rmSync(tmpHome, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function writeMail(name: string, content: string): void {
  const dir = agentMailDir(AGENT_ID);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), content);
}

describe('mail file format', () => {
  it('round-trips source/date/body through format + parse', () => {
    const date = new Date('2026-07-24T12:00:00.000Z');
    const content = formatMailFileContent('fix the tests\nplease', 'pan-tell', date);
    expect(parseMailFile(content)).toEqual({
      source: 'pan-tell',
      date: '2026-07-24T12:00:00.000Z',
      body: 'fix the tests\nplease',
    });
  });

  it('parses legacy headerless mail as plain body', () => {
    expect(parseMailFile('# Message\n\njust a body\n')).toEqual({ body: 'just a body' });
  });
});

describe('formatAgentMessageBlock', () => {
  it('wraps the body in agent-message markers with metadata', () => {
    const block = formatAgentMessageBlock(AGENT_ID, { source: 'deacon', date: 'D', body: 'hello' });
    expect(block).toBe('[overdeck:agent-message] source: deacon at: D\nhello\n[overdeck:agent-message] end');
  });

  it('truncates long bodies with a pan inbox pointer', () => {
    const block = formatAgentMessageBlock(AGENT_ID, { body: 'x'.repeat(5000) }, 4000);
    expect(block).toContain('x'.repeat(4000));
    expect(block).not.toContain('x'.repeat(4001));
    expect(block).toContain(`run \`pan inbox ${AGENT_ID}\``);
  });
});


describe('drainMailOnce', () => {
  it('emits plain mail oldest-first, moves it to read/, and skips pending/json', async () => {
    writeMail('2026-01-01T00-00-00-000Z.md', '# Message\n\nfirst\n');
    writeMail('2026-01-02T00-00-00-000Z.md', formatMailFileContent('second', 'pan-tell', new Date('2026-01-02T00:00:00Z')));
    writeMail('2026-01-03T00-00-00-000Z.pending.md', '# Message\n\ncodex pending\n');
    writeMail('mail-1.json', '{"payload":"fpp"}');

    const blocks: string[] = [];
    const emitted = await drainMailOnce(AGENT_ID, (b) => blocks.push(b));

    expect(emitted).toBe(2);
    expect(blocks[0]).toContain('first');
    expect(blocks[1]).toContain('second');
    expect(blocks[1]).toContain('source: pan-tell');

    const remaining = readdirSync(agentMailDir(AGENT_ID)).sort();
    expect(remaining).toContain('2026-01-03T00-00-00-000Z.pending.md');
    expect(remaining).toContain('mail-1.json');
    expect(remaining).not.toContain('2026-01-01T00-00-00-000Z.md');
    expect(readdirSync(agentMailReadDir(AGENT_ID)).sort()).toEqual([
      '2026-01-01T00-00-00-000Z.md',
      '2026-01-02T00-00-00-000Z.md',
    ]);

    // Everything claimed — a second drain emits nothing.
    expect(await drainMailOnce(AGENT_ID, () => {})).toBe(0);
  });

  it('returns 0 when the mail dir does not exist', async () => {
    expect(await drainMailOnce('agent-without-mail', () => {})).toBe(0);
  });

  it('PAN-8371: takes only saved mail; a receipt in read/ would look like a proven delivery', async () => {
    const others = ['a.delivered.md', 'b.held.md', 'dedup-abc123.pending.md', 'd.forwarded.md'];
    for (const name of others) writeMail(name, '# Message\n\nnot for the monitor\n');
    writeMail('dedup-abc123.md', '# Message\n\nsaved\n');

    const blocks: string[] = [];
    expect(await drainMailOnce(AGENT_ID, (b) => blocks.push(b))).toBe(1);
    expect(blocks[0]).toContain('saved');
    expect(readdirSync(agentMailDir(AGENT_ID)).filter((name) => name !== 'read').sort()).toEqual([...others].sort());
  });

  it.each([['stopped', 0], ['starting', 0], ['running', 1]])('PAN-8371: a %s agent gives %i messages to the monitor', async (status, count) => {
    writeMail('2026-01-01T00-00-00-000Z.md', '# Message\n\nsaved\n');
    writeFileSync(join(tmpHome, 'agents', AGENT_ID, 'state.json'), JSON.stringify({
      id: AGENT_ID, issueId: 'PAN-1', workspace: '/repo', role: 'work', model: 'm', status, startedAt: '2026-01-01T00:00:00Z',
    }));
    expect(await drainMailOnce(AGENT_ID, () => {})).toBe(count);
    expect(existsSync(join(agentMailDir(AGENT_ID), '2026-01-01T00-00-00-000Z.md'))).toBe(count === 0);
  });
});

describe('listInboxMessages', () => {
  it('returns read + unread full bodies oldest-first under the limit, moving nothing', async () => {
    writeMail('2026-01-01T00-00-00-000Z.md', '# Message\n\nold\n');
    await drainMailOnce(AGENT_ID, () => {}); // moves "old" into read/
    writeMail('2026-01-02T00-00-00-000Z.md', formatMailFileContent('x'.repeat(6000), 'deacon', new Date('2026-01-02T00:00:00Z')));

    const messages = listInboxMessages(AGENT_ID, 10);
    expect(messages.map((m) => [m.read, m.body.length])).toEqual([
      [true, 3],
      [false, 6000], // full body — inbox never truncates
    ]);

    expect(existsSync(join(agentMailDir(AGENT_ID), '2026-01-02T00-00-00-000Z.md'))).toBe(true);
    expect(listInboxMessages(AGENT_ID, 1)).toHaveLength(1);
    expect(listInboxMessages(AGENT_ID, 1)[0].read).toBe(false);
  });

  it('PAN-8371: --unsent prints saved, sent and held mail in the order it was written, moving nothing', async () => {
    const at = (day: number) => new Date(Date.UTC(2026, 0, day));
    mkdirSync(join(agentMailSendingDir(AGENT_ID), 'saved-mail-1'), { recursive: true });
    writeMail('dedup-abc.md', formatMailFileContent('saved '.repeat(1000), 'pan-tell', at(1)));
    writeMail('sending/saved-mail-1/2026-01-02T00-00-00-000Z.md', formatMailFileContent('sent', 'pan-tell', at(2)));
    writeMail('sending/saved-mail-1/2026-01-03T00-00-00-000Z.held.md', '# Message\n\nheld in the batch\n');
    writeMail('dedup-def.held.md', formatMailFileContent('held', 'pan-tell', at(4)));
    writeMail('2026-01-05T00-00-00-000Z.delivered.md', '# Message\n\nreceipt\n');
    mkdirSync(agentMailReadDir(AGENT_ID));
    writeMail('read/2026-01-06T00-00-00-000Z.delivered.md', '# Message\n\nproven\n');
    const tree = () => readdirSync(agentMailDir(AGENT_ID), { recursive: true }).sort();
    const before = tree();

    expect(listInboxMessages(AGENT_ID, 10, { unsent: true }).map(({ body }) => body))
      .toEqual(['saved '.repeat(1000), 'sent', 'held in the batch', 'held']);
    expect(listInboxMessages(AGENT_ID, 10)).toHaveLength(6);
    expect(tree()).toEqual(before);
  });
});
