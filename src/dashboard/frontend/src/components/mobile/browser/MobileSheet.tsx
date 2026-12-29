/**
 * The sheets of the phone browser (PAN-6051): the new-tab sheet, the More menu, page prompts and the
 * transcript-link actions. The sheet itself is the shared `PhoneSheet` (PAN-7942).
 */
export { PhoneSheet as MobileSheet } from '../PhonePrimitives';

/** One full-width row of a sheet: a full tap target with a label and an optional detail line. */
export function SheetItem({ label, detail, onClick, disabled, checked }: { label: string; detail?: string; onClick: () => void; disabled?: boolean; checked?: boolean }) {
  return (
    <button
      type="button"
      role={checked === undefined ? undefined : 'menuitemcheckbox'}
      aria-checked={checked}
      disabled={disabled}
      onClick={onClick}
      className="flex min-h-touch w-full items-center justify-between gap-3 rounded-md px-2 text-left text-sm text-foreground active:bg-muted disabled:text-muted-foreground"
    >
      <span className="min-w-0">
        <span className="block">{label}</span>
        {detail && <span className="block text-xs text-muted-foreground">{detail}</span>}
      </span>
      {checked && <span aria-hidden>✓</span>}
    </button>
  );
}
