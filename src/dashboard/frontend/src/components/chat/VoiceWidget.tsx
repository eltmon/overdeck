import { Check, Mic, MicOff, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useVoiceTranscription } from '../../hooks/useVoiceTranscription';
import type { Conversation } from '../CommandDeck/ConversationList';
import styles from '../CommandDeck/styles/command-deck.module.css';

type VoiceMode = 'edit' | 'direct';

export function VoiceWidget({
  conversation,
  onInsert,
  onSendDirect,
  onStateChange,
  autoStartToken = 0,
}: {
  /** Absent on Home, before any conversation exists (PAN-6032); only the header label uses it. */
  conversation?: Pick<Conversation, 'name'>;
  onInsert: (text: string) => void;
  onSendDirect: (text: string) => void;
  onStateChange?: (state: { isListening: boolean; error: string | null }) => void;
  autoStartToken?: number;
}) {
  const [mode, setMode] = useState<VoiceMode>('edit');
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [deviceId, setDeviceId] = useState('');
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const directModeRef = useRef(mode);
  const { start, stop, partialText, committedText, isListening, error, analyserNode, resetTranscript } = useVoiceTranscription({
    onCommitted: (text) => {
      if (directModeRef.current === 'direct') onSendDirect(text);
    },
  });
  const previewText = [committedText, partialText].filter(Boolean).join(' ');

  useEffect(() => {
    directModeRef.current = mode;
  }, [mode]);

  useEffect(() => {
    onStateChange?.({ isListening, error });
    return () => onStateChange?.({ isListening: false, error: null });
  }, [error, isListening, onStateChange]);

  useEffect(() => {
    if (autoStartToken <= 0 || isListening) return;
    void start(deviceId || undefined);
  }, [autoStartToken, deviceId, isListening, start]);

  useEffect(() => {
    void navigator.mediaDevices?.enumerateDevices?.().then((items) => {
      setDevices(items.filter((item) => item.kind === 'audioinput'));
    });
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    const analyser = analyserNode;
    if (!canvas || !analyser || !isListening) return;
    const context = canvas.getContext('2d');
    if (!context) return;
    const data = new Uint8Array(analyser.frequencyBinCount);
    let frame = 0;
    const draw = () => {
      frame = window.requestAnimationFrame(draw);
      analyser.getByteTimeDomainData(data);
      context.clearRect(0, 0, canvas.width, canvas.height);
      context.strokeStyle = 'hsl(210 100% 62%)';
      context.lineWidth = 2;
      context.beginPath();
      data.forEach((value, index) => {
        const x = (index / Math.max(1, data.length - 1)) * canvas.width;
        const y = (value / 255) * canvas.height;
        if (index === 0) context.moveTo(x, y);
        else context.lineTo(x, y);
      });
      context.stroke();
    };
    draw();
    return () => window.cancelAnimationFrame(frame);
  }, [analyserNode, isListening]);

  const stopAndApply = useCallback(() => {
    void (async () => {
      const text = (await stop()).trim();
      if (mode === 'edit' && text) onInsert(text);
      resetTranscript();
    })();
  }, [mode, onInsert, resetTranscript, stop]);

  const cancel = useCallback(() => {
    void stop(false);
    resetTranscript();
  }, [resetTranscript, stop]);

  return (
    <div className={styles.voiceWidget} data-testid="voice-widget">
      <div className={styles.voiceWidgetHeader}>
        <div>
          <div className={styles.voiceWidgetTitle}>Voice input</div>
          <div className={styles.voiceWidgetMeta}>{conversation?.name ?? 'New conversation'}</div>
        </div>
        <div className={styles.voiceModeToggle} role="group" aria-label="Voice send mode">
          <button
            type="button"
            className={mode === 'edit' ? styles.voiceModeActive : styles.voiceModeButton}
            onClick={() => setMode('edit')}
            title="Transcript fills the composer so you can review and edit before sending"
          >
            Edit
          </button>
          <button
            type="button"
            className={mode === 'direct' ? styles.voiceModeActive : styles.voiceModeButton}
            onClick={() => setMode('direct')}
            title="Each finished sentence is sent to the agent immediately"
          >
            Direct
          </button>
        </div>
      </div>

      <div className={styles.voiceWidgetControls}>
        <label className={styles.voiceFieldLabel}>
          Mic
          <select className={styles.voiceSelect} value={deviceId} onChange={(event) => setDeviceId(event.target.value)}>
            <option value="">Default microphone</option>
            {devices.map((device, index) => (
              <option key={device.deviceId} value={device.deviceId}>{device.label || `Microphone ${index + 1}`}</option>
            ))}
          </select>
        </label>
      </div>

      <canvas ref={canvasRef} className={styles.voiceWaveformCanvas} width={480} height={56} aria-label="Voice waveform" />

      <textarea
        className={styles.voiceTranscriptPreview}
        aria-label="Transcript"
        value={previewText}
        readOnly
        placeholder={error ? `Voice error: ${error}` : 'Live transcript preview will appear here…'}
      />

      <div className={styles.voiceWidgetMeta}>
        {mode === 'edit'
          ? 'Edit mode — Insert transcript drops the text into the composer so you can review it before sending.'
          : 'Direct mode — each finished sentence is sent to the agent as you speak.'}
      </div>

      <div className={styles.voiceWidgetActions}>
        <button
          type="button"
          className={isListening ? styles.voiceStopButton : styles.voiceStartButton}
          onClick={() => (isListening ? stopAndApply() : void start(deviceId || undefined))}
        >
          {isListening ? <MicOff size={14} /> : <Mic size={14} />}
          {isListening ? 'Listening' : 'Start'}
        </button>
        <button type="button" className={styles.voiceSecondaryButton} onClick={cancel}>
          <X size={14} /> Discard
        </button>
        {mode === 'edit' && (
          <button type="button" className={styles.voiceInsertButton} onClick={stopAndApply} disabled={!previewText.trim()}>
            <Check size={14} /> Insert transcript
          </button>
        )}
      </div>
    </div>
  );
}
