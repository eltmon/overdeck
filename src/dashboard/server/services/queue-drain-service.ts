/**
 * The one `drainQueue` of this home (PAN-8212). `main.ts` starts it, and never in a peer dashboard, which shares the database.
 *
 * `mayStart` asks for the credential that the job came with, as it is now: a token that was revoked or has ended, and one that may not
 * start work any more, start nothing. `again` is what only the door of the job knows: the match by capabilities with the targets and the
 * policy of now (PAN-8208, PAN-8209), and for the worker of a bot its work and its money (PAN-8191). Nothing here approves anything.
 */
import { applyPolicy } from '../../../lib/fleet/policy-apply.js';
import { confirmMatch, refusesAtWorkerDoor } from '../../../lib/fleet/match-guard.js';
import { drainQueue, type QueueDrainDeps, type WaitingJob } from '../../../lib/fleet/queue-drain.js';
import { credentialNow } from '../queue-grant.js';
import { refuseWaitingA2a } from '../routes/a2a-workers.js';
import { buildTargetDirectory, type TargetDirectory } from './agent-directory-targets.js';
import type { ManagedBotWorkSupervision } from './managed-bots/work-supervise.js';

export interface QueueChecksDeps {
  confirmWork: ManagedBotWorkSupervision['confirmWaiting'];
  credential?: typeof credentialNow;
  refuseA2a?: typeof refuseWaitingA2a;
  directory?: Pick<TargetDirectory, 'list' | 'policyTargets'>;
}

export function queueChecks({ confirmWork, credential = credentialNow, refuseA2a = refuseWaitingA2a, directory = buildTargetDirectory() }: QueueChecksDeps): Required<Pick<QueueDrainDeps, 'mayStart' | 'again'>> {
  return {
    async mayStart({ kind, issueId, recheck }: WaitingJob) {
      const asker = credential(recheck?.grant ?? null);
      if (asker === null) return { code: 'access-lost', text: 'The access of whoever asked was taken away or has ended while the work waited. Nothing was started or sent.' };
      return kind === 'a2a' ? refuseA2a(asker, issueId) : null;
    },

    async again({ issueId, work, recheck }: WaitingJob) {
      const confirmBot = async (): Promise<void> => { if (work) await confirmWork(work); };
      const match = recheck?.match;
      if (!match) return { confirm: confirmBot };
      const policy = await applyPolicy({ issueId, task: match.taskType }, { directory: directory.policyTargets });
      const tags = [...new Set([...match.tags, ...policy.requires])].sort();
      return {
        policy,
        async confirm() {
          // First whatever can only refuse. The other one sets money aside.
          await confirmMatch({ ...match, tags }, refusesAtWorkerDoor(match.localOptions, match.freshContext), {
            targets: async () => directory.list(credential(recheck.grant)), policy: () => policy.match,
          });
          await confirmBot();
        },
      };
    },
  };
}

export const delegationQueue = (confirmWork: QueueChecksDeps['confirmWork']) => drainQueue(queueChecks({ confirmWork }));
