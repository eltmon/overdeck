import { useCallback, useEffect, useRef, useState } from 'react';
import { DashboardSessionUnauthorizedError } from '../lib/dashboardSessionError';
import { ensureDashboardSession } from '../lib/wsTransport';

export type AutoPresoMode = 'staging' | 'live';
export type WarmupStatus = 'idle' | 'warming' | 'ready' | 'failed';
export type ExcalidrawElementLike = Record<string, unknown>;

export interface TranscriptTurn {
  text: string;
  timestamp: Date;
}

type AutoPresoMessage =
  | { type: 'whiteboard:snapshot'; mode?: AutoPresoMode; elements?: ExcalidrawElementLike[]; warmupStatus?: WarmupStatus }
  | { type: 'whiteboard:update'; elements: ExcalidrawElementLike[]; mode?: AutoPresoMode; warmupStatus?: WarmupStatus };

type VoiceMessage =
  | { type: 'transcript:partial'; text: string }
  | { type: 'transcript:committed'; text: string }
  | { type: 'transcript:finalized' }
  | { type: 'error'; error: string };

const MAX_SOCKET_BUFFERED_AUDIO_BYTES = 250_000;
const VOICE_STOP_TIMEOUT_MS = 6000;
const MAX_COMMITTED_TURNS = 200;
const MAX_SIGN_IN_RETRIES = 5;

function websocketUrl(path: string): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}${path}`;
}

export function useAutoPresoWebSocket() {
  const [elements, setElements] = useState<readonly ExcalidrawElementLike[]>([]);
  const [mode, setMode] = useState<AutoPresoMode>('staging');
  const [warmupStatus, setWarmupStatus] = useState<WarmupStatus>('idle');
  const [partialText, setPartialText] = useState('');
  const [committedTurns, setCommittedTurns] = useState<TranscriptTurn[]>([]);
  const [isListening, setIsListening] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [analyserNode, setAnalyserNode] = useState<AnalyserNode | null>(null);
  const whiteboardSocketRef = useRef<WebSocket | null>(null);
  const voiceSocketRef = useRef<WebSocket | null>(null);
  // Bumped on every connectWhiteboard() call, snapshotted by that call's
  // async mint continuation, so a stale continuation from a call this one
  // superseded (e.g. React StrictMode's double effect invocation in dev)
  // never opens a second socket (review advisory, PAN-1166).
  const connectGeneration = useRef(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectAttemptRef = useRef(0);
  const signInRetryRef = useRef(0);
  const shouldReconnectRef = useRef(true);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const finalizeResolverRef = useRef<(() => void) | null>(null);

  const connectWhiteboard = useCallback(() => {
    whiteboardSocketRef.current?.close();
    const generation = ++connectGeneration.current;
    // The upgrade requires the session cookie (PAN-1166 ws-auth.ts gate), so the sign-in comes first.
    // A failed sign-in is tried again up to five times (PAN-8473); a refused one never is.
    void (async () => {
      try {
        await ensureDashboardSession();
      } catch (error) {
        if (!shouldReconnectRef.current || generation !== connectGeneration.current) return;
        if (error instanceof DashboardSessionUnauthorizedError || signInRetryRef.current >= MAX_SIGN_IN_RETRIES) return;
        const delay = Math.min(1000 * 2 ** signInRetryRef.current, 10000);
        signInRetryRef.current += 1;
        reconnectTimerRef.current = window.setTimeout(connectWhiteboard, delay);
        return;
      }
      if (!shouldReconnectRef.current || generation !== connectGeneration.current) return;
      signInRetryRef.current = 0;

      const socket = new WebSocket(websocketUrl('/ws/autopreso'));
      whiteboardSocketRef.current = socket;

      socket.onopen = () => {
        reconnectAttemptRef.current = 0;
      };
      socket.onmessage = (event) => {
        const message = JSON.parse(String(event.data)) as AutoPresoMessage;
        if (message.type === 'whiteboard:snapshot' || message.type === 'whiteboard:update') {
          if (message.elements) setElements(message.elements);
          if (message.mode) setMode(message.mode);
          if (message.warmupStatus) setWarmupStatus(message.warmupStatus);
        }
      };
      socket.onclose = () => {
        if (!shouldReconnectRef.current || whiteboardSocketRef.current !== socket) return;
        const delay = Math.min(1000 * 2 ** reconnectAttemptRef.current, 10000);
        reconnectAttemptRef.current += 1;
        reconnectTimerRef.current = window.setTimeout(connectWhiteboard, delay);
      };
    })();
  }, []);

  const closeVoiceResources = useCallback((closeSocket: boolean) => {
    setIsListening(false);
    if (closeSocket) voiceSocketRef.current?.close();
    if (closeSocket) voiceSocketRef.current = null;
    processorRef.current?.disconnect();
    sourceRef.current?.disconnect();
    analyserRef.current?.disconnect();
    void audioContextRef.current?.close();
    mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    processorRef.current = null;
    sourceRef.current = null;
    analyserRef.current = null;
    audioContextRef.current = null;
    mediaStreamRef.current = null;
    setAnalyserNode(null);
  }, []);

  const stopListening = useCallback(async (finalize = true) => {
    const socket = voiceSocketRef.current;
    closeVoiceResources(false);
    if (finalize && socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'stop' }));
      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(resolve, VOICE_STOP_TIMEOUT_MS);
        finalizeResolverRef.current = () => {
          window.clearTimeout(timer);
          resolve();
        };
      });
      finalizeResolverRef.current = null;
    }
    closeVoiceResources(true);
  }, [closeVoiceResources]);

  useEffect(() => {
    shouldReconnectRef.current = true;
    connectWhiteboard();
    return () => {
      shouldReconnectRef.current = false;
      if (reconnectTimerRef.current) window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
      const socket = whiteboardSocketRef.current;
      whiteboardSocketRef.current = null;
      socket?.close();
      void stopListening(false);
    };
  }, [connectWhiteboard, stopListening]);

  const startListening = useCallback(async () => {
    if (isListening) return;
    setVoiceError(null);
    let stream: MediaStream | null = null;
    let audioContext: AudioContext | null = null;
    let source: MediaStreamAudioSourceNode | null = null;
    let analyser: AnalyserNode | null = null;
    let processor: ScriptProcessorNode | null = null;
    let socket: WebSocket | null = null;

    try {
      // Mint before prompting for the microphone, so a refused session never
      // triggers a getUserMedia permission prompt the socket can't use anyway.
      await ensureDashboardSession();
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const AudioContextCtor = window.AudioContext;
      // /ws/voice engines expect 16 kHz PCM16 mono, the same rate dictation sends.
      audioContext = new AudioContextCtor({ sampleRate: 16000 });
      source = audioContext.createMediaStreamSource(stream);
      analyser = audioContext.createAnalyser();
      processor = audioContext.createScriptProcessor(4096, 1, 1);
      // sink=autopreso: only this socket's turns feed the AutoPreso whiteboard.
      socket = new WebSocket(websocketUrl('/ws/voice?sink=autopreso'));
      socket.binaryType = 'arraybuffer';

      socket.onmessage = (event) => {
        const message = JSON.parse(String(event.data)) as VoiceMessage;
        if (message.type === 'transcript:partial') setPartialText(message.text);
        if (message.type === 'transcript:committed') {
          setPartialText('');
          setCommittedTurns((turns) => [...turns, { text: message.text, timestamp: new Date() }].slice(-MAX_COMMITTED_TURNS));
        }
        if (message.type === 'transcript:finalized') finalizeResolverRef.current?.();
        if (message.type === 'error') setVoiceError(message.error);
      };
      socket.onclose = () => {
        if (voiceSocketRef.current === socket) void stopListening(false);
      };

      processor.onaudioprocess = (event) => {
        if (socket?.readyState !== WebSocket.OPEN) return;
        if (socket.bufferedAmount > MAX_SOCKET_BUFFERED_AUDIO_BYTES) return;
        const input = event.inputBuffer.getChannelData(0);
        const pcm = new Int16Array(input.length);
        for (let i = 0; i < input.length; i += 1) {
          const sample = Math.max(-1, Math.min(1, input[i] ?? 0));
          pcm[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
        }
        socket.send(pcm.buffer);
      };

      source.connect(analyser);
      analyser.connect(processor);
      processor.connect(audioContext.destination);

      mediaStreamRef.current = stream;
      audioContextRef.current = audioContext;
      sourceRef.current = source;
      analyserRef.current = analyser;
      processorRef.current = processor;
      voiceSocketRef.current = socket;
      setAnalyserNode(analyser);
      setIsListening(true);
    } catch (error) {
      socket?.close();
      processor?.disconnect();
      source?.disconnect();
      analyser?.disconnect();
      void audioContext?.close();
      stream?.getTracks().forEach((track) => track.stop());
      setVoiceError(error instanceof Error ? error.message : 'Unable to start voice input');
    }
  }, [isListening, stopListening]);

  return {
    elements,
    mode,
    warmupStatus,
    partialText,
    committedTurns,
    isListening,
    voiceError,
    startListening,
    stopListening,
    analyserNode,
  };
}
