/**
 * The last step of the Add-project dialog (PAN-8059): what the added projects
 * still need before work on an issue can run in them. The projects exist by
 * now, so this step only informs and offers one change: write the checks that
 * the project's own scripts provide.
 *
 * The sentences come from the server (`src/lib/projects/setup-gaps.ts`), so the
 * dialog and `pan project add` say the same.
 */

import { useEffect, useId, useRef, useState } from 'react';
import { fetchWithTimeout } from '../../../lib/apiFetch.js';
import { dashboardMutationJsonHeaders } from '../../../lib/wsTransport.js';
import { AddProjectHeading } from './AddProjectHeading.js';
import { buttonClass } from './ProjectCreateForm.js';
import type { CreatedProject } from './projectCreateTypes.js';

interface AddProjectSetupStepProps {
  titleId?: string;
  /** Every project that was just added; the ones without gaps are not shown. */
  projects: CreatedProject[];
  onDone: () => void;
  /** True while the checks are being written, so the dialog keeps itself open. */
  onBusyChange?: (busy: boolean) => void;
}

/** Asks the server to write the project's own checks. Returns what went wrong, or null. */
async function writeChecks(project: CreatedProject): Promise<string | null> {
  try {
    const response = await fetchWithTimeout(`/api/projects/${encodeURIComponent(project.key)}/finish-setup`, {
      method: 'POST',
      credentials: 'include',
      headers: await dashboardMutationJsonHeaders(),
      body: JSON.stringify({ expectedPath: project.path, scriptGates: true }),
    });
    if (response.ok) return null;
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    return body?.error ?? `HTTP ${response.status}`;
  } catch {
    return 'Could not reach the server. Try again.';
  }
}

const hasFittingChecks = (project: CreatedProject): boolean => (project.setupGaps?.gates?.fitting.length ?? 0) > 0;

export function AddProjectSetupStep({ titleId, projects, onDone, onBusyChange }: AddProjectSetupStepProps) {
  const ids = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [ticked, setTicked] = useState<Set<string>>(
    () => new Set(projects.filter(hasFittingChecks).map((project) => project.key)),
  );
  const [written, setWritten] = useState<Set<string>>(() => new Set());
  const [failures, setFailures] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  // The step that had focus is gone. The modal hears Escape only from inside.
  useEffect(() => {
    rootRef.current?.focus();
  }, []);

  useEffect(() => {
    onBusyChange?.(saving);
    return () => onBusyChange?.(false);
  }, [saving, onBusyChange]);

  const toggle = (key: string) => {
    const next = new Set(ticked);
    if (!next.delete(key)) next.add(key);
    setTicked(next);
    setFailures(Object.fromEntries(Object.entries(failures).filter(([failed]) => failed !== key)));
  };

  const finish = async () => {
    setSaving(true);
    const done = new Set(written);
    const failed: Record<string, string> = {};
    for (const project of projects) {
      if (!ticked.has(project.key) || done.has(project.key)) continue;
      const message = await writeChecks(project);
      if (message === null) done.add(project.key);
      else failed[project.key] = message;
    }
    setWritten(done);
    setFailures(failed);
    setSaving(false);
    if (Object.keys(failed).length === 0) onDone();
  };

  return (
    <div ref={rootRef} tabIndex={-1} className="mx-auto w-full max-w-[42rem] px-6 py-12 focus:outline-none">
      <AddProjectHeading titleId={titleId} />
      <p className="mt-2 text-sm text-foreground">Added. This is still missing for work on issues:</p>

      <div className="mt-6 space-y-6">
        {projects.map((project, index) => {
          const gaps = project.setupGaps;
          if (!gaps) return null;
          const nameId = `${ids}-${index}`;
          return (
            <section key={project.key} aria-labelledby={nameId} className="space-y-2">
              <h2 id={nameId} className="text-sm font-medium text-foreground">
                {project.name}
              </h2>
              {gaps.tracker && <p className="text-sm text-muted-foreground">{gaps.tracker}</p>}
              {gaps.gates && <p className="text-sm text-muted-foreground">{gaps.gates.message}</p>}
              {gaps.gates && hasFittingChecks(project) && (
                <>
                  <label className="flex items-center gap-2 text-sm font-medium text-foreground">
                    <input
                      type="checkbox"
                      checked={ticked.has(project.key)}
                      disabled={saving || written.has(project.key)}
                      onChange={() => toggle(project.key)}
                    />
                    Use the checks this project has
                  </label>
                  <ul className="space-y-1">
                    {gaps.gates.fitting.map((gate) => (
                      <li key={gate.name} className="font-mono text-xs text-muted-foreground">
                        {gate.command}
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {failures[project.key] && (
                <p role="alert" className="text-sm text-destructive">
                  {failures[project.key]}
                </p>
              )}
            </section>
          );
        })}
      </div>

      <button type="button" disabled={saving} onClick={() => void finish()} className={`mt-8 ${buttonClass}`}>
        {saving ? 'Saving…' : 'Done'}
      </button>
    </div>
  );
}
