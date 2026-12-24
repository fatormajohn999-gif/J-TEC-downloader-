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
  Network,
  Cpu,
  History,
  Terminal,
} from 'lucide-react';
import { Capacitor } from '@capacitor/core';
import {
  AppSettings,
  BackendType,
  CircuitBreakerState,
  DevSessionSummary,
  DownloadAttributionItem,
  DownloadHistoryItem,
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
  bulkToggleWorkers,
  checkServerHealth,
  cleanBackendUrl,
  exportGatewayConfigBundle,
  fetchDownloadAttributions,
  fetchGatewayAdminOverview,
  GatewayAdminRequestError,
  getEffectivePrimaryUrl,
  getSpeedTestHistory,
  getStickyActiveServer,
  getStickyActiveServerRemainingMs,
  importGatewayConfigBundle,
  performServerSpeedTest,
  resolveAuthoritativeServerConfig,
  ResolvedAuthoritativeServerConfig,
  revokePreviousGatewayAdminKey,
  rotateGatewayAdminKey,
  saveGatewayClusterSettings,
  saveGatewayWorkerConfig,
  setStickyActiveServer,
  startSingleWorkerTestingMode,
  stopSingleWorkerTestingMode,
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
import { DeveloperOverviewTab } from './developer/DeveloperOverviewTab';
import { DeveloperGatewaysTab } from './developer/DeveloperGatewaysTab';
import { DeveloperWorkersTab, WorkerDraftState } from './developer/DeveloperWorkersTab';
import { DeveloperHistoryTab } from './developer/DeveloperHistoryTab';
import { DeveloperLogsTab } from './developer/DeveloperLogsTab';
import { DeveloperDiagnosticsTab } from './developer/DeveloperDiagnosticsTab';
import { DeveloperSettingsTab } from './developer/DeveloperSettingsTab';

interface DeveloperScreenProps {
  isOpen: boolean;
  onClose: () => void;
  settings: AppSettings;
  onUpdateSettings: (newSettings: AppSettings) => void;
  onRefreshHealth: () => void;
  downloadHistory?: DownloadHistoryItem[];
  authService?: ReturnType<typeof import('../services/localDevAuth').createLocalDevAuthService>;
}

type ControlCenterTab =
  | 'overview'
  | 'gateways'
  | 'workers'
  | 'history'
  | 'logs'
  | 'diagnostics'
  | 'settings';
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

const CANONICAL_WORKER_SLOTS: Array<{ slot: 1 | 2 | 3 | 4; id: WorkerId; defaultName: string }> = [
  { slot: 1, id: 'worker-01', defaultName: 'Worker 01' },
  { slot: 2, id: 'worker-02', defaultName: 'Worker 02' },
  { slot: 3, id: 'worker-03', defaultName: 'Worker 03' },
  { slot: 4, id: 'worker-04', defaultName: 'Worker 04' },
];

function createEmptyWorkerView(slot: 1 | 2 | 3 | 4, id: WorkerId, name: string): GatewayWorkerView {
  return {
    slot,
    id,
    name,
    url: '',
    hasApiKey: false,
    apiKeyHint: '',
    enabled: false,
    priority: slot,
    maxConcurrentRequests: 0,
    backendType: 'node_express',
    healthStatus: 'disabled',
    circuitState: 'closed',
    activeRequests: 0,
    lastSuccessfulHealthCheck: null,
    lastCheckedAt: null,
    lastLatencyMs: null,
    avgResponseTimeMs: null,
    requestCount: 0,
    successCount: 0,
    errorCount: 0,
    consecutiveFailures: 0,
    circuitOpenUntil: null,
    lastErrorCode: null,
    lastErrorReason: null,
  };
}

function normalizeFourWorkerSlots(workers: GatewayWorkerView[]): GatewayWorkerView[] {
  return CANONICAL_WORKER_SLOTS.map(({ slot, id, defaultName }) => {
    const legacyId = `server-${slot}`;
    const existing = workers.find((w) => w.id === id || w.id === legacyId || w.slot === slot);
    if (existing) {
      return {
        ...existing,
        slot,
        id,
        backendType: existing.backendType || 'node_express',
      };
    }
    return createEmptyWorkerView(slot, id, defaultName);
  });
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
  downloadHistory = [],
  authService = localDevAuth,
}) => {
  const isNative = Capacitor.isNativePlatform();
  const effectiveSettingsRef = useRef<AppSettings>(settings);

  // Navigation & Auth State
  const [activeTab, setActiveTab] = useState<ControlCenterTab>('overview');
  const [selectedWorkerId, setSelectedWorkerId] = useState<WorkerId | null>(null);
  const [selectedGatewayRole, setSelectedGatewayRole] = useState<'gateway-a' | 'gateway-b' | null>(null);
  const [gatewayAttributions, setGatewayAttributions] = useState<DownloadAttributionItem[]>([]);
  const [loadingGatewayHistory, setLoadingGatewayHistory] = useState<boolean>(false);
  const [bulkUpdatingWorkers, setBulkUpdatingWorkers] = useState<boolean>(false);
  const [savingGateways, setSavingGateways] = useState<boolean>(false);
  const [gatewayAName, setGatewayAName] = useState<string>(settings.gatewayAName || 'Gateway A');
  const [gatewayBName, setGatewayBName] = useState<string>(settings.gatewayBName || 'Gateway B');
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
    const normalized = normalizeFourWorkerSlots(workers);
    setGatewayWorkers(normalized);
    setWorkerDrafts((prev) => {
      const next: Record<string, WorkerDraftState> = {};
      for (const w of normalized) {
        next[w.id] = {
          name: prev[w.id]?.name ?? w.name,
          url: w.url || '',
          apiKey: '',
          clearApiKey: false,
          enabled: w.enabled,
          priority: w.priority,
          maxConcurrentRequests: w.maxConcurrentRequests ?? 0,
          backendType: w.backendType || 'node_express',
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
      gatewayAName: gatewayAName.trim() || 'Gateway A',
      backupBackendUrl: cleanBackup,
      backupApiKey: backupApiKey.trim(),
      gatewayBName: gatewayBName.trim() || 'Gateway B',
      autoSwitchToBackup,
      keepBackupAwake,
    };
  }, [gatewayUrlInput, settings, apiKey, gatewayAName, backupBackendUrl, backupApiKey, gatewayBName, autoSwitchToBackup, keepBackupAwake]);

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
    setGatewayAName(settings.gatewayAName || 'Gateway A');
    setBackupBackendUrl(settings.backupBackendUrl || '');
    setBackupApiKey(settings.backupApiKey || '');
    setGatewayBName(settings.gatewayBName || 'Gateway B');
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
      gatewayAName: gatewayAName.trim() || 'Gateway A',
      backupBackendUrl: backupBackendUrl.trim(),
      backupApiKey: backupApiKey.trim(),
      gatewayBName: gatewayBName.trim() || 'Gateway B',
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
          backendType: draft.backendType,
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
      const msg = err instanceof Error ? err.message : 'Failed to save worker config.';
      setWorkerStatusMsg((p) => ({
        ...p,
        [id]: msg,
      }));
      throw new Error(msg);
    } finally {
      setWorkerBusyId(null);
    }
  };

  const handleSaveGatewaySettings = async () => {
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

  const handleLoadAttributions = async () => {
    setLoadingGatewayHistory(true);
    try {
      const snapshot = buildCurrentSettingsSnapshot();
      const res = await fetchDownloadAttributions(
        snapshot,
        { page: 1, limit: 200 },
        { gatewayAdminKey: gatewayAdminKey.trim() || undefined }
      );
      setGatewayAttributions(res.records || []);
    } catch {
      // Keep local download history intact even if gateway is unreachable
    } finally {
      setLoadingGatewayHistory(false);
    }
  };

  const handleBulkToggleWorkers = async (enabled: boolean) => {
    setBulkUpdatingWorkers(true);
    setGatewayClusterError('');
    try {
      const snapshot = buildCurrentSettingsSnapshot();
      const res = await bulkToggleWorkers(snapshot, enabled, {
        gatewayAdminKey: gatewayAdminKey.trim() || undefined,
      });
      syncWorkersIntoState(res.servers);
      setGatewaySummary(res.summary);
    } catch (err: unknown) {
      setGatewayClusterError(
        err instanceof Error ? err.message : 'Failed to bulk update worker status.'
      );
    } finally {
      setBulkUpdatingWorkers(false);
    }
  };

  const handleStartTestingMode = async (workerId: WorkerId) => {
    setGatewayClusterError('');
    try {
      const snapshot = buildCurrentSettingsSnapshot();
      const res = await startSingleWorkerTestingMode(snapshot, workerId, {
        gatewayAdminKey: gatewayAdminKey.trim() || undefined,
      });
      setGatewaySummary(res.summary);
    } catch (err: unknown) {
      setGatewayClusterError(
        err instanceof Error ? err.message : 'Failed to activate single-worker testing mode.'
      );
      throw err;
    }
  };

  const handleStopTestingMode = async () => {
    setGatewayClusterError('');
    try {
      const snapshot = buildCurrentSettingsSnapshot();
      const res = await stopSingleWorkerTestingMode(snapshot, {
        gatewayAdminKey: gatewayAdminKey.trim() || undefined,
      });
      setGatewaySummary(res.summary);
    } catch (err: unknown) {
      setGatewayClusterError(
        err instanceof Error ? err.message : 'Failed to exit testing mode.'
      );
    }
  };

  const handleSaveGatewaysFromTab = async () => {
    setSavingGateways(true);
    try {
      persistServerSettings();
      setSavedToast(true);
      setTimeout(() => setSavedToast(false), 2000);
      onRefreshHealth();
      await loadLocalDiagnostics();
    } finally {
      setSavingGateways(false);
    }
  };

  const handleExportBundle = async (): Promise<string> => {
    const snapshot = buildCurrentSettingsSnapshot();
    return exportGatewayConfigBundle(snapshot, {
      gatewayAdminKey: gatewayAdminKey.trim() || undefined,
    });
  };

  const handleImportBundle = async (bundle: string): Promise<void> => {
    const snapshot = buildCurrentSettingsSnapshot();
    await importGatewayConfigBundle(snapshot, bundle, {
      gatewayAdminKey: gatewayAdminKey.trim() || undefined,
    });
    await loadGatewayOverview();
  };

  const handleUpdateWorkerDraft = (id: WorkerId, updates: Partial<WorkerDraftState>) => {
    setWorkerDrafts((prev) => {
      const existing = prev[id] || {
        name: id,
        url: '',
        apiKey: '',
        clearApiKey: false,
        enabled: false,
        priority: 1,
        maxConcurrentRequests: 0,
        backendType: 'node_express' as BackendType,
      };
      return {
        ...prev,
        [id]: { ...existing, ...updates },
      };
    });
  };

  const handleResetWorkerDraft = (id: WorkerId) => {
    const base = normalizeFourWorkerSlots(gatewayWorkers).find((w) => w.id === id);
    if (!base) return;
    setWorkerDrafts((prev) => ({
      ...prev,
      [id]: {
        name: base.name,
        url: base.url || '',
        apiKey: '',
        clearApiKey: false,
        enabled: base.enabled,
        priority: base.priority,
        maxConcurrentRequests: base.maxConcurrentRequests ?? 0,
        backendType: base.backendType || 'node_express',
      },
    }));
  };

  const handleRegenerateTotpFromTab = async (code: string) => {
    const res = await authService.regenerateRecoveryCodes(code.trim());
    setSessionMeta(res.session);
    setActiveSessions(res.sessions);
    setRevealedRecoveryCodes(res.recoveryCodes);
    setAuthPhase('recovery_reveal');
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

  const handleSyncGateways = async (sourceOverride?: 'primary' | 'backup') => {
    setSyncingGateways(true);
    setGatewaySettingsToast('');
    try {
      const snapshot = buildCurrentSettingsSnapshot();
      const sourceRole = sourceOverride ?? (activeGatewayLabel === 'Gateway B' ? 'backup' : 'primary');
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

  // ==================== AUTHENTICATED CONTROL CENTER (7 TABS) ====================
  const displayWorkers = normalizeFourWorkerSlots(gatewayWorkers);
  const ensuredWorkerDrafts: Record<string, WorkerDraftState> = {};
  for (const w of displayWorkers) {
    ensuredWorkerDrafts[w.id] = workerDrafts[w.id] || {
      name: w.name,
      url: w.url || "",
      apiKey: "",
      clearApiKey: false,
      enabled: w.enabled,
      priority: w.priority,
      maxConcurrentRequests: w.maxConcurrentRequests ?? 0,
      backendType: w.backendType || "node_express",
    };
  }

  const navTabs: Array<{ id: ControlCenterTab; label: string; Icon: React.ComponentType<{ className?: string }> }> = [
    { id: "overview", label: "Overview", Icon: Home },
    { id: "gateways", label: "Gateways", Icon: Network },
    { id: "workers", label: "Workers", Icon: Cpu },
    { id: "history", label: "History", Icon: History },
    { id: "logs", label: "Logs", Icon: Terminal },
    { id: "diagnostics", label: "Diagnostics", Icon: Activity },
    { id: "settings", label: "Settings", Icon: SlidersHorizontal },
  ];

  return (
    <div className="fixed inset-0 z-50 bg-[#09090b] text-neutral-100 flex flex-col animate-fade-in">
      {/* Top Bar */}
      <header className="sticky top-0 z-20 bg-[#09090b]/95 backdrop-blur-md border-b border-neutral-800/90 px-4 sm:px-6 py-3 flex items-center justify-between gap-3 pt-safe">
        <div className="flex items-center gap-3 min-w-0">
          <div className="p-2 rounded-xl bg-indigo-500/15 border border-indigo-500/30 text-indigo-400 shrink-0">
            <ShieldCheck className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-bold text-white truncate">OmniDrop Control Center</h2>
              {gatewaySummary?.testingMode?.active && (
                <span className="hidden sm:inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/40 text-[10px] font-bold uppercase">
                  <AlertTriangle className="w-3 h-3" />
                  Test Mode
                </span>
              )}
            </div>
            <div className="text-[11px] text-neutral-400 tabular-nums truncate">
              {gatewaySupported && gatewaySummary
                ? `${gatewaySummary.onlineCount}/4 Workers Online • ${activeGatewayLabel}`
                : `Local Vault Active • ${activeGatewayLabel}`}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => {
              void loadAuthenticatedDashboard();
              if (activeTab === "history") void handleLoadAttributions();
            }}
            className="h-9 px-3 rounded-xl bg-neutral-900 hover:bg-neutral-800 border border-neutral-800 text-xs text-neutral-300 flex items-center gap-1.5 cursor-pointer"
            title="Refresh Control Center"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRunningChecks ? "animate-spin" : ""}`} />
            <span className="hidden sm:inline">Refresh</span>
          </button>
          <button
            type="button"
            onClick={handleSignOut}
            className="h-9 px-3 rounded-xl bg-neutral-900 hover:bg-neutral-800 border border-neutral-800 text-xs text-neutral-300 flex items-center gap-1.5 cursor-pointer"
            aria-label="Sign out"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Sign Out</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            className="w-9 h-9 rounded-full flex items-center justify-center text-neutral-400 hover:text-white hover:bg-neutral-800 cursor-pointer"
            aria-label="Close"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
      </header>

      {/* Responsive Desktop/Mobile Body */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* Desktop Sidebar Navigation */}
        <aside className="hidden lg:flex w-60 shrink-0 flex-col border-r border-neutral-800/90 bg-[#0d0d10] p-3 gap-1">
          <div className="px-3 py-2 text-[10px] font-bold uppercase tracking-wider text-neutral-500">
            Cluster Management
          </div>
          {navTabs.map(({ id, label, Icon }) => {
            const active = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => {
                  setActiveTab(id);
                  if (id === "history") void handleLoadAttributions();
                }}
                className={`w-full px-3 py-2.5 rounded-xl flex items-center gap-3 text-xs font-semibold transition cursor-pointer ${
                  active
                    ? "bg-indigo-600/20 text-indigo-300 border border-indigo-500/35 shadow-sm"
                    : "text-neutral-400 hover:text-neutral-100 hover:bg-neutral-800/60 border border-transparent"
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span>{label}</span>
              </button>
            );
          })}

          <div className="mt-auto p-3 rounded-xl bg-neutral-900/70 border border-neutral-800 text-[11px] space-y-1.5">
            <div className="font-semibold text-neutral-300">2 Gateways • 4 Workers</div>
            <div className="text-neutral-500 leading-relaxed">
              Owner auth stays completely offline in encrypted local storage.
            </div>
          </div>
        </aside>

        {/* Main Scrollable Content Area */}
        <main className="flex-1 overflow-y-auto px-4 sm:px-6 lg:px-8 py-5 pb-24 lg:pb-10">
          <div className="max-w-6xl mx-auto space-y-5">
            {/* Persistent Diagnostic Banner when Gateway Admin endpoints return HTTP 404 */}
            {showMissingEndpointDiagnostic && (
              <div className="p-4 rounded-2xl bg-amber-500/10 border border-amber-500/35 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-start gap-3">
                  <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <div className="text-xs font-bold text-amber-300">
                      Gateway Admin Endpoints Missing (HTTP 404)
                    </div>
                    <p className="text-xs text-neutral-300">
                      The reachable server responded to health checks but does not expose{" "}
                      <code className="font-mono text-amber-200">/gateway-admin/overview</code>.
                      Redeploy your Gateway backend with the latest build. Your saved URLs and API keys remain intact.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => loadGatewayOverview()}
                  className="px-4 py-2 text-xs font-bold rounded-xl bg-amber-500 text-neutral-950 hover:bg-amber-400 transition shrink-0 cursor-pointer"
                >
                  Retry Gateway Check
                </button>
              </div>
            )}

            {/* Auth Error Banner for Gateway Admin Key (non-404) */}
            {gatewayAuthError && !showMissingEndpointDiagnostic && (
              <div className="p-4 rounded-2xl bg-red-500/10 border border-red-500/30 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-start gap-3">
                  <Lock className="w-5 h-5 text-red-400 shrink-0 mt-0.5" />
                  <div>
                    <div className="text-xs font-bold text-red-300">
                      Gateway Admin Authentication Required
                    </div>
                    <p className="text-xs text-neutral-300 mt-0.5">
                      {gatewayClusterError || "Enter your GATEWAY_ADMIN_KEY in Settings or Gateways to manage workers and cluster rules."}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setActiveTab("settings")}
                  className="px-4 py-2 text-xs font-bold rounded-xl bg-neutral-800 hover:bg-neutral-700 text-neutral-100 border border-neutral-700 transition shrink-0 cursor-pointer"
                >
                  Open Security Settings
                </button>
              </div>
            )}

            {/* One-Time Generated Admin Key Reveal Banner (visible across tabs until dismissed) */}
            {generatedAdminKeyReveal && activeTab !== "settings" && (
              <div className="p-4 rounded-2xl bg-amber-500/15 border-2 border-amber-500/50 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-amber-300 font-bold text-xs uppercase">
                    <KeyRound className="w-4 h-4" />
                    <span>Generated 256-bit Admin Key (Shown Once)</span>
                  </div>
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => handleRotateAdminKey()}
                      disabled={adminKeyBusy}
                      className="text-xs text-amber-200 hover:text-white underline cursor-pointer"
                    >
                      Rotate Key (Zero-Lockout)
                    </button>
                    <button
                      type="button"
                      onClick={() => setGeneratedAdminKeyReveal(null)}
                      className="text-xs text-amber-200 hover:text-white underline cursor-pointer"
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
                <div className="flex items-center gap-2 bg-neutral-950 p-3 rounded-xl border border-amber-500/30">
                  <span className="font-mono text-xs text-amber-300 select-all break-all flex-1">
                    {generatedAdminKeyReveal.adminKey}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard.writeText(generatedAdminKeyReveal.adminKey).then(() => {
                        setCopiedGeneratedAdminKey(true);
                        setTimeout(() => setCopiedGeneratedAdminKey(false), 2500);
                      });
                    }}
                    className="px-3 py-1.5 text-xs font-bold rounded-lg bg-amber-500 text-neutral-950 hover:bg-amber-400 transition shrink-0 cursor-pointer"
                  >
                    {copiedGeneratedAdminKey ? "Copied" : "Copy"}
                  </button>
                </div>
              </div>
            )}

            {/* -------------------- TAB 1: OVERVIEW -------------------- */}
            {activeTab === "overview" && (
              <DeveloperOverviewTab
                summary={gatewaySummary}
                workers={displayWorkers}
                gatewayAProbe={serverProbes?.primary ?? null}
                gatewayBProbe={serverProbes?.backup ?? null}
                gatewayAUrl={gatewayUrlInput}
                gatewayBUrl={backupBackendUrl}
                gatewayAName={gatewayAName}
                gatewayBName={gatewayBName}
                activeGatewayLabel={activeGatewayLabel}
                onRefreshAll={() => {
                  void loadAuthenticatedDashboard();
                }}
                onNavigateTab={(tab) => {
                  setActiveTab(tab);
                  if (tab === "history") void handleLoadAttributions();
                }}
                onSelectWorkerDetail={(id) => {
                  setSelectedWorkerId(id);
                  setActiveTab("workers");
                }}
                onSelectGatewayDetail={(role) => {
                  setSelectedGatewayRole(role);
                  setActiveTab("gateways");
                }}
                onExitTestingMode={() => {
                  void handleStopTestingMode();
                }}
                refreshing={isRunningChecks || checkingAllWorkers}
              />
            )}

            {/* -------------------- TAB 2: GATEWAY MANAGEMENT -------------------- */}
            {activeTab === "gateways" && (
              <DeveloperGatewaysTab
                settings={buildCurrentSettingsSnapshot()}
                gatewayAUrl={gatewayUrlInput}
                gatewayBUrl={backupBackendUrl}
                gatewayAName={gatewayAName}
                gatewayBName={gatewayBName}
                gatewayApiKey={apiKey}
                gatewayBackupApiKey={backupApiKey}
                gatewayAdminKey={gatewayAdminKey}
                adminKeyStatus={adminKeyStatus}
                gatewayAProbe={serverProbes?.primary ?? null}
                gatewayBProbe={serverProbes?.backup ?? null}
                activeGatewayLabel={activeGatewayLabel}
                autoSwitchToBackup={autoSwitchToBackup}
                keepBackupAwake={keepBackupAwake}
                onChangeGatewayAUrl={setGatewayUrlInput}
                onChangeGatewayBUrl={setBackupBackendUrl}
                onChangeGatewayAName={setGatewayAName}
                onChangeGatewayBName={setGatewayBName}
                onChangeGatewayApiKey={setApiKey}
                onChangeGatewayBackupApiKey={setBackupApiKey}
                onChangeGatewayAdminKey={setGatewayAdminKey}
                onChangeAutoSwitch={setAutoSwitchToBackup}
                onChangeKeepAwake={setKeepBackupAwake}
                onSaveGateways={handleSaveGatewaysFromTab}
                onTestConnection={handleTestClientConnection}
                onSyncCluster={handleSyncGateways}
                onBootstrapAdminKey={handleGenerateInitialAdminKey}
                onRotateAdminKey={handleRotateAdminKey}
                onRevokePreviousKey={handleRevokePreviousAdminKey}
                onExportBundle={handleExportBundle}
                onImportBundle={handleImportBundle}
                testing={testStatus === "testing"}
                saving={savingGateways}
                syncing={syncingGateways}
                selectedGatewayRole={selectedGatewayRole}
                onSelectGatewayRole={setSelectedGatewayRole}
              />
            )}

            {/* -------------------- TAB 3: WORKER MANAGEMENT -------------------- */}
            {activeTab === "workers" && (
              <DeveloperWorkersTab
                workers={displayWorkers}
                workerDrafts={ensuredWorkerDrafts}
                testingMode={gatewaySummary?.testingMode ?? null}
                selectedWorkerId={selectedWorkerId}
                onSelectWorker={setSelectedWorkerId}
                onUpdateDraft={handleUpdateWorkerDraft}
                onSaveWorker={handleSaveWorker}
                onResetDraft={handleResetWorkerDraft}
                onCheckWorker={handleCheckSingleWorker}
                onCheckAllWorkers={handleCheckAllWorkers}
                onBulkEnableAll={() => handleBulkToggleWorkers(true)}
                onBulkDisableAll={() => handleBulkToggleWorkers(false)}
                onStartTestingMode={handleStartTestingMode}
                onStopTestingMode={handleStopTestingMode}
                savingWorkerId={workerBusyId}
                checkingWorkerId={workerBusyId}
                checkingAll={checkingAllWorkers}
                bulkUpdating={bulkUpdatingWorkers}
              />
            )}

            {/* -------------------- TAB 4: DOWNLOAD HISTORY -------------------- */}
            {activeTab === "history" && (
              <DeveloperHistoryTab
                localHistory={downloadHistory}
                gatewayAttributions={gatewayAttributions}
                onRefreshGatewayAttributions={handleLoadAttributions}
                loadingGatewayHistory={loadingGatewayHistory}
              />
            )}

            {/* -------------------- TAB 5: LOGS -------------------- */}
            {activeTab === "logs" && (
              <DeveloperLogsTab
                settings={buildCurrentSettingsSnapshot()}
                gatewayAdminKey={gatewayAdminKey}
                crashLog={crashLog}
                networkLog={networkLog}
              />
            )}

            {/* -------------------- TAB 6: DIAGNOSTICS -------------------- */}
            {activeTab === "diagnostics" && (
              <DeveloperDiagnosticsTab
                summary={gatewaySummary}
                workers={displayWorkers}
                gatewayAProbe={serverProbes?.primary ?? null}
                gatewayBProbe={serverProbes?.backup ?? null}
                activeGatewayLabel={activeGatewayLabel}
                serverDiagnostics={serverDiagnostics}
                systemChecks={systemChecks}
                isRunningChecks={isRunningChecks}
                keepAliveStatus={keepAliveStatus}
                speedTestRunning={speedTestRunning}
                speedTestHistory={speedTestHistory}
                latestSpeedTest={latestSpeedTest}
                speedTestError={speedTestError}
                speedTestUnsupportedMsg={speedTestUnsupportedMsg}
                onRunSpeedTest={handleRunSpeedTest}
                onRefreshDiagnostics={loadLocalDiagnostics}
                isNative={isNative}
              />
            )}

            {/* -------------------- TAB 7: SYSTEM SETTINGS -------------------- */}
            {activeTab === "settings" && (
              <DeveloperSettingsTab
                gatewaySettings={gatewaySettings}
                onChangeGatewaySettings={setGatewaySettings}
                onSaveGatewaySettings={handleSaveGatewaySettings}
                savingSettings={savingGatewaySettings}
                settingsToast={gatewaySettingsToast}
                gatewayAdminKey={gatewayAdminKey}
                adminKeyStatus={adminKeyStatus}
                onChangeGatewayAdminKey={setGatewayAdminKey}
                onBootstrapAdminKey={handleGenerateInitialAdminKey}
                onRotateAdminKey={handleRotateAdminKey}
                onRevokePreviousKey={handleRevokePreviousAdminKey}
                adminKeyBusy={adminKeyBusy}
                adminKeyError={adminKeyError}
                adminKeyFeedback={adminKeyFeedback}
                generatedKeyReveal={generatedAdminKeyReveal}
                onSyncCluster={handleSyncGateways}
                onExportBundle={handleExportBundle}
                onImportBundle={handleImportBundle}
                syncingGateways={syncingGateways}
                sessionMeta={sessionMeta}
                storageBackend={storageBackend}
                activeSessions={activeSessions}
                onRegenerateTotp={handleRegenerateTotpFromTab}
                onSignOut={handleSignOut}
              />
            )}
          </div>
        </main>
      </div>

      {/* Mobile Scrollable Bottom Tab Bar */}
      <nav className="lg:hidden sticky bottom-0 z-20 bg-[#0d0d10]/95 backdrop-blur-md border-t border-neutral-800/90 px-2 py-1.5 pb-safe">
        <div className="flex items-center gap-1 overflow-x-auto no-scrollbar">
          {navTabs.map(({ id, label, Icon }) => {
            const active = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => {
                  setActiveTab(id);
                  if (id === "history") void handleLoadAttributions();
                }}
                className={`min-w-[68px] flex-1 min-h-[46px] px-2 rounded-xl flex flex-col items-center justify-center gap-0.5 text-[10px] font-semibold transition-colors shrink-0 cursor-pointer ${
                  active
                    ? "bg-indigo-600/20 text-indigo-300 border border-indigo-500/35"
                    : "text-neutral-400 hover:text-white border border-transparent"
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
