/**
 * PAN-2908 · C-SIMPLE — shared simple-mode presentational parts.
 * Copy comes from SIMPLE_STRINGS (a copy-linted catalog);
 * no internal jargon in this file (guarded by simple-copy-lint).
 */
import { SIMPLE_STRINGS } from '../../lib/simple/strings';
import { useUiMode, type UiMode } from '../../lib/simple/uiMode';
import { cn } from '../../lib/utils';

/** The action fill. White on the dark `--primary` of Ledger and Broadsheet is 4.35:1, so it is a shade darker (PAN-7978). */
export const PRIMARY_FILL = 'bg-[color-mix(in_srgb,var(--primary)_92%,black)] text-primary-foreground';
/** Inside a box that clips, so the ring is drawn inward. */
const INSET_RING = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring';

/* ── Mode toggle (Simple | Advanced) ─────────────────────────────────── */
export function ModeToggle() {
  const mode = useUiMode((s) => s.mode);
  const setMode = useUiMode((s) => s.setMode);
  const options: { id: UiMode; label: string }[] = [
    { id: 'simple', label: SIMPLE_STRINGS.mode.simple },
    { id: 'advanced', label: SIMPLE_STRINGS.mode.advanced },
  ];
  return (
    <div className="inline-flex overflow-hidden rounded-lg border border-input">
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          aria-pressed={mode === o.id}
          onClick={() => setMode(o.id)}
          className={cn(
            'px-3 py-1.5 text-xs font-medium transition-colors first:rounded-l-lg last:rounded-r-lg',
            INSET_RING,
            mode === o.id ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/* ── Thin progress bar ───────────────────────────────────────────────── */
export function ProgressBar({ completed, total }: { completed: number; total: number }) {
  const pct = total > 0 ? Math.round((completed / total) * 100) : 0;
  return (
    <div className="mt-2.5 h-1 overflow-hidden rounded-full bg-accent" aria-label={`${completed} of ${total}`}>
      <div className="h-full rounded-full bg-info" style={{ width: `${pct}%` }} />
    </div>
  );
}
