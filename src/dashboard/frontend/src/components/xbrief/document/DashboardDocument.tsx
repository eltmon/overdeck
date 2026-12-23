import { useEffect, useState } from 'react';
import { parse } from '../../../../../../../packages/xbrief/model.mjs';
import { DocumentViewer } from './DocumentViewer.jsx';
import { PlanFrame } from './PlanFrame';

/** "Edit a copy" of an issue's saved plan. It exports only and never writes. */
export default function DashboardDocument({ issueId, onClose }: { issueId: string; onClose: () => void }) {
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
  return (
    <PlanFrame overlay label={issueId + ' xBRIEF editor'}>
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
    </PlanFrame>
  );
}
