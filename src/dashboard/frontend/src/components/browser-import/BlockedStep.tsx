/**
 * Why a source cannot be imported (PAN-6045, approved state `import.blocked`): Chrome 127+ on
 * Windows locks cookies with an app-bound key. Offers a JSON file, and Firefox or Zen when one has
 * a selectable profile. Not colored: nothing waits for a person here.
 */
import { Lock } from 'lucide-react';
import { browserCookieImportFailureCopy, type BrowserCookieImportFailureReason } from '@overdeck/contracts';
import formStyles from '../shared/ModalForm.module.css';
import { StepActions } from './StepActions';

export interface BlockedStepProps {
  readonly reason: BrowserCookieImportFailureReason;
  readonly browser: string;
  /** The label of a selectable Firefox or Zen profile, or null when there is none. */
  readonly firefoxLabel: string | null;
  readonly onBack: () => void;
  readonly onChooseFile: () => void;
  readonly onImportFirefox: () => void;
  readonly onCancel: () => void;
}

export function BlockedStep({ reason, browser, firefoxLabel, onBack, onChooseFile, onImportFirefox, onCancel }: BlockedStepProps) {
  const copy = browserCookieImportFailureCopy(reason, { browser });
  return (
    <div className="flex flex-col gap-3 text-[13px]">
      <div className="flex gap-2.5 rounded-md border border-border bg-muted/40 px-3 py-2.5 text-foreground">
        <Lock className="mt-0.5 h-[15px] w-[15px] shrink-0" aria-hidden="true" />
        <div className="flex flex-col gap-2">
          {copy.title && <strong className="font-medium">{copy.title}</strong>}
          <span className="text-body-foreground">{copy.body}</span>
        </div>
      </div>
      <StepActions onCancel={onCancel}>
        <button type="button" className={formStyles.button} onClick={onBack}>
          Back
        </button>
        <button type="button" className={firefoxLabel === null ? formStyles.primaryButton : formStyles.button} onClick={onChooseFile}>
          Import a JSON file
        </button>
        {firefoxLabel !== null && (
          <button type="button" className={formStyles.primaryButton} onClick={onImportFirefox} title={firefoxLabel}>
            Import from Firefox
          </button>
        )}
      </StepActions>
    </div>
  );
}
