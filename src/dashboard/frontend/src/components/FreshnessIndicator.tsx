/**
 * FreshnessIndicator — how old the dashboard's data is (PAN-437), in the Help
 * menu of the left menu. Nothing before the first snapshot. Updates every
 * 10 seconds.
 */

import { useEffect, useState } from 'react'
import { useDashboardStore } from '../lib/store'

function formatAge(ageMs: number): string {
  const secs = Math.floor(ageMs / 1000)
  if (secs < 10) return 'just now'
  if (secs < 60) return `${secs}s ago`
  const mins = Math.floor(secs / 60)
  if (mins < 60) return `${mins}m ago`
  const hours = Math.floor(mins / 60)
  return `${hours}h ago`
}

export function FreshnessIndicator() {
  const snapshotTimestamp = useDashboardStore((s) => s.snapshotTimestamp)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 10_000)
    return () => clearInterval(id)
  }, [])

  if (!snapshotTimestamp) return null

  return (
    <span className="whitespace-nowrap text-xs text-muted-foreground" title={`Data timestamp: ${snapshotTimestamp}`}>
      Data from {formatAge(Math.max(0, now - new Date(snapshotTimestamp).getTime()))}
    </span>
  )
}
