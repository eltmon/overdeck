import { cn } from '../../../lib/utils';

export interface BadgeProps {
  variant: 'preset' | 'override';
  children: React.ReactNode;
  className?: string;
}

export function Badge({ variant, children, className }: BadgeProps) {
  const variantStyles = {
    preset: 'badge-bg-info text-info',
    override: 'badge-bg-warning text-warning',
  };

  return (
    <span className={cn('text-xs font-semibold px-2 py-1 rounded uppercase tracking-wider', variantStyles[variant], className)}>
      {children}
    </span>
  );
}
