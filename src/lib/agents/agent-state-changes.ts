/**
 * Notes about written agent state files (PAN-7379), so that a list of all agents asks the disk only about those.
 *
 * Whoever writes or deletes an agent's `state.json` or `remote-state.json` leaves the agent's id here AFTERWARDS: a reader that
 * sees the note finds the complete file. The file lies in the Overdeck home, so notes reach every process. It is beside the
 * `agents` folder, not in it, because many places read the names in that folder. A note is a hint and never the truth: a missing
 * one is caught by the dashboard's full look (`agent-state-full-look.ts`). Code that acts on one agent reads that agent's own file.
 */
import { appendFileSync, closeSync, openSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { getOverdeckHome } from '../paths.js';

export const AGENT_STATE_CHANGES_MAX_BYTES = 1024 * 1024;

export function agentStateChangesFile(): string {
  return join(getOverdeckHome(), 'agent-state-changes.log');
}

/** Never throws: a state write must not fail because of its note. */
export function noteAgentStateChange(agentId: string): void {
  try {
    appendFileSync(agentStateChangesFile(), `${agentId}\n`, { mode: 0o600 });
  } catch { /* the full look finds the change */ }
}

/** The ids noted since the last call, or `all` when that is not known: at the first call, and when the file was replaced or is smaller. */
export type AgentStateChangeReader = () => ReadonlySet<string> | 'all';

export function createAgentStateChangeReader(): AgentStateChangeReader {
  let last: { file: string; inode: number | null; offset: number } | null = null;
  return () => {
    const file = agentStateChangesFile();
    const known = last?.file === file ? last : null;
    let info;
    try {
      info = statSync(file, { throwIfNoEntry: false });
    } catch {
      last = null;
      return 'all';
    }
    if (!known || (known.inode !== null && known.inode !== info?.ino) || (info?.size ?? 0) < known.offset) {
      last = { file, inode: info?.ino ?? null, offset: info?.size ?? 0 };
      return 'all';
    }
    if (!info || info.size === known.offset) return new Set();
    try {
      const text = readFrom(file, known.offset, info.size);
      // A line whose end is not there yet is read again with the next call.
      const end = text.lastIndexOf(0x0a) + 1;
      last = { file, inode: info.ino, offset: known.offset + end };
      return new Set(text.subarray(0, end).toString('utf8').split('\n').filter(isFolderName));
    } catch {
      last = null;
      return 'all';
    }
  };
}

const isFolderName = (id: string): boolean => id !== '' && id !== '.' && id !== '..' && !/[/\\\0]/.test(id);

function readFrom(file: string, start: number, end: number): Buffer {
  const buffer = Buffer.alloc(end - start);
  const handle = openSync(file, 'r');
  try {
    return buffer.subarray(0, readSync(handle, buffer, 0, buffer.length, start));
  } finally {
    closeSync(handle);
  }
}

/**
 * For the start of the dashboard. The file is replaced, never cut in place: a reader in another process sees the new inode and
 * asks for everything once, while a cut file could grow past its position before it looks again.
 */
export function replaceLargeAgentStateChanges(): void {
  const file = agentStateChangesFile();
  try {
    if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) <= AGENT_STATE_CHANGES_MAX_BYTES) return;
    writeFileSync(`${file}.new`, '', { mode: 0o600 });
    renameSync(`${file}.new`, file);
  } catch (error) {
    console.warn('[agent-state] could not replace the notes about changed agents:', error instanceof Error ? error.message : String(error));
  }
}
