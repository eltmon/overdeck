/** PAN-5684, PAN-7201: the Flywheel's pending asks, and agents' questions, for one issue, above the progress card. */
import { AlertCircle, ExternalLink } from 'lucide-react';

import { flywheelRowIssueIds, useFlywheelNeedsYouRows } from '../../lib/selectors/needsYou';
import { questionIssueIds, useAgentQuestionFeed } from '../../lib/agentQuestions';
import { targetHostLabel } from '../../lib/needsYouTarget';
import type { NeedsYouRow } from '../flywheel/needsYouRows';
import { AcceptRecommendations, AgentQuestionCard } from '../needsYou/AgentQuestionCard';

function AskRow({ row }: { row: NeedsYouRow }) {
  return (
    <div
      data-testid="issue-flywheel-ask"
      className="flex items-start gap-3 rounded-[var(--radius-sm)] border badge-border-warning badge-bg-warning px-3.5 py-2.5 text-[12.5px]"
    >
      <AlertCircle size={15} className="shrink-0 text-warning-foreground" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <span className="font-medium text-foreground">The Flywheel needs your decision</span>
        <span className="text-muted-foreground"> — {row.label}</span>
      </div>
      {row.target && (
        <a
          data-testid="issue-flywheel-ask-link"
          href={row.target}
          target="_blank"
          rel="noopener noreferrer"
          className="flex shrink-0 items-center gap-1 text-foreground hover:underline"
        >
          {targetHostLabel(row.target)}
          <ExternalLink size={12} aria-hidden="true" />
        </a>
      )}
    </div>
  );
}

export function IssueFlywheelAsks({ issueId, className }: { issueId: string; className?: string }) {
  const rows = useFlywheelNeedsYouRows({ poll: false });
  const id = issueId.toUpperCase();
  const asks = rows.filter((row) => flywheelRowIssueIds(row).includes(id));
  const questions = useAgentQuestionFeed({ poll: false }).questions.filter((question) => questionIssueIds(question).includes(id));
  if (asks.length === 0 && questions.length === 0) return null;
  return (
    <section
      data-testid="issue-flywheel-asks"
      aria-label="Needs your decision"
      className={`flex flex-col gap-2 ${className ?? ''}`}
    >
      <AcceptRecommendations questions={questions} />
      {questions.map((question) => (
        <AgentQuestionCard key={question.id} question={question} />
      ))}
      {asks.map((row) => (
        <AskRow key={row.key} row={row} />
      ))}
    </section>
  );
}
