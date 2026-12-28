import { useNow } from '../merge-train/train/useMergeTrainBoard';
import { nextTryWords } from './projectScan';

/** The words for `ProjectData.nextTryAt`, counted down each second; null without one. */
export function useNextTry(nextTryAt: string | undefined): string | null {
  const now = useNow(1_000, nextTryAt !== undefined);
  return nextTryAt === undefined ? null : nextTryWords(nextTryAt, now);
}

/** As a sentence of its own. */
export const asLine = (words: string): string => `${words.charAt(0).toUpperCase()}${words.slice(1)}.`;
