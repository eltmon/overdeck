/**
 * DecisionCard — one decision as its own card. The Activity feed's Needs you section renders every
 * decision through it; a kind without a card falls back to the section's own row.
 */
import type { ReactNode } from 'react';
import type { Decision } from '../lib/useDecisions';
import { AgentRequestCard } from './AgentRequestCard';
import { DiskAlertCard } from './DiskAlertCard';
import { UnreachableMachineCard } from './UnreachableMachineCard';
import { ChatPlaceCard } from './ChatPlaceCard';
import { ConnectorNoticeCard } from './ConnectorNoticeCard';
import { GitHubAppCard } from './GitHubAppCard';
import { HarnessUpdateCard } from './HarnessUpdateCard';
import { BackendRestartCard } from './BackendRestartCard';
import { UsageLimitHoldCard } from './UsageLimitHoldCard';
import { PlanUsageAlertCard } from './plan-usage/PlanUsageAlertCard';
import { McpSignInCard } from './McpSignInCard';
import { BudgetHoldCard } from './BudgetHoldCard';
import { AgentQuestionCard } from './needsYou/AgentQuestionCard';
import { ConnectorRequestCard } from './ConnectorRequestCard';
import { OperatorPushCard } from './OperatorPushCard';
import { PlanHomeDriftCard } from './PlanHomeDriftCard';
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

/**
 * One decision as its own card, or through `renderRow` when it has none. The only switch over
 * decision kinds (PAN-6732).
 */
export function DecisionCard({ decision, renderRow }: { decision: Decision; renderRow: (decision: Decision) => ReactNode }) {
  // PAN-5093 — the disk alert has its own card, checked first: it is
  // never an agent waiting on an answer.
  if (decision.diskAlert) return <DiskAlertCard decision={decision} />;
  // PAN-5111 — a linked machine this machine cannot reach; nothing to answer here.
  if (decision.unreachableMachine) return <UnreachableMachineCard decision={decision} />;
  // PAN-5108 — a failed harness update has its own card: nothing to answer or open.
  if (decision.harnessUpdate) return <HarnessUpdateCard decision={decision} />;
  // PAN-7324 — planning files that no longer reach the upstream, with Repair.
  if (decision.planHomeDrift) return <PlanHomeDriftCard decision={decision} />;
  // PAN-6896 — what the GitHub App lacks, with the GitHub pages that fix it.
  if (decision.githubApp) return <GitHubAppCard decision={decision} />;
  // PAN-5856: every session stopped at the usage-limit menu, with Resume all now.
  if (decision.usageLimitHold) return <UsageLimitHoldCard decision={decision} />;
  // PAN-6057: a plan window near its limit — non-blocking, Open usage or Dismiss.
  if (decision.planUsageAlert) return <PlanUsageAlertCard decision={decision} />;
  // PAN-5091: conversations a terminal-backend restart stopped, with Resume all.
  if (decision.backendRestart) return <BackendRestartCard decision={decision} />;
  // PAN-5070 — a connector-paired notice has its own card, checked before mcpSignIn.
  if (decision.connectorNotice) return <ConnectorNoticeCard decision={decision} />;
  // PAN-7895 — a new channel or space, with Add people.
  if (decision.chatPlace) return <ChatPlaceCard decision={decision} />;
  // PAN-5686 — a bot's access request has its own card, checked before mcpSignIn.
  if (decision.connectorRequest) return <ConnectorRequestCard decision={decision} />;
  // PAN-7201 — a question the agent asked without stopping, with its choices.
  if (decision.agentQuestion) return <AgentQuestionCard question={decision.agentQuestion} />;
  // PAN-7128 — an operator-push wait: what to push, with the push command to copy.
  if (decision.operatorPush) return <OperatorPushCard decision={decision} />;
  // PAN-6517 — a budget hold has its own card with the resume form.
  if (decision.budgetHold) return <BudgetHoldCard decision={decision} />;
  // PAN-4946 — an MCP sign-in has its own card, checked before agentRequest.
  if (decision.mcpSignIn) return <McpSignInCard decision={decision} />;
  // PAN-4941 (D-9) — a secret request has its own card and never the generic Answer button.
  if (decision.agentRequest) return <AgentRequestCard decision={decision} />;
  return <>{renderRow(decision)}</>;
}
