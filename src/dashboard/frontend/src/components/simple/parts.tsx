/**
 * PAN-2908 · C-SIMPLE — shared simple-mode presentational parts.
 * Copy comes from SIMPLE_STRINGS (a copy-linted catalog);
 * no internal jargon in this file (guarded by simple-copy-lint).
 */
/** The action fill. White on the dark `--primary` of Ledger and Broadsheet is 4.35:1, so it is a shade darker (PAN-7978). */
export const PRIMARY_FILL = 'bg-[color-mix(in_srgb,var(--primary)_92%,black)] text-primary-foreground';

/* ── Thin progress bar ───────────────────────────────────────────────── */
export function ProgressBar({ completed, total }: { completed: number; total: number }) {
  const pct = total > 0 ? Math.round((completed / total) * 100) : 0;
  return (
    <div className="mt-2.5 h-1 overflow-hidden rounded-full bg-accent" aria-label={`${completed} of ${total}`}>
      <div className="h-full rounded-full bg-info" style={{ width: `${pct}%` }} />
    </div>
  );
}
