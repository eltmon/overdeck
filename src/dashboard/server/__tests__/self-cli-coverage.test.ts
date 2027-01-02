/**
 * PAN-5754 WI-28 (FR-7, H1): every `pan` verb an isolated role is told to run is either forwarded
 * to POST /api/self/cli for the roles that run it, or a read that runs locally with the agent
 * token. The table is test data, taken by hand from roles/{work,plan,review,test,strike,sequencer,
 * knowledge,worker}.md, the cloister prompt builders and the pan-task, pan-done, pan-tell,
 * pan-worker, pan-foreman, pan-memory, pan-handoff, pan-sync-main and pan-plan skills — never a
 * scan of source files (NFR-4).
 *
 * Left out on purpose: verbs those sources mention only for operator conversations or the
 * Flywheel (pan start, pan reload, pan merge, pan lane start, pan worker register, pan handoff start,
 * pan memory sync|reset|reindex, pan skills pack sync), which keep the operator credential.
 */
import { describe, expect, it } from 'vitest';

import type { AgentTokenRole } from '../../../lib/mcp/agent-token.js';
import { matchSelfCliVerb } from '../services/self-cli-verbs/index.js';

type Disposition = { forwarded: readonly AgentTokenRole[] } | 'local-read';

/** Verbs whose argv starts with these words; a sample positional follows where the row needs one. */
const COVERAGE: ReadonlyArray<{ argv: readonly string[]; disposition: Disposition }> = [
  { argv: ['task', 'next', 'PAN-1'], disposition: { forwarded: ['work', 'strike'] } },
  { argv: ['task', 'claim', 'PAN-1', 'item'], disposition: { forwarded: ['work', 'strike'] } },
  { argv: ['task', 'done', 'PAN-1', 'item'], disposition: { forwarded: ['work', 'strike'] } },
  { argv: ['task', 'block', 'PAN-1', 'item'], disposition: { forwarded: ['work', 'strike'] } },
  { argv: ['task', 'unblock', 'PAN-1', 'item'], disposition: { forwarded: ['work', 'strike'] } },
  { argv: ['task', 'cancel', 'PAN-1', 'item'], disposition: { forwarded: ['work', 'strike'] } },
  { argv: ['task', 'push', 'PAN-1'], disposition: { forwarded: ['work', 'strike'] } },
  { argv: ['task', 'show', 'PAN-1', 'item'], disposition: 'local-read' },
  { argv: ['done', 'PAN-1'], disposition: { forwarded: ['work', 'strike', 'knowledge'] } },
  { argv: ['tell', 'conv-flywheel', 'm'], disposition: { forwarded: ['work', 'worker', 'plan', 'strike', 'sequencer', 'knowledge', 'review', 'test', 'ship'] } },
  { argv: ['ask', 'PAN-1', 'q'], disposition: { forwarded: ['work', 'strike', 'plan', 'review', 'test'] } },
  { argv: ['sync-main', 'PAN-1'], disposition: { forwarded: ['work', 'strike'] } },
  { argv: ['review', 'request', 'PAN-1'], disposition: { forwarded: ['work', 'strike'] } },
  { argv: ['handoff', 'self', 'focus'], disposition: { forwarded: ['work'] } },
  { argv: ['plan', 'finalize'], disposition: { forwarded: ['plan', 'work'] } },
  { argv: ['plan', 'done', 'PAN-1'], disposition: { forwarded: ['plan'] } },
  { argv: ['plan', 'next-part'], disposition: { forwarded: ['work'] } },
  { argv: ['admin', 'specialists', 'done', 'review', 'PAN-1'], disposition: { forwarded: ['review'] } },
  { argv: ['admin', 'specialists', 'done', 'test', 'PAN-1'], disposition: { forwarded: ['test'] } },
  { argv: ['admin', 'specialists', 'done', 'uat', 'PAN-1'], disposition: { forwarded: ['test'] } },
  { argv: ['review', 'spawn-reviewer', 'PAN-1'], disposition: { forwarded: ['review'] } },
  { argv: ['admin', 'seed-uat-fixtures', 'PAN-1'], disposition: { forwarded: ['test'] } },
  { argv: ['swarm', 'dispatch', 'PAN-1'], disposition: { forwarded: ['work'] } },
  { argv: ['swarm', 'merge', 'PAN-1', '0'], disposition: { forwarded: ['work'] } },
  { argv: ['swarm', 'recover', 'PAN-1', '0'], disposition: { forwarded: ['work'] } },
  { argv: ['swarm', 'freeze', 'PAN-1'], disposition: { forwarded: ['work'] } },
  { argv: ['swarm', 'resume', 'PAN-1'], disposition: { forwarded: ['work'] } },
  { argv: ['swarm', 'status', 'PAN-1'], disposition: { forwarded: ['work'] } },
  { argv: ['swarm', 'wait', 'PAN-1'], disposition: { forwarded: ['work'] } },
  // The pan-foreman skill's worker panes are pan spawn; "foreman" is a role, not a verb.
  { argv: ['spawn'], disposition: { forwarded: ['work'] } },
  { argv: ['workspace', 'add-repo', 'PAN-1', 'repo'], disposition: { forwarded: ['work'] } },
  { argv: ['worker', 'run'], disposition: { forwarded: ['work', 'plan'] } },
  { argv: ['worker', 'wait', 'w1'], disposition: { forwarded: ['work', 'plan'] } },
  { argv: ['worker', 'report', 'w1'], disposition: { forwarded: ['worker'] } },
  { argv: ['worker', 'list'], disposition: 'local-read' },
  { argv: ['acceptance', 'follow-up', 'PAN-1', '11111111-1111-4111-8111-111111111111'], disposition: { forwarded: ['work'] } },
  { argv: ['acceptance', 'answer', 'PAN-1', '1'], disposition: { forwarded: ['work', 'worker'] } },
  { argv: ['kill', 'w1'], disposition: { forwarded: ['work', 'plan'] } },
  { argv: ['lane', 'report'], disposition: { forwarded: ['worker'] } },
  { argv: ['backlog', 'write-sequence', 'f.json'], disposition: { forwarded: ['sequencer'] } },
  { argv: ['knowledge', 'PAN-1'], disposition: { forwarded: ['knowledge'] } },
  { argv: ['memory', 'add', 'id'], disposition: { forwarded: ['work', 'worker', 'plan', 'strike', 'sequencer', 'knowledge', 'review', 'test', 'ship'] } },
  { argv: ['memory', 'edit', 'id'], disposition: { forwarded: ['work', 'plan', 'review', 'test'] } },
  { argv: ['memory', 'retire', 'id'], disposition: { forwarded: ['work', 'plan', 'review', 'test'] } },
  { argv: ['memory', 'pin', 'doc.md'], disposition: { forwarded: ['work', 'plan'] } },
  { argv: ['memory', 'unpin', 'doc.md'], disposition: { forwarded: ['work', 'plan'] } },
  { argv: ['memory', 'search', 'query'], disposition: { forwarded: ['work', 'plan', 'review', 'test'] } },
  { argv: ['memory', 'show', 'id'], disposition: 'local-read' },
  { argv: ['memory', 'list'], disposition: 'local-read' },
  { argv: ['memory', 'read', 'id'], disposition: 'local-read' },
  { argv: ['show', 'PAN-1'], disposition: 'local-read' },
  { argv: ['status'], disposition: 'local-read' },
  { argv: ['conv', 'whoami'], disposition: 'local-read' },
  { argv: ['conv', 'current'], disposition: 'local-read' },
];

/** The only verbs allowed to run locally: reads (WI-28). */
const READ_ONLY_PREFIXES: ReadonlyArray<readonly string[]> = [
  ['task', 'show'], ['task', 'next'], ['show'], ['status'], ['memory', 'search'], ['memory', 'show'], ['memory', 'list'], ['memory', 'read'],
  ['conv', 'pending'], ['conv', 'current'], ['conv', 'list'], ['conv', 'show'], ['conv', 'whoami'], ['worker', 'list'], ['lane', 'status'], ['lane', 'list'],
];

describe('forwarded-verb coverage (PAN-5754 WI-28)', () => {
  it.each(COVERAGE.filter((entry) => entry.disposition !== 'local-read').map((entry) => [entry.argv.join(' '), entry] as const))(
    'pan %s is forwarded for every role that runs it',
    (_label, entry) => {
      const row = matchSelfCliVerb(entry.argv);
      expect(row, entry.argv.join(' ')).not.toBeNull();
      for (const role of (entry.disposition as { forwarded: readonly AgentTokenRole[] }).forwarded) {
        expect(row!.roles, `${entry.argv.join(' ')} for ${role}`).toContain(role);
      }
    },
  );

  it('forwards the flags that send an acceptance follow-up (PAN-7865)', () => {
    expect(matchSelfCliVerb(['acceptance', 'follow-up', 'PAN-1', 'x'])!.flags).toEqual({ to: 'value', send: 'switch', after: 'value' });
  });

  it('marks only read-only verbs local-read', () => {
    for (const entry of COVERAGE.filter((candidate) => candidate.disposition === 'local-read')) {
      const readOnly = READ_ONLY_PREFIXES.some((prefix) => prefix.every((word, index) => entry.argv[index] === word));
      expect(readOnly, `pan ${entry.argv.join(' ')} is marked local-read but is not a read`).toBe(true);
    }
  });

  it('never forwards a verb with a write effect to a role the sources do not name', () => {
    expect(matchSelfCliVerb(['done', 'PAN-1'])!.roles).not.toContain('worker');
    expect(matchSelfCliVerb(['task', 'done', 'PAN-1', 'x'])!.roles).not.toContain('worker');
    expect(matchSelfCliVerb(['admin', 'specialists', 'done', 'review', 'PAN-1'])!.roles).not.toContain('work');
  });
});
