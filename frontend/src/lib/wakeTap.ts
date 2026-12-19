// Raw PCM tap on the always-open wake-word mic.
//
// Commands used to be recorded on a second mic stream opened only after
// the wake word was confirmed.  By then ~2 s had passed (the rest of the
// 2.5 s wake chunk, the wake transcription, getUserMedia, echo
// cancellation converging under the chime), so the start of the command
// was lost: "Enciende la luz" reached Whisper as "Siente la luz", "Pon la
// luz" as "Un la luz", and anything said in the same breath as "Jarvis"
// vanished.  The wake stream is already open, so the tap keeps the last
// few seconds of it in a ring buffer and a command recording starts from
// the past instead of from whenever the second mic happens to be ready.
//
// The wake stream has no echo cancellation (it would duck music for as
// long as JARVIS runs), which is fine here: TTS is stopped before a
// command is recorded.

const RING_SECONDS = 8;
/** Whisper works at 16 kHz; sending more only makes the upload bigger. */
const OUTPUT_RATE = 16000;

export interface TapCapture {
  /** Stop collecting and return the audio as a 16 kHz mono WAV. */
  finish(): Blob;
  /** Stop collecting and drop the audio. */
  discard(): void;
}

export interface WakeTap {
  readonly stream: MediaStream;
  /** Ms since the tap last received audio (Infinity if never). */
  silentForMs(): number;
  /** AudioContext state, for diagnostics. */
  readonly ctxState: string;
  /** Start collecting, including the audio from ``sinceMs`` (epoch ms)
   * that is still in the ring buffer. */
  capture(sinceMs?: number): TapCapture;
  close(): void;
}

let current: WakeTap | null = null;

/** Note a command-recording event in ~/.openjarvis/logs/heard.log (the
 * release app has no devtools).  Fire and forget. */
export function logHeard(kind: string, fields: Record<string, unknown>, text = ''): void {
  import('./api').then(({ getBase }) =>
    fetch(`${getBase()}/v1/speech/heard-log`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, fields, text }),
    }),
  ).catch(() => {});
}

/** The tap on the wake mic, or ``null`` when the wake loop isn't running
 * (wake word off, native sidecar, mic denied). */
export function getWakeTap(): WakeTap | null {
  return current;
}

export function openWakeTap(stream: MediaStream): WakeTap {
  current?.close();

  const ctx = new AudioContext();
  ctx.resume().catch(() => {});
  const rate = ctx.sampleRate;
  const source = ctx.createMediaStreamSource(stream);
  // ScriptProcessor is deprecated but needs no separate worklet module and
  // works in WKWebView; 4096 frames ≈ 85 ms at 48 kHz.
  const proc = ctx.createScriptProcessor(4096, 1, 1);
  // Silent sink so the graph pulls audio without playing the mic back.
  const sink = ctx.createGain();
  sink.gain.value = 0;
  source.connect(proc);
  proc.connect(sink);
  sink.connect(ctx.destination);

  // Ring of recent blocks, each stamped with the wall time of its end.
  const ring: { at: number; data: Float32Array }[] = [];
  const ringMs = RING_SECONDS * 1000;
  const listeners = new Set<(block: Float32Array) => void>();
  let lastBlockAt = 0;

  proc.onaudioprocess = (e) => {
    const data = new Float32Array(e.inputBuffer.getChannelData(0));
    const at = Date.now();
    lastBlockAt = at;
    ring.push({ at, data });
    while (ring.length && at - ring[0].at > ringMs) ring.shift();
    listeners.forEach((fn) => fn(data));
  };

  const tap: WakeTap = {
    stream,
    silentForMs: () => (lastBlockAt ? Date.now() - lastBlockAt : Infinity),
    get ctxState() { return ctx.state; },
    capture(sinceMs?: number): TapCapture {
      const blocks: Float32Array[] = [];
      if (sinceMs !== undefined) {
        for (const b of ring) {
          // Keep a block if any of it was recorded after sinceMs.
          const blockStart = b.at - (b.data.length / rate) * 1000;
          if (blockStart >= sinceMs || b.at > sinceMs) blocks.push(b.data);
        }
      }
      const onBlock = (block: Float32Array) => { blocks.push(block); };
      listeners.add(onBlock);
      return {
        finish() {
          listeners.delete(onBlock);
          return encodeWav(blocks, rate);
        },
        discard() {
          listeners.delete(onBlock);
          blocks.length = 0;
        },
      };
    },
    close() {
      listeners.clear();
      proc.onaudioprocess = null;
      try { source.disconnect(); } catch {}
      try { proc.disconnect(); } catch {}
      ctx.close().catch(() => {});
      if (current === tap) current = null;
    },
  };
  current = tap;
  return tap;
}

/** Box-filter downsample to OUTPUT_RATE and wrap as 16-bit PCM WAV. */
export function encodeWav(blocks: Float32Array[], inputRate: number): Blob {
  let total = 0;
  for (const b of blocks) total += b.length;
  const input = new Float32Array(total);
  let off = 0;
  for (const b of blocks) { input.set(b, off); off += b.length; }

  // As felbot does before Whisper (voz_pc/felbot_voz.py prepara_audio):
  // a quiet voice makes Whisper invent words, so lift the peak to 0.7 with
  // at most 8× gain (more would only raise the noise).
  let peak = 0;
  for (let i = 0; i < input.length; i++) {
    const a = Math.abs(input[i]);
    if (a > peak) peak = a;
  }
  if (peak > 1e-4) {
    const gain = Math.min(0.7 / peak, 8);
    for (let i = 0; i < input.length; i++) input[i] *= gain;
  }

  const ratio = inputRate / OUTPUT_RATE;
  const outRate = ratio >= 1 ? OUTPUT_RATE : inputRate;
  const outLen = ratio >= 1 ? Math.floor(input.length / ratio) : input.length;
  const pcm = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    let s: number;
    if (ratio >= 1) {
      const start = Math.floor(i * ratio);
      const end = Math.min(input.length, Math.floor((i + 1) * ratio));
      let sum = 0;
      for (let j = start; j < end; j++) sum += input[j];
      s = end > start ? sum / (end - start) : 0;
    } else {
      s = input[i];
    }
    s = Math.max(-1, Math.min(1, s));
    pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }

  const buf = new ArrayBuffer(44 + pcm.byteLength);
  const v = new DataView(buf);
  const str = (o: number, t: string) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  str(0, 'RIFF');
  v.setUint32(4, 36 + pcm.byteLength, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, outRate, true);
  v.setUint32(28, outRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, pcm.byteLength, true);
  new Int16Array(buf, 44).set(pcm);
  return new Blob([buf], { type: 'audio/wav' });
}

// Wake tokens as the wake endpoint reports them (speech/wake.py WAKE_TOKENS).
const WAKE_RE = /\b(jarvis|jervis|javis|jarvey|jarvi|yarvis|yarbis|jarbis|harvis|charvis|yarvi|harvi|jarvys|jarvees)\b/i;

/** The transcript with everything up to and including the wake word cut
 * off ("No, no. Hey Jarvis, enciende la luz" → "enciende la luz").  The
 * pre-roll starts at the wake chunk, so the wake word (and whatever came
 * just before it) is in the audio.  Only looks at the first four words, so a
 * "Jarvis" later in the command is kept. */
export function stripWakePrefix(text: string): string {
  const m = WAKE_RE.exec(text);
  if (!m) return text.trim();
  const before = text.slice(0, m.index).trim().split(/\s+/).filter(Boolean);
  if (before.length > 4) return text.trim();
  const rest = text.slice(m.index + m[0].length).replace(/^[\s,.;:!?¡¿-]+/, '');
  return rest ? rest.charAt(0).toUpperCase() + rest.slice(1) : '';
}

/** True when a pre-rolled command transcript holds the wake word.  The
 * pre-roll starts at the wake chunk, so a real wake is always in the audio
 * and the command STT writes it ("Jarvis, enciende la luz").  Music that
 * fooled the wake detector transcribes as lyrics or stock captions with no
 * "Jarvis" in them — heard.log 2026-11-24: "¡Adiós!", "Y ya me hagas ti ya
 * toda mi vida", while every real wake there had it. */
export function hasWakeWord(text: string): boolean {
  return WAKE_RE.test(text);
}

/** True when the wake transcript already holds words after the wake word,
 * i.e. the command was said in the same breath as "Jarvis". */
export function wakeHasTail(wakeText: string): boolean {
  const tail = stripWakePrefix(wakeText);
  if (!WAKE_RE.test(wakeText)) return false;
  return tail.replace(/[^\p{L}\p{N}\s]/gu, '').trim().split(/\s+/).filter(Boolean)
    .filter((w) => !WAKE_RE.test(w)).length >= 2;
}
