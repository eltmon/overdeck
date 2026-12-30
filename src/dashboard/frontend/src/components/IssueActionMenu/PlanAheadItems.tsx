/**
 * PAN-8032: the group "Plan ahead" of the Actions menu: when an issue starts,
 * and how it merges. The registry (`lib/issueActions.ts`) does not have these
 * items, because it runs for every row of many lists and these need a read for
 * each issue. The group reads when the menu opens, under the key of the band at
 * the top of the issue.
 */
import { useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Check, ChevronRight } from 'lucide-react';
import { openIssuePlanDialog } from '../../lib/planDialogStore';
import type { PickupFacts, PickupStage } from '../backlog/pickupStatus';
import { writePickupGate, writePickupLabels, type PickupLabelBody } from '../backlog/pickupWrites';
import { usePickupState } from '../backlog/usePickupState';
import type { IssueActionMenuPrimitives } from './IssueActionGroupedBody';

const TURNS: ReadonlyArray<{ gate: PickupFacts['gate']; label: string }> = [
  { gate: 'auto', label: 'In order' },
  { gate: 'promote', label: 'First' },
  { gate: 'vetoed', label: 'Never' },
];

export interface PlanAheadItemsProps {
  issueId: string;
  stage: Exclude<PickupStage, 'finished'>;
  primitives: IssueActionMenuPrimitives;
}

function Checked({ on, children }: { on: boolean; children: ReactNode }) {
  return <><span className="min-w-0 flex-1">{children}</span>{on ? <Check aria-hidden className="h-3 w-3 shrink-0" /> : null}</>;
}

export function PlanAheadItems({ issueId, stage, primitives: { Item } }: PlanAheadItemsProps) {
  const queryClient = useQueryClient();
  const [turnOpen, setTurnOpen] = useState(false);
  const { facts, loaded, error, inSequence } = usePickupState(issueId);
  const write = (body: PickupLabelBody) => { void writePickupLabels(queryClient, issueId, body); };

  if (!loaded) {
    return <Item disabled data-testid="plan-ahead-unread">{error ? 'Could not read the pickup settings' : 'Reading…'}</Item>;
  }
  const blocksMain = (
    <Item
      role="menuitemcheckbox"
      aria-checked={facts.blocksMain}
      title="Its pull request merges on its own, without waiting for a batch."
      data-testid="plan-ahead-blocks-main"
      onActivate={() => write({ blocksMain: !facts.blocksMain })}
    >
      <Checked on={facts.blocksMain}>Blocks main</Checked>
    </Item>
  );
  if (stage === 'picked-up') return blocksMain;
  return (
    <>
      {facts.planned && !facts.epic && !(facts.ready && facts.released) ? (
        <Item title="Let the Flywheel start it in its turn." data-testid="plan-ahead-release" onActivate={() => write({ ready: true, released: true })}>
          Release, start in its turn
        </Item>
      ) : null}
      {facts.released ? (
        <Item title="The Flywheel does not start it until you release it again." data-testid="plan-ahead-recall" onActivate={() => write({ released: false })}>
          Take back the release
        </Item>
      ) : null}
      <Item
        role="menuitemcheckbox"
        aria-checked={facts.ready}
        title="The Flywheel leaves an issue alone that is not ready."
        data-testid="plan-ahead-ready"
        onActivate={() => write({ ready: !facts.ready })}
      >
        <Checked on={facts.ready}>Ready to be picked up</Checked>
      </Item>
      <Item
        title={facts.parked ? 'Let it start again.' : 'Set it aside until you decide. It keeps its place.'}
        data-testid={facts.parked ? 'plan-ahead-unpark' : 'plan-ahead-park'}
        onActivate={() => write({ parked: !facts.parked })}
      >
        {facts.parked ? 'Unpark' : 'Park'}
      </Item>
      <Item
        disabled={!inSequence}
        aria-expanded={inSequence ? turnOpen : undefined}
        data-testid="plan-ahead-turn"
        onActivate={() => setTurnOpen((open) => !open)}
        preventClose
      >
        <span className="min-w-0 flex-1">
          Its turn
          {inSequence ? null : <span className="mt-0.5 block text-[10.5px] leading-4">Not ranked yet. You can set its turn after the next sequencer pass.</span>}
        </span>
        {inSequence ? <ChevronRight aria-hidden className={`h-3 w-3 shrink-0 transition-transform ${turnOpen ? 'rotate-90' : ''}`} /> : null}
      </Item>
      {inSequence && turnOpen ? (
        <div className="ml-3 border-l border-border pl-1" role="group" aria-label="Its turn">
          {TURNS.map(({ gate, label }) => (
            <Item
              key={gate}
              role="menuitemradio"
              aria-checked={facts.gate === gate}
              data-testid={`plan-ahead-turn-${gate}`}
              onActivate={() => { if (facts.gate !== gate) void writePickupGate(queryClient, issueId, gate); }}
            >
              <Checked on={facts.gate === gate}>{label}</Checked>
            </Item>
          ))}
        </div>
      ) : null}
      {facts.planned ? <Item data-testid="plan-ahead-plan-again" onActivate={() => openIssuePlanDialog(issueId)}>Plan again…</Item> : null}
      {blocksMain}
    </>
  );
}
