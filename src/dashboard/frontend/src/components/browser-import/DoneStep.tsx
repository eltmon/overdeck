/**
 * Step 4 of the cookie-import wizard (PAN-6045, approved state `import.done`): the emerald summary,
 * the skipped sites (at most 20), "Open a tab with this profile" and Done.
 */
import { Check } from 'lucide-react';
import { BROWSER_COOKIE_IMPORT_SKIPPED_DOMAINS, type BrowserCookieImportRunStatus } from '@overdeck/contracts';
import formStyles from '../shared/ModalForm.module.css';
import { formatCount } from './cookieImportWizardLogic';
import { domainChipClass } from './StepActions';

export interface DoneStepProps {
  readonly status: BrowserCookieImportRunStatus;
  readonly opening: boolean;
  readonly onOpenTab: (profileId: string) => void;
  readonly onDone: () => void;
}

export function doneSummary(status: BrowserCookieImportRunStatus): string {
  const result = status.result;
  if (result === null) return 'The import finished.';
  const base = `Imported ${formatCount(result.imported)} cookies into ${result.profileName}.`;
  if (result.skipped === 0) return base;
  return `${base} Skipped ${formatCount(result.skipped)}: ${formatCount(result.skippedGoogle)} Google, ${formatCount(result.skippedInvalid)} invalid.`;
}

export function DoneStep({ status, opening, onOpenTab, onDone }: DoneStepProps) {
  const result = status.result;
  const skipped = (result?.skippedDomains ?? []).slice(0, BROWSER_COOKIE_IMPORT_SKIPPED_DOMAINS);
  return (
    <div className="flex flex-col gap-3 text-[13px]">
      <div className="flex items-start gap-2.5 rounded-md border border-success/40 bg-success/10 px-3 py-2.5 text-success-foreground">
        <Check className="mt-0.5 h-[15px] w-[15px] shrink-0" aria-hidden="true" />
        <span>{doneSummary(status)}</span>
      </div>
      {skipped.length > 0 && (
        <div className={formStyles.field}>
          <span className={formStyles.label}>Skipped sites</span>
          <div className="flex flex-wrap gap-1" data-testid="skipped-domains">
            {skipped.map((domain) => (
              <span key={domain} className={domainChipClass}>
                {domain}
              </span>
            ))}
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
        {result !== null && (
          <button type="button" className={formStyles.button} disabled={opening} onClick={() => onOpenTab(result.profileId)}>
            Open a tab with this profile
          </button>
        )}
        <button type="button" className={formStyles.primaryButton} onClick={onDone}>
          Done
        </button>
      </div>
    </div>
  );
}
