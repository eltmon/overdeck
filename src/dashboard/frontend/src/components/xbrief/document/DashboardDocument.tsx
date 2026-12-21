import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { parse } from '../../../../../../../packages/xbrief/model.mjs';
import { DocumentViewer } from './DocumentViewer.jsx';
import css from './style.css?raw';

// Keep the document palette local, including when the dashboard is in dark mode.
export default function DashboardDocument({ issueId, onClose }: { issueId: string; onClose: () => void }) {
  const host = useRef<HTMLDivElement>(null);
  const [root, setRoot] = useState<ShadowRoot | null>(null);
  const [doc, setDoc] = useState<unknown>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const el = host.current!;
    setRoot(el.shadowRoot ?? el.attachShadow({ mode: 'open' }));
    el.focus();
    const request = new AbortController();
    void fetch('/api/workspaces/' + encodeURIComponent(issueId) + '/plan?source=file', {
      signal: request.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw Error('Cannot load the saved plan.');
        const { source } = await response.json();
        if (!request.signal.aborted) setDoc(parse(source));
      })
      .catch((err) => {
        if (!request.signal.aborted) setError(err.message);
      });
    return () => request.abort();
  }, [issueId]);
  return (
    <div
      ref={host}
      role="dialog"
      aria-modal="true"
      aria-label={issueId + ' xBRIEF editor'}
      tabIndex={-1}
      className="fixed inset-0 z-[111] bg-card"
    >
      {root &&
        createPortal(
          <>
            <style>{css}</style>
            <div id="app">
              {doc ? (
                <DocumentViewer
                  initial={doc}
                  modeLabel="Editing a copy"
                  filename={issueId.toLowerCase() + '.xbrief.json'}
                  onClose={onClose}
                />
              ) : (
                <div role="status">
                  {error || 'Opening saved plan…'} <button onClick={onClose}>Close</button>
                </div>
              )}
            </div>
          </>,
          root,
        )}
    </div>
  );
}
