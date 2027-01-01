/**
 * PAN-8332 — the health menu's "More from the top bar": the controls that the bar
 * does not show now (`useBarOut`), each with its name.
 */
import type { ReactNode } from 'react';
import { LowCostModePill } from '../../components/LowCostModePill';
import { StaleBuildChip } from '../../components/StaleBuildChip';
import { ConversationSearchIndexingIndicator } from '../../components/conversation-search-indexing/ConversationSearchIndexingIndicator';
import { TtsControl } from '../../components/tts/TtsControl';
import { ActivityFeedButton, ThemeToggleButton } from './BarButtons';
import { useBarOut } from './barFit';

interface MovedControlsProps {
  feedOpen: boolean;
  onToggleFeed: () => void;
  onOpenSettings: () => void;
}

export function MovedControls({ feedOpen, onToggleFeed, onOpenSettings }: MovedControlsProps) {
  const { quiet, feed, chips } = useBarOut();
  if (!quiet && !feed && !chips) return null;
  return (
    // A control may render nothing; the section shows only while a row has one.
    <section
      aria-label="More from the top bar"
      className="mb-3 hidden rounded-md border border-border p-2 text-xs text-foreground has-[>div>div:not(:empty)]:block"
    >
      {quiet && (
        <>
          <Row name="Sound"><TtsControl /></Row>
          <Row name="Light or dark"><ThemeToggleButton /></Row>
        </>
      )}
      {/* The feed opens over the page and takes the focus, so the menu goes. */}
      {feed && <Row name="Activity feed" closesMenu><ActivityFeedButton open={feedOpen} onToggle={onToggleFeed} /></Row>}
      {chips && (
        <>
          <Row name="Background AI"><LowCostModePill variant="section" onOpenSettings={onOpenSettings} /></Row>
          <Row name="Dashboard build"><StaleBuildChip /></Row>
          <Row name="Conversation search"><ConversationSearchIndexingIndicator onOpenSettings={onOpenSettings} /></Row>
        </>
      )}
    </section>
  );
}

/** The control stands alone in its `div`, so the row can hide when it renders nothing. */
function Row({ name, closesMenu, children }: { name: string; closesMenu?: boolean; children: ReactNode }) {
  return (
    <div className="flex min-h-8 items-center justify-between gap-3 has-[>div:empty]:hidden">
      <span className="text-muted-foreground">{name}</span>
      <div data-closes-menu={closesMenu || undefined}>{children}</div>
    </div>
  );
}
