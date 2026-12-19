import { useState, useCallback, useRef, useEffect } from 'react';
import { transcribeAudio, fetchSpeechHealth } from '../lib/api';
import { useAppStore } from '../lib/store';
import { VadGate } from '../lib/vad';
import { getWakeTap, hasWakeWord, logHeard, stripWakePrefix, wakeHasTail } from '../lib/wakeTap';

export type SpeechState = 'idle' | 'recording' | 'transcribing';

export interface StartRecordingOptions {
  /// When true, monitor mic levels and stop automatically after a brief
  /// pause once the user has started speaking.  Used by the wake-word
  /// flow so the user doesn't have to click stop after saying their
  /// command.
  autoStop?: boolean;
  /// Invoked with the transcript when ``autoStop`` triggers and
  /// transcription completes.  Not called for manual stops (the caller
  /// awaits ``stopRecording`` for those).
  onAutoResult?: (text: string) => void;
  /// Invoked when ``autoStop`` triggers but no speech is captured
  /// (silence timeout after wake), so the UI can reset cleanly.
  onAutoCancel?: () => void;
  /// Wake-triggered recordings: record from the wake mic's ring buffer
  /// starting at this time (epoch ms; the start of the wake chunk), so the
  /// command isn't clipped while the wake word is being confirmed.  The
  /// wake word itself is then cut from the transcript.
  preRollSince?: number;
  /// What the wake detector heard ("jarvis, enciende la luz").  When it
  /// already has a command after the wake word, a recording that hears
  /// nothing more is still transcribed instead of discarded.
  wakeText?: string;
}

/// One recording in progress, whatever the source.
interface Capture {
  stream: MediaStream;
  /// The stream is the wake mic's; never stop its tracks.
  shared: boolean;
  filename: string;
  /// Transcript post-processing (wake-word strip for pre-rolled audio).
  clean: (text: string) => string;
  /// Audio starts at the wake chunk, so a transcript without the wake word
  /// means the wake was false (see wakeTap.hasWakeWord).
  requireWake?: boolean;
  finish(): Promise<Blob>;
  discard(): void;
}

function mediaRecorderCapture(stream: MediaStream): Capture {
  const recorder = new MediaRecorder(stream);
  const chunks: Blob[] = [];
  recorder.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };
  recorder.start();
  return {
    stream,
    shared: false,
    filename: 'recording.webm',
    clean: (t) => t,
    finish: () => new Promise<Blob>((resolve) => {
      const done = () => resolve(new Blob(chunks, { type: recorder.mimeType || 'audio/webm' }));
      if (recorder.state === 'recording') {
        recorder.onstop = done;
        recorder.stop();
      } else {
        done();
      }
    }),
    discard: () => {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      if (recorder.state === 'recording') {
        try { recorder.stop(); } catch {}
      }
      chunks.length = 0;
    },
  };
}

// Hands-free recordings stop via VadGate (lib/vad.ts): thresholds relative
// to the background so music doesn't hold the mic open, and a recording
// with no speech is discarded instead of transcribed.
// Log every Nth tick so the console doesn't flood but we can still see VAD
// progress (RMS, speechStarted, elapsed) when debugging "the mic opened
// but never closed" bugs in WKWebView.
const VAD_LOG_EVERY_N_TICKS = 12;
// RMS that maps to a full-scale mic level (normal voice ≈ 0.05-0.15).
const METER_FULL_SCALE_RMS = 0.18;

/// Publish a smoothed 0..1 mic level to the store while recording so
/// presence visuals can follow the user's voice.  Independent of the VAD
/// so it also runs for manual (click-to-talk) recordings.
function startMicMeter(stream: MediaStream): () => void {
  const setMicLevel = useAppStore.getState().setMicLevel;
  const ctx = new AudioContext();
  ctx.resume().catch(() => {});
  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  source.connect(analyser);
  const buffer = new Uint8Array(analyser.fftSize);
  let level = 0;
  let raf = 0;
  const loop = () => {
    analyser.getByteTimeDomainData(buffer);
    let sumSquares = 0;
    for (let i = 0; i < buffer.length; i++) {
      const sample = (buffer[i] - 128) / 128;
      sumSquares += sample * sample;
    }
    const target = Math.min(Math.sqrt(sumSquares / buffer.length) / METER_FULL_SCALE_RMS, 1);
    // Fast attack, slow release so the visual doesn't flicker between words.
    level += (target - level) * (target > level ? 0.5 : 0.12);
    setMicLevel(level);
    raf = requestAnimationFrame(loop);
  };
  raf = requestAnimationFrame(loop);
  return () => {
    cancelAnimationFrame(raf);
    try { source.disconnect(); } catch {}
    ctx.close().catch(() => {});
    setMicLevel(0);
  };
}

export function useSpeech() {
  const [state, setState] = useState<SpeechState>('idle');
  const [error, setError] = useState<string | null>(null);
  const [available, setAvailable] = useState(false);
  const captureRef = useRef<Capture | null>(null);
  const vadCleanupRef = useRef<(() => void) | null>(null);
  const meterCleanupRef = useRef<(() => void) | null>(null);

  const stopMeter = useCallback(() => {
    meterCleanupRef.current?.();
    meterCleanupRef.current = null;
  }, []);

  // Mirror capture state into the store for presence visuals.
  useEffect(() => {
    useAppStore.getState().setSpeechState(state);
  }, [state]);

  useEffect(() => stopMeter, [stopMeter]);

  // Check if speech backend is available on mount
  useEffect(() => {
    fetchSpeechHealth()
      .then((health) => setAvailable(health.available))
      .catch(() => setAvailable(false));
  }, []);

  const releaseCapture = useCallback((capture: Capture) => {
    if (!capture.shared) capture.stream.getTracks().forEach((track) => track.stop());
    if (captureRef.current === capture) captureRef.current = null;
  }, []);

  /// Stop capture and throw the audio away — no transcription.  Used when
  /// a wake-triggered recording heard no speech (music, a false wake):
  /// Whisper would otherwise turn the song or the silence into a command.
  const discardRecording = useCallback(() => {
    const capture = captureRef.current;
    stopMeter();
    if (capture) {
      capture.discard();
      releaseCapture(capture);
    }
    setState('idle');
  }, [stopMeter, releaseCapture]);

  const finalizeRecording = useCallback(async (): Promise<string> => {
    const capture = captureRef.current;
    if (!capture) throw new Error('Not recording');

    const blob = await capture.finish();
    stopMeter();
    setState('transcribing');
    releaseCapture(capture);

    const transcribeStart = Date.now();
    logHeard('cmd-send', { bytes: blob.size, type: blob.type || '-', shared: capture.shared });
    console.log('[useSpeech] transcribe start', {
      blobBytes: blob.size,
      mimeType: blob.type,
      shared: capture.shared,
    });

    try {
      // Force the configured language so Whisper doesn't mis-detect and
      // return the wrong-language transcript; 'auto' keeps detection on.
      const lang = useAppStore.getState().settings.language;
      const result = await transcribeAudio(
        blob,
        capture.filename,
        lang === 'auto' ? undefined : lang,
      );
      const raw = result.text || '';
      if (capture.requireWake && raw.trim() && !hasWakeWord(raw)) {
        // A false wake (music): the wake chunk is in this audio, yet the
        // transcript has no "Jarvis" — don't send the song as a command.
        logHeard('cmd-nowake', {}, raw.slice(0, 120));
        setState('idle');
        return '';
      }
      const text = capture.clean(raw);
      console.log('[useSpeech] transcribe done', {
        ms: Date.now() - transcribeStart,
        raw: result.text,
        text,
      });
      setState('idle');
      return text;
    } catch (err) {
      console.warn('[useSpeech] transcribe failed', {
        ms: Date.now() - transcribeStart,
        err,
      });
      setState('idle');
      logHeard('cmd-fail', { err: String(err).slice(0, 80) });
      const msg = err instanceof Error ? err.message : 'Transcription failed';
      setError(msg);
      throw err;
    }
  }, [stopMeter, releaseCapture]);

  const startRecording = useCallback(async (options: StartRecordingOptions = {}): Promise<void> => {
    setError(null);

    if (!navigator.mediaDevices?.getUserMedia) {
      setError('Microphone not supported in this browser');
      return;
    }

    try {
      // Hands-free commands record from the wake mic, which is already
      // open and buffering, instead of opening a second mic (see
      // lib/wakeTap.ts for why that clipped the start of every command).
      // A tap that hasn't received audio lately is dead (suspended
      // AudioContext, stopped track): fall back to a mic of our own.
      const candidate = options.autoStop ? getWakeTap() : null;
      const tapSilentMs = candidate ? candidate.silentForMs() : -1;
      const tap = candidate && tapSilentMs < 1000 ? candidate : null;
      if (options.autoStop) {
        logHeard('cmd-start', {
          source: tap ? 'tap' : 'mic',
          tap: candidate ? 'yes' : 'no',
          tapSilentMs: Number.isFinite(tapSilentMs) ? tapSilentMs : 'never',
          tapCtx: candidate ? candidate.ctxState : '-',
          preRollMs: options.preRollSince ? Date.now() - options.preRollSince : 0,
        }, options.wakeText || '');
      }
      const preRolled = !!tap && options.preRollSince !== undefined;
      let capture: Capture;
      if (tap) {
        const tapCapture = tap.capture(options.preRollSince);
        capture = {
          stream: tap.stream,
          shared: true,
          filename: 'command.wav',
          clean: preRolled ? stripWakePrefix : (t) => t,
          requireWake: preRolled,
          finish: async () => tapCapture.finish(),
          discard: () => tapCapture.discard(),
        };
      } else {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        capture = mediaRecorderCapture(stream);
      }
      const stream = capture.stream;
      captureRef.current = capture;
      setState('recording');
      stopMeter();
      meterCleanupRef.current = startMicMeter(stream);

      if (options.autoStop) {
        // Voice Activity Detection: stop automatically after the user
        // pauses post-speech, or after a no-speech timeout.  This is the
        // hands-free path used when a wake word triggered recording.
        const audioCtx = new AudioContext();
        // WebKit (and therefore Tauri's WKWebView) starts AudioContext in
        // "suspended" state when there's no user gesture — and a wake-word
        // event is NOT a gesture from the browser's POV.  Without resume()
        // the analyser returns 128 for every sample (silence), RMS stays
        // at 0, speechStarted never flips true, and the mic stays open
        // forever.  resume() unblocks the audio graph.
        audioCtx.resume().catch((err) => {
          console.warn('[useSpeech] AudioContext.resume() failed:', err);
        });
        const source = audioCtx.createMediaStreamSource(stream);
        const analyser = audioCtx.createAnalyser();
        analyser.fftSize = 1024;
        source.connect(analyser);
        // Float, not byte samples: the 8-bit read is ±1 step (0.008) for a
        // quiet voice, so on the wake mic (no auto gain, voice ≈ 0.01-0.03)
        // the floor and the speech read the same and speech never started.
        const buffer = new Float32Array(analyser.fftSize);

        // The command was already said with the wake word: whatever the
        // mic hears next, the pre-roll has it, so don't wait the full
        // no-speech timeout and don't throw the audio away on "cancel".
        const commandInPreRoll = preRolled && wakeHasTail(options.wakeText || '');
        const recordingStart = Date.now();
        // The wake mic runs without auto gain (it would pump music), so a
        // normal voice reads 3-5× lower than on a mic of our own; the
        // floor-relative thresholds still keep music and room noise out.
        const gate = new VadGate({
          // Measured on the wake mic (heard.log, 2026-11-19): room floor
          // ≈ 0.0006, a spoken command peaks at only 0.008-0.011.  Same
          // levels as felbot's raw mic: 0.004 minimum, ≥ 4× the floor.
          ...(tap ? { speechRms: 0.004, silenceRms: 0.002, speechOverFloor: 4, silenceOverFloor: 2.5, speechOnsetTicks: 2 } : {}),
          ...(commandInPreRoll ? { noSpeechTimeoutMs: 1440 } : {}),
        });
        let stopped = false;
        let tickCount = 0;
        console.log('[useSpeech] autoStop VAD armed', {
          source: tap ? 'wake-tap' : 'own-mic',
          preRollMs: preRolled ? Date.now() - (options.preRollSince as number) : 0,
          commandInPreRoll,
          ctxState: audioCtx.state,
          sampleRate: audioCtx.sampleRate,
          tracks: stream.getAudioTracks().map((t) => ({
            label: t.label,
            enabled: t.enabled,
            muted: t.muted,
            readyState: t.readyState,
          })),
        });

        const triggerStop = async (cancelled: boolean) => {
          if (stopped) return;
          stopped = true;
          console.log('[useSpeech] VAD triggerStop', {
            cancelled,
            elapsedMs: Date.now() - recordingStart,
            speechStarted: gate.speechStarted,
            speechMs: gate.speechMs,
            maxRmsSeen: Number(gate.maxRms.toFixed(4)),
            floor: Number(gate.floor.toFixed(4)),
          });
          cleanup();
          logHeard('cmd-stop', {
            cancelled,
            elapsedMs: Date.now() - recordingStart,
            speech: gate.speechStarted,
            maxRms: gate.maxRms.toFixed(4),
            floor: gate.floor.toFixed(4),
            speechT: gate.speechThreshold.toFixed(4),
            ctx: audioCtx.state,
          });
          if (cancelled && !commandInPreRoll) {
            discardRecording();
            options.onAutoCancel?.();
            return;
          }
          try {
            const text = await finalizeRecording();
            if (!text.trim()) {
              options.onAutoCancel?.();
            } else {
              options.onAutoResult?.(text);
            }
          } catch (err) {
            console.warn('[useSpeech] finalizeRecording failed', err);
            options.onAutoCancel?.();
          }
        };

        const tick = window.setInterval(() => {
          if (stopped) return;
          analyser.getFloatTimeDomainData(buffer);
          let sumSquares = 0;
          for (let i = 0; i < buffer.length; i++) {
            sumSquares += buffer[i] * buffer[i];
          }
          const rms = Math.sqrt(sumSquares / buffer.length);
          const elapsed = Date.now() - recordingStart;
          const verdict = gate.push(rms, elapsed);

          tickCount += 1;
          if (tickCount % VAD_LOG_EVERY_N_TICKS === 0) {
            console.log('[useSpeech] VAD tick', {
              elapsedMs: elapsed,
              rms: Number(rms.toFixed(4)),
              floor: Number(gate.floor.toFixed(4)),
              speechThreshold: Number(gate.speechThreshold.toFixed(4)),
              speechStarted: gate.speechStarted,
              silenceMs: gate.silenceMs(elapsed),
              ctxState: audioCtx.state,
            });
          }

          if (verdict !== 'listening') triggerStop(verdict === 'cancel');
        }, gate.t.tickMs);

        // Watchdog: even if the tick interval breaks (clearInterval racing,
        // tab throttled, etc.) we guarantee the recording can't outlive
        // the max recording time + 1s.  Without this the "animation never
        // ends" bug is impossible to recover from short of a page reload.
        const watchdog = window.setTimeout(() => {
          if (stopped) return;
          console.warn('[useSpeech] watchdog forcing stop after max recording');
          triggerStop(!gate.speechStarted);
        }, gate.t.maxRecordingMs + 1000);

        const cleanup = () => {
          clearInterval(tick);
          clearTimeout(watchdog);
          try { source.disconnect(); } catch {}
          audioCtx.close().catch(() => {});
        };

        vadCleanupRef.current = cleanup;
      }
    } catch (err) {
      console.warn('[useSpeech] startRecording failed', err);
      logHeard('cmd-fail', { at: 'start', err: String(err).slice(0, 80) });
      stopMeter();
      setError('Microphone access denied');
      setState('idle');
    }
  }, [finalizeRecording, discardRecording, stopMeter]);

  const stopRecording = useCallback(async (): Promise<string> => {
    // If VAD was running, cancel it — we're stopping manually.
    vadCleanupRef.current?.();
    vadCleanupRef.current = null;
    return finalizeRecording();
  }, [finalizeRecording]);

  return {
    state,
    error,
    available,
    startRecording,
    stopRecording,
    isRecording: state === 'recording',
    isTranscribing: state === 'transcribing',
  };
}
