/** PAN-8189: what changed between two texts, line by line. Added and removed are also said in words, not by color alone. */
import { plain } from './authority-review';

type Line = { kind: 'same' | 'added' | 'removed'; text: string };

/** Above this many comparisons the middle is shown as removed and written anew. */
const MAX_CELLS = 250_000;

export function lineDiff(before: string, after: string): Line[] {
  const [old, now] = [before, after].map((text) => (text === '' ? [] : text.split('\n'))) as [string[], string[]];
  let start = 0;
  while (start < old.length && start < now.length && old[start] === now[start]) start += 1;
  let end = 0;
  while (end < old.length - start && end < now.length - start && old.at(-1 - end) === now.at(-1 - end)) end += 1;
  const [a, b] = [old.slice(start, old.length - end), now.slice(start, now.length - end)];
  const same = (lines: string[]): Line[] => lines.map((text) => ({ kind: 'same', text }));
  const middle: Line[] = [];
  let [i, j] = [0, 0];
  if (a.length * b.length <= MAX_CELLS) {
    // `common[i][j]`: the most lines the rest of both texts can share.
    const common = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
    for (let x = a.length - 1; x >= 0; x -= 1) for (let y = b.length - 1; y >= 0; y -= 1) common[x]![y] = a[x] === b[y] ? common[x + 1]![y + 1]! + 1 : Math.max(common[x + 1]![y]!, common[x]![y + 1]!);
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) {
        middle.push({ kind: 'same', text: a[i]! });
        i += 1;
        j += 1;
      } else if (common[i + 1]![j]! >= common[i]![j + 1]!) middle.push({ kind: 'removed', text: a[i++]! });
      else middle.push({ kind: 'added', text: b[j++]! });
    }
  }
  middle.push(...a.slice(i).map((text): Line => ({ kind: 'removed', text })), ...b.slice(j).map((text): Line => ({ kind: 'added', text })));
  return [...same(old.slice(0, start)), ...middle, ...same(old.slice(old.length - end))];
}

export function NoteDiff({ label, before, after }: { label: string; before: string; after: string }) {
  return (
    <div role="region" aria-label={label} tabIndex={0} className="mt-2 max-h-80 overflow-auto rounded-md border border-border bg-card p-3 font-mono text-xs focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary">
      {lineDiff(before, after).map(({ kind, text }, at) => {
        const Tag = kind === 'added' ? 'ins' : kind === 'removed' ? 'del' : 'span';
        return (
          <Tag key={at} className={`block whitespace-pre-wrap break-words no-underline ${kind === 'added' ? 'text-success-foreground' : kind === 'removed' ? 'text-destructive' : 'text-foreground'}`}>
            {kind !== 'same' && <span className="sr-only">{kind === 'added' ? 'Added: ' : 'Removed: '}</span>}
            <span aria-hidden="true">{kind === 'added' ? '+ ' : kind === 'removed' ? '− ' : '  '}</span>
            {plain(text)}
          </Tag>
        );
      })}
    </div>
  );
}
