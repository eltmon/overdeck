/**
 * Capabilities on the Agents page (PAN-8207), `/agents?view=capabilities`: who is good for what, on which
 * computer, and whether the viewer can give them work now. The operator edits the tags and the limits (`queue-controls.tsx`), sees who changed
 * them, says which bot alone writes at a vendor (`owner-route.tsx`), publishes a bot to outside callers (`serve-grants.tsx`), and approves a registry here.
 *
 * The server sends only what the viewer may see, so the choices of the filter name nothing else either. A tag
 * never makes somebody available: that line comes from the reachability and the grant.
 *
 * The mockup is docs/design/pan-8207-capabilities-mockup.html.
 */
import { useState } from 'react';
import { matchesTarget, targetHosts } from '@overdeck/contracts';

import { Choice } from './log-view';
import { RouteOwner } from './owner-route';
import { GrantsServe } from './serve-grants';
import { TagsError, useTargets, useTargetView } from './tags-data';
import { TagRegistry } from './tags-registry';
import { type TargetEdit, TargetRow } from './tags-row';

const LINK_BUTTON = 'text-[12px] font-medium text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:min-h-11';

export function DiscoverTags() {
  const [view, change] = useTargetView();
  const list = useTargets();
  /** Its row stays, whatever the filter says, so that nothing typed is lost. */
  const [editing, setEditing] = useState<{ id: string; what: TargetEdit } | null>(null);

  if (list.error instanceof TagsError && (list.error.status === 401 || list.error.status === 403)) {
    return <p data-component="agent-capabilities" className="p-4 text-[13px]">This list is private. Ask the person who runs this Overdeck.</p>;
  }
  const targets = list.data?.targets ?? [];
  const mayEdit = list.data?.mayEdit ?? false;
  const filter = { capabilities: view.capability ? [view.capability] : [], host: view.computer, available: view.available };
  const shown = targets.filter((target) => target.id === editing?.id || matchesTarget(target, filter));
  const tags = [...new Set(targets.flatMap((target) => target.tags.map(({ tag }) => tag)))].sort();
  const again = <button type="button" onClick={() => void list.refetch()} className={LINK_BUTTON}>Try again</button>;
  return (
    <div data-component="agent-capabilities" className="h-full overflow-y-auto text-[13px] text-foreground">
      <div className="mx-auto max-w-[1100px] p-4 @container">
        <div role="group" aria-label="Filter" className="grid grid-cols-2 items-end gap-x-3 gap-y-2 @2xl:flex">
          <Choice label="Capability" value={view.capability} options={[['', 'All capabilities'], ...tags.map((tag) => [tag, tag] as const)]} onChange={(capability) => change({ capability })} />
          <Choice label="Computer" value={view.computer} options={[['', 'All computers'], ...targetHosts(targets)]} onChange={(computer) => change({ computer })} />
          <label className="col-span-2 flex min-h-8 items-center gap-2 text-[12px] max-sm:min-h-11">
            <input type="checkbox" checked={view.available} onChange={(event) => change({ available: event.target.checked })} className="h-4 w-4 accent-primary" />
            Can take work now
          </label>
        </div>
        {list.data === undefined && (list.isFetched
          ? <p role="alert" className="mt-4">The agents could not be loaded. {again}</p>
          : <p className="mt-4 text-muted-foreground">Loading the agents…</p>)}
        {list.data !== undefined && list.isError && <p role="alert" className="mt-4">The agents could not be loaded again. This is how they were before. {again}</p>}
        {list.data !== undefined && (shown.length === 0
          ? <p className="mt-4 text-muted-foreground">{targets.length === 0 ? 'There is nobody here that you can see.' : 'Nobody here fits this filter.'}</p>
          : (
            <ul aria-label="Agents" className="mt-3">
              {shown.map((target) => <TargetRow key={target.id} target={target} mayEdit={mayEdit} editing={editing?.id === target.id ? editing.what : null} onEdit={(what) => setEditing(what && { id: target.id, what })} />)}
            </ul>
          ))}
        {mayEdit && <RouteOwner />}
        {mayEdit && <GrantsServe />}
        {mayEdit && <TagRegistry />}
      </div>
    </div>
  );
}
