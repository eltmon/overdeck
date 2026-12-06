/**
 * PAN-5754 D-7: the closed table of forwarded `pan` verbs, concatenated from the family files.
 * A verb not here is never forwarded: an isolated agent runs it locally with its agent token.
 */
import { VERBS as CORE } from './core.js';
import { VERBS as MESSAGING } from './messaging.js';
import { VERBS as MISC } from './misc.js';
import { VERBS as PLANNING } from './planning.js';
import { VERBS as REVIEW } from './review.js';
import { VERBS as SWARM } from './swarm.js';
import type { SelfCliVerb } from './types.js';

export type { SelfCliFlagKind, SelfCliVerb } from './types.js';
export { ALL_ISOLATED_ROLES } from './types.js';

export const SELF_CLI_VERBS: readonly SelfCliVerb[] = [...CORE, ...MESSAGING, ...PLANNING, ...REVIEW, ...SWARM, ...MISC];

/** The row whose prefix is the longest prefix of `argv`, or null. */
export function matchSelfCliVerb(argv: readonly string[], verbs: readonly SelfCliVerb[] = SELF_CLI_VERBS): SelfCliVerb | null {
  let best: SelfCliVerb | null = null;
  for (const row of verbs) {
    if (row.prefix.length > argv.length) continue;
    if (!row.prefix.every((word, index) => argv[index] === word)) continue;
    if (best === null || row.prefix.length > best.prefix.length) best = row;
  }
  return best;
}
