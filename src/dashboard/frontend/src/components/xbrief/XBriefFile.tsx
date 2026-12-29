/**
 * An xBRIEF file opened by absolute path (PAN-7058): the plan viewer over the
 * window, for a file with no explorer root in this deck or a plan with no issue.
 * A file the server reports writable can be edited and saved; any other opens
 * read-only. A file that is not a valid plan shows as JSON with the reason. A
 * file outside the home folder asks first (PAN-7858).
 */
import { useEffect, useRef, useState } from 'react';
import { PanRpcError } from '@overdeck/contracts';
import { recognize } from '../../../../../../packages/xbrief/model.mjs';
import { readFileAtPath, writeFileAtPath } from '../../lib/fileAtPath';
import { openInEditor, usePreferredEditor } from '../../lib/openInEditor';
import type { XbriefFileTarget } from '../../lib/xbriefFileStore';
import { OutsideFileNotice } from '../explorer/outside/OutsideFileNotice';
import { buttonClass } from '../project/new/ProjectCreateForm';
import { Modal } from '../shared/Modal';
import { DocumentViewer, type PlanCopy, type PlanPlace } from './document/DocumentViewer.jsx';
import { PlanFrame } from './document/PlanFrame';
import { pathDraftKey, usePlanDrafts } from './planDrafts';
import { openPlanWindow, windowPlace } from './planWindow';
import { invalidPlanMessage, PLAN_CHANGED_MESSAGE, planText } from './planText';

type LoadState =
  | { status: 'loading' }
  | { status: 'error'; message: string; outside?: boolean }
  | { status: 'ready'; text: string; writable: boolean; plan?: unknown; reason?: string };

/** What to tell the user when the server will not read the file. */
function readError(error: unknown): string {
  if (error instanceof PanRpcError) {
    if (error.code === 'FILE_NOT_FOUND') return 'This file no longer exists.';
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

interface XBriefFileProps {
  target: XbriefFileTarget;
  onClose: () => void;
  /** This file is all its window shows (PlanWindowPage): no overlay, no close button. */
  inWindow?: boolean;
}

export default function XBriefFile({ target, onClose, inWindow = false }: XBriefFileProps) {
  const { path, json } = target;
  const name = path.split(/[\\/]/).pop() || path;
  const [load, setLoad] = useState<LoadState>({ status: 'loading' });
  // Counts up when a person allowed the file, which reads it again.
  const [attempt, setAttempt] = useState(0);
  // Only the text view has an editor button; the viewer and OutsideFileNotice do not need one here.
  const editor = usePreferredEditor(load.status === 'error' ? !load.outside : load.status === 'ready' && (json === true || !load.plan));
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
        if (cancelled) return;
        const outside = error instanceof PanRpcError && error.code === 'PATH_NOT_ALLOWED';
        setLoad({ status: 'error', message: readError(error), outside });
      });
    return () => {
      cancelled = true;
    };
  }, [path, kept, attempt]);

  const save = async (doc: unknown) => {
    try {
      // A save that ended after this viewer opened moved the draft to the version it wrote.
      const expected = usePlanDrafts.getState().drafts[key]?.signature ?? mtime.current;
      // Captured before the write, so a reset that drops and re-creates the draft while this
      // save is in flight is never mistaken for the edits this save is continuing (PAN-7074).
      const startEpoch = usePlanDrafts.getState().epoch(key);
      mtime.current = (await writeFileAtPath(path, planText(doc), Number(expected))).mtimeMs;
      base.current = doc;
      // Here and not only through the viewer, which is gone when another plan opened during the save.
      const drafts = usePlanDrafts.getState();
      const saved = drafts.dropSaved(key, doc);
      // A draft started after a reset keeps its own, now-stale base and version, so a viewer
      // reopened on it shows the plan it was reset to, and its own save is refused as a conflict.
      if (!saved && drafts.epoch(key) === startEpoch) drafts.advance(key, doc, String(mtime.current));
    } catch (error) {
      if (error instanceof PanRpcError && error.code === 'WRITE_CONFLICT') throw new Error(PLAN_CHANGED_MESSAGE);
      throw error;
    }
  };

  const onDraft = (doc: unknown | null, copy?: PlanCopy) => {
    const drafts = usePlanDrafts.getState();
    const current = drafts.drafts[key];
    if (!doc) drafts.drop(key);
    else {
      const text = load.status === 'ready' ? load.text : (kept?.text ?? '');
      drafts.keep(key, {
        doc,
        base: current?.base ?? base.current ?? (load.status === 'ready' ? load.plan : undefined),
        text: current?.text ?? text,
        signature: current?.signature ?? String(mtime.current),
        copy,
      });
    }
  };
  const close = () => {
    // The viewer asked before it closed, so the edits are discarded.
    if (!json) usePlanDrafts.getState().drop(key);
    onClose();
  };

  const openWindow = (place: PlanPlace, modified: boolean) => {
    const unsaved = modified ? `Save ${name} before opening it in a new window.` : undefined;
    if (openPlanWindow({ file: path }, place, unsaved)) onClose();
  };

  // Kept edits stay reachable when the file is gone or no longer a plan. They can only be exported.
  const problem = load.status === 'error' ? load.message : load.status === 'ready' && !load.plan ? 'The file on disk is no longer a valid plan.' : null;
  if (kept && problem !== null && !json) {
    return (
      <PlanFrame overlay={!inWindow} label={`${name} xBRIEF viewer`}>
        <DocumentViewer
          initial={kept.base}
          draft={kept.doc}
          copy={kept.copy}
          filename={name}
          modeLabel={`Unsaved edits · ${name}`}
          notice={`${problem} Your unsaved edits are here. Export a copy to keep them.`}
          onDraft={onDraft}
          onClose={inWindow ? undefined : close}
        />
      </PlanFrame>
    );
  }
  if (load.status === 'ready' && load.plan && !json) {
    return (
      <PlanFrame overlay={!inWindow} label={`${name} xBRIEF viewer`}>
        <DocumentViewer
          initial={kept?.base ?? load.plan}
          draft={kept?.doc}
          copy={kept?.copy}
          filename={name}
          modeLabel={(load.writable ? 'Editing · ' : 'Read only, outside of your projects · ') + name}
          readOnly={!load.writable}
          onSave={load.writable ? save : undefined}
          place={windowPlace()}
          onOpenWindow={inWindow ? undefined : openWindow}
          onDraft={onDraft}
          onClose={inWindow ? undefined : close}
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
        editor && !(load.status === 'error' && load.outside) && (
          <button type="button" className={buttonClass} onClick={() => openInEditor(path, editor.id)}>
            Open in {editor.label}
          </button>
        )
      }
    >
      {load.status === 'loading' && <p className="text-sm text-muted-foreground">Opening…</p>}
      {load.status === 'error' && load.outside && <OutsideFileNotice path={path} onAllowed={() => setAttempt((n) => n + 1)} />}
      {load.status === 'error' && !load.outside && <p role="alert" className="text-sm text-destructive">{load.message}</p>}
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
