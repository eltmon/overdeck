/**
 * PAN-6523: channels slice. A synthetic Slack envelope v2 (app mention)
 * through the real decodeDelegation and a real IntegrationLedgerStore on a
 * temp path (D-13). This slice does not run the machine-side Slack handler
 * (PAN-6601), so its path stops at the shared contract boundary (D-4); the pending
 * check below records that rather than claiming an unobserved path passed. See
 * docs/PIPELINE-GATES.md, "Software factory pilot (PAN-6523)".
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { decodeDelegation, delegationKey, type DelegationCommand, type DelegationDecodeResult, type DelegationInstall } from '@overdeck/contracts';

import { IntegrationLedgerStore } from '../../../src/dashboard/server/services/integration-ledger.js';
import { redactionSentinel, type PilotSlice, type SliceCheck, type SliceOutcome } from '../factory-pilot.js';

const SENTINEL = redactionSentinel();
const TEAM_ID = 'T-PILOT-1';
const ACTOR_ID = 'U-PILOT-1';
const CHANNEL = 'C0PILOT1';
const TS = '1700000000.000100';

/** D-7: a deterministic, counter-based UUID-v4-shaped id; never crypto randomness in a fixture. */
function deterministicIds(): () => string {
  let n = 0;
  return () => `00000000-0000-4000-8000-${String((n += 1)).padStart(12, '0')}`;
}

function mentionBody(teamId: string, actorId: string, text = `<@BOT1> start please ${SENTINEL}`): Record<string, unknown> {
  return { type: 'event_callback', team_id: teamId, event: { type: 'app_mention', user: actorId, channel: CHANNEL, ts: TS, text } };
}

function envelope(newId: () => string, now: number, overrides: { installationId?: string; actorId?: string; teamId?: string; actorInBody?: string } = {}) {
  const teamId = overrides.teamId ?? TEAM_ID;
  const actorInBody = overrides.actorInBody ?? ACTOR_ID;
  return {
    v: 2 as const,
    eventId: newId(),
    provider: 'slack' as const,
    installationId: overrides.installationId ?? teamId,
    receivedAt: now,
    actorId: overrides.actorId ?? actorInBody,
    body: JSON.stringify(mentionBody(teamId, actorInBody)),
  };
}

function install(startEnabled: boolean, installationId = TEAM_ID): DelegationInstall {
  return { provider: 'slack', installationId, capabilities: startEnabled ? { start: true, stop: true, steer: true } : {} };
}

function assertNoSentinelLeak(checks: readonly SliceCheck[]): void {
  for (const check of checks) {
    if (check.detail?.includes(SENTINEL)) throw new Error(`check "${check.name}" leaked the redaction sentinel in its detail`);
  }
}

async function enabledChecks(home: string, now: number): Promise<SliceCheck[]> {
  const ledger = new IntegrationLedgerStore(() => join(home, 'ledger.json'));
  const newId = deterministicIds();

  const env = envelope(newId, now);
  const decoded = decodeDelegation(env, install(true));
  const slackStartDecodes: SliceCheck =
    decoded.ok && decoded.command.action === 'start'
      ? { name: 'slack-start-decodes', status: 'pass' }
      : { name: 'slack-start-decodes', status: 'fail', detail: decoded.ok ? decoded.command.action : decoded.code };

  const firstApply = await ledger.apply(decoded, now);
  const secondApply = await ledger.apply(decoded, now);
  const auditAfterRedelivery = (await ledger.snapshot()).ledger.audit;
  const redeliveryIsDuplicate: SliceCheck =
    firstApply.length === 1 && secondApply.length === 0 && auditAfterRedelivery.length === 2
      ? { name: 'redelivery-is-duplicate', status: 'pass' }
      : { name: 'redelivery-is-duplicate', status: 'fail', detail: `${firstApply.length},${secondApply.length},${auditAfterRedelivery.length}` };

  // D-3: a GitHub-keyed command with the same provider event id gets its own key, because
  // delegationKey namespaces by provider and installation, not by event id alone.
  const slackCommand = decoded.ok ? decoded.command : null;
  let sameEventIdOtherProviderIsDistinct: SliceCheck;
  if (slackCommand) {
    const githubCommand: DelegationCommand = { ...slackCommand, provider: 'github', installationId: 'gh-install-1' };
    const githubResult: DelegationDecodeResult = { ok: true, command: githubCommand, disposition: 'run' };
    const githubApply = await ledger.apply(githubResult, now);
    sameEventIdOtherProviderIsDistinct =
      githubApply.length === 1 && delegationKey(githubCommand) !== delegationKey(slackCommand)
        ? { name: 'same-event-id-other-provider-is-distinct', status: 'pass' }
        : { name: 'same-event-id-other-provider-is-distinct', status: 'fail', detail: String(githubApply.length) };
  } else {
    sameEventIdOtherProviderIsDistinct = { name: 'same-event-id-other-provider-is-distinct', status: 'fail', detail: 'no_command' };
  }

  const auditBeforeRejections = (await ledger.snapshot()).ledger.audit.length;
  const spoofed = decodeDelegation(envelope(newId, now, { actorId: 'U-OTHER' }), install(true));
  await ledger.apply(spoofed, now);
  const auditAfterSpoofed = (await ledger.snapshot()).ledger.audit;
  const spoofedActorRejected: SliceCheck =
    !spoofed.ok && spoofed.code === 'spoofed_actor' && auditAfterSpoofed.length === auditBeforeRejections + 1 && auditAfterSpoofed.at(-1)?.outcome === 'rejected'
      ? { name: 'spoofed-actor-rejected', status: 'pass' }
      : { name: 'spoofed-actor-rejected', status: 'fail', detail: spoofed.ok ? 'ok' : spoofed.code };

  const crossInstall = decodeDelegation(envelope(newId, now, { installationId: 'other-team' }), install(true));
  await ledger.apply(crossInstall, now);
  const auditAfterCrossInstall = (await ledger.snapshot()).ledger.audit;
  const crossInstallRejected: SliceCheck =
    !crossInstall.ok && crossInstall.code === 'cross_install' && auditAfterCrossInstall.at(-1)?.outcome === 'rejected'
      ? { name: 'cross-install-rejected', status: 'pass' }
      : { name: 'cross-install-rejected', status: 'fail', detail: crossInstall.ok ? 'ok' : crossInstall.code };

  let releaseKeepsAudit: SliceCheck;
  if (slackCommand) {
    const key = delegationKey(slackCommand);
    const auditBeforeRelease = (await ledger.snapshot()).ledger.audit.length;
    await ledger.release(key);
    const auditAfterRelease = (await ledger.snapshot()).ledger.audit.length;
    const rerunApply = await ledger.apply(decoded, now);
    releaseKeepsAudit =
      auditAfterRelease === auditBeforeRelease && rerunApply.length === 1
        ? { name: 'release-keeps-audit', status: 'pass' }
        : { name: 'release-keeps-audit', status: 'fail', detail: `${auditBeforeRelease},${auditAfterRelease},${rerunApply.length}` };
  } else {
    releaseKeepsAudit = { name: 'release-keeps-audit', status: 'fail', detail: 'no_command' };
  }

  // D-4: this slice does not run Slack's machine-side handler; reported pending, never claimed passed.
  const slackMachineHandler: SliceCheck = { name: 'slack-machine-handler', status: 'pending', detail: 'machine-side handler not run by this slice' };

  return [
    slackStartDecodes,
    redeliveryIsDuplicate,
    sameEventIdOtherProviderIsDistinct,
    spoofedActorRejected,
    crossInstallRejected,
    releaseKeepsAudit,
    slackMachineHandler,
  ];
}

async function disabledChecks(home: string, now: number): Promise<SliceCheck[]> {
  const ledger = new IntegrationLedgerStore(() => join(home, 'ledger.json'));
  const newId = deterministicIds();

  const decoded = decodeDelegation(envelope(newId, now), install(false));
  const effects = await ledger.apply(decoded, now);

  const noCapabilitiesDashboard: SliceCheck =
    effects.length === 1 && effects[0]!.kind === 'dashboard'
      ? { name: 'no-capabilities-dashboard', status: 'pass' }
      : { name: 'no-capabilities-dashboard', status: 'fail', detail: effects[0]?.kind ?? 'none' };

  return [noCapabilitiesDashboard];
}

export const channelsSlice: PilotSlice = {
  name: 'channels',
  async run(ctx: { now: number }): Promise<SliceOutcome> {
    const enabledHome = await mkdtemp(join(tmpdir(), 'factory-pilot-channels-enabled-'));
    const disabledHome = await mkdtemp(join(tmpdir(), 'factory-pilot-channels-disabled-'));
    try {
      const enabled = await enabledChecks(enabledHome, ctx.now);
      const disabled = await disabledChecks(disabledHome, ctx.now);
      assertNoSentinelLeak([...enabled, ...disabled]);
      return { slice: 'channels', enabled, disabled, sideEffects: {} };
    } finally {
      await rm(enabledHome, { recursive: true, force: true });
      await rm(disabledHome, { recursive: true, force: true });
    }
  },
};
