import { lazy, Suspense } from 'react'
import { Modal } from '../../shared/Modal'
import { useOutsideFileStore } from './outsideFileStore'

const OutsideFileView = lazy(() => import('./OutsideFileView').then((m) => ({ default: m.OutsideFileView })))

/** Mounted beside the app, so popout windows and the phone page can show an outside file too. */
export function OutsideFileHost() {
  const target = useOutsideFileStore((s) => s.target)
  const close = useOutsideFileStore((s) => s.close)
  if (!target) return null
  return (
    <Modal title={target.path} size="xl" onClose={close}>
      <Suspense fallback={<p className="p-6 text-sm text-muted-foreground">Opening…</p>}>
        <OutsideFileView key={`${target.rootId}\u0000${target.path}`} rootId={target.rootId} path={target.path} inDialog />
      </Suspense>
    </Modal>
  )
}
