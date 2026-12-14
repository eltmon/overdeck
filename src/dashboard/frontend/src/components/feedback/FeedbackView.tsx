/**
 * PAN-6522 D-20: the Work view Feedback.
 *
 * Project rules: with no project selected the view asks for one (one button
 * per enabled project); a project whose read answers `enabled: false` shows
 * the D-1 snippet; an enabled project shows its proposals. The Work search
 * box (`q`) keeps proposals whose derived title or any excerpt contains the
 * text. Open proposals come first, by item count, then most recently updated;
 * Converted and Dismissed follow, collapsed, newest first. With `issue=<ID>`
 * in the URL, the proposal converted into `<ID>` renders first, expanded and
 * marked `data-highlighted="true"`; so does a proposal converted from this
 * view, so the person sees "Created <ID>" where they pressed Create issue.
 *
 * **Add feedback** in the header opens the manual and source intake panel
 * (D-22). Data comes from react-query with no polling; every mutation
 * invalidates `['feedback', 'project', projectKey]`.
 */
import { useState } from 'react';
import { matchesWorkQuery, setWorkFilter } from '../../lib/work/workRoute';
import { AddFeedbackPanel } from './AddFeedbackPanel';
import { FEEDBACK_CONFIG_SNIPPET, useFeedbackEnabledProjects, useFeedbackProject, type FeedbackProposal } from './feedbackApi';
import { ProposalCard } from './ProposalCard';

function highlightedIssue(): string | null {
  if (typeof window === 'undefined') return null;
  return new URLSearchParams(window.location.search).get('issue');
}

function byOpenOrder(a: FeedbackProposal, b: FeedbackProposal): number {
  if (b.items.length !== a.items.length) return b.items.length - a.items.length;
  return b.updatedAt.localeCompare(a.updatedAt);
}

function byNewest(a: FeedbackProposal, b: FeedbackProposal): number {
  return b.updatedAt.localeCompare(a.updatedAt);
}

function ConfigSnippet() {
  return (
    <pre className="mt-[8px] overflow-x-auto whitespace-pre rounded-[4px] border border-border p-[8px] font-mono text-[11px] text-body-foreground">
      {FEEDBACK_CONFIG_SNIPPET}
    </pre>
  );
}

function ChooseProject() {
  const { projects } = useFeedbackEnabledProjects();
  return (
    <div data-testid="feedback-choose-project" className="p-[16px] text-[13px]">
      <p className="text-foreground">Choose a project to review its customer feedback.</p>
      <div className="mt-[8px] flex flex-wrap gap-[8px]">
        {projects.map((project) => (
          <button
            key={project.projectKey}
            type="button"
            className="rounded-[4px] border border-border px-[8px] py-[4px] text-[12px] text-primary-ink hover:underline"
            onClick={() => setWorkFilter({ project: project.projectKey })}
          >
            {project.name}
          </button>
        ))}
      </div>
    </div>
  );
}

function Section({ label, proposals, projectKey, tracker }: {
  label: string;
  proposals: FeedbackProposal[];
  projectKey: string;
  tracker: Parameters<typeof ProposalCard>[0]['tracker'];
}) {
  if (proposals.length === 0) return null;
  return (
    <details data-testid={`feedback-section-${label.toLowerCase()}`} className="mt-[12px]">
      <summary className="cursor-pointer text-[12px] text-muted-foreground">
        {label} ({proposals.length})
      </summary>
      <div className="mt-[8px] flex flex-col gap-[8px]">
        {proposals.map((proposal) => (
          <ProposalCard key={proposal.id} projectKey={projectKey} proposal={proposal} tracker={tracker} />
        ))}
      </div>
    </details>
  );
}

function ProjectFeedback({ projectKey, query }: { projectKey: string; query: string }) {
  const { data, refetch } = useFeedbackProject(projectKey);
  const [adding, setAdding] = useState(false);
  const [justConverted, setJustConverted] = useState<string | null>(null);

  if (!data) {
    return <p data-testid="feedback-loading" role="status" className="p-[16px] text-[13px] text-muted-foreground">Loading customer feedback…</p>;
  }
  if (data.status === 'denied') {
    return <p data-testid="feedback-denied" className="p-[16px] text-[13px] text-foreground">You do not have access to customer feedback for this project.</p>;
  }
  if (data.status === 'error') {
    return (
      <div data-testid="feedback-error" className="p-[16px] text-[13px]">
        <p className="text-foreground">Customer feedback could not be loaded.</p>
        <button type="button" className="mt-[6px] text-[12px] text-primary-ink hover:underline" onClick={() => void refetch()}>
          Retry
        </button>
      </div>
    );
  }
  const view = data.view;
  if (!view.enabled) {
    return (
      <div data-testid="feedback-disabled" className="p-[16px] text-[13px]">
        <p className="text-foreground">Customer feedback is off for this project. Turn it on in projects.yaml:</p>
        <ConfigSnippet />
      </div>
    );
  }
  const issue = (justConverted ?? highlightedIssue())?.toUpperCase() ?? null;
  const matching = view.proposals.filter((proposal) => matchesWorkQuery([proposal.title, ...proposal.items.map((item) => item.excerpt)], query));
  const highlighted = issue
    ? matching.find((proposal) => proposal.conversion?.state === 'created' && proposal.conversion.issue.issueId.toUpperCase() === issue) ?? null
    : null;
  const rest = matching.filter((proposal) => proposal !== highlighted);
  const open = rest.filter((proposal) => proposal.status === 'open').sort(byOpenOrder);
  const converted = rest.filter((proposal) => proposal.status === 'converted').sort(byNewest);
  const dismissed = rest.filter((proposal) => proposal.status === 'dismissed').sort(byNewest);

  return (
    <div data-testid="feedback-view" className="min-w-0 p-[16px]">
      <div className="flex flex-wrap items-baseline justify-between gap-[8px]">
        <p className="text-[12px] text-muted-foreground">
          {view.counts.open} open · {view.counts.converted} converted · {view.counts.dismissed} dismissed · {view.counts.items} items
        </p>
        <button
          type="button"
          data-testid="feedback-add-toggle"
          aria-expanded={adding}
          className="text-[12px] text-primary-ink hover:underline"
          onClick={() => setAdding((value) => !value)}
        >
          Add feedback
        </button>
      </div>
      {adding ? <AddFeedbackPanel projectKey={projectKey} sources={view.sources} /> : null}
      {view.proposals.length === 0 ? (
        <p data-testid="feedback-empty" className="mt-[12px] text-[13px] text-muted-foreground">
          No feedback yet. Add feedback by hand or import it from a configured source.
        </p>
      ) : null}
      {view.proposals.length > 0 && matching.length === 0 ? (
        <p data-testid="feedback-no-match" className="mt-[12px] text-[13px] text-muted-foreground">No proposals match the search.</p>
      ) : null}
      <div className="mt-[12px] flex flex-col gap-[8px]">
        {highlighted ? (
          <ProposalCard key={highlighted.id} projectKey={projectKey} proposal={highlighted} tracker={view.tracker} defaultExpanded highlighted />
        ) : null}
        {open.map((proposal) => (
          <ProposalCard key={proposal.id} projectKey={projectKey} proposal={proposal} tracker={view.tracker} onConverted={setJustConverted} />
        ))}
      </div>
      <Section label="Converted" proposals={converted} projectKey={projectKey} tracker={view.tracker} />
      <Section label="Dismissed" proposals={dismissed} projectKey={projectKey} tracker={view.tracker} />
    </div>
  );
}

export function FeedbackView({ project, query }: { project: string | null; query: string }) {
  if (!project) return <ChooseProject />;
  return <ProjectFeedback key={project} projectKey={project} query={query} />;
}
