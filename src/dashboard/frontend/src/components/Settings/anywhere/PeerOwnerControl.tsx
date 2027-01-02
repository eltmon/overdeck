/**
 * PAN-7886: whose a linked machine or a connected app is. It stands on each of their rows in the settings. What somebody
 * else's machine or app sends waits in To approve, so that choice asks first.
 */
import { useId, useState } from 'react';
import type { PeerOwner } from '@overdeck/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { useConfirm } from '../../DialogProvider';
import { apiError, isOk, loadPeerOwners, PEER_OWNERS_QUERY_KEY, setPeerOwner } from './anywhereApi';

const UNSET = 'unset';

function meaning(known: PeerOwner | undefined): string | null {
  if (known === undefined) return 'It works as yours until you say that it belongs to somebody else.';
  if (known.owner === 'other') return 'What it sends waits in To approve. It can read what its access allows, and it cannot open a terminal.';
  return known.proof === 'account' ? 'This machine is signed in to your overdeck.ai account.' : null;
}

/** `peer` is the key of the server: `machine:<environmentId>`, `connector:<clientId>`, `oauth:<clientId>` or `token:<tokenId>`. */
export function PeerOwnerControl({ peer, name, note }: { peer: string; name: string; note?: string }) {
  const id = useId();
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const [saving, setSaving] = useState(false);
  const { data: owners, error } = useQuery({ queryKey: PEER_OWNERS_QUERY_KEY, queryFn: loadPeerOwners, refetchInterval: 30_000, retry: false });

  if (error) return <p className="mt-1.5 text-[13px] text-destructive">Could not load whose it is: {(error as Error).message}</p>;
  if (!owners) return null;
  const known = owners[peer];

  const change = async (value: string) => {
    const owner = value === 'mine' || value === 'other' ? value : null;
    if (owner === 'other' && !(await confirm({
      title: `Does ${name} belong to somebody else?`,
      message: `Open connections of ${name} close now. Its messages, answers and starts wait for you. It can no longer stop work, plan messages or take over a conversation with Pull here. Bots that you shared with it go on.`,
      confirmLabel: 'It belongs to somebody else',
    }))) return;
    setSaving(true);
    try {
      const result = await setPeerOwner(peer, owner);
      if (!isOk(result)) toast.error(`Could not change whose ${name} is: ${apiError(result)}`);
    } catch (err) {
      toast.error(`Could not change whose ${name} is: ${(err as Error).message}`);
    } finally {
      setSaving(false);
    }
    await queryClient.invalidateQueries({ queryKey: PEER_OWNERS_QUERY_KEY });
  };

  const line = [meaning(known), note].filter(Boolean).join(' ');
  return (
    <div data-testid="peer-owner" className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">
      <label htmlFor={id} className="mr-2">Belongs to</label>
      <select
        id={id}
        aria-label={`Belongs to: ${name}`}
        value={known?.owner ?? UNSET}
        disabled={saving}
        onChange={(event) => void change(event.target.value)}
        className="h-7 rounded-md border border-border bg-background px-2 text-[13px] text-foreground focus:ring-1 focus:ring-primary disabled:opacity-50"
      >
        <option value="mine">Me</option>
        <option value="other">Somebody else</option>
        <option value={UNSET}>Not set</option>
      </select>
      {line && <p>{line}</p>}
    </div>
  );
}
