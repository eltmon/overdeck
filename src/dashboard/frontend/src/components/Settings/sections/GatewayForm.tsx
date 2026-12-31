/** The form of one custom gateway (PAN-8204). The server checks every field; this shows its answer. */
import { useState, type FormEvent } from 'react';
import { X } from 'lucide-react';

import { cn } from '../../../lib/utils';
import type { Gateway, GatewayInput, GatewayModel } from './gatewaysApi';

const INPUT = 'w-full min-w-0 rounded-md border border-border bg-background px-3 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary max-sm:min-h-11';
export const GATEWAY_BUTTON = 'inline-flex min-h-8 items-center justify-center rounded-md border border-border px-3 text-xs text-foreground hover:bg-accent disabled:opacity-50 max-sm:min-h-11';
const PRIMARY = 'inline-flex min-h-8 items-center justify-center rounded-md bg-primary px-3 text-xs text-primary-foreground disabled:opacity-50 max-sm:min-h-11';
const ICON_BUTTON = 'inline-flex size-8 shrink-0 items-center justify-center rounded-md border border-border text-muted-foreground hover:bg-accent hover:text-foreground max-sm:size-11';
const HINT = 'block text-xs text-muted-foreground';

/** Plain http:// to another computer. */
const CLEARTEXT_ADDRESS = /^\s*http:\/\/(?!localhost\b|127\.|\[::1\])./i;

interface ModelRow {
  /** Fields that the form does not show, such as the context window, stay with their row. */
  stored?: GatewayModel;
  key: number;
  id: string;
  input: string;
  output: string;
}

interface HeaderRow { key: number; name: string; value: string }

let nextKey = 0;
const rowKey = () => nextKey++;

/** Undefined for an empty field, NaN for text that is no number. */
function price(text: string): number | undefined {
  const trimmed = text.trim();
  return trimmed === '' ? undefined : Number(trimmed);
}

function toModel(row: ModelRow): GatewayModel {
  const input = price(row.input);
  const output = price(row.output);
  return {
    id: row.id.trim(),
    ...(input === undefined ? {} : { inputPricePer1M: input }),
    ...(output === undefined ? {} : { outputPricePer1M: output }),
    ...(row.stored?.contextWindow === undefined || row.stored.id !== row.id.trim() ? {} : { contextWindow: row.stored.contextWindow }),
  };
}

interface GatewayFormProps {
  /** Absent for a new gateway. */
  gateway?: Gateway;
  allowedHeaders: readonly string[];
  saving: boolean;
  /** Why the last save was refused. */
  error: string | null;
  onSave: (name: string, gateway: GatewayInput) => void;
  onCancel: () => void;
  onRemove?: () => void;
}

export function GatewayForm({ gateway, allowedHeaders, saving, error, onSave, onCancel, onRemove }: GatewayFormProps) {
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState(gateway?.baseUrl ?? '');
  const [secret, setSecret] = useState('');
  const [models, setModels] = useState<ModelRow[]>(() => (gateway?.models ?? []).map((model) => ({
    stored: model, key: rowKey(), id: model.id, input: model.inputPricePer1M?.toString() ?? '', output: model.outputPricePer1M?.toString() ?? '',
  })));
  const [headers, setHeaders] = useState<HeaderRow[]>(() => Object.entries(gateway?.headers ?? {}).map(([header, value]) => ({ key: rowKey(), name: header, value })));
  const [problem, setProblem] = useState<string | null>(null);
  const freeHeaders = allowedHeaders.filter((header) => !headers.some((row) => row.name === header));

  const changeModel = (key: number, patch: Partial<ModelRow>) => setModels((rows) => rows.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  const changeHeader = (key: number, patch: Partial<HeaderRow>) => setHeaders((rows) => rows.map((row) => (row.key === key ? { ...row, ...patch } : row)));

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const listed = models.filter((row) => row.id.trim() !== '' || row.input.trim() !== '' || row.output.trim() !== '').map(toModel);
    // JSON turns NaN into null, which the server reads as "no price".
    const wrong = listed.find((model) => Number.isNaN(model.inputPricePer1M) || Number.isNaN(model.outputPricePer1M));
    setProblem(wrong ? `The price of ${wrong.id || 'a model without an id'} must be a number of dollars, such as 0.5.` : null);
    if (wrong) return;
    const sentHeaders = Object.fromEntries(headers.filter((row) => row.value !== '').map((row) => [row.name, row.value]));
    onSave(gateway?.name ?? name.trim(), {
      baseUrl: baseUrl.trim(),
      ...(gateway?.keyRef ? { keyRef: gateway.keyRef } : {}),
      ...(Object.keys(sentHeaders).length > 0 ? { headers: sentHeaders } : {}),
      ...(listed.length > 0 ? { models: listed } : {}),
      ...(secret === '' ? {} : { key: secret }),
    });
  };
  const shownError = problem ?? error;

  return (
    <form onSubmit={submit} aria-label={gateway ? `Edit ${gateway.name}` : 'New gateway'} className="space-y-3 px-3 pb-3 pt-1">
      {!gateway && (
        <label className="block space-y-1 text-xs font-medium text-foreground">
          Name
          <span className={`${HINT} font-normal`}>Lowercase letters, digits and hyphens. It becomes part of every model id.</span>
          <input autoFocus required value={name} onChange={(event) => setName(event.target.value)} placeholder="acme" autoComplete="off" spellCheck={false} className={INPUT} />
        </label>
      )}
      <label className="block space-y-1 text-xs font-medium text-foreground">
        Address
        <span className={`${HINT} font-normal`}>The API root, which usually ends in /v1.</span>
        {CLEARTEXT_ADDRESS.test(baseUrl) && <span className="block text-[11px] font-normal text-warning">Over http:// the key crosses your network unencrypted.</span>}
        <input autoFocus={gateway !== undefined} required value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} placeholder="https://gateway.example.com/v1" autoComplete="off" spellCheck={false} className={INPUT} />
      </label>
      <label className="block space-y-1 text-xs font-medium text-foreground">
        Key
        <span className={`${HINT} font-normal`}>
          {gateway?.hasKey
            ? 'A key is stored. Leave this empty to keep it.'
            : 'Overdeck keeps it in a private file on this computer. If the server asks for no key, enter any word.'}
        </span>
        <input type="password" value={secret} onChange={(event) => setSecret(event.target.value)} autoComplete="new-password" className={INPUT} />
      </label>

      <fieldset className="space-y-1.5">
        <legend className="text-xs font-medium text-foreground">Models</legend>
        <p className={HINT}>Leave the list empty to ask the gateway. Prices are US dollars for a million tokens; without them the cost of a run shows as unknown.</p>
        {models.map((row) => (
          <div key={row.key} className="grid grid-cols-[1fr_1fr_auto] items-center gap-1.5 sm:grid-cols-[1fr_7rem_7rem_auto]">
            <input aria-label="Model id" value={row.id} onChange={(event) => changeModel(row.key, { id: event.target.value })} placeholder="vendor/model" spellCheck={false} className={`${INPUT} max-sm:col-span-3`} />
            <input aria-label={`Input price of ${row.id || 'the new model'}`} inputMode="decimal" value={row.input} onChange={(event) => changeModel(row.key, { input: event.target.value })} placeholder="Input $" className={INPUT} />
            <input aria-label={`Output price of ${row.id || 'the new model'}`} inputMode="decimal" value={row.output} onChange={(event) => changeModel(row.key, { output: event.target.value })} placeholder="Output $" className={INPUT} />
            <button type="button" aria-label={`Remove ${row.id || 'the new model'}`} onClick={() => setModels((rows) => rows.filter((other) => other.key !== row.key))} className={ICON_BUTTON}><X size={14} aria-hidden="true" /></button>
          </div>
        ))}
        <button type="button" onClick={() => setModels((rows) => [...rows, { key: rowKey(), id: '', input: '', output: '' }])} className={GATEWAY_BUTTON}>Add model</button>
      </fieldset>

      <fieldset className="space-y-1.5">
        <legend className="text-xs font-medium text-foreground">Headers</legend>
        <p className={HINT}>Optional, sent with every request. They are saved as plain text, so never put a key here.</p>
        {headers.map((row) => (
          <div key={row.key} className="flex flex-wrap items-center gap-1.5 sm:flex-nowrap">
            <select aria-label="Header" value={row.name} onChange={(event) => changeHeader(row.key, { name: event.target.value })} className={`${INPUT} sm:w-52`}>
              {[row.name, ...freeHeaders].map((header) => <option key={header} value={header}>{header}</option>)}
            </select>
            <input aria-label={`Value of ${row.name}`} value={row.value} onChange={(event) => changeHeader(row.key, { value: event.target.value })} className={`${INPUT} flex-1`} />
            <button type="button" aria-label={`Remove ${row.name}`} onClick={() => setHeaders((rows) => rows.filter((other) => other.key !== row.key))} className={ICON_BUTTON}><X size={14} aria-hidden="true" /></button>
          </div>
        ))}
        {freeHeaders.length > 0 && (
          <button type="button" onClick={() => setHeaders((rows) => [...rows, { key: rowKey(), name: freeHeaders[0]!, value: '' }])} className={GATEWAY_BUTTON}>Add header</button>
        )}
      </fieldset>

      {shownError && <p role="alert" className="text-xs text-destructive">{shownError}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={saving} className={PRIMARY}>{saving ? 'Saving…' : 'Save'}</button>
        <button type="button" onClick={onCancel} className={GATEWAY_BUTTON}>Cancel</button>
        {onRemove && <button type="button" disabled={saving} onClick={onRemove} className={cn(GATEWAY_BUTTON, 'text-destructive sm:ml-auto')}>Remove gateway</button>}
      </div>
    </form>
  );
}
