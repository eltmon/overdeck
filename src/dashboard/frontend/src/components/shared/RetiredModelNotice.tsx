/**
 * PAN-8044: the sentence under a chosen model that is no longer offered: who ended it, since when, and
 * which model runs instead. The stored id stays until the user takes the successor. Renders nothing for
 * a live id, a `workhorse:` reference or `parent`.
 */
import { Info } from 'lucide-react';
import { modelRetirement, retirementSentence } from '../../../../../lib/model-retirements.js';
import { getFriendlyModelName } from '../../lib/dashboard-utils';
import { cn } from '../../lib/utils';
import { findModelDef } from '../Settings/modelCatalog';

/** The catalog name without its context size, which says nothing about the replacement. */
function modelName(modelId: string): string {
  return findModelDef(modelId)?.name.replace(/ \([^)]* context\)$/, '') ?? getFriendlyModelName(modelId);
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/** The text of a select for the stored model; `liveName` replaces the catalog name of a live one. */
export function storedModelName(modelId: string, liveName?: string): string {
  if (modelRetirement(modelId, today())) return `${modelName(modelId)} (no longer offered)`;
  return liveName ?? findModelDef(modelId)?.name ?? modelId;
}

/** The option a select needs for a stored model that no list offers; without it the select shows another model. */
export function RetiredModelOption({ value }: { value: string | null | undefined }) {
  if (!value || !modelRetirement(value, today())) return null;
  return <option value={value}>{storedModelName(value)}</option>;
}

const BUTTON = 'inline-flex min-h-8 items-center rounded-[var(--radius-sm)] border border-border px-2.5 py-1 text-[12px] text-foreground hover:bg-accent max-sm:min-h-11';

export interface RetiredModelNoticeProps {
  /** The stored id. */
  modelId: string | null | undefined;
  /** Stores the successor; without it there is no "Use" button. */
  onUse?: (successor: string) => void;
  onDismiss?: () => void;
  className?: string;
}

export function RetiredModelNotice({ modelId, onUse, onDismiss, className }: RetiredModelNoticeProps) {
  const successor = modelId ? modelRetirement(modelId, today())?.successor : undefined;
  if (!modelId || !successor) return null;
  return (
    <div role="status" data-testid="retired-model-notice" className={cn('flex flex-wrap items-center gap-x-2 gap-y-1.5 text-[12px] leading-snug text-muted-foreground', className)}>
      <span className="flex min-w-0 items-start gap-1.5">
        <Info size={14} className="mt-px flex-none" aria-hidden="true" />
        <span>{retirementSentence(modelId, today(), modelName)}</span>
      </span>
      {onUse && <button type="button" className={BUTTON} onClick={() => onUse(successor)}>Use {modelName(successor)}</button>}
      {onDismiss && <button type="button" className={BUTTON} onClick={onDismiss}>Dismiss</button>}
    </div>
  );
}
