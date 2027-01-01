/** PAN-8349 WI-1: `POST /api/self/mcp-tools` answers with the caller's tool list, and keeps which conversations hold an old one. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AccessTokenScope } from '../../../lib/access-tokens.js';
import type { OverdeckTool } from '../../../lib/mcp/tool.js';
import { diffToolLists, listedTool, toolListDigest, type ToolListAnswer, type ToolListReport } from '../../../lib/mcp/tool-list.js';
import { forgetToolReport, readOutdatedTools, TOOL_REPORT_KEPT_MS } from '../../../lib/overdeck/mcp-tool-reports.js';
import type { DashboardCredential } from '../routes/dashboard-auth.js';
import { handleMcpTools } from '../routes/self-mcp-tools.js';

const SESSION = 'conv-otter';
const START = 1_000;

function tool(name: string, over: Partial<OverdeckTool> = {}): OverdeckTool {
  return { name, title: name, description: `Does ${name}.`, inputSchema: { type: 'object', properties: {} }, scope: 'read:state', audience: 'any', run: async () => ({ content: [] }), ...over };
}

const READ = tool('read_things');
const NEW = tool('new_thing');
const APPROVE = tool('approve_thing', { scope: 'approve' });
const digestOf = (...tools: OverdeckTool[]) => toolListDigest(tools.map(listedTool));

const token = (agentKind: 'agent' | 'conversation' = 'conversation', scopes: AccessTokenScope[] = ['read:state']): DashboardCredential =>
  ({ kind: 'token', tokenId: 't', scopes, agentId: agentKind === 'agent' ? 'agent-pan-1' : 'otter', agentKind, role: agentKind === 'agent' ? 'work' : 'conversation' });
const caller = {
  getAgentState: () => ({ workspace: '/w', issueId: 'PAN-1' }),
  getConversationByName: () => ({ cwd: '/p', tmuxSession: SESSION, issueId: null }),
};

function report(over: Partial<ToolListReport> = {}): ToolListReport {
  return { session: 'a', startedAt: START, digest: digestOf(READ), outdated: null, ...over };
}

function call(body: unknown, tools: OverdeckTool[] = [READ, NEW], credential: DashboardCredential | null = token()) {
  const { status, body: answer } = handleMcpTools(credential, typeof body === 'string' ? body : JSON.stringify(body), { caller, tools });
  return { status, answer: answer as ToolListAnswer };
}

/** A report that says: the harness did not read the list of `tools`, and lacks `added` and `changed`. */
const missed = (tools: OverdeckTool[], added: string[], changed: string[] = []) => report({ outdated: { digest: digestOf(...tools), added, changed } });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  forgetToolReport(SESSION);
  vi.useRealTimers();
});

describe('POST /api/self/mcp-tools', () => {
  it('answers with the list only while the tool server does not know it', () => {
    const digest = digestOf(READ, NEW);
    expect(call(report())).toEqual({ status: 200, answer: { digest, tools: [listedTool(READ), listedTool(NEW)] } });
    expect(call(report({ digest }))).toEqual({ status: 200, answer: { digest } });
    expect(call(missed([READ, NEW], ['new_thing']))).toEqual({ status: 200, answer: { digest } });
    expect(call(report({ outdated: { digest: 'older', added: ['new_thing'], changed: [] } })).answer.tools).toHaveLength(2);
  });

  it('leaves out a new tool that the token may not use, and keeps no line for it', () => {
    const tools = [READ, APPROVE];
    const { answer } = call(report({ digest: 'older' }), tools);
    expect(answer.tools?.map((entry) => entry.name)).toEqual(['read_things']);
    call(report({ outdated: { digest: answer.digest, added: ['approve_thing'], changed: [] } }), tools);
    expect(readOutdatedTools(SESSION)).toBeNull();
    call(missed(tools, ['approve_thing']), tools, token('conversation', ['read:state', 'approve']));
    expect(readOutdatedTools(SESSION)).toEqual({ added: ['approve_thing'], changed: [] });
  });

  it('accepts fields it does not know, and refuses a body without a digest', () => {
    expect(call({ ...missed([READ, NEW], ['new_thing']), later: { field: 1 } }).status).toBe(200);
    expect(readOutdatedTools(SESSION)).toEqual({ added: ['new_thing'], changed: [] });
    const { digest: _digest, ...without } = report();
    for (const body of ['{', 'null', without, { ...report(), session: '' }, { ...report(), startedAt: 'now' }, { ...report(), outdated: { digest: 'x', added: 'new_thing', changed: [] } }]) {
      expect(call(body), JSON.stringify(body)).toMatchObject({ status: 400, answer: { code: 'bad-body' } });
    }
  });

  it('takes only an agent token, and keeps reports of conversations only', () => {
    expect(call(report(), [READ], null).status).toBe(403);
    expect(call(report(), [READ], { kind: 'internal-token' }).status).toBe(403);
    expect(call(missed([READ, NEW], ['new_thing']), [READ, NEW], token('agent')).status).toBe(200);
    expect(readOutdatedTools(SESSION)).toBeNull();
  });
});

describe('readOutdatedTools', () => {
  it('says nothing for a removed tool, or for a name that is not in the list', () => {
    call(missed([READ], []), [READ]);
    expect(readOutdatedTools(SESSION)).toBeNull();
    call(missed([READ, NEW], ['<b>hello</b>']));
    expect(readOutdatedTools(SESSION)).toBeNull();
    call(missed([READ, NEW], ['new_thing', 'gone'], ['read_things']));
    expect(readOutdatedTools(SESSION)).toEqual({ added: ['new_thing'], changed: ['read_things'] });
  });

  it('says nothing when the missed list is no longer the current one', () => {
    call(missed([READ, NEW], ['new_thing']));
    expect(readOutdatedTools(SESSION)).not.toBeNull();
    call(missed([READ, NEW], ['new_thing']), [READ, NEW, tool('newest')]);
    expect(readOutdatedTools(SESSION)).toBeNull();
  });

  it('forgets a report after 3 minutes without a new one', () => {
    call(missed([READ, NEW], ['new_thing']));
    vi.advanceTimersByTime(TOOL_REPORT_KEPT_MS - 1);
    expect(readOutdatedTools(SESSION)).not.toBeNull();
    vi.advanceTimersByTime(1);
    expect(readOutdatedTools(SESSION)).toBeNull();
  });

  it('believes the tool server that was started last, until it is silent', () => {
    const old = missed([READ, NEW], ['new_thing']);
    call(old);
    call(report({ session: 'b', startedAt: START + 1, digest: digestOf(READ, NEW) }));
    call(old);
    expect(readOutdatedTools(SESSION)).toBeNull();
    vi.advanceTimersByTime(TOOL_REPORT_KEPT_MS);
    call(old);
    expect(readOutdatedTools(SESSION)).toEqual({ added: ['new_thing'], changed: [] });
  });
});

describe('tool lists', () => {
  const held = [READ, NEW].map(listedTool);

  it('compares what the list shows, not its order', () => {
    expect(toolListDigest([...held].reverse())).toBe(toolListDigest(held));
    const { name, ...rest } = held[0]!;
    expect(toolListDigest([{ ...rest, name }, held[1]!])).toBe(toolListDigest(held));
  });

  it('counts a changed title, description, input schema or annotation', () => {
    const changes: Partial<OverdeckTool>[] = [{ title: 'Other' }, { description: 'Other.' }, { inputSchema: { type: 'object', properties: { a: { type: 'string' } } } }, { openWorld: true }];
    for (const change of changes) {
      const current = [listedTool(tool('read_things', change)), held[1]!];
      expect(toolListDigest(current)).not.toBe(toolListDigest(held));
      expect(diffToolLists(held, current)).toEqual({ added: [], changed: ['read_things'] });
    }
    expect(diffToolLists([held[0]!], held)).toEqual({ added: ['new_thing'], changed: [] });
    expect(diffToolLists(held, [held[0]!])).toEqual({ added: [], changed: [] });
  });
});
