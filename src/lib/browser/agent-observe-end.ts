/**
 * Ends what an agent changed or started on a tab (PAN-6043 PRD D-17).
 *
 * `ENVIRONMENT_ENDERS` undo what changes the page itself (offline, headers, location, media,
 * credentials, intercept rules); they run when a person takes control. `OBSERVATION_ENDERS`
 * discard what only watches the page (a HAR capture, a recording). `endAgentObservations` runs
 * both lists when the claim that created them ends. The observe routes fill the lists, so this
 * module, `tab-control.ts` and `agent-sessions.ts` import no feature module.
 */
import type { ServerTab } from './host-types.js';

export type TabEnder = (tab: ServerTab) => Promise<void>;

export const ENVIRONMENT_ENDERS: TabEnder[] = [];
export const OBSERVATION_ENDERS: TabEnder[] = [];

const runAll = async (enders: readonly TabEnder[], tab: ServerTab) => {
  await Promise.all(enders.map((end) => end(tab).catch(() => undefined)));
};

/** A person took control: the page must stop being offline, intercepted or otherwise changed. */
export async function endAgentEnvironment(tab: ServerTab): Promise<void> {
  await runAll(ENVIRONMENT_ENDERS, tab);
}

/** The claim ended (release, close, idle sweep): undo the environment and discard captures and recordings. */
export async function endAgentObservations(tab: ServerTab): Promise<void> {
  await runAll([...ENVIRONMENT_ENDERS, ...OBSERVATION_ENDERS], tab);
}
