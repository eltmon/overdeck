import type { ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'

/** The quiet text button at the right end of an Explore row. */
export const EXPLORE_ACTION =
  'inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground'

/** PAN-6898: the project's wikis, architecture maps and timelapse in one card beside Browser. */
export function ExploreSection({ children }: { children: ReactNode }) {
  return (
    <section aria-label="Explore" className="flex flex-col gap-2.5">
      <h3 className="flex min-h-[26px] items-center text-[14px] font-semibold text-foreground">Explore</h3>
      <div className="overflow-hidden rounded-[10px] border border-border bg-card">{children}</div>
    </section>
  )
}

export function ExploreRow({ icon: Icon, name, caption, title, children, ...rest }: {
  icon: LucideIcon
  name: string
  caption?: string
  title?: string
  children?: ReactNode
  'data-testid'?: string
}) {
  return (
    <div
      {...rest}
      title={title}
      className="flex min-h-[37px] min-w-0 items-center gap-[9px] border-b border-border px-3.5 py-[5px] last:border-b-0"
    >
      <Icon size={14} aria-hidden className="shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate text-[13px] text-foreground">{name}</span>
      {caption && <span className="min-w-0 truncate text-[12px] text-muted-foreground">{caption}</span>}
      <span className="flex-1" />
      {children}
    </div>
  )
}
