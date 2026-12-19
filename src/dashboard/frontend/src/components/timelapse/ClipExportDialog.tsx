/**
 * The timelapse Video clip dialog (PAN-6708 FR-5): a date range and a speed,
 * then a recording of the player (clipRecorder.ts) saved as MP4, or WebM where
 * the browser cannot record MP4.
 *
 * - Dates are UTC days: From starts at 00:00:00 UTC, To ends at 23:59:59 UTC
 *   (capped at the end of history).
 * - While recording, the dialog shows the elapsed seconds with Stop and save
 *   and Discard, and cannot be dismissed any other way.
 * - Its state is local to TimelapseView, which keeps the live controller
 *   (PAN-6708 D9). `onRecording` reports the open recording so the view can
 *   hold theme remounts and cancel it before the player goes away (D8).
 */
import { useEffect, useState } from 'react'
import { toast } from 'sonner'

import { Modal } from '../shared/Modal'
import formStyles from '../shared/ModalForm.module.css'
import { clipFileName, recordClip, saveBlob, type ClipController, type ClipRecording } from './clipRecorder'

const DAY = 86_400
const SPEEDS = [0.5, 1, 2, 4] as const

export interface ClipExportDeps {
  recordClip: typeof recordClip
  saveBlob: typeof saveBlob
}

export interface ClipExportDialogProps {
  controller: ClipController
  /** The pane label; it names the file. */
  label: string
  /** The From date's default, in seconds. */
  defaultFromT: number
  onClose(): void
  /** The open recording, then null when it ends. */
  onRecording?(recording: ClipRecording | null): void
  deps?: Partial<ClipExportDeps>
}

function utcDay(t: number): string {
  return new Date(t * 1000).toISOString().slice(0, 10)
}

/** Seconds at 00:00:00 UTC of a `YYYY-MM-DD` value, or NaN. */
function dayStart(value: string): number {
  return Date.parse(`${value}T00:00:00Z`) / 1000
}

function speedLabel(speed: number): string {
  return `${speed}×`
}

export function ClipExportDialog({ controller, label, defaultFromT, onClose, onRecording, deps }: ClipExportDialogProps) {
  const [stats] = useState(() => controller.getPlayback())
  const startT = Math.min(stats.startT, defaultFromT)
  const firstDay = utcDay(startT)
  const lastDay = utcDay(stats.endT)
  const [from, setFrom] = useState(() => utcDay(defaultFromT))
  const [to, setTo] = useState(() => utcDay(stats.endT))
  const [speed, setSpeed] = useState(() => (SPEEDS.includes(stats.speed as (typeof SPEEDS)[number]) ? stats.speed : 1))
  const [recording, setRecording] = useState<{ handle: ClipRecording; startedAt: number } | null>(null)
  const [elapsed, setElapsed] = useState(0)

  const fromT = dayStart(from)
  const toT = Math.min(stats.endT, dayStart(to) + DAY - 1)
  // Record is a plain button, so the inputs' min/max are not enforced by the browser: check the days here
  // (inclusive, so the first and last days of history stay selectable). ISO days compare as strings.
  const outOfRange = from < firstDay || from > lastDay || to < firstDay || to > lastDay
  const invalid = !Number.isFinite(fromT) || !Number.isFinite(toT) || fromT >= toT || outOfRange

  useEffect(() => {
    if (!recording) return
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - recording.startedAt) / 1000)), 1000)
    return () => clearInterval(id)
  }, [recording])

  const record = () => {
    if (invalid) return
    const record = deps?.recordClip ?? recordClip
    const save = deps?.saveBlob ?? saveBlob
    const handle = record(controller, { fromT, toT, speed })
    setElapsed(0)
    setRecording({ handle, startedAt: Date.now() })
    onRecording?.(handle)
    handle.done.then(
      (result) => {
        onRecording?.(null)
        if (result) {
          const fileName = clipFileName(label, fromT, toT, result.mimeType)
          save(result.blob, fileName)
          toast.success(result.truncated ? `Saved the first 5 minutes as ${fileName}` : `Saved ${fileName}`)
        }
        onClose()
      },
      (error: unknown) => {
        onRecording?.(null)
        toast.error(error instanceof Error ? error.message : String(error))
        onClose()
      },
    )
  }

  return (
    <Modal
      title="Save a video clip"
      size="narrow"
      onClose={onClose}
      dismissible={!recording}
      footer={
        recording ? (
          <>
            <button type="button" className={formStyles.button} onClick={() => recording.handle.cancel()}>
              Discard
            </button>
            <button type="button" className={formStyles.primaryButton} onClick={() => recording.handle.stop()}>
              Stop and save
            </button>
          </>
        ) : (
          <>
            <button type="button" className={formStyles.button} onClick={onClose}>
              Cancel
            </button>
            <button type="button" className={formStyles.primaryButton} onClick={record} disabled={invalid}>
              Record
            </button>
          </>
        )
      }
    >
      <div className={formStyles.form}>
        <label className={formStyles.field}>
          <span className={formStyles.label}>From</span>
          <input
            type="date"
            className={formStyles.input}
            value={from}
            min={firstDay}
            max={lastDay}
            disabled={recording !== null}
            onChange={(event) => setFrom(event.target.value)}
          />
        </label>
        <label className={formStyles.field}>
          <span className={formStyles.label}>To</span>
          <input
            type="date"
            className={formStyles.input}
            value={to}
            min={firstDay}
            max={lastDay}
            disabled={recording !== null}
            onChange={(event) => setTo(event.target.value)}
          />
        </label>
        <label className={formStyles.field}>
          <span className={formStyles.label}>Speed</span>
          <select
            className={formStyles.select}
            value={String(speed)}
            disabled={recording !== null}
            onChange={(event) => setSpeed(Number(event.target.value))}
          >
            {SPEEDS.map((value) => (
              <option key={value} value={String(value)}>
                {speedLabel(value)}
              </option>
            ))}
          </select>
        </label>
        {recording ? (
          <p className={formStyles.text} role="status">
            Recording… {elapsed} s
          </p>
        ) : (
          <p className={formStyles.hint}>Keep this tab visible while recording. Clips stop after 5 minutes.</p>
        )}
      </div>
    </Modal>
  )
}
