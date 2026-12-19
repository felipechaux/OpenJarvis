import test from 'node:test';
import assert from 'node:assert/strict';
import { liveEncoder, livePlayback } from '../src/lib/liveAudio.ts';

for (const rate of [44100, 48000]) {
  test(`16 kHz PCM from ${rate} Hz, no drift across callbacks`, () => {
    const encode = liveEncoder(rate);
    const packets = [];
    for (let i = 0; i < rate; i += 2048) {
      packets.push(encode(new Float32Array(Math.min(rate - i, 2048)).fill(-1)));
    }
    assert.equal(packets.reduce((n, p) => n + p.length, 0), 16000);
    assert.equal(packets[0][0], -32768);
  });
}

test('barge-in stops queued audio and the next turn starts immediately', () => {
  const starts = [];
  let stops = 0;
  const ctx = {
    currentTime: 1,
    createBuffer: (_, n, rate) => ({
      duration: n / rate, getChannelData: () => new Float32Array(n),
    }),
    createBufferSource: () => ({
      start: t => starts.push(t), stop: () => stops++, connect() {},
    }),
  };
  const playback = livePlayback(ctx);
  const second = new Int16Array(24000).buffer;
  playback.push(second);
  playback.push(second);
  assert.equal(starts[1], starts[0] + 1);
  playback.interrupt();
  assert.equal(stops, 2);
  playback.push(second);
  assert.equal(starts[2], starts[0]);
});
