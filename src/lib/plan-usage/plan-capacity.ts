/**
 * plan-usage/plan-capacity.ts — per-provider plan facts (PAN-6054, FR-14).
 *
 * The table lives in `packages/contracts/src/plan-capacity.ts` since PAN-6056
 * so the dashboard can weight pooled Limits bars with it; this module
 * re-exports it for the server's existing importers.
 */
export {
  PLAN_CAPACITY,
  PLAN_USAGE_PROVIDERS,
  capacityEntry,
  capacityWeight,
  type CapacityEntry,
  type PlanUsageProviderInfo,
} from '@overdeck/contracts';
