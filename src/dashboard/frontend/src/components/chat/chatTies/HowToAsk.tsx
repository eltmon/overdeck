/**
 * The text to post in a channel or space after a connect or an Allow (PAN-8019 FR-2): what it says,
 * and a button that copies it. The owner posts it; Overdeck posts nothing.
 */
import { howToAskText } from '@overdeck/contracts';

import { copyPath } from '../../../lib/copyPath';
import formStyles from '../../shared/ModalForm.module.css';
import { CHAT_PROVIDERS, type ChatTieProvider } from './chatTiesApi';

export function HowToAsk({ provider, onClose }: {
  provider: ChatTieProvider;
  /** Shows a Close button; a dialog has its own button in the footer. */
  onClose?: () => void;
}) {
  const text = howToAskText(provider);
  return (
    <div data-testid="how-to-ask" className={formStyles.field}>
      <p className={formStyles.hint}>Post this in the {CHAT_PROVIDERS[provider].room}, so that the others know how to ask.</p>
      <p className="whitespace-pre-wrap break-words rounded-md border border-border p-3 text-[13px] text-foreground">{text}</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={formStyles.button} onClick={() => void copyPath(text, 'text')}>Copy text</button>
        {onClose === undefined ? null : <button type="button" className={formStyles.button} onClick={onClose}>Close</button>}
      </div>
    </div>
  );
}
