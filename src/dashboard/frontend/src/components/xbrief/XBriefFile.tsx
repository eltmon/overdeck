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
import { pathDraftKey, usePlanDrafts } from './planDrafts';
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
  // Edits kept when another plan took this one's place. They save against the version they started from.
  const key = pathDraftKey(path);
  const [kept] = useState(() => usePlanDrafts.getState().drafts[key]);
  const base = useRef<unknown>(kept?.base);

  useEffect(() => {
    let cancelled = false;
    readFileAtPath(path)
      .then(({ text, mtimeMs, writable }) => {
        if (cancelled) return;
        mtime.current = kept ? Number(kept.signature) : mtimeMs;
        setLoad({ status: 'ready', text, writable, ...(recognize(path, text) ?? { reason: 'it is another kind of file' }) });
      })
      .catch((error: unknown) => {
        if (!cancelled) setLoad({ status: 'error', message: readError(error, path) });
      });
    return () => {
      cancelled = true;
    };
  }, [path, kept]);

  const save = async (doc: unknown) => {
    try {
      mtime.current = (await writeFileAtPath(path, planText(doc), mtime.current)).mtimeMs;
      base.current = doc;
    } catch (error) {
      if (error instanceof PanRpcError && error.code === 'WRITE_CONFLICT') throw new Error(PLAN_CHANGED_MESSAGE);
      throw error;
    }
  };

  const onDraft = (doc: unknown | null) => {
    const drafts = usePlanDrafts.getState();
    if (!doc) drafts.drop(key);
    else if (load.status === 'ready') {
      drafts.keep(key, { doc, base: base.current ?? load.plan, text: load.text, signature: String(mtime.current) });
    }
  };
  const close = () => {
    // The viewer asked before it closed, so the edits are discarded.
    if (!json) usePlanDrafts.getState().drop(key);
    onClose();
  };

  if (load.status === 'ready' && load.plan && !json) {
    return (
      <PlanFrame overlay label={`${name} xBRIEF viewer`}>
        <DocumentViewer
          initial={kept?.base ?? load.plan}
          draft={kept?.doc}
          filename={name}
          modeLabel={(load.writable ? 'Editing · ' : 'Read only · ') + name}
          readOnly={!load.writable}
          onSave={load.writable ? save : undefined}
          onDraft={onDraft}
          onClose={close}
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
