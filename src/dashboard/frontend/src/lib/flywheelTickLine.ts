/**
 * Removes the Flywheel's machine-readable `flywheel-tick:` marker line from
 * an assistant message's text before it reaches Markdown rendering
 * (PAN-6814). The transcript keeps the line unchanged — the server-side
 * parser (`src/lib/flywheel/tick-marker.ts`) still reads it from there. Only
 * the conversation view's rendering and client-side search text differ.
 */

const TICK_LINE_RE = /^\s*flywheel-tick:/;
const FENCE_RE = /^\s*(```|~~~)/;

interface WalkedLine {
  line: string;
  isMarker: boolean;
}

/**
 * Splits `text` into lines, marking each one a tick marker when it matches
 * `TICK_LINE_RE` and no fenced code block is open. A line that matches
 * `FENCE_RE` opens a fence, and a later line starting with the same fence
 * character closes it.
 */
function walkLines(text: string): WalkedLine[] {
  const lines = text.split('\n');
  const result: WalkedLine[] = [];
  let fenceChar: string | null = null;
  for (const line of lines) {
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (fenceChar === null) {
        fenceChar = marker[0]!;
        result.push({ line, isMarker: false });
        continue;
      }
      if (marker[0] === fenceChar) {
        fenceChar = null;
        result.push({ line, isMarker: false });
        continue;
      }
    }
    result.push({ line, isMarker: fenceChar === null && TICK_LINE_RE.test(line) });
  }
  return result;
}

/** `text` without its marker lines; the same string when it has none. */
export function stripFlywheelTickLines(text: string): string {
  const walked = walkLines(text);
  if (!walked.some((w) => w.isMarker)) return text;
  return walked
    .filter((w) => !w.isMarker)
    .map((w) => w.line)
    .join('\n')
    .trimEnd();
}

/** `tick 49 · watch` for the last marker line in `text`; `null` when there is none. */
export function flywheelTickNote(text: string): string | null {
  const markers = walkLines(text).filter((w) => w.isMarker);
  if (markers.length === 0) return null;
  const last = markers[markers.length - 1]!.line;
  const beforeNeedsYou = last.split('needs-you=')[0] ?? last;
  const tickMatch = /\btick=(\d+)/.exec(beforeNeedsYou);
  if (!tickMatch) return 'Flywheel tick';
  const phaseMatch = /\bphase=([a-z]+)/.exec(beforeNeedsYou);
  return phaseMatch ? `tick ${tickMatch[1]} · ${phaseMatch[1]}` : `tick ${tickMatch[1]}`;
}
