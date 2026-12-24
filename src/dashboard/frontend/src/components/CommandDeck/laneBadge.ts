/**
 * The lane badge rules a conversation row uses (PAN-4223 WI-22, D28), shared
 * by ConversationRow and ConversationRowContent (PAN-7110). One badge per
 * lane: a critic or verifier shows its verdict, a builder its newest critic's
 * verdict, otherwise the report.
 */

/** D28: WOWED and PASS use the done token; every other verdict is neutral (routine work, not an alarm). */
export function verdictBadgeTone(value: string): string {
  return value === 'WOWED' || value === 'PASS'
    ? 'badge-bg-state-done badge-border-state-done text-state-done'
    : 'bg-transparent border-muted-foreground/40 text-muted-foreground';
}

export function verdictBadgeText(verdict: { value: string; defects: number | null }): string {
  if (verdict.value === 'pending') return 'PENDING';
  return verdict.defects !== null ? `${verdict.value} ${verdict.defects}` : verdict.value;
}

/** Report badge tone by the style guide's badge formula (state tokens, PAN-4197). */
export const LANE_REPORT_TONE: Record<'done' | 'blocked' | 'failed', string> = {
  done: 'badge-bg-state-done badge-border-state-done text-state-done',
  blocked: 'badge-bg-state-needs-you badge-border-state-needs-you text-state-needs-you',
  failed: 'badge-bg-state-stuck badge-border-state-stuck text-state-stuck',
};

/** PAN-7110: the role as a word, before the iteration ("Builder 2"). */
export const LANE_ROLE_WORD: Record<'builder' | 'critic' | 'verifier' | 'play' | 'orchestrator', string> = {
  builder: 'Builder',
  critic: 'Critic',
  verifier: 'Verifier',
  play: 'Play',
  orchestrator: 'Orchestrator',
};
