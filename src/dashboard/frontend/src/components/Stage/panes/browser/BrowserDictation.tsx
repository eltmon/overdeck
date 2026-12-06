/** Voice dictation into the page's focused field (PAN-6039, WI-32). */
import { Mic, Square } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { useVoiceTranscription } from '../../../../hooks/useVoiceTranscription'
import { useBrowserChromeContext } from './browserChromeContext'
import styles from './BrowserDictation.module.css'

function useVoiceLevel(analyser: AnalyserNode | null): number {
  const [level, setLevel] = useState(0)
  useEffect(() => {
    if (!analyser) return
    const data = new Uint8Array(analyser.frequencyBinCount)
    let frame = 0
    const sample = () => {
      analyser.getByteTimeDomainData(data)
      const peak = data.reduce((highest, value) => Math.max(highest, Math.abs(value - 128)), 0)
      setLevel(Math.min(1, peak / 128))
      frame = requestAnimationFrame(sample)
    }
    frame = requestAnimationFrame(sample)
    return () => cancelAnimationFrame(frame)
  }, [analyser])
  return analyser ? level : 0
}

export function BrowserDictation() {
  const { canOperate, send, ui, actions } = useBrowserChromeContext()
  const canOperateRef = useRef(canOperate)
  useEffect(() => {
    canOperateRef.current = canOperate
  }, [canOperate])
  const voice = useVoiceTranscription({
    onCommitted: (text) => {
      if (canOperateRef.current && text) send({ type: 'text', text })
    },
  })
  const level = useVoiceLevel(voice.isListening ? voice.analyserNode : null)

  useEffect(() => {
    if (!ui.dictating) {
      if (voice.isListening) void voice.stop(false)
      return
    }
    if (!canOperate) {
      if (voice.isListening) void voice.stop(false)
      return
    }
    if (!voice.isListening && !voice.error) void voice.start()
  }, [canOperate, ui.dictating, voice.error, voice.isListening, voice.start, voice.stop])

  if (!ui.dictating) return null

  const message = !canOperate
    ? 'Take control to dictate'
    : voice.error
      ? voice.error
      : voice.partialText || (voice.isListening ? 'Listening…' : 'Starting…')
  const close = () => {
    void voice.stop(voice.isListening).finally(() => {
      voice.resetTranscript()
      actions.toggleDictation()
    })
  }

  return (
    <div className={styles.bar} role={voice.error ? 'alert' : 'status'} aria-label="Page dictation">
      <Mic size={14} aria-hidden="true" />
      <span className={styles.message}>{message}</span>
      <meter className={styles.level} aria-label="Input level" min={0} max={1} value={level} />
      <button type="button" className={styles.stop} onClick={close}>
        <Square size={10} aria-hidden="true" />
        {voice.isListening ? 'Stop' : 'Close'}
      </button>
    </div>
  )
}
