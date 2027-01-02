/** What a page says when a trial did not open by itself (PAN-8467). The menu that started it is gone by then. */
import { toast } from 'sonner';

import type { TrialStartWords } from '../../lib/trial';

export const trialStartWords: TrialStartWords = {
  failed: (words) => { toast.error(words); },
  blocked: (url) => {
    toast.message('Your trial is ready', {
      description: <a href={url} target="_blank" rel="noopener noreferrer" className="underline underline-offset-4">{url}</a>,
      duration: Infinity,
      closeButton: true,
    });
  },
};
