/**
 * An xBRIEF file opened by absolute path (PAN-7058): the plan viewer over the
 * window, for a file with no explorer root in this deck or a plan with no issue.
 * A file the server reports writable can be edited and saved; any other opens
 * read-only. A file that is not a valid plan shows as JSON with the reason.
 */
import { useEffect, useRef, useState } from 'react';
import { PanRpcError } from '@overdeck/contracts';
import { recognize } from '../../../../../../packages/xbrief/model.mjs';
import { readFileAtPath, writeFileAtPath } from '../../lib/fileAtPath';
import { openInPreferredEditor } from '../../lib/openInEditor';
import type { XbriefFileTarget } from '../../lib/xbriefFileStore';
import { buttonClass } from '../project/new/ProjectCreateForm';
import { Modal } from '../shared/Modal';
import { DocumentViewer } from './document/DocumentViewer.jsx';
import { PlanFrame } from './document/PlanFrame';
import { invalidPlanMessage, PLAN_CHANGED_MESSAGE, planText } from './planText';

type LoadState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; text: string; writable: boolean; plan?: unknown; reason?: string };

/** What to tell the user when the server will not read the file. */
function readError(error: unknown, path: string): string {
  if (error instanceof PanRpcError) {
    if (error.code === 'PATH_NOT_ALLOWED') {
      return `Overdeck opens files in your home folder and your projects only. To view this one, run: npx @overdeck/xbrief view "${path}"`;
    }
    if (error.code === 'FILE_NOT_FOUND') return 'This file no longer exists.';
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

export default function XBriefFile({ target, onClose }: { target: XbriefFileTarget; onClose: () => void }) {
  const { path, json } = target;
  const name = path.split(/[\\/]/).pop() || path;
  const [load, setLoad] = useState<LoadState>({ status: 'loading' });
  const mtime = useRef(0);

  useEffect(() => {
    let cancelled = false;
    readFileAtPath(path)
      .then(({ text, mtimeMs, writable }) => {
        if (cancelled) return;
        mtime.current = mtimeMs;
        setLoad({ status: 'ready', text, writable, ...(recognize(path, text) ?? { reason: 'it is another kind of file' }) });
      })
      .catch((error: unknown) => {
        if (!cancelled) setLoad({ status: 'error', message: readError(error, path) });
      });
    return () => {
      cancelled = true;
    };
  }, [path]);

  const save = async (doc: unknown) => {
    try {
      mtime.current = (await writeFileAtPath(path, planText(doc), mtime.current)).mtimeMs;
    } catch (error) {
      if (error instanceof PanRpcError && error.code === 'WRITE_CONFLICT') throw new Error(PLAN_CHANGED_MESSAGE);
      throw error;
    }
  };

  if (load.status === 'ready' && load.plan && !json) {
    return (
      <PlanFrame overlay label={`${name} xBRIEF viewer`}>
        <DocumentViewer
          initial={load.plan}
          filename={name}
          modeLabel={(load.writable ? 'Editing · ' : 'Read only · ') + name}
          readOnly={!load.writable}
          onSave={load.writable ? save : undefined}
          onClose={onClose}
        />
      </PlanFrame>
    );
  }
  return (
    <Modal
      title={name}
      description={path}
      size="xl"
      onClose={onClose}
      footer={
        <button type="button" className={buttonClass} onClick={() => openInPreferredEditor(path)}>
          Open in editor
        </button>
      }
    >
      {load.status === 'loading' && <p className="text-sm text-muted-foreground">Opening…</p>}
      {load.status === 'error' && <p role="alert" className="text-sm text-destructive">{load.message}</p>}
      {load.status === 'ready' && (
        <>
          {load.reason && (
            <p role="alert" className="mb-3 text-sm text-warning-foreground">{invalidPlanMessage(load.reason)}</p>
          )}
          <pre className="overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-foreground">{load.text}</pre>
        </>
      )}
    </Modal>
  );
}
