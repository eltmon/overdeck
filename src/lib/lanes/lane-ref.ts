/**
 * PAN-6258: how a lane route turns its `:name` segment into a conversation name.
 *
 * A lane is addressed by its conversation name or by its agent form `conv-<name>`.
 * Every lane door strips exactly one leading `conv-`, and a door that checks
 * provenance checks the name this returns, which is the name it acts on.
 * No imports: the agent fence (`link-fence.ts`) reads it synchronously.
 */

/** The agent-id prefix of a conversation; a lane name never starts with it (owner-launch.ts). */
export const LANE_REF_PREFIX = 'conv-';

/** `'conv-foo'` → `'foo'`; `'conv-conv-foo'` → `'conv-foo'`; anything else unchanged. Case-sensitive. */
export function laneNameOfRef(ref: string): string {
  return ref.startsWith(LANE_REF_PREFIX) ? ref.slice(LANE_REF_PREFIX.length) : ref;
}

/** The ref that resolves to `name` exactly once: `'foo'` → `'foo'`; `'conv-foo'` → `'conv-conv-foo'`. */
export function laneRefOfName(name: string): string {
  return name.startsWith(LANE_REF_PREFIX) ? `${LANE_REF_PREFIX}${name}` : name;
}
