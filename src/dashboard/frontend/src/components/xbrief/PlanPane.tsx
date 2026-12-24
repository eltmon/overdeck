/**
 * The Plan view of a code pane (PAN-7058): the document viewer on one file of an
 * explorer root. It saves only from "Save to file", through the explorer's write
 * door, with the signature of the text the viewer loaded, so a file that changed
 * since is never overwritten. On a project root the save goes to an edit workspace
 * and the tab follows it; the primary checkout is not written.
 */
import { useLayoutEffect, useRef, useState } from 'react';
import { draftKey, useCodeDrafts } from '../explorer/code/code-drafts';
import { recordSelfWrite } from '../explorer/code/self-write-registry';
import { codeSaveQueue } from '../explorer/code/useCodePaneSave';
import { ensureEditRoot } from '../explorer/edit/edit-workspace-switch';
import { beginEdit, explorerErrorCode, explorerErrorMessage, parseRootId, writeFile } from '../explorer/explorer-rpc';
import { DocumentViewer, type PlanCopy, type PlanPlace } from './document/DocumentViewer.jsx';
import { PlanFrame } from './document/PlanFrame';
import { hasPlanDraft, usePlanDrafts } from './planDrafts';
import { PLAN_CHANGED_MESSAGE, planText } from './planText';
import { windowPlace } from './planWindow';

const EDIT_WORKSPACE_DIFFERS =
  'The edit workspace has a different version of this file. Export a copy to preserve your draft.';

export interface PlanPaneProps {
  rootId: string;
  path: string;
  /** The parsed document and the exact text it came from. */
  plan: unknown;
  text: string;
  writable: boolean;
  /** The file is gone, or not in this root yet: a save creates it, then calls `onCreated`. */
  onCreated?: () => void;
  /** The file's root is gone: its edits can be exported or discarded, not saved. */
  exportOnly?: boolean;
  /** Moves the tab to its own window, which opens at this place. */
  onOpenWindow?: (place: PlanPlace) => void;
}

interface Loaded {
  plan: unknown;
  text: string;
  signature: string;
  /** Changes when the viewer must start over on a new document. */
  frame: number;
}

export default function PlanPane({ rootId, path, plan, text, writable, onCreated, exportOnly = false, onOpenWindow }: PlanPaneProps) {
  const key = draftKey(rootId, path);
  const name = path.slice(path.lastIndexOf('/') + 1);
  const draft = usePlanDrafts((s) => s.drafts[key]);
  const code = useCodeDrafts((s) => s.drafts[key]);
  const [loaded, setLoaded] = useState<Loaded>(() =>
    draft
      ? { plan: draft.base, text: draft.text, signature: draft.signature, frame: 0 }
      : { plan, text, signature: code?.baseSignature ?? '', frame: 0 },
  );
  const [restored] = useState(draft);
  const [followed, setFollowed] = useState(draft?.signature);
  const current = useRef(loaded);
  // A layout effect, so it runs before the viewer's effects report a draft.
  useLayoutEffect(() => {
    current.current = loaded;
  }, [loaded]);

  const hasDraft = draft !== undefined;

  // Follow the file: the same text may have a newer signature, and new text
  // replaces the viewer's document unless it holds unsaved edits.
  const codeText = code?.text;
  const signature = code?.baseSignature;
  const draftSignature = draft?.signature;
  // A save that ended after this pane opened moved the draft to the version it wrote.
  if (draftSignature !== followed) {
    setFollowed(draftSignature);
    if (draftSignature !== undefined) setLoaded({ ...loaded, signature: draftSignature });
  } else if (signature !== undefined && codeText === text) {
    if (loaded.text === text) {
      if (loaded.signature !== signature) setLoaded({ ...loaded, signature });
    } else if (!hasDraft) {
      setLoaded({ plan, text, signature, frame: loaded.frame + 1 });
    }
  }

  const onDraft = (doc: unknown | null, copy?: PlanCopy) => {
    const { plan: base, text, signature } = current.current;
    if (doc) usePlanDrafts.getState().keep(key, { doc, base, text, signature, copy });
    else usePlanDrafts.getState().drop(key);
  };

  const save = async (doc: unknown) => {
    const next = planText(doc);
    await codeSaveQueue.whenIdle(key);
    const project = parseRootId(rootId);
    const { signature: expectedSignature } = current.current;
    // Captured before any write, so a reset that drops and re-creates the draft while
    // this save is in flight is never mistaken for the edits this save is continuing.
    const startEpoch = usePlanDrafts.getState().epoch(key);
    if (project?.kind === 'project') {
      // Write first and move the tab after, so a refused save leaves the draft in view.
      // The workspace starts from the default branch on origin, which may not have the file yet.
      let editRootId: string;
      let written: string;
      try {
        editRootId = (await beginEdit(project.key, false)).rootId;
        ({ signature: written } = await writeFile({ rootId: editRootId, path, text: next, expectedSignature, allowMissing: true }));
      } catch (error) {
        throw new Error(explorerErrorCode(error) === 'DISK_CONFLICT' ? EDIT_WORKSPACE_DIFFERS : explorerErrorMessage(error));
      }
      const drafts = usePlanDrafts.getState();
      const editKey = draftKey(editRootId, path);
      const other = hasPlanDraft(editKey);
      const saved = drafts.dropSaved(key, doc);
      try {
        await ensureEditRoot(rootId);
      } catch (error) {
        // Saved, but this tab stays on the main checkout, where the edits are still unsaved.
        if (saved && !hasPlanDraft(key)) drafts.keep(key, saved);
        throw error;
      }
      // Edits made during the save moved with the tab, unless a reset started a new, unrelated
      // lineage at the project key (then the move leaves nothing of this save's own at the project
      // key either, so `!hasPlanDraft(key)` alone cannot tell the two apart). A draft the edit
      // workspace already had did not start from this save.
      if (!other && drafts.epoch(key) === startEpoch && !hasPlanDraft(key)) drafts.rebase(editKey, written);
      return;
    }
    try {
      const result = await writeFile({ rootId, path, text: next, expectedSignature, allowMissing: onCreated !== undefined });
      recordSelfWrite(key, result.signature);
      setLoaded((was) => ({ ...was, plan: doc, text: next, signature: result.signature }));
      useCodeDrafts.getState().reset(key, next, result.signature);
      // Here and not only through the viewer, which is gone when the tab was switched during the save.
      const drafts = usePlanDrafts.getState();
      const saved = drafts.dropSaved(key, doc);
      // A draft started after a reset that happened while this save was running keeps its own,
      // now-stale version, so its own save is correctly refused as a conflict.
      if (!saved && drafts.epoch(key) === startEpoch) drafts.rebase(key, result.signature);
      onCreated?.();
    } catch (error) {
      throw new Error(explorerErrorCode(error) === 'DISK_CONFLICT' ? PLAN_CHANGED_MESSAGE : explorerErrorMessage(error));
    }
  };

  return (
    <PlanFrame label={`${name} xBRIEF viewer`}>
      <DocumentViewer
        key={loaded.frame}
        initial={loaded.plan}
        draft={loaded.frame === 0 ? restored?.doc : undefined}
        copy={loaded.frame === 0 ? restored?.copy : undefined}
        filename={name}
        modeLabel={(exportOnly ? 'Unsaved edits · ' : writable ? 'Editing · ' : 'Read only · ') + name}
        readOnly={!writable}
        onSave={writable && !exportOnly ? save : undefined}
        onDraft={onDraft}
        place={windowPlace()}
        onOpenWindow={onOpenWindow}
      />
    </PlanFrame>
  );
}
