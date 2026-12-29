/**
 * PAN-7796: a start in which no look finds a place, and one request from each source in it. A person waits for each: the
 * permission is asked, the agent starts, the answer is there, and nothing on the way is refused.
 *
 * Only GitHub has the limit. For Jira, Linear, Slack, Google Chat and Rally this shows that no step of theirs waits for it.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { BEFORE_IT, DEPLOYMENT, happened, openRequests, prepareRequests, TICKET } from './github-start-requests.js';
import { closeWorld, FIRST, openWorld, runLife, type MeasuredLife, type StartWorld } from './github-start-world.js';

const pan = vi.hoisted(() => ({ run: null as Parameters<typeof import('./github-start-requests.js').openRequests>[1]['run'] }));
vi.mock('../../src/dashboard/server/services/delegation-agents.js', async (original) => ({
  ...(await original<object>()), launchIssueCommand: (...args: Parameters<NonNullable<typeof pan.run>>) => pan.run!(...args),
}));

let world: StartWorld;
let life: MeasuredLife;
/** The pulse, and the list of the tickets. */
const OWN_LOOKS = ['github-state', 'issue-poller'];
const issue = `/repos/${FIRST}/issues/${TICKET}`;
const sent = (what: string) => life.received.filter((request) => request.what.startsWith(what));

beforeAll(async () => {
  world = await openWorld(mkdtempSync(join(tmpdir(), 'start-requests-')), 2);
  prepareRequests(world);
  life = await runLife(world, () => openRequests(world, pan), { minutes: 1, places: 0 });
}, 60_000);

afterAll(async () => { await closeWorld(world); });

describe('requests from outside while a start has no place left (PAN-7796)', () => {
  it('has no place left: the looks of the start are refused', () => {
    expect(world.unknown).toEqual([]);
    expect(world.strays).toEqual([]);
    expect(happened.refused.length).toBeGreaterThan(0);
  });

  it('asks who the person is, starts the agent and comments on the GitHub ticket within 10 seconds', () => {
    const [permission] = sent(`GET /repos/${FIRST}/collaborators/alice/permission`);
    expect(permission?.call?.class).toBe('work');
    expect(happened.launched.get(`STA-${TICKET}`)?.args).toEqual(['start', `STA-${TICKET}`, '--plan', 'auto']);
    expect(happened.comments).toHaveLength(1);
    expect(happened.comments[0]!.body).toContain(`**Overdeck** is working on STA-${TICKET}: starting.`);
    expect(happened.comments[0]!.at - permission!.at).toBeLessThan(10_000);
    // The search for a comment of its own.
    expect(sent(`GET ${issue}/comments?per_page=100`).map(({ call }) => call?.class)).toEqual(['work']);
  });

  it('refuses nothing that the start itself reads: the ticket, and the one that has to be merged before it', () => {
    expect(happened.planning).toEqual({});
    // Refused, it would say that the ticket or its merge could not be checked, and the agent would not start.
    expect(happened.startCheck).toEqual({ read: [BEFORE_IT], waits: [expect.stringContaining('is not merged yet')] });
    const reads = [...sent(`GET ${issue}`).filter(({ by }) => !by.includes('findAppIssueComment')), ...sent(`GET /repos/${FIRST}/issues/${BEFORE_IT.slice(4)}`), ...sent(`GET /repos/${FIRST}/pulls`)];
    expect(reads.length).toBeGreaterThanOrEqual(4);
    expect(new Set(reads.map(({ call }) => call?.class))).toEqual(new Set(['deliberate']));
  });

  it('starts one agent for each source and answers it', () => {
    expect([...happened.launched.keys()].sort()).toEqual(['ENG-42', 'JIR-1', `STA-${TICKET}`, 'STB-3', 'STB-4', 'US100']);
    expect(happened.receipts).toEqual({
      github: 200, linear: { kind: 'ack' }, slack: { kind: 'ack' }, 'google-chat': { kind: 'ack' }, jira: { status: 202, body: { outcome: 'started', issue: 'JIR-1' } }, rally: 'read',
    });
    expect([...happened.answers.keys()].sort()).toEqual(['google-chat', 'jira', 'linear', 'rally', 'slack']);
    expect(happened.answers.get('jira')).toEqual([expect.stringMatching(/JIR-1.*starting/)]);
    // A chat says that work began, and then only what went wrong. Its message is with the agent.
    expect(happened.answers.get('slack')).toEqual(['Overdeck works on STB-3. The result is posted here.']);
    expect(happened.answers.get('google-chat')).toEqual(['Overdeck works on STB-4. The result is posted here.']);
    expect([...happened.told].sort()).toEqual(['agent-stb-3', 'agent-stb-4']);
  });

  it('reads the deployment of a message', () => {
    const reads = sent(`GET /repos/${FIRST}/deployments/${DEPLOYMENT}`);
    expect(reads.length).toBeGreaterThanOrEqual(2);
    expect(new Set(reads.map(({ call }) => call?.class))).toEqual(new Set(['work']));
  });

  it('refuses no step of a request: only what the start looks at by itself', () => {
    expect(happened.refused.filter((caller) => !OWN_LOOKS.includes(caller))).toEqual([]);
  });
});
