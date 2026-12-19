import test from 'node:test';
import assert from 'node:assert/strict';
import { VadGate } from '../src/lib/vad.ts';

function trace(speaking) {
  const gate = new VadGate();
  for (let ms = 0; ms < 8000; ms += 80) {
    const verdict = gate.push(speaking(ms) ? 0.08 : 0.001, ms);
    if (verdict !== 'listening') return [verdict, ms];
  }
}

test('a short command stops after 800 ms of quiet', () => {
  assert.deepEqual(trace(ms => ms >= 960 && ms < 1760), ['stop', 2560]);
});

test('a hesitation between words leaves the mic open', () => {
  assert.deepEqual(trace(ms => (ms >= 960 && ms < 1760) || (ms >= 2480 && ms < 3040)),
    ['stop', 3840]);
});

test('long dictation keeps the full pause and silence still cancels', () => {
  assert.deepEqual(trace(ms => ms >= 960 && ms < 4800 && (ms < 1440 || ms % 240 !== 0)), ['stop', 6000]);
  assert.equal(trace(() => false)[0], 'cancel');
});
