/**
 * Gate lines (PAN-7892): what the approval gate tells a writer through the status comment of GitHub or Jira.
 * Pure.
 *
 * They are a field of their own on the delegation record and no `note`, because the gate can tell something after
 * the run has written its note, and one would erase the other. A run takes the line of its writer out. A writer has one line, the newest one.
 *
 * A record that has the field, even with no line left, has a status comment that said a request waits.
 */
export interface GateLine {
  readonly writer: string;
  readonly text: string;
  readonly at: number;
}

export const GATE_LINES_MAX = 5;

/** Puts the line in place of the writer's last one, and keeps the newest five. */
export function withGateLine(lines: readonly GateLine[] | undefined, line: GateLine): readonly GateLine[] {
  return [...withoutGateLine(lines, line.writer), line].slice(-GATE_LINES_MAX);
}

export function withoutGateLine(lines: readonly GateLine[] | undefined, writer: string): readonly GateLine[] {
  return (lines ?? []).filter((line) => line.writer !== writer);
}

/** What a delegation record of GitHub or Jira has of them. */
interface WithGateLines {
  readonly state: string;
  readonly gateLines?: readonly GateLine[];
}

/** The record without the writer's line. A record without the field stays as it is. */
export function withoutLineOf<T extends WithGateLines>(record: T, writer: string): T {
  return record.gateLines === undefined ? record : { ...record, gateLines: withoutGateLine(record.gateLines, writer) };
}

/**
 * Whether the status comment of this record is the place for a request of `writer`: its run goes on, or the
 * comment said that a request waits and nothing has run in it to the end. Else the next comment is a new one.
 */
export function goesOn({ state, gateLines }: WithGateLines, writer: string): boolean {
  if (state === 'started') return true;
  if (gateLines === undefined) return false;
  return state === 'refused' || state === 'failed' || gateLines.some((line) => line.writer === writer);
}

/** Reads a stored value. What is not a line is left out. */
export function gateLinesOf(value: unknown): readonly GateLine[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((line: unknown): GateLine[] => {
    if (typeof line !== 'object' || line === null) return [];
    const { writer, text, at } = line as Record<string, unknown>;
    const isLine = typeof writer === 'string' && writer !== '' && typeof text === 'string' && text !== '' && typeof at === 'number' && Number.isFinite(at);
    return isLine ? [{ writer, text, at }] : [];
  }).slice(-GATE_LINES_MAX);
}
