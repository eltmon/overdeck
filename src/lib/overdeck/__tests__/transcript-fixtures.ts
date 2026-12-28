/** Claude transcripts for the tests of "did somebody write here" and of the settle pass (PAN-7712). */
import { utimesSync, writeFileSync } from 'node:fs';

let rows = 0;
const at = (ms: number) => new Date(ms).toISOString();
const uuid = () => `00000000-0000-4000-8000-${String(++rows).padStart(12, '0')}`;

export const userRow = (ms: number, text: string, extra: object = {}): object =>
  ({ type: 'user', uuid: uuid(), timestamp: at(ms), message: { role: 'user', content: text }, ...extra });

export const toolRow = (ms: number, command = 'npm test'): object => {
  const id = uuid();
  return { type: 'assistant', uuid: id, timestamp: at(ms), message: { id: `m-${id}`, role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `t-${id}`, name: 'Bash', input: { command } }] } };
};

/** The last text of a turn. */
export const endRow = (ms: number, text = 'Done.'): object => {
  const id = uuid();
  return { type: 'assistant', uuid: id, timestamp: at(ms), message: { id: `m-${id}`, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } };
};

export const taskNotificationRow = (ms: number): object =>
  userRow(ms, '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>', { origin: { kind: 'task-notification' } });

/** Writes the rows and dates the file `modifiedAt`. */
export function writeTranscript(path: string, transcript: readonly object[], modifiedAt: number): string {
  writeFileSync(path, transcript.map((row) => `${JSON.stringify(row)}\n`).join(''));
  utimesSync(path, new Date(modifiedAt), new Date(modifiedAt));
  return path;
}
