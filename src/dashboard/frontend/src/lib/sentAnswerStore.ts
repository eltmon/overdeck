/**
 * PAN-8027 — an answer to an agent of an issue was given, and the state of the issue does not know it yet. The band of
 * an issue view finds that out (`useSentAnswer`), and the badge beside the issue number reads it here.
 *
 * The drawer can show an issue over its own full page, so each band has its own entry: one that closes leaves the
 * entry of the other.
 */
import { useId, useLayoutEffect } from 'react';
import { create } from 'zustand';

export type SentAnswer = 'sending' | 'sent';

/** Upper-case issue ID → the bands that show that an answer was sent. */
const useSentAnswers = create<{ byIssue: Record<string, Readonly<Record<string, SentAnswer>>> }>(() => ({ byIssue: {} }));

function writeSentAnswer(issue: string, band: string, answer: SentAnswer | null): void {
  useSentAnswers.setState(({ byIssue }) => {
    const { [band]: _own, ...others } = byIssue[issue] ?? {};
    return { byIssue: { ...byIssue, [issue]: answer ? { ...others, [band]: answer } : others } };
  });
}

/** The band tells what it shows, before the first paint of it, until it goes. */
export function usePublishSentAnswer(issueId: string, answer: SentAnswer | null): void {
  const band = useId();
  const issue = issueId.toUpperCase();
  useLayoutEffect(() => {
    if (!answer) return;
    writeSentAnswer(issue, band, answer);
    return () => writeSentAnswer(issue, band, null);
  }, [issue, band, answer]);
}

export function useSentAnswerOf(issueId: string): SentAnswer | null {
  return useSentAnswers(({ byIssue }) => {
    const shown = Object.values(byIssue[issueId.toUpperCase()] ?? {});
    return shown.includes('sending') ? 'sending' : shown[0] ?? null;
  });
}
