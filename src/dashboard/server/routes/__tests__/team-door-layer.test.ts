/** PAN-7885: the live deps of the team door. A start runs after the yes, outside every route, with the server's services. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ primary: true, spawned: vi.fn(), message: vi.fn(), audit: vi.fn(async () => undefined) }));

vi.mock('../../../../lib/boot-gates.js', async (original) => ({ ...(await original<object>()), hostsMachineLinks: () => mocks.primary }));
vi.mock('../../../../lib/access-tokens.js', async (original) => ({
  ...(await original<object>()),
  listActiveRecordsOfKind: () => [{ memberUserId: 'u-1', orgId: 'org-a' }],
}));
vi.mock('../../../../lib/teams/team-audit.js', async (original) => ({ ...(await original<object>()), appendTeamAudit: mocks.audit }));
vi.mock('../../team-access-live.js', () => ({
  liveTeamAccessDeps: () => ({
    effectiveRole: () => ({ fresh: true, linked: true, role: 'editor' }), projectExists: () => true, issueProject: () => 'alpha', agentIssue: () => 'ALP-1',
  }),
}));
vi.mock('../../services/approval-gate-facts.js', () => ({
  describeTarget: (target: object) => ({ ...target, issueTitle: null, issueUrl: null, conversationTitle: null, projectName: null, ended: false, model: null, plan: null }),
  othersCanWrite: async () => true,
}));
vi.mock('../agents/spawn-issue.js', async () => {
  const { ReadModelService } = await import('../../read-model.js');
  const { jsonResponse } = await import('../../http-helpers.js');
  return {
    spawnIssueAgentForRoute: (input: unknown) => Effect.gen(function* () {
      mocks.spawned(input, yield* ReadModelService);
      return jsonResponse({ error: 'ALP-1 has no plan yet.' }, { status: 422 });
    }),
  };
});
vi.mock('../agents/messaging.js', () => ({ handleAgentMessage: mocks.message }));

const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { ReadModelService } = await import('../../read-model.js');
const { jsonResponse } = await import('../../http-helpers.js');
const { approvalGate: gate } = await import('../../services/approval-gate.js');
const { admitTeamRequest, startText } = await import('../../services/team-door.js');
const { teamDoorLayer } = await import('../team-door-layer.js');

const PAGE = { kind: 'root-session' } as never;
const READ_MODEL = { name: 'the read model of this server' };
const ASKED = { member: { tokenId: 'tok-1', userId: 'u-1', orgId: 'org-a', login: 'mate' }, projectKey: 'alpha', issueId: 'ALP-1', requestPath: '/x' };
const oldHome = process.env.OVERDECK_HOME;
let home: string;
let runtime: ManagedRuntime.ManagedRuntime<never, never>;

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  closeOverdeckDatabase();
  home = mkdtempSync(join(tmpdir(), 'pan-7885-layer-'));
  process.env.OVERDECK_HOME = home;
  mocks.primary = true;
  runtime = ManagedRuntime.make(teamDoorLayer.pipe(Layer.provide(Layer.succeed(ReadModelService, READ_MODEL as never))) as Layer.Layer<never>);
});

afterEach(async () => {
  await gate.idle();
  await runtime.dispose();
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  if (oldHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
});

const approve = async () => {
  const [entry] = ((await gate.list(PAGE)).body as { entries: Array<{ id: string; revision: number }> }).entries;
  return gate.approve(PAGE, entry!.id, { revision: entry!.revision });
};

it('runs an approved start with the services of the server, and the card gets the reason of the spawn door', async () => {
  await runtime.runPromise(Effect.void);
  await admitTeamRequest({ ...ASKED, kind: 'start', agentId: null }, startText('ALP-1'), 'ed');
  expect(mocks.spawned).not.toHaveBeenCalled();
  expect(await approve()).toMatchObject({ status: 502, body: { error: 'Not sent: ALP-1 has no plan yet.' } });
  expect(mocks.spawned).toHaveBeenCalledExactlyOnceWith({ body: { issueId: 'ALP-1' }, internalRequest: false, startedBy: 'operator:member:u-1' }, READ_MODEL);
});

it('delivers an approved message with every composer command refused', async () => {
  await runtime.runPromise(Effect.void);
  mocks.message.mockResolvedValue(jsonResponse({ success: true }));
  await admitTeamRequest({ ...ASKED, kind: 'message', agentId: 'agent-alp-1' }, 'please rebase', 'ed');
  expect((await approve()).status).toBe(200);
  const [agentId, text, confirmation, options] = mocks.message.mock.calls[0]!;
  expect([agentId, text, confirmation, options.from.sender]).toEqual(['agent-alp-1', 'please rebase', undefined, { id: 'member:mate' }]);
  expect(options.authorizeComposerCommand()).toBe(false);
});

it('registers no door in a peer dashboard, so nothing of a member is kept there', async () => {
  mocks.primary = false;
  await runtime.runPromise(Effect.void);
  await expect(admitTeamRequest({ ...ASKED, kind: 'start', agentId: null }, startText('ALP-1'), 'ed')).rejects.toThrow();
});
