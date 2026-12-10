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
  Home,
  SlidersHorizontal,
  Lock,
  KeyRound,
  LogOut,
  Check,
  Eye,
  EyeOff,
  ChevronDown,
  ChevronUp,
  Smartphone,
} from 'lucide-react';
import { Capacitor } from '@capacitor/core';
import {
  AppSettings,
  CircuitBreakerState,
  DevSessionSummary,
  GatewayConfigSettings,
  GatewayRoutingStrategy,
  GatewaySummaryData,
  GatewayWorkerView,
  GatewayAdminKeyStatus,
  GatewayAdminKeyGeneratedResult,
  ServerHealthProbe,
  SpeedTestResult,
  WorkerId,
} from '../types';
import {
  bootstrapGatewayAdminKey,
  checkServerHealth,
  cleanBackendUrl,
  fetchGatewayAdminOverview,
  GatewayAdminRequestError,
  getEffectivePrimaryUrl,
  getSpeedTestHistory,
  getStickyActiveServer,
  getStickyActiveServerRemainingMs,
  performServerSpeedTest,
  resolveAuthoritativeServerConfig,
  ResolvedAuthoritativeServerConfig,
  revokePreviousGatewayAdminKey,
  rotateGatewayAdminKey,
  saveGatewayClusterSettings,
  saveGatewayWorkerConfig,
  setStickyActiveServer,
  syncGatewayConfigBundle,
  testBothServers,
  triggerGatewayCheckAll,
  triggerGatewayCheckServer,
} from '../services/api';
import {
  LocalActiveSessionMeta,
  LocalStorageBackend,
  localDevAuth,
} from '../services/localDevAuth';
import { VideoDownloader, SystemChecksResult } from '../plugins/videoDownloader';

interface DeveloperScreenProps {
  isOpen: boolean;
  onClose: () => void;
  settings: AppSettings;
  onUpdateSettings: (newSettings: AppSettings) => void;
  onRefreshHealth: () => void;
  authService?: ReturnType<typeof import('../services/localDevAuth').createLocalDevAuthService>;
}

type ControlCenterTab = 'home' | 'diagnostics' | 'servers' | 'settings';
type AuthPhase =
  | 'probing'
  | 'corrupted'
  | 'claim'
  | 'login'
  | 'totp_enroll'
  | 'totp_verify'
  | 'recovery_verify'
  | 'recovery_reveal'
  | 'authenticated';

interface DevServerDiagnostics {
  nodeVersion: string;
  platform: string;
  uptimeSeconds: number;
  environment: string;
  memoryRssMb?: number;
  ytdlpReady: boolean;
  apiKeyProtectionEnabled: boolean;
  gatewayEnabled?: boolean;
  activeDownloadJobs?: number;
  maxConcurrentDownloads?: number;
  activeInfoJobs?: number;
  maxConcurrentInfo?: number;
}

interface WorkerDraftState {
  name: string;
  url: string;
  apiKey: string;
  clearApiKey: boolean;
  enabled: boolean;
  priority: number;
  maxConcurrentRequests: number;
}

const DEFAULT_GATEWAY_SETTINGS: GatewayConfigSettings = {
  healthCheckIntervalMs: 30000,
  connectTimeoutMs: 10000,
  responseTimeoutMs: 45000,
  failoverEnabled: true,
  maxRetryAttempts: 4,
  routingStrategy: 'adaptive',
  circuitBreakerThreshold: 3,
  circuitCooldownMs: 30000,
  halfOpenMaxProbes: 1,
  halfOpenSuccessThreshold: 2,
  requestDeadlineMs: 120000,
  retryBaseDelayMs: 60,
  retryMaxDelayMs: 800,
  perWorkerMaxConcurrent: 0,
};

function getHealthBadgeStyle(status: GatewayWorkerView['healthStatus']) {
  switch (status) {
    case 'healthy':
      return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30';
    case 'recovering':
      return 'bg-amber-500/15 text-amber-300 border-amber-500/30';
    case 'unhealthy':
      return 'bg-red-500/15 text-red-300 border-red-500/30';
    case 'disabled':
    default:
      return 'bg-white/[0.06] text-neutral-400 border-white/[0.1]';
  }
}

function getCircuitBadgeStyle(state?: CircuitBreakerState) {
  switch (state) {
    case 'open':
      return 'bg-red-500/15 text-red-300 border-red-500/30';
    case 'half_open':
      return 'bg-amber-500/15 text-amber-300 border-amber-500/30';
    case 'closed':
    default:
      return 'bg-emerald-500/10 text-emerald-300 border-emerald-500/25';
  }
}

function formatStorageBackendLabel(backend: LocalStorageBackend): string {
  switch (backend) {
    case 'android_keystore':
      return 'Android Keystore AES-256';
    case 'indexeddb_webcrypto':
      return 'WebCrypto IndexedDB AES-256';
    default:
      return 'Encrypted Local Vault';
  }
}

export const DeveloperScreen: React.FC<DeveloperScreenProps> = ({
  isOpen,
  onClose,
  settings,
  onUpdateSettings,
  onRefreshHealth,
  authService = localDevAuth,
}) => {
  const isNative = Capacitor.isNativePlatform();
  const effectiveSettingsRef = useRef<AppSettings>(settings);

  // Navigation & Auth State
  const [activeTab, setActiveTab] = useState<ControlCenterTab>('home');
  const [authPhase, setAuthPhase] = useState<AuthPhase>('probing');
  const [authError, setAuthError] = useState<string>('');
  const [authBusy, setAuthBusy] = useState<boolean>(false);
  const [corruptedMsg, setCorruptedMsg] = useState<string>('');
  const [confirmCorruptReset, setConfirmCorruptReset] = useState<boolean>(false);
  const [storageBackend, setStorageBackend] = useState<LocalStorageBackend>(
    authService.storageBackend
  );

  // Login / Claim / TOTP / Recovery State
  const [emailInput, setEmailInput] = useState<string>('');
  const [passwordInput, setPasswordInput] = useState<string>('');
  const [confirmPasswordInput, setConfirmPasswordInput] = useState<string>('');
  const [showPassword, setShowPassword] = useState<boolean>(false);
  const [challengeId, setChallengeId] = useState<string>('');
  const [enrollQrUrl, setEnrollQrUrl] = useState<string>('');
  const [enrollManualKey, setEnrollManualKey] = useState<string>('');
  const [copiedManualKey, setCopiedManualKey] = useState<boolean>(false);
  const [totpCodeInput, setTotpCodeInput] = useState<string>('');
  const [recoveryCodeInput, setRecoveryCodeInput] = useState<string>('');
  const [revealedRecoveryCodes, setRevealedRecoveryCodes] = useState<string[]>([]);
  const [copiedRecoveryCodes, setCopiedRecoveryCodes] = useState<boolean>(false);
  const [showClientEndpointEditor, setShowClientEndpointEditor] = useState<boolean>(false);

  // Authenticated Session & Security Management
  const [sessionMeta, setSessionMeta] = useState<LocalActiveSessionMeta | null>(null);
  const [activeSessions, setActiveSessions] = useState<DevSessionSummary[]>([]);
  const [regenTotpInput, setRegenTotpInput] = useState<string>('');
  const [regenBusy, setRegenBusy] = useState<boolean>(false);
  const [sessionActionMsg, setSessionActionMsg] = useState<string>('');

  // Gateway Control Center State (gatewayAdminKey kept strictly in memory)
  const [gatewayAdminKey, setGatewayAdminKey] = useState<string>('');
  const [previousGatewayAdminKey, setPreviousGatewayAdminKey] = useState<string>('');
  const [adminKeyStatus, setAdminKeyStatus] = useState<GatewayAdminKeyStatus | null>(null);
  const [adminKeyBusy, setAdminKeyBusy] = useState<boolean>(false);
  const [adminKeyFeedback, setAdminKeyFeedback] = useState<string>('');
  const [adminKeyError, setAdminKeyError] = useState<string>('');
  const [generatedAdminKeyReveal, setGeneratedAdminKeyReveal] =
    useState<GatewayAdminKeyGeneratedResult | null>(null);
  const [copiedGeneratedAdminKey, setCopiedGeneratedAdminKey] = useState<boolean>(false);
  const [gatewaySupported, setGatewaySupported] = useState<boolean>(false);
  const [gatewayEndpointMissing, setGatewayEndpointMissing] = useState<boolean>(false);
  const [gatewayAuthError, setGatewayAuthError] = useState<boolean>(false);
  const [gatewayClusterError, setGatewayClusterError] = useState<string>('');
  const [activeGatewayLabel, setActiveGatewayLabel] = useState<'Gateway A' | 'Gateway B'>('Gateway A');
  const [gatewaySummary, setGatewaySummary] = useState<GatewaySummaryData | null>(null);
  const [gatewayWorkers, setGatewayWorkers] = useState<GatewayWorkerView[]>([]);
  const [workerDrafts, setWorkerDrafts] = useState<Record<string, WorkerDraftState>>({});
  const [workerBusyId, setWorkerBusyId] = useState<string | null>(null);
  const [workerStatusMsg, setWorkerStatusMsg] = useState<Record<string, string>>({});
  const [checkingAllWorkers, setCheckingAllWorkers] = useState<boolean>(false);
  const [syncingGateways, setSyncingGateways] = useState<boolean>(false);
  const [gatewaySettings, setGatewaySettings] = useState<GatewayConfigSettings>(DEFAULT_GATEWAY_SETTINGS);
  const [savingGatewaySettings, setSavingGatewaySettings] = useState<boolean>(false);
  const [gatewaySettingsToast, setGatewaySettingsToast] = useState<string>('');
  const [gatewayPersistenceInfo, setGatewayPersistenceInfo] = useState<{
    mode: string;
    writable: boolean;
  } | null>(null);

  // Server diagnostics
  const [serverDiagnostics, setServerDiagnostics] = useState<DevServerDiagnostics | null>(null);

  // Client Connection Settings State
  const [gatewayUrlInput, setGatewayUrlInput] = useState<string>(getEffectivePrimaryUrl(settings));
  const [apiKey, setApiKey] = useState<string>(settings.apiKey || '');
  const [showLegacyFallback, setShowLegacyFallback] = useState<boolean>(false);
  const [backupBackendUrl, setBackupBackendUrl] = useState<string>(settings.backupBackendUrl || '');
  const [backupApiKey, setBackupApiKey] = useState<string>(settings.backupApiKey || '');
  const [autoSwitchToBackup, setAutoSwitchToBackup] = useState<boolean>(
    settings.autoSwitchToBackup ?? true
  );
  const [keepBackupAwake, setKeepBackupAwake] = useState<boolean>(settings.keepBackupAwake ?? false);
  const [activeServerRole, setActiveServerRole] = useState<'primary' | 'backup'>('primary');
  const [activeRemainingMs, setActiveRemainingMs] = useState<number>(0);

  // Probe & Speed test state
  const [testStatus, setTestStatus] = useState<'idle' | 'testing' | 'success' | 'error'>('idle');
  const [testResult, setTestResult] = useState<string>('');
  const [serverProbes, setServerProbes] = useState<{
    primary: ServerHealthProbe;
    backup: ServerHealthProbe | null;
    activeServer: 'primary' | 'backup';
  } | null>(null);
  const [savedToast, setSavedToast] = useState<boolean>(false);

  const [speedTestRunning, setSpeedTestRunning] = useState<boolean>(false);
  const [speedTestError, setSpeedTestError] = useState<string | null>(null);
  const [speedTestUnsupportedMsg, setSpeedTestUnsupportedMsg] = useState<string | null>(null);
  const [speedTestHistory, setSpeedTestHistory] = useState<SpeedTestResult[]>(() =>
    getSpeedTestHistory()
  );
  const [latestSpeedTest, setLatestSpeedTest] = useState<SpeedTestResult | null>(() => {
    const h = getSpeedTestHistory();
    return h.length > 0 ? h[0] : null;
  });

  // Local device diagnostics & logs
  const [serverReachable, setServerReachable] = useState<'checking' | 'online' | 'offline'>(
    'checking'
  );
  const [serverPingMs, setServerPingMs] = useState<number | null>(null);
  const [systemChecks, setSystemChecks] = useState<SystemChecksResult>({
    overlayGranted: false,
    notificationsGranted: false,
    mediaGranted: false,
    installUpdatesGranted: false,
    batteryUnrestricted: false,
    floatingServiceRunning: false,
  });
  const [isRunningChecks, setIsRunningChecks] = useState<boolean>(false);
  const [keepAliveStatus, setKeepAliveStatus] = useState({
    isRunning: false,
    lastPingTime: 0,
    lastPingMs: -1,
    lastPingStatus: 'IDLE',
    nextPingTime: 0,
    pingsToday: 0,
    estimatedHoursThisMonth: 0,
  });

  const [crashLog, setCrashLog] = useState<string>('');
  const [networkLog, setNetworkLog] = useState<string>('');
  const [copiedCrash, setCopiedCrash] = useState<boolean>(false);
  const [copiedNet, setCopiedNet] = useState<boolean>(false);
  const [maintenanceToast, setMaintenanceToast] = useState<string>('');
  const [appVersion, setAppVersion] = useState({ versionName: '1.0.0', versionCode: 1 });

  const resolveEffectiveSettings = useCallback(async (): Promise<ResolvedAuthoritativeServerConfig> => {
    const resolved = await resolveAuthoritativeServerConfig(settings, { isNative });
    effectiveSettingsRef.current = resolved.settings;
    return resolved;
  }, [isNative, settings]);

  const syncWorkersIntoState = useCallback((workers: GatewayWorkerView[]) => {
    setGatewayWorkers(workers);
    setWorkerDrafts((prev) => {
      const next: Record<string, WorkerDraftState> = {};
      for (const w of workers) {
        next[w.id] = {
          name: prev[w.id]?.name ?? w.name,
          url: w.url || '',
          apiKey: '',
          clearApiKey: false,
          enabled: w.enabled,
          priority: w.priority,
          maxConcurrentRequests: w.maxConcurrentRequests ?? 0,
        };
      }
      return next;
    });
  }, []);

  const buildCurrentSettingsSnapshot = useCallback((): AppSettings => {
    const cleanPrimary = gatewayUrlInput.trim() || getEffectivePrimaryUrl(settings);
    const cleanBackup = backupBackendUrl.trim();
    return {
      ...effectiveSettingsRef.current,
      gatewayUrl: cleanPrimary,
      backendUrl: cleanPrimary,
      apiKey: apiKey.trim(),
      backupBackendUrl: cleanBackup,
      backupApiKey: backupApiKey.trim(),
      autoSwitchToBackup,
      keepBackupAwake,
    };
  }, [gatewayUrlInput, settings, apiKey, backupBackendUrl, backupApiKey, autoSwitchToBackup, keepBackupAwake]);

  const loadGatewayOverview = useCallback(
    async (overrideAdminKey?: string) => {
      const snapshot = buildCurrentSettingsSnapshot();
      const keyToUse = (overrideAdminKey ?? gatewayAdminKey).trim();
      try {
        const overview = await fetchGatewayAdminOverview(snapshot, {
          gatewayAdminKey: keyToUse || undefined,
        });
        setGatewaySupported(true);
        setGatewayEndpointMissing(false);
        setGatewayAuthError(false);
        setGatewayClusterError('');
        setGatewaySummary(overview.summary);
        setAdminKeyStatus(overview.adminKeyStatus ?? null);
        syncWorkersIntoState(overview.servers);
        setGatewaySettings(overview.settings);
        setActiveGatewayLabel(overview.activeGatewayRole === 'backup' ? 'Gateway B' : 'Gateway A');
        setGatewayPersistenceInfo(
          overview.persistence
            ? {
                mode: overview.persistence.mode || 'ephemeral',
                writable: Boolean(overview.persistence.writable),
              }
            : null
        );
      } catch (err: unknown) {
        const isMissingEndpoint =
          err instanceof GatewayAdminRequestError && err.isMissingEndpoint;
        const isAuthErr = err instanceof GatewayAdminRequestError && err.isAuthError;
        const msg = err instanceof Error ? err.message : 'Gateway cluster control unavailable.';
        setGatewaySupported(false);
        setGatewayEndpointMissing(isMissingEndpoint);
        setGatewayAuthError(isAuthErr);
        setGatewayClusterError(msg);
        setGatewaySummary(null);
        setAdminKeyStatus(null);
        setGatewayWorkers([]);
        setGatewayPersistenceInfo(null);
      }
    },
    [buildCurrentSettingsSnapshot, gatewayAdminKey, syncWorkersIntoState]
  );

  const loadLocalDiagnostics = useCallback(async () => {
    setIsRunningChecks(true);
    try {
      const resolvedUrl = cleanBackendUrl(gatewayUrlInput || getEffectivePrimaryUrl(settings));
      const snapshot = buildCurrentSettingsSnapshot();
      const [checksRes, healthRes, bothProbesRes, kaRes, activeRes, crashRes, netLogRes, verRes] =
        await Promise.all([
          VideoDownloader.getSystemChecks().catch(() => null),
          checkServerHealth({
            ...effectiveSettingsRef.current,
            gatewayUrl: resolvedUrl,
            backendUrl: resolvedUrl,
            apiKey: apiKey.trim(),
          }).catch(() => null),
          testBothServers(snapshot).catch(() => null),
          VideoDownloader.getKeepAliveStatus().catch(() => null),
          isNative ? VideoDownloader.getActiveServerStatus().catch(() => null) : Promise.resolve(null),
          VideoDownloader.getLastCrash().catch(() => ({ crash: '' })),
          VideoDownloader.getNetworkLog().catch(() => ({ log: '' })),
          VideoDownloader.getAppVersion().catch(() => ({ versionName: '1.0.0', versionCode: 1 })),
        ]);

      if (checksRes) setSystemChecks(checksRes);
      if (bothProbesRes) {
        setServerProbes(bothProbesRes);
        setActiveGatewayLabel(bothProbesRes.activeServer === 'backup' ? 'Gateway B' : 'Gateway A');
      }
      if (healthRes) {
        setServerReachable(healthRes.ok ? 'online' : 'offline');
        setServerPingMs(healthRes.ok ? healthRes.latencyMs : null);
      } else {
        setServerReachable('offline');
        setServerPingMs(null);
      }
      if (kaRes) setKeepAliveStatus(kaRes);
      if (
        activeRes &&
        (activeRes.activeServer === 'primary' || activeRes.activeServer === 'backup')
      ) {
        setActiveServerRole(activeRes.activeServer);
        setActiveRemainingMs((activeRes.remainingSeconds || 0) * 1000);
      } else {
        const temp: AppSettings = {
          ...settings,
          gatewayUrl: resolvedUrl,
          backendUrl: resolvedUrl,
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
  }, [settings, gatewayUrlInput, apiKey, backupBackendUrl, autoSwitchToBackup, isNative, buildCurrentSettingsSnapshot]);

  const loadAuthenticatedDashboard = useCallback(async () => {
    try {
      const snap = await authService.getAuthenticatedSnapshot();
      setSessionMeta(snap.session);
      setActiveSessions(snap.sessions);
      setStorageBackend(snap.session.storageBackend);
    } catch {
      // Never lock dashboard if snapshot refresh fails; local diagnostics stay available
    }
    setServerDiagnostics(null);
    loadLocalDiagnostics();
    void loadGatewayOverview();
  }, [authService, loadLocalDiagnostics, loadGatewayOverview]);

  const emailInputRef = useRef<string>(emailInput);
  emailInputRef.current = emailInput;
  const loadLocalDiagnosticsRef = useRef<() => Promise<void>>(loadLocalDiagnostics);
  loadLocalDiagnosticsRef.current = loadLocalDiagnostics;
  const loadGatewayOverviewRef = useRef<(overrideAdminKey?: string) => Promise<void>>(loadGatewayOverview);
  loadGatewayOverviewRef.current = loadGatewayOverview;
  const wasOpenRef = useRef<boolean>(false);

  const initializeSessionFlow = useCallback(async () => {
    setAuthPhase('probing');
    setAuthError('');
    setCorruptedMsg('');
    setConfirmCorruptReset(false);

    try {
      const resolved = await resolveEffectiveSettings().catch(() => null);
      if (resolved && resolved.source === 'native') {
        const effectivePrimary = getEffectivePrimaryUrl(resolved.settings);
        setGatewayUrlInput(effectivePrimary);
        setBackupBackendUrl(resolved.settings.backupBackendUrl || '');
        setAutoSwitchToBackup(resolved.settings.autoSwitchToBackup ?? true);
        setActiveServerRole(resolved.stickyActive);
      }

      const initRes = await authService.initialize();
      setStorageBackend(initRes.storageBackend);

      if (initRes.status === 'corrupted') {
        setCorruptedMsg(initRes.error);
        setAuthPhase('corrupted');
        void loadLocalDiagnosticsRef.current();
        return;
      }

      if (initRes.status === 'needs_setup') {
        setAuthPhase('claim');
        void loadLocalDiagnosticsRef.current();
        return;
      }

      if (initRes.status === 'authenticated') {
        setSessionMeta(initRes.session);
        setActiveSessions(initRes.sessions);
        setAuthPhase('authenticated');
        void loadLocalDiagnosticsRef.current();
        void loadGatewayOverviewRef.current();
        return;
      }

      // Locked local vault exists
      if (initRes.ownerEmailHint && !emailInputRef.current) {
        setEmailInput(initRes.ownerEmailHint);
      }
      setAuthPhase('login');
      void loadLocalDiagnosticsRef.current();
    } catch (err: unknown) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Unable to open encrypted local owner vault.';
      setCorruptedMsg(msg);
      setAuthPhase('corrupted');
      void loadLocalDiagnosticsRef.current();
    }
  }, [authService, resolveEffectiveSettings]);

  const initializeSessionFlowRef = useRef<() => Promise<void>>(initializeSessionFlow);
  initializeSessionFlowRef.current = initializeSessionFlow;

  // Hydrate inputs and run startup probe only on open transition (never loop on keystrokes or error states)
  useEffect(() => {
    if (!isOpen) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) {
      return;
    }
    wasOpenRef.current = true;
    effectiveSettingsRef.current = settings;
    setGatewayUrlInput(getEffectivePrimaryUrl(settings));
    setApiKey(settings.apiKey || '');
    setBackupBackendUrl(settings.backupBackendUrl || '');
    setBackupApiKey(settings.backupApiKey || '');
    setAutoSwitchToBackup(settings.autoSwitchToBackup ?? true);
    setKeepBackupAwake(settings.keepBackupAwake ?? false);
    setGatewayEndpointMissing(false);
    setGatewayAuthError(false);
    void initializeSessionFlowRef.current();
  }, [isOpen, settings]);

  if (!isOpen) return null;

  const persistServerSettings = (overrides?: Partial<AppSettings>) => {
    const cleanPrimary = gatewayUrlInput.trim();
    const updated: AppSettings = {
      ...settings,
      gatewayUrl: cleanPrimary,
      backendUrl: cleanPrimary,
      apiKey: apiKey.trim(),
      backupBackendUrl: backupBackendUrl.trim(),
      backupApiKey: backupApiKey.trim(),
      autoSwitchToBackup,
      keepBackupAwake,
      ...overrides,
    };
    effectiveSettingsRef.current = updated;
    onUpdateSettings(updated);
    return updated;
  };

  const handleSaveClientSettings = () => {
    persistServerSettings();
    setSavedToast(true);
    setTimeout(() => setSavedToast(false), 2000);
    onRefreshHealth();
    loadLocalDiagnostics();
  };

  const handleTestClientConnection = async () => {
    setTestStatus('testing');
    setTestResult('');
    const updated = persistServerSettings();
    try {
      const both = await testBothServers(updated);
      setServerProbes(both);
      setActiveServerRole(both.activeServer);
      setActiveGatewayLabel(both.activeServer === 'backup' ? 'Gateway B' : 'Gateway A');
      if (both.primary.ok || both.backup?.ok) {
        setTestStatus('success');
        const parts: string[] = [];
        if (both.primary.configured) {
          parts.push(`Gateway A ${both.primary.ok ? `${both.primary.latencyMs}ms` : 'ERR'}`);
        }
        if (both.backup?.configured) {
          parts.push(`Gateway B ${both.backup.ok ? `${both.backup.latencyMs}ms` : 'ERR'}`);
        }
        setTestResult(parts.join(' • '));
        if (both.primary.ok) {
          setStickyActiveServer('primary');
          setActiveServerRole('primary');
          setActiveRemainingMs(0);
        } else if (both.backup?.ok && updated.autoSwitchToBackup) {
          setStickyActiveServer('backup');
          setActiveServerRole('backup');
          setActiveRemainingMs(10 * 60 * 1000);
        }
        const anyAdminMounted =
          (both.primary.ok && both.primary.gatewayAdminMounted !== false) ||
          (Boolean(both.backup?.ok) && both.backup?.gatewayAdminMounted !== false);
        if (!anyAdminMounted) {
          setGatewayEndpointMissing(true);
        } else if (authPhase === 'authenticated') {
          void loadGatewayOverview();
        }
      } else {
        setTestStatus('error');
        setTestResult(both.primary.error || both.backup?.error || 'Gateway unreachable');
      }
    } catch (err: unknown) {
      setTestStatus('error');
      setTestResult(err instanceof Error ? err.message : 'Connection test failed');
    }
  };

  const handleOwnerClaim = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    if (passwordInput.length < 10) {
      setAuthError('Password must be at least 10 characters.');
      return;
    }
    if (passwordInput !== confirmPasswordInput) {
      setAuthError('Passwords do not match.');
      return;
    }
    setAuthBusy(true);
    try {
      const challenge = await authService.createOwnerAccount({
        email: emailInput.trim(),
        password: passwordInput,
        confirmPassword: confirmPasswordInput,
      });
      setChallengeId(challenge.challengeId);
      setPasswordInput('');
      setConfirmPasswordInput('');
      setEnrollQrUrl(challenge.qrCodeDataUrl || '');
      setEnrollManualKey(challenge.manualEntryKey || '');
      setTotpCodeInput('');
      setAuthPhase('totp_enroll');
    } catch (err: unknown) {
      setAuthError(err instanceof Error ? err.message : 'Unable to create local owner account.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handlePasswordLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    setAuthBusy(true);
    try {
      const challenge = await authService.verifyPasswordStep({
        email: emailInput.trim(),
        password: passwordInput,
      });
      setPasswordInput('');
      setChallengeId(challenge.challengeId);
      if (challenge.nextStep === 'totp_enroll') {
        setEnrollQrUrl(challenge.qrCodeDataUrl || '');
        setEnrollManualKey(challenge.manualEntryKey || '');
        setTotpCodeInput('');
        setAuthPhase('totp_enroll');
      } else {
        setTotpCodeInput('');
        setAuthPhase('totp_verify');
      }
    } catch (err: unknown) {
      setAuthError(err instanceof Error ? err.message : 'Sign in failed.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleConfirmEnrollment = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    setAuthBusy(true);
    try {
      const res = await authService.completeTotpEnrollment({
        challengeId,
        code: totpCodeInput.trim(),
      });
      setTotpCodeInput('');
      setSessionMeta(res.session);
      setActiveSessions(res.sessions);
      if (Array.isArray(res.recoveryCodes) && res.recoveryCodes.length > 0) {
        setRevealedRecoveryCodes(res.recoveryCodes);
        setAuthPhase('recovery_reveal');
      } else {
        setAuthPhase('authenticated');
        await loadAuthenticatedDashboard();
      }
    } catch (err: unknown) {
      setAuthError(err instanceof Error ? err.message : 'Failed to confirm TOTP setup.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleVerifyTotp = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    setAuthBusy(true);
    try {
      const res = await authService.verifyTotpStep({
        challengeId,
        code: totpCodeInput.trim(),
      });
      setTotpCodeInput('');
      setSessionMeta(res.session);
      setActiveSessions(res.sessions);
      setAuthPhase('authenticated');
      await loadAuthenticatedDashboard();
    } catch (err: unknown) {
      setAuthError(err instanceof Error ? err.message : 'Verification failed.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleVerifyRecoveryCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    setAuthBusy(true);
    try {
      const res = await authService.verifyRecoveryStep({
        challengeId,
        recoveryCode: recoveryCodeInput.trim(),
      });
      setRecoveryCodeInput('');
      setSessionMeta(res.session);
      setActiveSessions(res.sessions);
      setAuthPhase('authenticated');
      await loadAuthenticatedDashboard();
    } catch (err: unknown) {
      setAuthError(err instanceof Error ? err.message : 'Recovery code verification failed.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSignOut = async () => {
    await authService.signOut().catch(() => {});
    setSessionMeta(null);
    setActiveSessions([]);
    setChallengeId('');
    setAuthError('');
    setGeneratedAdminKeyReveal(null);
    setGatewayAdminKey('');
    setPreviousGatewayAdminKey('');
    setAdminKeyStatus(null);
    setAuthPhase('login');
  };

  const handleResetCorruptedVault = async () => {
    setAuthBusy(true);
    setAuthError('');
    try {
      await authService.resetCorruptedVault();
      setCorruptedMsg('');
      setConfirmCorruptReset(false);
      setEmailInput('');
      setPasswordInput('');
      setConfirmPasswordInput('');
      setChallengeId('');
      setAuthPhase('claim');
    } catch (err: unknown) {
      setCorruptedMsg(
        err instanceof Error ? err.message : 'Could not reset damaged local owner vault.'
      );
    } finally {
      setAuthBusy(false);
    }
  };

  const handleRevokeSession = async (sessionId: string) => {
    setSessionActionMsg('');
    try {
      const res = await authService.revokeSession(sessionId);
      setActiveSessions(res.sessions);
      setSessionActionMsg('Session revoked.');
      if (res.revokedCurrent) {
        setSessionMeta(null);
        setAuthPhase('login');
      }
    } catch (err: unknown) {
      setSessionActionMsg(err instanceof Error ? err.message : 'Could not revoke session.');
    }
  };

  const handleRevokeOtherSessions = async () => {
    setSessionActionMsg('');
    try {
      const res = await authService.revokeOtherSessions();
      setActiveSessions(res.sessions);
      setSessionActionMsg(`Revoked ${res.revokedCount} other session(s).`);
    } catch (err: unknown) {
      setSessionActionMsg(err instanceof Error ? err.message : 'Could not revoke sessions.');
    }
  };

  const handleRegenerateRecoveryCodes = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!regenTotpInput.trim()) return;
    setRegenBusy(true);
    setSessionActionMsg('');
    try {
      const res = await authService.regenerateRecoveryCodes(regenTotpInput.trim());
      setRegenTotpInput('');
      setSessionMeta(res.session);
      setActiveSessions(res.sessions);
      setRevealedRecoveryCodes(res.recoveryCodes);
      setAuthPhase('recovery_reveal');
    } catch (err: unknown) {
      setSessionActionMsg(
        err instanceof Error ? err.message : 'Could not regenerate recovery codes.'
      );
    } finally {
      setRegenBusy(false);
    }
  };

  const handleCheckAllWorkers = async () => {
    setCheckingAllWorkers(true);
    try {
      const snapshot = buildCurrentSettingsSnapshot();
      const res = await triggerGatewayCheckAll(snapshot, {
        gatewayAdminKey: gatewayAdminKey.trim() || undefined,
      });
      syncWorkersIntoState(res.servers);
      setGatewaySummary(res.summary);
      setActiveGatewayLabel(res.activeGatewayRole === 'backup' ? 'Gateway B' : 'Gateway A');
      setGatewayClusterError('');
    } catch (err: unknown) {
      setGatewayClusterError(
        err instanceof Error ? err.message : 'Failed to probe all worker peers.'
      );
    } finally {
      setCheckingAllWorkers(false);
    }
  };

  const handleCheckSingleWorker = async (id: WorkerId) => {
    setWorkerBusyId(id);
    setWorkerStatusMsg((p) => ({ ...p, [id]: '' }));
    try {
      const snapshot = buildCurrentSettingsSnapshot();
      const res = await triggerGatewayCheckServer(snapshot, id, {
        gatewayAdminKey: gatewayAdminKey.trim() || undefined,
      });
      setGatewayWorkers((prev) => prev.map((w) => (w.id === id ? res.server : w)));
      setGatewaySummary(res.summary);
      setActiveGatewayLabel(res.activeGatewayRole === 'backup' ? 'Gateway B' : 'Gateway A');
      setWorkerStatusMsg((p) => ({
        ...p,
        [id]: `${res.server.healthStatus.toUpperCase()} (${res.server.lastLatencyMs ?? '—'}ms • circuit=${res.server.circuitState || 'closed'})`,
      }));
    } catch (err: unknown) {
      setWorkerStatusMsg((p) => ({
        ...p,
        [id]: err instanceof Error ? err.message : 'Health check failed.',
      }));
    } finally {
      setWorkerBusyId(null);
    }
  };

  const handleSaveWorker = async (id: WorkerId) => {
    const draft = workerDrafts[id];
    if (!draft) return;
    setWorkerBusyId(id);
    setWorkerStatusMsg((p) => ({ ...p, [id]: '' }));
    try {
      const snapshot = buildCurrentSettingsSnapshot();
      const res = await saveGatewayWorkerConfig(
        snapshot,
        id,
        {
          name: draft.name.trim(),
          url: draft.url.trim(),
          apiKey: draft.apiKey.trim() ? draft.apiKey.trim() : undefined,
          clearApiKey: draft.clearApiKey,
          enabled: draft.enabled,
          priority: draft.priority,
          maxConcurrentRequests: draft.maxConcurrentRequests,
        },
        {
          gatewayAdminKey: gatewayAdminKey.trim() || undefined,
        }
      );
      setGatewayWorkers((prev) => prev.map((w) => (w.id === id ? res.server : w)));
      setGatewaySummary(res.summary);
      setActiveGatewayLabel(res.activeGatewayRole === 'backup' ? 'Gateway B' : 'Gateway A');
      setWorkerDrafts((prev) => ({
        ...prev,
        [id]: {
          ...prev[id],
          apiKey: '',
          clearApiKey: false,
        },
      }));
      setWorkerStatusMsg((p) => ({
        ...p,
        [id]: `Saved on ${res.activeGatewayRole === 'backup' ? 'Gateway B' : 'Gateway A'}.`,
      }));
      // Probe immediately after saving URL/key changes
      const probe = await triggerGatewayCheckServer(snapshot, id, {
        gatewayAdminKey: gatewayAdminKey.trim() || undefined,
      }).catch(() => null);
      if (probe) {
        setGatewayWorkers((prev) => prev.map((w) => (w.id === id ? probe.server : w)));
        setGatewaySummary(probe.summary);
      }
    } catch (err: unknown) {
      setWorkerStatusMsg((p) => ({
        ...p,
        [id]: err instanceof Error ? err.message : 'Failed to save worker config.',
      }));
    } finally {
      setWorkerBusyId(null);
    }
  };

  const handleSaveGatewaySettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingGatewaySettings(true);
    setGatewaySettingsToast('');
    try {
      const snapshot = buildCurrentSettingsSnapshot();
      const res = await saveGatewayClusterSettings(snapshot, gatewaySettings, {
        gatewayAdminKey: gatewayAdminKey.trim() || undefined,
      });
      setGatewaySettings(res.settings);
      setGatewaySummary(res.summary);
      setActiveGatewayLabel(res.activeGatewayRole === 'backup' ? 'Gateway B' : 'Gateway A');
      setGatewaySettingsToast(
        `Rules saved on ${res.activeGatewayRole === 'backup' ? 'Gateway B' : 'Gateway A'}.`
      );
    } catch (err: unknown) {
      setGatewaySettingsToast(
        err instanceof Error ? err.message : 'Failed to save Gateway routing rules.'
      );
    } finally {
      setSavingGatewaySettings(false);
    }
  };

  const handleGenerateInitialAdminKey = async () => {
    setAdminKeyBusy(true);
    setAdminKeyError('');
    setAdminKeyFeedback('');
    try {
      const snapshot = buildCurrentSettingsSnapshot();
      const res = await bootstrapGatewayAdminKey(snapshot);
      setGeneratedAdminKeyReveal(res);
      setCopiedGeneratedAdminKey(false);
      setAdminKeyStatus(res.status);
      setGatewayAdminKey(res.adminKey);
      setGatewayEndpointMissing(false);
      setActiveGatewayLabel(res.activeGatewayRole === 'backup' ? 'Gateway B' : 'Gateway A');
      setAdminKeyFeedback(
        '256-bit Gateway Admin Key generated and verifier saved on the gateway. Copy it now — it is displayed only once.'
      );
      await loadGatewayOverview(res.adminKey);
    } catch (err: unknown) {
      if (err instanceof GatewayAdminRequestError && err.isMissingEndpoint) {
        setGatewayEndpointMissing(true);
        setGatewayClusterError(err.message);
        setAdminKeyError(
          'Gateway Admin routes returned HTTP 404 on this backend. Redeploy the Gateway service with the latest build before generating an admin key (your saved URLs and keys remain intact).'
        );
      } else {
        setAdminKeyError(
          err instanceof Error ? err.message : 'Could not generate Gateway Admin Key.'
        );
      }
    } finally {
      setAdminKeyBusy(false);
    }
  };

  const handleRotateAdminKey = async () => {
    setAdminKeyBusy(true);
    setAdminKeyError('');
    setAdminKeyFeedback('');
    const currentKeySnapshot = gatewayAdminKey.trim();
    try {
      const snapshot = buildCurrentSettingsSnapshot();
      const res = await rotateGatewayAdminKey(snapshot, {
        gatewayAdminKey: currentKeySnapshot || undefined,
      });
      if (currentKeySnapshot && currentKeySnapshot !== res.adminKey) {
        setPreviousGatewayAdminKey(currentKeySnapshot);
      }
      setGeneratedAdminKeyReveal(res);
      setCopiedGeneratedAdminKey(false);
      setAdminKeyStatus(res.status);
      setGatewayAdminKey(res.adminKey);
      setActiveGatewayLabel(res.activeGatewayRole === 'backup' ? 'Gateway B' : 'Gateway A');
      setAdminKeyFeedback(
        'Gateway Admin Key rotated with a 24-hour grace period for your previous key. Copy the new key and update GATEWAY_ADMIN_KEY in your gateway environment variables.'
      );
      await loadGatewayOverview(res.adminKey);
    } catch (err: unknown) {
      setAdminKeyError(
        err instanceof Error ? err.message : 'Could not rotate Gateway Admin Key.'
      );
    } finally {
      setAdminKeyBusy(false);
    }
  };

  const handleRevokePreviousAdminKey = async () => {
    setAdminKeyBusy(true);
    setAdminKeyError('');
    setAdminKeyFeedback('');
    try {
      const snapshot = buildCurrentSettingsSnapshot();
      const res = await revokePreviousGatewayAdminKey(snapshot, {
        gatewayAdminKey: gatewayAdminKey.trim() || undefined,
      });
      setPreviousGatewayAdminKey('');
      setAdminKeyStatus(res.status);
      setAdminKeyFeedback('Previous Gateway Admin Key revoked. Only the active key is accepted now.');
    } catch (err: unknown) {
      setAdminKeyError(
        err instanceof Error ? err.message : 'Could not revoke previous Gateway Admin Key.'
      );
    } finally {
      setAdminKeyBusy(false);
    }
  };

  const handleSyncGateways = async () => {
    setSyncingGateways(true);
    setGatewaySettingsToast('');
    try {
      const snapshot = buildCurrentSettingsSnapshot();
      const sourceRole = activeGatewayLabel === 'Gateway B' ? 'backup' : 'primary';
      const res = await syncGatewayConfigBundle(snapshot, {
        gatewayAdminKey: gatewayAdminKey.trim() || undefined,
        previousGatewayAdminKey: previousGatewayAdminKey.trim() || undefined,
        sourceRole,
      });
      setGatewaySettingsToast(res.message);
      await loadGatewayOverview();
    } catch (err: unknown) {
      setGatewaySettingsToast(
        err instanceof Error ? err.message : 'Failed to synchronize Gateway A & Gateway B.'
      );
    } finally {
      setSyncingGateways(false);
    }
  };

  const handleRunSpeedTest = async () => {
    setSpeedTestRunning(true);
    setSpeedTestError(null);
    setSpeedTestUnsupportedMsg(null);
    const updated = persistServerSettings();
    try {
      const res = await performServerSpeedTest(updated);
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
    return new Date(ms).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  };

  const showMissingEndpointDiagnostic =
    gatewayEndpointMissing ||
    (!gatewaySupported &&
      Boolean(
        serverProbes?.primary?.ok &&
          serverProbes.primary.gatewayAdminMounted === false &&
          (!serverProbes.backup?.configured ||
            !serverProbes.backup.ok ||
            serverProbes.backup.gatewayAdminMounted === false)
      ));

  const diagnosticPassedCount = [
    serverReachable === 'online',
    systemChecks.overlayGranted,
    systemChecks.notificationsGranted,
    systemChecks.mediaGranted,
    systemChecks.installUpdatesGranted,
    systemChecks.batteryUnrestricted,
    systemChecks.floatingServiceRunning,
  ].filter(Boolean).length;

  const renderClientGatewayCard = () => (
    <div className="rounded-2xl bg-[#161618] border border-white/[0.08] p-4 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Server className="w-4 h-4 text-accent" />
          <h3 className="text-sm font-bold text-white">Dual Gateway Connection (A &amp; B)</h3>
        </div>
        {authPhase === 'authenticated' && (
          <span className="text-xs text-neutral-400">
            Active: {activeServerRole === 'backup' ? 'Gateway B' : 'Gateway A'}
            {activeServerRole === 'backup' && activeRemainingMs > 0
              ? ` (${Math.ceil(activeRemainingMs / 60000)}m)`
              : ''}
          </span>
        )}
      </div>

      <div>
        <label className="block text-xs text-neutral-400 mb-1">Gateway A URL (Primary)</label>
        <input
          type="url"
          value={gatewayUrlInput}
          onChange={(e) => setGatewayUrlInput(e.target.value)}
          placeholder="https://omnidrop-gateway-a.onrender.com"
          className="vis-input w-full px-3.5 py-2.5 rounded-xl text-xs min-h-[44px]"
        />
      </div>

      <div>
        <label className="block text-xs text-neutral-400 mb-1">
          Gateway A Client Access Key (memory + device keystore only)
        </label>
        <input
          type="password"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder="••••••••••••••••"
          className="vis-input w-full px-3.5 py-2.5 rounded-xl text-xs min-h-[44px]"
        />
      </div>

      <div className="pt-2 border-t border-white/[0.06] space-y-2.5">
        <div>
          <label className="block text-xs text-neutral-400 mb-1">
            Gateway B URL (Redundant Failover Gateway)
          </label>
          <input
            type="url"
            value={backupBackendUrl}
            onChange={(e) => setBackupBackendUrl(e.target.value)}
            placeholder="https://omnidrop-gateway-b.onrender.com"
            className="vis-input w-full px-3.5 py-2.5 rounded-xl text-xs min-h-[44px]"
          />
        </div>
        <div>
          <label className="block text-xs text-neutral-400 mb-1">Gateway B Client Access Key</label>
          <input
            type="password"
            value={backupApiKey}
            onChange={(e) => setBackupApiKey(e.target.value)}
            placeholder="••••••••••••••••"
            className="vis-input w-full px-3.5 py-2.5 rounded-xl text-xs min-h-[44px]"
          />
        </div>
      </div>

      {authPhase === 'authenticated' && (
        <div className="pt-2 border-t border-white/[0.06]">
          <label className="block text-xs text-neutral-400 mb-1">
            Gateway Admin Key (memory-only, unlocks Worker 1–4 orchestration)
          </label>
          <input
            type="password"
            value={gatewayAdminKey}
            onChange={(e) => setGatewayAdminKey(e.target.value)}
            placeholder="Enter GATEWAY_ADMIN_KEY"
            className="vis-input w-full px-3.5 py-2.5 rounded-xl text-xs min-h-[44px]"
          />
        </div>
      )}

      <button
        type="button"
        onClick={() => setShowLegacyFallback((v) => !v)}
        className="w-full py-2 px-3 rounded-xl bg-white/[0.04] hover:bg-white/[0.07] text-xs text-neutral-300 flex items-center justify-between"
      >
        <span>Failover &amp; Keep-Awake Options</span>
        {showLegacyFallback ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
      </button>

      {showLegacyFallback && (
        <div className="space-y-2.5 pt-1 border-t border-white/[0.06]">
          <label className="flex items-center justify-between py-1.5 cursor-pointer">
            <span className="text-xs text-neutral-200">Auto-failover to Gateway B</span>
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
          <label className="flex items-center justify-between py-1.5 cursor-pointer">
            <span className="text-xs text-neutral-200">Keep Gateway B awake with floating button</span>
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
        </div>
      )}

      <div className="flex items-center gap-2 pt-1">
        <button
          type="button"
          onClick={handleSaveClientSettings}
          className="vis-btn flex-1 min-h-[44px] py-2.5 rounded-xl text-xs font-semibold"
        >
          {savedToast ? 'Saved' : 'Save & Apply'}
        </button>
        <button
          type="button"
          onClick={handleTestClientConnection}
          disabled={testStatus === 'testing'}
          className="vis-btn-secondary px-4 min-h-[44px] py-2.5 rounded-xl text-xs flex items-center gap-1.5"
        >
          {testStatus === 'testing' ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <RefreshCw className="w-3.5 h-3.5" />
          )}
          <span>Test</span>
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
          <div className="p-2.5 rounded-xl bg-black/50 border border-white/[0.06]">
            <div className="text-xs font-semibold text-white">Gateway A</div>
            <div
              className={`text-xs mt-0.5 tabular-nums ${
                serverProbes.primary.ok ? 'text-emerald-400' : 'text-red-400'
              }`}
            >
              {serverProbes.primary.ok
                ? `${serverProbes.primary.latencyMs}ms${
                    serverProbes.primary.gateway?.configuredCount
                      ? ` • ${serverProbes.primary.gateway.onlineCount ?? 0}/${serverProbes.primary.gateway.configuredCount} peers`
                      : ''
                  }`
                : serverProbes.primary.error}
            </div>
          </div>
          {serverProbes.backup && serverProbes.backup.configured && (
            <div className="p-2.5 rounded-xl bg-black/50 border border-white/[0.06]">
              <div className="text-xs font-semibold text-white">Gateway B</div>
              <div
                className={`text-xs mt-0.5 tabular-nums ${
                  serverProbes.backup.ok ? 'text-emerald-400' : 'text-red-400'
                }`}
              >
                {serverProbes.backup.ok
                  ? `${serverProbes.backup.latencyMs}ms${
                      serverProbes.backup.gateway?.configuredCount
                        ? ` • ${serverProbes.backup.gateway.onlineCount ?? 0}/${serverProbes.backup.gateway.configuredCount} peers`
                        : ''
                    }`
                  : serverProbes.backup.error}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );

  // ==================== AUTH GATE SCREENS ====================
  if (authPhase !== 'authenticated') {
    return (
      <div className="fixed inset-0 z-50 bg-black flex flex-col animate-fade-in">
        <div className="sticky top-0 z-20 bg-black/95 backdrop-blur-md border-b border-white/[0.08] px-4 py-3 flex items-center justify-between gap-2 pt-safe">
          <div className="flex items-center gap-2 min-w-0">
            <Lock className="w-4 h-4 text-accent shrink-0" />
            <h2 className="text-base font-bold text-white truncate">OmniDrop Control Center</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-10 h-10 rounded-full flex items-center justify-center text-neutral-400 hover:text-white hover:bg-white/[0.06]"
            aria-label="Close"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-4 py-5">
          <div className="max-w-md mx-auto space-y-4 pb-10">
            {authPhase === 'probing' && (
              <div className="rounded-2xl bg-[#161618] border border-white/[0.08] p-6 flex flex-col items-center text-center gap-3">
                <Loader2 className="w-7 h-7 text-accent animate-spin" />
                <div className="text-sm font-semibold text-white">Unlocking Local Owner Vault</div>
                <p className="text-xs text-neutral-400">
                  Verifying encrypted on-device credentials and local session...
                </p>
              </div>
            )}

            {authPhase === 'corrupted' && (
              <div className="rounded-2xl bg-[#161618] border border-red-500/30 p-4 space-y-3">
                <div className="flex items-start gap-2.5">
                  <AlertCircle className="w-5 h-5 text-red-400 shrink-0 mt-0.5" />
                  <div className="space-y-1 min-w-0">
                    <div className="text-sm font-bold text-white">
                      Local Owner Vault Unavailable
                    </div>
                    <p className="text-xs text-red-200 leading-relaxed">
                      {corruptedMsg ||
                        'The encrypted local owner vault could not be decrypted or is damaged.'}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={initializeSessionFlow}
                    disabled={authBusy}
                    className="vis-btn flex-1 min-h-[44px] py-2.5 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>Retry Unlock</span>
                  </button>
                  {!confirmCorruptReset ? (
                    <button
                      type="button"
                      onClick={() => setConfirmCorruptReset(true)}
                      className="vis-btn-secondary px-4 min-h-[44px] py-2.5 rounded-xl text-xs font-semibold text-red-300"
                    >
                      Reset Vault
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={handleResetCorruptedVault}
                      disabled={authBusy}
                      className="px-4 min-h-[44px] py-2.5 rounded-xl text-xs font-semibold bg-red-600 hover:bg-red-500 text-white"
                    >
                      Confirm Reset
                    </button>
                  )}
                </div>
              </div>
            )}

            {authPhase === 'claim' && (
              <form
                onSubmit={handleOwnerClaim}
                className="rounded-2xl bg-[#161618] border border-white/[0.08] p-4 space-y-3.5"
              >
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <ShieldCheck className="w-4 h-4 text-accent" />
                      <h3 className="text-sm font-bold text-white">First-Run Owner Setup</h3>
                    </div>
                    <span className="text-[11px] text-neutral-400">On-Device Offline</span>
                  </div>
                  <p className="text-xs text-neutral-400 leading-relaxed">
                    Create your local owner account in encrypted device storage and pair a 6-digit
                    authenticator app. No backend connection required.
                  </p>
                </div>

                {authError && (
                  <div className="p-2.5 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-200">
                    {authError}
                  </div>
                )}

                <div>
                  <label className="block text-xs text-neutral-400 mb-1">Owner Email</label>
                  <input
                    type="email"
                    required
                    value={emailInput}
                    onChange={(e) => setEmailInput(e.target.value)}
                    placeholder="owner@example.com"
                    className="vis-input w-full px-3.5 py-2.5 rounded-xl text-xs min-h-[44px]"
                  />
                </div>
                <div>
                  <label className="block text-xs text-neutral-400 mb-1">
                    Owner Password (min 10 characters)
                  </label>
                  <input
                    type="password"
                    required
                    minLength={10}
                    value={passwordInput}
                    onChange={(e) => setPasswordInput(e.target.value)}
                    placeholder="Create a strong password"
                    className="vis-input w-full px-3.5 py-2.5 rounded-xl text-xs min-h-[44px]"
                  />
                </div>
                <div>
                  <label className="block text-xs text-neutral-400 mb-1">Confirm Password</label>
                  <input
                    type="password"
                    required
                    minLength={10}
                    value={confirmPasswordInput}
                    onChange={(e) => setConfirmPasswordInput(e.target.value)}
                    placeholder="Repeat password"
                    className="vis-input w-full px-3.5 py-2.5 rounded-xl text-xs min-h-[44px]"
                  />
                </div>

                <button
                  type="submit"
                  disabled={authBusy}
                  className="vis-btn w-full min-h-[44px] py-2.5 rounded-xl text-xs font-semibold flex items-center justify-center gap-2 disabled:opacity-50"
                >
                  {authBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>Create Owner Account &amp; Pair 2FA</span>
                </button>
              </form>
            )}

            {authPhase === 'login' && (
              <form
                onSubmit={handlePasswordLogin}
                className="rounded-2xl bg-[#161618] border border-white/[0.08] p-4 space-y-3.5"
              >
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Lock className="w-4 h-4 text-accent" />
                      <h3 className="text-sm font-bold text-white">Owner Sign In</h3>
                    </div>
                    <span className="text-[11px] text-neutral-400">
                      {formatStorageBackendLabel(storageBackend)}
                    </span>
                  </div>
                  <p className="text-xs text-neutral-400">
                    Authenticate offline with your local owner credentials and 2FA code to unlock
                    Developer Options.
                  </p>
                </div>

                {authError && (
                  <div className="p-2.5 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-200">
                    {authError}
                  </div>
                )}

                <div>
                  <label className="block text-xs text-neutral-400 mb-1">Owner Email</label>
                  <input
                    type="email"
                    required
                    value={emailInput}
                    onChange={(e) => setEmailInput(e.target.value)}
                    placeholder="owner@example.com"
                    className="vis-input w-full px-3.5 py-2.5 rounded-xl text-xs min-h-[44px]"
                  />
                </div>

                <div>
                  <label className="block text-xs text-neutral-400 mb-1">Password</label>
                  <div className="relative">
                    <input
                      type={showPassword ? 'text' : 'password'}
                      required
                      value={passwordInput}
                      onChange={(e) => setPasswordInput(e.target.value)}
                      placeholder="••••••••••••"
                      className="vis-input w-full px-3.5 py-2.5 pr-10 rounded-xl text-xs min-h-[44px]"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-neutral-400 hover:text-white p-1"
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={authBusy}
                  className="vis-btn w-full min-h-[44px] py-2.5 rounded-xl text-xs font-semibold flex items-center justify-center gap-2 disabled:opacity-50"
                >
                  {authBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>Continue</span>
                </button>
              </form>
            )}

            {authPhase === 'totp_enroll' && (
              <form
                onSubmit={handleConfirmEnrollment}
                className="rounded-2xl bg-[#161618] border border-white/[0.08] p-4 space-y-4"
              >
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <KeyRound className="w-4 h-4 text-accent" />
                    <h3 className="text-sm font-bold text-white">Pair Authenticator App</h3>
                  </div>
                  <p className="text-xs text-neutral-400 leading-relaxed">
                    Scan this QR code in Google Authenticator, 1Password, or Bitwarden, then enter
                    the 6-digit code.
                  </p>
                </div>

                {authError && (
                  <div className="p-2.5 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-200">
                    {authError}
                  </div>
                )}

                {enrollQrUrl && (
                  <div className="flex justify-center p-3 rounded-2xl bg-white">
                    <img src={enrollQrUrl} alt="Authenticator QR Code" className="w-44 h-44" />
                  </div>
                )}

                {enrollManualKey && (
                  <div className="p-3 rounded-xl bg-black border border-white/[0.08] space-y-1.5">
                    <div className="flex items-center justify-between text-[11px] text-neutral-400">
                      <span>Manual Setup Secret</span>
                      <button
                        type="button"
                        onClick={async () => {
                          await navigator.clipboard.writeText(enrollManualKey);
                          setCopiedManualKey(true);
                          setTimeout(() => setCopiedManualKey(false), 1800);
                        }}
                        className="text-accent flex items-center gap-1 font-semibold"
                      >
                        <Copy className="w-3 h-3" />
                        <span>{copiedManualKey ? 'Copied' : 'Copy'}</span>
                      </button>
                    </div>
                    <div className="font-mono text-xs text-white break-all tracking-wider">
                      {enrollManualKey}
                    </div>
                  </div>
                )}

                <div>
                  <label className="block text-xs text-neutral-400 mb-1">6-Digit TOTP Code</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]{6}"
                    maxLength={6}
                    required
                    value={totpCodeInput}
                    onChange={(e) => setTotpCodeInput(e.target.value.replace(/\D/g, ''))}
                    placeholder="123456"
                    className="vis-input w-full px-3.5 py-2.5 rounded-xl text-sm font-mono tracking-[0.35em] text-center min-h-[44px]"
                  />
                </div>

                <button
                  type="submit"
                  disabled={authBusy || totpCodeInput.length !== 6}
                  className="vis-btn w-full min-h-[44px] py-2.5 rounded-xl text-xs font-semibold flex items-center justify-center gap-2 disabled:opacity-50"
                >
                  {authBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>Verify &amp; Finish 2FA Setup</span>
                </button>
              </form>
            )}

            {authPhase === 'totp_verify' && (
              <form
                onSubmit={handleVerifyTotp}
                className="rounded-2xl bg-[#161618] border border-white/[0.08] p-4 space-y-4"
              >
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <KeyRound className="w-4 h-4 text-accent" />
                    <h3 className="text-sm font-bold text-white">2-Step Verification</h3>
                  </div>
                  <p className="text-xs text-neutral-400">
                    Enter the 6-digit code from your authenticator app.
                  </p>
                </div>

                {authError && (
                  <div className="p-2.5 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-200">
                    {authError}
                  </div>
                )}

                <input
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]{6}"
                  maxLength={6}
                  required
                  value={totpCodeInput}
                  onChange={(e) => setTotpCodeInput(e.target.value.replace(/\D/g, ''))}
                  placeholder="000000"
                  className="vis-input w-full px-3.5 py-2.5 rounded-xl text-base font-mono tracking-[0.4em] text-center min-h-[48px]"
                />

                <button
                  type="submit"
                  disabled={authBusy || totpCodeInput.length !== 6}
                  className="vis-btn w-full min-h-[44px] py-2.5 rounded-xl text-xs font-semibold flex items-center justify-center gap-2 disabled:opacity-50"
                >
                  {authBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>Unlock Control Center</span>
                </button>

                <div className="flex items-center justify-between text-xs pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setAuthError('');
                      setAuthPhase('login');
                    }}
                    className="text-neutral-400 hover:text-white"
                  >
                    Back to Login
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setAuthError('');
                      setRecoveryCodeInput('');
                      setAuthPhase('recovery_verify');
                    }}
                    className="text-accent font-semibold"
                  >
                    Use Recovery Code
                  </button>
                </div>
              </form>
            )}

            {authPhase === 'recovery_verify' && (
              <form
                onSubmit={handleVerifyRecoveryCode}
                className="rounded-2xl bg-[#161618] border border-white/[0.08] p-4 space-y-4"
              >
                <div className="space-y-1">
                  <h3 className="text-sm font-bold text-white">Single-Use Recovery Code</h3>
                  <p className="text-xs text-neutral-400">
                    Enter one of your 12-character emergency backup codes (XXXX-XXXX-XXXX).
                  </p>
                </div>

                {authError && (
                  <div className="p-2.5 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-200">
                    {authError}
                  </div>
                )}

                <input
                  type="text"
                  required
                  value={recoveryCodeInput}
                  onChange={(e) => setRecoveryCodeInput(e.target.value.toUpperCase())}
                  placeholder="ABCD-EFGH-JKLM"
                  className="vis-input w-full px-3.5 py-2.5 rounded-xl text-sm font-mono tracking-widest text-center min-h-[44px]"
                />

                <button
                  type="submit"
                  disabled={authBusy}
                  className="vis-btn w-full min-h-[44px] py-2.5 rounded-xl text-xs font-semibold flex items-center justify-center gap-2 disabled:opacity-50"
                >
                  {authBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>Consume Code &amp; Sign In</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setAuthError('');
                    setAuthPhase('totp_verify');
                  }}
                  className="w-full text-xs text-neutral-400 hover:text-white py-1"
                >
                  Use 6-Digit Authenticator Code Instead
                </button>
              </form>
            )}

            {authPhase === 'recovery_reveal' && (
              <div className="rounded-2xl bg-[#161618] border border-amber-500/30 p-4 space-y-4">
                <div className="space-y-1">
                  <div className="flex items-center gap-2 text-amber-300">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    <h3 className="text-sm font-bold text-white">Save Your Recovery Codes Now</h3>
                  </div>
                  <p className="text-xs text-neutral-400 leading-relaxed">
                    These 10 single-use codes are shown only once. Store them safely outside this
                    device in case you lose your authenticator app.
                  </p>
                </div>

                <div className="grid grid-cols-2 gap-2 p-3 rounded-xl bg-black border border-white/[0.08] font-mono text-xs text-white tabular-nums">
                  {revealedRecoveryCodes.map((code, i) => (
                    <div key={i} className="px-2 py-1 rounded bg-white/[0.04] text-center">
                      {code}
                    </div>
                  ))}
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={async () => {
                      await navigator.clipboard.writeText(revealedRecoveryCodes.join('\n'));
                      setCopiedRecoveryCodes(true);
                      setTimeout(() => setCopiedRecoveryCodes(false), 2000);
                    }}
                    className="vis-btn-secondary flex-1 min-h-[44px] py-2.5 rounded-xl text-xs flex items-center justify-center gap-1.5"
                  >
                    <Copy className="w-3.5 h-3.5" />
                    <span>{copiedRecoveryCodes ? 'Copied All' : 'Copy All Codes'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      setRevealedRecoveryCodes([]);
                      setAuthPhase('authenticated');
                      await loadAuthenticatedDashboard();
                    }}
                    className="vis-btn flex-1 min-h-[44px] py-2.5 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5"
                  >
                    <Check className="w-3.5 h-3.5" />
                    <span>Continue</span>
                  </button>
                </div>
              </div>
            )}

            {/* Collapsible Client Gateway Endpoint Config accessible offline without backend auth */}
            <div className="pt-1">
              <button
                type="button"
                onClick={() => setShowClientEndpointEditor((v) => !v)}
                className="w-full py-2.5 px-3.5 rounded-xl bg-[#161618] border border-white/[0.08] text-xs text-neutral-300 flex items-center justify-between min-h-[44px]"
              >
                <span>Configure Client Gateway Connection</span>
                {showClientEndpointEditor ? (
                  <ChevronUp className="w-4 h-4" />
                ) : (
                  <ChevronDown className="w-4 h-4" />
                )}
              </button>
              {showClientEndpointEditor && (
                <div className="mt-3 space-y-3">{renderClientGatewayCard()}</div>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ==================== AUTHENTICATED CONTROL CENTER ====================
  return (
    <div className="fixed inset-0 z-50 bg-black flex flex-col animate-fade-in">
      {/* Top Bar */}
      <div className="sticky top-0 z-20 bg-black/95 backdrop-blur-md border-b border-white/[0.08] px-4 py-3 flex items-center justify-between gap-2 pt-safe">
        <div className="flex items-center gap-2 min-w-0">
          <ShieldCheck className="w-4 h-4 text-accent shrink-0" />
          <div className="min-w-0">
            <h2 className="text-sm font-bold text-white truncate">OmniDrop Control Center</h2>
            {gatewaySupported && gatewaySummary && (
              <div className="text-[11px] text-neutral-400 tabular-nums truncate">
                {gatewaySummary.onlineCount}/4 Online •{' '}
                {gatewaySummary.activeServerName || 'No active worker'}
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={handleSignOut}
            className="h-9 px-2.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] text-xs text-neutral-300 flex items-center gap-1.5"
            aria-label="Sign out"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Sign Out</span>
          </button>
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
        <div className="max-w-md mx-auto space-y-4 pb-24">
          {/* -------------------- TAB 1: HOME -------------------- */}
          {activeTab === 'home' && (
            <>
              {/* Gateway Overview Hero */}
              <div className="rounded-2xl bg-[#161618] border border-white/[0.08] p-4 space-y-3.5">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-xs text-neutral-400">
                      Current Active Gateway:{' '}
                      <span className="text-white font-semibold">
                        {activeGatewayLabel}
                        {gatewaySummary?.instanceId ? ` (${gatewaySummary.instanceId})` : ''}
                      </span>
                    </div>
                    <div className="text-lg font-bold text-white flex items-center gap-2 mt-0.5 capitalize">
                      <span>
                        {gatewaySummary?.overallStatus ||
                          (serverReachable === 'online' ? 'Online' : 'Offline')}
                      </span>
                      {serverReachable === 'online' && serverPingMs !== null && (
                        <span className="text-xs font-semibold text-emerald-400 tabular-nums">
                          {serverPingMs}ms
                        </span>
                      )}
                      {gatewaySummary && (
                        <span className="text-xs font-semibold text-accent tabular-nums">
                          {gatewaySummary.onlineCount}/4 Active
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={loadAuthenticatedDashboard}
                      className="vis-btn-secondary px-3 min-h-[40px] rounded-xl text-xs flex items-center gap-1"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>Refresh</span>
                    </button>
                  </div>
                </div>

                {/* Gateway A & Gateway B Redundancy Status */}
                {serverProbes && (
                  <div className="grid grid-cols-2 gap-2 text-xs">
                    <div className="p-2.5 rounded-xl bg-black/60 border border-white/[0.06]">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-white">Gateway A</span>
                        <span
                          className={`text-[10px] px-1.5 py-0.5 rounded border ${
                            serverProbes.primary.ok
                              ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                              : 'bg-red-500/15 text-red-300 border-red-500/30'
                          }`}
                        >
                          {serverProbes.primary.ok ? 'Online' : 'Offline'}
                        </span>
                      </div>
                      <div className="text-[11px] text-neutral-400 mt-1 tabular-nums">
                        {serverProbes.primary.ok
                          ? `${serverProbes.primary.latencyMs}ms${
                              serverProbes.primary.gateway?.configuredCount
                                ? ` • ${serverProbes.primary.gateway.onlineCount ?? 0}/${serverProbes.primary.gateway.configuredCount} peers`
                                : ''
                            }`
                          : serverProbes.primary.error || 'Unreachable'}
                      </div>
                    </div>

                    <div className="p-2.5 rounded-xl bg-black/60 border border-white/[0.06]">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-white">Gateway B</span>
                        <span
                          className={`text-[10px] px-1.5 py-0.5 rounded border ${
                            !serverProbes.backup?.configured
                              ? 'bg-white/[0.05] text-neutral-400 border-white/[0.1]'
                              : serverProbes.backup.ok
                              ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                              : 'bg-red-500/15 text-red-300 border-red-500/30'
                          }`}
                        >
                          {!serverProbes.backup?.configured
                            ? 'Unset'
                            : serverProbes.backup.ok
                            ? 'Standby OK'
                            : 'Offline'}
                        </span>
                      </div>
                      <div className="text-[11px] text-neutral-400 mt-1 tabular-nums">
                        {!serverProbes.backup?.configured
                          ? 'Optional failover'
                          : serverProbes.backup.ok
                          ? `${serverProbes.backup.latencyMs}ms${
                              serverProbes.backup.gateway?.configuredCount
                                ? ` • ${serverProbes.backup.gateway.onlineCount ?? 0}/${serverProbes.backup.gateway.configuredCount} peers`
                                : ''
                            }`
                          : serverProbes.backup.error || 'Unreachable'}
                      </div>
                    </div>
                  </div>
                )}

                {gatewaySupported && gatewaySummary ? (
                  <>
                    <div className="grid grid-cols-4 gap-2 text-center text-xs tabular-nums">
                      <div className="p-2 rounded-xl bg-black/60 border border-white/[0.06]">
                        <div className="text-neutral-500 text-[10px]">Requests</div>
                        <div className="text-white font-bold mt-0.5">
                          {gatewaySummary.totalRequests}
                        </div>
                      </div>
                      <div className="p-2 rounded-xl bg-black/60 border border-white/[0.06]">
                        <div className="text-neutral-500 text-[10px]">Success</div>
                        <div className="text-emerald-400 font-bold mt-0.5">
                          {gatewaySummary.totalSuccesses}
                        </div>
                      </div>
                      <div className="p-2 rounded-xl bg-black/60 border border-white/[0.06]">
                        <div className="text-neutral-500 text-[10px]">Errors</div>
                        <div className="text-red-400 font-bold mt-0.5">
                          {gatewaySummary.totalErrors}
                        </div>
                      </div>
                      <div className="p-2 rounded-xl bg-black/60 border border-white/[0.06]">
                        <div className="text-neutral-500 text-[10px]">Avg ms</div>
                        <div className="text-white font-bold mt-0.5">
                          {gatewaySummary.avgLatencyMs ?? '—'}
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-neutral-400 pt-1">
                      <span>
                        Top Peer:{' '}
                        <strong className="text-white">
                          {gatewaySummary.activeServerName || 'None'}
                        </strong>
                        {gatewaySummary.strategy ? ` (${gatewaySummary.strategy})` : ''}
                      </span>
                      <span className="tabular-nums">
                        In-Flight: <strong className="text-white">{gatewaySummary.activeRequests ?? 0}</strong>
                        {typeof gatewaySummary.openCircuitsCount === 'number' &&
                        gatewaySummary.openCircuitsCount > 0
                          ? ` • ${gatewaySummary.openCircuitsCount} open circuit`
                          : ''}
                      </span>
                    </div>
                  </>
                ) : showMissingEndpointDiagnostic ? (
                  <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-200 space-y-1">
                    <div className="font-semibold text-amber-100">
                      Gateway Admin Routes Missing (HTTP 404)
                    </div>
                    <p className="text-amber-200/90 leading-relaxed">
                      Backend <code className="text-white">/health</code> returned HTTP 200, but{' '}
                      <code className="text-white">/gateway-admin/*</code> returned HTTP 404. This is
                      not an API key error — redeploy the Gateway service with the latest build. Your
                      local Developer Options and saved gateway URLs/keys remain unlocked.
                    </p>
                  </div>
                ) : (
                  <p className="text-xs text-neutral-400">
                    Developer Control Center unlocked locally ({formatStorageBackendLabel(storageBackend)}).
                    {gatewayClusterError ? ` ${gatewayClusterError}` : ' Configure Gateway URLs and Admin Key in Settings to inspect all 4 worker peers.'}
                  </p>
                )}
              </div>

              {/* Quick 4 Equal Peer Worker Pool Grid */}
              {gatewaySupported && gatewayWorkers.length > 0 && (
                <div className="rounded-2xl bg-[#161618] border border-white/[0.08] p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-bold text-white">Equal Peer Workers (1–4)</h3>
                    <button
                      type="button"
                      onClick={handleCheckAllWorkers}
                      disabled={checkingAllWorkers}
                      className="text-xs text-accent font-semibold flex items-center gap-1"
                    >
                      {checkingAllWorkers && <Loader2 className="w-3 h-3 animate-spin" />}
                      <span>Probe All</span>
                    </button>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    {gatewayWorkers.map((w) => (
                      <button
                        key={w.id}
                        type="button"
                        onClick={() => setActiveTab('servers')}
                        className="p-3 rounded-xl bg-black/60 border border-white/[0.06] text-left space-y-1.5 hover:border-white/[0.16] transition-colors"
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="text-xs font-bold text-white truncate">{w.name}</span>
                          <span
                            className={`text-[10px] px-1.5 py-0.5 rounded border capitalize ${getHealthBadgeStyle(
                              w.healthStatus
                            )}`}
                          >
                            {w.healthStatus}
                          </span>
                        </div>
                        <div className="text-[11px] text-neutral-400 tabular-nums flex items-center justify-between">
                          <span>
                            DL {w.workerActiveDownloads ?? 0}/{w.workerMaxDownloads ?? '—'}
                          </span>
                          <span>
                            {w.avgResponseTimeMs !== null
                              ? `${w.avgResponseTimeMs}ms`
                              : w.lastLatencyMs !== null
                              ? `${w.lastLatencyMs}ms`
                              : '—'}
                          </span>
                        </div>
                        <div className="text-[10px] text-neutral-500 flex items-center justify-between">
                          <span>Circuit: {w.circuitState || 'closed'}</span>
                          <span className="tabular-nums">
                            {w.successCount} ok / {w.errorCount} err
                          </span>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Owner Security & Active Sessions */}
              <div className="rounded-2xl bg-[#161618] border border-white/[0.08] p-4 space-y-3.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Smartphone className="w-4 h-4 text-accent" />
                    <h3 className="text-sm font-bold text-white">Owner Security &amp; Sessions</h3>
                  </div>
                  <span className="text-xs text-neutral-400 tabular-nums">
                    {sessionMeta?.remainingRecoveryCodes ?? 0} backup codes left
                  </span>
                </div>

                {sessionActionMsg && (
                  <div className="p-2.5 rounded-xl bg-white/[0.06] text-xs text-neutral-200">
                    {sessionActionMsg}
                  </div>
                )}

                <div className="space-y-2">
                  {activeSessions.map((sess) => (
                    <div
                      key={sess.id}
                      className="p-3 rounded-xl bg-black/60 border border-white/[0.06] flex items-center justify-between gap-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="font-semibold text-white flex items-center gap-1.5 truncate">
                          <span className="truncate">{sess.ipHint}</span>
                          {sess.isCurrent && (
                            <span className="text-[10px] text-accent font-bold">(This Device)</span>
                          )}
                        </div>
                        <div className="text-[11px] text-neutral-500 truncate mt-0.5">
                          {sess.userAgent}
                        </div>
                      </div>
                      {!sess.isCurrent && (
                        <button
                          type="button"
                          onClick={() => handleRevokeSession(sess.id)}
                          className="px-2.5 py-1.5 rounded-lg bg-red-500/15 text-red-300 text-[11px] font-semibold shrink-0"
                        >
                          Revoke
                        </button>
                      )}
                    </div>
                  ))}
                </div>

                {activeSessions.length > 1 && (
                  <button
                    type="button"
                    onClick={handleRevokeOtherSessions}
                    className="vis-btn-secondary w-full min-h-[42px] py-2 rounded-xl text-xs text-red-300"
                  >
                    Revoke All Other Sessions
                  </button>
                )}

                <form
                  onSubmit={handleRegenerateRecoveryCodes}
                  className="pt-2 border-t border-white/[0.06] space-y-2"
                >
                  <div className="text-xs text-neutral-400">
                    Regenerate 10 single-use recovery codes (requires current 6-digit TOTP)
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]{6}"
                      maxLength={6}
                      value={regenTotpInput}
                      onChange={(e) => setRegenTotpInput(e.target.value.replace(/\D/g, ''))}
                      placeholder="6-digit TOTP"
                      className="vis-input flex-1 px-3 py-2 rounded-xl text-xs font-mono min-h-[42px]"
                    />
                    <button
                      type="submit"
                      disabled={regenBusy || regenTotpInput.length !== 6}
                      className="vis-btn-secondary px-3.5 min-h-[42px] rounded-xl text-xs font-semibold disabled:opacity-50"
                    >
                      {regenBusy ? 'Rotating...' : 'Regenerate'}
                    </button>
                  </div>
                </form>
              </div>
            </>
          )}

          {/* -------------------- TAB 2: DIAGNOSTICS -------------------- */}
          {activeTab === 'diagnostics' && (
            <>
              {/* Local Owner Security Summary */}
              {sessionMeta && (
                <div className="rounded-2xl bg-[#161618] border border-white/[0.08] p-4 space-y-2 text-xs">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-bold text-white">Local Security Vault</h3>
                    <span className="text-emerald-400 font-semibold">Unlocked Locally</span>
                  </div>
                  <div className="flex justify-between text-neutral-400">
                    <span>Storage Protection</span>
                    <span className="text-white">{formatStorageBackendLabel(sessionMeta.storageBackend)}</span>
                  </div>
                  <div className="flex justify-between text-neutral-400">
                    <span>Owner Account</span>
                    <span className="text-white">{sessionMeta.email}</span>
                  </div>
                </div>
              )}

              {/* Server Runtime & Keep-Alive */}
              <div className="rounded-2xl bg-[#161618] border border-white/[0.08] p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Activity className="w-4 h-4 text-accent" />
                    <h3 className="text-sm font-bold text-white">Engine &amp; Keep-Alive</h3>
                  </div>
                  <span
                    className={`text-xs font-medium ${
                      keepAliveStatus.isRunning ? 'text-emerald-400' : 'text-neutral-400'
                    }`}
                  >
                    {keepAliveStatus.isRunning ? 'Keep-Alive On' : 'Idle'}
                  </span>
                </div>

                {serverDiagnostics && (
                  <div className="grid grid-cols-2 gap-2 text-xs">
                    <div className="p-2.5 rounded-xl bg-black/60 border border-white/[0.06]">
                      <div className="text-neutral-500">Extractor (yt-dlp)</div>
                      <div
                        className={`font-semibold mt-0.5 ${
                          serverDiagnostics.ytdlpReady ? 'text-emerald-400' : 'text-amber-400'
                        }`}
                      >
                        {serverDiagnostics.ytdlpReady ? 'Ready' : 'Not Bundled / Gateway'}
                      </div>
                    </div>
                    <div className="p-2.5 rounded-xl bg-black/60 border border-white/[0.06]">
                      <div className="text-neutral-500">Runtime Uptime</div>
                      <div className="text-white font-semibold mt-0.5 tabular-nums">
                        {Math.floor(serverDiagnostics.uptimeSeconds / 60)}m ({serverDiagnostics.nodeVersion})
                      </div>
                    </div>
                    {typeof serverDiagnostics.memoryRssMb === 'number' && (
                      <div className="p-2.5 rounded-xl bg-black/60 border border-white/[0.06]">
                        <div className="text-neutral-500">Process RSS</div>
                        <div className="text-white font-semibold mt-0.5 tabular-nums">
                          {serverDiagnostics.memoryRssMb} MB
                        </div>
                      </div>
                    )}
                    {typeof serverDiagnostics.activeDownloadJobs === 'number' && (
                      <div className="p-2.5 rounded-xl bg-black/60 border border-white/[0.06]">
                        <div className="text-neutral-500">Active Streams</div>
                        <div className="text-white font-semibold mt-0.5 tabular-nums">
                          {serverDiagnostics.activeDownloadJobs}/
                          {serverDiagnostics.maxConcurrentDownloads ?? 2}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div className="p-2.5 rounded-xl bg-black/60 border border-white/[0.06]">
                    <div className="text-neutral-500">Last ping</div>
                    <div className="text-white font-semibold mt-0.5 tabular-nums">
                      {keepAliveStatus.lastPingTime > 0
                        ? `${formatClock(keepAliveStatus.lastPingTime)} (${
                            keepAliveStatus.lastPingMs >= 0
                              ? `${keepAliveStatus.lastPingMs}ms`
                              : keepAliveStatus.lastPingStatus
                          })`
                        : 'Never'}
                    </div>
                  </div>
                  <div className="p-2.5 rounded-xl bg-black/60 border border-white/[0.06]">
                    <div className="text-neutral-500">Next ping</div>
                    <div className="text-white font-semibold mt-0.5 tabular-nums">
                      {keepAliveStatus.isRunning ? formatClock(keepAliveStatus.nextPingTime) : '—'}
                    </div>
                  </div>
                  <div className="p-2.5 rounded-xl bg-black/60 border border-white/[0.06]">
                    <div className="text-neutral-500">Pings today</div>
                    <div className="text-white font-semibold mt-0.5 tabular-nums">
                      {keepAliveStatus.pingsToday}
                    </div>
                  </div>
                  <div className="p-2.5 rounded-xl bg-black/60 border border-white/[0.06]">
                    <div className="text-neutral-500">Est. monthly hours</div>
                    <div className="text-white font-semibold mt-0.5 tabular-nums">
                      {keepAliveStatus.estimatedHoursThisMonth.toFixed(1)}h
                    </div>
                  </div>
                </div>
              </div>

              {/* Speed Test */}
              <div className="rounded-2xl bg-[#161618] border border-white/[0.08] p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Gauge className="w-4 h-4 text-accent" />
                    <h3 className="text-sm font-bold text-white">Throughput Speed Test</h3>
                  </div>
                  <button
                    type="button"
                    onClick={handleRunSpeedTest}
                    disabled={speedTestRunning}
                    className="vis-btn px-3.5 min-h-[38px] rounded-xl text-xs flex items-center gap-1.5 disabled:opacity-50"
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
                    <div className="p-2.5 rounded-xl bg-black/60 border border-white/[0.06]">
                      <div className="text-neutral-500">Speed</div>
                      <div className="text-white font-bold mt-0.5 tabular-nums">
                        {latestSpeedTest.mbps.toFixed(2)} Mbps
                      </div>
                    </div>
                    <div className="p-2.5 rounded-xl bg-black/60 border border-white/[0.06]">
                      <div className="text-neutral-500">Avg Latency</div>
                      <div className="text-white font-bold mt-0.5 tabular-nums">
                        {latestSpeedTest.avgLatencyMs}ms
                      </div>
                    </div>
                    <div className="p-2.5 rounded-xl bg-black/60 border border-white/[0.06]">
                      <div className="text-neutral-500">Verdict</div>
                      <div className="text-accent font-bold mt-0.5">{latestSpeedTest.verdict}</div>
                    </div>
                  </div>
                )}

                {speedTestHistory.length > 0 && (
                  <div className="space-y-1">
                    {speedTestHistory.slice(0, 5).map((item, i) => (
                      <div
                        key={i}
                        className="px-3 py-1.5 rounded-xl bg-black/60 border border-white/[0.06] flex items-center justify-between text-xs tabular-nums"
                      >
                        <span className="text-neutral-400">{item.serverRole}</span>
                        <span className="text-white">{item.mbps.toFixed(2)} Mbps</span>
                        <span className="text-neutral-400">{item.avgLatencyMs}ms</span>
                        <span className="text-accent">{item.verdict}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Android System Diagnostics (7/7) */}
              <div className="rounded-2xl bg-[#161618] border border-white/[0.08] p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="w-4 h-4 text-accent" />
                    <h3 className="text-sm font-bold text-white">Device Checks</h3>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-neutral-400 tabular-nums">
                      {diagnosticPassedCount}/7 Ready
                    </span>
                    <button
                      type="button"
                      onClick={loadLocalDiagnostics}
                      disabled={isRunningChecks}
                      className="text-xs text-accent font-semibold"
                    >
                      Refresh
                    </button>
                  </div>
                </div>

                <div className="space-y-1.5 text-xs">
                  {[
                    {
                      label: 'Gateway reachable',
                      ok: serverReachable === 'online',
                      detail: serverReachable === 'online' ? `${serverPingMs ?? 0}ms` : 'Offline',
                    },
                    {
                      label: 'Display over other apps',
                      ok: systemChecks.overlayGranted,
                      detail: systemChecks.overlayGranted ? 'Granted' : 'Denied',
                    },
                    {
                      label: 'Notifications',
                      ok: systemChecks.notificationsGranted,
                      detail: systemChecks.notificationsGranted ? 'Granted' : 'Disabled',
                    },
                    {
                      label: 'Media access',
                      ok: systemChecks.mediaGranted,
                      detail: systemChecks.mediaGranted ? 'Granted' : 'Denied',
                    },
                    {
                      label: 'Install updates',
                      ok: systemChecks.installUpdatesGranted,
                      detail: systemChecks.installUpdatesGranted ? 'Allowed' : 'Restricted',
                    },
                    {
                      label: 'Battery unrestricted',
                      ok: systemChecks.batteryUnrestricted,
                      detail: systemChecks.batteryUnrestricted ? 'Unrestricted' : 'Optimized',
                    },
                    {
                      label: 'Floating service',
                      ok: systemChecks.floatingServiceRunning,
                      detail: systemChecks.floatingServiceRunning ? 'Running' : 'Stopped',
                    },
                  ].map((row) => (
                    <div
                      key={row.label}
                      className="px-3 py-2 rounded-xl bg-black/60 border border-white/[0.06] flex items-center justify-between"
                    >
                      <span className="text-neutral-200">{row.label}</span>
                      <span
                        className={`flex items-center gap-1 ${
                          row.ok ? 'text-emerald-400' : 'text-amber-400'
                        }`}
                      >
                        {row.ok ? (
                          <CheckCircle2 className="w-3.5 h-3.5" />
                        ) : (
                          <AlertCircle className="w-3.5 h-3.5" />
                        )}
                        <span>{row.detail}</span>
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              {/* Build Info & Logs */}
              <div className="rounded-2xl bg-[#161618] border border-white/[0.08] p-4 space-y-3">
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
                    <span className="text-white tabular-nums">
                      v1.0.{appVersion.versionCode} ({appVersion.versionName})
                    </span>
                  </div>
                </div>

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
              </div>
            </>
          )}

          {/* -------------------- TAB 3: SERVERS (4 EQUAL PEER WORKERS) -------------------- */}
          {activeTab === 'servers' && (
            <>
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-bold text-white">4 Equal Peer Download Workers</h3>
                  <p className="text-xs text-neutral-400">
                    Global fallback pool via {activeGatewayLabel}. Worker API keys stay encrypted on the Gateway.
                  </p>
                </div>
                {gatewaySupported && (
                  <div className="flex items-center gap-1.5 shrink-0">
                    {backupBackendUrl.trim() && (
                      <button
                        type="button"
                        onClick={handleSyncGateways}
                        disabled={syncingGateways}
                        className="vis-btn-secondary px-3 min-h-[40px] rounded-xl text-xs font-semibold flex items-center gap-1 disabled:opacity-50"
                      >
                        {syncingGateways && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                        <span>Sync A↔B</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={handleCheckAllWorkers}
                      disabled={checkingAllWorkers}
                      className="vis-btn px-3.5 min-h-[40px] rounded-xl text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
                    >
                      {checkingAllWorkers ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <RefreshCw className="w-3.5 h-3.5" />
                      )}
                      <span>Test All</span>
                    </button>
                  </div>
                )}
              </div>

              {!gatewaySupported || gatewayWorkers.length === 0 ? (
                showMissingEndpointDiagnostic ? (
                  <div className="rounded-2xl bg-[#161618] border border-amber-500/35 p-4 space-y-3 text-xs text-neutral-300">
                    <div className="flex items-center gap-2 text-amber-300">
                      <AlertTriangle className="w-4 h-4 shrink-0" />
                      <div className="font-semibold text-white">
                        Gateway Admin Endpoints Missing (HTTP 404)
                      </div>
                    </div>
                    <p className="text-amber-100/90 leading-relaxed">
                      <code className="text-white">/health</code> is online (HTTP 200), but{' '}
                      <code className="text-white">/gateway-admin/overview</code> and{' '}
                      <code className="text-white">/gateway-admin/admin-key/bootstrap</code> returned
                      HTTP 404.
                    </p>
                    <p className="text-neutral-400 leading-relaxed">
                      This is caused by an older backend deployment or wrong service role (not an
                      invalid API key or Gateway Admin Key). Redeploy your Gateway service using{' '}
                      <code className="text-neutral-200">OMNIDROP_ROLE=gateway</code> and the updated
                      Node build. Saved URLs, API keys, and local Developer Options remain intact.
                    </p>
                    <div className="flex items-center gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => loadGatewayOverview()}
                        className="vis-btn flex-1 min-h-[42px] rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>Retry Gateway Check</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setActiveTab('settings')}
                        className="vis-btn-secondary px-3.5 min-h-[42px] rounded-xl text-xs font-semibold"
                      >
                        Settings
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="rounded-2xl bg-[#161618] border border-white/[0.08] p-4 space-y-3 text-xs text-neutral-300">
                    <div className="font-semibold text-white">Unlock Gateway Cluster Control</div>
                    {gatewayAuthError && (
                      <div className="p-2.5 rounded-xl bg-red-500/10 border border-red-500/25 text-red-200">
                        Gateway rejected authentication (HTTP 401/403). Verify your{' '}
                        <code className="text-white">GATEWAY_ADMIN_KEY</code> (your saved URLs and
                        keys were preserved).
                      </div>
                    )}
                    <p className="text-neutral-400 leading-relaxed">
                      {gatewayClusterError ||
                        'Connect Gateway A (or B) in Settings and enter your Gateway Admin Key to manage all 4 independent worker peers.'}
                    </p>
                    <div className="flex items-center gap-2">
                      <input
                        type="password"
                        value={gatewayAdminKey}
                        onChange={(e) => setGatewayAdminKey(e.target.value)}
                        placeholder="Enter GATEWAY_ADMIN_KEY (memory-only)"
                        className="vis-input flex-1 px-3 py-2 rounded-xl text-xs min-h-[42px]"
                      />
                      <button
                        type="button"
                        onClick={() => loadGatewayOverview()}
                        className="vis-btn px-4 min-h-[42px] rounded-xl text-xs font-semibold shrink-0"
                      >
                        Connect
                      </button>
                    </div>
                    {(serverProbes?.primary?.adminKeyConfigured === false ||
                      serverProbes?.backup?.adminKeyConfigured === false) && (
                      <div className="pt-2 border-t border-white/[0.06] space-y-2">
                        <p className="text-[11px] text-amber-200/90 leading-relaxed">
                          No Gateway Admin Key is configured on the connected gateway yet. You can generate a 256-bit key now (stores only a salted verifier on the gateway).
                        </p>
                        <button
                          type="button"
                          onClick={handleGenerateInitialAdminKey}
                          disabled={adminKeyBusy}
                          className="vis-btn-secondary w-full min-h-[42px] rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50"
                        >
                          {adminKeyBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                          <KeyRound className="w-3.5 h-3.5" />
                          <span>Generate 256-bit Gateway Admin Key</span>
                        </button>
                        {adminKeyError && (
                          <div className="p-2 rounded-xl bg-red-500/10 text-red-300 text-[11px]">
                            {adminKeyError}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )
              ) : (
                <div className="space-y-4">
                  {gatewayWorkers.map((w) => {
                    const draft = workerDrafts[w.id] || {
                      name: w.name,
                      url: w.url,
                      apiKey: '',
                      clearApiKey: false,
                      enabled: w.enabled,
                      priority: w.priority,
                      maxConcurrentRequests: w.maxConcurrentRequests ?? 0,
                    };
                    const isBusy = workerBusyId === w.id;
                    const circuitState = w.circuitState || 'closed';
                    return (
                      <div
                        key={w.id}
                        className="rounded-2xl bg-[#161618] border border-white/[0.08] p-4 space-y-3"
                      >
                        <div className="flex items-center justify-between gap-2 pb-2 border-b border-white/[0.06]">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="w-6 h-6 rounded-lg bg-white/[0.06] text-xs font-bold text-white flex items-center justify-center tabular-nums">
                              {w.slot}
                            </span>
                            <div className="min-w-0">
                              <div className="text-sm font-bold text-white truncate">{w.name}</div>
                              <div className="text-[11px] text-neutral-400 tabular-nums">
                                Peer Weight #{w.priority} • {w.successCount} ok / {w.errorCount} err
                              </div>
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <span
                              className={`text-[10px] px-2 py-0.5 rounded-lg border uppercase font-semibold ${getCircuitBadgeStyle(
                                circuitState
                              )}`}
                            >
                              {circuitState.replace('_', '-')}
                            </span>
                            <span
                              className={`text-[11px] px-2 py-0.5 rounded-lg border capitalize ${getHealthBadgeStyle(
                                w.healthStatus
                              )}`}
                            >
                              {w.healthStatus}
                            </span>
                          </div>
                        </div>

                        <div className="grid grid-cols-2 gap-2 text-xs tabular-nums">
                          <div className="p-2 rounded-xl bg-black/60 border border-white/[0.06]">
                            <span className="text-neutral-500">Avg Latency:</span>{' '}
                            <span className="text-white font-semibold">
                              {w.avgResponseTimeMs !== null ? `${w.avgResponseTimeMs}ms` : '—'}
                            </span>
                          </div>
                          <div className="p-2 rounded-xl bg-black/60 border border-white/[0.06]">
                            <span className="text-neutral-500">Downloads / Cap:</span>{' '}
                            <span className="text-white font-semibold">
                              {w.workerActiveDownloads ?? 0}/{w.workerMaxDownloads ?? '—'} (req {w.activeRequests ?? 0})
                            </span>
                          </div>
                          <div className="p-2 rounded-xl bg-black/60 border border-white/[0.06]">
                            <span className="text-neutral-500">Last OK:</span>{' '}
                            <span className="text-white font-semibold">
                              {w.lastSuccessfulHealthCheck ? formatClock(w.lastSuccessfulHealthCheck) : 'Never'}
                            </span>
                          </div>
                          <div className="p-2 rounded-xl bg-black/60 border border-white/[0.06]">
                            <span className="text-neutral-500">Last Fail:</span>{' '}
                            <span className="text-white font-semibold">
                              {w.lastFailureAt ? formatClock(w.lastFailureAt) : 'None'}
                            </span>
                          </div>
                        </div>

                        {Array.isArray(w.healthHistory) && w.healthHistory.length > 0 && (
                          <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl bg-black/50 border border-white/[0.05]">
                            <span className="text-[10px] text-neutral-500">Recent Checks</span>
                            <div className="flex items-center gap-1 flex-wrap justify-end">
                              {w.healthHistory.slice(-15).map((entry, idx) => (
                                <span
                                  key={`${w.id}-hh-${idx}`}
                                  title={`${entry.ok ? 'OK' : entry.errorCode || 'ERR'} (${entry.latencyMs}ms)`}
                                  className={`w-2 h-2 rounded-full ${
                                    entry.ok ? 'bg-emerald-400' : 'bg-red-400'
                                  }`}
                                />
                              ))}
                            </div>
                          </div>
                        )}

                        {w.lastErrorReason && (w.healthStatus !== 'healthy' || circuitState !== 'closed') && (
                          <div className="p-2 rounded-xl bg-red-500/10 border border-red-500/20 text-[11px] text-red-200">
                            {w.lastErrorCode ? `${w.lastErrorCode}: ` : ''}
                            {w.lastErrorReason}
                          </div>
                        )}

                        <div className="space-y-2.5 text-xs">
                          <div className="grid grid-cols-4 gap-2">
                            <div className="col-span-2">
                              <label className="block text-[11px] text-neutral-400 mb-1">
                                Peer Name
                              </label>
                              <input
                                type="text"
                                value={draft.name}
                                onChange={(e) =>
                                  setWorkerDrafts((p) => ({
                                    ...p,
                                    [w.id]: { ...draft, name: e.target.value },
                                  }))
                                }
                                className="vis-input w-full px-3 py-2 rounded-xl text-xs min-h-[42px]"
                              />
                            </div>
                            <div>
                              <label className="block text-[11px] text-neutral-400 mb-1">
                                Weight
                              </label>
                              <select
                                value={draft.priority}
                                onChange={(e) =>
                                  setWorkerDrafts((p) => ({
                                    ...p,
                                    [w.id]: { ...draft, priority: Number(e.target.value) },
                                  }))
                                }
                                className="vis-input w-full px-2 py-2 rounded-xl text-xs min-h-[42px]"
                              >
                                {[1, 2, 3, 4].map((n) => (
                                  <option key={n} value={n}>
                                    #{n}
                                  </option>
                                ))}
                              </select>
                            </div>
                            <div>
                              <label className="block text-[11px] text-neutral-400 mb-1">
                                Max Req
                              </label>
                              <input
                                type="number"
                                min={0}
                                max={100}
                                value={draft.maxConcurrentRequests}
                                onChange={(e) =>
                                  setWorkerDrafts((p) => ({
                                    ...p,
                                    [w.id]: {
                                      ...draft,
                                      maxConcurrentRequests: Math.min(
                                        100,
                                        Math.max(0, Number(e.target.value) || 0)
                                      ),
                                    },
                                  }))
                                }
                                className="vis-input w-full px-2 py-2 rounded-xl text-xs tabular-nums min-h-[42px]"
                              />
                            </div>
                          </div>

                          <div>
                            <label className="block text-[11px] text-neutral-400 mb-1">
                              Worker Endpoint URL
                            </label>
                            <input
                              type="url"
                              value={draft.url}
                              onChange={(e) =>
                                setWorkerDrafts((p) => ({
                                  ...p,
                                  [w.id]: { ...draft, url: e.target.value },
                                }))
                              }
                              placeholder={`https://omnidrop-worker-${w.slot}.onrender.com`}
                              className="vis-input w-full px-3 py-2 rounded-xl text-xs min-h-[42px]"
                            />
                          </div>

                          <div>
                            <div className="flex items-center justify-between text-[11px] text-neutral-400 mb-1">
                              <span>
                                Worker x-api-key {w.hasApiKey ? `(${w.apiKeyHint})` : '(none)'}
                              </span>
                              {w.hasApiKey && (
                                <label className="flex items-center gap-1 text-red-300 cursor-pointer">
                                  <input
                                    type="checkbox"
                                    checked={draft.clearApiKey}
                                    onChange={(e) =>
                                      setWorkerDrafts((p) => ({
                                        ...p,
                                        [w.id]: { ...draft, clearApiKey: e.target.checked },
                                      }))
                                    }
                                    className="accent-red-500"
                                  />
                                  <span>Clear key</span>
                                </label>
                              )}
                            </div>
                            <input
                              type="password"
                              value={draft.apiKey}
                              onChange={(e) =>
                                setWorkerDrafts((p) => ({
                                  ...p,
                                  [w.id]: {
                                    ...draft,
                                    apiKey: e.target.value,
                                    clearApiKey: false,
                                  },
                                }))
                              }
                              placeholder={
                                w.hasApiKey
                                  ? 'Leave blank to keep stored encrypted key'
                                  : 'Enter worker x-api-key'
                              }
                              className="vis-input w-full px-3 py-2 rounded-xl text-xs min-h-[42px]"
                            />
                          </div>

                          <label className="flex items-center justify-between py-1 cursor-pointer">
                            <span className="text-xs text-neutral-200">Peer Enabled in Global Pool</span>
                            <input
                              type="checkbox"
                              checked={draft.enabled}
                              onChange={(e) =>
                                setWorkerDrafts((p) => ({
                                  ...p,
                                  [w.id]: { ...draft, enabled: e.target.checked },
                                }))
                              }
                              className="accent-orange-500 w-4 h-4"
                            />
                          </label>
                        </div>

                        {workerStatusMsg[w.id] && (
                          <div className="text-xs text-neutral-200 px-2.5 py-1.5 rounded-xl bg-white/[0.05]">
                            {workerStatusMsg[w.id]}
                          </div>
                        )}

                        <div className="flex items-center gap-2 pt-1">
                          <button
                            type="button"
                            onClick={() => handleSaveWorker(w.id)}
                            disabled={isBusy}
                            className="vis-btn flex-1 min-h-[44px] rounded-xl text-xs font-semibold disabled:opacity-50"
                          >
                            {isBusy ? 'Saving...' : 'Save Node'}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleCheckSingleWorker(w.id)}
                            disabled={isBusy}
                            className="vis-btn-secondary px-4 min-h-[44px] rounded-xl text-xs flex items-center gap-1.5 disabled:opacity-50"
                          >
                            <RefreshCw className={`w-3.5 h-3.5 ${isBusy ? 'animate-spin' : ''}`} />
                            <span>Test</span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {/* -------------------- TAB 4: SETTINGS -------------------- */}
          {activeTab === 'settings' && (
            <>
              {/* Gateway Routing & Failover Settings */}
              {gatewaySupported && (
                <form
                  onSubmit={handleSaveGatewaySettings}
                  className="rounded-2xl bg-[#161618] border border-white/[0.08] p-4 space-y-3"
                >
                  <div className="flex items-center justify-between gap-2 pb-2 border-b border-white/[0.06]">
                    <div className="flex items-center gap-2">
                      <SlidersHorizontal className="w-4 h-4 text-accent" />
                      <h3 className="text-sm font-bold text-white">Gateway Routing &amp; Failover</h3>
                    </div>
                    <span className="text-[11px] text-neutral-400">
                      {gatewayPersistenceInfo?.mode === 'persistent_disk'
                        ? 'Persistent Disk'
                        : 'Ephemeral'}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-2.5 text-xs">
                    <div>
                      <label className="block text-[11px] text-neutral-400 mb-1">
                        Routing Strategy
                      </label>
                      <select
                        value={gatewaySettings.routingStrategy}
                        onChange={(e) =>
                          setGatewaySettings((s) => ({
                            ...s,
                            routingStrategy: e.target.value as GatewayRoutingStrategy,
                          }))
                        }
                        className="vis-input w-full px-3 py-2 rounded-xl text-xs min-h-[42px]"
                      >
                        <option value="adaptive">Adaptive (Load + Latency)</option>
                        <option value="least_loaded">Least Loaded</option>
                        <option value="latency">Lowest Latency</option>
                        <option value="round_robin">Round Robin</option>
                        <option value="priority">Priority Weight (1→4)</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] text-neutral-400 mb-1">
                        Max Failover Retries
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={4}
                        value={gatewaySettings.maxRetryAttempts}
                        onChange={(e) =>
                          setGatewaySettings((s) => ({
                            ...s,
                            maxRetryAttempts: Math.min(4, Math.max(1, Number(e.target.value) || 1)),
                          }))
                        }
                        className="vis-input w-full px-3 py-2 rounded-xl text-xs tabular-nums min-h-[42px]"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-neutral-400 mb-1">
                        Health Check Interval (s)
                      </label>
                      <input
                        type="number"
                        min={5}
                        max={300}
                        value={Math.round(gatewaySettings.healthCheckIntervalMs / 1000)}
                        onChange={(e) =>
                          setGatewaySettings((s) => ({
                            ...s,
                            healthCheckIntervalMs:
                              Math.min(300, Math.max(5, Number(e.target.value) || 30)) * 1000,
                          }))
                        }
                        className="vis-input w-full px-3 py-2 rounded-xl text-xs tabular-nums min-h-[42px]"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-neutral-400 mb-1">
                        Connect Timeout (s)
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={60}
                        value={Math.round(gatewaySettings.connectTimeoutMs / 1000)}
                        onChange={(e) =>
                          setGatewaySettings((s) => ({
                            ...s,
                            connectTimeoutMs:
                              Math.min(60, Math.max(1, Number(e.target.value) || 10)) * 1000,
                          }))
                        }
                        className="vis-input w-full px-3 py-2 rounded-xl text-xs tabular-nums min-h-[42px]"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-neutral-400 mb-1">
                        Header Timeout (s)
                      </label>
                      <input
                        type="number"
                        min={3}
                        max={120}
                        value={Math.round(gatewaySettings.responseTimeoutMs / 1000)}
                        onChange={(e) =>
                          setGatewaySettings((s) => ({
                            ...s,
                            responseTimeoutMs:
                              Math.min(120, Math.max(3, Number(e.target.value) || 45)) * 1000,
                          }))
                        }
                        className="vis-input w-full px-3 py-2 rounded-xl text-xs tabular-nums min-h-[42px]"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-neutral-400 mb-1">
                        Circuit Cooldown (s)
                      </label>
                      <input
                        type="number"
                        min={5}
                        max={600}
                        value={Math.round(gatewaySettings.circuitCooldownMs / 1000)}
                        onChange={(e) =>
                          setGatewaySettings((s) => ({
                            ...s,
                            circuitCooldownMs:
                              Math.min(600, Math.max(5, Number(e.target.value) || 30)) * 1000,
                          }))
                        }
                        className="vis-input w-full px-3 py-2 rounded-xl text-xs tabular-nums min-h-[42px]"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-neutral-400 mb-1">
                        Per-Worker Max Concurrent
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={100}
                        value={gatewaySettings.perWorkerMaxConcurrent ?? 0}
                        onChange={(e) =>
                          setGatewaySettings((s) => ({
                            ...s,
                            perWorkerMaxConcurrent: Math.min(
                              100,
                              Math.max(0, Number(e.target.value) || 0)
                            ),
                          }))
                        }
                        className="vis-input w-full px-3 py-2 rounded-xl text-xs tabular-nums min-h-[42px]"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-neutral-400 mb-1">
                        Half-Open Probes Limit
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={5}
                        value={gatewaySettings.halfOpenMaxProbes ?? 1}
                        onChange={(e) =>
                          setGatewaySettings((s) => ({
                            ...s,
                            halfOpenMaxProbes: Math.min(5, Math.max(1, Number(e.target.value) || 1)),
                          }))
                        }
                        className="vis-input w-full px-3 py-2 rounded-xl text-xs tabular-nums min-h-[42px]"
                      />
                    </div>
                  </div>

                  <label className="flex items-center justify-between py-1.5 cursor-pointer">
                    <span className="text-xs text-neutral-200">
                      Automatic pre-header worker failover
                    </span>
                    <input
                      type="checkbox"
                      checked={gatewaySettings.failoverEnabled}
                      onChange={(e) =>
                        setGatewaySettings((s) => ({ ...s, failoverEnabled: e.target.checked }))
                      }
                      className="accent-orange-500 w-4 h-4"
                    />
                  </label>

                  {gatewaySettingsToast && (
                    <div className="p-2.5 rounded-xl bg-white/[0.06] text-xs text-neutral-200">
                      {gatewaySettingsToast}
                    </div>
                  )}

                  <div className="flex items-center gap-2">
                    <button
                      type="submit"
                      disabled={savingGatewaySettings}
                      className="vis-btn flex-1 min-h-[44px] rounded-xl text-xs font-semibold disabled:opacity-50"
                    >
                      {savingGatewaySettings ? 'Saving Rules...' : 'Save Gateway Rules'}
                    </button>
                    {backupBackendUrl.trim() && (
                      <button
                        type="button"
                        onClick={handleSyncGateways}
                        disabled={syncingGateways}
                        className="vis-btn-secondary px-4 min-h-[44px] rounded-xl text-xs font-semibold disabled:opacity-50"
                      >
                        {syncingGateways ? 'Syncing...' : 'Sync A ↔ B'}
                      </button>
                    )}
                  </div>
                </form>
              )}

              {/* Client Gateway Connection */}
              {renderClientGatewayCard()}

              {/* Gateway Admin Key Generation & Zero-Lockout Rotation */}
              <div className="rounded-2xl bg-[#161618] border border-white/[0.08] p-4 space-y-3">
                <div className="flex items-center justify-between gap-2 pb-2 border-b border-white/[0.06]">
                  <div className="flex items-center gap-2">
                    <KeyRound className="w-4 h-4 text-accent" />
                    <h3 className="text-sm font-bold text-white">Gateway Admin Key (256-bit)</h3>
                  </div>
                  <span
                    className={`text-[10px] px-2 py-0.5 rounded-lg border font-semibold ${
                      showMissingEndpointDiagnostic
                        ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                        : adminKeyStatus?.configured
                        ? adminKeyStatus.envNeedsUpdate
                          ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                          : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                        : serverProbes?.primary?.adminKeyConfigured
                        ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                        : 'bg-white/[0.06] text-neutral-400 border-white/[0.1]'
                    }`}
                  >
                    {showMissingEndpointDiagnostic
                      ? 'Routes Missing (404)'
                      : adminKeyStatus?.configured
                      ? adminKeyStatus.envNeedsUpdate
                        ? 'Env Sync Needed'
                        : 'Active & Synced'
                      : serverProbes?.primary?.adminKeyConfigured
                      ? 'Configured'
                      : 'Not Set'}
                  </span>
                </div>

                <p className="text-xs text-neutral-400 leading-relaxed">
                  Keys are generated using Node.js <code className="text-neutral-200">crypto.randomBytes(32)</code>{' '}
                  and only a salted cryptographic verifier is saved on the gateway. Ordinary dashboard unlock and server URL testing never require this key. Configure the exact same generated key as{' '}
                  <code className="text-neutral-200">GATEWAY_ADMIN_KEY</code> in the environment variables of Gateway A and Gateway B.
                </p>

                {showMissingEndpointDiagnostic && (
                  <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-200 leading-relaxed">
                    The connected backend responded to <code className="text-white">/health</code>{' '}
                    with HTTP 200, but <code className="text-white">/gateway-admin/*</code>{' '}
                    returned HTTP 404. Redeploy the Gateway service from the latest build before
                    generating or rotating a Gateway Admin Key (this is not an API key error, and
                    your saved URLs/keys are preserved).
                  </div>
                )}

                {adminKeyStatus?.configured && (
                  <div className="p-3 rounded-xl bg-black/60 border border-white/[0.06] space-y-1.5 text-[11px] text-neutral-300">
                    <div className="flex items-center justify-between">
                      <span className="text-neutral-500">Active Key ID</span>
                      <span className="font-mono text-white">{adminKeyStatus.activeKeyId || 'env-key'}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-neutral-500">Env (GATEWAY_ADMIN_KEY)</span>
                      <span className={adminKeyStatus.envMatchesPrimary ? 'text-emerald-400' : 'text-amber-300'}>
                        {adminKeyStatus.envMatchesPrimary
                          ? 'Matches Active Key'
                          : adminKeyStatus.envConfigured
                          ? 'Outdated — Update Env Var'
                          : 'Not Set in Env'}
                      </span>
                    </div>
                    {adminKeyStatus.previousKeyGraceActive && adminKeyStatus.previousKeyExpiresAt && (
                      <div className="flex items-center justify-between text-amber-300 pt-1 border-t border-white/[0.05]">
                        <span>Previous Key Grace Window</span>
                        <span className="tabular-nums">
                          Until {formatClock(adminKeyStatus.previousKeyExpiresAt)}
                        </span>
                      </div>
                    )}
                  </div>
                )}

                {generatedAdminKeyReveal && (
                  <div className="p-3.5 rounded-xl bg-black border border-amber-500/40 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-amber-300">
                        Generated 256-bit Admin Key (Shown Once)
                      </span>
                      <button
                        type="button"
                        onClick={async () => {
                          await navigator.clipboard.writeText(generatedAdminKeyReveal.adminKey);
                          setCopiedGeneratedAdminKey(true);
                          setTimeout(() => setCopiedGeneratedAdminKey(false), 2000);
                        }}
                        className="px-2.5 py-1 rounded-lg bg-accent/20 text-accent text-xs font-semibold flex items-center gap-1"
                      >
                        <Copy className="w-3.5 h-3.5" />
                        <span>{copiedGeneratedAdminKey ? 'Copied' : 'Copy'}</span>
                      </button>
                    </div>
                    <div className="p-2.5 rounded-lg bg-white/[0.04] border border-white/[0.08] font-mono text-[11px] text-white break-all select-all">
                      {generatedAdminKeyReveal.adminKey}
                    </div>
                    <p className="text-[11px] text-neutral-300 leading-relaxed">
                      Save this key now — it will never be shown again. Set{' '}
                      <code className="text-amber-200">GATEWAY_ADMIN_KEY</code> to this exact value in your Gateway A &amp; Gateway B environment variables before dismissing.
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        setGeneratedAdminKeyReveal(null);
                        setCopiedGeneratedAdminKey(false);
                      }}
                      className="vis-btn-secondary w-full min-h-[38px] rounded-xl text-xs font-semibold"
                    >
                      I Saved GATEWAY_ADMIN_KEY — Hide Key
                    </button>
                  </div>
                )}

                {adminKeyFeedback && (
                  <div className="p-2.5 rounded-xl bg-emerald-500/10 border border-emerald-500/25 text-xs text-emerald-200">
                    {adminKeyFeedback}
                  </div>
                )}

                {adminKeyError && (
                  <div className="p-2.5 rounded-xl bg-red-500/10 border border-red-500/25 text-xs text-red-200">
                    {adminKeyError}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  {showMissingEndpointDiagnostic ? (
                    <button
                      type="button"
                      onClick={() => loadGatewayOverview()}
                      className="vis-btn-secondary flex-1 min-h-[44px] px-4 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>Retry Gateway Check</span>
                    </button>
                  ) : !gatewaySupported || !adminKeyStatus?.configured ? (
                    <button
                      type="button"
                      onClick={handleGenerateInitialAdminKey}
                      disabled={adminKeyBusy}
                      className="vis-btn flex-1 min-h-[44px] px-4 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50"
                    >
                      {adminKeyBusy ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <KeyRound className="w-3.5 h-3.5" />
                      )}
                      <span>Generate 256-bit Admin Key</span>
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={handleRotateAdminKey}
                        disabled={adminKeyBusy}
                        className="vis-btn flex-1 min-h-[44px] px-4 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50"
                      >
                        {adminKeyBusy ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <RefreshCw className="w-3.5 h-3.5" />
                        )}
                        <span>Rotate Key (Zero-Lockout)</span>
                      </button>
                      {adminKeyStatus.previousKeyGraceActive && (
                        <button
                          type="button"
                          onClick={handleRevokePreviousAdminKey}
                          disabled={
                            adminKeyBusy ||
                            adminKeyStatus.authMethodUsed === 'previous_verifier' ||
                            adminKeyStatus.authMethodUsed === 'superseded_env'
                          }
                          title={
                            adminKeyStatus.authMethodUsed === 'previous_verifier' ||
                            adminKeyStatus.authMethodUsed === 'superseded_env'
                              ? 'Switch to your new key first before revoking the previous key'
                              : 'Revoke previous key grace window'
                          }
                          className="vis-btn-secondary px-3.5 min-h-[44px] rounded-xl text-xs font-semibold text-red-300 disabled:opacity-50"
                        >
                          Revoke Old Key
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>

              {/* Maintenance Actions */}
              <div className="rounded-2xl bg-[#161618] border border-white/[0.08] p-4 space-y-3">
                <h3 className="text-sm font-bold text-white">Local Cache &amp; Maintenance</h3>
                {maintenanceToast && (
                  <div className="p-2.5 rounded-xl bg-white/[0.06] text-xs text-neutral-200">
                    {maintenanceToast}
                  </div>
                )}
                <div className="grid grid-cols-1 gap-2">
                  <button
                    type="button"
                    onClick={async () => {
                      await VideoDownloader.clearMetadataCache().catch(() => {});
                      setMaintenanceToast('Thumbnail & metadata cache cleared.');
                    }}
                    className="vis-btn-secondary w-full min-h-[44px] py-2 rounded-xl text-xs text-neutral-200 flex items-center justify-center gap-1.5"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Clear Thumbnail &amp; Metadata Cache</span>
                  </button>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={async () => {
                        await VideoDownloader.resetDownloadStats().catch(() => {});
                        setMaintenanceToast('Download stats reset.');
                      }}
                      className="vis-btn-secondary flex-1 min-h-[44px] py-2 rounded-xl text-xs text-neutral-300 flex items-center justify-center gap-1.5"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>Reset Stats</span>
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        await VideoDownloader.clearFailedLinks().catch(() => {});
                        setMaintenanceToast('Failed links queue cleared.');
                      }}
                      className="vis-btn-secondary flex-1 min-h-[44px] py-2 rounded-xl text-xs text-neutral-300 flex items-center justify-center gap-1.5"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Clear Failed Links</span>
                    </button>
                  </div>
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Mobile-First Bottom Tab Bar (Home | Diagnostics | Servers | Settings) */}
      <nav className="sticky bottom-0 z-20 bg-[#0d0d0f]/95 backdrop-blur-md border-t border-white/[0.08] px-2 py-1.5 pb-safe">
        <div className="max-w-md mx-auto grid grid-cols-4 gap-1">
          {(
            [
              { id: 'home', label: 'Home', Icon: Home },
              { id: 'diagnostics', label: 'Diagnostics', Icon: Activity },
              { id: 'servers', label: 'Servers', Icon: Server },
              { id: 'settings', label: 'Settings', Icon: SlidersHorizontal },
            ] as const
          ).map(({ id, label, Icon }) => {
            const active = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => setActiveTab(id)}
                className={`min-h-[46px] rounded-xl flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition-colors ${
                  active
                    ? 'bg-accent/15 text-accent font-semibold'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                <Icon className="w-4 h-4" />
                <span>{label}</span>
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
};
