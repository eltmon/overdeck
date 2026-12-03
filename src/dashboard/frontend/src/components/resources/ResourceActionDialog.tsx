/**
 * PAN-5845: the one confirmation dialog of the Resources page actions.
 *
 * It previews the request through the resource action door, shows the
 * server's words (title, targets, refusals, "What happens", RAM), and on
 * confirm executes exactly the previewed items with the preview's single-use
 * token. Cancel takes focus; Stop and Release use a neutral button (SPEC.md
 * "Conformance": red is reserved for irreversible deletion). A preview whose
 * every item is refused shows only a Close button.
 */
import { useEffect, useState } from 'react';
import {
  RESOURCE_ACTION_EXECUTE_ENDPOINT,
  RESOURCE_ACTION_PREVIEW_ENDPOINT,
  type ResourceActionExecuteItem,
  type ResourceActionExecuteResult,
  type ResourceActionPreview,
  type ResourceActionPreviewItem,
  type ResourceActionRequestItem,
} from '@overdeck/contracts';

import { relativeTime } from '../AgentPillPopoverRow';
import { Modal } from '../shared/Modal';
import formStyles from '../shared/ModalForm.module.css';

interface ResourceActionDialogProps {
  items: ResourceActionRequestItem[];
  onClose: () => void;
  /** Called after an execute that changed anything; the page refreshes. */
  onDone?: () => void | Promise<void>;
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!response.ok) {
    const error = (parsed as { error?: unknown } | null)?.error;
    throw new Error(typeof error === 'string' ? error : text || `Request failed with ${response.status}`);
  }
  return parsed as T;
}

/** D22: "finished 12m ago" for release items, "last active 3m ago" for stop items. */
function timeText(item: ResourceActionPreviewItem, now: number): string | null {
  if (!item.lastActivity) return null;
  const when = relativeTime(item.lastActivity, now);
  return item.action === 'agent-stop' ? `last active ${when}` : `finished ${when}`;
}

function outcomeText(item: ResourceActionExecuteItem): string {
  return `${item.label}: ${item.outcome}${item.error ? `: ${item.error}` : ''}`;
}

export function ResourceActionDialog({ items, onClose, onDone }: ResourceActionDialogProps) {
  const [preview, setPreview] = useState<ResourceActionPreview | null>(null);
  /** The client's clock when the preview arrived, for "finished 12m ago" (D22). */
  const [previewAt, setPreviewAt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [posting, setPosting] = useState(false);
  const [notDone, setNotDone] = useState<ResourceActionExecuteItem[] | null>(null);
  const requestKey = JSON.stringify(items);

  // The dialog mounts once per opened action (MachineRoom unmounts it on close).
  useEffect(() => {
    let cancelled = false;
    postJson<ResourceActionPreview>(RESOURCE_ACTION_PREVIEW_ENDPOINT, { items: JSON.parse(requestKey) as ResourceActionRequestItem[] })
      .then((body) => {
        if (cancelled) return;
        setPreviewAt(Date.now());
        setPreview(body);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [requestKey]);

  async function confirm() {
    if (!preview?.confirmToken || posting) return;
    setPosting(true);
    setError(null);
    // No `finally`: the React Compiler skips a component with try/finally.
    try {
      const result = await postJson<ResourceActionExecuteResult>(RESOURCE_ACTION_EXECUTE_ENDPOINT, { confirmToken: preview.confirmToken });
      await onDone?.();
      if (result.ok) {
        onClose();
        return;
      }
      setNotDone(result.items.filter((item) => item.outcome !== 'done'));
      setPosting(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPosting(false);
    }
  }

  // Confirm is offered once, while the preview's token is unspent. After an
  // error (preview or execute), a partial execute, or a preview where nothing
  // can run, only Close remains. While the preview loads there is no button.
  const showConfirm = preview !== null && preview.confirmToken !== null && notDone === null && error === null;
  const showClose = !showConfirm && (preview !== null || error !== null);

  return (
    <Modal
      title={preview?.title ?? (error ? 'Resource action' : 'Checking what this will do…')}
      size="narrow"
      onClose={onClose}
      pinned={error ? <div className={formStyles.error} role="alert">{error}</div> : undefined}
      footer={
        showConfirm ? (
          <>
            <button type="button" className={formStyles.button} onClick={onClose} autoFocus>
              Cancel
            </button>
            <button type="button" className={formStyles.button} disabled={posting} onClick={() => void confirm()}>
              {posting ? 'Working…' : preview?.confirmLabel}
            </button>
          </>
        ) : showClose ? (
          <button type="button" className={formStyles.button} onClick={onClose} autoFocus>
            Close
          </button>
        ) : undefined
      }
    >
      {preview && notDone === null && (
        <div className={formStyles.form}>
          <div className={formStyles.field}>
            <div className={formStyles.label}>{preview.items.length === 1 ? 'Target' : `${preview.items.length} targets`}</div>
            <ul className="space-y-1 text-sm">
              {preview.items.map((item) => {
                const time = timeText(item, previewAt);
                return (
                  <li key={`${item.action}:${item.targetId}`} data-target-id={item.targetId} data-pane-id={item.paneId ?? undefined}>
                    <span>{item.label}</span>
                    {time && <span className="text-muted-foreground"> · {time}</span>}
                    {item.refusal && <div className="text-destructive">{item.refusal}</div>}
                  </li>
                );
              })}
            </ul>
          </div>
          {preview.whatHappens.length > 0 && (
            <div className={formStyles.field}>
              <div className={formStyles.label}>What happens</div>
              <ul className="list-disc space-y-1 pl-4 text-sm">
                {preview.whatHappens.map((line) => <li key={line}>{line}</li>)}
              </ul>
            </div>
          )}
        </div>
      )}
      {notDone !== null && (
        <div className={formStyles.form}>
          <div className={formStyles.label}>Not everything was done</div>
          <ul className="space-y-1 text-sm">
            {notDone.map((item) => <li key={`${item.action}:${item.targetId}`}>{outcomeText(item)}</li>)}
          </ul>
        </div>
      )}
    </Modal>
  );
}
