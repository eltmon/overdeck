/**
 * PAN-6522 D-22: add customer feedback by hand or from a configured source.
 *
 * Manual: the text, an optional http(s) reference and receipt date, and a
 * required consent checkbox; **Add feedback** stays disabled until the box is
 * checked. Source: pick a valid configured source, **Preview** it, check the
 * entries to keep (only `new` entries can be checked) and **Import
 * selected**. Nothing from a source is stored before the import. Each request
 * answers with "Imported <a> · <d> duplicate(s) · <r> refused".
 *
 * **Remove source data** purges every stored excerpt of one source after an
 * inline confirmation; created issues are not changed (D-10).
 *
 * Excerpts render as React text. Every request invalidates
 * `['feedback', 'project', projectKey]`.
 */
import { useId, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  feedbackQueryKey,
  fetchFeedbackPreview,
  localDate,
  postFeedbackImport,
  postFeedbackManual,
  postFeedbackPurge,
  type FeedbackSource,
  type PostResult,
} from './feedbackApi';

const TEXT_MAX = 20_000;
const REFERENCE_MAX = 500;
const MAX_LISTED_LINES = 10;

function summary(imported: number, duplicates: number, refused: Array<{ reason: string; externalId?: string }>): string {
  const line = `Imported ${imported} · ${duplicates} duplicate(s) · ${refused.length} refused`;
  if (refused.length === 0) return line;
  return `${line}: ${refused.map((entry) => (entry.externalId ? `${entry.externalId} (${entry.reason})` : entry.reason)).join(', ')}`;
}

function failure(result: PostResult<unknown>): string {
  if (result.kind === 'refused') return `Refused: ${result.reason}`;
  if (result.kind === 'failed') return `Refused: ${result.reason}`;
  return '';
}

function ManualForm({ projectKey, onResult }: { projectKey: string; onResult: (line: string) => void }) {
  const queryClient = useQueryClient();
  const [text, setText] = useState('');
  const [reference, setReference] = useState('');
  const [receivedOn, setReceivedOn] = useState('');
  const [consent, setConsent] = useState(false);
  const manual = useMutation({
    mutationFn: () => postFeedbackManual(projectKey, {
      text,
      consent: true,
      ...(reference.trim() ? { reference: reference.trim() } : {}),
      ...(receivedOn ? { receivedAt: receivedOn } : {}),
    }),
    onSuccess: async (result) => {
      if (result.kind === 'ok') {
        onResult(summary(result.body.duplicate ? 0 : 1, result.body.duplicate ? 1 : 0, []));
        setText('');
        setReference('');
        setReceivedOn('');
        setConsent(false);
      } else {
        onResult(summary(0, 0, [{ reason: result.reason }]));
      }
      await queryClient.invalidateQueries({ queryKey: feedbackQueryKey(projectKey) });
    },
  });
  const canSubmit = consent && text.trim().length > 0 && !manual.isPending;
  return (
    <form
      data-testid="feedback-manual"
      className="flex flex-col gap-[6px] text-[12px]"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSubmit) manual.mutate();
      }}
    >
      <label className="flex flex-col gap-[2px]">
        <span className="text-muted-foreground">Feedback text</span>
        <textarea
          value={text}
          maxLength={TEXT_MAX}
          rows={4}
          onChange={(event) => setText(event.target.value)}
          className="rounded-[4px] border border-border bg-transparent p-[6px] text-foreground"
        />
      </label>
      <label className="flex flex-col gap-[2px]">
        <span className="text-muted-foreground">Reference URL (optional)</span>
        <input
          type="url"
          value={reference}
          maxLength={REFERENCE_MAX}
          onChange={(event) => setReference(event.target.value)}
          className="rounded-[4px] border border-border bg-transparent px-[6px] py-[2px] text-foreground"
        />
      </label>
      <label className="flex flex-col gap-[2px]">
        <span className="text-muted-foreground">Received on (optional)</span>
        <input
          type="date"
          value={receivedOn}
          onChange={(event) => setReceivedOn(event.target.value)}
          className="w-fit rounded-[4px] border border-border bg-transparent px-[6px] py-[2px] text-foreground"
        />
      </label>
      <label className="flex items-start gap-[6px]">
        <input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} className="mt-[2px]" />
        <span className="text-foreground">The customer agreed that this feedback may be stored and used to improve the product</span>
      </label>
      <button type="submit" disabled={!canSubmit} className="w-fit text-primary-ink hover:underline disabled:cursor-not-allowed disabled:opacity-60">
        Add feedback
      </button>
    </form>
  );
}

function SourceImport({ projectKey, sources, onResult }: { projectKey: string; sources: FeedbackSource[]; onResult: (line: string) => void }) {
  const queryClient = useQueryClient();
  const selectId = useId();
  const [sourceId, setSourceId] = useState(sources[0]?.id ?? '');
  const [selected, setSelected] = useState<string[]>([]);
  const preview = useMutation({ mutationFn: (id: string) => fetchFeedbackPreview(projectKey, id) });
  // The import names the source of the preview on screen, never the select's current value.
  const previewedSource = preview.variables ?? null;
  const importing = useMutation({
    mutationFn: (input: { sourceId: string; externalIds: string[] }) => postFeedbackImport(projectKey, input.sourceId, input.externalIds),
    onSuccess: async (result, input) => {
      onResult(result.kind === 'ok'
        ? summary(result.body.imported.length, result.body.duplicates.length, result.body.refused)
        : failure(result));
      setSelected([]);
      await queryClient.invalidateQueries({ queryKey: feedbackQueryKey(projectKey) });
      preview.mutate(input.sourceId);
    },
  });
  const busy = preview.isPending || importing.isPending;

  if (sources.length === 0) {
    return <p className="text-[12px] text-muted-foreground">No configured source can be previewed. Add one under feedback.sources in projects.yaml.</p>;
  }
  const data = preview.data;
  const toggle = (externalId: string) => setSelected((current) => (
    current.includes(externalId) ? current.filter((value) => value !== externalId) : [...current, externalId]
  ));

  return (
    <div data-testid="feedback-source-import" className="flex flex-col gap-[6px] text-[12px]">
      <div className="flex flex-wrap items-center gap-[8px]">
        <label htmlFor={selectId} className="text-muted-foreground">Source</label>
        <select
          id={selectId}
          value={sourceId}
          disabled={busy}
          onChange={(event) => {
            setSourceId(event.target.value);
            setSelected([]);
            preview.reset();
          }}
          className="rounded-[4px] border border-border bg-transparent px-[6px] py-[2px] text-foreground"
        >
          {sources.map((source) => (
            <option key={source.id} value={source.id}>{source.label}</option>
          ))}
        </select>
        <button
          type="button"
          disabled={busy}
          className="text-primary-ink hover:underline disabled:opacity-60"
          onClick={() => {
            setSelected([]);
            preview.mutate(sourceId);
          }}
        >
          Preview
        </button>
      </div>
      {preview.isPending ? <p role="status" className="text-muted-foreground">Reading the source…</p> : null}
      {data?.status === 'failed' ? <p data-testid="feedback-preview-failed" className="text-foreground">Preview failed: {data.message}</p> : null}
      {data?.status === 'ok' ? (
        <>
          {data.invalidLines.length > 0 ? (
            <p className="text-muted-foreground">
              Skipped {data.invalidLines.length} unreadable line(s): {data.invalidLines.slice(0, MAX_LISTED_LINES).join(', ')}
            </p>
          ) : null}
          {data.truncated ? <p className="text-muted-foreground">Showing the first 200 entries.</p> : null}
          {data.entries.length === 0 ? <p className="text-muted-foreground">The source has no entries.</p> : null}
          <ul className="flex flex-col">
            {data.entries.map((entry) => (
              <li key={entry.externalId} data-testid="feedback-preview-entry" className="flex gap-[8px] border-t border-border py-[4px]">
                <input
                  type="checkbox"
                  aria-label={`Select ${entry.externalId}`}
                  disabled={entry.state !== 'new'}
                  checked={selected.includes(entry.externalId)}
                  onChange={() => toggle(entry.externalId)}
                  className="mt-[2px]"
                />
                <div className="min-w-0 flex-1">
                  <p className="whitespace-pre-wrap break-words text-body-foreground">{entry.excerpt}</p>
                  <p className="text-muted-foreground">
                    {entry.externalId} · {localDate(entry.receivedAt)} · {entry.state}
                  </p>
                </div>
              </li>
            ))}
          </ul>
          <button
            type="button"
            disabled={selected.length === 0 || busy || previewedSource === null}
            className="w-fit text-primary-ink hover:underline disabled:cursor-not-allowed disabled:opacity-60"
            onClick={() => {
              if (previewedSource !== null) importing.mutate({ sourceId: previewedSource, externalIds: selected });
            }}
          >
            Import selected ({selected.length})
          </button>
        </>
      ) : null}
    </div>
  );
}

function PurgeControl({ projectKey, sourceId, onResult }: { projectKey: string; sourceId: string; onResult: (line: string) => void }) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const purge = useMutation({
    mutationFn: () => postFeedbackPurge(projectKey, sourceId),
    onSuccess: async (result) => {
      setConfirming(false);
      onResult(result.kind === 'ok' ? `Removed ${result.body.purged} excerpt(s) from ${sourceId}.` : failure(result));
      await queryClient.invalidateQueries({ queryKey: feedbackQueryKey(projectKey) });
    },
  });
  return (
    <li className="flex flex-wrap items-baseline gap-x-[8px] py-[2px]">
      <span className="text-foreground">{sourceId}</span>
      {confirming ? (
        <>
          <span className="text-foreground">This removes every stored excerpt from {sourceId}. Created issues are not changed.</span>
          <button
            type="button"
            disabled={purge.isPending}
            className="text-primary-ink hover:underline disabled:opacity-60"
            onClick={() => purge.mutate()}
          >
            Confirm remove
          </button>
          <button type="button" className="text-primary-ink hover:underline" onClick={() => setConfirming(false)}>
            Cancel
          </button>
        </>
      ) : (
        <button type="button" data-testid={`feedback-purge-${sourceId}`} className="text-primary-ink hover:underline" onClick={() => setConfirming(true)}>
          Remove source data
        </button>
      )}
    </li>
  );
}

export function AddFeedbackPanel({ projectKey, sources }: { projectKey: string; sources: FeedbackSource[] }) {
  const [result, setResult] = useState<string | null>(null);
  const previewable = sources.filter((source) => source.kind !== 'manual' && source.configured && source.valid);
  const withItems = sources.filter((source) => source.itemCount > 0);
  return (
    <section data-testid="feedback-add-panel" aria-label="Add feedback" className="mt-[12px] flex flex-col gap-[12px] rounded-[6px] border border-border p-[10px]">
      <ManualForm projectKey={projectKey} onResult={setResult} />
      <SourceImport projectKey={projectKey} sources={previewable} onResult={setResult} />
      {result ? <p role="status" data-testid="feedback-add-result" className="text-[12px] text-foreground">{result}</p> : null}
      {withItems.length > 0 ? (
        <div className="text-[12px]">
          <p className="text-muted-foreground">Stored feedback by source</p>
          <ul>
            {withItems.map((source) => (
              <PurgeControl key={source.id} projectKey={projectKey} sourceId={source.id} onResult={setResult} />
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
