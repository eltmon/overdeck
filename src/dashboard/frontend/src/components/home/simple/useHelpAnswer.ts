/**
 * The call for help that is answered now (PAN-8315). The answer has an entry of its own in the history
 * of the browser, so Back leads to the first screen and does not leave Overdeck.
 */
import { useEffect, useState } from 'react';

function askedNow(): string | null {
  const asked = (window.history.state as { helpAsked?: unknown } | null)?.helpAsked;
  return typeof asked === 'string' ? asked : null;
}

export function useHelpAnswer(): { asked: string | null; ask: (sentence: string) => void; goBack: () => void } {
  const [asked, setAsked] = useState(askedNow);

  useEffect(() => {
    const read = () => setAsked(askedNow());
    window.addEventListener('popstate', read);
    return () => {
      window.removeEventListener('popstate', read);
      // After "Show everything", the way back leads to the question and not to this answer.
      if (askedNow() !== null) window.history.replaceState({ tab: 'home' }, '');
    };
  }, []);

  return {
    asked,
    ask: (sentence) => {
      window.history.pushState({ tab: 'home', helpAsked: sentence }, '');
      setAsked(sentence);
    },
    goBack: () => {
      if (askedNow() !== null) window.history.back();
      else setAsked(null);
    },
  };
}
