import type { ReactNode } from 'react';
import { CockpitCard } from './CockpitCard';

export interface MissionConversationTabProps {
  launcher: ReactNode;
  agentDock: ReactNode;
  actionDock: ReactNode;
  timeline: ReactNode;
}

/** Conversation tab — the issue-scoped launch composition + timeline. */
export function MissionConversationTab({ launcher, agentDock, actionDock, timeline }: MissionConversationTabProps) {
  return (
    <div className="space-y-3.5">
      <CockpitCard tone="info" title="Launch">{launcher}</CockpitCard>
      <div className="grid gap-3.5 xl:grid-cols-2">
        <CockpitCard tone="success" title="Agents">{agentDock}</CockpitCard>
        <CockpitCard tone="muted" title="Quick tools">{actionDock}</CockpitCard>
      </div>
      <CockpitCard tone="warning" title="Conversation timeline">{timeline}</CockpitCard>
    </div>
  );
}
