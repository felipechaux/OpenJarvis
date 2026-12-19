import { useCallback, useEffect, useRef } from 'react';
import { liveEncoder, livePlayback } from '../lib/liveAudio';
import { useAppStore } from '../lib/store';
import { setMainWindow } from './useMainWindow';

import type { LiveApproval, LiveMode } from '../notch/state';

const setPending = (livePending: LiveApproval | null) => useAppStore.setState({ livePending });
const setError = (liveError: string) => useAppStore.setState({ liveError });

export function useLiveSession() {
  const status = useAppStore(s => s.liveStatus);
  const setStatus = useAppStore(s => s.setLiveStatus);
  const error = useAppStore(s => s.liveError);
  const pending = useAppStore(s => s.livePending);
  const active = useRef<AbortController | null>(null);
  const socket = useRef<WebSocket | null>(null);

  const stop = useCallback(() => {
    active.current?.abort();
    active.current = null;
    socket.current = null;
    setPending(null);
    setStatus('');
  }, [setStatus]);

  useEffect(() => {
    window.addEventListener('pagehide', stop);
    return () => {
      window.removeEventListener('pagehide', stop);
      stop();
    };
  }, [stop]);

  const start = useCallback(async (mode: LiveMode, fromNotch = false) => {
    if (active.current) return;
    if (useAppStore.getState().speechState !== 'idle') {
      setError('Espera a que termine la grabación para iniciar En vivo.');
      return;
    }
    const control = new AbortController();
    active.current = control;
    const { signal } = control;
    const label = { voice: 'Solo voz', screen: 'Voz + pantalla principal', both: 'Voz + ambas pantallas' }[mode];
    setError('');
    setStatus('Conectando · ' + label);
    const fail = (message: string) => {
      if (signal.aborted) return;
      stop();
      setError(message);
    };
    try {
      // Start the audio context in the click handler to satisfy WebKit autoplay.
      const ctx = new AudioContext({ latencyHint: 'interactive' });
      const playback = livePlayback(ctx);
      signal.addEventListener('abort', () => {
        playback.interrupt();
        void ctx.close();
      });
      void ctx.resume().catch(() => fail('No pude iniciar el audio.'));
      const mic = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      });
      const release = () => mic.getTracks().forEach(t => t.stop());
      if (signal.aborted) return release();
      signal.addEventListener('abort', release);
      mic.getAudioTracks()[0].onended = () => fail('Se desconectó el micrófono.');

      // Use only the shell's own server, never a configurable remote chat URL.
      const { invoke } = await import('@tauri-apps/api/core');
      const [base, token] = await Promise.all([invoke<string>('get_api_base'), invoke<string>('live_token')]);
      if (signal.aborted) return;
      if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base)) throw new Error();
      const ws = new WebSocket(base.replace(/^http/, 'ws') + '/v1/live');
      socket.current = ws;
      ws.binaryType = 'arraybuffer';
      const timer = window.setTimeout(() => fail('Gemini Live tardó demasiado en conectar.'), 20000);
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        ws.close();
      });
      ws.onopen = () => {
        if (!signal.aborted) ws.send(JSON.stringify({ token, mode }));
      };
      ws.onclose = () => fail('Terminó la conexión en vivo. Puedes iniciar otra sesión.');
      ws.onerror = () => fail('No pude conectar con el servidor local de Jarvis.');
      ws.onmessage = ({ data }) => {
        if (signal.aborted) return;
        if (data instanceof ArrayBuffer) return playback.push(data);
        const event = JSON.parse(data);
        switch (event.type) {
          case 'ready': {
            clearTimeout(timer);
            const encode = liveEncoder(ctx.sampleRate);
            const source = ctx.createMediaStreamSource(mic);
            // WKWebView uses the same silent pull graph for wake-word capture.
            const processor = ctx.createScriptProcessor(2048, 1, 1);
            const sink = ctx.createGain();
            sink.gain.value = 0;
            processor.onaudioprocess = e => {
              if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 8192) {
                ws.send(encode(e.inputBuffer.getChannelData(0)));
              }
            };
            source.connect(processor);
            processor.connect(sink);
            sink.connect(ctx.destination);
            signal.addEventListener('abort', () => {
              processor.onaudioprocess = null;
              source.disconnect();
              processor.disconnect();
              sink.disconnect();
            });
            setStatus('En vivo · ' + label);
            break;
          }
          case 'interrupt': playback.interrupt(); break;
          case 'confirm':
            setPending(event);
            setStatus(label + ' · Confirmar acción');
            if (!fromNotch) void setMainWindow(true);
            break;
          case 'running':
            setPending(null);
            setStatus(label + ' · Controlando el Mac');
            break;
          case 'idle':
            setPending(null);
            setStatus('En vivo · ' + label);
            break;
          case 'error': fail(event.message); break;
        }
      };
    } catch (e) {
      fail(e instanceof DOMException && e.name === 'NotAllowedError'
        ? 'Autoriza el micrófono de Jarvis en los ajustes de macOS.'
        : 'No pude iniciar la sesión. Revisa el micrófono y la versión de la app.');
    }
  }, [setStatus, stop]);

  const answer = useCallback((allow: boolean, id?: string) => {
    const pending = useAppStore.getState().livePending;
    if (pending && id === pending.id && socket.current?.readyState === WebSocket.OPEN) {
      socket.current.send(JSON.stringify({ id: pending.id, allow }));
      setPending(null);
    }
  }, []);
  return { start, stop, status, pending, answer, error };
}
