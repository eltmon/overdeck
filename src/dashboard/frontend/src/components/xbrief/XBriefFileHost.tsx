import { lazy, Suspense } from 'react';
import { useXbriefFileStore } from '../../lib/xbriefFileStore';

const XBriefFile = lazy(() => import('./XBriefFile'));

/** Mounted beside the app, so popout windows and the phone page can open a plan too. */
export function XBriefFileHost() {
  const target = useXbriefFileStore((s) => s.target);
  const close = useXbriefFileStore((s) => s.close);
  if (!target) return null;
  return (
    <Suspense fallback={null}>
      <XBriefFile key={target.path + String(target.json)} target={target} onClose={close} />
    </Suspense>
  );
}
