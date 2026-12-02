/**
 * ConnectorRequestCard — one bot asking this machine for access, in the
 * Decisions panel (PAN-5686 FR-12).
 *
 * The bot's connector opened a connector-request channel and printed a
 * six-digit code; this card shows the same code. Root approves only if the
 * two match: a man in the middle cannot make both ends show the same code.
 * Approving does not mint anything here; the connector collects its token on
 * its next request. There is no optimistic hide: the row leaves only once
 * `BOTS_ACCESS_REQUESTS_QUERY_KEY` refetches.
 */
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import type { Decision } from '../lib/useDecisions';
import { describePendingInput } from '../lib/pendingInput';
import { useNow } from '../hooks/useNow';
import { apiError, expiresInText, isOk } from './Settings/anywhere/anywhereApi';
import { BOT_PLATFORMS } from './Settings/anywhere/botSnippets';
import {
  BOT_SCOPE_INFO,
  BOTS_ACCESS_REQUESTS_QUERY_KEY,
  type BotScope,
  decideConnectorAccessRequest,
} from './Settings/anywhere/botsApi';
import styles from './styles/decisions.module.css';

/** The platform's name from the Connect a bot list; `other` and unknown ids read "Bot". */
export function connectorPlatformLabel(platform: string): string {
  return BOT_PLATFORMS.find((entry) => entry.id === platform)?.label ?? 'Bot';
}

function scopeLabel(scope: string): string {
  const info = BOT_SCOPE_INFO[scope as BotScope];
  if (!info) return scope;
  return info.hint ? `${info.label} (${info.hint})` : info.label;
}

export function ConnectorRequestCard({ decision }: { decision: Decision }) {
  const request = decision.connectorRequest;
  const queryClient = useQueryClient();
  const now = useNow();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!request) return null;
  const requestId = request.id;

  async function decide(choice: 'approve' | 'deny') {
    setSending(true);
    setError(null);
    // No `finally`: the React Compiler skips a component that uses one.
    let failure: string | null = null;
    try {
      const result = await decideConnectorAccessRequest(requestId, choice);
      if (!isOk(result)) failure = `HTTP ${result.status}: ${apiError(result)}`;
    } catch {
      failure = 'Could not reach the dashboard';
    }
    if (failure) setError(failure);
    await queryClient.invalidateQueries({ queryKey: BOTS_ACCESS_REQUESTS_QUERY_KEY });
    setSending(false);
  }

  return (
    <div
      className={`${styles.row} ${styles.rowBlocking}`}
      data-testid="connector-request-card"
      data-decision-id={decision.id}
      data-blocking="true"
    >
      <div className={styles.rowMain}>
        <div className={styles.rowTop}>
          <span className={`${styles.badge} ${styles.badgeBlocking}`}>{describePendingInput(decision.kinds)}</span>
          <span className={styles.subject}>
            {request.name} ({connectorPlatformLabel(request.platform)}) asks to connect
          </span>
        </div>
        <p data-testid="connector-request-code" className={styles.approvalCode}>{request.code}</p>
        <p className={styles.prompt}>Approve only if your bot shows this code.</p>
        <div className={styles.meta} data-testid="connector-request-scopes">
          {request.scopes.map((scope, index) => (
            <span key={scope}>{index > 0 ? '· ' : ''}{scopeLabel(scope)}</span>
          ))}
        </div>
        <div className={styles.meta}>
          <span>expires {expiresInText(request.expiresAt, now)}</span>
        </div>
        <div className={styles.secretForm}>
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
