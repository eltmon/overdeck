import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import css from './style.css?raw';

function isEditable(target: EventTarget | undefined): boolean {
  return target instanceof Element && target.matches('input, textarea, select');
}

/**
 * The document viewer's home in the dashboard: a shadow root that keeps the
 * document palette local, also when the dashboard is dark. `overlay` covers the
 * window as a dialog; without it the frame fills its parent.
 */
export function PlanFrame({ label, overlay = false, children }: { label: string; overlay?: boolean; children: ReactNode }) {
  const host = useRef<HTMLDivElement>(null);
  const [root, setRoot] = useState<ShadowRoot | null>(null);
  useEffect(() => {
    const el = host.current!;
    setRoot(el.shadowRoot ?? el.attachShadow({ mode: 'open' }));
    if (overlay) el.focus();
    // Outside the shadow root a key typed in a field seems to come from the
    // frame, so the dashboard's single-key shortcuts would act on it.
    const keepTyping = (event: KeyboardEvent) => {
      if (isEditable(event.composedPath()[0]) && !event.ctrlKey && !event.metaKey) event.stopPropagation();
    };
    el.addEventListener('keydown', keepTyping);
    return () => el.removeEventListener('keydown', keepTyping);
  }, [overlay]);
  return (
    <div
      ref={host}
      role={overlay ? 'dialog' : 'region'}
      aria-modal={overlay || undefined}
      aria-label={label}
      tabIndex={-1}
      // No background class: it would win over the viewer's own opaque one.
      className={overlay ? 'fixed inset-0 z-[111]' : 'h-full'}
    >
      {root &&
        createPortal(
          <>
            <style>{css}</style>
            <div id="app">{children}</div>
          </>,
          root,
        )}
    </div>
  );
}
