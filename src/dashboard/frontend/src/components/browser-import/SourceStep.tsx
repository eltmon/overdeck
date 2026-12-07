/**
 * Step 1 of the cookie-import wizard (PAN-6045, approved state `import.source`): the browsers on the
 * dashboard's machine with their profiles and cookie counts, a "Why?" link on a blocked source, the
 * JSON file row, and the Google notice. When the policy refuses import only its message shows.
 */
import { useRef } from 'react';
import { ChevronRight, FileUp, ShieldCheck } from 'lucide-react';
import {
  BROWSER_COOKIE_IMPORT_APP_BOUND_ROW_COPY,
  BROWSER_COOKIE_IMPORT_MAX_FILE_BYTES,
  browserCookieImportFailureCopy,
  type BrowserCookieImportCheckInput,
  type BrowserCookieImportSource,
  type BrowserCookieImportSourceList,
} from '@overdeck/contracts';
import { formatCount } from './cookieImportWizardLogic';
import { StepActions } from './StepActions';

export interface SourceStepProps {
  readonly sources: BrowserCookieImportSourceList | undefined;
  readonly loadError: string | null;
  readonly error: string | null;
  readonly pending: boolean;
  readonly onCheck: (input: BrowserCookieImportCheckInput, browser: string) => void;
  readonly onWhy: (source: BrowserCookieImportSource) => void;
  readonly onFileError: (message: string) => void;
  readonly onCancel: () => void;
}

const ROW = 'flex min-h-11 w-full items-center gap-2.5 border-t border-border px-3 py-[7px] text-left first:border-t-0';

const countLine = (count: number | null) => (count === null ? 'Cookie count unavailable' : `${formatCount(count)} cookies`);

function blockedLine(source: BrowserCookieImportSource): string {
  if (source.blocked === 'appBoundEncryption') return BROWSER_COOKIE_IMPORT_APP_BOUND_ROW_COPY;
  return browserCookieImportFailureCopy(source.blocked ?? 'unsupportedPlatform', { browser: source.name }).body;
}

export function SourceStep({ sources, loadError, error, pending, onCheck, onWhy, onFileError, onCancel }: SourceStepProps) {
  const fileInput = useRef<HTMLInputElement | null>(null);

  const readFile = async (file: File) => {
    if (file.size > BROWSER_COOKIE_IMPORT_MAX_FILE_BYTES) {
      onFileError(browserCookieImportFailureCopy('fileTooLarge', {}).body);
      return;
    }
    onCheck({ kind: 'file', fileName: file.name, text: await file.text() }, file.name);
  };

  if (loadError !== null) {
    return (
      <div className="flex flex-col gap-3 text-sm">
        <p className="text-destructive-foreground">{loadError}</p>
        <StepActions onCancel={onCancel} />
      </div>
    );
  }
  if (sources === undefined) return <p className="text-sm text-muted-foreground">Looking for browsers on this machine…</p>;
  if (!sources.policy.allowed) {
    return (
      <div className="flex flex-col gap-3 text-sm">
        <p className="text-body-foreground">{sources.policy.message ?? 'Cookie import is off.'}</p>
        {sources.policy.supportUrl && (
          <a href={sources.policy.supportUrl} target="_blank" rel="noreferrer" className="text-xs underline">
            Get help from {sources.policy.organization ?? 'your administrator'}
          </a>
        )}
        <StepActions onCancel={onCancel} />
      </div>
    );
  }

  const rows = sources.sources.flatMap((source) =>
    source.profiles.map((profile) => ({ source, profile, key: `${source.id}:${profile.directory}` })),
  );
  return (
    <div className="flex flex-col gap-3 text-[13px]">
      <p className="text-body-foreground">
        Copy sign-ins from a browser on this machine (<span className="font-mono">{sources.machine}</span>) into an Overdeck browser
        profile, so agents and you start signed in.
      </p>
      {rows.length === 0 && (
        <p className="text-muted-foreground">
          No browsers with cookies were found on this machine ({sources.machine}).
        </p>
      )}
      <div role="radiogroup" aria-label="Browsers on this machine" className="overflow-hidden rounded-md border border-border">
        {rows.map(({ source, profile, key }) => {
          const label = `${source.name} · ${profile.name}`;
          if (source.blocked !== null) {
            return (
              <div key={key} className={`${ROW} text-muted-foreground`}>
                <span aria-hidden="true" className="h-3.5 w-3.5 shrink-0 rounded-full border-[1.5px] border-dashed border-input" />
                <span className="flex min-w-0 flex-1 flex-col leading-snug">
                  <span>{label}</span>
                  <span className="text-xs">
                    {profile.cookieCount === null ? '' : `${formatCount(profile.cookieCount)} cookies · `}
                    {blockedLine(source)}
                  </span>
                </span>
                <button type="button" className="whitespace-nowrap text-xs underline" onClick={() => onWhy(source)}>
                  Why?
                </button>
              </div>
            );
          }
          return (
            <button
              key={key}
              type="button"
              role="radio"
              aria-checked="false"
              disabled={pending}
              className={`${ROW} text-foreground hover:bg-muted/60 disabled:opacity-60`}
              onClick={() => onCheck({ kind: 'browser', sourceId: source.id, profileDirectory: profile.directory }, source.name)}
            >
              <span aria-hidden="true" className="h-3.5 w-3.5 shrink-0 rounded-full border-[1.5px] border-input" />
              <span className="flex min-w-0 flex-1 flex-col leading-snug">
                <span>{label}</span>
                <span className="text-xs text-muted-foreground">{countLine(profile.cookieCount)}</span>
              </span>
              <span className="flex items-center whitespace-nowrap text-xs text-muted-foreground">
                Continue <ChevronRight className="h-3 w-3" aria-hidden="true" />
              </span>
            </button>
          );
        })}
        <button
          type="button"
          disabled={pending}
          className={`${ROW} text-foreground hover:bg-muted/60 disabled:opacity-60`}
          onClick={() => fileInput.current?.click()}
        >
          <FileUp className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="flex min-w-0 flex-1 flex-col leading-snug">
            <span>Import from a JSON file…</span>
            <span className="text-xs text-muted-foreground">An export from a browser extension</span>
          </span>
          <span className="whitespace-nowrap text-xs text-muted-foreground">Choose file ›</span>
        </button>
      </div>
      <input
        ref={fileInput}
        type="file"
        accept=".json,application/json"
        className="hidden"
        data-testid="cookie-import-file"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void readFile(file);
        }}
      />
      {error !== null && (
        <p role="alert" className="text-xs text-destructive-foreground">
          {error}
        </p>
      )}
      <p className="flex items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-body-foreground">
        <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        Google sign-ins are never imported. Sign in to Google in this browser.
      </p>
      <StepActions onCancel={onCancel} />
    </div>
  );
}
