import type { AssistantLanguage } from './store';

const VOICE_EN = 'en-GB-RyanNeural';
const VOICE_ES = 'es-MX-JorgeNeural';

export function resolveVoice(text: string, language: AssistantLanguage): string {
  if (language === 'es') return VOICE_ES;
  if (language === 'en') return VOICE_EN;
  const spanish = /[ñ¿¡áéíóúü]|\b(hola|gracias|buenas|buenos|dias|dia|tardes|noches|usted|ustedes|estas|estoy|estamos|aqui|alli|tambien|listo|hecho|claro|perfecto|tengo|puedo|su|sus|que|para|con|una|las|los)\b/i;
  return spanish.test(text) ? VOICE_ES : VOICE_EN;
}

// Keep the text shown in chat intact. Give the synthesizer punctuation
// between list items and pronounce common Spanish titles in full.
export function cleanForSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/!?\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/[^\s]+/gi, '')
    .replace(/^[ \t]*[=\-*_]{3,}[ \t]*$/gm, '')
    .replace(/^[ \t]*(?:#{1,6}|[>•·*+\-]|\d+[.)])[ \t]+/gm, '')
    .replace(/\*+|__|={2,}/g, '')
    .replace(/\bJ\.A\.R\.V\.I\.S\./gi, 'Jarvis')
    .replace(/\bSr\.\s/gu, 'señor ')
    .replace(/\bSra\.\s/gu, 'señora ')
    .replace(/([^.!?…:;,\s])[ \t]*\n+/g, '$1. ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Only split at the end of a thought. Keep times, abbreviated titles,
// list numbers and clauses after a colon or semicolon in the same clip.
const ABBREVIATION = /(?:\b(?:mr|mrs|ms|dr|dra|prof|st|jr|sr|sra|srta|ud|uds|vs|etc|no|fig|núm|pág|ej|j\.a\.r\.v\.i\.s|[ap]|[ap]\.\s?m)|(?:^|\n)[ \t]*\d+)\.$/i;

function phraseEnd(buffer: string): number {
  // Skip punctuation inside code and link destinations, including an
  // unfinished span at the current end of a token stream.
  const tokens = /```[\s\S]*?(?:```|$)|`[^`\n]*(?:`|$)|\]\([^)]*(?:\)|$)|[.!?…]+["'»”)*_]*(?=\s)|\n\s*\n/g;
  for (const match of buffer.matchAll(tokens)) {
    const token = match[0];
    if (token.startsWith('`') || token.startsWith(']')) continue;
    const end = match.index! + token.length;
    if (token === '.' && ABBREVIATION.test(buffer.slice(0, end))) continue;
    return end;
  }
  return 0;
}

export function spokenReply(
  language: AssistantLanguage,
  enqueue: (text: string, voice: string) => void,
  signal: AbortSignal,
) {
  let pending = '';
  let voice: string | undefined;
  function emit(raw: string) {
    const text = cleanForSpeech(raw);
    if (signal.aborted || !/[\p{L}\p{N}]/u.test(text)) return;
    voice ??= resolveVoice(text, language);
    enqueue(text, voice);
  }
  return {
    push(delta: string) {
      if (signal.aborted) return;
      pending += delta;
      let end: number;
      while ((end = phraseEnd(pending))) {
        emit(pending.slice(0, end));
        pending = pending.slice(end).trimStart();
      }
    },
    finish() {
      emit(pending);
      pending = '';
    },
  };
}

// Remove only near-silent padding at clip boundaries. Never skip a pause
// inside a sentence or trim through low-level sound on another channel.
export function speechWindow(audio: AudioBuffer, question: boolean) {
  const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i));
  const quiet = (i: number) => channels.every(c => Math.abs(c[i]) < 0.0002);
  let first = 0;
  let end = audio.length;
  while (first < end && quiet(first)) first++;
  if (first === end) return { offset: 0, duration: audio.duration };
  while (end > first && quiet(end - 1)) end--;
  const offset = Math.max(0, first / audio.sampleRate - 0.04);
  const tail = question ? 0.26 : 0.18;
  return { offset, duration: Math.min(audio.duration, end / audio.sampleRate + tail) - offset };
}
