/**
 * McpSignInCard — one pending MCP OAuth sign-in in the Decisions panel
 * (PAN-4946, PRD WI-3).
 *
 * PAN-6231: the operator types the code shown on the sign-in page the client
 * opened, so approving proves they saw that page; the card never shows the code
 * itself. It also shows where the sign-in came from and defaults the granted
 * level to read. There is no optimistic hide on Approve/Deny: the row disappears
 * only once `MCP_OAUTH_APPROVALS_QUERY_KEY` refetches and the server confirms the
 * approval is gone.
 *
 * PAN-6283: a direct caller (ingress null) shows as "from this machine" only
 * when the server proved it (`fromThisMachine`); otherwise it shows as "from
 * another device", with its address when known.
 */
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { mcpClientLabel } from '@overdeck/contracts';

import type { Decision } from '../lib/useDecisions';
import { describePendingInput } from '../lib/pendingInput';
import { formatRelativeTime } from '../lib/formatRelativeTime';
import { useNow } from '../hooks/useNow';
import {
  apiError,
  decideMcpSignIn,
  expiresInText,
  isOk,
  MCP_OAUTH_APPROVALS_QUERY_KEY,
  MCP_OAUTH_LEVELS,
  MCP_OAUTH_LEVEL_LABELS,
  type McpOAuthLevel,
} from './Settings/anywhere/anywhereApi';
import styles from './styles/decisions.module.css';

/** PAN-6231: where the sign-in came from, for the operator to weigh before approving. */
function originText(ingress: 'funnel' | 'relay' | 'gateway' | null, fromThisMachine: boolean, clientIp: string): string {
  const where = ingress === 'funnel' ? 'over Tailscale Funnel'
    : ingress === 'relay' ? 'over the overdeck.ai relay'
    : ingress === 'gateway' ? 'over the shared address'
    // PAN-6283: "this machine" needs proof; a direct caller the server did not confirm local is "another device".
    : fromThisMachine ? 'from this machine' : 'from another device';
  return clientIp && clientIp !== 'unknown' ? `${where} (${clientIp})` : where;
}

export function McpSignInCard({ decision }: { decision: Decision }) {
  const approval = decision.mcpSignIn;
  const queryClient = useQueryClient();
  const now = useNow();
  // PAN-6231: the granted level defaults to read, the least access, whatever the client asked for.
  const [level, setLevel] = useState<McpOAuthLevel>('read');
  const [code, setCode] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!approval) return null;
  const approvalId = approval.id;

  async function decide(decision_: 'approve' | 'deny') {
    setSending(true);
    setError(null);
    try {
      const result = await decideMcpSignIn(approvalId, decision_, decision_ === 'approve' ? level : undefined, decision_ === 'approve' ? code : undefined);
      if (!isOk(result)) setError(`HTTP ${result.status}: ${apiError(result)}`);
    } catch {
      setError('Could not reach the dashboard');
    } finally {
      await queryClient.invalidateQueries({ queryKey: MCP_OAUTH_APPROVALS_QUERY_KEY });
      setSending(false);
    }
  }

  return (
    <div
      className={`${styles.row} ${styles.rowBlocking}`}
      data-testid="mcp-sign-in-card"
      data-decision-id={decision.id}
      data-blocking="true"
    >
      <div className={styles.rowMain}>
        <div className={styles.rowTop}>
          <span className={`${styles.badge} ${styles.badgeBlocking}`}>{describePendingInput(decision.kinds)}</span>
          <span className={styles.subject}>{mcpClientLabel(approval.clientName)} wants access to Overdeck</span>
        </div>
        {approval.sharedAddress && (
          <p data-testid="mcp-sign-in-shared-address" className={styles.prompt}>
            Through mcp.overdeck.ai. overdeck.ai can read this sign-in&apos;s MCP traffic.
          </p>
        )}
        <div className={styles.meta} data-testid="mcp-sign-in-origin">
          <span className={styles.mono}>{approval.redirectHost}</span>
          <span>· {originText(approval.ingress, approval.fromThisMachine === true, approval.clientIp)}</span>
          <span>· asked {formatRelativeTime(approval.createdAt, now)} · expires {expiresInText(approval.expiresAt, now)}</span>
        </div>
        <p className={styles.prompt}>
          Type the code shown on the sign-in page you opened. Approve only if you opened it yourself.
        </p>
        <div className={styles.secretForm}>
          <input
            type="text"
            inputMode="text"
            autoComplete="off"
            aria-label="Code from the sign-in page"
            data-testid="mcp-sign-in-code-input"
            className={styles.levelSelect}
            placeholder="code"
            value={code}
            disabled={sending}
            onChange={(event) => setCode(event.target.value)}
          />
          <select
            aria-label="Access level"
            className={styles.levelSelect}
            value={level}
            disabled={sending}
            onChange={(event) => setLevel(event.target.value as McpOAuthLevel)}
          >
            {MCP_OAUTH_LEVELS.map((candidate) => (
              <option key={candidate} value={candidate}>{MCP_OAUTH_LEVEL_LABELS[candidate]}</option>
            ))}
          </select>
          <button type="button" className={styles.answer} disabled={sending || code.trim() === ''} onClick={() => void decide('approve')}>
            Approve
          </button>
          <button type="button" className={styles.answer} disabled={sending} onClick={() => void decide('deny')}>
            Deny
          </button>
        </div>
        {error && <p role="alert" className={styles.meta}>{error}</p>}
      </div>
    </div>
  );
}
