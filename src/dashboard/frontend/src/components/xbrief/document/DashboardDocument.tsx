import { useEffect, useState } from 'react';
import { parse } from '../../../../../../../packages/xbrief/model.mjs';
import { DocumentViewer, type PlanPlace } from './DocumentViewer.jsx';
import { openPlanWindow, windowPlace } from '../planWindow';
import { PlanFrame } from './PlanFrame';

const UNSAVED_COPY =
  'Export your edited copy, or choose Review edits and Reset draft, before opening it in a new window.';

interface DashboardDocumentProps {
  issueId: string;
  /** Missing when the copy fills its own window (PlanWindowPage): no overlay and no close button. */
  onClose?: () => void;
  /** The copy opened in its own window. */
  onMoved?: () => void;
}

/** "Edit a copy" of an issue's saved plan. It exports only and never writes. */
export default function DashboardDocument({ issueId, onClose, onMoved }: DashboardDocumentProps) {
  const [doc, setDoc] = useState<unknown>(null);
  const [error, setError] = useState('');
  useEffect(() => {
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
  const openWindow = (place: PlanPlace, modified: boolean) => {
    if (openPlanWindow({ issue: issueId, view: 'copy' }, place, modified ? UNSAVED_COPY : undefined)) onMoved?.();
  };
  return (
    <PlanFrame overlay={onClose !== undefined} label={issueId + ' xBRIEF editor'}>
      {doc ? (
        <DocumentViewer
          initial={doc}
          modeLabel="Editing a copy"
          filename={issueId.toLowerCase() + '.xbrief.json'}
          place={windowPlace()}
          onClose={onClose}
          onOpenWindow={onClose && openWindow}
        />
      ) : (
        <div role="status">
          {error || 'Opening saved plan…'} {onClose && <button onClick={onClose}>Close</button>}
        </div>
      )}
    </PlanFrame>
  );
}
