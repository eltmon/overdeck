// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/web/src/components/preview/PreviewAnnotationSpeech.tsx @ 0ac6e29b50
//
// PAN-6040 (browser P4, WI-23): voice dictation for the note comment (FR-12). Structure only:
// t3code's recording-state UI (mic, waveform, elapsed time, Cancel, Finish) over Overdeck's
// own `useVoiceTranscription` (`/ws/voice`) instead of t3code's speech input, consent and
// keyboard chord, which Overdeck does not have. Finish inserts the committed text at the
// comment's cursor; Cancel discards it. The note editor stops a running recording before it
// adds the note.
import { Mic } from 'lucide-react'
import { useEffect, useState } from 'react'

import type { useVoiceTranscription } from '../../../../../hooks/useVoiceTranscription'
import styles from './NoteDictation.module.css'

export type VoiceTranscription = ReturnType<typeof useVoiceTranscription>

const BARS = 16

/** `m:ss` of a recording. */
export const formatElapsed = (seconds: number): string =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`

function useElapsedSeconds(running: boolean): number {
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    if (!running) return
    const started = Date.now()
    const timer = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000)
    return () => {
      clearInterval(timer)
      // The next recording starts from 0:00.
      setElapsed(0)
    }
  }, [running])
  return running ? elapsed : 0
}

function useLevels(analyser: AnalyserNode | null): readonly number[] {
  const [levels, setLevels] = useState<readonly number[]>(() => Array<number>(BARS).fill(0))
  useEffect(() => {
    if (!analyser) return
    const data = new Uint8Array(analyser.frequencyBinCount)
    let frame = 0
    const tick = () => {
      analyser.getByteFrequencyData(data)
      const step = Math.max(1, Math.floor(data.length / BARS))
      setLevels(Array.from({ length: BARS }, (_, index) => (data[index * step] ?? 0) / 255))
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [analyser])
  return levels
}

export interface NoteDictationProps {
  readonly voice: VoiceTranscription
  /** Inserts the finished transcript at the comment's cursor. */
  readonly onInsert: (text: string) => void
}

export function NoteDictation({ voice, onInsert }: NoteDictationProps) {
  const elapsed = useElapsedSeconds(voice.isListening)
  const levels = useLevels(voice.isListening ? voice.analyserNode : null)

  const finish = async () => {
    const text = await voice.stop()
    voice.resetTranscript()
    if (text.trim()) onInsert(text.trim())
  }
  const cancel = async () => {
    await voice.stop(false)
    voice.resetTranscript()
  }

  return (
    <div className={styles.dictation}>
      {voice.isListening ? (
        <div className={styles.recording} role="group" aria-label="Dictation">
          <span className={styles.wave} aria-hidden="true">
            {levels.map((level, index) => (
              <span key={index} className={styles.bar} style={{ height: `${Math.max(2, Math.round(level * 16))}px` }} />
            ))}
          </span>
          <span className={styles.elapsed} aria-label="Recording time">
            {formatElapsed(elapsed)}
          </span>
          {voice.partialText ? <span className={styles.partial}>{voice.partialText}</span> : null}
          <button type="button" className={styles.button} onClick={() => void cancel()}>
            Cancel
          </button>
          <button type="button" className={styles.button} onClick={() => void finish()}>
            Finish
          </button>
        </div>
      ) : (
        <button type="button" className={styles.mic} aria-label="Start dictation" title="Dictate the comment" onClick={() => void voice.start()}>
          <Mic size={14} aria-hidden="true" />
        </button>
      )}
      {voice.error ? (
        <p className={styles.error} role="alert">
          Dictation unavailable: {voice.error}
        </p>
      ) : null}
    </div>
  )
}
