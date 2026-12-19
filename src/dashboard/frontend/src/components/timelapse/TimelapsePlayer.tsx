/**
 * The data-in timelapse player (PAN-6708 D24): mounts `@overdeck/timelapse`
 * on given data, themed from the dashboard tokens. TimelapseView (fetched
 * data) and the shared viewer (data from the share wire) both render it.
 *
 * - New `data` (by identity) remounts at `forkT` and plays, or plays from the
 *   start.
 * - A theme switch (Broadsheet/Ledger, light/dark) remounts on the same data
 *   and keeps the player's time, speed and play state. While `holdRemount` is true
 *   (a clip is recording) the switch waits and applies when it turns false.
 * - `colorBy` changes call setColorBy; they never remount.
 * - `onController` gets each new controller right after mount (before the
 *   player seeks or plays) and null right before it is destroyed.
 */
import { mount, type MountOptions, type TimelapseController } from '@overdeck/timelapse'
import { useEffect, useRef, useState } from 'react'

import { timelapseTheme } from './timelapseTheme'

export interface TimelapsePlayerProps {
  /** Packed or plain timelapse data; mount() validates it. */
  data: unknown
  /** Seek here and play on a new mount; otherwise play from the start. */
  forkT?: number | null
  colorBy: string
  /** Defer theme remounts while true (a clip is recording). */
  holdRemount?: boolean
  /** Called after each mount, and with null before each destroy. */
  onController?(controller: TimelapseController | null): void
  onSelectFile?: MountOptions['onSelectFile']
  onTrackClick?: MountOptions['onTrackClick']
  className?: string
}

interface Mounted {
  controller: TimelapseController
  data: unknown
  themeVersion: number
}

interface Latest {
  forkT: number | null
  colorBy: string
  onController?: TimelapsePlayerProps['onController']
  onSelectFile?: MountOptions['onSelectFile']
  onTrackClick?: MountOptions['onTrackClick']
}

export function TimelapsePlayer({ data, forkT = null, colorBy, holdRemount = false, onController, onSelectFile, onTrackClick, className }: TimelapsePlayerProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const mountedRef = useRef<Mounted | null>(null)
  const latest = useRef<Latest>({ forkT, colorBy, onController, onSelectFile, onTrackClick })
  const [themeVersion, setThemeVersion] = useState(0)

  useEffect(() => {
    latest.current = { forkT, colorBy, onController, onSelectFile, onTrackClick }
  })

  // Follow Broadsheet/Ledger and light/dark switches without a reload.
  useEffect(() => {
    const observer = new MutationObserver(() => setThemeVersion((v) => v + 1))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme', 'style'] })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    mountedRef.current?.controller.setColorBy(colorBy)
  }, [colorBy])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const previous = mountedRef.current
    const sameData = previous?.data === data
    if (previous && sameData && (previous.themeVersion === themeVersion || holdRemount)) return

    const resume = previous && sameData ? previous.controller.getPlayback() : null
    if (previous) {
      latest.current.onController?.(null)
      previous.controller.destroy()
    }
    mountedRef.current = null

    const theme = timelapseTheme()
    host.dataset.themeBackground = theme.background ?? ''
    const controller = mount(host, data as Parameters<typeof mount>[1], {
      theme,
      autoplay: false,
      wheelZoom: 'modifier',
      colorBy: latest.current.colorBy,
      onSelectFile: (path, info) => latest.current.onSelectFile?.(path, info),
      onTrackClick: (point, track) => latest.current.onTrackClick?.(point, track),
    })
    mountedRef.current = { controller, data, themeVersion }
    latest.current.onController?.(controller)

    if (resume) {
      controller.seek(resume.t)
      controller.setSpeed(resume.speed)
      if (resume.playing) controller.play()
    } else if (latest.current.forkT !== null) {
      controller.seek(latest.current.forkT)
      controller.play()
    } else {
      controller.play()
    }
  }, [data, themeVersion, holdRemount])

  useEffect(
    () => () => {
      const mounted = mountedRef.current
      if (!mounted) return
      latest.current.onController?.(null)
      mounted.controller.destroy()
      mountedRef.current = null
    },
    [],
  )

  return <div ref={hostRef} className={className} data-testid="timelapse-host" />
}

export default TimelapsePlayer
