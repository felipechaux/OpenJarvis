import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { isTauri } from '../lib/api';
import { useAppStore } from '../lib/store';
import { presenceOf } from './usePresence';
import { INTERRUPT_EVENT, WAKE_EVENT } from './useWakeWord';
import {
  NOTCH_COMMAND_EVENT,
  NOTCH_EVENT,
  NOTCH_LABEL,
  NOTCH_LEVEL_EVENT,
  replyPreview,
  snippet,
  toolLabel,
  type NotchCommand,
  type NotchLevel,
  type NotchState,
} from '../notch/state';

type AppState = ReturnType<typeof useAppStore.getState>;
type EmitTo = (target: string, event: string, payload: unknown) => Promise<void>;

/// Window event carrying a notch command to the chat input (InputArea), which
/// owns the voice and the stream: `CustomEvent<NotchCommand>`.
export const NOTCH_ACTION_EVENT = 'jarvis-notch-action';

// After switching to the chat, give InputArea a moment to mount.
const MOUNT_MS = 150;

/// Runs a command from the notch pill in this (main) window.
function runCommand(cmd: NotchCommand) {
  if (cmd.type === 'listen') {
    window.dispatchEvent(new CustomEvent(WAKE_EVENT, { detail: 'notch' }));
    return;
  }
  if (cmd.type === 'stop' || cmd.type === 'send') {
    // Also cuts the morning briefing, which ChatPage streams on its own.
    window.dispatchEvent(new CustomEvent(INTERRUPT_EVENT));
  }
  window.dispatchEvent(new CustomEvent<NotchCommand>(NOTCH_ACTION_EVENT, { detail: cmd }));
}

// Level updates to the notch: the reactor smooths between them, so ~12/s is
// enough and keeps cross-window IPC cheap.
const LEVEL_EVERY_MS = 80;
// The waveform only draws the low analyser bins (see ArcReactor drawWaveform).
const LEVEL_BINS = 21;

function notchStateOf(s: AppState): NotchState {
  const presence = presenceOf(s);
  const last = [...s.messages].reverse().find((m) => m.role === 'assistant' && m.content);
  const reply = replyPreview(last?.content ?? '');
  const earcons = s.settings.earcons;
  if (s.liveStatus) return {
    presence: 'thinking', text: s.liveStatus, reply: '', earcons: false,
    live: { pending: s.livePending },
  };
  if (presence === 'thinking') {
    const running = s.streamState.activeToolCalls.filter((t) => t.status === 'running');
    const tool = running[running.length - 1];
    const step = s.streamState.phase;
    const text = tool?.tool === 'computer_task' && step.startsWith('Mac · ')
      ? step : tool ? toolLabel(tool.tool) : '';
    return { presence, text, reply, earcons };
  }
  if (presence === 'speaking') {
    // The sentence being spoken, whole; the notch scrolls it if it is long.
    const text = s.ttsCaption || snippet(s.streamState.content || last?.content || '');
    return { presence, text, reply, earcons };
  }
  return { presence, text: '', reply, earcons };
}

function levelOf(s: AppState): NotchLevel {
  const presence = presenceOf(s);
  if (presence === 'speaking') {
    const { averageLevel, frequencyData } = s.ttsAudioData;
    const bins = frequencyData ? Array.from(frequencyData.slice(0, LEVEL_BINS)) : [];
    return { level: averageLevel, bins };
  }
  if (presence === 'listening') return { level: s.micLevel, bins: [] };
  return { level: 0, bins: [] };
}

/// Mirrors JARVIS's presence into the notch window (see src-tauri notch mod):
/// state on every change, plus the voice level while listening or speaking so
/// the notch reactor moves with the audio.  Commands from the pill (stop,
/// listen, send) come back as `notch:command`.  Mount once, in the main window
/// only.
export function useNotchBridge() {
  // InputArea (the chat) runs the commands; on another page, go to it first.
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const route = useRef({ navigate, pathname });
  route.current = { navigate, pathname };

  useEffect(() => {
    const onCommand = (cmd: NotchCommand) => {
      if (route.current.pathname === '/') {
        runCommand(cmd);
        return;
      }
      route.current.navigate('/');
      setTimeout(() => runCommand(cmd), MOUNT_MS);
    };

    if (!isTauri()) return;
    let prev = '';
    let emitTo: EmitTo | null = null;
    let levelTimer: ReturnType<typeof setInterval> | null = null;

    const sendLevel = () => {
      emitTo?.(NOTCH_LABEL, NOTCH_LEVEL_EVENT, levelOf(useAppStore.getState())).catch(() => {});
    };

    const push = (state: AppState) => {
      if (!emitTo) return;
      const next = notchStateOf(state);
      if (state.liveError) next.liveError = state.liveError;
      const key = JSON.stringify(next);
      if (key === prev) return;
      prev = key;
      emitTo(NOTCH_LABEL, NOTCH_EVENT, next).catch(() => {});

      const voiced = next.presence === 'listening' || next.presence === 'speaking';
      if (voiced && !levelTimer) {
        levelTimer = setInterval(sendLevel, LEVEL_EVERY_MS);
      } else if (!voiced && levelTimer) {
        clearInterval(levelTimer);
        levelTimer = null;
        sendLevel(); // settle the reactor at silence
      }
    };

    let unsubscribe = () => {};
    let unlisten = () => {};
    let disposed = false;
    import('@tauri-apps/api/event').then(async (mod) => {
      emitTo = mod.emitTo;
      push(useAppStore.getState());
      unsubscribe = useAppStore.subscribe(push);
      const off = await mod.listen<NotchCommand>(NOTCH_COMMAND_EVENT, (e) => onCommand(e.payload));
      if (disposed) off();
      else unlisten = off;
    });
    return () => {
      disposed = true;
      unsubscribe();
      unlisten();
      if (levelTimer) clearInterval(levelTimer);
    };
  }, []);
}
