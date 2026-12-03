import type { ReactNode } from 'react';
import {
  IssueActionGroupedBody,
  type IssueActionGroupedBodyProps,
  type IssueActionMenuItemPrimitiveProps,
  type IssueActionMenuPrimitives,
} from './IssueActionGroupedBody';

function createInlineItem(destructive: boolean) {
  return function InlineItem({
    children,
    className = '',
    disabled,
    role,
    onActivate,
    preventClose: _preventClose,
    ...props
  }: IssueActionMenuItemPrimitiveProps) {
    const colorClass = destructive
      ? 'text-destructive hover:bg-destructive/10'
      : 'text-foreground hover:bg-accent';
    const resolvedRole = role === 'menuitemcheckbox' ? 'switch' : undefined;

    return (
      <button
        {...props}
        type="button"
        role={resolvedRole}
        disabled={disabled}
        className={`flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-xs transition-colors disabled:cursor-not-allowed ${colorClass} ${className}`}
        onClick={() => onActivate?.()}
      >
        {children}
      </button>
    );
  };
}

function InlineLabel({ children }: { children: ReactNode }) {
  return (
    <div className="px-2.5 py-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
      {children}
    </div>
  );
}

function InlineSeparator() {
  return <div role="separator" className="my-1 border-t border-border" />;
}

const inlinePrimitives: IssueActionMenuPrimitives = {
  Item: createInlineItem(false),
  DestructiveItem: createInlineItem(true),
  Label: InlineLabel,
  Separator: InlineSeparator,
};

export type IssueActionInlineBodyProps = Omit<IssueActionGroupedBodyProps, 'primitives'>;

export function IssueActionInlineBody(props: IssueActionInlineBodyProps) {
  return (
    <div role="group" aria-label="Issue actions" data-testid="issue-action-inline-body" className="flex flex-col gap-0.5">
      <IssueActionGroupedBody {...props} primitives={inlinePrimitives} />
    </div>
  );
}
