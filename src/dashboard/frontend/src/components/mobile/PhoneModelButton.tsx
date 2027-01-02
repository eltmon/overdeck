/**
 * The model of the conversation in the message box of the phone app (PAN-8567). It shows what the row of the
 * conversation says and reads nothing until it is open.
 */
import { useState } from 'react';

import type { Conversation } from '../CommandDeck/ConversationList';
import { HarnessLogo } from '../shared/branding';
import { harnessOf } from './phoneModels';
import { modelNameOf, PhoneModelView, programNameOf } from './PhoneModelView';
import { PhoneSheet } from './PhonePrimitives';

export function PhoneModelButton({ conversation, agentId }: { conversation: Conversation; agentId?: string }) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const model = modelNameOf(conversation);
  return (
    <>
      <button
        type="button"
        aria-label={`Model ${model}, program ${programNameOf(conversation)}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
        className="mr-[6px] flex min-w-0 max-w-[170px] items-center gap-[6px] rounded-md px-[8px] text-xs text-foreground active:bg-muted"
      >
        <span className="inline-flex shrink-0" aria-hidden><HarnessLogo harness={harnessOf(conversation)} className="h-4 w-4" /></span>
        <span className="truncate">{model}</span>
      </button>
      {open && (
        <PhoneSheet title="Model" onClose={close} name="phone-model-sheet">
          <PhoneModelView conversation={conversation} agentId={agentId} onClose={close} />
        </PhoneSheet>
      )}
    </>
  );
}
