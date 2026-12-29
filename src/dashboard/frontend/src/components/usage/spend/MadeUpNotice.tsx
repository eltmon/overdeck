import { longDay, PastCostsNotice } from './PastCostsNotice';

/** PAN-7830: the server added costs of the past from the transcripts, so the figures of those days have grown. */
export function MadeUpNotice({ since }: { since: string | null | undefined }) {
  if (!since) return null;
  return (
    <PastCostsNotice
      storageKey="overdeck:costs-made-up-closed"
      change={since}
      testId="usage-made-up-notice"
      title="Overdeck had not recorded these Claude Code sessions. It read their figures from the transcripts."
    >
      Costs since {longDay(since)} were added afterwards.
    </PastCostsNotice>
  );
}
