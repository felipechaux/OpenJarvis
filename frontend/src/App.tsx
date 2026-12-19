import { useEffect, useState, useCallback, useRef } from 'react';
import { Routes, Route } from 'react-router';
import { Layout } from './components/Layout';
import { ChatPage } from './pages/ChatPage';
import { DashboardPage } from './pages/DashboardPage';
import { SettingsPage } from './pages/SettingsPage';
import { GetStartedPage } from './pages/GetStartedPage';
import { AgentsPage } from './pages/AgentsPage';
import { DataSourcesPage } from './pages/DataSourcesPage';
import { LogsPage } from './pages/LogsPage';
import { CommandPalette } from './components/CommandPalette';
import { SetupScreen } from './components/SetupScreen';
import { Toaster } from './components/ui/sonner';
import { useAppStore } from './lib/store';
import { fetchModels, fetchServerInfo, fetchSavings, submitSavings, isTauri } from './lib/api';
import { OptInModal } from './components/OptInModal';
import { BootIntro } from './components/BootIntro';
import { useWakeWord } from './hooks/useWakeWord';
import { useMainWindow } from './hooks/useMainWindow';
import { useEarcons, useInteractionEarcons } from './hooks/useEarcons';
import { useNotchBridge } from './hooks/useNotchBridge';
import { useSessionAnnouncements } from './hooks/useSessionAnnouncements';
import { useChatIndexing } from './hooks/useChatIndexing';

const INTRO_PLAYED_KEY = 'jarvis-intro-played';

/// The launch intro plays once per app launch (sessionStorage survives
/// webview reloads, not relaunches), in the main window only; `?intro`
/// forces it, e.g. to preview it in a plain browser.
function shouldPlayIntro(enabled: boolean): boolean {
  if (new URLSearchParams(window.location.search).has('intro')) return true;
  if (!isTauri() || !enabled) return false;
  try {
    if (sessionStorage.getItem(INTRO_PLAYED_KEY)) return false;
    sessionStorage.setItem(INTRO_PLAYED_KEY, '1');
  } catch {
    // storage unavailable — play it
  }
  return true;
}

export default function App() {
  const [setupDone, setSetupDone] = useState(!isTauri());
  const [showIntro, setShowIntro] = useState(() =>
    shouldPlayIntro(useAppStore.getState().settings.bootIntro),
  );
  const endIntro = useCallback(() => setShowIntro(false), []);
  // The reactor has reached the notch: the window hides then, before the
  // intro fades out and would reveal the page under it.
  const [introDocked, setIntroDocked] = useState(false);
  const dockIntro = useCallback(() => setIntroDocked(true), []);
  const handleSetupReady = useCallback(() => setSetupDone(true), []);
  // Setup needs the user (engine choice, error): the window must show.
  const [setupAttention, setSetupAttention] = useState(false);
  const handleSetupAttention = useCallback(() => setSetupAttention(true), []);
  const setModels = useAppStore((s) => s.setModels);
  const setModelsLoading = useAppStore((s) => s.setModelsLoading);
  const setSelectedModel = useAppStore((s) => s.setSelectedModel);
  const selectedModel = useAppStore((s) => s.selectedModel);
  const setServerInfo = useAppStore((s) => s.setServerInfo);
  const setSavings = useAppStore((s) => s.setSavings);
  const settings = useAppStore((s) => s.settings);
  const commandPaletteOpen = useAppStore((s) => s.commandPaletteOpen);
  const setCommandPaletteOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const optInEnabled = useAppStore((s) => s.optInEnabled);
  const optInDisplayName = useAppStore((s) => s.optInDisplayName);
  const optInEmail = useAppStore((s) => s.optInEmail);
  const optInAnonId = useAppStore((s) => s.optInAnonId);
  const optInModalSeen = useAppStore((s) => s.optInModalSeen);
  const optInModalOpen = useAppStore((s) => s.optInModalOpen);
  const setOptInModalOpen = useAppStore((s) => s.setOptInModalOpen);
  const markOptInModalSeen = useAppStore((s) => s.markOptInModalSeen);
  const savings = useAppStore((s) => s.savings);

  // Apply theme class to <html>
  useEffect(() => {
    const root = document.documentElement;
    root.classList.remove('dark', 'light');
    if (settings.theme === 'dark') root.classList.add('dark');
    else if (settings.theme === 'light') root.classList.add('light');
  }, [settings.theme]);

  // Fetch models on mount, retrying until the backend is reachable.
  //
  // When Tauri spawns the Python backend it can take 10–30 s for
  // ``jarvis serve`` to install deps + import + open the port.  The previous
  // single-shot fetch failed in that window, set ``models=[]``, and never
  // retried — leaving the command palette stuck on "No models available"
  // even after the backend came up.  Retry on a backoff and stop once we get
  // a non-empty list.
  useEffect(() => {
    let cancelled = false;
    let attempt = 0;

    const tryFetch = async () => {
      while (!cancelled) {
        try {
          const m = await fetchModels();
          if (cancelled) return;
          if (m.length > 0) {
            setModels(m);
            const ids = new Set(m.map((x) => x.id));
            // Follow the server's configured default (``/v1/info``) whenever
            // it changes — e.g. switching ``default_model`` in config.toml —
            // while keeping the user's own pick until the next change.
            const LAST_DEFAULT_KEY = 'openjarvis-server-default-model';
            let serverDefault = '';
            try {
              serverDefault = (await fetchServerInfo()).model || '';
            } catch {
              // info endpoint unavailable — keep the saved selection
            }
            if (cancelled) return;
            let adoptDefault = false;
            try {
              if (serverDefault && localStorage.getItem(LAST_DEFAULT_KEY) !== serverDefault) {
                localStorage.setItem(LAST_DEFAULT_KEY, serverDefault);
                adoptDefault = true;
              }
            } catch {
              // storage unavailable — skip
            }
            const fallback = serverDefault && ids.has(serverDefault) ? serverDefault : m[0].id;
            if (!selectedModel || !ids.has(selectedModel) || adoptDefault) {
              setSelectedModel(fallback);
            }
            setModelsLoading(false);
            return;
          }
        } catch {
          // backend not ready yet — fall through and retry
        }
        attempt += 1;
        // 1s, 2s, 4s, capped at 8s for steady polling.
        const delay = Math.min(8000, 1000 * 2 ** Math.min(attempt - 1, 3));
        await new Promise((r) => setTimeout(r, delay));
      }
    };

    tryFetch();
    return () => {
      cancelled = true;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Fetch server info
  useEffect(() => {
    fetchServerInfo().then(setServerInfo).catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Poll savings and optionally share to Supabase
  useEffect(() => {
    const refresh = () =>
      fetchSavings()
        .then((data) => {
          setSavings(data);
          if (optInEnabled && optInDisplayName && data) {
            const claudeEntry = data.per_provider.find(
              (p) => p.provider === 'claude-opus-4.6',
            );
            const dollarSavings = claudeEntry ? claudeEntry.total_cost : 0;
            const energySaved = data.per_provider.reduce(
              (sum, p) => sum + (p.energy_wh || 0),
              0,
            );
            const flopsSaved = data.per_provider.reduce(
              (sum, p) => sum + (p.flops || 0),
              0,
            );
            submitSavings({
              anon_id: optInAnonId,
              display_name: optInDisplayName,
              email: optInEmail,
              total_calls: data.total_calls,
              total_tokens: data.total_tokens,
              dollar_savings: dollarSavings,
              energy_wh_saved: energySaved,
              flops_saved: flopsSaved,
              token_counting_version: data.token_counting_version ?? 1,
            });
          }
        })
        .catch(() => {});
    refresh();
    const interval = setInterval(refresh, 30000);
    return () => clearInterval(interval);
  }, [optInEnabled, optInDisplayName, optInAnonId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Show opt-in modal on first visit
  useEffect(() => {
    if (!optInModalSeen) {
      setOptInModalOpen(true);
      markOptInModalSeen();
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const toggleSystemPanel = useAppStore((s) => s.toggleSystemPanel);

  const speechEnabled = useAppStore((s) => s.settings.speechEnabled);
  const live = useAppStore((s) => !!s.liveStatus);
  useWakeWord(setupDone && speechEnabled && !live);
  useMainWindow({ setupDone, setupAttention, introPlaying: showIntro && !introDocked });
  useEarcons();
  useInteractionEarcons();
  useNotchBridge();
  useSessionAnnouncements(setupDone && !live);
  useChatIndexing(setupDone);

  // Global keyboard shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        setCommandPaletteOpen(!commandPaletteOpen);
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'i') {
        e.preventDefault();
        toggleSystemPanel();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [commandPaletteOpen, setCommandPaletteOpen, toggleSystemPanel]);

  // Desktop auto-update check — disabled during local development.
  // Re-enable for production releases by uncommenting below.
  // const updateChecked = useRef(false);
  // useEffect(() => {
  //   if (!isTauri() || updateChecked.current) return;
  //   updateChecked.current = true;
  //   (async () => {
  //     try {
  //       const { check } = await import('@tauri-apps/plugin-updater');
  //       const update = await check();
  //       if (update) {
  //         await update.downloadAndInstall();
  //         const { toast } = await import('sonner');
  //         toast.info('Update ready', {
  //           description: 'A new version has been downloaded. Restart to apply.',
  //           duration: Infinity,
  //           action: {
  //             label: 'Restart Now',
  //             onClick: async () => {
  //               const { relaunch } = await import('@tauri-apps/plugin-process');
  //               await relaunch();
  //             },
  //           },
  //         });
  //       }
  //     } catch {}
  //   })();
  // }, []);

  const intro = showIntro && (
    <BootIntro
      lang={settings.language === 'en' ? 'en' : 'es'}
      sound={settings.earcons}
      onDone={endIntro}
      onDock={dockIntro}
    />
  );

  // The intro keeps one position in the tree across the setup → app switch;
  // moving it would remount it and restart its animation and sound.
  return (
    <>
      {!setupDone ? (
        <SetupScreen onReady={handleSetupReady} onAttention={handleSetupAttention} />
      ) : (
        <>
          <Routes>
            <Route element={<Layout />}>
              <Route index element={<ChatPage />} />
              <Route path="dashboard" element={<DashboardPage />} />
              <Route path="settings" element={<SettingsPage />} />
              <Route path="get-started" element={<GetStartedPage />} />
              <Route path="data-sources" element={<DataSourcesPage />} />
              <Route path="agents" element={<AgentsPage />} />
              <Route path="logs" element={<LogsPage />} />
            </Route>
          </Routes>
          <Toaster position="bottom-right" />
          {commandPaletteOpen && <CommandPalette />}
          {optInModalOpen && (
            <OptInModal onClose={() => setOptInModalOpen(false)} />
          )}
        </>
      )}
      {intro}
    </>
  );
}
