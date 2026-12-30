import { Loader2, GitMerge, CheckCircle } from 'lucide-react';
import { useMergeIssue } from '../lib/issueMerge';
import { useDerivedIssueState } from '../lib/store';
import { useBusyText } from '../lib/useBusyText';

interface MergeButtonProps {
  issueId: string;
  variant: 'card' | 'inspector';
  onClick?: (e: React.MouseEvent) => void;
}

/**
 * The human merge click. PAN-3917: it appears exactly when the forge says the
 * PR is mergeable — approved, checks green, `mergeable` true, which is what the
 * derived `ready` state means. There is no stored merge progress to render, so
 * the button is either offered or it is not.
 */
export function MergeButton({ issueId, variant, onClick }: MergeButtonProps) {
  const { merge, pending } = useMergeIssue(issueId);
  const derived = useDerivedIssueState(issueId);
  const label = useBusyText(pending, 'Merge');

  if (derived?.state !== 'ready') return null;

  const handleClick = (e: React.MouseEvent) => {
    if (variant === 'card') {
      e.stopPropagation();
    }
    onClick?.(e);
    void merge();
  };

  if (variant === 'inspector') {
    return (
      <button
        data-testid="merge-btn"
        onClick={handleClick}
        disabled={pending}
        className="flex items-center gap-1 px-2 py-1 text-xs rounded font-medium bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
      >
        {pending ? <Loader2 className="w-3 h-3 animate-spin" /> : <CheckCircle className="w-3 h-3" />}
        {label}
      </button>
    );
  }

  // card variant
  return (
    <button
      onClick={handleClick}
      disabled={pending}
      className="flex items-center gap-1 text-xs text-primary hover:text-primary/80 transition-colors disabled:opacity-50"
      title="Merge"
    >
      {pending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <GitMerge className="w-3.5 h-3.5" />}
      {label}
    </button>
  );
}
