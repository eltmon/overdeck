/** The small button beside a line about a conversation, and what went wrong with it below. */
export const ACTION_BUTTON = 'shrink-0 rounded-sm border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-card-2 disabled:opacity-60';

export function ActionButton({ label, error, disabled, onClick }: { label: string; error?: string | undefined; disabled?: boolean; onClick: () => void }) {
  return (
    <>
      <button type="button" className={ACTION_BUTTON} disabled={disabled} onClick={onClick}>{label}</button>
      {error && <span className="basis-full break-words text-foreground">{error}</span>}
    </>
  );
}
