/** Shimmer skeleton for the Pipeline view — matches the MetricStrip and the groups. The filter bar of Work is not part of it. */
export function PipelineSkeleton() {
  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-background">
      {/* MetricStrip — 5 tiles */}
      <div className="flex shrink-0 border-b border-border bg-background">
        {Array.from({ length: 5 }).map((_, i) => (
          <div key={i} className="min-w-0 flex-1 border-r border-border last:border-r-0 px-[18px] py-[12px] space-y-[6px]">
            <div className="h-[10px] w-[70px] max-w-full animate-pulse rounded bg-muted" />
            <div className="h-[20px] w-[40px] max-w-full animate-pulse rounded bg-muted" />
            <div className="h-[9px] w-[55px] max-w-full animate-pulse rounded bg-muted" />
          </div>
        ))}
      </div>

      {/* The five groups */}
      <div className="flex-1 overflow-auto">
        {Array.from({ length: 5 }).map((_, group) => (
          <section key={group}>
            {/* Group header */}
            <div className="flex items-center gap-[10px] border-b border-border px-[22px] py-[12px]">
              <div className="h-[8px] w-[8px] animate-pulse rounded-full bg-muted" />
              <div className="h-[14px] w-[60px] animate-pulse rounded bg-muted" />
              <div className="h-[16px] w-[24px] animate-pulse rounded-[var(--radius-sm)] bg-muted" />
            </div>

            {/* Row placeholders */}
            {Array.from({ length: 3 }).map((_, i) => (
              <div
                key={i}
                className="flex items-center gap-[10px] border-b border-border px-[22px] py-[12px]"
              >
                <div className="h-[10px] w-[10px] animate-pulse rounded bg-muted shrink-0" />
                <div className="h-[12px] flex-1 animate-pulse rounded bg-muted" />
                <div className="h-[18px] w-[90px] animate-pulse rounded bg-muted" />
                <div className="h-[10px] w-[55px] animate-pulse rounded bg-muted" />
              </div>
            ))}
          </section>
        ))}
      </div>
    </div>
  );
}
