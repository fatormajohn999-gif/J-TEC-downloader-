import React, { useState, useEffect, useCallback } from 'react';
import {
  Download,
  HardDrive,
  Bell,
  Clipboard,
  Film,
  Palette,
  Info,
  Trash2,
  RefreshCw,
  Loader2,
  ArrowDownToLine,
  AlertTriangle,
  X,
  Compass,
  Server,
  CheckCircle2,
  AlertCircle,
  Check,
  Activity,
  Copy,
} from 'lucide-react';
import {
  AccentTheme,
  AppSettings,
  AppUpdateInfo,
  FileNameStyle,
  FloatingOpacity,
  FloatingSize,
  MobileDataPromptMb,
  UpdateProgressEvent,
} from '../types';
import { VideoDownloader, SystemChecksResult, StorageUsageResult } from '../plugins/videoDownloader';
import {
  checkForAppUpdate,
  getLastUpdateCheckTime,
  setSkippedUpdateVersion,
  getCachedUpdateInfo,
} from '../services/updateService';
import {
  validateBackendUrl,
  testDirectBackendConnection,
  DirectConnectionState,
  NetworkDiagnosticEntry,
  getRecentErrorDiagnostics,
  mergeErrorDiagnostics,
  formatDiagnosticsReport,
  formatDiagnosticTransportLabel,
  formatErrorCategoryLabel,
} from '../services/api';
import { Capacitor } from '@capacitor/core';

interface SettingsScreenProps {
  settings: AppSettings;
  onUpdateSettings: (newSettings: AppSettings) => void;
  onUpdateAvailableChange?: (available: boolean) => void;
  onOpenSetupGuide?: () => void;
}

const ACCENT_OPTIONS: Array<{ id: AccentTheme; label: string; dotColor: string }> = [
  { id: 'orange', label: 'Orange', dotColor: '#FF5722' },
  { id: 'purple', label: 'Purple', dotColor: '#a855f7' },
  { id: 'green', label: 'Green', dotColor: '#10b981' },
  { id: 'amber', label: 'Amber', dotColor: '#f59e0b' },
  { id: 'red', label: 'Red', dotColor: '#ef4444' },
];

const MOBILE_LIMIT_OPTIONS: Array<{ id: MobileDataPromptMb; label: string }> = [
  { id: 'off', label: 'Off' },
  { id: 50, label: '50 MB' },
  { id: 100, label: '100 MB' },
  { id: 200, label: '200 MB' },
];

const FILE_NAME_STYLE_OPTIONS: Array<{ id: FileNameStyle; label: string }> = [
  { id: 'title_platform', label: 'Title [Platform] (Default)' },
  { id: 'platform_title_date', label: 'Platform - Title - Date' },
  { id: 'title_only', label: 'Title only' },
];

const PLAYER_SPEED_OPTIONS: Array<{ value: 0.5 | 1 | 1.5 | 2; label: string }> = [
  { value: 0.5, label: '0.5x' },
  { value: 1, label: '1x' },
  { value: 1.5, label: '1.5x' },
  { value: 2, label: '2x' },
];

const FLOATING_SIZE_OPTIONS: Array<{ id: FloatingSize; label: string }> = [
  { id: 'small', label: 'Small' },
  { id: 'medium', label: 'Medium' },
  { id: 'large', label: 'Large' },
];

const FLOATING_OPACITY_OPTIONS: Array<{ value: FloatingOpacity; label: string }> = [
  { value: 30, label: '30%' },
  { value: 45, label: '45%' },
  { value: 70, label: '70%' },
  { value: 100, label: '100%' },
];

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  const kb = bytes / 1024;
  return `${kb.toFixed(0)} KB`;
}

export const SettingsScreen: React.FC<SettingsScreenProps> = ({
  settings,
  onUpdateSettings,
  onUpdateAvailableChange,
  onOpenSetupGuide,
}) => {
  const isNative = Capacitor.isNativePlatform();

  // Single Direct Backend Server state
  const [backendUrlInput, setBackendUrlInput] = useState<string>(settings.backendUrl || '');
  const [backendSavedMsg, setBackendSavedMsg] = useState<string | null>(null);
  const [backendSaveError, setBackendSaveError] = useState<string | null>(null);
  const [connState, setConnState] = useState<DirectConnectionState>('idle');
  const [connMessage, setConnMessage] = useState<string>('');
  const [connLatencyMs, setConnLatencyMs] = useState<number | null>(null);
  const [lastConnectedAt, setLastConnectedAt] = useState<number | undefined>(settings.lastConnectedAt);
  const [isTestingBackend, setIsTestingBackend] = useState<boolean>(false);
  const connAbortRef = React.useRef<AbortController | null>(null);

  // Connection Diagnostics state (last 20 errors; preserves legacy logs)
  const [diagnosticErrors, setDiagnosticErrors] = useState<NetworkDiagnosticEntry[]>([]);
  const [isLoadingDiagnostics, setIsLoadingDiagnostics] = useState<boolean>(false);
  const [diagnosticsCopied, setDiagnosticsCopied] = useState<boolean>(false);
  const [diagnosticsCopyError, setDiagnosticsCopyError] = useState<string | null>(null);

  const loadDiagnostics = useCallback(async () => {
    setIsLoadingDiagnostics(true);
    try {
      const structured = getRecentErrorDiagnostics(20);
      const nativeRes = await VideoDownloader.getNetworkLog().catch(() => ({ log: '' }));
      const merged = mergeErrorDiagnostics(structured, nativeRes?.log || '', 20);
      setDiagnosticErrors(merged);
    } finally {
      setIsLoadingDiagnostics(false);
    }
  }, []);

  const handleCopyDiagnostics = async () => {
    setDiagnosticsCopyError(null);
    const report = formatDiagnosticsReport(diagnosticErrors);
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(report);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = report;
        textarea.setAttribute('readonly', 'true');
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
      }
      setDiagnosticsCopied(true);
      setTimeout(() => setDiagnosticsCopied(false), 2500);
    } catch {
      setDiagnosticsCopyError('Could not copy diagnostics on this device.');
    }
  };

  useEffect(() => {
    setBackendUrlInput(settings.backendUrl || '');
  }, [settings.backendUrl]);

  useEffect(() => {
    setLastConnectedAt(settings.lastConnectedAt);
  }, [settings.lastConnectedAt]);

  useEffect(() => {
    return () => {
      connAbortRef.current?.abort();
    };
  }, []);

  // Appearance state
  const [accentColor, setAccentColor] = useState<AccentTheme>(settings.accentColor || 'orange');
  const [reduceAnimations, setReduceAnimations] = useState<boolean>(Boolean(settings.reduceAnimations));
  const [hideInRecents, setHideInRecents] = useState<boolean>(Boolean(settings.hideInRecents));

  // Downloads state
  const [defaultQuality, setDefaultQuality] = useState(settings.defaultQuality || 'best');
  const [dataSaver, setDataSaver] = useState<boolean>(Boolean(settings.dataSaver));
  const [mobileDataPromptMb, setMobileDataPromptMb] = useState<MobileDataPromptMb>(settings.mobileDataPromptMb ?? 'off');
  const [fallbackToBestQuality, setFallbackToBestQuality] = useState<boolean>(settings.fallbackToBestQuality ?? true);
  const [fileNameStyle, setFileNameStyle] = useState<FileNameStyle>(settings.fileNameStyle || 'title_platform');
  const [autoDownloadOnPaste, setAutoDownloadOnPaste] = useState(settings.autoDownloadOnPaste ?? false);

  // Floating Quick-Download Button settings
  const [isBubbleActive, setIsBubbleActive] = useState(settings.floatingBubbleEnabled || false);
  const [floatingSide, setFloatingSide] = useState<'left' | 'right'>(settings.floatingSide || 'right');
  const [floatingSize, setFloatingSize] = useState<FloatingSize>(settings.floatingSize || 'medium');
  const [floatingOpacity, setFloatingOpacity] = useState<FloatingOpacity>(settings.floatingOpacity ?? 45);
  const [floatingAutoClear, setFloatingAutoClear] = useState(settings.floatingAutoClear ?? true);
  const [floatingVibrate, setFloatingVibrate] = useState(settings.floatingVibrate ?? true);
  const [floatingHideInsideApp, setFloatingHideInsideApp] = useState(settings.floatingHideInsideApp ?? true);
  const [isTestingTab, setIsTestingTab] = useState(false);
  const [isAddingTile, setIsAddingTile] = useState(false);

  // Notifications & Clipboard state
  const [notifyDownloadFinish, setNotifyDownloadFinish] = useState<boolean>(settings.notifyDownloadFinish ?? true);
  const [notifyDownloadFail, setNotifyDownloadFail] = useState<boolean>(settings.notifyDownloadFail ?? true);
  const [autoDetectClipboard, setAutoDetectClipboard] = useState(settings.autoDetectClipboard ?? true);
  const [systemChecks, setSystemChecks] = useState<SystemChecksResult>({
    overlayGranted: false,
    notificationsGranted: false,
    mediaGranted: false,
    installUpdatesGranted: false,
    batteryUnrestricted: false,
    floatingServiceRunning: false,
  });

  // Playback state
  const [playerDefaultSpeed, setPlayerDefaultSpeed] = useState<0.5 | 1 | 1.5 | 2>(settings.playerDefaultSpeed ?? 1);
  const [playerDefaultFitMode, setPlayerDefaultFitMode] = useState<'fit' | 'fill'>(settings.playerDefaultFitMode || 'fit');
  const [playerResumePlayback, setPlayerResumePlayback] = useState<boolean>(settings.playerResumePlayback ?? true);
  const [playerKeepScreenOn, setPlayerKeepScreenOn] = useState<boolean>(settings.playerKeepScreenOn ?? true);
  const [playerAutoPip, setPlayerAutoPip] = useState<boolean>(settings.playerAutoPip ?? true);
  const [playerGesturesEnabled, setPlayerGesturesEnabled] = useState<boolean>(settings.playerGesturesEnabled ?? true);
  const [autoPlayNext, setAutoPlayNext] = useState(settings.autoPlayNext ?? true);
  const [repeatMode, setRepeatMode] = useState<'off' | 'one' | 'all'>(settings.repeatMode || 'off');

  // Storage usage state
  const [storageUsage, setStorageUsage] = useState<StorageUsageResult>({
    videoBytes: 0,
    videoCount: 0,
    photoBytes: 0,
    photoCount: 0,
    audioBytes: 0,
    audioCount: 0,
    totalBytes: 0,
  });
  const [isClearingCache, setIsClearingCache] = useState(false);
  const [cacheClearMsg, setCacheClearMsg] = useState<string | null>(null);

  // App Updates state
  const [installedVersion, setInstalledVersion] = useState<{ versionName: string; versionCode: number }>({
    versionName: '1.0.0',
    versionCode: 1,
  });
  const [updateStatus, setUpdateStatus] = useState<'idle' | 'checking' | 'up_to_date' | 'update_available' | 'error'>('idle');
  const [updateInfo, setUpdateInfo] = useState<AppUpdateInfo | null>(() => getCachedUpdateInfo());
  const [lastCheckedTime, setLastCheckedTime] = useState<number>(() => getLastUpdateCheckTime());
  const [updateErrorMessage, setUpdateErrorMessage] = useState<string>('');
  const [autoCheckUpdates, setAutoCheckUpdates] = useState<boolean>(settings.autoCheckUpdates ?? true);
  const [isSkipped, setIsSkipped] = useState<boolean>(false);
  const [isDownloadingUpdate, setIsDownloadingUpdate] = useState<boolean>(false);
  const [downloadProgress, setDownloadProgress] = useState<UpdateProgressEvent>({
    percent: 0,
    bytesDownloaded: 0,
    totalBytes: 0,
    formattedMb: '0 MB',
  });

  // Clean consumer confirmation modal
  const [modalState, setModalState] = useState<{
    isOpen: boolean;
    title: string;
    message: string;
    isError?: boolean;
    actionLabel?: string;
    cancelLabel?: string;
    onAction?: () => void;
    onCancel?: () => void;
  }>({
    isOpen: false,
    title: '',
    message: '',
  });

  const refreshSystemState = useCallback(async () => {
    try {
      const [checksRes, usageRes] = await Promise.all([
        VideoDownloader.getSystemChecks().catch(() => null),
        VideoDownloader.getStorageUsage().catch(() => null),
      ]);
      if (checksRes) {
        setSystemChecks(checksRes);
        setIsBubbleActive(Boolean(checksRes.floatingServiceRunning));
      }
      if (usageRes && typeof usageRes.totalBytes === 'number') {
        setStorageUsage(usageRes);
      }
    } catch {}
  }, []);

  useEffect(() => {
    refreshSystemState();
    loadDiagnostics();
    VideoDownloader.getAppVersion()
      .then((ver) => {
        if (ver?.versionCode) setInstalledVersion(ver);
      })
      .catch(() => {});
    performUpdateCheck(false);

    const onFocus = () => {
      refreshSystemState();
      loadDiagnostics();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refreshSystemState, loadDiagnostics]);

  const performUpdateCheck = async (force: boolean) => {
    setUpdateStatus('checking');
    setUpdateErrorMessage('');
    try {
      const res = await checkForAppUpdate(force);
      setLastCheckedTime(res.lastCheckedTime);
      setInstalledVersion({
        versionName: res.installedVersionName,
        versionCode: res.installedVersionCode,
      });
      setUpdateInfo(res.updateInfo);
      setIsSkipped(res.isSkipped);

      if (res.hasUpdate && !res.isSkipped) {
        setUpdateStatus('update_available');
        if (onUpdateAvailableChange) onUpdateAvailableChange(true);
      } else if (res.hasUpdate && res.isSkipped) {
        setUpdateStatus('update_available');
        if (onUpdateAvailableChange) onUpdateAvailableChange(false);
      } else if (res.error) {
        setUpdateStatus('error');
        setUpdateErrorMessage(res.error);
        if (onUpdateAvailableChange) onUpdateAvailableChange(false);
      } else {
        setUpdateStatus('up_to_date');
        if (onUpdateAvailableChange) onUpdateAvailableChange(false);
      }
    } catch (err: any) {
      setUpdateStatus('error');
      setUpdateErrorMessage(err?.message || 'Could not check for updates');
    }
  };

  const handleStartDownloadUpdate = async () => {
    if (!updateInfo || !updateInfo.downloadUrl) return;
    setIsDownloadingUpdate(true);
    setDownloadProgress({
      percent: 0,
      bytesDownloaded: 0,
      totalBytes: updateInfo.sizeBytes || 0,
      formattedMb: '0 MB',
    });

    let progressHandle: any = null;
    try {
      progressHandle = await VideoDownloader.addListener('updateProgress', (ev) => {
        setDownloadProgress(ev);
      });

      const res = await VideoDownloader.downloadAndInstallUpdate({
        url: updateInfo.downloadUrl,
        size: updateInfo.sizeBytes,
      });

      if (res && res.needPermission) {
        setModalState({
          isOpen: true,
          title: 'Install Permission Needed',
          message: res.message || 'Enable "Allow from this source", then return and tap Download & Install again.',
          actionLabel: 'OK',
          onAction: () => setModalState((prev) => ({ ...prev, isOpen: false })),
        });
      }
    } catch (err: any) {
      setModalState({
        isOpen: true,
        title: 'Update Failed',
        message: err?.message || 'Could not download or install this update.',
        isError: true,
        actionLabel: 'Close',
        onAction: () => setModalState((prev) => ({ ...prev, isOpen: false })),
      });
    } finally {
      setIsDownloadingUpdate(false);
      if (progressHandle && typeof progressHandle.remove === 'function') {
        try {
          progressHandle.remove();
        } catch {}
      }
    }
  };

  const handleSkipVersion = () => {
    if (updateInfo) {
      setSkippedUpdateVersion(updateInfo.versionCode);
      setIsSkipped(true);
      if (onUpdateAvailableChange) onUpdateAvailableChange(false);
    }
  };

  const persistSettings = (overrides?: Partial<AppSettings>) => {
    const updated: AppSettings = {
      ...settings,
      defaultQuality,
      dataSaver,
      mobileDataPromptMb,
      fallbackToBestQuality,
      fileNameStyle,
      autoDownloadOnPaste,
      notifyDownloadFinish,
      notifyDownloadFail,
      autoDetectClipboard,
      playerDefaultSpeed,
      playerDefaultFitMode,
      playerResumePlayback,
      playerKeepScreenOn,
      playerAutoPip,
      playerGesturesEnabled,
      autoPlayNext,
      repeatMode,
      floatingBubbleEnabled: isBubbleActive,
      floatingSide,
      floatingSize,
      floatingOpacity,
      floatingAutoClear,
      floatingVibrate,
      floatingHideInsideApp,
      hideInRecents,
      autoCheckUpdates,
      accentColor,
      reduceAnimations,
      ...overrides,
    };
    onUpdateSettings(updated);
  };

  const handleSaveBackendUrl = () => {
    setBackendSavedMsg(null);
    setBackendSaveError(null);
    const trimmed = backendUrlInput.trim();
    const validation = validateBackendUrl(trimmed);
    if (!validation.valid) {
      setBackendSaveError(validation.error || 'Please enter a valid HTTPS backend URL.');
      return;
    }
    const normalized = validation.normalizedUrl;
    const isSameAsSaved = normalized === (settings.backendUrl || '').trim();
    setBackendUrlInput(normalized);
    const nextConnectedAt = isSameAsSaved ? lastConnectedAt : undefined;
    if (!isSameAsSaved) {
      setLastConnectedAt(undefined);
      setConnState('idle');
      setConnMessage('');
      setConnLatencyMs(null);
    }
    persistSettings({
      backendUrl: normalized,
      gatewayUrl: '',
      backupBackendUrl: '',
      autoSwitchToBackup: false,
      keepBackupAwake: false,
      lastConnectedAt: nextConnectedAt,
    });
    setBackendSavedMsg('Saved locally on this device.');
    setTimeout(() => setBackendSavedMsg(null), 3500);
  };

  const handleTestBackendConnection = async () => {
    setBackendSaveError(null);
    setBackendSavedMsg(null);
    const validation = validateBackendUrl(backendUrlInput);
    if (!validation.valid) {
      setConnState('invalid_url');
      setConnMessage(validation.error || 'Please enter a valid HTTPS backend URL.');
      setConnLatencyMs(null);
      return;
    }

    connAbortRef.current?.abort();
    const controller = new AbortController();
    connAbortRef.current = controller;

    setIsTestingBackend(true);
    setConnState('connecting');
    setConnMessage('Connecting to server...');
    setConnLatencyMs(null);

    try {
      const result = await testDirectBackendConnection(validation.normalizedUrl, {
        initialTimeoutMs: 10_000,
        maxWakeDurationMs: 90_000,
        signal: controller.signal,
        onProgress: (p) => {
          setConnState(p.state);
          setConnMessage(p.message);
        },
      });
      setConnState(result.state);
      setConnMessage(result.message);
      setConnLatencyMs(result.ok ? result.latencyMs : null);
      if (result.ok) {
        // Persist lastConnectedAt only when this matches the saved URL; never erase saved URL on failure
        if (result.normalizedUrl === (settings.backendUrl || '').trim()) {
          setLastConnectedAt(result.checkedAt);
          persistSettings({ lastConnectedAt: result.checkedAt });
        }
      }
    } finally {
      if (connAbortRef.current === controller) {
        connAbortRef.current = null;
      }
      setIsTestingBackend(false);
      loadDiagnostics();
    }
  };

  const handleCancelConnectionTest = () => {
    connAbortRef.current?.abort();
    setIsTestingBackend(false);
    setConnState('idle');
    setConnMessage('Connection test cancelled.');
  };

  const formatConnectionTimestamp = (ts?: number): string => {
    if (!ts || ts <= 0) return 'Never';
    const diffSec = Math.floor((Date.now() - ts) / 1000);
    if (diffSec < 60) return 'Just now';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    return new Date(ts).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  };

  const connectionStatusLabel = (() => {
    switch (connState) {
      case 'connecting':
        return 'Connecting...';
      case 'waking':
        return 'Waking server';
      case 'online':
        return 'Connected';
      case 'no_internet':
        return 'No internet';
      case 'dns_failure':
        return 'DNS failure';
      case 'timeout':
        return 'Connection timeout';
      case 'sleeping':
        return 'Server sleeping';
      case 'auth_error':
        return 'Authentication failed';
      case 'http_error':
        return 'Server error';
      case 'invalid_url':
        return 'Invalid backend URL';
      default:
        return settings.backendUrl ? 'Not tested' : 'Not configured';
    }
  })();

  const connectionStatusTone = (() => {
    switch (connState) {
      case 'online':
        return 'text-emerald-400';
      case 'connecting':
      case 'waking':
      case 'sleeping':
        return 'text-amber-400';
      case 'no_internet':
      case 'dns_failure':
      case 'timeout':
      case 'auth_error':
      case 'http_error':
      case 'invalid_url':
        return 'text-red-400';
      default:
        return 'text-neutral-400';
    }
  })();

  const handleToggleBubble = async () => {
    try {
      if (!isBubbleActive) {
        const perm = await VideoDownloader.hasOverlayPermission();
        if (!perm.granted) {
          await VideoDownloader.requestOverlayPermission();
          setModalState({
            isOpen: true,
            title: 'Permission Needed',
            message: 'Please allow "Display over other apps", then turn on the floating quick-download button again.',
            actionLabel: 'OK',
            onAction: () => setModalState((prev) => ({ ...prev, isOpen: false })),
          });
          return;
        }
        const res = await VideoDownloader.startBubble();
        if (res.status === 'no_permission') {
          setModalState({
            isOpen: true,
            title: 'Permission Needed',
            message: 'Please allow "Display over other apps" in Android settings first.',
            actionLabel: 'OK',
            onAction: () => setModalState((prev) => ({ ...prev, isOpen: false })),
          });
          return;
        }
        setIsBubbleActive(true);
        persistSettings({ floatingBubbleEnabled: true });
      } else {
        await VideoDownloader.stopBubble();
        setIsBubbleActive(false);
        persistSettings({ floatingBubbleEnabled: false });
      }
      refreshSystemState();
    } catch (e: any) {
      setModalState({
        isOpen: true,
        title: 'Could Not Start',
        message: e?.message || 'Unable to change floating button state.',
        isError: true,
        actionLabel: 'Close',
        onAction: () => setModalState((prev) => ({ ...prev, isOpen: false })),
      });
    }
  };

  const handleAddToQuickSettings = async () => {
    setIsAddingTile(true);
    try {
      const res = await VideoDownloader.requestAddQuickTile();
      if (res?.supported && res.result === 'added') {
        setModalState({
          isOpen: true,
          title: 'Quick Settings Tile Added',
          message: 'You can now turn the quick-download button on or off from your notification shade.',
          actionLabel: 'OK',
          onAction: () => setModalState((prev) => ({ ...prev, isOpen: false })),
        });
      } else if (res?.supported && res.result === 'already_added') {
        setModalState({
          isOpen: true,
          title: 'Already Added',
          message: 'The OmniDrop Tab tile is already in your Android Quick Settings.',
          actionLabel: 'OK',
          onAction: () => setModalState((prev) => ({ ...prev, isOpen: false })),
        });
      } else {
        setModalState({
          isOpen: true,
          title: 'Add Quick Settings Tile',
          message: 'Pull down your notification panel twice, tap Edit, and drag the OmniDrop Tab tile into your Quick Settings.',
          actionLabel: 'Got it',
          onAction: () => setModalState((prev) => ({ ...prev, isOpen: false })),
        });
      }
    } catch {
      setModalState({
        isOpen: true,
        title: 'Add Quick Settings Tile',
        message: 'Pull down Quick Settings, tap Edit, and add the OmniDrop Tab tile.',
        actionLabel: 'OK',
        onAction: () => setModalState((prev) => ({ ...prev, isOpen: false })),
      });
    } finally {
      setIsAddingTile(false);
    }
  };

  const handleClearMetadataCache = () => {
    setModalState({
      isOpen: true,
      title: 'Clear Thumbnail Cache',
      message: 'Remove cached preview thumbnails and titles? Your saved videos and photos will stay safe.',
      actionLabel: 'Clear Cache',
      cancelLabel: 'Cancel',
      onCancel: () => setModalState((prev) => ({ ...prev, isOpen: false })),
      onAction: async () => {
        setModalState((prev) => ({ ...prev, isOpen: false }));
        setIsClearingCache(true);
        setCacheClearMsg(null);
        try {
          await VideoDownloader.clearMetadataCache();
          try {
            localStorage.removeItem('omnidrop_metadata_cache');
          } catch {}
          setCacheClearMsg('Thumbnail cache cleared.');
          setTimeout(() => setCacheClearMsg(null), 3000);
        } catch {
          setCacheClearMsg('Thumbnail cache cleared.');
        } finally {
          setIsClearingCache(false);
        }
      },
    });
  };

  const formatLastChecked = (timeMs: number): string => {
    if (!timeMs || timeMs <= 0) return 'Never';
    const diffSec = Math.floor((Date.now() - timeMs) / 1000);
    if (diffSec < 60) return 'Just now';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    return new Date(timeMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  };

  const renderToggle = (
    label: string,
    description: string,
    checked: boolean,
    onChange: () => void
  ) => (
    <div className="flex items-center justify-between gap-3 py-2.5 border-b border-white/[0.06] last:border-0">
      <div className="min-w-0">
        <div className="text-sm font-medium text-white">{label}</div>
        <div className="text-xs text-neutral-400 mt-0.5 leading-snug">{description}</div>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={onChange}
        className={`relative w-11 h-6 rounded-full transition-colors shrink-0 ${
          checked ? 'bg-accent' : 'bg-neutral-700'
        }`}
      >
        <span
          className={`block w-4.5 h-4.5 rounded-full bg-white shadow transition-transform ${
            checked ? 'translate-x-5.5' : 'translate-x-1'
          }`}
        />
      </button>
    </div>
  );

  return (
    <div className="space-y-4 pb-28">
      <div className="pt-1 px-0.5">
        <h2 className="text-lg font-bold text-white">Settings</h2>
      </div>

      {/* 0. BACKEND SERVER (Single Direct Backend) */}
      <section className="vis-surface rounded-2xl p-4 space-y-3">
        <div className="flex items-center justify-between gap-2 pb-2 border-b border-white/[0.06]">
          <div className="flex items-center gap-2 min-w-0">
            <Server className="w-4 h-4 text-accent shrink-0" />
            <h3 className="text-sm font-bold text-white truncate">Backend Server</h3>
          </div>
          <span className={`text-xs font-medium shrink-0 ${connectionStatusTone}`}>
            {connectionStatusLabel}
          </span>
        </div>

        <div className="space-y-2.5">
          <div>
            <label htmlFor="backend-server-url" className="block text-sm font-medium text-white mb-1">
              Backend URL
            </label>
            <p className="text-xs text-neutral-400 mb-2 leading-snug">
              Paste your HTTPS downloader server URL (for example your Render service URL).
            </p>
            <input
              id="backend-server-url"
              type="url"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={backendUrlInput}
              onChange={(e) => {
                setBackendUrlInput(e.target.value);
                if (backendSaveError) setBackendSaveError(null);
                if (backendSavedMsg) setBackendSavedMsg(null);
                if (connState !== 'idle' && !isTestingBackend) {
                  setConnState('idle');
                  setConnMessage('');
                  setConnLatencyMs(null);
                }
              }}
              placeholder="https://your-service.onrender.com"
              className="vis-input w-full px-3.5 py-2.5 rounded-xl text-sm"
            />
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleSaveBackendUrl}
              className="vis-btn flex-1 py-2.5 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5"
            >
              <Check className="w-3.5 h-3.5" />
              <span>Save</span>
            </button>
            {isTestingBackend ? (
              <button
                type="button"
                onClick={handleCancelConnectionTest}
                className="vis-btn-secondary flex-1 py-2.5 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5"
              >
                <X className="w-3.5 h-3.5" />
                <span>Cancel</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={handleTestBackendConnection}
                className="vis-btn-secondary flex-1 py-2.5 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Test Connection</span>
              </button>
            )}
          </div>

          {backendSavedMsg && (
            <div className="flex items-center gap-2 text-xs text-emerald-400">
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
              <span>{backendSavedMsg}</span>
            </div>
          )}

          {backendSaveError && (
            <div className="p-2.5 rounded-xl bg-red-500/10 border border-red-500/20 flex items-start gap-2 text-xs text-red-300 leading-snug">
              <AlertCircle className="w-3.5 h-3.5 text-red-400 shrink-0 mt-0.5" />
              <span>{backendSaveError}</span>
            </div>
          )}

          {(isTestingBackend || connMessage) && (
            <div
              className={`p-2.5 rounded-xl border flex items-start gap-2 text-xs leading-snug ${
                connState === 'online'
                  ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-300'
                  : connState === 'connecting' || connState === 'waking' || connState === 'sleeping'
                  ? 'bg-amber-500/10 border-amber-500/20 text-amber-200'
                  : connState === 'idle'
                  ? 'bg-white/[0.04] border-white/[0.08] text-neutral-300'
                  : 'bg-red-500/10 border-red-500/20 text-red-300'
              }`}
            >
              {isTestingBackend ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0 mt-0.5" />
              ) : connState === 'online' ? (
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
              ) : (
                <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              )}
              <span>{connMessage}</span>
            </div>
          )}

          <div className="pt-1 flex items-center justify-between text-xs text-neutral-400 border-t border-white/[0.06]">
            <span>Last successful connection</span>
            <span className="text-neutral-200 tabular-nums">
              {formatConnectionTimestamp(lastConnectedAt)}
              {connState === 'online' && connLatencyMs !== null ? ` (${connLatencyMs} ms)` : ''}
            </span>
          </div>
        </div>
      </section>

      {/* 0.5 CONNECTION DIAGNOSTICS */}
      <section className="vis-surface rounded-2xl p-4 space-y-3" aria-label="Connection Diagnostics">
        <div className="flex items-center justify-between gap-2 pb-2 border-b border-white/[0.06]">
          <div className="flex items-center gap-2 min-w-0">
            <Activity className="w-4 h-4 text-accent shrink-0" />
            <h3 className="text-sm font-bold text-white truncate">Connection Diagnostics</h3>
          </div>
          <span className="text-xs text-neutral-400 tabular-nums shrink-0">
            {diagnosticErrors.length}/20
          </span>
        </div>

        <p className="text-xs text-neutral-400 leading-snug">
          Shows the last 20 network and download errors. API keys, passwords, and tokens are excluded.
        </p>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleCopyDiagnostics}
            className="vis-btn-secondary flex-1 py-2 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5"
          >
            {diagnosticsCopied ? (
              <Check className="w-3.5 h-3.5 text-emerald-400" />
            ) : (
              <Copy className="w-3.5 h-3.5 text-accent" />
            )}
            <span>{diagnosticsCopied ? 'Copied Diagnostics' : 'Copy Diagnostics'}</span>
          </button>
          <button
            type="button"
            onClick={loadDiagnostics}
            disabled={isLoadingDiagnostics}
            className="vis-btn-secondary px-3.5 py-2 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-accent ${isLoadingDiagnostics ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>

        {diagnosticsCopyError && (
          <div className="p-2.5 rounded-xl bg-red-500/10 border border-red-500/20 text-xs text-red-300">
            {diagnosticsCopyError}
          </div>
        )}

        {diagnosticErrors.length === 0 ? (
          <div className="p-3 rounded-xl bg-[#1a1a1a] text-xs text-neutral-400">
            No network or download errors recorded yet.
          </div>
        ) : (
          <div className="space-y-2.5 max-h-96 overflow-y-auto pr-0.5">
            {diagnosticErrors.map((entry, idx) => {
              const badgeLabel = formatErrorCategoryLabel(entry);
              const badgeTone =
                entry.errorCategory === 'SERVER_SLEEPING'
                  ? 'bg-amber-500/15 text-amber-300 border-amber-500/25'
                  : 'bg-red-500/15 text-red-300 border-red-500/25';
              const targetDisplay = `${entry.method} ${
                entry.backendUrl ? `${entry.backendUrl}${entry.endpoint}` : entry.endpoint
              }`;
              const formattedTime = (() => {
                const d = new Date(entry.timestamp);
                if (Number.isNaN(d.getTime())) return entry.timestamp;
                return d.toLocaleString([], {
                  month: 'short',
                  day: 'numeric',
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit',
                });
              })();
              return (
                <div
                  key={`${entry.timestamp}-${entry.endpoint}-${entry.status ?? 'err'}-${idx}`}
                  className="p-3 rounded-xl bg-[#181818] border border-white/[0.07] space-y-1.5 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className={`px-2 py-0.5 rounded-md border font-semibold tabular-nums ${badgeTone}`}>
                      {badgeLabel}
                    </span>
                    <span className="text-[11px] text-neutral-400 tabular-nums shrink-0">
                      {formattedTime}
                    </span>
                  </div>

                  <div className="text-neutral-100 leading-snug break-words">
                    {entry.userMessage || badgeLabel}
                  </div>

                  <div className="font-mono text-[11px] text-neutral-300 break-all">
                    {targetDisplay}
                  </div>

                  <div className="grid grid-cols-2 gap-x-3 gap-y-1 pt-1 text-[11px] text-neutral-400 border-t border-white/[0.06]">
                    <div>
                      <span className="text-neutral-500">Source: </span>
                      <span className="text-neutral-200">{entry.failureSource || 'unknown'}</span>
                    </div>
                    <div>
                      <span className="text-neutral-500">Network: </span>
                      <span className="text-neutral-200">{formatDiagnosticTransportLabel(entry.transport)}</span>
                    </div>
                    <div>
                      <span className="text-neutral-500">Reached backend: </span>
                      <span className={entry.reachedBackend ? 'text-emerald-300' : 'text-red-300'}>
                        {entry.reachedBackend ? 'Yes' : 'No'}
                      </span>
                    </div>
                    <div className="tabular-nums">
                      <span className="text-neutral-500">Duration: </span>
                      <span className="text-neutral-200">{entry.totalDurationMs} ms</span>
                    </div>
                  </div>

                  {entry.responseBody && (
                    <div className="mt-1 p-2 rounded-lg bg-[#111111] border border-white/[0.05] font-mono text-[11px] text-neutral-300 break-words">
                      {entry.responseBody}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 1. DOWNLOADS */}
      <section className="vis-surface rounded-2xl p-4 space-y-3">
        <div className="flex items-center gap-2 pb-2 border-b border-white/[0.06]">
          <Download className="w-4 h-4 text-accent" />
          <h3 className="text-sm font-bold text-white">Downloads</h3>
        </div>

        <div className="space-y-3">
          <div>
            <label className="block text-sm font-medium text-white mb-1">
              Default quality
            </label>
            <p className="text-xs text-neutral-400 mb-2">
              Quality used automatically for new downloads.
            </p>
            <select
              value={defaultQuality}
              onChange={(e) => {
                const v = e.target.value;
                setDefaultQuality(v);
                persistSettings({ defaultQuality: v });
              }}
              className="vis-input w-full px-3.5 py-2.5 rounded-xl text-sm"
            >
              <option value="best">Best available (Highest resolution)</option>
              <option value="1080p">1080p Full HD</option>
              <option value="720p">720p HD</option>
              <option value="480p">480p Standard</option>
              <option value="audio">Audio only (MP3)</option>
            </select>
          </div>

          {renderToggle(
            'Save mobile data',
            'Use 720p on mobile data and full quality when on Wi-Fi',
            dataSaver,
            () => {
              const next = !dataSaver;
              setDataSaver(next);
              persistSettings({ dataSaver: next });
            }
          )}

          <div className="py-2 border-b border-white/[0.06] space-y-2">
            <div>
              <div className="text-sm font-medium text-white">Mobile data size alert</div>
              <div className="text-xs text-neutral-400 mt-0.5">
                Ask before downloading large files on cellular data
              </div>
            </div>
            <div className="grid grid-cols-4 gap-1.5 p-1 bg-[#1b1b1b] rounded-xl">
              {MOBILE_LIMIT_OPTIONS.map((opt) => {
                const isSelected = String(mobileDataPromptMb) === String(opt.id);
                return (
                  <button
                    key={String(opt.id)}
                    type="button"
                    onClick={() => {
                      setMobileDataPromptMb(opt.id);
                      persistSettings({ mobileDataPromptMb: opt.id });
                    }}
                    className={`py-2 rounded-lg text-xs font-medium transition tabular-nums ${
                      isSelected ? 'bg-accent text-white font-semibold' : 'text-neutral-400 hover:text-white'
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          {renderToggle(
            'Fallback to best quality',
            'Automatically use the closest available resolution if your chosen quality is missing',
            fallbackToBestQuality,
            () => {
              const next = !fallbackToBestQuality;
              setFallbackToBestQuality(next);
              persistSettings({ fallbackToBestQuality: next });
            }
          )}

          <div className="py-2 border-b border-white/[0.06]">
            <label className="block text-sm font-medium text-white mb-1">
              File naming format
            </label>
            <p className="text-xs text-neutral-400 mb-2">
              How saved videos and audio files are named in your gallery.
            </p>
            <select
              value={fileNameStyle}
              onChange={(e) => {
                const v = e.target.value as FileNameStyle;
                setFileNameStyle(v);
                persistSettings({ fileNameStyle: v });
              }}
              className="vis-input w-full px-3.5 py-2.5 rounded-xl text-sm"
            >
              {FILE_NAME_STYLE_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          {renderToggle(
            'Auto-download after pasting',
            'Start downloading immediately when pasting a valid link',
            autoDownloadOnPaste,
            () => {
              const next = !autoDownloadOnPaste;
              setAutoDownloadOnPaste(next);
              persistSettings({ autoDownloadOnPaste: next });
            }
          )}

          {/* Floating Quick-Download Button */}
          <div className="pt-1 space-y-2.5">
            {renderToggle(
              'Floating quick-download button',
              'Show a small edge tab so you can paste and download links while using other apps',
              isBubbleActive,
              handleToggleBubble
            )}

            {isBubbleActive && (
              <div className="p-3 rounded-xl bg-[#181818] space-y-3">
                <div>
                  <div className="text-xs font-medium text-neutral-300 mb-1.5">Screen edge</div>
                  <div className="grid grid-cols-2 gap-1.5 p-1 bg-[#111111] rounded-xl">
                    {(['left', 'right'] as const).map((side) => (
                      <button
                        key={side}
                        type="button"
                        onClick={() => {
                          setFloatingSide(side);
                          persistSettings({ floatingSide: side });
                        }}
                        className={`py-1.5 rounded-lg text-xs font-medium capitalize ${
                          floatingSide === side ? 'bg-accent text-white' : 'text-neutral-400'
                        }`}
                      >
                        {side}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <div className="text-xs font-medium text-neutral-300 mb-1.5">Button size</div>
                  <div className="grid grid-cols-3 gap-1.5 p-1 bg-[#111111] rounded-xl">
                    {FLOATING_SIZE_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => {
                          setFloatingSize(opt.id);
                          persistSettings({ floatingSize: opt.id });
                        }}
                        className={`py-1.5 rounded-lg text-xs font-medium ${
                          floatingSize === opt.id ? 'bg-accent text-white' : 'text-neutral-400'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <div className="text-xs font-medium text-neutral-300 mb-1.5">Transparency</div>
                  <div className="grid grid-cols-4 gap-1.5 p-1 bg-[#111111] rounded-xl">
                    {FLOATING_OPACITY_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => {
                          setFloatingOpacity(opt.value);
                          persistSettings({ floatingOpacity: opt.value });
                        }}
                        className={`py-1.5 rounded-lg text-xs font-medium tabular-nums ${
                          floatingOpacity === opt.value ? 'bg-accent text-white' : 'text-neutral-400'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {renderToggle(
                  'Vibrate on tap',
                  'Short haptic tap when pulling open the edge drawer',
                  floatingVibrate,
                  () => {
                    const next = !floatingVibrate;
                    setFloatingVibrate(next);
                    persistSettings({ floatingVibrate: next });
                  }
                )}
                {renderToggle(
                  'Auto-clear link after download',
                  'Empty the quick drawer input once a download starts',
                  floatingAutoClear,
                  () => {
                    const next = !floatingAutoClear;
                    setFloatingAutoClear(next);
                    persistSettings({ floatingAutoClear: next });
                  }
                )}
                {renderToggle(
                  'Hide inside OmniDrop',
                  'Only show the floating tab when browsing other apps',
                  floatingHideInsideApp,
                  () => {
                    const next = !floatingHideInsideApp;
                    setFloatingHideInsideApp(next);
                    persistSettings({ floatingHideInsideApp: next });
                  }
                )}

                <div className="flex items-center gap-2 pt-1">
                  <button
                    type="button"
                    disabled={isTestingTab}
                    onClick={() => {
                      setIsTestingTab(true);
                      VideoDownloader.testBubbleNow().catch(() => {});
                      setTimeout(() => setIsTestingTab(false), 3000);
                    }}
                    className="vis-btn-secondary flex-1 py-2 rounded-xl text-xs"
                  >
                    {isTestingTab ? 'Showing Tab...' : 'Preview Tab'}
                  </button>
                  <button
                    type="button"
                    disabled={isAddingTile}
                    onClick={handleAddToQuickSettings}
                    className="vis-btn-secondary flex-1 py-2 rounded-xl text-xs"
                  >
                    {isAddingTile ? 'Adding...' : 'Quick Tile'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* 2. STORAGE */}
      <section className="vis-surface rounded-2xl p-4 space-y-3">
        <div className="flex items-center gap-2 pb-2 border-b border-white/[0.06]">
          <HardDrive className="w-4 h-4 text-accent" />
          <h3 className="text-sm font-bold text-white">Storage</h3>
        </div>

        <div className="grid grid-cols-3 gap-2 text-center">
          <div className="p-2.5 rounded-xl bg-[#1a1a1a]">
            <div className="text-xs text-neutral-400">Videos</div>
            <div className="text-sm font-bold text-white mt-0.5 tabular-nums">
              {formatBytes(storageUsage.videoBytes)}
            </div>
            <div className="text-[11px] text-neutral-500 tabular-nums">{storageUsage.videoCount} files</div>
          </div>
          <div className="p-2.5 rounded-xl bg-[#1a1a1a]">
            <div className="text-xs text-neutral-400">Photos</div>
            <div className="text-sm font-bold text-white mt-0.5 tabular-nums">
              {formatBytes(storageUsage.photoBytes)}
            </div>
            <div className="text-[11px] text-neutral-500 tabular-nums">{storageUsage.photoCount} files</div>
          </div>
          <div className="p-2.5 rounded-xl bg-[#1a1a1a]">
            <div className="text-xs text-neutral-400">Audio</div>
            <div className="text-sm font-bold text-white mt-0.5 tabular-nums">
              {formatBytes(storageUsage.audioBytes)}
            </div>
            <div className="text-[11px] text-neutral-500 tabular-nums">{storageUsage.audioCount} files</div>
          </div>
        </div>

        <div className="flex items-center justify-between px-3.5 py-2.5 rounded-xl bg-[#1a1a1a] text-xs">
          <span className="text-neutral-300">Total space used</span>
          <span className="font-bold text-accent tabular-nums">{formatBytes(storageUsage.totalBytes)}</span>
        </div>

        <div className="flex items-center justify-between gap-3 pt-1">
          <div className="min-w-0">
            <div className="text-sm font-medium text-white">Thumbnail cache</div>
            <div className="text-xs text-neutral-400">Free up space without deleting saved videos or photos</div>
          </div>
          <button
            type="button"
            onClick={handleClearMetadataCache}
            disabled={isClearingCache}
            className="vis-btn-secondary px-3.5 py-2 rounded-xl text-xs text-red-400 flex items-center gap-1.5 shrink-0"
          >
            {isClearingCache ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
            <span>Clear</span>
          </button>
        </div>

        {cacheClearMsg && (
          <div className="p-2.5 rounded-xl bg-emerald-500/10 text-emerald-300 text-xs">{cacheClearMsg}</div>
        )}
      </section>

      {/* 3. NOTIFICATIONS */}
      <section className="vis-surface rounded-2xl p-4 space-y-2">
        <div className="flex items-center gap-2 pb-2 border-b border-white/[0.06]">
          <Bell className="w-4 h-4 text-accent" />
          <h3 className="text-sm font-bold text-white">Notifications</h3>
        </div>

        {renderToggle(
          'Download complete alerts',
          'Show a notification when a video or photo finishes saving',
          notifyDownloadFinish,
          () => {
            const next = !notifyDownloadFinish;
            setNotifyDownloadFinish(next);
            persistSettings({ notifyDownloadFinish: next });
          }
        )}

        {renderToggle(
          'Download failed alerts',
          'Notify you if a download stops due to an error',
          notifyDownloadFail,
          () => {
            const next = !notifyDownloadFail;
            setNotifyDownloadFail(next);
            persistSettings({ notifyDownloadFail: next });
          }
        )}

        {isNative && !systemChecks.notificationsGranted && (
          <div className="pt-2 flex items-center justify-between gap-2">
            <span className="text-xs text-amber-300">Notification permission is currently disabled</span>
            <button
              type="button"
              onClick={() =>
                VideoDownloader.requestNotificationPermission()
                  .then(() => setTimeout(refreshSystemState, 700))
                  .catch(() => {})
              }
              className="vis-btn-secondary px-3 py-1.5 rounded-xl text-xs text-accent shrink-0"
            >
              Enable
            </button>
          </div>
        )}

        {isNative && !systemChecks.batteryUnrestricted && (
          <div className="pt-2 border-t border-white/[0.06] flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-sm font-medium text-white">Background downloads</div>
              <div className="text-xs text-neutral-400">Allow unrestricted battery use so active downloads stay uninterrupted</div>
            </div>
            <button
              type="button"
              onClick={() =>
                VideoDownloader.requestBatteryUnrestricted()
                  .then(() => setTimeout(refreshSystemState, 700))
                  .catch(() => {})
              }
              className="vis-btn-secondary px-3 py-1.5 rounded-xl text-xs text-accent shrink-0"
            >
              Allow
            </button>
          </div>
        )}
      </section>

      {/* 4. CLIPBOARD */}
      <section className="vis-surface rounded-2xl p-4 space-y-2">
        <div className="flex items-center gap-2 pb-2 border-b border-white/[0.06]">
          <Clipboard className="w-4 h-4 text-accent" />
          <h3 className="text-sm font-bold text-white">Clipboard</h3>
        </div>

        {renderToggle(
          'Detect copied video links',
          'Prompt you automatically when you open the app with a supported video link on your clipboard',
          autoDetectClipboard,
          () => {
            const next = !autoDetectClipboard;
            setAutoDetectClipboard(next);
            persistSettings({ autoDetectClipboard: next });
          }
        )}
      </section>

      {/* 5. PLAYBACK */}
      <section className="vis-surface rounded-2xl p-4 space-y-3">
        <div className="flex items-center gap-2 pb-2 border-b border-white/[0.06]">
          <Film className="w-4 h-4 text-accent" />
          <h3 className="text-sm font-bold text-white">Playback</h3>
        </div>

        <div>
          <div className="text-sm font-medium text-white mb-1.5">Default playback speed</div>
          <div className="grid grid-cols-4 gap-1.5 p-1 bg-[#1b1b1b] rounded-xl">
            {PLAYER_SPEED_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => {
                  setPlayerDefaultSpeed(opt.value);
                  persistSettings({ playerDefaultSpeed: opt.value });
                }}
                className={`py-2 rounded-lg text-xs font-medium tabular-nums ${
                  playerDefaultSpeed === opt.value ? 'bg-accent text-white font-semibold' : 'text-neutral-400'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div>
          <div className="text-sm font-medium text-white mb-1.5">Default video framing</div>
          <div className="grid grid-cols-2 gap-1.5 p-1 bg-[#1b1b1b] rounded-xl">
            {([
              { id: 'fit', label: 'Fit screen' },
              { id: 'fill', label: 'Fill screen' },
            ] as const).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => {
                  setPlayerDefaultFitMode(opt.id);
                  persistSettings({ playerDefaultFitMode: opt.id });
                }}
                className={`py-2 rounded-lg text-xs font-medium ${
                  playerDefaultFitMode === opt.id ? 'bg-accent text-white font-semibold' : 'text-neutral-400'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div>
          <div className="text-sm font-medium text-white mb-1.5">Repeat mode</div>
          <div className="grid grid-cols-3 gap-1.5 p-1 bg-[#1b1b1b] rounded-xl">
            {([
              { id: 'off', label: 'Off' },
              { id: 'one', label: 'Repeat one' },
              { id: 'all', label: 'Repeat all' },
            ] as const).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => {
                  setRepeatMode(opt.id);
                  persistSettings({ repeatMode: opt.id });
                }}
                className={`py-2 rounded-lg text-xs font-medium ${
                  repeatMode === opt.id ? 'bg-accent text-white font-semibold' : 'text-neutral-400'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="pt-1">
          {renderToggle(
            'Auto-play next video',
            'Automatically play the next clip in your list when one finishes',
            autoPlayNext,
            () => {
              const next = !autoPlayNext;
              setAutoPlayNext(next);
              persistSettings({ autoPlayNext: next });
            }
          )}
          {renderToggle(
            'Resume where you left off',
            'Remember playback position for longer videos',
            playerResumePlayback,
            () => {
              const next = !playerResumePlayback;
              setPlayerResumePlayback(next);
              persistSettings({ playerResumePlayback: next });
            }
          )}
          {renderToggle(
            'Keep screen awake while watching',
            'Prevent screen timeout during playback',
            playerKeepScreenOn,
            () => {
              const next = !playerKeepScreenOn;
              setPlayerKeepScreenOn(next);
              persistSettings({ playerKeepScreenOn: next });
            }
          )}
          {renderToggle(
            'Automatic Picture-in-Picture',
            'Shrink video into a mini floating player when leaving the app',
            playerAutoPip,
            () => {
              const next = !playerAutoPip;
              setPlayerAutoPip(next);
              persistSettings({ playerAutoPip: next });
            }
          )}
          {renderToggle(
            'Brightness & volume swipe gestures',
            'Swipe vertically on left or right side of video to adjust levels',
            playerGesturesEnabled,
            () => {
              const next = !playerGesturesEnabled;
              setPlayerGesturesEnabled(next);
              persistSettings({ playerGesturesEnabled: next });
            }
          )}
        </div>
      </section>

      {/* 6. APPEARANCE */}
      <section className="vis-surface rounded-2xl p-4 space-y-3">
        <div className="flex items-center gap-2 pb-2 border-b border-white/[0.06]">
          <Palette className="w-4 h-4 text-accent" />
          <h3 className="text-sm font-bold text-white">Appearance</h3>
        </div>

        <div>
          <div className="text-sm font-medium text-white mb-2">Accent color</div>
          <div className="grid grid-cols-5 gap-1.5">
            {ACCENT_OPTIONS.map((opt) => {
              const isSelected = accentColor === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    setAccentColor(opt.id);
                    persistSettings({ accentColor: opt.id });
                  }}
                  className={`py-2.5 px-1 rounded-xl flex flex-col items-center justify-center gap-1.5 text-[11px] font-medium transition ${
                    isSelected
                      ? 'bg-[#252525] border border-accent text-white font-semibold'
                      : 'bg-[#1a1a1a] border border-transparent text-neutral-400 hover:text-white'
                  }`}
                >
                  <span
                    className="w-3.5 h-3.5 rounded-full"
                    style={{ backgroundColor: opt.dotColor }}
                  />
                  <span>{opt.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {renderToggle(
          'Reduce animations',
          'Skip startup splash and simplify screen transitions',
          reduceAnimations,
          () => {
            const next = !reduceAnimations;
            setReduceAnimations(next);
            persistSettings({ reduceAnimations: next });
          }
        )}

        {renderToggle(
          'Hide preview in recent apps',
          'Hide your screen content in Android app switcher for privacy',
          hideInRecents,
          () => {
            const next = !hideInRecents;
            setHideInRecents(next);
            persistSettings({ hideInRecents: next });
          }
        )}
      </section>

      {/* 7. ABOUT / UPDATES */}
      <section className="vis-surface rounded-2xl p-4 space-y-3">
        <div className="flex items-center justify-between gap-2 pb-2 border-b border-white/[0.06]">
          <div className="flex items-center gap-2">
            <Info className="w-4 h-4 text-accent" />
            <h3 className="text-sm font-bold text-white">App Updates</h3>
          </div>
          <span className="text-xs text-neutral-400 tabular-nums">
            v1.0.{installedVersion.versionCode}
          </span>
        </div>

        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-sm font-medium text-white">
              {updateStatus === 'up_to_date'
                ? 'App is up to date'
                : updateStatus === 'update_available'
                ? `Update available (${updateInfo?.tagName})`
                : updateStatus === 'checking'
                ? 'Checking for updates...'
                : 'Check for new releases'}
            </div>
            <div className="text-xs text-neutral-400 mt-0.5">
              Last checked: {formatLastChecked(lastCheckedTime)}
            </div>
          </div>

          <button
            type="button"
            onClick={() => performUpdateCheck(true)}
            disabled={updateStatus === 'checking' || isDownloadingUpdate}
            className="vis-btn-secondary px-3.5 py-2 rounded-xl text-xs flex items-center gap-1.5 shrink-0"
          >
            {updateStatus === 'checking' ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin text-accent" />
            ) : (
              <RefreshCw className="w-3.5 h-3.5 text-accent" />
            )}
            <span>Check</span>
          </button>
        </div>

        {updateStatus === 'error' && updateErrorMessage && (
          <div className="p-2.5 rounded-xl bg-red-500/10 text-red-300 text-xs flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{updateErrorMessage}</span>
          </div>
        )}

        {updateInfo && updateInfo.versionCode > installedVersion.versionCode && Boolean(updateInfo.downloadUrl) && (
          <div className="p-3.5 rounded-xl bg-[#1a1a1a] border border-white/[0.08] space-y-3">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-white">Version {updateInfo.tagName}</span>
              <span className="text-neutral-400 tabular-nums">
                {updateInfo.sizeBytes > 0 ? `${(updateInfo.sizeBytes / (1024 * 1024)).toFixed(1)} MB` : 'APK'}
              </span>
            </div>

            {isDownloadingUpdate && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-neutral-300">Downloading update...</span>
                  <span className="text-accent font-semibold tabular-nums">
                    {downloadProgress.percent}% ({downloadProgress.formattedMb})
                  </span>
                </div>
                <div className="w-full h-1.5 rounded-full bg-neutral-800 overflow-hidden">
                  <div
                    className="h-full rounded-full bg-accent transition-all duration-150"
                    style={{ width: `${downloadProgress.percent}%` }}
                  />
                </div>
              </div>
            )}

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleStartDownloadUpdate}
                disabled={isDownloadingUpdate}
                className="vis-btn flex-1 py-2.5 rounded-xl text-xs flex items-center justify-center gap-1.5"
              >
                {isDownloadingUpdate ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <ArrowDownToLine className="w-3.5 h-3.5" />
                )}
                <span>{isDownloadingUpdate ? 'Downloading...' : 'Download & Install'}</span>
              </button>

              {!isDownloadingUpdate && !isSkipped && (
                <button
                  type="button"
                  onClick={handleSkipVersion}
                  className="px-3 py-2 text-xs text-neutral-400 hover:text-white"
                >
                  Skip
                </button>
              )}
            </div>
          </div>
        )}

        {renderToggle(
          'Check for updates automatically',
          'Notify you when a new version of OmniDrop is available',
          autoCheckUpdates,
          () => {
            const next = !autoCheckUpdates;
            setAutoCheckUpdates(next);
            persistSettings({ autoCheckUpdates: next });
          }
        )}

        {onOpenSetupGuide && (
          <button
            type="button"
            onClick={onOpenSetupGuide}
            className="vis-btn-secondary w-full py-2.5 rounded-xl text-xs flex items-center justify-center gap-1.5 mt-1"
          >
            <Compass className="w-4 h-4 text-accent" />
            <span>Open Permissions Guide</span>
          </button>
        )}
      </section>

      {/* Consumer Modal Dialog */}
      {modalState.isOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-fade-in">
          <div className="w-full max-w-sm rounded-2xl bg-[#161616] border border-white/[0.1] p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-white">{modalState.title}</h3>
              <button
                type="button"
                onClick={() => setModalState((prev) => ({ ...prev, isOpen: false }))}
                className="w-8 h-8 rounded-full flex items-center justify-center text-neutral-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-neutral-300 leading-relaxed whitespace-pre-line">
              {modalState.message}
            </p>
            <div className="flex items-center justify-end gap-2 pt-1">
              {modalState.cancelLabel && (
                <button
                  type="button"
                  onClick={() => {
                    if (modalState.onCancel) modalState.onCancel();
                    else setModalState((prev) => ({ ...prev, isOpen: false }));
                  }}
                  className="vis-btn-secondary px-4 py-2 rounded-xl text-xs"
                >
                  {modalState.cancelLabel}
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  if (modalState.onAction) modalState.onAction();
                  else setModalState((prev) => ({ ...prev, isOpen: false }));
                }}
                className={`px-4 py-2 rounded-xl text-xs font-semibold ${
                  modalState.isError ? 'bg-red-600 text-white' : 'vis-btn'
                }`}
              >
                {modalState.actionLabel || 'OK'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
