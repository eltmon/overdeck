import type { NoAgentPrNotice as NoAgentPrNoticeData } from './deriveNoAgentPrNotice';

interface NoAgentPrNoticeProps {
  notice: NoAgentPrNoticeData;
  /** PAN-5934: console matches the conversation-header empty state; card matches the toolbar empty state. */
  density: 'console' | 'card';
}

/** PAN-5934 FR-5: names the open PR and the pick-up fix instead of "Plan it first". */
export function NoAgentPrNotice({ notice, density }: NoAgentPrNoticeProps) {
  const headingClassName = density === 'console'
    ? 'mb-[4px] text-[15px] font-semibold text-foreground'
    : 'text-[12px] font-medium text-foreground';
  const bodyClassName = density === 'console'
    ? 'mb-[16px] text-[13px] leading-[1.6] text-body-foreground'
    : 'mt-[4px] whitespace-pre-wrap text-[12px] leading-5 text-muted-foreground';

  return (
    <div data-testid="drawer-no-agent-pr-notice">
      <div className={headingClassName}>{notice.heading}</div>
      <p className={bodyClassName}>{notice.body}</p>
      <a href={notice.prUrl} target="_blank" rel="noreferrer" className="mt-[8px] inline-block text-[12px] text-primary-ink hover:underline">
        Open PR #{notice.prNumber}
      </a>
    </div>
  );
}
