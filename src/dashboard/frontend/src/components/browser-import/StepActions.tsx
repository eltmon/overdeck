/** The action row at the foot of each cookie-import step (PAN-6045 §5.14): Cancel first, the primary action last. */
import type { ReactNode } from 'react';
import formStyles from '../shared/ModalForm.module.css';

export function StepActions({ onCancel, cancelDisabled, children }: { onCancel: () => void; cancelDisabled?: boolean; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
      <button
        type="button"
        className={formStyles.button}
        onClick={onCancel}
        disabled={cancelDisabled}
        title={cancelDisabled ? 'Available when the import finishes' : undefined}
      >
        Cancel
      </button>
      {children}
    </div>
  );
}

export const domainChipClass = 'inline-flex h-[22px] items-center rounded-sm border border-border bg-card px-[7px] font-mono text-[11px] text-foreground';
