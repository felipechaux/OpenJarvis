// Carry partial samples between packets so that 44.1 kHz and 48 kHz microphones
// both deliver exactly 16,000 signed samples per second, without a WAV header.
export function liveEncoder(rate: number) {
  const ratio = rate / 16000;
  let remaining = ratio;
  let sum = 0;
  return (samples: Float32Array) => {
    const pcm = new Int16Array(Math.ceil(samples.length / ratio) + 1);
    let n = 0;
    for (const sample of samples) {
      let weight = 1;
      while (weight > 1e-9) {
        const part = Math.min(weight, remaining);
        sum += sample * part;
        remaining -= part;
        weight -= part;
        if (remaining < 1e-9) {
          const value = Math.max(-1, Math.min(1, sum / ratio));
          pcm[n++] = value < 0 ? value * 32768 : value * 32767;
          sum = 0;
          remaining = ratio;
        }
      }
    }
    return pcm.subarray(0, n);
  };
}

export function livePlayback(context: AudioContext) {
  let next = 0;
  const playing = new Set<AudioBufferSourceNode>();
  return {
    push(packet: ArrayBuffer) {
      const pcm = new Int16Array(packet);
      if (!pcm.length) return;
      const buffer = context.createBuffer(1, pcm.length, 24000);
      const out = buffer.getChannelData(0);
      for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 32768;
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      source.onended = () => playing.delete(source);
      playing.add(source);
      const start = Math.max(next, context.currentTime + 0.015);
      source.start(start);
      next = start + buffer.duration;
    },
    interrupt() {
      for (const source of playing) source.stop();
      playing.clear();
      next = 0;
    },
  };
}
