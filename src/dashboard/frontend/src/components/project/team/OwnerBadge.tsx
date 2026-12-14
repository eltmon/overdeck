/**
 * Who started a piece of work (PAN-630 FR-6): the teammate's GitHub login, or the host operator's. Muted text
 * only, with no pill and no color, per the dashboard style guide.
 */
export function OwnerBadge({ login }: { login: string | null }) {
  return <span className="text-[11px] text-muted-foreground">{login ?? 'operator'}</span>;
}
