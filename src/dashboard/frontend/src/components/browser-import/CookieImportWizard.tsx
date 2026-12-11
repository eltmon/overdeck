/**
 * The cookie-import wizard (PAN-6045, PRD §5.14, approved states `import.*`): one "Import cookies"
 * modal with the step indicator Source · Configure · Import · Done over whatever opened it. The
 * pure reducer in cookieImportWizardLogic.ts decides the step; this component makes the requests.
 * Waiting steps are amber, the done summary emerald, nothing else colored.
 */
import { useReducer, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  browserCookieImportFailureCopy,
  BROWSER_COOKIE_IMPORT_MAX_FILE_BYTES,
  type BrowserCookieImportCheckInput,
  type BrowserCookieImportRunStatus,
  type BrowserCookieImportTarget,
  type BrowserTabOwner,
} from '@overdeck/contracts';
import { openBrowserTab } from '../../lib/browserTabsApi';
import {
  COOKIE_IMPORT_SOURCES_KEY,
  CookieImportRouteError,
  checkCookieImport,
  openFullDiskAccessSettings,
  runCookieImport,
  useCookieImportSources,
} from '../../lib/cookieImportApi';
import { useActiveDock } from '../dock/activeDock';
import { openInActiveDeck } from '../palette-browser-actions';
import { BROWSER_PROFILES_KEY, useBrowserProfiles } from '../Settings/browser/browserSettingsApi';
import { Modal } from '../shared/Modal';
import { BlockedStep } from './BlockedStep';
import { ConfigureStep } from './ConfigureStep';
import { DoneStep } from './DoneStep';
import { ProgressStep } from './ProgressStep';
import { SourceStep } from './SourceStep';
import { WaitStep } from './WaitStep';
import { INITIAL_WIZARD_STATE, canCloseWizard, cookieImportWizardReducer, wizardStepIndex } from './cookieImportWizardLogic';

const STEPS = ['Source', 'Configure', 'Import', 'Done'] as const;

function StepIndicator({ current }: { current: number }) {
  return (
    <div className="mb-3.5 flex items-center gap-1.5 text-xs text-muted-foreground" aria-label={`Step ${current + 1} of 4`}>
      {STEPS.map((label, index) => (
        <span key={label} className="flex items-center gap-1.5">
          {index > 0 && <span aria-hidden="true" className="h-px w-4 bg-border" />}
          <span className={`inline-flex items-center gap-1.5 ${index === current ? 'font-medium text-foreground' : ''}`}>
            <span
              className={`inline-flex h-[18px] w-[18px] items-center justify-center rounded-full border text-[11px] ${
                index === current ? 'border-foreground bg-foreground text-background' : index < current ? 'border-foreground/40' : 'border-border'
              }`}
            >
              {index + 1}
            </span>
            {label}
          </span>
        </span>
      ))}
    </div>
  );
}

export interface CookieImportWizardProps {
  readonly targetProfileId: string | null;
  readonly opener: { readonly owner: BrowserTabOwner } | null;
  readonly onClose: () => void;
  readonly onNavigate: (tab: string) => void;
}

export function CookieImportWizard({ targetProfileId, opener, onClose, onNavigate }: CookieImportWizardProps) {
  const [state, dispatch] = useReducer(cookieImportWizardReducer, INITIAL_WIZARD_STATE);
  const [opening, setOpening] = useState(false);
  const sources = useCookieImportSources();
  const profiles = useBrowserProfiles();
  const dock = useActiveDock((current) => current.current);
  const queryClient = useQueryClient();
  const fileInput = useRef<HTMLInputElement | null>(null);
  const step = state.current;
  const closable = canCloseWizard(step);

  const runCheck = async (input: BrowserCookieImportCheckInput, browser: string) => {
    dispatch({ type: 'checkStarted' });
    try {
      dispatch({ type: 'checkSucceeded', check: await checkCookieImport(input) });
    } catch (error) {
      if (error instanceof CookieImportRouteError) {
        dispatch({ type: 'checkFailed', input, browser, failure: { reason: error.reason, title: error.title, message: error.message } });
      } else {
        dispatch({ type: 'localError', message: error instanceof Error ? error.message : String(error) });
      }
    }
  };

  const chooseFile = async (file: File) => {
    dispatch({ type: 'back' });
    if (file.size > BROWSER_COOKIE_IMPORT_MAX_FILE_BYTES) {
      dispatch({ type: 'localError', message: browserCookieImportFailureCopy('fileTooLarge', {}).body });
      return;
    }
    await runCheck({ kind: 'file', fileName: file.name, text: await file.text() }, file.name);
  };

  const startImport = async (target: BrowserCookieImportTarget) => {
    if (step.step !== 'configure') return;
    dispatch({ type: 'checkStarted' });
    try {
      dispatch({ type: 'runStarted', status: await runCookieImport(step.check.checkId, target) });
    } catch (error) {
      dispatch({ type: 'runFailed', message: error instanceof Error ? error.message : String(error) });
    }
  };

  const onStatus = (status: BrowserCookieImportRunStatus) => {
    dispatch({ type: 'statusChanged', status });
    if (status.state === 'done') {
      void queryClient.invalidateQueries({ queryKey: COOKIE_IMPORT_SOURCES_KEY });
      void queryClient.invalidateQueries({ queryKey: BROWSER_PROFILES_KEY });
    }
  };

  const openTab = async (profileId: string) => {
    setOpening(true);
    try {
      const owner: BrowserTabOwner = opener?.owner ?? { kind: 'floating' };
      await openBrowserTab({ owner, profileId });
      if (opener === null) {
        // CP-P9-3: without an opener, show the floating tabs in the active deck.
        onNavigate('command-deck');
        openInActiveDeck(dock, owner);
      }
      const name = step.step === 'done' ? (step.status.result?.profileName ?? 'the profile') : 'the profile';
      toast.success(`Opened a tab with ${name}.`);
      onClose();
      setOpening(false);
    } catch (error) {
      // No `finally`: the React Compiler cannot lower a try statement with one.
      setOpening(false);
      toast.error(error instanceof Error ? error.message : String(error));
    }
  };

  const list = sources.data;
  const waitInput = step.step === 'wait' ? step.input : null;
  const waitBrowser =
    waitInput?.kind === 'browser' ? (list?.sources.find((source) => source.id === waitInput.sourceId)?.name ?? 'the browser') : 'the browser';
  const firefox = list?.sources.find((source) => (source.id === 'firefox' || source.id === 'zen') && source.blocked === null && source.profiles.length > 0);
  const firefoxProfile = firefox?.profiles[0];

  return (
    <Modal title="Import cookies" size="wide" onClose={onClose} dismissible={closable}>
      <StepIndicator current={wizardStepIndex(step)} />
      {step.step === 'source' && (
        <SourceStep
          sources={list}
          loadError={sources.error ? sources.error.message : null}
          error={state.error}
          pending={state.pending}
          onCheck={(input, browser) => void runCheck(input, browser)}
          onWhy={(source) => dispatch({ type: 'showBlocked', reason: source.blocked ?? 'unsupportedPlatform', browser: source.name })}
          onFileError={(message) => dispatch({ type: 'localError', message })}
          onCancel={onClose}
        />
      )}
      {step.step === 'wait' && (
        <WaitStep
          wait={step.wait}
          reason={step.failure.reason}
          browser={waitBrowser}
          platform={list?.platform ?? ''}
          input={step.input}
          serverCopy={{ title: step.failure.title, message: step.failure.message }}
          pending={state.pending}
          onRetry={(input) => void runCheck(input, input.kind === 'browser' ? waitBrowser : input.fileName)}
          onBack={() => dispatch({ type: 'back' })}
          onCancel={onClose}
          onOpenSystemSettings={() => void openFullDiskAccessSettings().catch((error: unknown) => toast.error(String(error)))}
        />
      )}
      {step.step === 'blocked' && (
        <BlockedStep
          reason={step.reason}
          browser={step.browser}
          firefoxLabel={firefox && firefoxProfile ? `${firefox.name} · ${firefoxProfile.name}` : null}
          onBack={() => dispatch({ type: 'back' })}
          onChooseFile={() => fileInput.current?.click()}
          onImportFirefox={() =>
            firefox && firefoxProfile && void runCheck({ kind: 'browser', sourceId: firefox.id, profileDirectory: firefoxProfile.directory }, firefox.name)
          }
          onCancel={onClose}
        />
      )}
      {step.step === 'configure' && (
        <ConfigureStep
          check={step.check}
          machine={list?.machine ?? 'this machine'}
          profiles={profiles.data?.profiles ?? []}
          targetProfileId={targetProfileId}
          pending={state.pending}
          error={state.error}
          onImport={(target) => void startImport(target)}
          onBack={() => dispatch({ type: 'back' })}
          onCancel={onClose}
        />
      )}
      {step.step === 'progress' && <ProgressStep check={step.check} status={step.status} onStatus={onStatus} onCancel={onClose} />}
      {step.step === 'done' && <DoneStep status={step.status} opening={opening} onOpenTab={(profileId) => void openTab(profileId)} onDone={onClose} />}
      <input
        ref={fileInput}
        type="file"
        accept=".json,application/json"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void chooseFile(file);
        }}
      />
    </Modal>
  );
}
