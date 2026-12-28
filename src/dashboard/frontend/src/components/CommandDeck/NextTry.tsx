import { useNow } from '../merge-train/train/useMergeTrainBoard';
import { nextTryWords } from './projectScan';

/**
 * What a project waits for and until when (`ProjectData.nextTryAt`), counted down each second. A component of its own, so
 * that only these words render each second and not the list around them. `sentence`: it stands alone.
 */
export function NextTry({ at, sentence = false }: { at: string; sentence?: boolean }) {
  const words = nextTryWords(at, useNow(1_000));
  return <>{sentence ? `${words.charAt(0).toUpperCase()}${words.slice(1)}.` : words}</>;
}
