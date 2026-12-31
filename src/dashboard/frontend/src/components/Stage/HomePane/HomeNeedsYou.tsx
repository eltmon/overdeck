import { forwardRef, type ReactNode } from 'react'
import type { NeedsYouItem, NeedsYouKind } from '../../../lib/selectors/needsYou'
import { targetHostLabel } from '../../../lib/needsYouTarget'
import { AcceptRecommendations, AgentQuestionCard } from '../../needsYou/AgentQuestionCard'
import { FlywheelRequest } from '../../needsYou/FlywheelRequest'
import { NeedsYouRowActions } from '../../needsYou/NeedsYouRowActions'
import { IssuePeek } from '../../issue-detail/IssuePeek'
import { IssueNameLink } from '../../issue-link/IssueOpener'
import styles from './home.module.css'

const TAG: Record<NeedsYouKind, string> = {
  'pending-input': 'waiting on you',
  issue: 'needs you',
  flywheel: 'flywheel',
  decision: 'decision',
  system: 'system',
}

const ACTION: Record<NeedsYouKind, string> = {
  'pending-input': 'Answer',
  issue: 'Open',
  flywheel: 'Open Flywheel',
  decision: 'Decide',
  system: 'Open',
}

/** The hover card on a row of an issue (PAN-8027). */
function RowPeek({ issueId, children }: { issueId?: string; children: ReactNode }) {
  return issueId ? <IssuePeek issueId={issueId} className="block">{children}</IssuePeek> : children
}

export interface HomeNeedsYouProps {
  items: readonly NeedsYouItem[]
  /** Open an item; absent = the item opens itself (a pane window forwards it, PAN-6404). */
  onOpen?: (item: NeedsYouItem) => void
}

/**
 * PAN-5294 G-D12 — the project Home's Needs you panel: one amber-bordered
 * card with a row per item (id, title, kind tag, the ask, one action). It
 * renders nothing when nothing is waiting.
 */
export const HomeNeedsYou = forwardRef<HTMLElement, HomeNeedsYouProps>(function HomeNeedsYou({ items, onOpen }, ref) {
  if (items.length === 0) return null
  const questions = items.flatMap((item) => (item.decision?.agentQuestion ? [item.decision.agentQuestion] : []))

  return (
    <section ref={ref} aria-label="Needs you" className="flex flex-col gap-2.5">
      <h3 className="flex items-center gap-2 text-[14px] font-semibold text-foreground">
        <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-state-needs-you" />
        Needs you
      </h3>
      <AcceptRecommendations questions={questions} />
      <div className="overflow-hidden rounded-[10px] border badge-border-state-needs-you bg-card">
        {items.map((item) => item.decision?.agentQuestion ? (
          <AgentQuestionCard key={item.key} question={item.decision.agentQuestion} className="rounded-none border-0 border-b last:border-b-0" />
        ) : (
          <div key={item.key} className="border-b border-border last:border-b-0">
            <RowPeek issueId={item.issueId}>
              <div
                data-testid="needs-you-row"
                data-kind={item.kind}
                // PAN-6977: home.module.css lays the row out, so the action button shows in full at every pane width.
                className={`${styles.needsRow} border-border`}
              >
                {item.issueId ? (
                  <>
                    <IssueNameLink issueId={item.issueId} className={`${styles.needsId} truncate font-mono text-[12px] text-muted-foreground`} />
                    <IssueNameLink issueId={item.issueId} title={item.title} className={`${styles.needsTitleButton} text-[13px] text-foreground`}>
                      <span className={styles.needsTitle}>{item.title}</span>
                    </IssueNameLink>
                  </>
                ) : (
                  <>
                    <span className={styles.needsId} />
                    <span className={`${styles.needsTitle} text-[13px] text-foreground`} title={item.title}>{item.title}</span>
                  </>
                )}
                <span className={styles.needsTag}>
                  <span className="inline-block max-w-full truncate rounded-md border badge-bg-state-needs-you badge-border-state-needs-you px-2 py-0.5 text-[11px] text-state-needs-you">
                    {TAG[item.kind]}
                  </span>
                </span>
                <span className={`${styles.needsAsk} text-[12px] text-muted-foreground`} title={item.ask}>{item.ask === item.title ? '' : item.ask}</span>
                <span className={styles.needsAct}>
                  <NeedsYouRowActions item={item} />
                  {item.target && (
                    <a
                      href={item.target}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-testid="needs-you-row-target"
                      title={targetHostLabel(item.target)}
                      className="truncate text-[12px] text-muted-foreground hover:text-foreground hover:underline"
                    >
                      Link
                    </a>
                  )}
                  <button
                    type="button"
                    onClick={() => (onOpen ? onOpen(item) : item.open())}
                    className="inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-md border border-border bg-card px-2.5 text-[12px] text-foreground hover:bg-accent"
                  >
                    {ACTION[item.kind]}
                  </button>
                </span>
              </div>
            </RowPeek>
            {item.flywheel && <div className="max-w-[640px] px-3.5 pb-2.5"><FlywheelRequest row={item.flywheel} /></div>}
          </div>
        ))}
      </div>
    </section>
  )
})
