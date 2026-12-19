/**
 * DecisionsPanel — every dialog waiting on the operator, in one list.
 *
 * Grouped by consequence rather than by kind: kind tells you what the dialog is,
 * consequence tells you whether it matters. "Blocking work" means an agent has
 * stopped dead; "Waiting" means work continues around it.
 *
 * Color discipline: every row here is "a human must act", which is amber by the
 * style guide's table — so painting all of them amber would mean nothing reads.
 * Amber identifies the surface (the count, the triangle); each row carries a
 * status left-border plus exactly one colored badge (its kind); red is spent
 * only on genuinely stopped agents.
 */
import type { ReactNode } from 'react';
import { useAskUserQuestionUiStore } from '../lib/askUserQuestionUiStore';
import { useDecisions, type Decision } from '../lib/useDecisions';
import { describePendingInput } from '../lib/pendingInput';
import { describeDecision } from './describeDecision';
import { AgentRequestCard } from './AgentRequestCard';
import { DiskAlertCard } from './DiskAlertCard';
import { UnreachableMachineCard } from './UnreachableMachineCard';
import { ConnectorNoticeCard } from './ConnectorNoticeCard';
import { HarnessUpdateCard } from './HarnessUpdateCard';
import { BackendRestartCard } from './BackendRestartCard';
import { UsageLimitHoldCard } from './UsageLimitHoldCard';
import { PlanUsageAlertCard } from './plan-usage/PlanUsageAlertCard';
import { McpSignInCard } from './McpSignInCard';
import { BudgetHoldCard } from './BudgetHoldCard';
import { ConnectorRequestCard } from './ConnectorRequestCard';
import { AwaitingInputIndicator } from './AwaitingInputIndicator';
import { formatRelativeTime } from '../lib/formatRelativeTime';
import { formatIssueRef } from '../lib/issueLabel';
import { useNow } from '../hooks/useNow';
import { navigateToDecisionSubject } from '../lib/navigateToDecision';
import { selectAgents, useDashboardStore } from '../lib/store';
import styles from './styles/decisions.module.css';

/**
 * PAN-4849 — Deft's `external` escalations are "dashboard indicator, no
 * interrupt": a quiet line per agent, never a decision, never in the count.
 */
export function DeftExternalNotes() {
  const agents = useDashboardStore(selectAgents);
  const waiting = agents.filter((agent) => (agent.deftExternalEscalations ?? 0) > 0);
  if (waiting.length === 0) return null;
  return (
    <ul className={styles.meta} data-testid="deft-external-notes">
      {waiting.map((agent) => (
        <li key={agent.id}>
          {agent.issueId ?? agent.id} · Deft: waiting on external ({agent.deftExternalEscalations})
        </li>
      ))}
    </ul>
  );
}

function DecisionRow({ decision, onOpenSubject }: { decision: Decision; onOpenSubject?: (d: Decision) => void }) {
  const requestReopen = useAskUserQuestionUiStore((s) => s.requestReopen);
  const now = useNow();
  const { prompt, heldOnly, permissionOnly, chips: deftChips } = describeDecision(decision);
  const issueRef = formatIssueRef(decision.issueId, decision.issueTitle);

  return (
    <div
      className={`${styles.row} ${decision.blocking ? styles.rowBlocking : ''}`}
      data-decision-id={decision.id}
      data-blocking={decision.blocking ? 'true' : undefined}
    >
      <div className={styles.rowMain}>
        <div className={styles.rowTop}>
          <span className={`${styles.badge} ${decision.blocking ? styles.badgeBlocking : ''}`}>
            {describePendingInput(decision.kinds, decision.turnEndAssessment)}
          </span>
          <span className={styles.subject}>{decision.label}</span>
          {decision.source === 'conversation' && issueRef && (
            <span className={styles.subject}>{issueRef}</span>
          )}
          {decision.source === 'conversation' && <span className={styles.chip}>Conversation</span>}
          {deftChips.map((chip) => <span key={chip} className={styles.chip}>{chip}</span>)}
        </div>
        <p className={styles.prompt}>{prompt}</p>
        <div className={styles.meta}>
          <span className={styles.mono}>{decision.id}</span>
          {decision.machineLabel && <span>· on {decision.machineLabel}</span>}
          {decision.since && <span>· waiting {formatRelativeTime(decision.since, now)}</span>}
        </div>
      </div>
      {decision.remote ? (
        // PAN-4651 D-4651-15 — a linked machine's conversation opens through the proxy; its agents are answered there.
        decision.source === 'conversation' && (
          <button type="button" className={styles.answer} title={`Go to the conversation on ${decision.machineLabel}`} onClick={() => navigateToDecisionSubject(decision)}>
            Open
          </button>
        )
      ) : heldOnly ? (
        <button
          type="button"
          className={styles.answer}
          title="Go to the conversation"
          onClick={() => (onOpenSubject ? onOpenSubject(decision) : navigateToDecisionSubject(decision))}
        >
          Open
        </button>
      ) : onOpenSubject && (
        <button
          type="button"
          className={styles.answer}
          title={decision.source === 'conversation' ? 'Go to the conversation' : 'Open the issue'}
          onClick={() => onOpenSubject(decision)}
        >
          Open
        </button>
      )}
      {!heldOnly && !decision.remote && (
        <button
          type="button"
          className={styles.answer}
          // PAN-6014: a permission prompt is answered in its conversation view, not a dialog.
          onClick={() => (permissionOnly ? navigateToDecisionSubject(decision) : requestReopen(decision.id))}
        >
          Answer
        </button>
      )}
    </div>
  );
}

/**
 * One decision as its own card, or through `renderRow` when it has none. The only switch over
 * decision kinds: this panel and the Activity feed's Needs you section both render through it (PAN-6732).
 */
export function DecisionCard({ decision, renderRow }: { decision: Decision; renderRow: (decision: Decision) => ReactNode }) {
  // PAN-5093 — the disk alert has its own card, checked first: it is
  // never an agent waiting on an answer.
  if (decision.diskAlert) return <DiskAlertCard decision={decision} />;
  // PAN-5111 — a linked machine this machine cannot reach; nothing to answer here.
  if (decision.unreachableMachine) return <UnreachableMachineCard decision={decision} />;
  // PAN-5108 — a failed harness update has its own card: nothing to answer or open.
  if (decision.harnessUpdate) return <HarnessUpdateCard decision={decision} />;
  // PAN-5856: every session stopped at the usage-limit menu, with Resume all now.
  if (decision.usageLimitHold) return <UsageLimitHoldCard decision={decision} />;
  // PAN-6057: a plan window near its limit — non-blocking, Open usage or Dismiss.
  if (decision.planUsageAlert) return <PlanUsageAlertCard decision={decision} />;
  // PAN-5091: conversations a terminal-backend restart stopped, with Resume all.
  if (decision.backendRestart) return <BackendRestartCard decision={decision} />;
  // PAN-5070 — a connector-paired notice has its own card, checked before mcpSignIn.
  if (decision.connectorNotice) return <ConnectorNoticeCard decision={decision} />;
  // PAN-5686 — a bot's access request has its own card, checked before mcpSignIn.
  if (decision.connectorRequest) return <ConnectorRequestCard decision={decision} />;
  // PAN-6517 — a budget hold has its own card with the resume form.
  if (decision.budgetHold) return <BudgetHoldCard decision={decision} />;
  // PAN-4946 — an MCP sign-in has its own card, checked before agentRequest.
  if (decision.mcpSignIn) return <McpSignInCard decision={decision} />;
  // PAN-4941 (D-9) — a secret request has its own card and never the generic Answer button.
  if (decision.agentRequest) return <AgentRequestCard decision={decision} />;
  return <>{renderRow(decision)}</>;
}

function Group({ title, hint, decisions, onOpenSubject }: { title: string; hint: string; decisions: Decision[]; onOpenSubject?: (d: Decision) => void }) {
  if (decisions.length === 0) return null;
  return (
    <section className={styles.group}>
      <header className={styles.groupHead}>
        <span className={styles.groupTitle}>{title}</span>
        <span className={styles.groupCount}>{decisions.length}</span>
        <span className={styles.groupHint}>{hint}</span>
      </header>
      {decisions.map((d) => (
        <DecisionCard key={`${d.source}:${d.id}`} decision={d} renderRow={(row) => <DecisionRow decision={row} onOpenSubject={onOpenSubject} />} />
      ))}
    </section>
  );
}

export function DecisionsPanel({ onOpenSubject }: { onOpenSubject?: (d: Decision) => void } = {}) {
  const decisions = useDecisions();
  // PAN-5093 — the disk alert is never an agent waiting on an answer, so it
  // gets its own group and never "Blocking work"'s hint, even at critical.
  // PAN-5108 — a failed harness update is machine state too.
  // PAN-5111 — so is an unreachable linked machine.
  // PAN-5091: and the conversations a terminal-backend restart stopped.
  const isSystem = (d: Decision) => Boolean(d.diskAlert || d.harnessUpdate || d.unreachableMachine || d.connectorNotice || d.backendRestart);
  const system = decisions.filter(isSystem);
  const blocking = decisions.filter((d) => d.blocking && !isSystem(d));
  const waiting = decisions.filter((d) => !d.blocking && !isSystem(d));

  if (decisions.length === 0) {
    return (
      <>
        <div className={styles.empty} data-testid="decisions-empty">
          Nothing needs you right now.
        </div>
        <DeftExternalNotes />
      </>
    );
  }

  return (
    <div className={styles.panel} data-testid="decisions-panel">
      <Group title="System" hint="Overdeck's machine needs attention" decisions={system} onOpenSubject={onOpenSubject} />
      <Group title="Blocking work" hint="An agent has stopped until you answer" decisions={blocking} onOpenSubject={onOpenSubject} />
      <Group title="Waiting" hint="Work continues; these can wait" decisions={waiting} onOpenSubject={onOpenSubject} />
      <DeftExternalNotes />
    </div>
  );
}

/** The persistent signal — the count of everything waiting on the operator. */
export function DecisionsCount() {
  const decisions = useDecisions();
  if (decisions.length === 0) return null;
  return (
    <span className={styles.count} data-testid="decisions-count" title={`${decisions.length} waiting on you`}>
      <AwaitingInputIndicator kinds={decisions.flatMap((d) => d.kinds)} size={11} />
      {decisions.length}
    </span>
  );
}
