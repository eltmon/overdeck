// The composer's toolbar inside the input box (PAN-5295 D2-10): model, effort,
// delivery, compact, attach, voice, context meter and send. ComposerFooter
// owns every value and handler; this component only lays the controls out.

import type { Dispatch, SetStateAction } from 'react';
import { AlertCircle, Loader2, Mic, MicOff, Plus, Scissors, SendHorizontal } from 'lucide-react';
import type { HarnessSteerKind } from '@overdeck/contracts';
import { ModelPicker, MODEL_EFFORT_SUPPORT } from './ModelPicker';
import { AntigravityModelPicker } from './antigravityCredentialChip';
import { pickerEffortLevels, type Harness } from '../shared/ModelPicker';
import { EffortPicker } from './EffortPicker';
import { SendModeMenu, type DeliverAs } from './SendModeMenu';
import { ComposerOverflowMenu } from './ComposerOverflowMenu';
import { effortButtonLabel, sendModeButtonLabel } from './composerControlLabels';
import { ContextWindowMeter } from './ContextWindowMeter';
import { LimitsReadout } from '../plan-usage/LimitsReadout';
import { RetiredConversationNotice } from './RetiredConversationNotice';
import type { ComposerEffort } from './useComposerEffort';
import type { ContextWindowSnapshot } from '../../lib/contextWindow';
import type { Conversation } from '../CommandDeck/ConversationList';
import { PhoneModelButton } from '../mobile/PhoneModelButton';
import styles from '../CommandDeck/styles/command-deck.module.css';

/** PAN-5295 D2-13: why a started conversation's model button cannot change the model. */
const AGENT_MODEL_LOCKED = "An agent's model is fixed when it starts.";
const CONVERSATION_MODEL_LOCKED = 'The model is fixed once a conversation starts. To use another model, hand off to a new conversation (⋯ → Hand off).';

export interface ComposerToolbarProps {
  conversation: Conversation;
  agentId?: string;
  native: boolean;
  isDisabled: boolean;
  canEditModelBeforeStart: boolean;
  model: string;
  harness: Harness;
  onModelChange: (modelId: string, effortLevels: readonly string[]) => void;
  onComboChange: (modelId: string, effortLevels: readonly string[], harness: Harness) => void;
  onHarnessChange: (harness: Harness) => void;
  contextWindowUsage: ContextWindowSnapshot | null;
  effort: ComposerEffort;
  showDeliverySelector: boolean;
  deliverAs: DeliverAs;
  setDeliverAs: (value: DeliverAs) => void;
  steerKind: HarnessSteerKind;
  scheduleSupported: boolean;
  piConversation: boolean;
  compactPending: boolean;
  onCompact: () => void;
  onAttach: () => void;
  isVoiceWidgetOpen: boolean;
  setIsVoiceWidgetOpen: Dispatch<SetStateAction<boolean>>;
  voiceState: { isListening: boolean; error: string | null };
  sendDisabled: boolean;
  /** PAN-5852: the send button's title when it differs from the default (e.g. while rewinding). */
  sendTitle?: string;
  onSend: () => void;
}

export function ComposerToolbar({
  conversation,
  agentId,
  native,
  isDisabled,
  canEditModelBeforeStart,
  model,
  harness,
  onModelChange,
  onComboChange,
  onHarnessChange,
  contextWindowUsage,
  effort,
  showDeliverySelector,
  deliverAs,
  setDeliverAs,
  steerKind,
  scheduleSupported,
  piConversation,
  compactPending,
  onCompact,
  onAttach,
  isVoiceWidgetOpen,
  setIsVoiceWidgetOpen,
  voiceState,
  sendDisabled,
  sendTitle,
  onSend,
}: ComposerToolbarProps) {
  const effortLevels = pickerEffortLevels(model) ?? MODEL_EFFORT_SUPPORT[model as keyof typeof MODEL_EFFORT_SUPPORT];
  const overflowTitle = `More options: ${[
    effortButtonLabel({ value: effort.effort, availableLevels: effortLevels, chip: effort.chip, pending: effort.pending }),
    showDeliverySelector ? sendModeButtonLabel({ value: deliverAs, steerKind, scheduleAvailable: scheduleSupported && !agentId }) : null,
  ].filter(Boolean).join(' · ')}`;

  /** The picker must not put the stored default over it; a waiting conversation has its model already (PAN-8169). */
  const modelIsSet = conversation.sessionAlive || Boolean(conversation.startWait);
  return (
    <div className={styles.composerToolbarContainer} data-testid="composer-toolbar-container">
      <RetiredConversationNotice conversation={conversation} agentId={agentId} />
      <div className={styles.composerToolbar}>
        {/* PAN-5295 D2-14: attach, model, Thinking, Send, Compact on the left; context, mic, send on the right. */}
        <button
          className={styles.voiceToolbarButton}
          onClick={onAttach}
          disabled={isDisabled}
          type="button"
          title="Attach files"
          aria-label="Attach files"
        >
          <Plus size={16} />
        </button>
        {/* The phone app may not read the settings that the pickers need, so it has its own button and sheet (PAN-8567). */}
        <div className={`${styles.composerToolbarSlot} ${styles.composerModelSlot}`} data-testid="composer-model-slot">
          {native ? (
            <PhoneModelButton conversation={conversation} agentId={agentId} />
          ) : harness === 'antigravity' ? (
            <AntigravityModelPicker
              value={model}
              onChange={onModelChange}
              onComboChange={onComboChange}
              disabled={isDisabled}
              lockedReason={canEditModelBeforeStart ? undefined : agentId ? AGENT_MODEL_LOCKED : CONVERSATION_MODEL_LOCKED}
              harness={harness}
              onHarnessChange={onHarnessChange}
              liveConversation={modelIsSet}
              agentKey={agentId ?? conversation.tmuxSession}
              sessionAlive={conversation.sessionAlive}
              collapsible
            />
          ) : (
            <ModelPicker
              value={model}
              onChange={onModelChange}
              onComboChange={onComboChange}
              disabled={isDisabled}
              lockedReason={canEditModelBeforeStart ? undefined : agentId ? AGENT_MODEL_LOCKED : CONVERSATION_MODEL_LOCKED}
              harness={harness}
              onHarnessChange={onHarnessChange}
              liveConversation={modelIsSet}
              collapsible
            />
          )}
        </div>
        {/*
          Model drift indicator. The picker holds the model that the
          *next* message will be sent with; if the running session's last
          assistant turn used a different model (e.g. the user ran /model
          inside Claude Code, or Cloister auto-routed), surface it here so
          the picker doesn't silently lie about what's actually running.
        */}
        {contextWindowUsage?.lastModel && contextWindowUsage.lastModel !== model && (
          <span
            className={styles.composerToolbarModelDrift}
            title={`Last assistant turn ran as ${contextWindowUsage.lastModel}; the picker value applies to the next message you send.`}
            data-testid="composer-model-drift"
          >
            running: {contextWindowUsage.lastModel}
          </span>
        )}
        <div className={`${styles.composerToolbarSlot} ${styles.composerEffortSlot}`} data-testid="composer-effort-slot">
          <EffortPicker chip={effort.chip} pending={effort.pending} title={effort.title} value={effort.effort} onChange={effort.onChange} disabled={effort.pending || !effort.liveChangeEnabled} availableLevels={effortLevels} collapsible />
        </div>

        {showDeliverySelector && (
          <div className={`${styles.composerToolbarSlot} ${styles.composerSendSlot}`} data-testid="composer-send-slot">
            <SendModeMenu value={deliverAs} onChange={setDeliverAs} steerKind={steerKind} sessionAlive={conversation.sessionAlive} scheduleAvailable={scheduleSupported && !agentId} collapsible />
          </div>
        )}
        <div className={`${styles.composerToolbarSlot} ${styles.composerOverflowSlot}`} data-testid="composer-overflow-slot">
          <ComposerOverflowMenu title={overflowTitle}>
            <EffortPicker chip={effort.chip} pending={effort.pending} title={effort.title} value={effort.effort} onChange={effort.onChange} disabled={effort.pending || !effort.liveChangeEnabled} availableLevels={effortLevels} />
            {showDeliverySelector && (
              <SendModeMenu value={deliverAs} onChange={setDeliverAs} steerKind={steerKind} sessionAlive={conversation.sessionAlive} scheduleAvailable={scheduleSupported && !agentId} />
            )}
          </ComposerOverflowMenu>
        </div>
        {piConversation && !agentId && (
          <>
            <button
              className={styles.voiceToolbarButton}
              onClick={onCompact}
              disabled={!conversation.sessionAlive || compactPending}
              type="button"
              title="Compact context"
              aria-label="Compact context"
            >
              {compactPending ? <Loader2 size={16} className={styles.spinner} /> : <Scissors size={16} />}
            </button>
          </>
        )}

        <div className={styles.composerToolbarEnd} data-testid="composer-toolbar-end">
          <div className={`${styles.composerToolbarSlot} ${styles.composerReadoutSlot}`} data-testid="composer-readout-slot">
            <LimitsReadout model={model} harness={harness} contextUsage={contextWindowUsage} />
          </div>
          <ContextWindowMeter usage={contextWindowUsage} harness={harness} />

          {!native && (
            <button
              className={isVoiceWidgetOpen ? styles.voiceToolbarButtonActive : styles.voiceToolbarButton}
              onClick={() => setIsVoiceWidgetOpen((open) => !open)}
              disabled={isDisabled}
              type="button"
              title={voiceState.error ? `Voice error: ${voiceState.error}` : voiceState.isListening ? 'Voice input listening' : 'Toggle voice input (Ctrl+Shift+M)'}
            >
              {voiceState.error ? <AlertCircle size={16} /> : voiceState.isListening ? <MicOff size={16} /> : <Mic size={16} />}
            </button>
          )}

          <button
            className={styles.sendButton}
            onClick={onSend}
            disabled={sendDisabled}
            type="button"
            title={sendTitle ?? 'Send message (Enter)'}
          >
            <SendHorizontal size={16} />
          </button>
        </div>
      </div>
    </div>
  );
}
