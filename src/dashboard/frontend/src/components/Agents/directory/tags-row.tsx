/** One target in Capabilities (PAN-8207): its tags, whether it takes work, and on request the facts, the operator's own values, its limit (PAN-8212) and the history. */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { toast } from 'sonner';
import type { DelegationTarget } from '@overdeck/contracts';

import { useNow } from '../../../hooks/useNow';
import { formatRelativeTime } from '../../../lib/formatRelativeTime';
import { cn } from '../../../lib/utils';
import Button from '../../primitives/Button';
import { EditLimit, limitFacts, LimitHistory } from './queue-controls';
import { changeText, editTarget, ownValues, splitTags, TARGETS_KEY, TagsError, useTargetHistory, useTargets } from './tags-data';

const FIELD = 'w-full rounded-[var(--radius-sm)] border border-border bg-card px-2 py-1 text-[13px] text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:min-h-11';
const TALL = 'max-sm:min-h-11';
const KIND: Record<DelegationTarget['kind'], string> = { role: 'Role', bot: 'Bot', a2a: 'External agent' };
const REACHABLE: Record<DelegationTarget['reachability'], string> = { reachable: 'Yes', connecting: 'Connecting', unreachable: 'No', 'not-linked': 'No, its computer is not linked' };
const SAID_BY = { operator: null, profile: null, registry: 'From the registry.', assignment: 'The operator assigned it as the one writer there.', card: 'The agent says so itself. Nobody checked it.' } as const;

export const Tag = ({ children }: { children: ReactNode }) => <span className="rounded-[var(--radius-sm)] border border-border px-1.5 text-[12px] [overflow-wrap:anywhere]">{children}</span>;

/** What the reader typed stays until they save it or let it go, also when somebody else was faster. */
function EditTarget({ target, onClose }: { target: DelegationTarget; onClose: () => void }) {
  const queryClient = useQueryClient();
  const list = useTargets();
  const [base, setBase] = useState(target);
  const [draft, setDraft] = useState(() => ownValues(target));
  const [conflict, setConflict] = useState(false);
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => first.current?.focus(), []);
  const save = useMutation({
    networkMode: 'always',
    mutationFn: () => editTarget({ id: target.id, revision: base.revision, tags: splitTags(draft.tags), description: draft.description }),
    onSuccess: () => {
      toast.success('Saved.');
      void queryClient.invalidateQueries({ queryKey: [TARGETS_KEY] });
      onClose();
    },
    onError: async (error) => {
      if (!(error instanceof TagsError) || error.code !== 'stale-revision') return;
      const now = (await list.refetch()).data?.targets.find(({ id }) => id === target.id);
      // Only what the reader can see here is saved over.
      if (now) setBase(now);
      setConflict(true);
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setConflict(false);
    save.mutate();
  };
  const takeTheirs = () => {
    setDraft(ownValues(base));
    setConflict(false);
    save.reset();
    first.current?.focus();
  };
  const theirs = ownValues(base);
  const imported = target.tags.filter(({ origins }) => origins.includes('registry')).map(({ tag }) => tag);
  const problem = conflict
    ? `Somebody changed this since you opened it. Your tags are now: ${theirs.tags || 'none'}. Your description is now: ${theirs.description || 'none'}. What you typed is still here.`
    : save.isError && !(save.error instanceof TagsError && save.error.code === 'stale-revision') ? save.error.message : null;
  return (
    <form onSubmit={submit} aria-label={`Edit ${target.name}`} className="grid max-w-[620px] gap-2 text-[12px]">
      <label className="grid gap-0.5 text-muted-foreground">
        Your tags, with commas between them
        <input ref={first} value={draft.tags} onChange={(event) => setDraft({ ...draft, tags: event.target.value })} placeholder="mobile-qa, lang:c++" autoComplete="off" autoCapitalize="none" spellCheck={false} className={FIELD} />
      </label>
      {imported.length > 0 && <p className="text-muted-foreground">From the registry: {imported.join(', ')}. The next import would bring these back, so change them there.</p>}
      <label className="grid gap-0.5 text-muted-foreground">
        Your description
        <textarea value={draft.description} onChange={(event) => setDraft({ ...draft, description: event.target.value })} rows={2} maxLength={500} placeholder={base.descriptionOrigin === 'operator' ? undefined : base.description ?? undefined} className={FIELD} />
      </label>
      {problem !== null && <p role="alert" className="text-destructive-foreground">{problem}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={save.isPending} className={TALL}>{conflict ? 'Save mine over it' : 'Save'}</Button>
        {conflict && <Button variant="ghost" className={TALL} onClick={takeTheirs}>Take the new one</Button>}
        <Button variant="ghost" className={TALL} onClick={onClose}>Cancel</Button>
      </div>
    </form>
  );
}

function History({ target }: { target: DelegationTarget }) {
  const now = useNow(30_000);
  const history = useTargetHistory(target.id, target.revision);
  if (history.data === undefined) return <p className="text-muted-foreground">{history.isError ? 'The history could not be loaded. Close it and open it again.' : 'Loading…'}</p>;
  if (history.data.changes.length === 0) return <p className="text-muted-foreground">The tags were not changed yet.</p>;
  return (
    <ol aria-label={`History of ${target.name}`} className="grid gap-1">
      {history.data.changes.map((change) => (
        <li key={change.revision} className="[overflow-wrap:anywhere]">
          {changeText(change)} <span className="text-muted-foreground">{change.author.label}{change.origin === 'registry' && change.author.kind === 'operator' ? ', by ending the registry' : ''}, <time dateTime={change.at} title={new Date(change.at).toLocaleString()}>{formatRelativeTime(change.at, now)}</time></span>
        </li>
      ))}
    </ol>
  );
}

/** Which form of a target is open. */
export type TargetEdit = 'tags' | 'limit';

export function TargetRow({ target, mayEdit, editing, onEdit }: { target: DelegationTarget; mayEdit: boolean; editing: TargetEdit | null; onEdit: (editing: TargetEdit | null) => void }) {
  const [open, setOpen] = useState(editing !== null);
  const [history, setHistory] = useState(false);
  const now = useNow(30_000);
  const editButton = useRef<HTMLButtonElement>(null);
  const limitButton = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(editing);
  useEffect(() => {
    // The button that was pressed went away with the form.
    if (wasEditing.current && !editing) (wasEditing.current === 'limit' ? limitButton : editButton).current?.focus();
    wasEditing.current = editing;
  }, [editing]);
  const detailsId = `target-${target.id}`;
  const said = target.descriptionOrigin === null ? null : SAID_BY[target.descriptionOrigin];
  const facts: Array<[string, ReactNode]> = [
    ...(target.description === null ? [] : [['Description', <>{target.description}{said && <span className="block text-muted-foreground">{said}</span>}</>] as [string, ReactNode]]),
    ['Reachable', REACHABLE[target.reachability]],
    ['Your grant', target.grant === 'granted' ? 'Yes' : 'None'],
    ...limitFacts(target, now),
    ['Id', <span className="font-mono-ui">{target.id}</span>],
  ];
  return (
    <li data-component="target-row" data-selectable={target.selectable} className="border-t border-border">
      <div className="flex flex-col gap-1 py-2 @2xl:flex-row @2xl:gap-4">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? detailsId : undefined}
          onClick={() => setOpen(!open)}
          className="flex min-h-8 min-w-0 flex-1 gap-2 text-left hover:text-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:min-h-11"
        >
          <ChevronRight aria-hidden="true" className={cn('mt-0.5 h-4 w-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            <span className="block text-[13px]">{target.name}</span>
            <span className="block text-[12px] text-muted-foreground">{KIND[target.kind]} on {target.hostLabel}</span>
          </span>
        </button>
        <div className="min-w-0 pl-6 @2xl:w-[360px] @2xl:shrink-0 @2xl:pl-0">
          {target.tags.length > 0 && <span className="mb-0.5 flex flex-wrap gap-1">{target.tags.map(({ tag }) => <Tag key={tag}>{tag}</Tag>)}</span>}
          <span className="block text-[12px] text-muted-foreground">{target.unavailable ?? 'Can take work'}{target.load?.waiting ? `, ${target.load.waiting} waiting` : ''}</span>
        </div>
      </div>
      {(open || editing) && (
        <div id={detailsId} hidden={!open} className="pb-3 pl-6 text-[12px]">
          {editing === 'tags' ? <EditTarget target={target} onClose={() => onEdit(null)} /> : editing === 'limit' && target.load ? <EditLimit target={target} load={target.load} onClose={() => onEdit(null)} /> : (
            <>
              <dl className="grid grid-cols-[88px_minmax(0,1fr)] gap-x-3 gap-y-1">
                {facts.flatMap(([name, value]) => [
                  <dt key={`${name}-name`} className="text-muted-foreground">{name}</dt>,
                  <dd key={name} className="[overflow-wrap:anywhere]">{value}</dd>,
                ])}
              </dl>
              {mayEdit && (
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button ref={editButton} variant="ghost" className={TALL} onClick={() => onEdit('tags')}>Edit tags</Button>
                  {target.load && <Button ref={limitButton} variant="ghost" className={TALL} onClick={() => onEdit('limit')}>Change the limit</Button>}
                  <Button variant="ghost" className={TALL} aria-expanded={history} onClick={() => setHistory(!history)}>History</Button>
                </div>
              )}
              {mayEdit && history && <div className="mt-2"><History target={target} />{target.load && <LimitHistory target={target} load={target.load} />}</div>}
            </>
          )}
        </div>
      )}
    </li>
  );
}
