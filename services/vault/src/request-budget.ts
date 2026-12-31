/**
 * How many requests one vault may make (PAN-4297 D-8): a bucket that refills over 30 days. It bounds what
 * one account can cost; a rate limit cannot, because a slow client that never stops costs just as much.
 */

const LIMITED_UNITS = 150_000;
const UNLIMITED_UNITS = 1_000_000;
/** So that a full bucket always covers an export of the whole vault. */
const UNITS_PER_OBJECT = 3;
const REFILL_MS = 30 * 24 * 60 * 60 * 1000;
const RETRY_UNITS = 100;
const MIB = 1024 * 1024;

/** Units are charged in blocks of at least this many, and spent from memory (see `VaultHost.charge`). */
export const BLOCK_UNITS = 5;
export const REQUEST_UNITS = 1;
/** For each ref or keywrap a request writes, and again for each op it stages. */
export const WRITE_UNITS = 2;
/** What an upload costs beyond its request until it commits. */
export const UPLOAD_DEPOSIT_UNITS = 9;

export interface BudgetState {
  /** Units used and not yet refilled at `at`. */
  spent: number;
  at: number;
  /** The `budgetBase` that `spent` was counted against. */
  base: number;
}

export type BudgetResult = { ok: true; state: BudgetState } | { ok: false; retryAfterS: number };

export function budgetBase(vaultMaxMachines: number | null): number {
  return vaultMaxMachines === null ? UNLIMITED_UNITS : LIMITED_UNITS;
}

export function budgetCapacity(base: number, objects: number): number {
  return base + UNITS_PER_OBJECT * objects;
}

/** One unit for each started MiB of ref data after the first. */
export function dataUnits(bytes: number): number {
  return Math.max(0, Math.ceil(bytes / MIB) - 1);
}

export function takeUnits(state: BudgetState, base: number, objects: number, now: number, units: number): BudgetResult {
  const capacity = budgetCapacity(base, objects);
  // After a change of plan the used share stays the same. Otherwise somebody whose plan ended could
  // have used up several months of the smaller budget, and not even read their vault.
  const scaled = state.base === base ? state.spent : (state.spent * capacity) / budgetCapacity(state.base, objects);
  const spent = Math.max(0, scaled - (Math.max(0, now - state.at) * capacity) / REFILL_MS);
  if (spent + units <= capacity) return { ok: true, state: { spent: spent + units, at: now, base } };
  const wanted = Math.max(RETRY_UNITS, units);
  return { ok: false, retryAfterS: Math.ceil(((spent + wanted - capacity) * REFILL_MS) / capacity / 1000) };
}
