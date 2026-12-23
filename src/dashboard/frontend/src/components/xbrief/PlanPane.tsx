/**
 * The Plan view of a code pane (PAN-7058): the document viewer on one file of an
 * explorer root. It saves only from "Save to file", through the explorer's write
 * door, with the signature of the text the viewer loaded, so a file that changed
 * since is never overwritten. A project root saves like the JSON editor does: the
 * edit moves to an edit workspace and the primary checkout is not written.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { draftKey, useCodeDrafts } from '../explorer/code/code-drafts';
import { recordSelfWrite } from '../explorer/code/self-write-registry';
import { codeSaveQueue, savePending } from '../explorer/code/useCodePaneSave';
import { ensureEditRoot } from '../explorer/edit/edit-workspace-switch';
import { explorerErrorCode, explorerErrorMessage, parseRootId, writeFile } from '../explorer/explorer-rpc';
import { setPaneDirty } from '../Stage/paneWindows/dirtyPanes';
import { DocumentViewer } from './document/DocumentViewer.jsx';
import { PlanFrame } from './document/PlanFrame';
import { usePlanDrafts } from './planDrafts';
import { PLAN_CHANGED_MESSAGE, planText } from './planText';

export interface PlanPaneProps {
  rootId: string;
  path: string;
  paneId: string;
  /** The parsed document and the exact text it came from. */
  plan: unknown;
  text: string;
  writable: boolean;
}

interface Loaded {
  plan: unknown;
  text: string;
  signature: string;
  /** Changes when the viewer must start over on a new document. */
  frame: number;
}

export default function PlanPane({ rootId, path, paneId, plan, text, writable }: PlanPaneProps) {
  const key = draftKey(rootId, path);
  const name = path.slice(path.lastIndexOf('/') + 1);
  const draft = usePlanDrafts((s) => s.drafts[key]);
  const code = useCodeDrafts((s) => s.drafts[key]);
  const [loaded, setLoaded] = useState<Loaded>(() =>
    draft
      ? { plan: draft.base, text: draft.text, signature: draft.signature, frame: 0 }
      : { plan, text, signature: code?.baseSignature ?? '', frame: 0 },
  );
  const [restored] = useState(draft?.doc);
  const current = useRef(loaded);
  // A layout effect, so it runs before the viewer's effects report a draft.
  useLayoutEffect(() => {
    current.current = loaded;
  }, [loaded]);

  const hasDraft = draft !== undefined;
  useEffect(() => {
    setPaneDirty(paneId, hasDraft);
    return () => setPaneDirty(paneId, false);
  }, [paneId, hasDraft]);

  // Follow the file: the same text may have a newer signature, and new text
  // replaces the viewer's document unless it holds unsaved edits.
  const codeText = code?.text;
  const signature = code?.baseSignature;
  if (signature !== undefined && codeText === text) {
    if (loaded.text === text) {
      if (loaded.signature !== signature) setLoaded({ ...loaded, signature });
    } else if (!hasDraft) {
      setLoaded({ plan, text, signature, frame: loaded.frame + 1 });
    }
  }

  const onDraft = (doc: unknown | null) => {
    const { plan: base, text, signature } = current.current;
    if (doc) usePlanDrafts.getState().keep(key, { doc, base, text, signature });
    else usePlanDrafts.getState().drop(key);
  };

  const save = async (doc: unknown) => {
    const next = planText(doc);
    await codeSaveQueue.whenIdle(key);
    const drafts = useCodeDrafts.getState();
    if (parseRootId(rootId)?.kind === 'project') {
      const { text, signature } = current.current;
      if (drafts.drafts[key]?.baseSignature !== signature) throw new Error(PLAN_CHANGED_MESSAGE);
      drafts.edited(key, next);
      try {
        // The tab moves to the edit workspace, which saves the moved draft and
        // shows the usual banner when its copy of the file differs.
        const editKey = draftKey(await ensureEditRoot(rootId), path);
        usePlanDrafts.getState().drop(key);
        savePending(editKey);
        await codeSaveQueue.whenIdle(editKey);
      } catch (error) {
        useCodeDrafts.getState().reset(key, text, signature);
        throw new Error(`Not saved: ${explorerErrorMessage(error)}`);
      }
      return;
    }
    try {
      const result = await writeFile({ rootId, path, text: next, expectedSignature: current.current.signature, allowMissing: false });
      recordSelfWrite(key, result.signature);
      setLoaded((was) => ({ ...was, plan: doc, text: next, signature: result.signature }));
      drafts.reset(key, next, result.signature);
    } catch (error) {
      throw new Error(explorerErrorCode(error) === 'DISK_CONFLICT' ? PLAN_CHANGED_MESSAGE : explorerErrorMessage(error));
    }
  };

  return (
    <PlanFrame label={`${name} xBRIEF viewer`}>
      <DocumentViewer
        key={loaded.frame}
        initial={loaded.plan}
        draft={loaded.frame === 0 ? restored : undefined}
        filename={name}
        modeLabel={(writable ? 'Editing · ' : 'Read only · ') + name}
        readOnly={!writable}
        onSave={writable ? save : undefined}
        onDraft={onDraft}
      />
    </PlanFrame>
  );
}
