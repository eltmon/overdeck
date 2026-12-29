import { useState } from 'react';

import { OverdeckLockup } from '../../../../src/dashboard/frontend/src/components/mobile/brand';

interface SignInScreenProps {
  onSignIn(): Promise<void>;
  error: string | null;
}

export function SignInScreen({ onSignIn, error }: SignInScreenProps) {
  const [busy, setBusy] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);

  const signIn = async () => {
    setBusy(true);
    setStartError(null);
    try {
      await onSignIn();
    } catch (e) {
      setStartError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const shown = startError ?? error;
  return (
    <section
      data-component="sign-in-screen"
      className="phone-scroll-column flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pb-[env(safe-area-inset-bottom)] pt-[calc(env(safe-area-inset-top)+2rem)]"
    >
      <h1 className="flex justify-center py-6">
        <OverdeckLockup className="h-8" />
      </h1>
      <p className="text-sm text-muted-foreground">Sign in with GitHub through overdeck.ai to reach your machines.</p>
      <button
        type="button"
        onClick={() => void signIn()}
        disabled={busy}
        className="min-h-touch w-full rounded-sm bg-phone-action px-3 text-sm font-medium text-phone-action-ink active:bg-phone-action-pressed disabled:opacity-50"
      >
        Sign in
      </button>
      {shown ? <p role="alert" className="text-sm text-phone-danger">{shown}</p> : null}
    </section>
  );
}
