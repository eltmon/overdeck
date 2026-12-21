/**
 * PAN-6398 FR-7: "Add to order book" on an epic previews the book before it
 * writes. On mount the dialog asks `POST /api/orders/from-epic` for a dry run
 * and shows the children in build order with each prerequisite's reason, the
 * prerequisites outside the book and the skipped children. Confirm sends the
 * same request with `dryRun: false`, once.
 *
 * When the epic has no children in the backlog sequence, the dialog offers the
 * old single-issue add instead (D-8: the menu's epic check is a cheap label and
 * title test; the dry run decides).
 */
import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { useAlert } from '../DialogProvider';
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';
import formStyles from '../shared/ModalForm.module.css';
import { ActionDialogFrame } from './ActionDialogFrame';

export interface EpicOrderBookTarget {
  bookId: string;
  bookName: string;
}

interface EpicBookPreview {
  epic: string;
  hasChildren: boolean;
  target: { kind: 'new'; name: string } | { kind: 'existing'; bookId: string; name: string };
  items: Array<{ issue: string; title: string | null; position: number; prereqs: Array<{ issue: string; label: string }> }>;
  external: Array<{ issue: string; title: string | null; neededBy: string[] }>;
  skipped: Array<{ issue: string; sentence: string }>;
  laneAConcurrency: number;
}

export interface EpicOrderBookDialogProps {
  epicId: string;
  epicTitle: string;
  target: EpicOrderBookTarget | null;
  onClose: () => void;
  /** The old single-issue add: the existing book, or a new book with this name. */
  onAddAlone: (name: string) => Promise<void> | void;
}

async function postFromEpic(body: Record<string, unknown>): Promise<EpicBookPreview> {
  const response = await fetch('/api/orders/from-epic', {
    method: 'POST',
    credentials: 'include',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null) as (EpicBookPreview & { error?: unknown }) | null;
  if (!response.ok) {
    const error = typeof payload?.error === 'string' ? payload.error : `HTTP ${response.status}`;
    throw new Error(error);
  }
  return payload as EpicBookPreview;
}

export function EpicOrderBookDialog({ epicId, epicTitle, target, onClose, onAddAlone }: EpicOrderBookDialogProps) {
  const queryClient = useQueryClient();
  const alert = useAlert();
  const [name, setName] = useState(epicTitle || epicId);
  const [submitting, setSubmitting] = useState(false);
  const targetBody = target ? { bookId: target.bookId } : {};
  const preview = useQuery({
    queryKey: ['order-book-epic-preview', epicId, target?.bookId ?? null],
    queryFn: () => postFromEpic({ epic: epicId, ...targetBody, dryRun: true }),
    retry: false,
  });

  const data = preview.data;
  const count = data?.items.length ?? 0;
  const bookName = target ? target.bookName : name.trim();

  const confirmWrite = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting || count === 0 || (!target && !name.trim())) return;
    setSubmitting(true);
    let written: EpicBookPreview;
    try {
      written = await postFromEpic({ epic: epicId, ...(target ? targetBody : { name: name.trim() }), dryRun: false });
    } catch (cause) {
      setSubmitting(false);
      await alert({ message: cause instanceof Error ? cause.message : String(cause), variant: 'error' });
      return;
    }
    // Confirm stays disabled until the dialog closes, so a slow refetch cannot let a second click write again.
    await queryClient.invalidateQueries({ queryKey: ['order-books'] });
    toast.success(`Added ${written.items.length} issues from ${epicId} to ${written.target.name}`);
    onClose();
  };

  const addAlone = async () => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await onAddAlone(bookName || epicId);
    } catch {
      // The shared action hook presents the server error.
      setSubmitting(false);
      return;
    }
    setSubmitting(false);
    onClose();
  };

  const label = target ? `Add ${epicId} to ${target.bookName}` : `New order book from ${epicId}`;
  const cancel = <button type="button" className={formStyles.button} onClick={onClose}>Cancel</button>;

  if (preview.isPending) {
    return (
      <ActionDialogFrame label={label} onClose={onClose}>
        <div className={formStyles.form}>
          <p className={formStyles.text}>Working out the build order…</p>
          <div className="flex justify-end gap-2">{cancel}</div>
        </div>
      </ActionDialogFrame>
    );
  }

  if (preview.isError || !data) {
    return (
      <ActionDialogFrame label={label} onClose={onClose}>
        <div className={formStyles.form}>
          <p className={formStyles.text}>{preview.error instanceof Error ? preview.error.message : 'Could not build the preview.'}</p>
          <div className="flex justify-end gap-2">{cancel}</div>
        </div>
      </ActionDialogFrame>
    );
  }

  if (!data.hasChildren) {
    return (
      <ActionDialogFrame label={label} onClose={onClose}>
        <div className={formStyles.form}>
          <p className={formStyles.text}>{`${epicId} has no child issues in the backlog sequence.`}</p>
          <div className="flex justify-end gap-2">
            {cancel}
            <button type="button" className={formStyles.primaryButton} disabled={submitting} onClick={() => { void addAlone(); }}>
              {`Add ${epicId} alone`}
            </button>
          </div>
        </div>
      </ActionDialogFrame>
    );
  }

  const confirmLabel = target ? `Add ${count} issues to ${target.bookName}` : `Create book and add ${count} issues`;
  return (
    <ActionDialogFrame label={label} onClose={onClose}>
      <form className={formStyles.form} onSubmit={(event) => { void confirmWrite(event); }}>
        {target ? null : (
          <label className={formStyles.field}>
            <span className={formStyles.label}>Book name</span>
            <input autoFocus value={name} onChange={(event) => setName(event.target.value)} className={formStyles.input} />
          </label>
        )}
        <ol className="flex max-h-72 flex-col gap-1 overflow-y-auto text-sm" aria-label="Build order">
          {data.items.map((item) => (
            <li key={item.issue} data-issue={item.issue}>
              <div>{`${item.position}. ${item.issue}${item.title ? ` ${item.title}` : ''}`}</div>
              {item.prereqs.map((prereq) => (
                <div key={prereq.issue} className="pl-5 text-xs text-muted-foreground">{`after ${prereq.label}`}</div>
              ))}
            </li>
          ))}
        </ol>
        {data.external.length > 0 ? (
          <div className={formStyles.field}>
            <span className={formStyles.label}>Prerequisites outside this book</span>
            <ul className="text-xs text-muted-foreground">
              {data.external.map((entry) => (
                <li key={entry.issue}>{`${entry.issue}${entry.title ? ` ${entry.title}` : ''}, needed by ${entry.neededBy.join(', ')}`}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {data.skipped.length > 0 ? (
          <div className={formStyles.field}>
            <span className={formStyles.label}>Skipped</span>
            <ul className="text-xs text-muted-foreground">
              {data.skipped.map((entry) => <li key={entry.issue}>{entry.sentence}</li>)}
            </ul>
          </div>
        ) : null}
        <p className={formStyles.hint}>
          {`Every issue goes to the parallel lane; prerequisites keep the order. It runs ${data.laneAConcurrency} at a time; raise the parallel limit on the Orders page.`}
        </p>
        <div className="flex justify-end gap-2">
          {cancel}
          <button type="submit" className={formStyles.primaryButton} disabled={count === 0 || submitting || (!target && !name.trim())}>
            {submitting ? 'Adding…' : confirmLabel}
          </button>
        </div>
      </form>
    </ActionDialogFrame>
  );
}
