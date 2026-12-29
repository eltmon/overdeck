import { lazy, Suspense } from 'react';
import { useFileOverlayStore } from '../../lib/fileOverlayStore';

const FileOverlay = lazy(() => import('./FileOverlay'));

/** Mounted beside the app, so the conversation under the file stays mounted in every window. */
export function FileOverlayHost() {
  const target = useFileOverlayStore((s) => s.target);
  const close = useFileOverlayStore((s) => s.close);
  if (!target) return null;
  return (
    <Suspense fallback={null}>
      <FileOverlay target={target} onClose={close} />
    </Suspense>
  );
}
