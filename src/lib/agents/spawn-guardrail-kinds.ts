/**
 * The spawn guardrail warning kinds a start request can acknowledge
 * (PAN-3977), and the subset an unattended caller may acknowledge.
 *
 * A leaf module: `POST /api/agents` (`dashboard/server/routes/agents/shared.ts`)
 * decides with these, and both planning hand-off senders — complete-planning's
 * first request and deacon-lite's deferred retry (PAN-4710) — send the same
 * acknowledgement from here without importing the route module.
 */

/** The warning kinds a start request can acknowledge one by one. Critical warnings have no kind: nothing acknowledges them. */
export const SPAWN_GUARDRAIL_WARNING_KINDS = [
  'memory_tight',
  'agent_count_high',
  'agent_count_ceiling',
  'leaked_specialists',
  'cpu_saturated',
] as const;
export type SpawnGuardrailWarningKind = typeof SPAWN_GUARDRAIL_WARNING_KINDS[number];

/**
 * What an unattended caller (the planning auto-handoff and its deferred
 * retry) may acknowledge. Tight RAM and a high agent count below the ceiling
 * only. The ceiling, leaked specialists and CPU saturation (PAN-4311) need an
 * operator, so a deferred handoff waits them out and retries.
 */
export const AUTOMATIC_SPAWN_GUARDRAIL_ACKNOWLEDGEMENT: readonly SpawnGuardrailWarningKind[] = [
  'memory_tight',
  'agent_count_high',
];
