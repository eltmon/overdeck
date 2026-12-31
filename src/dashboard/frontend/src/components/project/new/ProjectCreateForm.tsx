/**
 * The chosen-mode body of the Add-project flow: one mode's fields, Options,
 * the folder picker, the destination line, and the single-truth action and
 * status area (PAN-3836 WI-4, extracted for PAN-4281 D24).
 *
 * Moved, not rewritten, out of `NewProjectPage` so the page and the Add-project
 * dialog render the same form. The caller owns the `useProjectCreateIntent`
 * state and passes it in; the form renders whichever mode that state is in.
 *
 * Uncommon settings live under Options rather than as required decisions, and
 * Options opens itself when a finding lands inside it.
 */

import { AddProjectHeading } from './AddProjectHeading.js';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { settingsPlaceHref } from '@overdeck/contracts';
import { FolderPicker } from '../../CommandDeck/FolderPicker.js';
import { INTEGRATIONS_QUERY_KEY, loadIntegrations } from '../../Settings/anywhere/integrationsApi.js';
import type { useProjectCreateIntent } from './useProjectCreateIntent.js';
import type {
  ProjectCreateMode,
  ProjectIntentField,
  ProjectIntentFinding,
} from './projectCreateTypes.js';

/**
 * The project-versus-workspace guidance. "workspace" is a simple-mode banned
 * word, so the dialog's start and folder steps show it on the full page only.
 */
export function ProjectWorkspaceGuide() {
  return (
    <p className="mt-2 text-sm text-muted-foreground">
      A project is a repository or folder. To make another checkout of a project you already
      use,{' '}
      <a className="underline" href="/workspaces/new">
        create a workspace
      </a>
      .
    </p>
  );
}

/**
 * This machine's connected Jira sites as suggestions for the site field, and the way to connect one
 * (PAN-6924), which is an API token while the sign-in is not offered (PAN-8217). The field takes any URL either way, and a list that cannot be read adds nothing. The
 * link opens a new tab so the half-filled form stays.
 */
function JiraSiteSuggestions({ listId }: { listId: string }) {
  const { data } = useQuery({ queryKey: INTEGRATIONS_QUERY_KEY, queryFn: loadIntegrations, retry: false });
  if (!data) return null;
  const sites = (data.jiraBindings?.sites ?? []).filter((entry) => entry.state === 'selected');
  return (
    <>
      <datalist id={listId}>
        {sites.map((entry) => (
          <option key={entry.site} value={entry.site} />
        ))}
      </datalist>
      <a className="mt-1 inline-block text-sm text-muted-foreground underline" href={settingsPlaceHref('tracker-keys-connect-jira')} target="_blank" rel="noopener noreferrer">
        {data.jiraSignIn === 'available' ? 'Connect Jira' : 'Add an API token'}
      </a>
    </>
  );
}

/**
 * The repository of the tickets (PAN-8091). The typed text goes to the form on blur and on Enter, not per key: a
 * half-typed name is a read on GitHub that answers "not found". Enter never submits the form from here.
 */
function TicketsRepositoryField({ id, create }: { id: string; create: ReturnType<typeof useProjectCreateIntent> }) {
  const { issuesRepo, setIssuesRepo, findingsFor, intent } = create;
  const [draft, setDraft] = useState<string | null>(null);
  const findings = findingsFor('issuesRepo');
  const notice = intent?.notices?.find((entry) => entry.code === 'issues-repo-public');
  const finish = () => {
    if (draft === null) return;
    setIssuesRepo(draft.trim());
    setDraft(null);
  };
  return (
    <div>
      <label className={labelClass} htmlFor={id}>
        Tickets repository
      </label>
      <input
        id={id}
        className={`${inputClass} font-mono`}
        value={draft ?? issuesRepo}
        placeholder="acme/web-private"
        aria-invalid={findings.length > 0}
        aria-describedby={findings.length ? `${id}-error` : undefined}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={finish}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
          event.preventDefault();
          // Ctrl+Enter submits the form, but not before this value was checked.
          if (draft !== null && draft.trim() !== issuesRepo) event.stopPropagation();
          finish();
        }}
      />
      <p className="mt-1 text-sm text-muted-foreground">
        Only when the issues are in another GitHub repository than the code.
      </p>
      {notice && <p role="status" className="mt-1 text-sm text-warning-foreground">{notice.message}</p>}
      <Findings findings={findings} id={`${id}-error`} />
    </div>
  );
}

interface ProjectCreateFormProps {
  create: ReturnType<typeof useProjectCreateIntent>;
  /** Id for the title, so a dialog can label itself with it. */
  titleId?: string;
  /** A notice shown under the heading, e.g. the repository-root snap. */
  banner?: React.ReactNode;
  /** "Change": go back to choosing how to add the project. */
  onChange: () => void;
  onCancel: () => void;
}

const CTA_LABEL: Record<ProjectCreateMode, string> = {
  clone: 'Clone repository',
  existing: 'Add project',
  new: 'Create project',
};

/** Fields that live behind the Options disclosure. */
const OPTION_FIELDS: ReadonlyArray<ProjectIntentField> = ['name', 'issuePrefix', 'parentDir', 'jiraSite', 'issuesRepo'];

export const inputClass =
  'w-full rounded border border-border bg-surface px-3 py-2 text-sm text-foreground ' +
  'focus:outline-none focus:ring-2 focus:ring-primary-ink';
export const labelClass = 'mb-1 block text-sm font-medium text-foreground';
export const buttonClass =
  'rounded border border-border px-3 py-2 text-sm text-foreground hover:bg-surface-hover ' +
  'disabled:cursor-not-allowed disabled:opacity-50';

function Findings({ findings, id }: { findings: ProjectIntentFinding[]; id: string }) {
  if (findings.length === 0) return null;
  return (
    <div id={id} role="alert" className="mt-1 space-y-1">
      {findings.map((finding) => (
        <p key={finding.code} className="text-sm text-danger">
          {finding.message}
          {finding.detail ? <span className="ml-1 font-mono text-xs opacity-80">{finding.detail}</span> : null}
        </p>
      ))}
    </div>
  );
}

export function ProjectCreateForm({ create, titleId, banner, onChange, onCancel }: ProjectCreateFormProps) {
  const ids = useId();
  const urlId = `${ids}-url`;
  const pathId = `${ids}-path`;
  const parentId = `${ids}-parent`;
  const nameId = `${ids}-name`;
  const prefixId = `${ids}-prefix`;
  const trackerId = `${ids}-tracker`;
  const jiraSiteId = `${ids}-jira-site`;
  const optionsId = `${ids}-options`;
  const statusId = `${ids}-status`;

  const {
    mode,
    setMode,
    url,
    setUrl,
    path,
    setPath,
    parentDir,
    setParentDir,
    name,
    setName,
    issuePrefix,
    setIssuePrefix,
    tracker,
    setTracker,
    jiraSite,
    setJiraSite,
    staysLocal,
    setStaysLocal,
    hasOverrides,
    resetOverrides,
    intent,
    checking,
    resolveError,
    submission,
    frozen,
    canCreate,
    findingsFor,
    submit,
    cancel,
    checkAgain,
    finishSetup,
    dismissFailure,
  } = create;

  const [optionsOpen, setOptionsOpen] = useState(false);
  const [picker, setPicker] = useState<null | 'path' | 'parentDir'>(null);
  const firstFieldRef = useRef<HTMLInputElement | null>(null);
  const errorRef = useRef<HTMLDivElement | null>(null);
  const browseReturnRef = useRef<HTMLButtonElement | null>(null);

  const optionFindings = useMemo(
    () => OPTION_FIELDS.flatMap((field) => findingsFor(field)),
    [findingsFor],
  );

  // A finding the operator cannot see is a dead end, so Options opens itself.
  useEffect(() => {
    if (optionFindings.length > 0) setOptionsOpen(true);
  }, [optionFindings.length]);

  // Focus the field that starts each mode — but never steal focus when a
  // resolve merely returns.
  useEffect(() => {
    firstFieldRef.current?.focus();
  }, [mode]);

  useEffect(() => {
    if (submission.kind === 'failed' || submission.kind === 'needs-setup') {
      errorRef.current?.focus();
    }
  }, [submission.kind]);

  const handleSubmit = useCallback(() => {
    if (canCreate) void submit();
  }, [canCreate, submit]);

  // Ctrl/Cmd+Enter submits once. `isComposing` keeps an IME commit from
  // counting as a submit.
  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (event.nativeEvent.isComposing) return;
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault();
        handleSubmit();
      }
    },
    [handleSubmit],
  );

  // Plain Enter in the one field clone and create need submits once resolve has
  // cleared it (FR-6). preventDefault stops the form's own implicit submit, so
  // this is the only path; modified Enters fall through to handleKeyDown.
  const handleEnterSubmit = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      handleSubmit();
    },
    [handleSubmit],
  );

  const openPicker = useCallback((field: 'path' | 'parentDir', trigger: HTMLButtonElement | null) => {
    browseReturnRef.current = trigger;
    setPicker(field);
  }, []);

  const closePicker = useCallback(() => {
    setPicker(null);
    // Focus goes back where it came from, not to the top of the page.
    browseReturnRef.current?.focus();
  }, []);

  // ─── Form ─────────────────────────────────────────────────────────────────
  const targetPath = intent?.path ?? null;
  const destinationLine =
    mode === 'existing'
      ? targetPath && `Will add ${targetPath}`
      : targetPath && `Will ${mode === 'clone' ? 'clone' : 'create'} to ${targetPath}`;

  return (
    <form
      className="mx-auto w-full max-w-[42rem] px-6 py-12"
      onSubmit={(event) => {
        event.preventDefault();
        handleSubmit();
      }}
      onKeyDown={handleKeyDown}
    >
      <AddProjectHeading titleId={titleId}>
        <button
          type="button"
          disabled={frozen}
          onClick={onChange}
          className="text-sm text-muted-foreground underline disabled:opacity-50"
        >
          Change
        </button>
      </AddProjectHeading>
      <ProjectWorkspaceGuide />
      {banner}

      <fieldset disabled={frozen} className="mt-8 space-y-5 border-0 p-0">
        {mode === 'clone' && (
          <div>
            <label className={labelClass} htmlFor={urlId}>
              Repository URL
            </label>
            <input
              id={urlId}
              ref={firstFieldRef}
              className={inputClass}
              value={url}
              placeholder="https://github.com/owner/repo or owner/repo"
              aria-invalid={findingsFor('url').length > 0}
              aria-describedby={findingsFor('url').length ? `${urlId}-error` : undefined}
              onChange={(event) => setUrl(event.target.value)}
              onKeyDown={handleEnterSubmit}
            />
            <Findings findings={findingsFor('url')} id={`${urlId}-error`} />
          </div>
        )}

        {mode === 'existing' && (
          <div>
            <label className={labelClass} htmlFor={pathId}>
              Folder
            </label>
            <div className="flex gap-2">
              <input
                id={pathId}
                ref={firstFieldRef}
                className={`${inputClass} font-mono`}
                value={path}
                placeholder="/home/you/Projects/my-repo"
                aria-invalid={findingsFor('path').length > 0}
                aria-describedby={findingsFor('path').length ? `${pathId}-error` : undefined}
                onChange={(event) => setPath(event.target.value)}
              />
              <button
                type="button"
                className={buttonClass}
                onClick={(event) => openPicker('path', event.currentTarget)}
              >
                Browse server folders
              </button>
            </div>
            <Findings findings={findingsFor('path')} id={`${pathId}-error`} />
            {intent && !findingsFor('path').length && (
              <p className="mt-1 text-sm text-muted-foreground">
                {intent.isGitRepository
                  ? 'This folder is a Git repository.'
                  : 'This folder is not a Git repository. It can still be a project.'}
              </p>
            )}
          </div>
        )}

        {mode === 'new' && (
          <div>
            <label className={labelClass} htmlFor={nameId}>
              Project name
            </label>
            <input
              id={nameId}
              ref={firstFieldRef}
              data-testid="new-project-name-input"
              className={inputClass}
              value={name}
              placeholder="my-project"
              aria-invalid={findingsFor('name').length > 0}
              aria-describedby={findingsFor('name').length ? `${nameId}-error` : undefined}
              onChange={(event) => setName(event.target.value)}
              onKeyDown={handleEnterSubmit}
            />
            <Findings findings={findingsFor('name')} id={`${nameId}-error`} />
            {intent && (
              <p className="mt-1 text-sm text-muted-foreground">
                Git repository in <span className="font-mono">{intent.parentDir}</span>
              </p>
            )}
          </div>
        )}

        {mode === 'clone' && (
          <div>
            <label className={labelClass} htmlFor={parentId}>
              Parent folder
            </label>
            <div className="flex gap-2">
              <input
                id={parentId}
                className={`${inputClass} font-mono`}
                value={parentDir}
                aria-invalid={findingsFor('parentDir').length > 0}
                onChange={(event) => setParentDir(event.target.value)}
              />
              <button
                type="button"
                className={buttonClass}
                onClick={(event) => openPicker('parentDir', event.currentTarget)}
              >
                Browse
              </button>
            </div>
            <Findings findings={findingsFor('parentDir')} id={`${parentId}-error`} />
          </div>
        )}

        {destinationLine && (
          <p className="text-sm text-foreground">
            {destinationLine.split(/(\/.*)/)[0]}
            <span className="font-mono">{targetPath}</span>
          </p>
        )}

        {intent?.suggestsStaysLocal && (
          <div>
            <label className="flex items-center gap-2 text-sm font-medium text-foreground">
              <input type="checkbox" checked={staysLocal} onChange={(event) => setStaysLocal(event.target.checked)} />
              Keep this project on this computer
            </label>
            <p className="mt-1 text-sm text-muted-foreground">
              This repository has no remote. Overdeck reviews and merges here, never pushes, and there is no other copy.
            </p>
          </div>
        )}

        {/* Options: a disclosure, not a step. */}
        <div>
          <button
            type="button"
            aria-expanded={optionsOpen}
            aria-controls={optionsId}
            onClick={() => setOptionsOpen((open) => !open)}
            className="text-sm text-muted-foreground underline"
          >
            Options
          </button>
          <div id={optionsId} hidden={!optionsOpen} className="mt-3 space-y-4">
            {mode !== 'new' && (
              <div>
                <label className={labelClass} htmlFor={nameId}>
                  Project name
                </label>
                <input
                  id={nameId}
                  data-testid="new-project-name-input"
                  className={inputClass}
                  value={name}
                  aria-invalid={findingsFor('name').length > 0}
                  onChange={(event) => setName(event.target.value)}
                />
                <Findings findings={findingsFor('name')} id={`${nameId}-error`} />
              </div>
            )}
            {mode === 'new' && (
              <div>
                <label className={labelClass} htmlFor={parentId}>
                  Parent folder
                </label>
                <div className="flex gap-2">
                  <input
                    id={parentId}
                    className={`${inputClass} font-mono`}
                    value={parentDir}
                    onChange={(event) => setParentDir(event.target.value)}
                  />
                  <button
                    type="button"
                    className={buttonClass}
                    onClick={(event) => openPicker('parentDir', event.currentTarget)}
                  >
                    Browse
                  </button>
                </div>
                <Findings findings={findingsFor('parentDir')} id={`${parentId}-error`} />
              </div>
            )}
            <div>
              <label className={labelClass} htmlFor={prefixId}>
                Issue prefix
              </label>
              <input
                id={prefixId}
                className={inputClass}
                value={issuePrefix}
                aria-invalid={findingsFor('issuePrefix').length > 0}
                onChange={(event) => setIssuePrefix(event.target.value)}
              />
              <p className="mt-1 text-sm text-muted-foreground">
                Used in issue IDs, for example APP-123.
              </p>
              <Findings findings={findingsFor('issuePrefix')} id={`${prefixId}-error`} />
            </div>
            <div>
              <label className={labelClass} htmlFor={trackerId}>
                Issue tracker
              </label>
              <select
                id={trackerId}
                className={inputClass}
                value={tracker}
                onChange={(event) => setTracker(event.target.value === 'jira' ? 'jira' : '')}
              >
                <option value="">Detect from remote</option>
                <option value="jira">Jira</option>
              </select>
            </div>
            {tracker === 'jira' && (
              <div>
                <label className={labelClass} htmlFor={jiraSiteId}>
                  Jira site URL
                </label>
                <input
                  id={jiraSiteId}
                  className={`${inputClass} font-mono`}
                  value={jiraSite}
                  placeholder="https://acme.atlassian.net"
                  list={`${jiraSiteId}-sites`}
                  aria-invalid={findingsFor('jiraSite').length > 0}
                  aria-describedby={findingsFor('jiraSite').length ? `${jiraSiteId}-error` : undefined}
                  onChange={(event) => setJiraSite(event.target.value)}
                />
                <p className="mt-1 text-sm text-muted-foreground">
                  The issue prefix is your Jira project key, for example ACME.
                </p>
                <JiraSiteSuggestions listId={`${jiraSiteId}-sites`} />
                <Findings findings={findingsFor('jiraSite')} id={`${jiraSiteId}-error`} />
              </div>
            )}
            {tracker !== 'jira' && <TicketsRepositoryField id={`${ids}-issues-repo`} create={create} />}
            {hasOverrides && (
              <button type="button" className={buttonClass} onClick={resetOverrides}>
                Reset to detected values
              </button>
            )}
          </div>
        </div>
      </fieldset>

      {picker && (
        <div className="mt-4 rounded border border-border p-3">
          <FolderPicker
            initialPath={picker === 'path' ? path || undefined : parentDir || undefined}
            onSelect={(selected) => {
              if (picker === 'path') setPath(selected);
              else setParentDir(selected);
              closePicker();
            }}
          />
          <button type="button" className={`mt-2 ${buttonClass}`} onClick={closePicker}>
            Close
          </button>
        </div>
      )}

      {/* Status lives below a stable action area so it never moves the buttons. */}
      <div className="mt-8 flex items-center gap-3">
        <button type="submit" disabled={!canCreate} className={buttonClass}>
          {CTA_LABEL[mode]}
        </button>
        {submission.kind === 'running' && (
          <button type="button" className={buttonClass} onClick={() => void cancel()}>
            Cancel clone
          </button>
        )}
        {submission.kind === 'connection-lost' && submission.exhausted && (
          <button type="button" className={buttonClass} onClick={checkAgain}>
            Check again
          </button>
        )}
        {submission.kind === 'needs-setup' && (
          <button type="button" className={buttonClass} onClick={() => void finishSetup()}>
            Finish setup
          </button>
        )}
        {(submission.kind === 'failed' || submission.kind === 'cancelled') && (
          <button type="button" className={buttonClass} onClick={dismissFailure}>
            Back to the form
          </button>
        )}
        {submission.kind === 'editing' && (
          <button type="button" className={buttonClass} onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>

      <div id={statusId} aria-live="polite" className="mt-4 min-h-[1.5rem] text-sm">
        {checking && submission.kind === 'editing' && (
          <span className="text-muted-foreground">Checking…</span>
        )}
        {resolveError && <span className="text-danger">{resolveError}</span>}

        {submission.kind === 'submitting' && (
          <span className="text-muted-foreground">Preparing clone…</span>
        )}

        {submission.kind === 'running' && (
          <div>
            <span className="text-foreground">
              {submission.progress.phase === 'registering'
                ? 'Finishing project setup…'
                : `${submission.progress.phase}…`}
            </span>
            {submission.progress.percent === null ? (
              // Indeterminate: no fake aria-valuenow.
              <progress className="ml-2 align-middle" aria-label="Clone progress" />
            ) : (
              <progress
                className="ml-2 align-middle"
                aria-label="Clone progress"
                value={submission.progress.percent}
                max={100}
              />
            )}
          </div>
        )}

        {submission.kind === 'cancelling' && (
          <span className="text-muted-foreground">Cancelling clone…</span>
        )}

        {submission.kind === 'connection-lost' && (
          <div className="text-foreground">
            <p>Connection interrupted. The clone may still be running.</p>
            {!submission.exhausted && <p className="text-muted-foreground">Checking status…</p>}
            {submission.lastProgress && (
              // Labelled as stale, and deliberately not an animated bar.
              <p className="text-muted-foreground">
                Last update: {submission.lastProgress.phase}
                {submission.lastProgress.percent !== null
                  ? ` ${submission.lastProgress.percent}%`
                  : ''}
              </p>
            )}
          </div>
        )}

        {submission.kind === 'cancelled' && (
          <span className="text-foreground">The clone was cancelled.</span>
        )}
      </div>

      {(submission.kind === 'failed' || submission.kind === 'needs-setup') && (
        <div
          ref={errorRef}
          tabIndex={-1}
          role="alert"
          className="mt-4 rounded border border-danger p-3"
        >
          <p className="text-sm text-danger">{submission.failure.message}</p>
          {submission.failure.recovery?.action === 'use-existing' && (
            <div className="mt-2 flex gap-2">
              <button
                type="button"
                className={buttonClass}
                onClick={() => {
                  // Neither action deletes anything: this switches to review
                  // the folder that is already there.
                  const existingPath = submission.failure.recovery?.action === 'use-existing'
                    ? submission.failure.recovery.path
                    : '';
                  dismissFailure();
                  setMode('existing');
                  setPath(existingPath);
                }}
              >
                Use existing folder
              </button>
            </div>
          )}
          {submission.failure.detail && (
            <details className="mt-2">
              <summary className="cursor-pointer text-sm text-muted-foreground">Details</summary>
              <pre className="mt-1 overflow-x-auto whitespace-pre-wrap font-mono text-xs text-muted-foreground">
                {submission.failure.detail}
              </pre>
            </details>
          )}
        </div>
      )}
    </form>
  );
}
