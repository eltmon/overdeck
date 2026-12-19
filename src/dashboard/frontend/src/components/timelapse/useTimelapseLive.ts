/**
 * Live mode of a workspace timelapse (PAN-6669 D13, FR-11): while the pane
 * shows ready data, subscribe to `pan.subscribeTimelapseLive` from that
 * data's head. An `append` batch goes straight into the mounted player and
 * is remembered so a remount (theme switch) re-applies it; a `reset` batch
 * invalidates the timelapse query, and the view remounts on the new data.
 * The cursor follows each append's head, so a resubscribe after a socket
 * reconnect starts after the commits already applied. Project targets never
 * subscribe. The client never polls for commits.
 */
import { WS_METHODS, type TimelapseLiveBatch } from '@overdeck/contracts'
import type { Attributes, TimelapseController, TimelapseEvent } from '@overdeck/timelapse'
import { useQueryClient } from '@tanstack/react-query'
import type { Stream } from 'effect'
import { useEffect, useRef } from 'react'

import { getTransport, type PanRpcProtocolClient } from '../../lib/wsTransport'
import { timelapseQueryKey, type TimelapseTarget } from './useTimelapseData'

export interface LiveAppend {
  events: TimelapseEvent[]
  attributes: Attributes
}

export interface TimelapseLiveOptions {
  target: TimelapseTarget
  /** The head sha of the mounted data; null while there is none. */
  headSha: string | null
  /** The mounted player, read when a batch arrives. */
  getController(): TimelapseController | null
  /** Records an applied append so a remount can re-apply it. */
  remember(append: LiveAppend): void
}

/** True while the hook is subscribed (a workspace target with ready data). */
export function useTimelapseLive({ target, headSha, getController, remember }: TimelapseLiveOptions): boolean {
  const queryClient = useQueryClient()
  const handlers = useRef({ getController, remember })
  const workspaceId = target.kind === 'workspace' ? target.workspaceId : null

  useEffect(() => {
    handlers.current = { getController, remember }
  })

  useEffect(() => {
    if (workspaceId === null || headSha === null) return
    const liveTarget: TimelapseTarget = { kind: 'workspace', workspaceId }
    // The last head applied to the player; the transport re-runs connect on a reconnect.
    let cursor = headSha
    return getTransport().subscribe(
      (client) =>
        (client as PanRpcProtocolClient)[WS_METHODS.subscribeTimelapseLive]({ workspaceId, fromSha: cursor }) as unknown as Stream.Stream<
          TimelapseLiveBatch,
          Error
        >,
      (batch) => {
        if (batch.kind === 'reset') {
          void queryClient.invalidateQueries({ queryKey: timelapseQueryKey(liveTarget) })
          return
        }
        cursor = batch.headSha
        const append: LiveAppend = { events: [...batch.events] as TimelapseEvent[], attributes: batch.attributes as Attributes }
        handlers.current.getController()?.appendEvents(append.events, append.attributes)
        handlers.current.remember(append)
      },
    )
  }, [workspaceId, headSha, queryClient])

  return workspaceId !== null && headSha !== null
}
