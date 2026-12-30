/** What a menu gives the groups of the Actions menu to render their items with: a popover or a right-click menu. */
import type { AriaRole, ComponentType, ReactNode } from 'react';

export type IssueActionMenuItemPrimitiveProps = {
  children: ReactNode;
  className?: string;
  disabled?: boolean;
  title?: string;
  role?: AriaRole;
  'aria-describedby'?: string;
  'aria-expanded'?: boolean;
  'aria-controls'?: string;
  'aria-checked'?: boolean | 'mixed';
  'data-testid'?: string;
  onActivate?: () => void;
  preventClose?: boolean;
};

export type IssueActionMenuPrimitives = {
  Item: ComponentType<IssueActionMenuItemPrimitiveProps>;
  DestructiveItem: ComponentType<IssueActionMenuItemPrimitiveProps>;
  Label: ComponentType<{ children: ReactNode }>;
  Separator: ComponentType;
};
