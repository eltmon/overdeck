/**
 * McpSignInCard — one pending MCP OAuth sign-in in the Decisions panel
 * (PAN-4946, PRD WI-3).
 *
 * The approval code is shown so the operator can match it against the page
 * the client opened before granting access. There is no optimistic hide on
 * Approve/Deny: the row disappears only once `MCP_OAUTH_APPROVALS_QUERY_KEY`
 * refetches and the server confirms the approval is gone.
 */
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { mcpClientLabel } from '@overdeck/contracts';

import type { Decision } from '../lib/useDecisions';
import { describePendingInput } from '../lib/pendingInput';
import { useNow } from '../hooks/useNow';
import {
  apiError,
  decideMcpSignIn,
  expiresInText,
  isMcpOAuthLevel,
  isOk,
  MCP_OAUTH_APPROVALS_QUERY_KEY,
  MCP_OAUTH_LEVELS,
  MCP_OAUTH_LEVEL_LABELS,
  type McpOAuthLevel,
} from './Settings/anywhere/anywhereApi';
import styles from './styles/decisions.module.css';

export function McpSignInCard({ decision }: { decision: Decision }) {
  const approval = decision.mcpSignIn;
  const queryClient = useQueryClient();
  const now = useNow();
  const [level, setLevel] = useState<McpOAuthLevel>(() =>
    (approval && isMcpOAuthLevel(approval.requestedLevel) ? approval.requestedLevel : 'read'));
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!approval) return null;
  const approvalId = approval.id;

  async function decide(decision_: 'approve' | 'deny') {
    setSending(true);
    setError(null);
    try {
      const result = await decideMcpSignIn(approvalId, decision_, decision_ === 'approve' ? level : undefined);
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
        <p data-testid="mcp-sign-in-code" className={styles.approvalCode}>{approval.approvalCode}</p>
        <p className={styles.prompt}>Approve only if the page you opened shows this code.</p>
        <div className={styles.meta}>
          <span className={styles.mono}>{approval.redirectHost}</span>
          <span>· expires {expiresInText(approval.expiresAt, now)}</span>
        </div>
        <div className={styles.secretForm}>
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
          <button type="button" className={styles.answer} disabled={sending} onClick={() => void decide('approve')}>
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
