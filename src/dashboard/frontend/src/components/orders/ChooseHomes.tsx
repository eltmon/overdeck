/**
 * Choose the home projects of several tickets at once (PAN-7807). Projects that share an issue prefix
 * have the same tickets, and work starts only in the one project that is the ticket's home.
 *
 * A suggestion is preselected with its reason and is saved only with the Save button. A row that the
 * server refuses stays open with the reason; the dialog closes when nothing was refused.
 */
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { ISSUE_HOMES_QUERY_KEY, saveIssueHomes, useTicketHomes } from '../../lib/issueHomes';
import { selectIssues, useDashboardStore } from '../../lib/store';
import type { Issue } from '../../types';
import { Modal } from '../shared/Modal';
import form from '../shared/ModalForm.module.css';
import { errorMessage } from './orderBookApi';

export function ChooseHomes({ issues, onClose }: { issues: readonly string[]; onClose: () => void }) {
  const queryClient = useQueryClient();
  const { data: tickets, error: readError } = useTicketHomes(issues);
  const stored = useDashboardStore(selectIssues) as Issue[];
  /** What a person chose; a ticket without an entry has its suggestion. */
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [refused, setRefused] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const rows = issues.flatMap((id) => {
    const ticket = tickets?.[id];
    if (ticket?.status !== 'missing') return [];
    return [{ id, sharers: ticket.sharers, suggestion: ticket.suggestion, chosen: choices[id] ?? ticket.suggestion?.key ?? '' }];
  });
  const filled = rows.filter((row) => row.chosen !== '');
  const everySharer = [...new Map(rows.flatMap((row) => row.sharers).map((sharer) => [sharer.key, sharer])).values()];

  const setAll = (key: string) => {
    const empty = rows.filter((row) => row.chosen === '' && row.sharers.some((sharer) => sharer.key === key));
    setChoices({ ...choices, ...Object.fromEntries(empty.map((row) => [row.id, key])) });
  };

  const save = async () => {
    setSaving(true);
    setFailure(null);
    try {
      const results = await saveIssueHomes(Object.fromEntries(filled.map((row) => [row.id, row.chosen])));
      const reasons = Object.fromEntries(Object.entries(results).flatMap(([id, result]) => (result.saved ? [] : [[id, result.error]])));
      setRefused(reasons);
      void queryClient.invalidateQueries({ queryKey: ['order-books'] });
      void queryClient.invalidateQueries({ queryKey: ISSUE_HOMES_QUERY_KEY });
      if (Object.keys(reasons).length === 0) onClose();
    } catch (cause) {
      setFailure(errorMessage(cause));
    }
    setSaving(false);
  };

  return (
    <Modal
      title="Choose homes"
      description="Several projects share the prefix of these tickets. Work on a ticket runs in its home project."
      size="wide"
      onClose={onClose}
      dismissible={!saving}
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
      pinned={failure ? <p role="alert" className={form.error}>{failure}</p> : undefined}
      footer={(
        <>
          <button type="button" className={form.button} onClick={onClose} disabled={saving}>Cancel</button>
          <button type="submit" className={form.primaryButton} disabled={saving || filled.length === 0}>
            {saving ? 'Saving…' : filled.length === 0 ? 'Save homes' : `Save ${filled.length} ${filled.length === 1 ? 'home' : 'homes'}`}
          </button>
        </>
      )}
    >
      <div className={form.form}>
        {readError && !tickets && <p role="alert" className={form.error}>{errorMessage(readError)}</p>}
        {!tickets && !readError && <p role="status" className={form.status}>Looking for the likely homes…</p>}
        {tickets && rows.length === 0 && <p className={form.text}>Each of these tickets has a home project now.</p>}
        {rows.length > 1 && (
          <label className="flex items-center justify-end gap-3">
            <span className={form.label}>Set all to</span>
            <span className="w-56 shrink-0">
              <select className={form.select} value="" disabled={saving} onChange={(event) => setAll(event.target.value)}>
                <option value="">Choose a project</option>
                {everySharer.map(({ key, name }) => <option key={key} value={key}>{name}</option>)}
              </select>
            </span>
          </label>
        )}
        <ul className="m-0 list-none p-0">
          {rows.map(({ id, sharers, suggestion, chosen }) => (
            <li key={id} className="grid gap-1 border-t border-border py-3 first:border-t-0">
              <div className="grid items-center gap-x-3 gap-y-2 sm:grid-cols-[minmax(0,1fr)_14rem]">
                <div className="min-w-0">
                  <div className="text-[13px] text-foreground">{stored.find((issue) => issue.identifier.toUpperCase() === id)?.title ?? 'Title not loaded'}</div>
                  <div className="font-mono-ui text-[12px] text-muted-foreground">{id}</div>
                </div>
                <select
                  aria-label={`Home project of ${id}`}
                  className={form.select}
                  value={chosen}
                  disabled={saving}
                  onChange={(event) => setChoices({ ...choices, [id]: event.target.value })}
                >
                  <option value="">Choose a project</option>
                  {sharers.map(({ key, name }) => <option key={key} value={key}>{name}</option>)}
                </select>
              </div>
              {suggestion && <p className={form.hint}>Suggested: {suggestion.reason}</p>}
              {refused[id] && <p role="alert" className={form.error}>{refused[id]}</p>}
            </li>
          ))}
        </ul>
      </div>
    </Modal>
  );
}
