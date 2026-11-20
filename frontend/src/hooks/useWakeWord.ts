import { useEffect, useRef, useCallback } from 'react';
import { getBase, isTauri } from '../lib/api';
import { openWakeTap, type WakeTap } from '../lib/wakeTap';

const CHUNK_MS = 2500;
const WAKE_EVENT = 'jarvis-wake';
// Broadcast by the wake handler so any in-flight stream (greeting, normal
// chat) can abort itself before the mic opens.  Without this, the morning
// greeting keeps streamState.isStreaming=true through its slow tool calls,
// which blocks the wake handler from ever opening the mic.
const INTERRUPT_EVENT = 'jarvis-interrupt';
const NATIVE_READY_TIMEOUT_MS = 5000;
// The native JarvisWake sidecar reports "ready" but never emits a wake —
// not even for a clear "Hey Jarvis" played through the speakers — so it
// can't be trusted as the sole wake source.  Until it's fixed, always use
// the Whisper polling loop (which is what actually worked before, because
// the ready event used to be missed).  Flip back to true once it detects.
const USE_NATIVE_WAKE = false;

// When the user's last message went out.  A wake word heard in audio that
// started recording before then is the command itself ("¿cómo va el
// proyecto Open Jarvis?") — Whisper finishes that chunk a second or two
// after the send, and treating it as a new wake aborted the reply.
let lastCommandSentAt = 0;

// When the wake chunk that held the last detected wake word started
// recording.  The command recording takes its pre-roll from here (see
// lib/wakeTap.ts), so words said with or right after "Jarvis" are kept.
let lastWakeChunkStartedAt = 0;

export function getLastWakeChunkStartedAt(): number {
  return lastWakeChunkStartedAt;
}

export function markCommandSent(): void {
  lastCommandSentAt = Date.now();
}

/// Subscribe to the native macOS wake-word sidecar.  Resolves to ``null``
/// when:
///   - Tauri isn't reachable (browser preview / non-Tauri build)
///   - The sidecar emits an error before becoming ready
///   - The sidecar doesn't emit "ready" within NATIVE_READY_TIMEOUT_MS
/// In all those cases the caller falls back to the MediaRecorder +
/// Whisper polling loop below so the user never ends up with a silent,
/// non-functional wake word.
async function subscribeToNativeWake(
  onDetected: (text: string) => void,
): Promise<(() => void) | null> {
  if (!isTauri()) return null;
  try {
    const { listen } = await import('@tauri-apps/api/event');

    // The Swift sidecar emits "ready" once the audio engine + recogniser
    // are armed.  Until then (or if it fails), we can't trust it as the
    // sole wake source.  Race: wait for the first ready/error/wake event
    // up to NATIVE_READY_TIMEOUT_MS, otherwise treat it as unavailable.
    const wakeUnlisten = await listen<string>(WAKE_EVENT, (event) => {
      const text = event.payload || '';
      console.log('[WakeWord] Native detect:', text);
      onDetected(text);
    });

    let resolveReady: (ok: boolean) => void = () => {};
    const readyProm = new Promise<boolean>((r) => { resolveReady = r; });

    const readyUnlisten = await listen('jarvis-wake-ready', () => {
      console.log('[WakeWord] Native sidecar ready');
      resolveReady(true);
    });
    const errorUnlisten = await listen<string>('jarvis-wake-error', (ev) => {
      console.warn('[WakeWord] Native sidecar error:', ev.payload);
      resolveReady(false);
    });
    const timeout = setTimeout(() => resolveReady(false), NATIVE_READY_TIMEOUT_MS);

    // The sidecar usually reports ready ~1s after launch — well before this
    // hook mounts (it waits for the backend) — so the one-shot event above
    // is typically missed.  Ask Rust for the sticky state instead; missing
    // it used to drop us into the Whisper fallback on almost every launch.
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      if (await invoke<boolean>('wake_ready')) resolveReady(true);
    } catch {
      // Older shell without the command — keep waiting for the event.
    }

    const ready = await readyProm;
    clearTimeout(timeout);
    readyUnlisten();
    errorUnlisten();

    if (!ready) {
      wakeUnlisten();
      return null;
    }
    return wakeUnlisten;
  } catch (err) {
    console.warn('[WakeWord] Tauri event subscription failed:', err);
    return null;
  }
}

async function focusWindow() {
  if (!isTauri()) return;
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    const win = getCurrentWindow();
    await win.show();
    await win.unminimize();
    await win.setFocus();
  } catch {}
}

export function useWakeWord(enabled: boolean) {
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const processingRef = useRef(false);
  const activeRef = useRef(false);
  const mimeRef = useRef('audio/webm');
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tapRef = useRef<WakeTap | null>(null);

  const processChunk = useCallback(async (blob: Blob, startedAt: number) => {
    if (processingRef.current || blob.size < 1500) return;
    processingRef.current = true;
    try {
      const form = new FormData();
      form.append('file', blob, 'wake.webm');
      const res = await fetch(`${getBase()}/v1/speech/wake-word/detect`, {
        method: 'POST',
        body: form,
      });
      if (!res.ok) return;
      const data = await res.json();
      if (data.detected) {
        if (startedAt < lastCommandSentAt) {
          console.log('[WakeWord] Ignored wake inside the sent command:', data.text);
          return;
        }
        console.log('[WakeWord] Detected:', data.text);
        lastWakeChunkStartedAt = startedAt;
        await focusWindow();
        window.dispatchEvent(new CustomEvent(WAKE_EVENT, { detail: data.text }));
      }
    } catch {
      // Silent — backend may not be ready yet
    } finally {
      processingRef.current = false;
    }
  }, []);

  // Stop the current recorder, collect its final chunk, then start a fresh one.
  // Each stop→start cycle produces a self-contained WebM file with proper headers
  // that ffmpeg/Whisper can decode independently.
  const cycleRecorder = useCallback(() => {
    if (!activeRef.current || !streamRef.current) return;

    const mime = mimeRef.current;
    const recorder = new MediaRecorder(streamRef.current, { mimeType: mime });
    recorderRef.current = recorder;

    const chunks: Blob[] = [];
    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data);
    };

    const startedAt = Date.now();
    recorder.onstop = () => {
      if (chunks.length > 0 && activeRef.current) {
        processChunk(new Blob(chunks, { type: mime }), startedAt);
      }
      // Start the next cycle immediately after this one stops
      if (activeRef.current) {
        timerRef.current = setTimeout(cycleRecorder, 0);
      }
    };

    recorder.start();
    // Stop after CHUNK_MS to trigger onstop → collect chunk → restart
    timerRef.current = setTimeout(() => {
      if (recorder.state === 'recording') recorder.stop();
    }, CHUNK_MS);
  }, [processChunk]);

  const start = useCallback(async () => {
    if (streamRef.current) return;
    try {
      // Echo cancellation runs the mic through macOS voice processing, which
      // ducks all other audio for as long as the mic is open.  This mic never
      // closes, so with it on, music stayed quiet the whole time JARVIS ran.
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
      streamRef.current = stream;
      try {
        tapRef.current = openWakeTap(stream);
      } catch (err) {
        // Commands fall back to their own mic (no pre-roll).
        console.warn('[WakeWord] PCM tap unavailable', err);
      }
      mimeRef.current = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : 'audio/webm';
      activeRef.current = true;
      cycleRecorder();
      console.log('[WakeWord] Whisper fallback active');
    } catch (err) {
      console.warn('[WakeWord] Mic permission denied; wake word unavailable', err);
    }
  }, [cycleRecorder]);

  const stop = useCallback(() => {
    activeRef.current = false;
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
    if (recorderRef.current?.state === 'recording') {
      try { recorderRef.current.stop(); } catch {}
    }
    tapRef.current?.close();
    tapRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    recorderRef.current = null;
  }, []);

  useEffect(() => {
    if (!enabled) return;

    let nativeUnlisten: (() => void) | null = null;
    let cancelled = false;

    const onWake = async (text: string) => {
      await focusWindow();
      window.dispatchEvent(new CustomEvent(WAKE_EVENT, { detail: text }));
    };

    // Prefer the native macOS Swift sidecar.  If Tauri isn't available,
    // the sidecar errored out, or it didn't become ready within the
    // timeout, fall back to the cross-platform MediaRecorder + Whisper
    // polling loop so the wake word still works.
    (async () => {
      nativeUnlisten = USE_NATIVE_WAKE ? await subscribeToNativeWake(onWake) : null;
      if (cancelled) {
        nativeUnlisten?.();
        return;
      }
      if (!nativeUnlisten) {
        console.log('[WakeWord] Falling back to Whisper polling');
        start();
      }
    })();

    return () => {
      cancelled = true;
      nativeUnlisten?.();
      stop();
    };
  }, [enabled, start, stop]);
}

export { WAKE_EVENT, INTERRUPT_EVENT };
