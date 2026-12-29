/**
 * Gate lines (PAN-7892): what the approval gate tells a writer through the status comment of GitHub or Jira.
 * Pure.
 *
 * They are a field of their own on the delegation record and no `note`, because the gate tells "approved" after
 * the run has written its note, and one would erase the other. A writer has one line, the newest one.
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
