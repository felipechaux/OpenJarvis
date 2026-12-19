import { useCallback, useRef, useState, useEffect } from 'react';
import { cleanForSpeech, resolveVoice, speechWindow } from '../lib/spokenReply';
import { getBase } from '../lib/api';
import { useAppStore } from '../lib/store';

export interface AudioAnalyzerData {
  frequencyData: Uint8Array | number[] | null;
  averageLevel: number;
  bassLevel: number;
  trebleLevel: number;
}

interface Clip {
  text: string;
  voice: string;
  audio?: Promise<AudioBuffer | null>;
}

// Keep the voice close and clear without metallic delay or synthetic room tails.
interface VoiceFxChain {
  ctx: AudioContext;
  input: AudioNode;
  output: AudioNode;
}

function buildVoiceFx(ctx: AudioContext): VoiceFxChain {
  const peq = (type: BiquadFilterType, freq: number, gain = 0, q = 0.9) => {
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    f.gain.value = gain;
    f.Q.value = q;
    return f;
  };

  // Tone shaping
  const highpass = peq('highpass', 80, 0, 0.707);
  const warmth = peq('peaking', 200, 1.5, 0.9);
  const mud = peq('peaking', 380, -2, 1.1);
  const presence = peq('peaking', 3000, 1, 1.0);
  const air = peq('highshelf', 9000, 0.75);

  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -20;
  comp.knee.value = 12;
  comp.ratio.value = 1.8;
  comp.attack.value = 0.012;
  comp.release.value = 0.18;

  highpass.connect(warmth);
  warmth.connect(mud);
  mud.connect(presence);
  presence.connect(air);
  air.connect(comp);

  // Safety limiter so the boosts never clip.
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -2;
  limiter.knee.value = 0;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.002;
  limiter.release.value = 0.1;
  comp.connect(limiter);

  return { ctx, input: highpass, output: limiter };
}

// ── Self-echo guard ──────────────────────────────────────────────────
// The wake-word recognisers listen through the same room the speakers play
// into, so JARVIS saying its own name ("J.A.R.V.I.S. a su servicio") can
// wake itself and cut off the greeting while the user is silent.  Remember
// what was spoken recently so the wake handler can ignore that echo.
// No leading \b: "openjarvis" (session announcements) must match too.
const SELF_NAME = /(j\.?\s?a\.?\s?r\.?\s?v\.?\s?i\.?\s?s|jarvis)\b/i;
// Any wake heard in audio recorded while JARVIS spoke (or just after: room
// reverb, the speaker tail) is ignored, whatever was said.  The wake models
// turn JARVIS's own voice into "oye jarvis." even when the text has no
// name in it (live test 2026-11-24).  A notch tap still interrupts.
const SPEECH_TAIL_MS = 800;
// Recognisers report a word up to ~2s after it's heard; keep a margin.
const ECHO_WINDOW_MS = 3500;
const recentSpeech: { text: string; startedAt: number; endedAt: number }[] = [];

function trackSpeech(text: string): () => void {
  const entry = { text, startedAt: Date.now(), endedAt: Infinity };
  recentSpeech.push(entry);
  return () => { entry.endedAt = Date.now(); };
}

/// True when a wake event right now is most likely the speakers, not the
/// user: JARVIS said its own name within the echo window, or it was
/// speaking at any point of the wake audio (recorded from ``audioSince``,
/// the wake chunk's start; defaults to now).
export function isLikelySelfEcho(audioSince: number = Date.now()): boolean {
  const now = Date.now();
  while (recentSpeech.length && now - recentSpeech[0].endedAt > ECHO_WINDOW_MS) {
    recentSpeech.shift();
  }
  return recentSpeech.some((s) =>
    SELF_NAME.test(s.text)
    || (s.startedAt <= now && s.endedAt + SPEECH_TAIL_MS >= audioSince));
}

export function useTTS() {
  const [speaking, setSpeaking] = useState(false);
  const [audioData, setAudioData] = useState<AudioAnalyzerData>({
    frequencyData: null,
    averageLevel: 0,
    bassLevel: 0,
    trebleLevel: 0,
  });
  const sourceRef = useRef<AudioBufferSourceNode | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const analyzerRef = useRef<AnalyserNode | null>(null);
  const animationFrameRef = useRef<number | null>(null);
  const dataArrayRef = useRef<Uint8Array | null>(null);
  // Persistent per-AudioContext output stage: [voice FX] → analyser → speakers.
  // The analyser sits AFTER the FX so the reactor animation reacts to exactly
  // what the user hears.
  const outAnalyserRef = useRef<AnalyserNode | null>(null);
  const fxRef = useRef<VoiceFxChain | null>(null);

  // Short, repeated confirmations can play immediately. Keep decoded
  // clips in this window only, bounded by both count and duration.
  const cacheRef = useRef(new Map<string, AudioBuffer>());
  const queueRef = useRef<Clip[]>([]);
  const playbackRef = useRef<AbortController | null>(null);

  const analyzeAudio = useCallback(() => {
    // Keep the loop alive while speaking even before the first clip has
    // decoded (speaking flips true as soon as the fetch starts).  Bailing out
    // here used to kill the loop for the whole reply, so every visual that
    // rides the voice (reactor waveform, HUD meters) stayed flat.
    if (speaking) {
      animationFrameRef.current = requestAnimationFrame(analyzeAudio);
    }
    const analyzer = analyzerRef.current;
    if (!analyzer || !dataArrayRef.current) return;

    analyzer.getByteFrequencyData(dataArrayRef.current);

    const sum = dataArrayRef.current.reduce((a, b) => a + b, 0);
    const average = sum / dataArrayRef.current.length / 255;

    const bassEnd = Math.floor(dataArrayRef.current.length * 0.3);
    const bassSum = dataArrayRef.current.slice(0, bassEnd).reduce((a, b) => a + b, 0);
    const bass = bassSum / bassEnd / 255;

    const trebleStart = Math.floor(dataArrayRef.current.length * 0.6);
    const trebleSum = dataArrayRef.current.slice(trebleStart).reduce((a, b) => a + b, 0);
    const treble = trebleSum / (dataArrayRef.current.length - trebleStart) / 255;

    setAudioData({
      frequencyData: dataArrayRef.current,
      averageLevel: Math.min(average * 2.5, 1),
      bassLevel: Math.min(bass * 3, 1),
      trebleLevel: Math.min(treble * 2, 1),
    });
  }, [speaking]);

  useEffect(() => {
    if (speaking) {
      analyzeAudio();
    } else {
      if (animationFrameRef.current) cancelAnimationFrame(animationFrameRef.current);
      setAudioData({ frequencyData: null, averageLevel: 0, bassLevel: 0, trebleLevel: 0 });
    }
    return () => {
      if (animationFrameRef.current) cancelAnimationFrame(animationFrameRef.current);
    };
  }, [speaking, analyzeAudio]);

  const fetchAudio = useCallback(async ({ text, voice }: Clip, signal: AbortSignal) => {
    try {
      const base = getBase();
      const key = JSON.stringify([base, voice, text]);
      const cache = cacheRef.current;
      const cached = cache.get(key);
      if (cached) return cached;
      const res = await fetch(`${base}/v1/speech/synthesize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({ text, voice_id: voice, conversational: true }),
      });
      if (!res.ok) {
        console.warn('[TTS] synthesize failed:', res.status);
        return null;
      }
      const bytes = await res.arrayBuffer();
      if (signal.aborted) return null;
      if (!ctxRef.current || ctxRef.current.state === 'closed') {
        ctxRef.current = new AudioContext();
      }
      const audio = await ctxRef.current.decodeAudioData(bytes);
      if (!signal.aborted && text.length <= 64 && audio.duration <= 4) {
        if (cache.size >= 16) cache.delete(cache.keys().next().value!);
        cache.set(key, audio);
      }
      return audio;
    } catch (e) {
      if (!signal.aborted) console.warn('[TTS] fetch error:', e);
      return null;
    }
  }, []);

  // Play a pre-fetched audio buffer and return a Promise that resolves when done
  const playBuffer = useCallback(async (audioBuf: AudioBuffer, signal: AbortSignal, question: boolean): Promise<void> => {
    const ctx = ctxRef.current!;
    if (ctx.state === 'suspended') await ctx.resume();
    if (signal.aborted) return;
    const source = ctx.createBufferSource();
    source.buffer = audioBuf;

    // (Re)build the output stage when the context changed.
    if (!outAnalyserRef.current || outAnalyserRef.current.context !== ctx) {
      const out = ctx.createAnalyser();
      out.fftSize = 64;
      out.smoothingTimeConstant = 0.8;
      out.connect(ctx.destination);
      outAnalyserRef.current = out;
      fxRef.current = null;
    }
    const analyzer = outAnalyserRef.current;
    analyzerRef.current = analyzer;
    dataArrayRef.current = new Uint8Array(analyzer.frequencyBinCount);

    // Voice FX is read per sentence so toggling it in Settings applies to
    // the very next sentence without reloading.
    if (useAppStore.getState().settings.voiceFx) {
      if (!fxRef.current || fxRef.current.ctx !== ctx) {
        fxRef.current = buildVoiceFx(ctx);
        fxRef.current.output.connect(analyzer);
      }
      source.connect(fxRef.current.input);
    } else {
      source.connect(analyzer);
    }
    sourceRef.current = source;

    return new Promise<void>((resolve) => {
      source.onended = () => {
        // The output analyser is persistent, so keep reading it between
        // sentences — levels fall to silence instead of freezing.
        if (sourceRef.current === source) sourceRef.current = null;
        resolve();
      };
      const { offset, duration } = speechWindow(audioBuf, question);
      source.start(0, offset, duration);
    });
  }, []);

  // Start the next request even if its text arrives during playback.
  // Keep at most one clip ahead, and never play a stale response after stop().
  const enqueue = useCallback(async (text: string, voiceId?: string) => {
    if (!text) return;
    const voice = voiceId ?? resolveVoice(text, useAppStore.getState().settings.language);
    const clip: Clip = { text, voice };
    const queue = queueRef.current;
    queue.push(clip);
    if (playbackRef.current) {
      if (queue.length === 1) clip.audio = fetchAudio(clip, playbackRef.current.signal);
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    playbackRef.current = controller;
    setSpeaking(true);
    try {
      while (queue.length && !signal.aborted) {
        const current = queue.shift()!;
        const audio = current.audio ?? fetchAudio(current, signal);
        if (queue.length) queue[0].audio ??= fetchAudio(queue[0], signal);
        const buf = await audio;
        if (!buf || signal.aborted) continue;
        useAppStore.getState().setTTSCaption(current.text);
        const done = trackSpeech(current.text);
        try {
          await playBuffer(buf, signal, current.text.endsWith('?'));
        } catch (e) {
          console.warn('[TTS] playback failed, skipping sentence:', e);
        } finally {
          done();
        }
      }
    } finally {
      if (playbackRef.current === controller) {
        playbackRef.current = null;
        setSpeaking(false);
        useAppStore.getState().setTTSCaption('');
      }
    }
  }, [fetchAudio, playBuffer]);

  const stop = useCallback(() => {
    playbackRef.current?.abort();
    playbackRef.current = null;
    queueRef.current = [];

    if (sourceRef.current) {
      try { sourceRef.current.stop(); } catch {}
      sourceRef.current = null;
    }
    analyzerRef.current = null;
    setSpeaking(false);
    useAppStore.getState().setTTSCaption('');
    setAudioData({ frequencyData: null, averageLevel: 0, bassLevel: 0, trebleLevel: 0 });
  }, []);

  useEffect(() => () => {
    playbackRef.current?.abort();
    sourceRef.current?.stop();
    void ctxRef.current?.close();
  }, []);

  const speak = useCallback((text: string, voiceId?: string) => {
    stop();
    return enqueue(cleanForSpeech(text), voiceId);
  }, [stop, enqueue]);

  return { speak, enqueue, stop, speaking, audioData };
}
