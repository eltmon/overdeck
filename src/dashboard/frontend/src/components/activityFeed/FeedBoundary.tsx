import { Component, type ReactNode } from 'react';
import { FeedButton } from './FeedRow';

/** The feed is mounted beside every page, so a render error in it must not take the app down with it. */
export class FeedBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(error: unknown): void {
    console.error('[activity-feed] the feed failed to render', error);
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" className="flex flex-col items-start gap-2 rounded-lg border border-border bg-card p-3 text-[12px] text-body-foreground">
        The activity feed could not be shown.
        <FeedButton onClick={() => this.setState({ failed: false })}>Try again</FeedButton>
      </div>
    );
  }
}
