/**
 * Slot merge refire cooldown for the swarm loop: after the deacon fires a slot
 * merge for a branch, it does not fire another merge for that branch for 5 s.
 * In-memory only; a restart forgets it, which is safe because the merge itself
 * re-checks the branch.
 */
const SLOT_MERGE_REFIRE_COOLDOWN_MS = 5_000;

const recentSlotMergeFires = new Map<string, number>();

export function recordSlotMergeFire(branchKey: string, now = Date.now()): void {
  recentSlotMergeFires.set(branchKey, now + SLOT_MERGE_REFIRE_COOLDOWN_MS);
}

export function isSlotMergeCoolingDown(branchKey: string, now = Date.now()): boolean {
  const until = recentSlotMergeFires.get(branchKey);
  if (until === undefined) return false;
  if (until > now) return true;
  recentSlotMergeFires.delete(branchKey);
  return false;
}

export function resetSlotMergeCooldownForTests(): void {
  recentSlotMergeFires.clear();
}
