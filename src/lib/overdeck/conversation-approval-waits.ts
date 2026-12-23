/**
 * PAN-7057: conversations whose tool call waits for approval, folded into the
 * conversation list. The list reads no pane, so without this a conversation
 * held by a permission prompt read as idle to everything built on the list: the
 * rows, the Agents Directory, lanes, `list_conversations`, and so the
 * conversation that started it. The dashboard registers its shared
 * pending-input feed as the source; a CLI process has none and folds nothing.
 */
export type ApprovalWaitSource = () => Promise<ReadonlyMap<string, string>>;

let source: ApprovalWaitSource | null = null;

export function setApprovalWaitSource(next: ApprovalWaitSource | null): void {
  source = next;
}

interface WaitRow {
  name?: unknown;
  sessionAlive?: unknown;
  pendingInputKinds?: unknown;
}

/** The rows with `permissionRequest` and `approvalWaitingSince` on each live conversation that waits for approval. */
export async function withApprovalWaits(rows: readonly unknown[]): Promise<readonly unknown[]> {
  if (!source) return rows;
  const waits = await source().catch(() => null);
  if (!waits || waits.size === 0) return rows;
  return rows.map((value) => {
    const row = value as WaitRow;
    const since = typeof row.name === 'string' ? waits.get(row.name) : undefined;
    if (since === undefined || row.sessionAlive !== true) return value;
    const kinds = Array.isArray(row.pendingInputKinds) ? row.pendingInputKinds as string[] : [];
    const pendingInputKinds = kinds.includes('permissionRequest') ? kinds : [...kinds, 'permissionRequest'];
    return { ...row, pendingInputKinds, pendingInputCount: pendingInputKinds.length, approvalWaitingSince: since };
  });
}
