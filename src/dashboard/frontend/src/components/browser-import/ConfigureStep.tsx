/**
 * Step 2 of the cookie-import wizard (PAN-6045, approved state `import.configure`): the checked
 * source, the target profile (a new one, named after the source by default, or an existing one
 * other than Incognito), the machine the cookies come from, and the sites in the import.
 */
import { useState } from 'react';
import { Monitor } from 'lucide-react';
import {
  BROWSER_PROFILE_NAME_MAX_LENGTH,
  INCOGNITO_BROWSER_PROFILE_ID,
  type BrowserCookieImportCheck,
  type BrowserCookieImportTarget,
  type BrowserProfileView,
} from '@overdeck/contracts';
import formStyles from '../shared/ModalForm.module.css';
import { formatCount } from './cookieImportWizardLogic';
import { StepActions, domainChipClass } from './StepActions';

export interface ConfigureStepProps {
  readonly check: BrowserCookieImportCheck;
  readonly machine: string;
  readonly profiles: readonly BrowserProfileView[];
  /** Preselects Existing profile with this profile. */
  readonly targetProfileId: string | null;
  readonly pending: boolean;
  readonly error: string | null;
  readonly onImport: (target: BrowserCookieImportTarget) => void;
  readonly onBack: () => void;
  readonly onCancel: () => void;
}

const OPTION = 'flex items-center gap-2 rounded-md border border-border px-2 py-1.5 text-sm text-foreground';

export function ConfigureStep({ check, machine, profiles, targetProfileId, pending, error, onImport, onBack, onCancel }: ConfigureStepProps) {
  const choices = profiles.filter((profile) => profile.id !== INCOGNITO_BROWSER_PROFILE_ID);
  const [kind, setKind] = useState<'new' | 'existing'>(targetProfileId === null ? 'new' : 'existing');
  const [name, setName] = useState(check.sourceLabel.slice(0, BROWSER_PROFILE_NAME_MAX_LENGTH));
  const [profileId, setProfileId] = useState(targetProfileId ?? 'default');
  const isFile = check.sourceName === 'JSON file';
  const canImport = !pending && (kind === 'existing' ? profileId !== '' : name.trim() !== '');

  return (
    <div className="flex flex-col gap-3 text-[13px]">
      <p className="text-body-foreground">
        From <strong className="font-medium">{check.sourceLabel}</strong> · {formatCount(check.total)} cookies
      </p>
      <fieldset className={formStyles.field}>
        <legend className={formStyles.label}>Import into</legend>
        <label className={`${OPTION} ${kind === 'new' ? 'border-foreground/40 bg-muted' : ''}`}>
          <input type="radio" name="cookie-import-target" checked={kind === 'new'} onChange={() => setKind('new')} />
          New profile
          <input
            aria-label="New profile name"
            type="text"
            maxLength={BROWSER_PROFILE_NAME_MAX_LENGTH}
            value={name}
            onFocus={() => setKind('new')}
            onChange={(event) => setName(event.target.value)}
            className={`${formStyles.input} ml-auto w-[200px]`}
          />
        </label>
        <label className={`${OPTION} ${kind === 'existing' ? 'border-foreground/40 bg-muted' : ''}`}>
          <input type="radio" name="cookie-import-target" checked={kind === 'existing'} onChange={() => setKind('existing')} />
          Existing profile
          <select
            aria-label="Existing profile"
            value={profileId}
            onFocus={() => setKind('existing')}
            onChange={(event) => setProfileId(event.target.value)}
            className={`${formStyles.input} ml-auto w-[200px]`}
          >
            {choices.map((profile) => (
              <option key={profile.id} value={profile.id}>
                {profile.name}
              </option>
            ))}
          </select>
        </label>
      </fieldset>
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Monitor className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span>
          {isFile ? 'The file was read on this machine' : `${check.sourceName} is on this machine`} (<span className="font-mono">{machine}</span>).
          Tabs on a linked machine keep their own cookies.
        </span>
      </p>
      <div className={formStyles.field}>
        <span className={formStyles.label}>Sites in this import</span>
        <div className="flex flex-wrap gap-1">
          {check.domains.map((domain) => (
            <span key={domain} className={domainChipClass}>
              {domain}
            </span>
          ))}
          {check.moreDomains > 0 && <span className={domainChipClass}>+{check.moreDomains} more</span>}
        </div>
        <span className="text-xs text-muted-foreground">Google sign-ins are skipped.</span>
      </div>
      {error !== null && (
        <p role="alert" className="text-xs text-destructive-foreground">
          {error}
        </p>
      )}
      <StepActions onCancel={onCancel}>
        <button type="button" className={formStyles.button} onClick={onBack}>
          Back
        </button>
        <button
          type="button"
          className={formStyles.primaryButton}
          disabled={!canImport}
          onClick={() => onImport(kind === 'new' ? { kind: 'new', name: name.trim() } : { kind: 'existing', profileId })}
        >
          Import
        </button>
      </StepActions>
    </div>
  );
}
