/**
 * An issue's plan in the document viewer (PAN-7198). The Plan tab reads it, and the
 * full-screen viewer edits it; both show the same draft. An edit stays in the draft,
 * and the user exports it: saving to the spec is not built yet, because the
 * `plan-integrity` check compares the spec with its finished version.
 *
 * Load this with `lazy()`: it brings the viewer and the plan model.
 */
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { parse } from '../../../../../../packages/xbrief/model.mjs';
import type { WorkspacePlanFile } from '../CommandDeck/ZoneCOverviewTabs/queries';
import { Modal } from '../shared/Modal';
import { DocumentViewer, type PlanCopy, type PlanPlace } from './document/DocumentViewer.jsx';
import { PlanFrame } from './document/PlanFrame';
import { issueDraftKey, usePlanDrafts } from './planDrafts';
import { planRichText } from './planRichText';
import { invalidPlanMessage } from './planText';
import { openPlanWindow, windowPlace } from './planWindow';
import type { XBriefDocument, XBriefInspectionPolicy } from './types';

export interface IssuePlanDocumentProps {
  issueId: string;
  plan: WorkspacePlanFile;
  /** `read` fills its parent. `edit` covers the window. */
  mode: 'read' | 'edit';
  initialPage: 'plan' | 'map';
  /** Closes the full-screen viewer. */
  onClose?: () => void;
  /** This plan is all its window shows (PlanWindowPage): no overlay and no button for a window. */
  inWindow?: boolean;
}

// Edits live in this page's memory, so they cannot move to another window.
const UNSAVED = {
  read: 'Discard or export your edits before opening the plan in a new window.',
  edit: 'Export your edited copy, or choose Review edits and Reset draft, before opening it in a new window.',
};

interface Parsed {
  source: string;
  doc?: unknown;
  /** Why `source` is not a valid plan. */
  reason?: string;
}

function parsePlan(source: string): Parsed {
  try {
    return { source, doc: parse(source) };
  } catch (error) {
    return { source, reason: error instanceof Error ? error.message : String(error) };
  }
}

function policyOf(doc: unknown): XBriefInspectionPolicy {
  const { xBRIEFInfo, vBRIEFInfo } = doc as { xBRIEFInfo?: XBriefDocument['xBRIEFInfo']; vBRIEFInfo?: XBriefDocument['xBRIEFInfo'] };
  return (xBRIEFInfo ?? vBRIEFInfo)?.inspectionPolicy ?? 'auto';
}

function useInspectionPolicy(issueId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (inspectionPolicy: XBriefInspectionPolicy) => {
      const response = await fetch(`/api/workspaces/${issueId}/plan/inspection-policy`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ inspectionPolicy }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
    },
    // Waits for the new plan, so the control never falls back to the old value.
    onSuccess: () => Promise.all([
      queryClient.invalidateQueries({ queryKey: ['workspace-plan', issueId] }),
      queryClient.invalidateQueries({ queryKey: ['plan', issueId] }),
    ]),
  });
}

function InvalidPlan({ parsed }: { parsed: Parsed }) {
  return (
    <>
      <p role="alert" className="mb-3 text-sm text-warning-foreground">{invalidPlanMessage(parsed.reason ?? '')}</p>
      <pre className="overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-foreground">{parsed.source}</pre>
    </>
  );
}

export default function IssuePlanDocument({ issueId, plan, mode, initialPage, onClose, inWindow = false }: IssuePlanDocumentProps) {
  // The viewer follows a new document, so the object must stay the same while the text does.
  const [parsed, setParsed] = useState(() => parsePlan(plan.source));
  if (parsed.source !== plan.source) setParsed(parsePlan(plan.source));
  const key = issueDraftKey(issueId);
  const kept = usePlanDrafts((state) => state.drafts[key]);
  // Edits of another file, opened over the plan with Open file, are not edits of the plan.
  const draft = mode === 'read' && kept?.copy ? undefined : kept;
  const policy = useInspectionPolicy(issueId);

  if (!parsed.doc && !draft) {
    return mode === 'read' || inWindow
      ? <div className="h-full overflow-auto p-4"><InvalidPlan parsed={parsed} /></div>
      : <Modal title={`${issueId} plan`} size="xl" onClose={() => onClose?.()}><InvalidPlan parsed={parsed} /></Modal>;
  }

  const base = draft?.base ?? parsed.doc;
  const onDraft = (doc: unknown | null, copy?: PlanCopy) => {
    const drafts = usePlanDrafts.getState();
    if (!doc) drafts.drop(key);
    else drafts.keep(key, { doc, base, text: draft?.text ?? plan.source, signature: '', copy });
  };
  const openWindow = (place: PlanPlace, modified: boolean) => {
    const view = mode === 'read' ? 'live' : 'copy';
    if (openPlanWindow({ issue: issueId, view }, place, modified ? UNSAVED[mode] : undefined)) onClose?.();
  };
  const notInCheckout = plan.readFrom === 'origin'
    ? 'This plan is only on the main branch. Update the main checkout to change it.'
    : plan.readFrom === 'branch' ? 'This plan is only on the issue’s branch. Start the work to change it.' : undefined;
  const note = notInCheckout
    ?? (kept ? 'Discard or export your edits first.' : policy.isError ? 'The policy was not saved. Try again.' : undefined);

  const viewer = (
    <DocumentViewer
      initial={base}
      draft={draft?.doc}
      filename={`${issueId.toLowerCase()}.xbrief.json`}
      follow
      statuses={plan.statuses}
      criticalPath={plan.criticalPath}
      initialPage={initialPage}
      place={windowPlace()}
      onOpenWindow={inWindow ? undefined : openWindow}
      rich={planRichText}
      inspection={{
        value: policy.isPending ? policy.variables : policyOf(base),
        disabled: policy.isPending || notInCheckout !== undefined || kept !== undefined,
        note,
        onChange: policy.mutate,
      }}
      {...(mode === 'read'
        ? { readOnly: true, modeLabel: `Plan of ${issueId}` }
        : { copy: draft?.copy, keepsDraft: true, onDraft, onClose, modeLabel: 'Editing a copy · export to keep it' })}
    />
  );
  return (
    <PlanFrame overlay={mode === 'edit' && !inWindow} label={mode === 'edit' ? `${issueId} xBRIEF editor` : `${issueId} plan`}>
      {viewer}
    </PlanFrame>
  );
}
