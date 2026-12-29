/**
 * The API key of a pack's MCP server (PAN-7837): one masked field, used on the pack's row and in the
 * add dialog. The server never sends the key back, so a saved key shows as the mask alone. The first
 * edit replaces the mask; saving an emptied field deletes the key.
 */
import { useId, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { nextSecretInput, SECRET_MASK } from '@overdeck/contracts';
import { savePackKey, type PackApiKeyState } from './availablePacks';

export interface PackApiKeyFieldProps {
  packId: string;
  apiKey: PackApiKeyState;
}

export function PackApiKeyField({ packId, apiKey }: PackApiKeyFieldProps) {
  const queryClient = useQueryClient();
  const inputId = useId();
  // What this field last saved; the listed state follows once its query refetches.
  const [savedHere, setSavedHere] = useState<boolean | null>(null);
  /** The typed text; null while the field shows the stored state. */
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const saved = savedHere ?? apiKey.saved;
  const shown = draft ?? (saved ? SECRET_MASK : '');
  const deletes = saved && draft !== null && draft.trim() === '';
  const canSave = draft !== null && (draft.trim() !== '' || saved);

  const save = async () => {
    if (!canSave || saving || draft === null) return;
    setSaving(true);
    setError(null);
    const result = await savePackKey(packId, draft.trim()).catch((cause: unknown) => ({
      ok: false as const, error: cause instanceof Error ? cause.message : String(cause), body: null,
    }));
    setSaving(false);
    if (!result.ok || !result.body) {
      setError(result.error ?? 'The key was not saved.');
      return;
    }
    setSavedHere(result.body.apiKey.saved);
    setDraft(null);
    await queryClient.invalidateQueries({ queryKey: ['skill-overrides'] });
  };

  return (
    <form
      className="space-y-1 text-xs leading-5"
      data-testid="pack-api-key"
      onSubmit={event => {
        event.preventDefault();
        void save();
      }}
    >
      <div className="flex flex-wrap items-baseline gap-x-2">
        <label htmlFor={inputId} className="text-foreground">{apiKey.label}</label>
        <span role="status" className="text-muted-foreground">{saved ? 'Key saved' : 'Key needed'}</span>
        <a href={apiKey.getKeyUrl} target="_blank" rel="noreferrer" className="text-foreground underline underline-offset-2">
          Get a key
        </a>
      </div>
      <div className="flex max-w-[28rem] gap-2">
        <input
          id={inputId}
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={shown}
          onChange={event => setDraft(nextSecretInput(shown, event.target.value))}
          className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 font-mono text-foreground focus:ring-1 focus:ring-primary"
        />
        <button
          type="submit"
          disabled={!canSave || saving}
          className="rounded-md border border-border px-2 py-1 text-foreground disabled:opacity-50"
        >
          {saving ? 'Saving…' : deletes ? 'Delete key' : 'Save key'}
        </button>
      </div>
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </form>
  );
}
