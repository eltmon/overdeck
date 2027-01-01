/**
 * Everything that can be given work, as one caller sees it (PAN-8207).
 *
 * The candidates come from their own records on each read: the roles of this computer, the managed bots of
 * `services/managed-bots/identity-directory.ts` (PAN-8186), and the registered external agents. The tags
 * come from `src/lib/fleet/tags-catalog.ts`, and `write:<vendor>` from `src/lib/fleet/owner-assign.ts` (PAN-8213)
 * alone. What a caller may see and use is decided here from the credential, by the rules of the doors that start
 * the work:
 *
 * - A role: everybody but a teammate sees it. Only `worker` takes work from others; it needs the scope of
 *   `POST /api/workers`, and a linked computer has a door of its own.
 * - A bot: whoever may read the bots sees it, a teammate only with a grant. Work needs the right `request`.
 * - An external agent: the operator, an admin and the agents of this computer (`routes/a2a-workers.ts`).
 *
 * A role or an external agent whose limit this computer keeps comes with how busy it is (PAN-8212), and never with whose jobs those are.
 *
 * The session of a managed bot gets nothing: it reaches others through its job.
 */
import type { DelegationTarget, ManagedBotEntry, TargetReachability } from '@overdeck/contracts';

import { scopeSatisfies } from '../../../lib/access-tokens.js';
import { ensureEnvironmentIdentity } from '../../../lib/environment-identity.js';
import { writeTags } from '../../../lib/fleet/owner-assign.js';
import { type MatchPolicy, type MatchRequest, type MatchResult, resolveMatch } from '../../../lib/fleet/match-resolve.js';
import type { PolicyTarget } from '../../../lib/fleet/policy-compile.js';
import { LOCAL_WORKERS, queueLoadOf } from '../../../lib/fleet/queue-admit.js';
import { catalogTags, type TagEditor, type TargetAccess, type TargetCandidate } from '../../../lib/fleet/tags-catalog.js';
import { isolatedCallerOf } from '../isolated-agent-fence.js';
import { credentialScopes, type DashboardCredential } from '../routes/dashboard-auth.js';
import { listRegisteredSpecialists, type WorkTarget } from './agent-directory-external.js';
import { admissionManagedBotAuthority, type ManagedBotAdmission, type ManagedBotCaller } from './managed-bots/authority-admission.js';
import { directoryManagedBotIdentity } from './managed-bots/identity-directory.js';

/** `takesWork`: somebody can hand it a task. Overdeck starts the others itself, at their step of an issue. */
const LOCAL_ROLES: ReadonlyArray<{ role: string; does: string; takesWork?: true }> = [
  { role: 'worker', does: 'Does one task for the agent or person that asked, and reports back.', takesWork: true },
  { role: 'work', does: 'Builds an issue from its plan.' },
  { role: 'plan', does: 'Writes the plan of an issue.' },
  { role: 'review', does: 'Reviews a pull request.' },
  { role: 'test', does: 'Runs the tests of a pull request.' },
  { role: 'strike', does: 'Fixes one urgent problem without the usual pipeline.' },
  { role: 'sequencer', does: 'Puts the backlog in order.' },
  { role: 'knowledge', does: 'Keeps the knowledge bundle of a project up to date.' },
  { role: 'flywheel', does: 'Picks the next issues and follows them until they are merged.' },
];

const BOT_REACHABILITY: Readonly<Record<ManagedBotEntry['availability'], TargetReachability>> = {
  available: 'reachable', connecting: 'connecting', unavailable: 'unreachable', 'not-linked': 'not-linked',
};

export interface TargetDirectoryDeps {
  now: () => number;
  self: () => Promise<{ environmentId: string; label: string }>;
  listBots: () => Promise<ManagedBotEntry[]>;
  listSpecialists: typeof listRegisteredSpecialists;
  admission: Pick<ManagedBotAdmission, 'identify' | 'rightsAt'>;
  isIsolated: (credential: DashboardCredential) => boolean;
}

export interface TargetDirectory {
  /** Every target, whoever asks. For Overdeck itself: `tags-import.ts` finds the names of a registry in it. */
  candidates(): Promise<WorkTarget[]>;
  /** Every target with its tags, to check the fleet policy (PAN-8209). For Overdeck itself: no caller gets it as it is. */
  policyTargets(): Promise<PolicyTarget[]>;
  /** The targets this caller may see. */
  list(credential: DashboardCredential | null): Promise<DelegationTarget[]>;
  /** Who gets a piece of work, of the targets this caller may see now (PAN-8208). It starts nothing. */
  match(credential: DashboardCredential | null, request: MatchRequest, policy?: MatchPolicy): Promise<MatchResult>;
  /** The operator behind this credential, or null when it may not edit tags. */
  editor(credential: DashboardCredential | null): Promise<TagEditor | null>;
}

const NOT_GRANTED = 'You have no grant to give it work. The operator of this Overdeck can.';

export function buildTargetDirectory(deps: TargetDirectoryDeps = defaultTargetDirectoryDeps()): TargetDirectory {
  async function candidates(): Promise<WorkTarget[]> {
    const { environmentId, label } = await deps.self();
    const ownerId = `operator:${environmentId}`;
    const [bots, specialists] = await Promise.all([deps.listBots(), deps.listSpecialists(ownerId, deps.now())]);
    return [
      ...LOCAL_ROLES.map(({ role, does, takesWork }): WorkTarget => ({
        id: `${environmentId}/role:${role}`, kind: 'role', hostId: environmentId, hostLabel: label, name: role, aliases: [`role:${role}`], ownerId, description: does, reachability: 'reachable',
        closed: takesWork ? null : 'Overdeck starts this role itself. Give work to a worker.', ...(takesWork ? { queue: LOCAL_WORKERS } : {}),
      })),
      ...bots.map((bot): TargetCandidate => ({
        id: bot.qualifiedId, kind: 'bot', hostId: bot.hostId, hostLabel: bot.hostLabel, name: bot.name, aliases: [bot.id, bot.handle, `@${bot.handle}`], ownerId: bot.ownerId, description: bot.purpose || null,
        reachability: BOT_REACHABILITY[bot.availability], closed: bot.status === 'active' ? null : `The bot is ${bot.status}.`,
      })),
      ...specialists,
    ];
  }

  function accessOf(credential: DashboardCredential, caller: ManagedBotCaller, target: TargetCandidate): TargetAccess {
    const scopes = credentialScopes(credential);
    const member = caller.principal.kind === 'member';
    const allowed = (granted: boolean): TargetAccess => ({ visible: true, denied: granted ? null : NOT_GRANTED });
    switch (target.kind) {
      case 'role': return member ? { visible: false } : allowed(caller.principal.kind !== 'machine' && scopeSatisfies(scopes, 'operate'));
      case 'bot': {
        const rights = deps.admission.rightsAt(caller, target.id.slice(target.hostId.length + 1));
        if (member ? !rights.includes('request') && !rights.includes('view') : deps.isIsolated(credential) || !scopeSatisfies(scopes, 'read:state')) return { visible: false };
        return allowed(rights.includes('request'));
      }
      case 'a2a': {
        const ours = caller.principal.kind === 'agent' || caller.principal.kind === 'operator';
        return ours || scopeSatisfies(scopes, 'admin') ? allowed(ours && scopeSatisfies(scopes, 'operate')) : { visible: false };
      }
    }
  }

  async function list(credential: DashboardCredential | null): Promise<DelegationTarget[]> {
    const caller = credential === null ? null : await deps.admission.identify({ via: 'credential', credential });
    if (credential === null || caller === null || caller.parentJobId !== null) return [];
    const everything = await candidates();
    const lines = new Map(everything.flatMap(({ id, queue }) => (queue ? [[id, queue] as const] : [])));
    return catalogTags.list(everything, (target) => accessOf(credential, caller, target), writeTags(deps.now())).map((target) => {
      const queue = lines.get(target.id);
      return queue ? { ...target, load: queueLoadOf(queue) } : target;
    });
  }

  async function policyTargets(): Promise<PolicyTarget[]> {
    const everything = await candidates();
    const starts = new Set(LOCAL_ROLES.flatMap(({ role, takesWork }) => (takesWork ? [role] : [])));
    return catalogTags.list(everything, () => ({ visible: true, denied: null }), writeTags(deps.now()))
      .map(({ id, kind, name, hostLabel, tags }) => ({ id, kind, name, hostLabel, tags: tags.map(({ tag }) => tag), takesWork: kind === 'a2a' || (kind === 'role' && starts.has(name)) }));
  }

  return {
    candidates,
    policyTargets,
    list,
    match: async (credential, request, policy) => resolveMatch(request, await list(credential), policy),

    async editor(credential) {
      const caller = credential === null ? null : await deps.admission.identify({ via: 'credential', credential });
      if (caller?.principal.kind !== 'operator') return null;
      return caller.own?.includes('administer') ? { id: caller.principal.id, label: caller.principal.label, administers: true } : null;
    },
  };
}

function defaultTargetDirectoryDeps(): TargetDirectoryDeps {
  const bots = directoryManagedBotIdentity();
  return {
    now: Date.now,
    self: ensureEnvironmentIdentity,
    // Overdeck reads its own directory here; `accessOf` decides what the caller gets of it.
    listBots: async () => ((await bots.list({ kind: 'internal-token' })).body as { bots: Array<{ kind: string }> }).bots.filter((bot): bot is ManagedBotEntry => bot.kind === 'managed'),
    listSpecialists: listRegisteredSpecialists,
    admission: admissionManagedBotAuthority(),
    isIsolated: (credential) => isolatedCallerOf(credential) !== null,
  };
}
