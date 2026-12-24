/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Header } from './components/Header';
import { BottomNav, NavTab } from './components/BottomNav';
import { HomeScreen } from './components/HomeScreen';
import { VideosScreen } from './components/VideosScreen';
import { PhotosScreen } from './components/PhotosScreen';
import { SettingsScreen } from './components/SettingsScreen';
import { AboutScreen } from './components/AboutScreen';
import { ServerWakingBanner } from './components/ServerWakingBanner';
import { ClipboardPromptModal } from './components/ClipboardPromptModal';
import { BootSplash } from './components/BootSplash';
import { FirstRunSetupModal, SETUP_COMPLETED_STORAGE_KEY } from './components/FirstRunSetupModal';
import { DeveloperScreen } from './components/DeveloperScreen';
import { AppSettings, AppUpdateInfo, DownloadHistoryItem, PlatformType } from './types';
import { checkServerHealth, isSupportedUrl, normalizeUrl, getLastDownloadAttribution } from './services/api';
import { sanitizeMediaThumbnailSrc } from './utils/thumbnail';
import { VideoDownloader } from './plugins/videoDownloader';
import {
  checkForAppUpdate,
  getCachedUpdateInfo,
  getSeenWhatsNewTag,
  markWhatsNewSeen,
} from './services/updateService';

const STORAGE_KEY_SETTINGS = 'omnidrop_settings_v1';
const STORAGE_KEY_HISTORY = 'omnidrop_history_v1';

const TAB_ORDER: NavTab[] = ['home', 'videos', 'photos', 'settings', 'about'];

const DEFAULT_SETTINGS: AppSettings = {
  gatewayUrl: '',
  backendUrl: '',
  apiKey: '',
  backupBackendUrl: '',
  backupApiKey: '',
  autoSwitchToBackup: false,
  keepBackupAwake: false,
  defaultQuality: 'best',
  dataSaver: false,
  mobileDataPromptMb: 'off',
  fallbackToBestQuality: true,
  fileNameStyle: 'title_platform',
  notifyDownloadFinish: true,
  notifyDownloadFail: true,
  playerDefaultSpeed: 1,
  playerDefaultFitMode: 'fit',
  playerResumePlayback: true,
  playerKeepScreenOn: true,
  playerAutoPip: true,
  playerGesturesEnabled: true,
  floatingBubbleEnabled: false,
  persistentNotificationEnabled: false,
  autoDetectClipboard: true,
  autoDownloadOnPaste: false,
  autoPlayNext: true,
  repeatMode: 'off',
  floatingSide: 'right',
  floatingSize: 'medium',
  floatingOpacity: 45,
  floatingShowMs: true,
  floatingAutoClear: true,
  floatingVibrate: true,
  floatingHideInsideApp: true,
  hideInRecents: false,
  autoCheckUpdates: true,
  accentColor: 'orange',
  reduceAnimations: false,
};

function applyAppearanceToDom(settings: AppSettings) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const resolvedAccent =
    !settings.accentColor || (settings.accentColor as string) === 'cyan'
      ? 'orange'
      : settings.accentColor;
  root.setAttribute('data-accent', resolvedAccent);
  root.classList.toggle('reduce-motion', Boolean(settings.reduceAnimations));
}

export default function App() {
  const [settings, setSettings] = useState<AppSettings>(() => {
    let loaded = DEFAULT_SETTINGS;
    try {
      const saved = localStorage.getItem(STORAGE_KEY_SETTINGS);
      if (saved) {
        const parsed = JSON.parse(saved);
        // One-time safe migration: preserve existing saved URL, preferring backendUrl over legacy gatewayUrl
        const effectivePrimary = (parsed?.backendUrl || parsed?.gatewayUrl || '').trim();
        loaded = {
          ...DEFAULT_SETTINGS,
          ...parsed,
          gatewayUrl: '',
          backendUrl: effectivePrimary,
          backupBackendUrl: '',
          autoSwitchToBackup: false,
          keepBackupAwake: false,
          accentColor:
            !parsed?.accentColor || parsed.accentColor === 'cyan'
              ? 'orange'
              : parsed.accentColor,
        };
        // Scrub any legacy stored secrets from localStorage
        if (parsed && ('apiKey' in parsed || 'backupApiKey' in parsed)) {
          const { apiKey: _k, backupApiKey: _bk, ...safeRest } = loaded;
          localStorage.setItem(STORAGE_KEY_SETTINGS, JSON.stringify(safeRest));
        }
      }
    } catch {}
    applyAppearanceToDom(loaded);
    return loaded;
  });

  const [showBootSplash, setShowBootSplash] = useState<boolean>(() => !settings.reduceAnimations);
  const [showSetupGuide, setShowSetupGuide] = useState<boolean>(false);
  const [showDeveloperScreen, setShowDeveloperScreen] = useState<boolean>(false);
  const [searchSignal, setSearchSignal] = useState<number>(0);
  const [currentTab, setCurrentTab] = useState<NavTab>('home');
  const prevTabIndexRef = useRef<number>(0);
  const [tabDirection, setTabDirection] = useState<'left' | 'right' | 'none'>('none');

  // Trigger first-run setup wizard automatically after BootSplash finishes on first launch
  useEffect(() => {
    if (!showBootSplash) {
      try {
        if (!localStorage.getItem(SETUP_COMPLETED_STORAGE_KEY)) {
          setShowSetupGuide(true);
        }
      } catch {}
    }
  }, [showBootSplash]);

  const [hasUpdateWaiting, setHasUpdateWaiting] = useState(false);
  const [latestRelease, setLatestRelease] = useState<AppUpdateInfo | null>(() => getCachedUpdateInfo());
  const [seenWhatsNewTag, setSeenWhatsNewTag] = useState<string>(() => getSeenWhatsNewTag());

  const [history, setHistory] = useState<DownloadHistoryItem[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_HISTORY);
      if (saved) return JSON.parse(saved);
    } catch {}
    return [];
  });

  const [isWakingServer, setIsWakingServer] = useState(false);
  const [wakingAttempt, setWakingAttempt] = useState(1);
  const [wakingMessage, setWakingMessage] = useState<string>('Connecting to server.');

  const [pendingUrl, setPendingUrl] = useState<string>('');
  const [detectedClipboardUrl, setDetectedClipboardUrl] = useState<string>('');
  const [notifBanner, setNotifBanner] = useState<string | null>(null);

  // Keep DOM accent + reduce-motion attributes in sync with settings
  useEffect(() => {
    applyAppearanceToDom(settings);
  }, [settings.accentColor, settings.reduceAnimations]);

  // Tab switch with directional transition
  const handleSelectTab = useCallback((nextTab: NavTab) => {
    setCurrentTab((prev: NavTab) => {
      if (prev === nextTab) return prev;
      const oldIdx = TAB_ORDER.indexOf(prev);
      const newIdx = TAB_ORDER.indexOf(nextTab);
      prevTabIndexRef.current = oldIdx;
      setTabDirection(newIdx >= oldIdx ? 'right' : 'left');
      return nextTab;
    });
  }, []);

  const syncNativePrefsPayload = (s: AppSettings) => {
    const primaryUrl = (s.backendUrl || '').trim();
    return {
    gatewayUrl: '',
    backendUrl: primaryUrl,
    apiKey: s.apiKey,
    backupBackendUrl: '',
    backupApiKey: '',
    autoSwitchToBackup: false,
    keepBackupAwake: false,
    defaultQuality: s.defaultQuality,
    autoDownload: true,
    autoDownloadOnPaste: s.autoDownloadOnPaste,
    autoPlayNext: s.autoPlayNext,
    repeatMode: s.repeatMode,
    floatingSide: s.floatingSide,
    floatingSize: s.floatingSize ?? 'medium',
    floatingOpacity: s.floatingOpacity ?? 45,
    floatingShowMs: s.floatingShowMs,
    floatingAutoClear: s.floatingAutoClear ?? true,
    floatingVibrate: s.floatingVibrate ?? true,
    floatingHideInsideApp: s.floatingHideInsideApp ?? true,
    autoCheckUpdates: s.autoCheckUpdates ?? true,
    dataSaver: s.dataSaver ?? false,
    mobileDataPromptMb: String(s.mobileDataPromptMb ?? 'off'),
    fallbackToBestQuality: s.fallbackToBestQuality ?? true,
    fileNameStyle: s.fileNameStyle ?? 'title_platform',
    notifyDownloadFinish: s.notifyDownloadFinish ?? true,
    notifyDownloadFail: s.notifyDownloadFail ?? true,
    playerDefaultSpeed: s.playerDefaultSpeed ?? 1,
    playerDefaultFitMode: s.playerDefaultFitMode ?? 'fit',
    playerResumePlayback: s.playerResumePlayback ?? true,
    playerKeepScreenOn: s.playerKeepScreenOn ?? true,
    playerAutoPip: s.playerAutoPip ?? true,
    playerGesturesEnabled: s.playerGesturesEnabled ?? true,
    hideInRecents: s.hideInRecents ?? false,
    };
  };

  // Persist settings (keep secrets in memory + native storage only, never localStorage)
  const handleUpdateSettings = (newSettings: AppSettings) => {
    const primaryUrl = (newSettings.backendUrl || '').trim();
    const normalizedSettings: AppSettings = {
      ...newSettings,
      gatewayUrl: '',
      backendUrl: primaryUrl,
      backupBackendUrl: '',
      backupApiKey: '',
      autoSwitchToBackup: false,
      keepBackupAwake: false,
    };
    setSettings(normalizedSettings);
    applyAppearanceToDom(normalizedSettings);
    try {
      const { apiKey: _k, backupApiKey: _bk, ...safeToPersist } = normalizedSettings;
      localStorage.setItem(STORAGE_KEY_SETTINGS, JSON.stringify(safeToPersist));
      VideoDownloader.saveNativeSettings(syncNativePrefsPayload(normalizedSettings)).catch(() => {});
    } catch {}
  };

  // Disconnected handler for preserved DeveloperScreen: never allows legacy developer options
  // to override the user's normal Backend Server setting or re-enable gateway/backup routing.
  const handleLegacyDeveloperUpdateSettings = useCallback((_ignored: AppSettings) => {
    // Intentionally isolated from normal single-backend app configuration.
  }, []);

  useEffect(() => {
    (async () => {
      let effective = settings;
      try {
        const nativeCfg = await VideoDownloader.getNativeServerConfig().catch(() => null);
        if (nativeCfg) {
          const nativePrimary = (nativeCfg.backendUrl || '').trim();
          const currentPrimary = (settings.backendUrl || '').trim();
          if (nativePrimary && nativePrimary !== currentPrimary) {
            effective = {
              ...settings,
              gatewayUrl: '',
              backendUrl: nativePrimary,
              backupBackendUrl: '',
              autoSwitchToBackup: false,
              keepBackupAwake: false,
            };
            setSettings(effective);
            const { apiKey: _k, backupApiKey: _bk, ...safeToPersist } = effective;
            try {
              localStorage.setItem(STORAGE_KEY_SETTINGS, JSON.stringify(safeToPersist));
            } catch {}
          }
        }
      } catch {}
      VideoDownloader.saveNativeSettings(syncNativePrefsPayload(effective)).catch(() => {});
    })();

    // Check updates & latest release notes on app open (throttled to at most once per hour)
    checkForAppUpdate(false)
      .then((res) => {
        if (res.updateInfo) {
          setLatestRelease(res.updateInfo);
        }
        if (res.hasUpdate && !res.isSkipped) {
          setHasUpdateWaiting(true);
        }
      })
      .catch(() => {});

    // Auto-start floating tab service on app open if toggle is ON, permission granted, and not running
    if (settings.floatingBubbleEnabled) {
      VideoDownloader.hasOverlayPermission()
        .then((perm) => {
          if (perm.granted) {
            VideoDownloader.isBubbleRunning()
              .then((runningRes) => {
                if (!runningRes.running) {
                  VideoDownloader.startBubble().catch(() => {});
                }
              })
              .catch(() => {});
          }
        })
        .catch(() => {});
    }
  }, []);

  // Listen to native openTab and openSettingsTab events (from notification click / DELETE fallback)
  useEffect(() => {
    let handleSettings: any = null;
    let handleTab: any = null;
    VideoDownloader.addListener('openSettingsTab', () => {
      handleSelectTab('settings');
    })
      .then((h) => {
        handleSettings = h;
      })
      .catch(() => {});

    VideoDownloader.addListener('openTab', (data) => {
      const target = data?.tab as NavTab | undefined;
      if (target && TAB_ORDER.includes(target)) {
        handleSelectTab(target);
      }
      if (data?.message) {
        setNotifBanner(data.message);
      }
    })
      .then((h) => {
        handleTab = h;
      })
      .catch(() => {});

    return () => {
      if (handleSettings && handleSettings.remove) handleSettings.remove();
      if (handleTab && handleTab.remove) handleTab.remove();
    };
  }, [handleSelectTab]);

  const mergeNativeItems = useCallback((nativeItems: DownloadHistoryItem[]) => {
    if (!nativeItems || nativeItems.length === 0) return;
    setHistory((prev) => {
      const merged = [...prev];
      for (const n of nativeItems) {
        const nTime = n.savedAt || n.downloadedAt || Date.now();
        const safeNativeThumb = sanitizeMediaThumbnailSrc(n.thumbnail) ?? '';
        const existingIdx = merged.findIndex((m) => {
          if (m.id && n.id && m.id === n.id) return true;
          const mTime = m.savedAt || m.downloadedAt;
          return m.url === n.url && Math.abs(mTime - nTime) < 3000;
        });
        if (existingIdx < 0) {
          merged.push({
            ...n,
            thumbnail: safeNativeThumb,
            id: n.id || Math.random().toString(36).substring(2, 9),
            downloadedAt: nTime,
            savedAt: nTime,
          });
        } else if (safeNativeThumb && merged[existingIdx].thumbnail !== safeNativeThumb) {
          merged[existingIdx] = {
            ...merged[existingIdx],
            ...n,
            thumbnail: safeNativeThumb,
            downloadedAt: nTime,
            savedAt: nTime,
          };
        }
      }
      merged.sort((a, b) => (b.downloadedAt || 0) - (a.downloadedAt || 0));
      const capped = merged.slice(0, 200);
      try {
        localStorage.setItem(STORAGE_KEY_HISTORY, JSON.stringify(capped));
      } catch {}
      return capped;
    });
  }, []);

  const syncNativeHistory = useCallback(async () => {
    try {
      const res = await VideoDownloader.getNativeHistory();
      if (res && res.history && res.history.length > 0) {
        mergeNativeItems(res.history);
      }
    } catch {}
  }, [mergeNativeItems]);

  useEffect(() => {
    syncNativeHistory();
  }, [syncNativeHistory]);

  useEffect(() => {
    const handleFocus = () => syncNativeHistory();
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') syncNativeHistory();
    };
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [syncNativeHistory]);

  useEffect(() => {
    let handle: any = null;
    (async () => {
      try {
        handle = await VideoDownloader.addListener('nativeDownloadFinished', (entry: any) => {
          if (entry && entry.url) {
            mergeNativeItems([entry]);
          }
        });
      } catch {}
    })();
    return () => {
      if (handle && handle.remove) handle.remove();
    };
  }, [mergeNativeItems]);

  const handleDownloadCompleted = (item: {
    url: string;
    title: string;
    thumbnail: string;
    uploader: string;
    duration: number;
    quality: string;
    platform: PlatformType;
    fileName: string;
  }) => {
    const attr = getLastDownloadAttribution();
    const newItem: DownloadHistoryItem = {
      ...item,
      thumbnail: sanitizeMediaThumbnailSrc(item.thumbnail) ?? '',
      id: Math.random().toString(36).substring(2, 9),
      downloadedAt: Date.now(),
      savedAt: Date.now(),
      workerId: attr?.workerId,
      workerName: attr?.workerName,
      gatewayId: attr?.gatewayId,
      requestId: attr?.requestId,
      durationMs: attr?.durationMs,
      status: 'success',
      mediaType: item.quality === 'audio' ? 'audio' : 'video',
    };
    const updated = [newItem, ...history.filter((h) => h.url !== item.url)].slice(0, 200);
    setHistory(updated);
    try {
      localStorage.setItem(STORAGE_KEY_HISTORY, JSON.stringify(updated));
    } catch {}
  };

  // Background health refresh strictly for the single configured backend URL
  const refreshHealth = useCallback(async () => {
    if (!(settings.backendUrl || '').trim()) return;
    await checkServerHealth(settings).catch(() => null);
  }, [settings]);

  useEffect(() => {
    if (!(settings.backendUrl || '').trim()) return;
    refreshHealth();
    const interval = setInterval(refreshHealth, 60000);
    return () => clearInterval(interval);
  }, [refreshHealth, settings.backendUrl]);

  // Handle Share Target query params (?text=... or ?url=...)
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const sharedText = params.get('text') || params.get('url') || '';
    if (sharedText) {
      window.history.replaceState({}, document.title, window.location.pathname);
      const urlToUse = normalizeUrl(sharedText);
      if (isSupportedUrl(urlToUse)) {
        setPendingUrl(urlToUse);
        handleSelectTab('home');
      }
    }
  }, [handleSelectTab]);

  // Native Capacitor share / bridge intent listener
  useEffect(() => {
    let handle: any = null;
    (async () => {
      try {
        const last = await VideoDownloader.getLastSharedUrl();
        if (last && last.url) {
          const cleanedLast = normalizeUrl(last.url);
          if (isSupportedUrl(cleanedLast)) {
            setPendingUrl(cleanedLast);
            handleSelectTab('home');
          }
        }

        handle = await VideoDownloader.addListener('onUrlReceived', (data) => {
          if (data && data.url) {
            const cleanedIncoming = normalizeUrl(data.url);
            if (isSupportedUrl(cleanedIncoming)) {
              setPendingUrl(cleanedIncoming);
              handleSelectTab('home');
            }
          }
        });
      } catch {}
    })();

    return () => {
      if (handle && handle.remove) handle.remove();
    };
  }, [handleSelectTab]);

  // Auto-detect link in clipboard on app open or window focus
  const checkClipboardForLink = useCallback(async () => {
    if (!settings.autoDetectClipboard) return;
    try {
      if (navigator.clipboard && navigator.clipboard.readText) {
        const clip = await navigator.clipboard.readText();
        if (clip) {
          const link = normalizeUrl(clip);
          if (isSupportedUrl(link) && link !== pendingUrl && link !== detectedClipboardUrl) {
            setDetectedClipboardUrl(link);
          }
        }
      }
    } catch {}
  }, [settings.autoDetectClipboard, pendingUrl, detectedClipboardUrl]);

  useEffect(() => {
    checkClipboardForLink();
    window.addEventListener('focus', checkClipboardForLink);
    return () => window.removeEventListener('focus', checkClipboardForLink);
  }, [checkClipboardForLink]);

  const handleMarkWhatsNewSeen = useCallback((tagName: string) => {
    if (!tagName) return;
    markWhatsNewSeen(tagName);
    setSeenWhatsNewTag(tagName);
  }, []);

  const handleRefreshRelease = useCallback(async () => {
    const res = await checkForAppUpdate(true);
    if (res.updateInfo) {
      setLatestRelease(res.updateInfo);
    }
    if (res.hasUpdate && !res.isSkipped) {
      setHasUpdateWaiting(true);
    }
    return res;
  }, []);

  const hasUnreadWhatsNew = Boolean(
    latestRelease?.tagName && latestRelease.tagName !== seenWhatsNewTag
  );

  const handleHeaderSearch = useCallback(() => {
    if (currentTab !== 'videos' && currentTab !== 'photos') {
      handleSelectTab('videos');
    }
    setSearchSignal((n) => n + 1);
  }, [currentTab, handleSelectTab]);

  const tabTransitionClass =
    settings.reduceAnimations || tabDirection === 'none'
      ? ''
      : tabDirection === 'right'
      ? 'tab-enter-right'
      : 'tab-enter-left';

  return (
    <div className="min-h-screen bg-black text-white flex flex-col font-sans antialiased">
      {/* Clean Boot Splash */}
      {showBootSplash && (
        <BootSplash
          reduceAnimations={Boolean(settings.reduceAnimations)}
          onFinish={() => setShowBootSplash(false)}
        />
      )}

      {/* Top Header */}
      <Header
        onOpenSettings={() => handleSelectTab('settings')}
        onOpenSearch={handleHeaderSearch}
      />

      {/* Main View Area */}
      <main className="flex-1 w-full max-w-md mx-auto px-4 pt-3 overflow-x-clip">
        <ServerWakingBanner isWaking={isWakingServer} attempt={wakingAttempt} message={wakingMessage} />

        {notifBanner && (
          <div className="mb-3 rounded-2xl border border-white/[0.1] bg-[#161616] px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs text-neutral-100">
            <span className="leading-snug">{notifBanner}</span>
            <button
              type="button"
              onClick={() => setNotifBanner(null)}
              className="px-2.5 py-1 rounded-lg bg-white/[0.08] text-white text-xs font-medium hover:bg-white/[0.14] shrink-0"
            >
              OK
            </button>
          </div>
        )}

        <div key={currentTab} className={tabTransitionClass}>
          {currentTab === 'home' && (
            <HomeScreen
              settings={settings}
              onDownloadCompleted={handleDownloadCompleted}
              pendingUrl={pendingUrl}
              onClearPendingUrl={() => setPendingUrl('')}
              onWakeServerStart={() => {
                setIsWakingServer(true);
                setWakingAttempt(1);
                setWakingMessage('Connecting to server.');
              }}
              onWakeServerStatus={(status) => {
                setIsWakingServer(true);
                if (status.attempt > 0) setWakingAttempt(status.attempt);
                if (status.message) setWakingMessage(status.message);
              }}
              onWakeServerEnd={() => {
                setIsWakingServer(false);
                refreshHealth();
              }}
              recentDownloads={history}
            />
          )}

          {currentTab === 'videos' && <VideosScreen externalSearchSignal={searchSignal} />}

          {currentTab === 'photos' && <PhotosScreen externalSearchSignal={searchSignal} />}

          {currentTab === 'settings' && (
            <SettingsScreen
              settings={settings}
              onUpdateSettings={handleUpdateSettings}
              onUpdateAvailableChange={setHasUpdateWaiting}
              onOpenSetupGuide={() => setShowSetupGuide(true)}
            />
          )}

          {currentTab === 'about' && (
            <AboutScreen
              latestRelease={latestRelease}
              hasUnreadWhatsNew={hasUnreadWhatsNew}
              onMarkWhatsNewSeen={handleMarkWhatsNewSeen}
              onRefreshRelease={handleRefreshRelease}
              onOpenDeveloperOptions={() => setShowDeveloperScreen(true)}
            />
          )}
        </div>
      </main>

      {/* Auto-detected clipboard link modal prompt */}
      <ClipboardPromptModal
        detectedUrl={detectedClipboardUrl}
        onConfirm={(url) => {
          setDetectedClipboardUrl('');
          setPendingUrl(url);
          handleSelectTab('home');
        }}
        onDismiss={() => setDetectedClipboardUrl('')}
      />

      {/* First-Run Setup Wizard Modal */}
      <FirstRunSetupModal
        isOpen={showSetupGuide}
        onClose={() => setShowSetupGuide(false)}
      />

      {/* Preserved Developer Screen source (disconnected from normal app backend settings & routing) */}
      <DeveloperScreen
        isOpen={showDeveloperScreen}
        onClose={() => setShowDeveloperScreen(false)}
        settings={settings}
        onUpdateSettings={handleLegacyDeveloperUpdateSettings}
        onRefreshHealth={refreshHealth}
        downloadHistory={history}
      />

      {/* Bottom Navigation */}
      <BottomNav
        currentTab={currentTab}
        onSelectTab={handleSelectTab}
        hasUpdate={hasUpdateWaiting}
        hasUnreadWhatsNew={hasUnreadWhatsNew}
      />
    </div>
  );
}
