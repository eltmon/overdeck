import { useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { useQueryClient } from '@tanstack/react-query';
import { Ticket } from 'lucide-react';
import { toast } from 'sonner';
import { MenuItemButton } from '../shared/ContextMenu';
import { Modal } from '../shared/Modal';
import formStyles from '../shared/ModalForm.module.css';

/**
 * PAN-6985: the "Link to ticket" dialog for one conversation — gathers a
 * conversation that worked a ticket from elsewhere into that ticket's Conversation tab,
 * or takes it off. Opened from the row's ⋮ menu or the header's ⋯ menu via
 * `openLinkIssueDialog(target)`; one host is mounted at the app root so the
 * dialog outlives the menu that opened it.
 */

export interface LinkIssueTarget {
  name: string;
  issueId: string | null;
  title: string | null;
}

interface LinkIssueDialogStore {
  target: LinkIssueTarget | null;
  open: (target: LinkIssueTarget) => void;
  close: () => void;
}

export const useLinkIssueDialogStore = create<LinkIssueDialogStore>((set) => ({
  target: null,
  open: (target) => set({ target }),
  close: () => set({ target: null }),
}));

export function openLinkIssueDialog(target: LinkIssueTarget): void {
  useLinkIssueDialogStore.getState().open(target);
}

/** D-13: hidden on a linked-machine, vault, released, lane or pipeline agent row. */
export function canLinkConversationToIssue(conv: {
  name: string;
  origin?: string;
  releasedTo?: string | null;
  laneRole?: string | null;
  laneKey?: string | null;
}): boolean {
  if (conv.origin === 'vault' || conv.origin === 'linked') return false;
  if (conv.releasedTo) return false;
  if (conv.laneRole || conv.laneKey) return false;
  if (/^(agent|planning|specialist|strike|inspect)-/.test(conv.name)) return false;
  return true;
}

export function LinkIssueMenuItem({
  conversation,
  onClose,
}: {
  conversation: { name: string; issueId?: string | null; title?: string | null; origin?: string; releasedTo?: string | null; laneRole?: string | null; laneKey?: string | null };
  onClose: () => void;
}) {
  if (!canLinkConversationToIssue(conversation)) return null;
  return (
    <MenuItemButton
      data-testid="conversation-menu-link-ticket"
      onClick={() => {
        openLinkIssueDialog({ name: conversation.name, issueId: conversation.issueId ?? null, title: conversation.title ?? null });
        onClose();
      }}
    >
      <Ticket size={14} />
      Link to ticket…
    </MenuItemButton>
  );
}

function issueUrl(name: string): string {
  return `/api/conversations/${encodeURIComponent(name)}/issue`;
}

async function readJson<T>(res: Response, fallbackError: string): Promise<T> {
  const data = await res.json().catch(() => null) as (T & { error?: string }) | null;
  if (!res.ok) throw new Error(data?.error || fallbackError);
  return data as T;
}

/** PAN-6985 route: link `name` to `issueId`, or unlink with null. Resolves to the stored link; throws the server's message. */
export async function linkConversationToIssue(name: string, issueId: string | null): Promise<{ issueId: string | null }> {
  return readJson<{ issueId: string | null }>(
    await fetch(issueUrl(name), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ issueId }),
    }),
    'Failed to link ticket',
  );
}

export function LinkIssueDialogHost() {
  const target = useLinkIssueDialogStore((s) => s.target);
  const close = useLinkIssueDialogStore((s) => s.close);
  if (!target) return null;
  return <LinkIssueDialog target={target} onClose={close} />;
}

export function LinkIssueDialog({ target, onClose }: { target: LinkIssueTarget; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState(target.issueId ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { inputRef.current?.focus(); }, []);

  const submitLink = async (issueId: string | null) => {
    setBusy(true);
    setError(null);
    try {
      const row = await linkConversationToIssue(target.name, issueId);
      void queryClient.invalidateQueries({ queryKey: ['conversations'] });
      toast.success(row.issueId ? `Linked to ${row.issueId}` : 'Unlinked from the ticket');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
      return;
    }
    setBusy(false);
  };

  const submit = () => {
    const trimmed = draft.trim();
    if (trimmed) void submitLink(trimmed);
  };
  const unlink = () => void submitLink(null);

  return (
    <Modal title="Link to ticket" onClose={onClose}>
      <div className={formStyles.form}>
        <div className="text-[12px] text-muted-foreground">
          {target.issueId ? `Linked to ${target.issueId}` : 'Not linked to a ticket'}
        </div>
        <form
          className="flex gap-2"
          onSubmit={(e) => { e.preventDefault(); submit(); }}
        >
          <input
            ref={inputRef}
            className={`${formStyles.input} ${formStyles.mono} flex-1`}
            value={draft}
            placeholder="PAN-123"
            aria-label="Ticket key"
            onChange={(e) => setDraft(e.target.value)}
          />
          <button
            type="submit"
            className={formStyles.primaryButton}
            disabled={busy || !draft.trim()}
          >
            Link
          </button>
          {target.issueId && (
            <button
              type="button"
              className={formStyles.button}
              disabled={busy}
              onClick={unlink}
            >
              Unlink
            </button>
          )}
        </form>
        {error && <div role="alert" className={formStyles.error}>{error}</div>}
        <p className="text-[12px] text-muted-foreground">
          A linked conversation shows in the ticket&apos;s Conversation tab. Review feedback for the ticket may be delivered to this
          conversation when no work agent for the ticket is running, and while this conversation is live the Flywheel
          treats the ticket as busy. Its task and done tools act on this ticket.
        </p>
      </div>
    </Modal>
  );
}
