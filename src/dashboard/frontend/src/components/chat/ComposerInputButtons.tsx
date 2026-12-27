/** PAN-7493: the attach and voice buttons of the first-message boxes, one look with the other composers. */
import { AlertCircle, Mic, MicOff, Plus } from 'lucide-react';
import styles from '../CommandDeck/styles/command-deck.module.css';
import type { ComposerBodyState } from './useComposerBody';

interface ComposerInputButtonProps {
  body: ComposerBodyState;
  disabled: boolean;
}

export function ComposerAttachButton({ body, disabled }: ComposerInputButtonProps) {
  return (
    <button
      type="button"
      className={styles.voiceToolbarButton}
      onClick={body.handleAttachClick}
      disabled={disabled}
      title="Attach files"
      aria-label="Attach files"
    >
      <Plus size={16} />
    </button>
  );
}

export function ComposerVoiceButton({ body, disabled }: ComposerInputButtonProps) {
  const { voiceOpen, setVoiceOpen, voiceState } = body;
  return (
    <button
      type="button"
      className={voiceOpen ? styles.voiceToolbarButtonActive : styles.voiceToolbarButton}
      onClick={() => setVoiceOpen((open) => !open)}
      disabled={disabled}
      aria-label="Voice input"
      title={voiceState.error ? `Voice error: ${voiceState.error}` : 'Voice input'}
    >
      {voiceState.error ? <AlertCircle size={16} /> : voiceState.isListening ? <MicOff size={16} /> : <Mic size={16} />}
    </button>
  );
}
