import { spokenReply } from '../../lib/spokenReply';
import { useState, useRef, useCallback, useEffect } from 'react';
import { Send, Square, Paperclip } from 'lucide-react';
import { useAppStore, generateId } from '../../lib/store';
import { streamChat } from '../../lib/sse';
import { useLiveSession } from '../../hooks/useLiveSession';
import { fetchSavings, getBase, isTauri } from '../../lib/api';
import { MicButton } from './MicButton';
import { useSpeech } from '../../hooks/useSpeech';
import { useTTS, isLikelySelfEcho } from '../../hooks/useTTS';
import { WAKE_EVENT, INTERRUPT_EVENT, markCommandSent, getLastWakeChunkStartedAt } from '../../hooks/useWakeWord';
import { NOTCH_ACTION_EVENT } from '../../hooks/useNotchBridge';
import type { LiveMode, NotchCommand } from '../../notch/state';
import type { ChatMessage, ToolCallInfo, TokenUsage, MessageTelemetry } from '../../types';

// model_switch reports the model that answers now as "(claude-cli/haiku)".
const ACTIVE_MODEL_RE = /\(((?:claude-cli|antigravity|gemini-cli|kiro-cli)\/[^)\s]+)\)/;
// Tools that take minutes: spoken up front so the wait is not silent.
const SLOW_TOOL_ACKS: Record<string, string> = {
  browser_task: 'Voy al navegador, señor; esto puede tardar un par de minutos.',
};

export function InputArea() {
  const live = useLiveSession();
  const [liveOptions, setLiveOptions] = useState(false);
  const desktopMac = isTauri() && navigator.platform.startsWith('Mac');
  const [input, setInput] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const activeId = useAppStore((s) => s.activeId);
  const selectedModel = useAppStore((s) => s.selectedModel);
  const streamState = useAppStore((s) => s.streamState);
  const messages = useAppStore((s) => s.messages);
  const speechEnabled = useAppStore((s) => s.settings.speechEnabled);
  const ttsEnabled = useAppStore((s) => s.settings.ttsEnabled);
  const maxTokens = useAppStore((s) => s.settings.maxTokens);
  const temperature = useAppStore((s) => s.settings.temperature);
  const createConversation = useAppStore((s) => s.createConversation);
  const addMessage = useAppStore((s) => s.addMessage);
  const updateLastAssistant = useAppStore((s) => s.updateLastAssistant);
  const setStreamState = useAppStore((s) => s.setStreamState);
  const resetStream = useAppStore((s) => s.resetStream);
  const modelLoading = useAppStore((s) => s.modelLoading);

  const { state: speechState, available: speechAvailable, startRecording, stopRecording } = useSpeech();
  const { enqueue: enqueueSpeech, stop: stopSpeaking, speaking: ttsSpeaking, audioData: ttsAudioData } = useTTS();

  // Sync TTS state to store for ArcReactor visualization
  const setTTSSpeaking = useAppStore((s) => s.setTTSSpeaking);
  const setTTSAudioData = useAppStore((s) => s.setTTSAudioData);

  useEffect(() => {
    setTTSSpeaking(ttsSpeaking);
  }, [ttsSpeaking, setTTSSpeaking]);

  useEffect(() => {
    setTTSAudioData(ttsAudioData);
  }, [ttsAudioData, setTTSAudioData]);

  // Abort in-flight stream when the user switches models mid-generation.
  // This prevents errors from trying to continue a stream with a stale model.
  const prevModelRef = useRef(selectedModel);
  useEffect(() => {
    if (prevModelRef.current !== selectedModel && streamState.isStreaming) {
      abortRef.current?.abort();
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
      resetStream();
      abortRef.current = null;
    }
    prevModelRef.current = selectedModel;
  }, [selectedModel, streamState.isStreaming, resetStream]);

  const micDisabled = !speechEnabled || !speechAvailable || streamState.isStreaming;
  const micReason: 'not-enabled' | 'no-backend' | 'streaming' | undefined =
    !speechEnabled ? 'not-enabled'
    : !speechAvailable ? 'no-backend'
    : streamState.isStreaming ? 'streaming'
    : undefined;

  // Start mic automatically when wake word is detected.  Uses VAD-based
  // auto-stop so the user can speak their command and the message is
  // submitted as soon as they stop talking — no second click needed.
  useEffect(() => {
    const onWake = (e: Event) => {
      if (useAppStore.getState().liveStatus || !speechEnabled || !speechAvailable) return;
      if (speechState !== 'idle') return;
      // A tap on the notch's mic is deliberate, never an echo of JARVIS.
      const fromNotch = (e as CustomEvent).detail === 'notch';
      if (!fromNotch && isLikelySelfEcho(getLastWakeChunkStartedAt() || Date.now())) {
        console.log('[WakeWord] Ignored self-echo:', (e as CustomEvent).detail);
        return;
      }

      // Interrupt anything currently in flight.  Two streams can be active:
      //   - The morning greeting (owned by ChatPage) → broadcast INTERRUPT_EVENT
      //   - A user-message stream owned here        → abort our local controller
      // Without this, the morning greeting's long tool-call phase keeps
      // streamState.isStreaming=true and the wake handler used to bail out
      // entirely → the greeting wasn't interruptible.
      window.dispatchEvent(new CustomEvent(INTERRUPT_EVENT));
      abortRef.current?.abort();
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
      // Kill any in-flight TTS playback so audio from the assistant doesn't
      // bleed into the mic via the speakers — the VAD would see that as
      // continuous speech, the silence timer would never advance, and the
      // mic would stay open forever.
      stopSpeaking();
      resetStream();

      // Spoken wakes record from the start of the wake chunk so nothing
      // said with or right after "Jarvis" is lost; a notch tap has no
      // wake word to cut, so it starts now.
      const wakeText = typeof (e as CustomEvent).detail === 'string' ? (e as CustomEvent).detail as string : '';
      const chunkStart = getLastWakeChunkStartedAt();
      const preRollSince = !fromNotch && chunkStart && Date.now() - chunkStart < 7000
        ? chunkStart
        : undefined;

      startRecording({
        autoStop: true,
        preRollSince,
        wakeText,
        onAutoResult: (text) => {
          if (!text) return;
          setInput((prev) => {
            const next = prev ? prev + ' ' + text : text;
            autoSendAfterTranscriptionRef.current = true;
            return next;
          });
        },
      });
    };
    window.addEventListener(WAKE_EVENT, onWake);
    return () => window.removeEventListener(WAKE_EVENT, onWake);
  }, [speechEnabled, speechAvailable, speechState, startRecording, stopSpeaking, resetStream]);

  // Track if we should auto-send after transcription
  const autoSendAfterTranscriptionRef = useRef(false);

  const handleMicClick = useCallback(async () => {
    if (speechState === 'recording') {
      try {
        const text = await stopRecording();
        if (text) {
          setInput((prev) => {
            const newInput = prev ? prev + ' ' + text : text;
            // Mark for auto-send after transcription completes
            autoSendAfterTranscriptionRef.current = true;
            return newInput;
          });
        }
      } catch {
        // Error is captured in useSpeech
      }
    } else {
      await startRecording();
    }
  }, [speechState, startRecording, stopRecording]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 200) + 'px';
  }, [input]);

  const stopStreaming = useCallback(() => {
    stopSpeaking();
    abortRef.current?.abort();
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    resetStream();
  }, [resetStream, stopSpeaking]);

  const sendMessage = useCallback(async () => {
    const content = input.trim();
    if (!content || streamState.isStreaming || useAppStore.getState().liveStatus) return;

    markCommandSent();
    stopSpeaking();
    setInput('');

    let convId = activeId;
    if (!convId) {
      convId = createConversation(selectedModel);
    }

    const userMsg: ChatMessage = {
      id: generateId(),
      role: 'user',
      content,
      timestamp: Date.now(),
    };
    addMessage(convId, userMsg);

    // Build API messages before adding assistant placeholder
    const currentMessages = useAppStore.getState().messages;
    const apiMessages = currentMessages.map((m) => ({
      role: m.role,
      content: m.content,
    }));

    const assistantMsg: ChatMessage = {
      id: generateId(),
      role: 'assistant',
      content: '',
      timestamp: Date.now(),
    };
    addMessage(convId, assistantMsg);

    // Start streaming
    const startTime = Date.now();
    const timer = setInterval(() => {
      setStreamState({ elapsedMs: Date.now() - startTime });
    }, 100);
    timerRef.current = timer;

    const controller = new AbortController();
    abortRef.current = controller;

    let accumulatedContent = '';
    const speech = ttsEnabled
      ? spokenReply(useAppStore.getState().settings.language, enqueueSpeech, controller.signal)
      : null;
    let usage: TokenUsage | undefined;
    let complexity: { score: number; tier: string; suggested_max_tokens: number } | undefined;
    const toolCalls: ToolCallInfo[] = [];
    // Models that actually answered (tiered routing may pick Haiku for an
    // Opus selection, or escalate mid-turn); read from inference_end.
    const modelsUsed: string[] = [];
    let switchedTo = '';
    let lastFlush = 0;
    let ttftMs: number | undefined;

    setStreamState({
      isStreaming: true,
      phase: 'Generating...',
      elapsedMs: 0,
      activeToolCalls: [],
      content: '',
    });
    useAppStore.getState().addLogEntry({
      timestamp: Date.now(),
      level: 'info',
      category: 'chat',
      message: `Request: "${content.slice(0, 80)}${content.length > 80 ? '...' : ''}" → ${selectedModel}`,
    });

    try {
      for await (const sseEvent of streamChat(
        { model: selectedModel, messages: apiMessages, stream: true, spoken_reply: ttsEnabled, temperature, max_tokens: maxTokens },
        controller.signal,
      )) {
        const eventName = sseEvent.event;

        if (eventName === 'agent_turn_start') {
          setStreamState({ phase: 'Agent thinking...' });
        } else if (eventName === 'inference_start') {
          setStreamState({ phase: 'Generating...' });
          useAppStore.getState().addLogEntry({
            timestamp: Date.now(), level: 'info', category: 'chat',
            message: `Generating with ${selectedModel}...`,
          });
        } else if (eventName === 'inference_end') {
          try {
            const model = JSON.parse(sseEvent.data)?.model;
            if (typeof model === 'string' && model && modelsUsed[modelsUsed.length - 1] !== model) {
              modelsUsed.push(model);
              useAppStore.getState().setActiveModel(model);
            }
          } catch {}
        } else if (eventName === 'computer_step') {
          const { label } = JSON.parse(sseEvent.data);
          if (typeof label === 'string') setStreamState({ phase: label });
        } else if (eventName === 'tool_call_start') {
          try {
            const data = JSON.parse(sseEvent.data);
            // Defensive normalisation: the backend sends a JSON string, but
            // an older build sent the raw dict — passing that through to
            // ToolCallCard's <pre> crashes React with
            // "Objects are not valid as a React child".
            const argsAsString =
              typeof data.arguments === 'string'
                ? data.arguments
                : data.arguments == null
                  ? ''
                  : JSON.stringify(data.arguments);
            const tc: ToolCallInfo = {
              id: generateId(),
              tool: data.tool,
              arguments: argsAsString,
              status: 'running',
            };
            toolCalls.push(tc);
            // Slow tools: say so before the silence, unless the model already spoke.
            const ack = SLOW_TOOL_ACKS[data.tool];
            if (ack && ttsEnabled && !accumulatedContent.trim() && !controller.signal.aborted) {
              enqueueSpeech(ack);
            }
            setStreamState({
              phase: `Calling ${data.tool}...`,
              activeToolCalls: [...toolCalls],
            });
            updateLastAssistant(convId, accumulatedContent, [...toolCalls]);
            useAppStore.getState().addLogEntry({
              timestamp: Date.now(), level: 'info', category: 'tool',
              message: `Calling ${data.tool}(${argsAsString})`,
            });
          } catch {}
        } else if (eventName === 'tool_call_end') {
          try {
            const data = JSON.parse(sseEvent.data);
            const tc = toolCalls.find(
              (t) => t.tool === data.tool && t.status === 'running',
            );
            if (tc) {
              tc.status = data.success ? 'success' : 'error';
              tc.latency = data.latency;
              tc.result = data.result;
            }
            // "usa Gemini" / "vuelve a Claude": show the model that will now
            // answer, which model_switch names as "(provider/model)".
            if (data.tool === 'model_switch' && typeof data.result === 'string') {
              const next = data.result.match(ACTIVE_MODEL_RE)?.[1];
              if (next) {
                switchedTo = next;
                useAppStore.getState().setActiveModel(next);
              }
            }
            setStreamState({
              phase: 'Generating...',
              activeToolCalls: [...toolCalls],
            });
            updateLastAssistant(convId, accumulatedContent, [...toolCalls]);
          } catch {}
        } else {
          try {
            const data = JSON.parse(sseEvent.data);
            const delta = data.choices?.[0]?.delta;
            if (data.usage) usage = data.usage;
            if (data.complexity) complexity = data.complexity;
            if (delta?.content) {
              if (!ttftMs) ttftMs = Date.now() - startTime;
              accumulatedContent += delta.content;
              speech?.push(delta.content);
              setStreamState({ content: accumulatedContent, phase: '' });

              const now = Date.now();
              if (now - lastFlush >= 80) {
                updateLastAssistant(
                  convId,
                  accumulatedContent,
                  toolCalls.length > 0 ? [...toolCalls] : undefined,
                );
                lastFlush = now;
              }
            }
            if (data.choices?.[0]?.finish_reason === 'stop') break;
          } catch {}
        }
      }
    } catch (err: any) {
      if (err.name === 'AbortError') {
        // User cancelled or model switch — keep whatever was accumulated
        if (!accumulatedContent) accumulatedContent = '(Generation stopped)';
      } else {
        const errMsg = err?.message || String(err);
        accumulatedContent =
          accumulatedContent || `Error: ${errMsg}`;
        useAppStore.getState().addLogEntry({
          timestamp: Date.now(), level: 'error', category: 'chat',
          message: `Stream error: ${errMsg}`,
        });
      }
    } finally {
      speech?.finish();
      if (!accumulatedContent) {
        accumulatedContent = 'No response was generated. Please try again.';
      }
      const totalMs = Date.now() - startTime;
      const _CLOUD_PREFIXES = ['gpt-', 'o1-', 'o3-', 'o4-', 'claude-', 'gemini-', 'openrouter/', 'MiniMax-', 'chatgpt-', 'antigravity/', 'kiro-cli/'];
      // No inference but a tool ran: a fast path answered without a model.
      const modelLabel = modelsUsed.length
        ? modelsUsed.join(' → ')
        : toolCalls.length
          ? 'atajo (sin modelo)'
          : selectedModel;
      if (!modelsUsed.length && toolCalls.length && !switchedTo) {
        useAppStore.getState().setActiveModel(modelLabel);
      }
      const answeredBy = modelsUsed[modelsUsed.length - 1] || selectedModel;
      const engineLabel = _CLOUD_PREFIXES.some(p => answeredBy.startsWith(p)) ? 'cloud' : 'ollama';
      const telemetry: MessageTelemetry = {
        engine: engineLabel,
        model_id: modelLabel,
        total_ms: totalMs,
        ttft_ms: ttftMs,
        tokens_per_sec: usage?.completion_tokens
          ? usage.completion_tokens / (totalMs / 1000)
          : undefined,
        complexity_score: complexity?.score,
        complexity_tier: complexity?.tier,
        suggested_max_tokens: complexity?.suggested_max_tokens,
      };
      // Check if the response has digest audio available
      let audioMeta: { url: string } | undefined;
      if (toolCalls.some(tc => tc.tool === 'digest_collect') && !controller.signal.aborted) {
        try {
          const digestRes = await fetch(`${getBase()}/api/digest`, { signal: controller.signal });
          if (digestRes.ok) {
            const digest = await digestRes.json();
            if (digest.audio_available) {
              audioMeta = { url: `${getBase()}/api/digest/audio` };
            }
          }
        } catch {
          // Optional audio or interrupted request.
        }
      }
      // An interrupted turn must not overwrite a newer command.
      if (abortRef.current !== controller) return;

      updateLastAssistant(
        convId,
        accumulatedContent,
        toolCalls.length > 0 ? toolCalls : undefined,
        usage,
        telemetry,
        audioMeta,
      );
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
      resetStream();
      useAppStore.getState().addLogEntry({
        timestamp: Date.now(), level: 'info', category: 'chat',
        message: `Response: ${accumulatedContent.length} chars`,
      });
      abortRef.current = null;

      fetchSavings()
        .then((data) => useAppStore.getState().setSavings(data))
        .catch(() => {});
    }
  }, [
    input,
    activeId,
    selectedModel,
    streamState.isStreaming,
    createConversation,
    addMessage,
    updateLastAssistant,
    setStreamState,
    resetStream,
    ttsEnabled,
    enqueueSpeech,
    stopSpeaking,
  ]);

  const startLive = useCallback((mode: LiveMode, fromNotch = false) => {
    if (useAppStore.getState().liveStatus) return;
    window.dispatchEvent(new CustomEvent(INTERRUPT_EVENT));
    stopStreaming();
    setLiveOptions(false);
    void live.start(mode, fromNotch);
  }, [live.start, stopStreaming]);

  // Commands from the notch pill (via useNotchBridge): stop JARVIS, or send a
  // typed message / dropped file through the same path as the chat box.
  useEffect(() => {
    const onAction = (e: Event) => {
      const cmd = (e as CustomEvent<NotchCommand>).detail;
      if (cmd.type === 'live-start') return startLive(cmd.mode, true);
      if (cmd.type === 'live-answer') return live.answer(cmd.allow, cmd.id);
      if (useAppStore.getState().liveStatus) live.stop();
      if (cmd.type === 'stop') {
        stopStreaming();
      } else if (cmd.type === 'send' && cmd.text.trim()) {
        stopStreaming();
        autoSendAfterTranscriptionRef.current = true;
        setInput(cmd.text.trim());
      }
    };
    window.addEventListener(NOTCH_ACTION_EVENT, onAction);
    return () => window.removeEventListener(NOTCH_ACTION_EVENT, onAction);
  }, [stopStreaming, startLive, live.stop, live.answer]);

  // Auto-send message when transcription finishes and input is updated
  useEffect(() => {
    if (autoSendAfterTranscriptionRef.current && input.trim() && !streamState.isStreaming && speechState === 'idle') {
      autoSendAfterTranscriptionRef.current = false;
      sendMessage();
    }
  }, [input, speechState, streamState.isStreaming, sendMessage]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  };

  return (
    <div className="px-4 pb-4 pt-2" style={{ maxWidth: 'var(--chat-max-width)', margin: '0 auto', width: '100%' }}>
      {live.error && <p role="alert" className="mb-2 text-xs" style={{ color: 'var(--color-error)' }}>{live.error}</p>}
      {liveOptions && !live.status && (
        <div className="mb-2 rounded-xl p-3 text-sm" style={{ background: 'var(--color-bg-tertiary)' }}>
          <p>Gemini Live recibirá tu voz. Si compartes pantalla, también recibirá una imagen por segundo de la principal o de ambas juntas. Puede consumir saldo de tu API.</p>
          <div className="flex flex-wrap gap-3 mt-2 font-medium">
            <button disabled={speechState !== 'idle' || streamState.isStreaming} onClick={() => startLive('voice')}>Solo voz</button>
            <button disabled={speechState !== 'idle' || streamState.isStreaming} onClick={() => startLive('screen')}>Voz y pantalla principal</button>
            <button disabled={speechState !== 'idle' || streamState.isStreaming} onClick={() => startLive('both')}>Voz y ambas pantallas</button>
            <button onClick={() => setLiveOptions(false)}>Cancelar</button>
          </div>
        </div>
      )}
      {live.status ? (
        <div className="rounded-2xl p-4 text-sm" style={{ background: 'var(--color-input-bg)', border: '1px solid var(--color-accent)' }}>
          <div className="flex items-center justify-between gap-3">
            <span role="status" className="flex items-center gap-2"><span className="h-2 w-2 rounded-full bg-red-500" />{live.status}</span>
            <button className="flex items-center gap-2 rounded-lg px-3 py-2 text-white bg-red-700" onClick={live.stop}><Square size={14} />Finalizar</button>
          </div>
          {live.pending && (
            <div className="mt-3" role="group" aria-label="Autorizar una acción">
              <p className="whitespace-pre-wrap break-words">{live.pending.tool === 'open_app' ? 'Abrir ' : ''}<bdi>{live.pending.value}</bdi></p>
              {live.pending.tool === 'computer_task' && (
                <p className="mt-1 text-xs">Claude recibirá capturas de todas las pantallas y podrá usar el ratón y el teclado para esta tarea.</p>
              )}
              <div className="mt-3 flex gap-4">
                <button onClick={() => live.answer(false, live.pending?.id)}>Rechazar</button>
                <button className="font-semibold" onClick={() => live.answer(true, live.pending?.id)}>Permitir una vez</button>
              </div>
            </div>
          )}
        </div>
      ) : <>
      <div
        className={`jarvis-input-shell flex items-center gap-2 rounded-2xl px-4 py-3${streamState.isStreaming ? ' jarvis-streaming-input' : ''}`}
        style={{
          background: 'var(--color-input-bg)',
          border: '1px solid var(--color-input-border)',
          boxShadow: 'var(--shadow-sm)',
        }}
      >
        <textarea
          ref={textareaRef}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Message OpenJarvis..."
          rows={1}
          className="flex-1 bg-transparent outline-none resize-none text-sm leading-relaxed"
          style={{ color: 'var(--color-text)', maxHeight: '200px' }}
          disabled={streamState.isStreaming || modelLoading}
        />
        {streamState.isStreaming ? (
          <button
            onClick={stopStreaming}
            className="p-2 rounded-xl transition-colors shrink-0 cursor-pointer"
            style={{ background: 'var(--color-error)', color: 'var(--color-on-accent)' }}
            title="Stop generating"
          >
            <Square size={16} />
          </button>
        ) : (
          <div className="flex items-center gap-1">
            {desktopMac && (
              <button
                onClick={() => setLiveOptions(v => !v)}
                disabled={speechState !== 'idle'}
                aria-expanded={liveOptions}
                className="text-xs rounded-lg px-2 py-2 whitespace-nowrap disabled:opacity-40"
                style={{ background: 'var(--color-bg-tertiary)', color: 'var(--color-text)' }}
              >En vivo</button>
            )}
            {ttsSpeaking && (
              <button
                onClick={stopSpeaking}
                title="Stop speaking"
                className="p-2 rounded-xl transition-colors shrink-0 cursor-pointer"
                style={{ background: 'var(--color-accent)', color: 'white', opacity: 0.85 }}
              >
                <Square size={14} />
              </button>
            )}
            <MicButton
              state={speechState}
              onClick={handleMicClick}
              disabled={micDisabled}
              reason={micReason}
            />
            <button
              onClick={sendMessage}
              disabled={!input.trim() || modelLoading}
              className={`p-2 rounded-xl transition-colors shrink-0 cursor-pointer disabled:opacity-30 disabled:cursor-default${input.trim() ? ' jarvis-send-ready' : ''}`}
              style={{
                background: input.trim() ? 'var(--color-accent)' : 'var(--color-bg-tertiary)',
                color: input.trim() ? 'var(--color-on-accent)' : 'var(--color-text-tertiary)',
              }}
              title="Send message"
            >
              <Send size={16} />
            </button>
          </div>
        )}
      </div>
      <div className="flex items-center justify-center mt-2 text-[11px]" style={{ color: 'var(--color-text-tertiary)' }}>
        <span>
          <kbd className="font-mono">Enter</kbd> to send &middot;{' '}
          <kbd className="font-mono">Shift+Enter</kbd> for new line
        </span>
      </div>
      </>}
    </div>
  );
}
