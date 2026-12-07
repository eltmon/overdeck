/**
 * Steps that wait for a person (PAN-6045, approved states `import.quit`, `import.keychain`,
 * `import.fda`): close the browser, approve the keyring or Keychain, or grant Full Disk Access.
 * Amber, with the platform's copy; "Check again" / "Try again" posts the same check again.
 */
import { AlertTriangle, ExternalLink, KeyRound, Lock } from 'lucide-react';
import {
  BROWSER_COOKIE_IMPORT_FULL_DISK_ACCESS_STEPS,
  BROWSER_COOKIE_IMPORT_FULL_DISK_ACCESS_TERMINAL_NOTE,
  browserCookieImportFailureCopy,
  type BrowserCookieImportCheckInput,
  type BrowserCookieImportFailureReason,
} from '@overdeck/contracts';
import formStyles from '../shared/ModalForm.module.css';
import type { WaitKind } from './cookieImportWizardLogic';
import { StepActions } from './StepActions';

export interface WaitStepProps {
  readonly wait: WaitKind;
  readonly reason: string;
  readonly browser: string;
  readonly platform: string;
  readonly input: BrowserCookieImportCheckInput;
  /** The copy the server sent (it knows the Keychain item); the platform copy is the fallback. */
  readonly serverCopy?: { readonly title: string | null; readonly message: string };
  readonly pending: boolean;
  readonly onRetry: (input: BrowserCookieImportCheckInput) => void;
  readonly onBack: () => void;
  readonly onCancel: () => void;
  readonly onOpenSystemSettings: () => void;
}

const ICONS = { quit: AlertTriangle, keychain: KeyRound, fda: Lock } as const;

export function WaitStep({ wait, reason, browser, platform, input, serverCopy, pending, onRetry, onBack, onCancel, onOpenSystemSettings }: WaitStepProps) {
  const local = browserCookieImportFailureCopy(reason as BrowserCookieImportFailureReason, { browser, platform });
  const copy = serverCopy?.title ? { title: serverCopy.title, body: serverCopy.message } : local;
  const Icon = ICONS[wait];
  return (
    <div className="flex flex-col gap-3 text-[13px]">
      <div className="flex gap-2.5 rounded-md border border-warning/40 bg-warning/10 px-3 py-2.5 text-warning-foreground">
        <Icon className="mt-0.5 h-[15px] w-[15px] shrink-0" aria-hidden="true" />
        <div className="flex flex-col gap-2">
          <strong className="font-medium">{copy.title}</strong>
          <span>{copy.body}</span>
          {wait === 'fda' && (
            <>
              <ol className="m-0 list-decimal pl-[18px] text-[12.5px]">
                {BROWSER_COOKIE_IMPORT_FULL_DISK_ACCESS_STEPS.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ol>
              <span className="text-xs text-muted-foreground">{BROWSER_COOKIE_IMPORT_FULL_DISK_ACCESS_TERMINAL_NOTE}</span>
              <span>
                <button type="button" className={`${formStyles.button} inline-flex items-center gap-1.5`} onClick={onOpenSystemSettings}>
                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                  Open System Settings
                </button>
              </span>
            </>
          )}
        </div>
      </div>
      <StepActions onCancel={onCancel}>
        <button type="button" className={formStyles.button} onClick={onBack}>
          Back
        </button>
        <button type="button" className={formStyles.primaryButton} disabled={pending} onClick={() => onRetry(input)}>
          {wait === 'keychain' ? 'Try again' : 'Check again'}
        </button>
      </StepActions>
    </div>
  );
}
