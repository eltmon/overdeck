// ─── Plan capacity (PAN-6056 WI-17, FR-14) ──────────────────────────────────
//
// Each plan's capacity weight, shared by the server and the dashboard: the
// relative allowance a pooled Limits bar weights its accounts by. Provider
// names and "Manage usage" URLs live in src/lib/plan-usage/providers.ts.
// `source` says how a fact is known: `published` (the vendor documents it) or
// `inferred` (observed or taken from an open-source client). A plan missing
// from PLAN_CAPACITY weighs 1 and the Usage page labels it inferred.

export interface CapacityEntry {
  provider: "claude" | "codex"
  /** The plan label S1 reports (`claudePlanLabel`, `codexPlanLabel`). */
  plan: string
  session: number
  weekly: number
  sourceUrl: string
  source: "published" | "inferred"
}

export const PLAN_CAPACITY: readonly CapacityEntry[] = [
  { provider: "claude", plan: "Pro", session: 1, weekly: 1, sourceUrl: "https://claude.com/pricing", source: "published" },
  { provider: "claude", plan: "Max 5x", session: 5, weekly: 5, sourceUrl: "https://claude.com/pricing", source: "published" },
  { provider: "claude", plan: "Max 20x", session: 20, weekly: 20, sourceUrl: "https://claude.com/pricing", source: "published" },
  { provider: "codex", plan: "Plus", session: 1, weekly: 1, sourceUrl: "https://github.com/pingdotgg/t3code", source: "inferred" },
  { provider: "codex", plan: "Pro 100", session: 5, weekly: 5, sourceUrl: "https://github.com/pingdotgg/t3code", source: "inferred" },
  { provider: "codex", plan: "Pro 200", session: 20, weekly: 20, sourceUrl: "https://github.com/pingdotgg/t3code", source: "inferred" },
]

/** The capacity entry for a provider's plan, or null when the plan is unknown. */
export function capacityEntry(provider: string, plan: string | null): CapacityEntry | null {
  if (plan === null) return null
  return PLAN_CAPACITY.find((entry) => entry.provider === provider && entry.plan === plan) ?? null
}

/** A plan's weight for a window kind; an unknown plan or a kind other than session/weekly weighs 1. */
export function capacityWeight(provider: string, plan: string | null, kind: string): number {
  const entry = capacityEntry(provider, plan)
  if (!entry) return 1
  if (kind === "session") return entry.session
  if (kind === "weekly") return entry.weekly
  return 1
}
