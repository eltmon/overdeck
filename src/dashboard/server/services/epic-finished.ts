/**
 * Which epics their tracker calls finished (PAN-7138), as the epic reader saw
 * them since boot. The pull-request sweep leaves the rows of those alone. An
 * epic that was not read yet counts as open. Held in memory only, because the
 * tracker answers it. A leaf: the reader imports the sweep, so the sweep must
 * not import the reader.
 */
const finished = new Set<string>();

export function noteEpicFinished(key: string, isFinished: boolean): void {
  if (isFinished) finished.add(key);
  else finished.delete(key);
}

export function finishedEpicKeys(): ReadonlySet<string> {
  return finished;
}

export function _resetFinishedEpicsForTests(): void {
  finished.clear();
}
