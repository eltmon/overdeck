/**
 * Model prices (PAN-6056 FR-4, WI-21, mockup `usage.js` pricesDialog): read-
 * time price overrides and mappings in `usage.model_prices`, USD per 1M
 * tokens, applied to past and future usage on this machine. Rows are every
 * model seen in the period plus every configured override. Save reads the
 * current settings, replaces `usage.model_prices` with the whole map and PUTs
 * them back, then refreshes the usage and summary queries.
 */
import { useQueryClient } from '@tanstack/react-query';
import { RotateCcw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import type { ModelPriceRow, SettingsConfig } from '../../Settings/types';
import { Modal } from '../../shared/Modal';
import { USAGE_SPEND_QUERY_KEY } from '../useUsageSpend';
import type { UsageModelRow } from '../usageTypes';
import { COSTS_SUMMARY_QUERY_KEY } from './SpendView';

const FIELDS = ['map_to', 'input', 'output', 'cache_read', 'cache_write'] as const;
type Field = (typeof FIELDS)[number];
type Draft = Record<Field, string>;

const EMPTY: Draft = { map_to: '', input: '', output: '', cache_read: '', cache_write: '' };

function toDraft(row: ModelPriceRow | undefined): Draft {
  if (!row) return { ...EMPTY };
  return {
    map_to: row.map_to ?? '',
    input: row.input === undefined ? '' : String(row.input),
    output: row.output === undefined ? '' : String(row.output),
    cache_read: row.cache_read === undefined ? '' : String(row.cache_read),
    cache_write: row.cache_write === undefined ? '' : String(row.cache_write),
  };
}

/** A draft as a saved row; null when every field is blank; an error string when a rate is not a number ≥ 0. */
function toRow(model: string, draft: Draft): ModelPriceRow | null | string {
  const row: ModelPriceRow = {};
  if (draft.map_to.trim()) row.map_to = draft.map_to.trim();
  for (const field of ['input', 'output', 'cache_read', 'cache_write'] as const) {
    const text = draft[field].trim();
    if (!text) continue;
    const value = Number(text);
    if (!Number.isFinite(value) || value < 0) return `${model}: ${field.replace('_', ' ')} must be a number ≥ 0`;
    row[field] = value;
  }
  return Object.keys(row).length > 0 ? row : null;
}

async function fetchSettings(): Promise<SettingsConfig> {
  const res = await fetch('/api/settings');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json() as Promise<SettingsConfig>;
}

export function PricesDialog({ models, focusModel, onClose }: {
  models: readonly UsageModelRow[];
  focusModel: string | null;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [saved, setSaved] = useState<Record<string, ModelPriceRow> | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const focusInput = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let live = true;
    void fetchSettings().then((settings) => {
      if (!live) return;
      const current = settings.usage?.model_prices ?? {};
      setSaved(current);
      const names = new Set([...models.map((model) => model.model), ...Object.keys(current)]);
      setDrafts(Object.fromEntries([...names].map((name) => [name, toDraft(current[name])])));
    }).catch((err: unknown) => {
      if (live) setError(err instanceof Error ? err.message : String(err));
    });
    return () => {
      live = false;
    };
  }, [models]);

  useEffect(() => {
    focusInput.current?.focus();
  }, [saved]);

  const inferred = new Set(models.filter((model) => model.inferred).map((model) => model.model));
  const badge = (name: string) => {
    const row = saved?.[name];
    if (row?.map_to) return 'mapped';
    if (row) return 'override';
    return inferred.has(name) ? 'inferred' : null;
  };
  const setField = (name: string, field: Field, value: string) =>
    setDrafts((current) => ({ ...current, [name]: { ...(current[name] ?? EMPTY), [field]: value } }));

  const save = async () => {
    const map: Record<string, ModelPriceRow> = {};
    for (const [name, draft] of Object.entries(drafts)) {
      const row = toRow(name, draft);
      if (typeof row === 'string') {
        setError(row);
        return;
      }
      if (row) map[name] = row;
    }
    setSaving(true);
    setError(null);
    const result = await fetchSettings()
      .then((settings) => fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...settings, usage: { ...settings.usage, model_prices: map } }),
      }))
      .then(async (res) => (res.ok ? null : ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `HTTP ${res.status}`))
      .catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
    setSaving(false);
    if (result) {
      setError(result);
      return;
    }
    void queryClient.invalidateQueries({ queryKey: [USAGE_SPEND_QUERY_KEY] });
    void queryClient.invalidateQueries({ queryKey: [COSTS_SUMMARY_QUERY_KEY] });
    onClose();
  };

  const names = Object.keys(drafts).sort();
  const cell = 'h-7 w-full rounded-md border border-border bg-background px-1.5 font-mono-ui text-xs';
  return (
    <Modal
      title="Model prices"
      description="Prices and mappings apply to all past and future usage on this machine. USD per million tokens."
      onClose={onClose}
      size="xl"
      pinned={error ? <div className="text-sm text-destructive" role="alert">{error}</div> : undefined}
      footer={(
        <>
          <button type="button" className="rounded-md border border-border px-3 py-1.5 text-sm" onClick={onClose}>Cancel</button>
          <button type="button" className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground" disabled={saving || saved === null} onClick={() => void save()}>
            Save
          </button>
        </>
      )}
    >
      <div className="flex flex-col gap-3" data-testid="usage-prices-dialog">
        <div className="flex items-center gap-2 text-sm">
          <span className="text-muted-foreground">Apply to</span>
          <span>This machine</span>
        </div>
        {saved === null && !error && <div className="text-sm text-muted-foreground">Reading prices…</div>}
        {saved !== null && (
          <div className="flex flex-col">
            <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,1.5fr)_repeat(4,minmax(0,1fr))_2rem] gap-2 border-b border-border px-1 py-1.5 text-xs text-muted-foreground">
              <span>Model ID</span><span>Map to</span><span>Input</span><span>Output</span><span>Cache read</span><span>Cache write</span><span />
            </div>
            {names.map((name) => {
              const draft = drafts[name] ?? EMPTY;
              const kind = badge(name);
              return (
                <div key={name} data-testid={`price-row-${name}`} className="grid grid-cols-[minmax(0,2fr)_minmax(0,1.5fr)_repeat(4,minmax(0,1fr))_2rem] items-center gap-2 px-1 py-1">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate font-mono-ui text-xs">{name}</span>
                    {kind && <span data-testid="price-badge" className="rounded-md border border-border px-1 text-[10px] text-muted-foreground">{kind}</span>}
                  </span>
                  <input aria-label={`${name} map to`} className={cell} placeholder="—" value={draft.map_to} onChange={(event) => setField(name, 'map_to', event.target.value)} />
                  {(['input', 'output', 'cache_read', 'cache_write'] as const).map((field) => (
                    <input
                      key={field}
                      ref={field === 'input' && name === focusModel ? focusInput : undefined}
                      aria-label={`${name} ${field.replace('_', ' ')}`}
                      inputMode="decimal"
                      className={cell}
                      placeholder={field.startsWith('cache') ? 'input' : ''}
                      value={draft[field]}
                      onChange={(event) => setField(name, field, event.target.value)}
                    />
                  ))}
                  <button
                    type="button"
                    title="Reset to automatic"
                    aria-label={`Reset ${name} to automatic`}
                    className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                    onClick={() => setDrafts((current) => ({ ...current, [name]: { ...EMPTY } }))}
                  >
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden />
                  </button>
                </div>
              );
            })}
          </div>
        )}
        <p className="text-xs text-muted-foreground">Blank cache rates use the input price. Enter 0 for free tokens.</p>
      </div>
    </Modal>
  );
}
