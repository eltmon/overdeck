/**
 * The New profile dialog (PAN-6044, PRD §5.15, approved design `profiles.new`): a name and what
 * the profile is used for. P8b passes `extraUseFor` to add "This tab only" and "New tabs in
 * <workspace>" when it opens the dialog from a pane's profile chip.
 *
 * PAN-6045 (P9): "Start from" chooses an empty profile or one that imports cookies; with the import
 * the submit reads "Create and import…" and the cookie-import wizard opens for the new profile.
 */
import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { BROWSER_PROFILE_NAME_MAX_LENGTH } from '@overdeck/contracts';
import { Modal } from '../../shared/Modal';
import formStyles from '../../shared/ModalForm.module.css';
import { fetchRegisteredProjects } from '../../CommandDeck/UnknownProjectState';
import { useCookieImportWizard } from '../../../lib/cookieImportWizardStore';
import { useCreateBrowserProfile } from './browserSettingsApi';

export interface NewProfileDialogProps {
  open: boolean;
  onClose: () => void;
  /** More "Use for" choices (P8b). */
  extraUseFor?: ReactNode;
}

export function NewProfileDialog({ open, onClose, extraUseFor }: NewProfileDialogProps) {
  const [name, setName] = useState('');
  const [useFor, setUseFor] = useState<'later' | 'project'>('later');
  const [projectKey, setProjectKey] = useState('');
  const [startFrom, setStartFrom] = useState<'empty' | 'import'>('empty');
  const create = useCreateBrowserProfile();
  const { data: projects = [] } = useQuery({
    queryKey: ['registered-projects'],
    queryFn: fetchRegisteredProjects,
    staleTime: 60000,
    enabled: open,
  });

  if (!open) return null;

  const close = () => {
    setName('');
    setUseFor('later');
    setProjectKey('');
    setStartFrom('empty');
    create.reset();
    onClose();
  };

  const chosenProject = projectKey || projects[0]?.key || '';
  const canCreate = name.trim() !== '' && (useFor === 'later' || chosenProject !== '') && !create.isPending;

  const submit = () => {
    if (!canCreate) return;
    create.mutate(
      { name: name.trim(), ...(useFor === 'project' ? { bindTo: { kind: 'project', projectKey: chosenProject } } : {}) },
      {
        onSuccess: (created) => {
          const importCookies = startFrom === 'import';
          close();
          if (importCookies) useCookieImportWizard.getState().open({ targetProfileId: created.id });
        },
      },
    );
  };

  return (
    <Modal
      title="New profile"
      size="narrow"
      onClose={close}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      footer={
        <>
          <button type="button" onClick={close} className={formStyles.button}>
            Cancel
          </button>
          <button type="submit" disabled={!canCreate} className={formStyles.primaryButton}>
            {startFrom === 'import' ? 'Create and import…' : 'Create'}
          </button>
        </>
      }
    >
      <div className={formStyles.form}>
        <div className={formStyles.field}>
          <label htmlFor="new-profile-name" className={formStyles.label}>
            Name
          </label>
          <input
            id="new-profile-name"
            type="text"
            autoFocus
            maxLength={BROWSER_PROFILE_NAME_MAX_LENGTH}
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              if (create.error) create.reset();
            }}
            className={formStyles.input}
            aria-invalid={create.error ? true : undefined}
            aria-describedby={create.error ? 'new-profile-name-error' : undefined}
          />
          {create.error && (
            <span id="new-profile-name-error" role="alert" className={formStyles.error}>
              {create.error.message}
            </span>
          )}
        </div>
        <fieldset className={formStyles.field}>
          <legend className={formStyles.label}>Use for</legend>
          <label className="flex items-center gap-2 text-sm text-foreground">
            <input type="radio" name="new-profile-use" checked={useFor === 'later'} onChange={() => setUseFor('later')} />
            Choose later
          </label>
          <label className="flex items-center gap-2 text-sm text-foreground">
            <input type="radio" name="new-profile-use" checked={useFor === 'project'} onChange={() => setUseFor('project')} />
            New tabs in a project
          </label>
          {useFor === 'project' && (
            <select
              aria-label="Project"
              value={chosenProject}
              onChange={(event) => setProjectKey(event.target.value)}
              className={formStyles.input}
            >
              {projects.length === 0 && <option value="">No registered projects</option>}
              {projects.map((project) => (
                <option key={project.key} value={project.key}>
                  {project.name ?? project.key}
                </option>
              ))}
            </select>
          )}
          {extraUseFor}
        </fieldset>
        <fieldset className={formStyles.field}>
          <legend className={formStyles.label}>Start from</legend>
          <label className="flex items-center gap-2 text-sm text-foreground">
            <input type="radio" name="new-profile-start" checked={startFrom === 'empty'} onChange={() => setStartFrom('empty')} />
            Empty
          </label>
          <label className="flex items-center gap-2 text-sm text-foreground">
            <input type="radio" name="new-profile-start" checked={startFrom === 'import'} onChange={() => setStartFrom('import')} />
            Import cookies from a browser
          </label>
        </fieldset>
      </div>
    </Modal>
  );
}
