import { connectionText } from './connection';

interface RemovedScreenProps {
  label: string;
  onPairAgain(): void;
  onForget(): void;
}

/** The current machine refused this phone's link key: it was removed there (PAN-4837 FR-10). */
export function RemovedScreen({ label, onPairAgain, onForget }: RemovedScreenProps) {
  return (
    <section data-component="removed-screen" className="phone-scroll-column flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pt-[calc(env(safe-area-inset-top)+2rem)]">
      <p role="alert" className="text-sm text-foreground">{connectionText.removed(label)}</p>
      <button type="button" onClick={onPairAgain} className="min-h-touch w-full rounded-sm bg-phone-action px-3 text-sm font-medium text-phone-action-ink active:bg-phone-action-pressed">
        Pair again
      </button>
      <button type="button" onClick={onForget} className="min-h-touch w-full rounded-sm border border-border px-3 text-sm font-medium text-foreground">
        Forget
      </button>
    </section>
  );
}
