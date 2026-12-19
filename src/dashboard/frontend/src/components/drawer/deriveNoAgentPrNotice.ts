import type { DerivedIssueState } from '../../types';

export interface NoAgentPrNotice {
  heading: string;
  body: string;
  prUrl: string;
  prNumber: number;
}

/** PAN-5934 FR-5: what the empty Conversation state says about an open PR, or null. */
export function noAgentPrNotice(derived: DerivedIssueState | undefined, issueId: string): NoAgentPrNotice | null {
  const pr = derived?.pr;
  if (!derived || !pr || pr.merged === true || derived.state === 'merged' || derived.state === 'closed') return null;
  const id = issueId.toUpperCase();
  const n = pr.number;
  if (pr.isDraft === true) {
    const gh = pr.url.includes('github.com') ? ` (\`gh pr ready ${n}\`)` : '';
    return {
      heading: `PR #${n} is a draft`,
      body: `PR #${n} is open as a draft, and no agent has run on this issue. The pipeline does not verify or review draft PRs. Mark it ready for review${gh}, then run \`pan review request ${id}\`.`,
      prUrl: pr.url,
      prNumber: n,
    };
  }
  if (derived.prOutsidePipeline) {
    return {
      heading: derived.prOutsidePipeline.workingConversation
        ? `PR #${n} is open, and a conversation is still working on it`
        : `PR #${n} is open, but the pipeline never picked it up`,
      body: derived.prOutsidePipeline.fix,
      prUrl: pr.url,
      prNumber: n,
    };
  }
  return {
    heading: `PR #${n} is open, and no agent has run on this issue`,
    body: `Run \`pan review request ${id}\` to verify and review it.`,
    prUrl: pr.url,
    prNumber: n,
  };
}
