import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  X,
  ShieldCheck,
  Server,
  Activity,
  Gauge,
  RefreshCw,
  Loader2,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  Copy,
  Trash2,
  RotateCcw,
  Info,
} from 'lucide-react';
import { Capacitor } from '@capacitor/core';
import { AppSettings, ServerHealthProbe, SpeedTestResult } from '../types';
import {
  AuthServerCandidate,
  checkServerHealth,
  executeDevApiRequest,
  getSpeedTestHistory,
  getStickyActiveServer,
  getStickyActiveServerRemainingMs,
  performServerSpeedTest,
  probeDevAuthStatus,
  resolveAuthoritativeServerConfig,
  ResolvedAuthoritativeServerConfig,
  setStickyActiveServer,
  testBothServers,
} from '../services/api';
import { VideoDownloader, SystemChecksResult } from '../plugins/videoDownloader';

interface DeveloperScreenProps {
  isOpen: boolean;
  onClose: () => void;
  settings: AppSettings;
  onUpdateSettings: (newSettings: AppSettings) => void;
  onRefreshHealth: () => void;
}

interface DevServerDiagnostics {
  nodeVersion: string;
  platform: string;
  uptimeSeconds: number;
  environment: string;
  ytdlpReady: boolean;
  apiKeyProtectionEnabled: boolean;
}

export const DeveloperScreen: React.FC<DeveloperScreenProps> = ({
  isOpen,
  onClose,
  settings,
  onUpdateSettings,
  onRefreshHealth,
}) => {
  const isNative = Capacitor.isNativePlatform();
  const resolvedAuthBaseRef = useRef<string | null>(null);
  const resolvedAuthRoleRef = useRef<'primary' | 'backup'>('primary');
  const resolvedAuthPrefixRef = useRef<'/api/dev' | '/dev'>('/api/dev');
  const effectiveSettingsRef = useRef<AppSettings>(settings);
  const effectiveTargetsRef = useRef<AuthServerCandidate[] | null>(null);
  const effectiveStickyRef = useRef<'primary' | 'backup'>('primary');

  const resolveEffectiveSettings = useCallback(async (): Promise<ResolvedAuthoritativeServerConfig> => {
    const resolved = await resolveAuthoritativeServerConfig(settings, { isNative });
    effectiveSettingsRef.current = resolved.settings;
    effectiveTargetsRef.current = resolved.candidates;
    effectiveStickyRef.current = resolved.stickyActive;
    return resolved;
  }, [isNative, settings]);

  const devFetch = useCallback(
    async (endpoint: string, init: RequestInit = {}) => {
      if (effectiveTargetsRef.current === null) {
        await resolveEffectiveSettings();
      }
      return executeDevApiRequest(endpoint, init, {
        isNative,
        settings: effectiveSettingsRef.current,
        targets: effectiveTargetsRef.current ?? undefined,
        stickyActive: effectiveStickyRef.current,
        resolvedBaseUrl: resolvedAuthBaseRef.current,
        resolvedRole: resolvedAuthRoleRef.current,
        authPrefix: resolvedAuthPrefixRef.current,
        onResolvedTarget: (role, baseUrl) => {
          resolvedAuthBaseRef.current = baseUrl;
          resolvedAuthRoleRef.current = role;
        },
      });
    },
    [isNative, resolveEffectiveSettings]
  );

  // Server diagnostics
  const [serverDiagnostics, setServerDiagnostics] = useState<DevServerDiagnostics | null>(null);

  // Server config local form state
  const [backendUrl, setBackendUrl] = useState(settings.backendUrl || '');
  const [apiKey, setApiKey] = useState(settings.apiKey || '');
  const [backupBackendUrl, setBackupBackendUrl] = useState(settings.backupBackendUrl || '');
  const [backupApiKey, setBackupApiKey] = useState(settings.backupApiKey || '');
  const [autoSwitchToBackup, setAutoSwitchToBackup] = useState<boolean>(settings.autoSwitchToBackup ?? true);
  const [keepBackupAwake, setKeepBackupAwake] = useState<boolean>(settings.keepBackupAwake ?? false);
  const [activeServerRole, setActiveServerRole] = useState<'primary' | 'backup'>('primary');
  const [activeRemainingMs, setActiveRemainingMs] = useState<number>(0);

  // Probe & Speed test state
  const [testStatus, setTestStatus] = useState<'idle' | 'testing' | 'success' | 'error'>('idle');
  const [testResult, setTestResult] = useState('');
  const [serverProbes, setServerProbes] = useState<{
    primary: ServerHealthProbe;
    backup: ServerHealthProbe | null;
    activeServer: 'primary' | 'backup';
  } | null>(null);
  const [savedToast, setSavedToast] = useState(false);

  const [speedTestRunning, setSpeedTestRunning] = useState(false);
  const [speedTestError, setSpeedTestError] = useState<string | null>(null);
  const [speedTestUnsupportedMsg, setSpeedTestUnsupportedMsg] = useState<string | null>(null);
  const [speedTestHistory, setSpeedTestHistory] = useState<SpeedTestResult[]>(() => getSpeedTestHistory());
  const [latestSpeedTest, setLatestSpeedTest] = useState<SpeedTestResult | null>(() => {
    const h = getSpeedTestHistory();
    return h.length > 0 ? h[0] : null;
  });

  // Diagnostics & logs
  const [serverReachable, setServerReachable] = useState<'checking' | 'online' | 'offline'>('checking');
  const [serverPingMs, setServerPingMs] = useState<number | null>(null);
  const [systemChecks, setSystemChecks] = useState<SystemChecksResult>({
    overlayGranted: false,
    notificationsGranted: false,
    mediaGranted: false,
    installUpdatesGranted: false,
    batteryUnrestricted: false,
    floatingServiceRunning: false,
  });
  const [isRunningChecks, setIsRunningChecks] = useState(false);
  const [keepAliveStatus, setKeepAliveStatus] = useState({
    isRunning: false,
    lastPingTime: 0,
    lastPingMs: -1,
    lastPingStatus: 'IDLE',
    nextPingTime: 0,
    pingsToday: 0,
    estimatedHoursThisMonth: 0,
  });

  const [crashLog, setCrashLog] = useState('');
  const [networkLog, setNetworkLog] = useState('');
  const [copiedCrash, setCopiedCrash] = useState(false);
  const [copiedNet, setCopiedNet] = useState(false);
  const [appVersion, setAppVersion] = useState({ versionName: '1.0.0', versionCode: 1 });

  useEffect(() => {
    if (!isOpen) return;
    setBackendUrl(settings.backendUrl || '');
    setApiKey(settings.apiKey || '');
    setBackupBackendUrl(settings.backupBackendUrl || '');
    setBackupApiKey(settings.backupApiKey || '');
    setAutoSwitchToBackup(settings.autoSwitchToBackup ?? true);
    setKeepBackupAwake(settings.keepBackupAwake ?? false);
  }, [isOpen, settings]);

  const loadDeveloperDiagnostics = useCallback(async () => {
    setIsRunningChecks(true);
    try {
      const [checksRes, healthRes, kaRes, activeRes, crashRes, netLogRes, verRes] = await Promise.all([
        VideoDownloader.getSystemChecks().catch(() => null),
        checkServerHealth({
          ...effectiveSettingsRef.current,
          backendUrl: backendUrl.trim(),
          apiKey: apiKey.trim(),
        }).catch(() => null),
        VideoDownloader.getKeepAliveStatus().catch(() => null),
        isNative ? VideoDownloader.getActiveServerStatus().catch(() => null) : Promise.resolve(null),
        VideoDownloader.getLastCrash().catch(() => ({ crash: '' })),
        VideoDownloader.getNetworkLog().catch(() => ({ log: '' })),
        VideoDownloader.getAppVersion().catch(() => ({ versionName: '1.0.0', versionCode: 1 })),
      ]);

      if (checksRes) setSystemChecks(checksRes);
      if (healthRes) {
        setServerReachable(healthRes.ok ? 'online' : 'offline');
        setServerPingMs(healthRes.ok ? healthRes.latencyMs : null);
      }
      if (kaRes) setKeepAliveStatus(kaRes);
      if (activeRes && (activeRes.activeServer === 'primary' || activeRes.activeServer === 'backup')) {
        setActiveServerRole(activeRes.activeServer);
        setActiveRemainingMs((activeRes.remainingSeconds || 0) * 1000);
      } else {
        const temp: AppSettings = {
          ...settings,
          backendUrl: backendUrl.trim(),
          backupBackendUrl: backupBackendUrl.trim(),
          autoSwitchToBackup,
        };
        setActiveServerRole(getStickyActiveServer(temp));
        setActiveRemainingMs(getStickyActiveServerRemainingMs(temp));
      }
      setCrashLog(crashRes?.crash || '');
      setNetworkLog(netLogRes?.log || '');
      if (verRes?.versionCode) setAppVersion(verRes);
    } finally {
      setIsRunningChecks(false);
    }
  }, [settings, backendUrl, apiKey, backupBackendUrl, autoSwitchToBackup, isNative]);

  // Resolve authoritative server config and load backend + local diagnostics directly on screen open
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;

    (async () => {
      resolvedAuthBaseRef.current = null;
      effectiveTargetsRef.current = null;

      try {
        const resolved = await resolveEffectiveSettings();
        if (!cancelled && resolved.source === 'native') {
          setBackendUrl(resolved.settings.backendUrl || '');
          setBackupBackendUrl(resolved.settings.backupBackendUrl || '');
          setAutoSwitchToBackup(resolved.settings.autoSwitchToBackup ?? true);
          setActiveServerRole(resolved.stickyActive);
        }

        const probe = await probeDevAuthStatus(resolved.settings, {
          isNative,
          stickyActive: resolved.stickyActive,
          candidates: resolved.candidates,
        });

        if (probe.ok) {
          resolvedAuthBaseRef.current = probe.baseUrl;
          resolvedAuthRoleRef.current = probe.role;
          resolvedAuthPrefixRef.current = probe.authPrefix;
          if (probe.role === 'backup' && (resolved.settings.autoSwitchToBackup ?? true)) {
            setStickyActiveServer('backup');
            if (!cancelled) setActiveServerRole('backup');
          }
        }

        const diagRes = await devFetch('/api/dev/diagnostics').catch(() => null);
        if (!cancelled && diagRes && diagRes.ok) {
          const dData = await diagRes.json().catch(() => null);
          if (!cancelled && dData?.server) {
            setServerDiagnostics(dData.server);
          }
        }
      } catch {
        // Dashboard remains open and usable even when backend is offline or unreachable
      }
    })();

    loadDeveloperDiagnostics();

    return () => {
      cancelled = true;
    };
  }, [isOpen, devFetch, resolveEffectiveSettings, loadDeveloperDiagnostics, isNative]);

  if (!isOpen) return null;

  const persistServerSettings = (overrides?: Partial<AppSettings>) => {
    const updated: AppSettings = {
      ...settings,
      backendUrl: backendUrl.trim(),
      apiKey: apiKey.trim(),
      backupBackendUrl: backupBackendUrl.trim(),
      backupApiKey: backupApiKey.trim(),
      autoSwitchToBackup,
      keepBackupAwake,
      ...overrides,
    };
    effectiveSettingsRef.current = updated;
    effectiveTargetsRef.current = null;
    resolvedAuthBaseRef.current = null;
    onUpdateSettings(updated);
  };

  const handleSaveServer = () => {
    persistServerSettings();
    setSavedToast(true);
    setTimeout(() => setSavedToast(false), 2000);
    onRefreshHealth();
    loadDeveloperDiagnostics();
  };

  const handleTestBoth = async () => {
    setTestStatus('testing');
    setTestResult('');
    persistServerSettings();
    const temp: AppSettings = {
      ...settings,
      backendUrl: backendUrl.trim(),
      apiKey: apiKey.trim(),
      backupBackendUrl: backupBackendUrl.trim(),
      backupApiKey: backupApiKey.trim(),
      autoSwitchToBackup,
      keepBackupAwake,
    };
    try {
      const both = await testBothServers(temp);
      setServerProbes(both);
      setActiveServerRole(both.activeServer);
      if (both.primary.ok || both.backup?.ok) {
        setTestStatus('success');
        const parts: string[] = [];
        if (both.primary.configured) {
          parts.push(`Primary ${both.primary.ok ? `${both.primary.latencyMs}ms` : 'ERR'}`);
        }
        if (both.backup?.configured) {
          parts.push(`Backup ${both.backup.ok ? `${both.backup.latencyMs}ms` : 'ERR'}`);
        }
        setTestResult(parts.join(' • '));
        if (both.primary.ok) {
          setStickyActiveServer('primary');
          setActiveServerRole('primary');
          setActiveRemainingMs(0);
        } else if (both.backup?.ok && temp.autoSwitchToBackup) {
          setStickyActiveServer('backup');
          setActiveServerRole('backup');
          setActiveRemainingMs(10 * 60 * 1000);
        }
      } else {
        setTestStatus('error');
        setTestResult(both.primary.error || both.backup?.error || 'Servers unreachable');
      }
    } catch (err: any) {
      setTestStatus('error');
      setTestResult(err?.message || 'Test failed');
    }
  };

  const handleRunSpeedTest = async () => {
    setSpeedTestRunning(true);
    setSpeedTestError(null);
    setSpeedTestUnsupportedMsg(null);
    persistServerSettings();
    try {
      const res = await performServerSpeedTest({
        ...settings,
        backendUrl: backendUrl.trim(),
        apiKey: apiKey.trim(),
        backupBackendUrl: backupBackendUrl.trim(),
        backupApiKey: backupApiKey.trim(),
        autoSwitchToBackup,
        keepBackupAwake,
      });
      if (!res.supported) {
        setSpeedTestUnsupportedMsg(res.error || 'Server endpoint does not support speed tests.');
      } else {
        setLatestSpeedTest(res);
        setSpeedTestHistory(getSpeedTestHistory());
      }
    } catch (err: any) {
      setSpeedTestError(err?.message || 'Speed test failed');
    } finally {
      setSpeedTestRunning(false);
    }
  };

  const formatClock = (ms: number) => {
    if (!ms || ms <= 0) return '—';
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  };

  const diagnosticPassedCount = [
    serverReachable === 'online',
    systemChecks.overlayGranted,
    systemChecks.notificationsGranted,
    systemChecks.mediaGranted,
    systemChecks.installUpdatesGranted,
    systemChecks.batteryUnrestricted,
    systemChecks.floatingServiceRunning,
  ].filter(Boolean).length;

  return (
    <div className="fixed inset-0 z-50 bg-black flex flex-col animate-fade-in">
      {/* Top Bar */}
      <div className="sticky top-0 z-20 bg-black/95 backdrop-blur-md border-b border-white/[0.08] px-4 py-3 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <ShieldCheck className="w-4 h-4 text-accent shrink-0" />
          <h2 className="text-base font-bold text-white truncate">OmniDrop Developer Options</h2>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="w-9 h-9 rounded-full flex items-center justify-center text-neutral-400 hover:text-white hover:bg-white/[0.06]"
            aria-label="Close"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
      </div>

      {/* Main Content */}
      <div className="flex-1 overflow-y-auto px-4 py-4">
        <div className="max-w-md mx-auto space-y-4 pb-12">
          {/* 1. Server Endpoints */}
          <div className="vis-surface rounded-2xl p-4 space-y-3.5">
            <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-white/[0.08]">
              <div className="flex items-center gap-2">
                <Server className="w-4 h-4 text-accent" />
                <h3 className="text-sm font-bold text-white">Server Configuration</h3>
              </div>
              <span className="text-xs font-medium text-neutral-300">
                Active: {activeServerRole === 'backup' ? 'Backup' : 'Primary'}
                {activeServerRole === 'backup' && activeRemainingMs > 0
                  ? ` (${Math.ceil(activeRemainingMs / 60000)}m)`
                  : ''}
              </span>
            </div>

            <div className="space-y-3">
              <div>
                <label className="block text-xs text-neutral-400 mb-1">Primary server URL</label>
                <input
                  type="url"
                  value={backendUrl}
                  onChange={(e) => setBackendUrl(e.target.value)}
                  placeholder="https://primary-server.example.com"
                  className="vis-input w-full px-3.5 py-2.5 rounded-xl text-xs"
                />
              </div>
              <div>
                <label className="block text-xs text-neutral-400 mb-1">Primary API key (memory + native only)</label>
                <input
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder="••••••••••••••••"
                  className="vis-input w-full px-3.5 py-2.5 rounded-xl text-xs"
                />
              </div>
              <div>
                <label className="block text-xs text-neutral-400 mb-1">Backup server URL (optional)</label>
                <input
                  type="url"
                  value={backupBackendUrl}
                  onChange={(e) => setBackupBackendUrl(e.target.value)}
                  placeholder="https://backup-server.example.com"
                  className="vis-input w-full px-3.5 py-2.5 rounded-xl text-xs"
                />
              </div>
              <div>
                <label className="block text-xs text-neutral-400 mb-1">Backup API key (optional)</label>
                <input
                  type="password"
                  value={backupApiKey}
                  onChange={(e) => setBackupApiKey(e.target.value)}
                  placeholder="••••••••••••••••"
                  className="vis-input w-full px-3.5 py-2.5 rounded-xl text-xs"
                />
              </div>

              <label className="flex items-center justify-between py-2 cursor-pointer">
                <span className="text-xs text-neutral-200">Switch to backup automatically</span>
                <input
                  type="checkbox"
                  checked={autoSwitchToBackup}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setAutoSwitchToBackup(next);
                    if (!next) {
                      setActiveServerRole('primary');
                      setActiveRemainingMs(0);
                      setStickyActiveServer('primary');
                    }
                    persistServerSettings({ autoSwitchToBackup: next });
                  }}
                  className="accent-orange-500 w-4 h-4"
                />
              </label>

              <label className="flex items-center justify-between py-2 cursor-pointer">
                <span className="text-xs text-neutral-200">Keep backup awake while floating button is active</span>
                <input
                  type="checkbox"
                  checked={keepBackupAwake}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setKeepBackupAwake(next);
                    persistServerSettings({ keepBackupAwake: next });
                  }}
                  className="accent-orange-500 w-4 h-4"
                />
              </label>

              <div className="flex items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={handleSaveServer}
                  className="vis-btn flex-1 py-2.5 rounded-xl text-xs"
                >
                  {savedToast ? 'Saved' : 'Apply Changes'}
                </button>
                <button
                  type="button"
                  onClick={handleTestBoth}
                  disabled={testStatus === 'testing'}
                  className="vis-btn-secondary px-4 py-2.5 rounded-xl text-xs flex items-center gap-1.5"
                >
                  {testStatus === 'testing' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="w-3.5 h-3.5" />
                  )}
                  <span>Test Servers</span>
                </button>
              </div>

              {testResult && (
                <div
                  className={`text-xs p-2.5 rounded-xl ${
                    testStatus === 'success'
                      ? 'bg-emerald-500/10 text-emerald-300'
                      : 'bg-red-500/10 text-red-300'
                  }`}
                >
                  {testResult}
                </div>
              )}

              {serverProbes && (
                <div className="grid grid-cols-2 gap-2">
                  <div className="p-2.5 rounded-xl bg-[#1a1a1a]">
                    <div className="text-xs font-semibold text-white">Primary</div>
                    <div className={`text-xs mt-0.5 tabular-nums ${serverProbes.primary.ok ? 'text-emerald-400' : 'text-red-400'}`}>
                      {serverProbes.primary.ok ? `${serverProbes.primary.latencyMs}ms` : serverProbes.primary.error}
                    </div>
                  </div>
                  {serverProbes.backup && serverProbes.backup.configured && (
                    <div className="p-2.5 rounded-xl bg-[#1a1a1a]">
                      <div className="text-xs font-semibold text-white">Backup</div>
                      <div className={`text-xs mt-0.5 tabular-nums ${serverProbes.backup.ok ? 'text-emerald-400' : 'text-red-400'}`}>
                        {serverProbes.backup.ok ? `${serverProbes.backup.latencyMs}ms` : serverProbes.backup.error}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* 2. Download Engine & Keep-Alive Monitoring */}
          <div className="vis-surface rounded-2xl p-4 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Activity className="w-4 h-4 text-accent" />
                <h3 className="text-sm font-bold text-white">Download Engine &amp; Keep-Alive</h3>
              </div>
              <span className={`text-xs font-medium ${keepAliveStatus.isRunning ? 'text-emerald-400' : 'text-neutral-400'}`}>
                {keepAliveStatus.isRunning ? 'Running' : 'Stopped'}
              </span>
            </div>

            {serverDiagnostics && (
              <div className="grid grid-cols-2 gap-2 text-xs">
                <div className="p-2.5 rounded-xl bg-[#1a1a1a]">
                  <div className="text-neutral-500">Extractor (yt-dlp)</div>
                  <div className={`font-semibold mt-0.5 ${serverDiagnostics.ytdlpReady ? 'text-emerald-400' : 'text-amber-400'}`}>
                    {serverDiagnostics.ytdlpReady ? 'Ready' : 'Binary Missing'}
                  </div>
                </div>
                <div className="p-2.5 rounded-xl bg-[#1a1a1a]">
                  <div className="text-neutral-500">Backend Uptime</div>
                  <div className="text-white font-semibold mt-0.5 tabular-nums">
                    {Math.floor(serverDiagnostics.uptimeSeconds / 60)}m ({serverDiagnostics.nodeVersion})
                  </div>
                </div>
              </div>
            )}

            <div className="grid grid-cols-2 gap-2 text-xs">
              <div className="p-2.5 rounded-xl bg-[#1a1a1a]">
                <div className="text-neutral-500">Last ping</div>
                <div className="text-white font-semibold mt-0.5 tabular-nums">
                  {keepAliveStatus.lastPingTime > 0
                    ? `${formatClock(keepAliveStatus.lastPingTime)} (${keepAliveStatus.lastPingMs >= 0 ? `${keepAliveStatus.lastPingMs}ms` : keepAliveStatus.lastPingStatus})`
                    : 'Never'}
                </div>
              </div>
              <div className="p-2.5 rounded-xl bg-[#1a1a1a]">
                <div className="text-neutral-500">Next ping</div>
                <div className="text-white font-semibold mt-0.5 tabular-nums">
                  {keepAliveStatus.isRunning ? formatClock(keepAliveStatus.nextPingTime) : '—'}
                </div>
              </div>
              <div className="p-2.5 rounded-xl bg-[#1a1a1a]">
                <div className="text-neutral-500">Pings today</div>
                <div className="text-white font-semibold mt-0.5 tabular-nums">{keepAliveStatus.pingsToday}</div>
              </div>
              <div className="p-2.5 rounded-xl bg-[#1a1a1a]">
                <div className="text-neutral-500">Est. monthly hours</div>
                <div className="text-white font-semibold mt-0.5 tabular-nums">
                  {keepAliveStatus.estimatedHoursThisMonth.toFixed(1)}h
                </div>
              </div>
            </div>
          </div>

          {/* 3. Server Speed Test */}
          <div className="vis-surface rounded-2xl p-4 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Gauge className="w-4 h-4 text-accent" />
                <h3 className="text-sm font-bold text-white">Server Speed Test</h3>
              </div>
              <button
                type="button"
                onClick={handleRunSpeedTest}
                disabled={speedTestRunning}
                className="vis-btn px-3.5 py-1.5 rounded-xl text-xs flex items-center gap-1.5 disabled:opacity-50"
              >
                {speedTestRunning && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{speedTestRunning ? 'Testing...' : 'Run Test'}</span>
              </button>
            </div>

            {speedTestUnsupportedMsg && (
              <div className="p-2.5 rounded-xl bg-amber-500/10 text-amber-200 text-xs flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>{speedTestUnsupportedMsg}</span>
              </div>
            )}

            {speedTestError && (
              <div className="p-2.5 rounded-xl bg-red-500/10 text-red-200 text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{speedTestError}</span>
              </div>
            )}

            {latestSpeedTest && (
              <div className="grid grid-cols-3 gap-2 text-xs text-center">
                <div className="p-2.5 rounded-xl bg-[#1a1a1a]">
                  <div className="text-neutral-500">Speed</div>
                  <div className="text-white font-bold mt-0.5 tabular-nums">{latestSpeedTest.mbps.toFixed(2)} Mbps</div>
                </div>
                <div className="p-2.5 rounded-xl bg-[#1a1a1a]">
                  <div className="text-neutral-500">Avg Latency</div>
                  <div className="text-white font-bold mt-0.5 tabular-nums">{latestSpeedTest.avgLatencyMs}ms</div>
                </div>
                <div className="p-2.5 rounded-xl bg-[#1a1a1a]">
                  <div className="text-neutral-500">Verdict</div>
                  <div className="text-accent font-bold mt-0.5">{latestSpeedTest.verdict}</div>
                </div>
              </div>
            )}

            {speedTestHistory.length > 0 && (
              <div className="space-y-1">
                {speedTestHistory.slice(0, 5).map((item, i) => (
                  <div key={i} className="px-3 py-1.5 rounded-xl bg-[#1a1a1a] flex items-center justify-between text-xs tabular-nums">
                    <span className="text-neutral-400">{item.serverRole}</span>
                    <span className="text-white">{item.mbps.toFixed(2)} Mbps</span>
                    <span className="text-neutral-400">{item.avgLatencyMs}ms</span>
                    <span className="text-accent">{item.verdict}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 4. System Diagnostics (7/7) */}
          <div className="vis-surface rounded-2xl p-4 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-accent" />
                <h3 className="text-sm font-bold text-white">System Diagnostics</h3>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-xs text-neutral-400 tabular-nums">{diagnosticPassedCount}/7 Ready</span>
                <button
                  type="button"
                  onClick={loadDeveloperDiagnostics}
                  disabled={isRunningChecks}
                  className="text-xs text-accent font-semibold"
                >
                  Refresh
                </button>
              </div>
            </div>

            <div className="space-y-1.5 text-xs">
              {[
                { label: 'Server reachable', ok: serverReachable === 'online', detail: serverReachable === 'online' ? `${serverPingMs ?? 0}ms` : 'Offline' },
                { label: 'Display over other apps', ok: systemChecks.overlayGranted, detail: systemChecks.overlayGranted ? 'Granted' : 'Denied' },
                { label: 'Notifications', ok: systemChecks.notificationsGranted, detail: systemChecks.notificationsGranted ? 'Granted' : 'Disabled' },
                { label: 'Media access', ok: systemChecks.mediaGranted, detail: systemChecks.mediaGranted ? 'Granted' : 'Denied' },
                { label: 'Install updates', ok: systemChecks.installUpdatesGranted, detail: systemChecks.installUpdatesGranted ? 'Allowed' : 'Restricted' },
                { label: 'Battery unrestricted', ok: systemChecks.batteryUnrestricted, detail: systemChecks.batteryUnrestricted ? 'Unrestricted' : 'Optimized' },
                { label: 'Floating service', ok: systemChecks.floatingServiceRunning, detail: systemChecks.floatingServiceRunning ? 'Running' : 'Stopped' },
              ].map((row) => (
                <div key={row.label} className="px-3 py-2 rounded-xl bg-[#1a1a1a] flex items-center justify-between">
                  <span className="text-neutral-200">{row.label}</span>
                  <span className={`flex items-center gap-1 ${row.ok ? 'text-emerald-400' : 'text-amber-400'}`}>
                    {row.ok ? <CheckCircle2 className="w-3.5 h-3.5" /> : <AlertCircle className="w-3.5 h-3.5" />}
                    <span>{row.detail}</span>
                  </span>
                </div>
              ))}
            </div>
          </div>

          {/* 5. Build Info & Logs */}
          <div className="vis-surface rounded-2xl p-4 space-y-3">
            <div className="flex items-center gap-2">
              <Info className="w-4 h-4 text-accent" />
              <h3 className="text-sm font-bold text-white">App Version &amp; Logs</h3>
            </div>
            <div className="text-xs space-y-1.5 text-neutral-400">
              <div className="flex justify-between">
                <span>App Identity</span>
                <span className="text-white">OmniDrop (com.omnidrop.app)</span>
              </div>
              <div className="flex justify-between">
                <span>Version</span>
                <span className="text-white tabular-nums">v1.0.{appVersion.versionCode} ({appVersion.versionName})</span>
              </div>
              <div className="flex justify-between">
                <span>Runtime</span>
                <span className="text-white">Capacitor + Native Kotlin</span>
              </div>
            </div>

            {/* Crash Log */}
            <div className="pt-2 border-t border-white/[0.06] space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-white">Crash Log</span>
                {crashLog && (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={async () => {
                        await navigator.clipboard.writeText(crashLog);
                        setCopiedCrash(true);
                        setTimeout(() => setCopiedCrash(false), 1800);
                      }}
                      className="text-accent flex items-center gap-1"
                    >
                      <Copy className="w-3 h-3" />
                      <span>{copiedCrash ? 'Copied' : 'Copy'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        await VideoDownloader.clearLastCrash();
                        setCrashLog('');
                      }}
                      className="text-red-400 flex items-center gap-1"
                    >
                      <Trash2 className="w-3 h-3" />
                      <span>Clear</span>
                    </button>
                  </div>
                )}
              </div>
              <div className="p-2.5 rounded-xl bg-black border border-white/[0.06] text-[11px] text-neutral-300 max-h-36 overflow-y-auto whitespace-pre-wrap">
                {crashLog || 'No crashes recorded.'}
              </div>
            </div>

            {/* Network Log */}
            <div className="pt-2 border-t border-white/[0.06] space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-white">Network Log</span>
                {networkLog && (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={async () => {
                        await navigator.clipboard.writeText(networkLog);
                        setCopiedNet(true);
                        setTimeout(() => setCopiedNet(false), 1800);
                      }}
                      className="text-accent flex items-center gap-1"
                    >
                      <Copy className="w-3 h-3" />
                      <span>{copiedNet ? 'Copied' : 'Copy'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        await VideoDownloader.clearNetworkLog();
                        setNetworkLog('');
                      }}
                      className="text-red-400 flex items-center gap-1"
                    >
                      <Trash2 className="w-3 h-3" />
                      <span>Clear</span>
                    </button>
                  </div>
                )}
              </div>
              <div className="p-2.5 rounded-xl bg-black border border-white/[0.06] text-[11px] text-neutral-300 max-h-36 overflow-y-auto whitespace-pre-wrap">
                {networkLog || 'No network events recorded.'}
              </div>
            </div>

            <div className="pt-2 flex items-center gap-2">
              <button
                type="button"
                onClick={() => VideoDownloader.resetDownloadStats().catch(() => {})}
                className="vis-btn-secondary flex-1 py-2 rounded-xl text-xs text-neutral-300 flex items-center justify-center gap-1.5"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Reset Stats</span>
              </button>
              <button
                type="button"
                onClick={() => VideoDownloader.clearFailedLinks().catch(() => {})}
                className="vis-btn-secondary flex-1 py-2 rounded-xl text-xs text-neutral-300 flex items-center justify-center gap-1.5"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Clear Failed Links</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
