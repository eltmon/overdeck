/**
 * Whether a file's text is an xBRIEF plan (PAN-7058). The document model loads
 * only for a file whose name or text says it may be one.
 */
import { useEffect, useState } from 'react';
import { mayBeXbrief } from '../../../../../../packages/xbrief/names.mjs';

// Outside the hook: the React Compiler skips a function that holds an import expression.
const loadModel = () => import('../../../../../../packages/xbrief/model.mjs');

/** `plan` and `text` belong together: `plan` is this exact text, parsed. */
export type PlanVerdict = { text: string; plan: unknown; reason?: undefined } | { text: string; reason: string; plan?: undefined };

/** `'checking'` until the first answer; null for a file that is not an xBRIEF document. */
export function usePlanVerdict(path: string, text: string | undefined): PlanVerdict | 'checking' | null {
  const candidate = text !== undefined && mayBeXbrief(path, text);
  const [answer, setAnswer] = useState<PlanVerdict | null | undefined>(undefined);
  useEffect(() => {
    if (!candidate) return;
    let cancelled = false;
    void loadModel().then(({ recognize }) => {
      if (cancelled) return;
      const result = recognize(path, text);
      setAnswer(result && ({ text, ...result } as PlanVerdict));
    });
    return () => {
      cancelled = true;
    };
  }, [candidate, path, text]);
  if (!candidate) return null;
  return answer === undefined ? 'checking' : answer;
}
