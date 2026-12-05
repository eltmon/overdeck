/**
 * NativeSwapDialog — sign the native CLI into a different account (PAN-6058
 * FR-5). Overdeck runs the CLI's own login in a dashboard terminal and never
 * writes a credential itself: `begin` remembers who is signed in now (on the
 * server, never shown), the terminal does the login, and `finish` answers
 * whether the login changed and which conversations are still on the old one.
 */
import type { PlanUsageProvider } from '@overdeck/contracts';
import { useState } from 'react';
import { toast } from 'sonner';

import { Modal } from '../shared/Modal';
import { popoutTerminal } from '../TerminalPanel';
import { nativeSwap, startSignIn, type StillOnOldConversation } from './planUsageActions';

export interface NativeSwapDialogProps {
  provider: PlanUsageProvider;
  onClose: () => void;
  /** The login changed: the conversations that may still use the previous one. */
  onChanged: (stillOnOld: StillOnOldConversation[]) => void;
}

const COMMAND: Record<string, string> = { claude: 'claude auth login', codex: 'codex login' };

export function NativeSwapDialog({ provider, onClose, onChanged }: NativeSwapDialogProps) {
  const [step, setStep] = useState<'intro' | 'waiting'>('intro');
  const [pending, setPending] = useState(false);
  const [unchanged, setUnchanged] = useState(false);
  const id = provider.id as 'claude' | 'codex';

  const open = async () => {
    setPending(true);
    const begin = await nativeSwap({ provider: id, phase: 'begin' });
    if (!begin.ok) {
      setPending(false);
      toast.error(begin.error);
      return;
    }
    const signIn = await startSignIn({ provider: id, target: 'native' });
    setPending(false);
    if (!signIn.ok) {
      toast.error(signIn.error);
      return;
    }
    popoutTerminal(signIn.body.sessionName, `Sign in to ${provider.name}`);
    setStep('waiting');
  };

  const done = async () => {
    setPending(true);
    setUnchanged(false);
    const finish = await nativeSwap({ provider: id, phase: 'finish' });
    setPending(false);
    if (!finish.ok) {
      toast.error(finish.error);
      return;
    }
    if (!finish.body.changed) {
      setUnchanged(true);
      return;
    }
    onChanged(finish.body.stillOnOld);
    onClose();
  };

  const footer = (
    <>
      <button type="button" className="list-row rounded-md border border-border px-3 py-1 text-[12.5px]" onClick={onClose}>Cancel</button>
      {step === 'intro' ? (
        <button type="button" className="rounded-md bg-primary px-3 py-1 text-[12.5px] text-primary-foreground disabled:opacity-50" disabled={pending} onClick={() => void open()}>
          Open sign-in
        </button>
      ) : (
        <button type="button" className="rounded-md bg-primary px-3 py-1 text-[12.5px] text-primary-foreground disabled:opacity-50" disabled={pending} onClick={() => void done()}>
          Done
        </button>
      )}
    </>
  );

  return (
    <Modal title={`Sign in with another ${provider.name} account?`} onClose={onClose} size="narrow" footer={footer}>
      {step === 'intro' ? (
        <p className="text-[12.5px] leading-relaxed">
          Overdeck opens <span className="font-mono-ui">{COMMAND[id] ?? 'the sign-in'}</span> in a terminal. Your current sign-in stays until you
          finish. Overdeck never edits credential files. Idle conversations can restart on the new account afterwards; busy ones keep the old one
          until they restart.
        </p>
      ) : (
        <div className="text-[12.5px] leading-relaxed">
          <p>Finish signing in, then press Done.</p>
          {unchanged && <p className="mt-2 text-muted-foreground" role="status">Still signed in as the same account.</p>}
        </div>
      )}
    </Modal>
  );
}
