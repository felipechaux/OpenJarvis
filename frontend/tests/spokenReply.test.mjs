import test from 'node:test';
import assert from 'node:assert/strict';
import { spokenReply, cleanForSpeech } from '../src/lib/spokenReply.ts';

function setup(language = 'es') {
  const clips = [];
  const stop = new AbortController();
  const reply = spokenReply(language, (text, voice) => clips.push({ text, voice }), stop.signal);
  return { clips, stop, reply };
}

test('Spanish titles, times, decimals and clauses stay together across tokens', () => {
  const { clips, reply } = setup();
  const first = 'Sr. Pérez, su cita es a las 3:30 p. m. en el piso 2.';
  const second = 'El clima: 18.5 °C; lleve abrigo.';
  for (const char of first + ' ' + second + ' ¿Le aviso?') reply.push(char);
  assert.deepEqual(clips.map(c => c.text), [first.replace('Sr.', 'señor'), second]);
  reply.finish();
  assert.equal(clips.at(-1).text, '¿Le aviso?');
});

test('one voice per reply and all complete phrases emitted immediately', () => {
  const { clips, reply } = setup('auto');
  reply.push('¡Lo logramos! Build complete. ¿Seguimos? ');
  assert.equal(clips.length, 3);
  assert.ok(clips.every(c => c.voice === 'es-MX-JorgeNeural'));
  const english = setup('auto');
  english.reply.push('Good morning. Bogotá is next. ');
  assert.ok(english.clips.every(c => c.voice === 'en-GB-RyanNeural'));
});

test('numbered items and headings have audible boundaries', () => {
  const { clips, reply } = setup();
  reply.push('## Agenda\n1. Desayuno\n2. Oficina');
  reply.finish();
  assert.deepEqual(clips.map(c => c.text), ['Agenda. Desayuno. Oficina']);
});

test('split code blocks and URL destinations do not reach synthesis', () => {
  const { clips, reply } = setup();
  reply.push('Listo. ```js\n// Hola. ');
  reply.push('Sigue.\n```\nVea [el informe](https://example.com).');
  reply.finish();
  assert.deepEqual(clips.map(c => c.text), ['Listo.', 'Vea el informe.']);
  assert.equal(cleanForSpeech('J.A.R.V.I.S. a su servicio.'), 'Jarvis a su servicio.');
});

test('interruption discards the remainder and later tokens', () => {
  const { clips, stop, reply } = setup();
  reply.push('Hola. Otra');
  stop.abort();
  reply.push(' frase. Más.');
  reply.finish();
  assert.deepEqual(clips.map(c => c.text), ['Hola.']);
});

test('only silent edges shrink, across both channels, with a longer question pause', async () => {
  const { speechWindow } = await import('../src/lib/spokenReply.ts');
  const channels = [new Float32Array(2000), new Float32Array(2000)];
  const audio = { length: 2000, sampleRate: 1000, duration: 2, numberOfChannels: 2,
    getChannelData: i => channels[i] };
  assert.deepEqual(speechWindow(audio, false), { offset: 0, duration: 2 });
  channels[1][200] = 0.001;
  channels[0][1200] = 0.25;
  const { offset, duration } = speechWindow(audio, false);
  assert.equal(offset, 0.16);
  assert.ok(Math.abs(offset + duration - 1.381) < 0.0001);
  assert.ok(speechWindow(audio, true).duration > duration);
});
