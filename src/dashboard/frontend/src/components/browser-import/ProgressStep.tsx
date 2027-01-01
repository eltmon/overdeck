/**
 * Step 3 of the cookie-import wizard (PAN-6045, approved state `import.progress`): reads the run
 * status every 250 ms while it runs. Cancel, the close button and Escape are off until it finishes.
 */
import { useEffect } from 'react';
import type { BrowserCookieImportCheck, BrowserCookieImportRunStatus } from '@overdeck/contracts';
import { useCookieImportStatus } from '../../lib/cookieImportApi';
import { formatCount } from './cookieImportWizardLogic';
import { StepActions } from './StepActions';

export interface ProgressStepProps {
  readonly check: BrowserCookieImportCheck;
  readonly status: BrowserCookieImportRunStatus;
  readonly onStatus: (status: BrowserCookieImportRunStatus) => void;
  readonly onCancel: () => void;
}

export function ProgressStep({ check, status: initial, onStatus, onCancel }: ProgressStepProps) {
  const { data } = useCookieImportStatus(check.checkId, initial);
  const status = data ?? initial;
  useEffect(() => {
    if (status !== initial) onStatus(status);
  }, [status, initial, onStatus]);
  const total = status.total;
  const percent = total === 0 ? 0 : Math.round((status.written / total) * 100);
  return (
    <div className="flex flex-col gap-3 text-[13px]">
      <p className="text-body-foreground">Importing {formatCount(total)} cookies…</p>
      <div
        role="progressbar" aria-label="Cookie import progress"
        aria-valuenow={percent}
        aria-valuemin={0}
        aria-valuemax={100}
        className="h-1.5 overflow-hidden rounded-[3px] bg-foreground/10"
      >
        <span className="block h-full bg-info" style={{ width: `${percent}%` }} />
      </div>
      <p className="text-xs text-muted-foreground">
        {formatCount(status.written)} of {formatCount(total)}
        {status.currentDomain !== null && (
          <>
            {' · importing '}
            <span className="font-mono">{status.currentDomain}</span>
          </>
        )}
      </p>
      <StepActions onCancel={onCancel} cancelDisabled />
    </div>
  );
}
