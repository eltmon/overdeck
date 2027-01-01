/** The approved registry of capability tags (PAN-8207): look first, then approve and import; how the last look went; stop. */
import { useState, type FormEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { RegistryIssue, RegistryPreview, RegistryView } from '@overdeck/contracts';

import { useNow } from '../../../hooks/useNow';
import { formatRelativeTime } from '../../../lib/formatRelativeTime';
import { useConfirm } from '../../DialogProvider';
import Button from '../../primitives/Button';
import { changeText, importRegistry, previewRegistry, refreshRegistry, removeRegistry, TARGETS_KEY, useRegistry } from './tags-data';

const TALL = 'max-sm:min-h-11';

function Issues({ issues }: { issues: readonly RegistryIssue[] }) {
  if (issues.length === 0) return null;
  return (
    <div>
      <h3 className="text-[12px] font-medium">Not taken as it is</h3>
      <ul className="max-h-60 overflow-y-auto">
        {issues.map(({ code, name, message }, index) => <li key={`${code}-${index}`} className="[overflow-wrap:anywhere]">{name !== null && <>{name}: </>}<span className="text-muted-foreground">{message}</span></li>)}
      </ul>
    </div>
  );
}

function Changes({ preview }: { preview: RegistryPreview }) {
  const count = preview.changes.length;
  return (
    <div>
      <h3 className="text-[12px] font-medium">{count === 0 ? 'An import would change nothing now.' : `An import would change ${count} ${count === 1 ? 'agent' : 'agents'}`}</h3>
      <ul className="max-h-60 overflow-y-auto">
        {preview.changes.map((change) => <li key={change.targetId} className="[overflow-wrap:anywhere]">{change.name}: <span className="text-muted-foreground">{changeText(change)}</span></li>)}
      </ul>
    </div>
  );
}

function Approved({ registry }: { registry: RegistryView }) {
  const now = useNow(30_000);
  return (
    <>
      <p className="font-mono-ui [overflow-wrap:anywhere]">{registry.url}</p>
      <p className="text-muted-foreground">
        Last look {formatRelativeTime(registry.checkedAt, now)}, next look at {new Date(registry.nextCheckAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}. Last change {formatRelativeTime(registry.importedAt, now)}.
      </p>
      {registry.problem && <p role="alert" className="text-destructive-foreground">{registry.problem.message} The tags of the last import stay.</p>}
      <Issues issues={registry.issues} />
    </>
  );
}

export function TagRegistry() {
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const registry = useRegistry();
  const [url, setUrl] = useState('');
  const settled = () => void queryClient.invalidateQueries({ queryKey: [TARGETS_KEY] });
  const look = useMutation({ networkMode: 'always', mutationFn: previewRegistry });
  const approve = useMutation({
    networkMode: 'always', mutationFn: importRegistry, onSettled: settled,
    onSuccess: () => { toast.success('Imported.'); look.reset(); setUrl(''); },
  });
  const refresh = useMutation({ networkMode: 'always', mutationFn: refreshRegistry, onSettled: settled });
  const remove = useMutation({ networkMode: 'always', mutationFn: removeRegistry, onSettled: settled, onSuccess: () => { toast.success('The registry is no longer used.'); } });
  const approved = registry.data?.registry ?? null;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    approve.reset();
    look.mutate(url);
  };
  const askToRemove = async () => {
    if (await confirm({
      title: 'Stop using this registry?', message: 'Overdeck no longer reads the file, and takes away the tags and descriptions that came from it. Your own stay.',
      confirmLabel: 'Stop and remove its tags', cancelLabel: 'Keep it', variant: 'destructive',
    })) remove.mutate();
  };
  const failed = approve.error ?? look.error ?? refresh.error ?? remove.error;
  const busy = look.isPending || approve.isPending || refresh.isPending || remove.isPending;
  return (
    <section aria-labelledby="tag-registry" className="mt-7 grid max-w-[760px] gap-2 text-[12px]">
      <h2 id="tag-registry" className="text-[14px] font-medium">Registry</h2>
      {registry.isPending ? <p className="text-muted-foreground">Loading…</p> : registry.data === undefined ? (
        <p role="alert">The registry could not be loaded. <Button variant="ghost" className={TALL} onClick={() => void registry.refetch()}>Try again</Button></p>
      ) : approved ? (
        <>
          <Approved registry={approved} />
          <div className="flex flex-wrap gap-2">
            <Button variant="ghost" className={TALL} disabled={busy} onClick={() => refresh.mutate()}>{refresh.isPending ? 'Looking…' : 'Look now'}</Button>
            <Button variant="ghost" className={TALL} disabled={busy} onClick={() => void askToRemove()}>Stop using it</Button>
          </div>
        </>
      ) : <p className="text-muted-foreground">A registry is a JSON file that somebody you trust keeps, with a name, a description and capabilities for each agent. Its tags are added to yours. It grants nothing and publishes nothing.</p>}
      {look.data ? (
        <div role="group" aria-label="Preview" className="grid gap-2 border-t border-border pt-2">
          <p className="font-mono-ui [overflow-wrap:anywhere]">{look.data.url}</p>
          <Changes preview={look.data} />
          <Issues issues={look.data.issues} />
          <div className="flex flex-wrap gap-2">
            <Button className={TALL} disabled={busy} onClick={() => approve.mutate(look.data)}>Approve and import</Button>
            <Button variant="ghost" className={TALL} disabled={busy} onClick={() => { look.reset(); approve.reset(); }}>Cancel</Button>
          </div>
        </div>
      ) : registry.data !== undefined && (
        <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
          <label className="grid min-w-0 flex-[1_1_320px] gap-0.5 text-muted-foreground">
            {approved ? 'Use another address instead' : 'Address of the file'}
            <input value={url} onChange={(event) => setUrl(event.target.value)} inputMode="url" autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="https://example.com/agents.json" className="min-h-8 w-full rounded-[var(--radius-sm)] border border-border bg-card px-2 text-[13px] text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:min-h-11" />
          </label>
          <Button type="submit" variant="ghost" className={TALL} disabled={busy || url.trim() === ''}>{look.isPending ? 'Looking…' : 'Show what it would change'}</Button>
        </form>
      )}
      {failed && <p role="alert" className="text-destructive-foreground">{failed.message}</p>}
    </section>
  );
}
