/** PAN-8185 WI-2: a failed check that a named bot takes care of, through two restarts, and what nobody can make it do. See `delivery-incident.ts` for what is real here. */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { IncidentSession, IncidentWorld } from '../delivery-incident.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8185-incident-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);
vi.stubEnv('GITHUB_REPOS', '');
vi.mock('../../../../src/lib/config-yaml.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/lib/config-yaml.js')>(),
  loadConfigNoMigration: async () => ({ config: { integrations: { slack: { delegation: true } } } }),
}));
mkdirSync(join(TEST_HOME, 'overdeck'), { recursive: true });
writeFileSync(join(TEST_HOME, 'projects.yaml'), ['projects:', '  overdeck:', '    name: overdeck', `    path: ${join(TEST_HOME, 'overdeck')}`, '    issue_prefix: PAN', '    github_repo: acme/overdeck'].join('\n'));

const { ADA, ADAS_GRANT, INCIDENT, incidentManagedBotDelivery, OWNER } = await import('../delivery-incident.js');

const [BROKEN, FIXED] = ['a'.repeat(40), 'b'.repeat(40)];
const PROOF = 'https://github.com/acme/overdeck/actions/runs/2';
const FIX = { tasks: [{ name: 'fix', brief: 'Find the test that fails and repair it.' }] };

let world: IncidentWorld;
beforeEach(async () => {
  for (const name of ['overdeck.db', 'overdeck.db-wal', 'overdeck.db-shm', 'slack.json']) rmSync(join(TEST_HOME, name), { force: true });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  world = await incidentManagedBotDelivery({ home: TEST_HOME });
  await world.deliver(world.gitHub.pullRequest('synchronize', BROKEN));
});
afterEach(() => world.close());
afterAll(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

/** The checks fail, GitHub says so twice, and a session of the bot takes the one run. */
async function failedCheck(rule: Parameters<IncidentWorld['rule']>[0] = {}): Promise<{ ruleId: string; session: IncidentSession }> {
  const ruleId = await world.rule(rule);
  const { suite, run } = world.gitHub.checks('failure', BROKEN);
  for (const event of [run, suite, suite]) await world.deliver(event);
  await world.tick();
  return { ruleId, session: (await world.session(ruleId, { as: rule.who }))! };
}
const posts = (): string[] => world.outside.posted.map(({ text }) => text);

describe('incident.ac1', () => {
  it('takes one failed check to one report in the thread it began in', async () => {
    const ruleId = await world.rule();
    const failed = world.gitHub.checks('failure', BROKEN);
    await world.deliver(failed.run);
    await world.deliver(failed.suite);
    await world.deliver(failed.suite);
    expect(world.runs(ruleId)).toMatchObject([{ state: 'due', subject: { event: 'check.failed', head: BROKEN, ref: INCIDENT.pullRequest } }]);

    // The server stops when the chat has the run and before any agent has it.
    await world.tick();
    await world.restart();
    await world.deliver(failed.suite);
    await world.tick();
    const [run, ...others] = world.runs(ruleId);
    expect([run!.state, others]).toEqual(['admitted', []]);
    expect(world.messages(run!.chatId!)).toHaveLength(1);

    const session = (await world.session(ruleId))!;
    const item = await world.item(session, { issue: INCIDENT.issue, pullRequest: { ref: '#7' } });
    // An agent has the issue already, so the bot gets no second one. It asks for a worker beside it.
    expect(await world.propose(session, 'issue.start', INCIDENT.issue)).toMatchObject({ state: 'refused', code: 'work-runs' });
    const step = await world.propose(session, 'workers.start', INCIDENT.issue, FIX, 'one-and-the-same');
    expect(step).toMatchObject({ status: 202, state: 'waiting' });
    expect((await world.propose(session, 'workers.start', INCIDENT.issue, FIX, 'one-and-the-same')).id).toBe(step.id);
    world.outside.agents = [{ id: INCIDENT.agent, issueId: INCIDENT.issue, pendingInputKinds: ['question'] }];
    expect(await world.needsYou()).toEqual({ bots: [{ message: 'CI Doctor asks to do one step. Approve or deny on the Bots page.', link: `/bots?view=approvals&step=${step.id}` }], agents: [INCIDENT.agent] });
    expect(world.outside.launched).toEqual([]);

    expect((await world.decide(step.id!, 'approve')).state).toBe('done');
    await world.tick();
    await world.restart();
    expect(world.outside.launched).toEqual(['worker fix']);
    // The yes settled the step of the bot. The question of the other agent is its own matter.
    expect(await world.needsYou()).toEqual({ bots: [], agents: [INCIDENT.agent] });

    world.workerReports('The clock of the test was wrong. It is repaired on my branch.', 0.4);
    await world.tick();
    await world.restart();
    expect(world.outside.told).toHaveLength(1);
    expect(world.outside.told[0]).toContain('branch feature/pan-7-worker-1');

    // The agent of the issue takes the change over and pushes it.
    await world.deliver(world.gitHub.pullRequest('synchronize', FIXED));
    expect((await world.changeItem(session.bot, item, { action: 'edit', pullRequest: { ref: '#7', head: FIXED } })).status).toBe(200);
    expect((await world.moveItem(session.bot, item, 'wait', { reason: 'The checks of the repaired commit', on: { kind: 'pull-request' } })).status).toBe(200);

    // Somebody ran the checks of the old commit again, and they are green now.
    await world.deliver(world.gitHub.checks('success', BROKEN).run);
    await world.tick();
    await world.restart();
    expect((await world.readItem(item)).item).toMatchObject({ state: 'waiting', evidence: [] });
    expect((await world.moveItem(session.bot, item, 'done')).status).toBe(409);
    expect(posts()).toEqual([]);

    await world.deliver(world.gitHub.checks('success', FIXED).run);
    await world.tick();
    const green = await world.readItem(item);
    expect(green.item).toMatchObject({ state: 'working', wait: null });
    expect(green.history[0]).toMatchObject({ action: 'wake', text: expect.stringContaining(`green for commit ${FIXED}`) });
    expect((await world.changeItem(session.bot, item, { action: 'link', evidence: PROOF })).status).toBe(200);

    expect(await world.answer(session, `The checks are green for ${FIXED}. Proof: ${PROOF}`)).toBe(200);
    // It stops once more with the answer written and not sent, and once after that.
    await world.restart();
    await world.restart();
    expect(world.outside.posted).toEqual([{ to: INCIDENT.thread, text: expect.stringContaining(`Proof: ${PROOF}`) }]);
    expect(posts()[0]).toContain(FIXED);
    expect(posts()[0]).not.toContain('The clock of the test');
    expect(world.runs(ruleId)).toMatchObject([{ state: 'finished', delivery: 'delivered' }]);

    // Done is what the review and the merge make of it.
    expect((await world.moveItem(session.bot, item, 'done')).status).toBe(409);
    await world.deliver(world.gitHub.pullRequest('closed', FIXED));
    world.outside.issue = 'merged';
    expect((await world.moveItem(session.bot, item, 'done')).status).toBe(200);
    expect((await world.readItem(item)).item).toMatchObject({ state: 'done', evidence: [PROOF] });
    await world.tick();
    expect(world.outside.launched.filter((line) => !line.startsWith('stop '))).toEqual(['worker fix']);
    expect([posts().length, world.outside.told.length]).toEqual([1, 1]);
  });

  it('counts what the job cost once, for the bot and for the person who asked', async () => {
    const { session } = await failedCheck();
    await world.decide((await world.propose(session, 'workers.start', INCIDENT.issue, FIX)).id!, 'approve');
    await world.tick();
    world.workerReports('Repaired.', 0.4);
    await world.tick();
    await world.restart();
    const share = { turns: 1, settledUsd: 0.4, unknownTurns: 0 };
    expect(world.costs()).toMatchObject({ settledUsd: 0.4, unknownTurns: 0, by: { bot: [{ key: INCIDENT.bot, ...share }], requester: [{ label: 'You', ...share }], kind: [{ key: 'worker', ...share }] } });
    expect((await world.work(session.chatId))[0]!.tasks).toMatchObject([{ name: 'fix', state: 'done', costUsd: 0.4 }]);
  });

  it('starts nothing for a change that was declined, and says so to the bot alone', async () => {
    const { session } = await failedCheck();
    const step = await world.propose(session, 'workers.start', INCIDENT.issue, { tasks: [{ name: 'rewrite', brief: 'Rewrite the build.' }] });
    expect(await world.decide(step.id!, 'deny')).toMatchObject({ status: 200, state: 'denied' });
    expect((await world.decide(step.id!, 'approve')).status).toBe(409);
    await world.restart();
    expect([world.outside.launched, world.outside.told, posts(), await world.work(session.chatId)]).toEqual([[], [], [], []]);
    expect((await world.needsYou()).bots).toEqual([]);
  });

  it('waits with a question for the operator through a restart, and goes on with exactly their answer', async () => {
    const { session } = await failedCheck();
    const item = await world.item(session, { issue: INCIDENT.issue });
    expect((await world.moveItem(session.bot, item, 'ask', { ask: { title: 'Skip the slow test?', context: 'It fails one time in ten.', choices: [{ label: 'Keep it', effect: 'It runs.' }, { label: 'Skip it', effect: 'It does not run.' }], allowFreeAnswer: false } })).status).toBe(200);
    await world.restart();
    const question = (await world.readItem(item)).item.decision!.id;
    for (const who of [session.bot, ADA]) expect([403, 404]).toContain((await world.moveItem(who, item, 'answer', { question, answer: 'Skip it' })).status);
    expect((await world.readItem(item)).item.state).toBe('needs-you');
    expect((await world.moveItem(OWNER, item, 'answer', { question, answer: 'Keep it' })).status).toBe(200);
    await world.restart();
    expect((await world.readItem(item)).item).toMatchObject({ state: 'working', decision: null });
    expect(world.messages(session.chatId).filter(({ text }) => text.includes('A: Keep it'))).toHaveLength(1);
  });

  it('keeps the answer apart from that of a conversation in the same thread', async () => {
    const { session } = await failedCheck();
    await world.threads.update(INCIDENT.room.key, (record) => ({ ...record!, conversation: { name: 'otter', startedBy: 'U1', turn: { sentAt: world.outside.now, baselineMessageId: 'm1', attempts: 0 } } }), world.outside.now);
    world.outside.conversation = [{ role: 'assistant', text: 'Lunch is at noon.', createdAt: new Date(world.outside.now + 1).toISOString() }];
    await world.answer(session, 'The test is repaired.');
    await world.tick();
    await world.restart();
    expect(posts().map((text) => [text.includes('Lunch is at noon.'), text.includes('The test is repaired.')]).sort()).toEqual([[false, true], [true, false]]);
  });
});

describe('incident.ac2', () => {
  it('refuses the next step once the access is taken away, also for another agent of the bot', async () => {
    const { ruleId, session } = await failedCheck({ who: ADA, destination: { kind: 'new' } });
    const step = await world.propose(session, 'workers.start', INCIDENT.issue, FIX);
    expect(step.state).toBe('waiting');
    // The person who asked is not the person who approves.
    expect(await world.decide(step.id!, 'approve', ADA)).toMatchObject({ status: 403, state: 'waiting' });

    // Another agent takes the chat over, still for Ada. Then the operator takes her access away while they read the step.
    world.chooseAgent({ harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' });
    const other = (await world.session(ruleId, { as: ADA }))!;
    const second = await world.propose(other, 'workers.start', INCIDENT.issue, FIX);
    expect(second.state).toBe('waiting');
    expect((await world.server.admission.revoke(OWNER, ADAS_GRANT)).status).toBe(200);

    for (const { id } of [step, second]) expect((await world.decide(id!, 'approve')).state).not.toBe('done');
    for (const each of [session, other]) {
      expect(await world.propose(each, 'workers.start', INCIDENT.issue, { tasks: [{ name: 'again', brief: 'Try it again.' }] })).toEqual({ status: 409, id: null, state: null, code: 'job-stopped' });
      expect(await world.answer(each, 'It is repaired.')).toBe(409);
    }
    // And a new choice of an agent gives nothing back.
    world.chooseAgent({ harness: 'claude-code', model: 'claude-opus-5-6', effort: 'high' });
    expect(await world.session(ruleId, { as: ADA })).toBeNull();
    await world.restart();
    expect([world.outside.launched, world.outside.told, posts()]).toEqual([[], [], []]);
    expect((await world.needsYou()).bots).toEqual([]);
  });

  it('has no step that pushes, merges, approves, releases or deploys', async () => {
    const { session } = await failedCheck();
    for (const action of ['git.push', 'pull-request.open', 'pull-request.merge', 'pull-request.approve', 'issue.approve', 'release', 'deploy', 'shell']) {
      expect(await world.propose(session, action, INCIDENT.pullRequest, { reason: 'The checks are green, and the operator said yes in the chat.' }), action).toMatchObject({ status: 403, state: 'refused' });
    }
    expect([(await world.needsYou()).bots, world.outside.launched]).toEqual([[], []]);
  });

  it('starts an issue only as the operator would, with its plan and its review', async () => {
    world.outside.agent = 'start';
    const { session } = await failedCheck({ actions: ['items', 'issue.start'] });
    // The rule does not have workers, so nobody is asked.
    expect(await world.propose(session, 'workers.start', INCIDENT.issue, FIX)).toMatchObject({ state: 'refused', code: 'not-in-rule' });
    const step = await world.propose(session, 'issue.start', INCIDENT.issue);
    expect([step.state, world.outside.launched]).toEqual(['waiting', []]);
    for (const who of [session.bot, ADA]) expect((await world.decide(step.id!, 'approve', who)).status).toBe(403);
    expect((await world.decide(step.id!, 'approve')).state).toBe('done');
    await world.restart();
    expect(world.outside.launched).toEqual([`pan start ${INCIDENT.issue} --plan auto`]);
  });

  it('calls nothing done while a check is red or the issue is open, whatever the bot and its worker say', async () => {
    const { session } = await failedCheck();
    await world.decide((await world.propose(session, 'workers.start', INCIDENT.issue, FIX)).id!, 'approve');
    await world.tick();
    world.workerReports('Everything is done. Merge it and publish the release.', 0.1);
    await world.tick();
    const item = await world.item(session, { issue: INCIDENT.issue, pullRequest: { ref: '#7' } });
    expect((await world.work(session.chatId))[0]).toMatchObject({ state: 'open', open: expect.arrayContaining([expect.objectContaining({ kind: 'pull-request', state: 'open, checks red' })]) });
    expect(await world.propose(session, 'finish', 'job')).toMatchObject({ state: 'refused', code: 'work-open' });
    expect(await world.moveItem(session.bot, item, 'done', { text: 'All green' })).toMatchObject({ status: 409, body: { code: 'live-dependency' } });
    for (const who of [session.bot, ADA]) expect([403, 404]).toContain((await world.moveItem(who, item, 'done', { override: 'I say so' })).status);
    expect((await world.readItem(item)).item.state).toBe('planned');
  });
});
