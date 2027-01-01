/**
 * SignInCodeForm (PAN-8447): the page of the provider, and the one field for the code that it shows. Home, Help and a
 * waiting conversation (`small`) have it. The code stays in this field until "Go on", and nothing else here keeps it.
 */
import { useState } from 'react';
import type { SignIn } from '../../../lib/signIn';
import { ACTION_BUTTON } from '../../chat/ActionButton';
import { SIMPLE_PRIMARY_BUTTON } from './simpleButtons';
import { CODE_DID_NOT_WORK } from './signInWords';

/** The whole address has several hundred characters, so only its host shows. */
export function SignInPageLink({ address }: { address: string }) {
  return <a className="text-primary underline [overflow-wrap:anywhere]" href={address} target="_blank" rel="noreferrer">{new URL(address).host}</a>;
}

export function SignInCodeForm({ signIn, small = false }: { signIn: Pick<SignIn, 'sendCode' | 'sending' | 'codeRefused'>; small?: boolean }) {
  const [text, setText] = useState('');
  const code = text.trim();
  return (
    <form
      className={small ? 'flex min-w-0 flex-wrap items-center gap-x-[10px] gap-y-[4px]' : 'flex flex-wrap items-end gap-2.5'}
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault();
        if (!code || signIn.sending) return;
        signIn.sendCode(code);
        setText('');
      }}
    >
      <label className={small ? 'flex min-w-0 flex-wrap items-center gap-x-[10px] gap-y-[4px]' : 'flex min-w-0 max-w-full flex-1 basis-[280px] flex-col gap-1.5'}>
        <span>Type in the code from the page</span>
        {/* 16 px, or an iPhone zooms in. The spelling help of a browser can send the text away. */}
        <input
          type="text"
          className={`min-w-0 max-w-full rounded-md border border-input bg-background text-base text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${small ? 'w-44 px-2 py-0.5' : 'min-h-10 w-full px-3 py-[7px] max-[820px]:min-h-11'}`}
          value={text}
          onChange={(event) => setText(event.target.value)}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
        />
      </label>
      <button type="submit" className={small ? ACTION_BUTTON : SIMPLE_PRIMARY_BUTTON} disabled={!code || signIn.sending}>Go on</button>
      {signIn.codeRefused && <p role="alert" className="basis-full text-foreground">{CODE_DID_NOT_WORK}</p>}
    </form>
  );
}
