import { Star } from 'lucide-react';

export interface ProjectStarButtonProps {
  name: string;
  starred: boolean;
  onToggle: () => void;
  testId: string;
  /** `menuitemcheckbox` inside a `role="menu"`. */
  role?: 'menuitemcheckbox';
}

/** PAN-7679: the star of one project row or tile. A sibling of the row's button, never inside it. */
export function ProjectStarButton({ name, starred, onToggle, testId, role }: ProjectStarButtonProps) {
  return (
    <button
      type="button"
      role={role}
      aria-checked={role ? starred : undefined}
      aria-pressed={role ? undefined : starred}
      aria-label={`${starred ? 'Unstar' : 'Star'} ${name}`}
      onClick={onToggle}
      data-testid={testId}
      data-project-star
      className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11 ${starred ? 'text-primary' : 'text-muted-foreground hover:text-foreground'}`}
    >
      <Star aria-hidden size={14} fill={starred ? 'currentColor' : 'none'} />
    </button>
  );
}
