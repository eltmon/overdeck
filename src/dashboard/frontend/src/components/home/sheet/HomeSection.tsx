/**
 * PAN-6033 — one Home section: an h2 with a count, an optional subtitle and
 * right-aligned link, then a bordered list of rows (or, with `bare`, the
 * children as they are). `scroll-mt-16` clears the 48 px top bar when a
 * status-line count scrolls here.
 */
import type { ReactNode } from 'react';
import { cn } from '../../../lib/utils';

export interface HomeSectionLink {
  label: string;
  onClick: () => void;
}

export function HomeSection({
  id,
  title,
  count,
  subtitle,
  link,
  bare = false,
  className,
  children,
}: {
  id?: string;
  title: string;
  count?: ReactNode;
  subtitle?: ReactNode;
  link?: HomeSectionLink;
  bare?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <section id={id} aria-label={title} className={cn('mt-10 scroll-mt-16', className)}>
      <div className="flex flex-wrap items-baseline gap-x-2">
        <h2 className="text-[15px] font-semibold tracking-[-0.005em] text-foreground">{title}</h2>
        {count !== undefined && count !== null && count !== '' && (
          <span className="text-xs tabular-nums text-muted-foreground">{count}</span>
        )}
        {link && (
          <button type="button" onClick={link.onClick} className="ml-auto text-xs font-medium text-primary-ink hover:underline hover:underline-offset-[3px]">
            {link.label}
          </button>
        )}
      </div>
      {subtitle && <p className="mt-0.5 text-[12.5px] text-muted-foreground">{subtitle}</p>}
      {bare ? (
        <div className="mt-3">{children}</div>
      ) : (
        <div className="mt-3 divide-y divide-border overflow-hidden rounded-[10px] border border-border bg-card shadow-card">{children}</div>
      )}
    </section>
  );
}
