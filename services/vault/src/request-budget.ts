/**
 * How many requests one vault may make (PAN-4297 D-8): a bucket that refills over 30 days. It bounds what
 * one account can cost; a rate limit cannot, because a slow client that never stops costs just as much.
 */
import { BATCH_MAX_OPS } from '../../../src/lib/vault/store/hosted-wire.ts';

const LIMITED_UNITS = 150_000;
const UNLIMITED_UNITS = 1_000_000;
/** So that a full bucket always covers an export of the whole vault. */
const UNITS_PER_OBJECT = 3;
/**
 * So that a full bucket always covers a key rotation: it writes each live ref under a new name and a marker
 * under the old one, and each of these two ops costs 2 units when it is staged and 2 when it commits. The
 * ninth unit is for the requests and the data.
 */
const UNITS_PER_ROTATED_REF = 9;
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

/**
 * How many live refs a vault may hold so that its key can still be rotated, in one batch and with one full
 * bucket. The rotation has two ops for each live ref but the header, which has one.
 */
export function maxRefs(vaultMaxMachines: number | null): number {
  return Math.min(Math.floor(budgetBase(vaultMaxMachines) / UNITS_PER_ROTATED_REF), BATCH_MAX_OPS / 2);
}

/** The refs count only after a downgrade: below the limit of the present plan, `base` covers their rotation. */
export function budgetCapacity(base: number, objects: number, refs: number): number {
  return Math.max(base + UNITS_PER_OBJECT * objects, UNITS_PER_ROTATED_REF * refs);
}

/** One unit for each started MiB of ref data after the first. */
export function dataUnits(bytes: number): number {
  return Math.max(0, Math.ceil(bytes / MIB) - 1);
}

export function takeUnits(state: BudgetState, base: number, objects: number, refs: number, now: number, units: number): BudgetResult {
  const capacity = budgetCapacity(base, objects, refs);
  // After a change of plan the used share stays the same. Otherwise somebody whose plan ended could
  // have used up several months of the smaller budget, and not even read their vault.
  const scaled = state.base === base ? state.spent : (state.spent * capacity) / budgetCapacity(state.base, objects, refs);
  const spent = Math.max(0, scaled - (Math.max(0, now - state.at) * capacity) / REFILL_MS);
  if (spent + units <= capacity) return { ok: true, state: { spent: spent + units, at: now, base } };
  const wanted = Math.max(RETRY_UNITS, units);
  return { ok: false, retryAfterS: Math.ceil(((spent + wanted - capacity) * REFILL_MS) / capacity / 1000) };
}
