import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  X,
  Lock,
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
  LogOut,
  Info,
  KeyRound,
  Smartphone,
  Clock,
  ShieldAlert,
} from 'lucide-react';
import { Capacitor } from '@capacitor/core';
import { AppSettings, ServerHealthProbe, SpeedTestResult } from '../types';
import {
  AuthServerCandidate,
  ServerTarget,
  buildCandidateServers,
  checkServerHealth,
  DevAuthFailureType,
  DevAuthProbeErrorKind,
  getAuthServerCandidates,
  getSpeedTestHistory,
  getStickyActiveServer,
  getStickyActiveServerRemainingMs,
  performServerSpeedTest,
  ProbeAttemptDiagnostic,
  probeDevAuthStatus,
  resolveAuthoritativeServerConfig,
  ResolvedAuthoritativeServerConfig,
  SafeProbeDiagnostics,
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

interface DevSessionInfo {
  id: string;
  email: string;
  issuedAt: number;
  expiresAt: number;
  remainingSeconds: number;
  clientType: 'web' | 'android';
  userAgentHint?: string;
}

interface DevSecurityInfo {
  totpEnrolled: boolean;
  persistenceMode: 'persistent_disk' | 'env_totp_hybrid' | 'ephemeral';
  remainingRecoveryCodes: number;
  totalRecoveryCodes: number;
  sessionTtlHours: number;
  rateLimitEnabled: boolean;
  activeSessionsCount: number;
}

interface DevServerDiagnostics {
  nodeVersion: string;
  platform: string;
  uptimeSeconds: number;
  environment: string;
  ytdlpReady: boolean;
  apiKeyProtectionEnabled: boolean;
  envHealth: {
    ownerEmailConfigured: boolean;
    passwordHashConfigured: boolean;
    totpEncryptionKeyConfigured: boolean;
    sessionSecretConfigured: boolean;
    envTotpSeeded: boolean;
    persistentStateDirConfigured: boolean;
  };
  activeSessionsCount: number;
  enrolledAt: number | null;
}

interface ListedSessionItem {
  id: string;
  email: string;
  clientType: 'web' | 'android';
  issuedAt: number;
  expiresAt: number;
  remainingSeconds: number;
  userAgentHint: string;
  isCurrent: boolean;
}

type AuthStep =
  | 'loading'
  | 'unconfigured'
  | 'unavailable'
  | 'credentials'
  | 'enroll_totp'
  | 'enroll_backup'
  | 'verify_totp'
  | 'authenticated';

function formatDurationRemaining(totalSeconds: number): string {
  if (totalSeconds <= 0) return 'Expired';
  const hrs = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  return `${hrs}h ${mins}m`;
}

function formatDateTime(ms: number | null | undefined): string {
  if (!ms || ms <= 0) return '—';
  return new Date(ms).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const DeveloperScreen: React.FC<DeveloperScreenProps> = ({
  isOpen,
  onClose,
  settings,
  onUpdateSettings,
  onRefreshHealth,
}) => {
  const isNative = Capacitor.isNativePlatform();
  const nativeBearerRef = useRef<string | null>(null);
  const resolvedAuthBaseRef = useRef<string | null>(null);
  const resolvedAuthRoleRef = useRef<'primary' | 'backup'>('primary');
  const resolvedAuthPrefixRef = useRef<'/api/dev' | '/dev'>('/api/dev');
  const lastProbeDiagRef = useRef<SafeProbeDiagnostics | null>(null);
  const effectiveSettingsRef = useRef<AppSettings>(settings);
  const effectiveTargetsRef = useRef<ServerTarget[] | null>(null);
  const effectiveStickyRef = useRef<'primary' | 'backup'>('primary');

  const resolveEffectiveSettings = useCallback(async (): Promise<ResolvedAuthoritativeServerConfig> => {
    const resolved = await resolveAuthoritativeServerConfig(settings, { isNative });
    effectiveSettingsRef.current = resolved.settings;
    effectiveTargetsRef.current = buildCandidateServers(resolved.settings, {
      isNative,
      stickyActive: resolved.stickyActive,
    });
    effectiveStickyRef.current = resolved.stickyActive;
    return resolved;
  }, [isNative, settings]);

  const devFetch = useCallback(
    async (endpoint: string, init: RequestInit = {}) => {
      const method = (init.method || 'GET').toUpperCase();
      const buildHeaders = (target: ServerTarget) => {
        const headers = new Headers(init.headers || {});
        if (method !== 'GET' && method !== 'HEAD') {
          headers.set('X-Requested-With', 'OmniDrop');
        }
        if (init.body && !headers.has('Content-Type')) {
          headers.set('Content-Type', 'application/json');
        }
        if (isNative && nativeBearerRef.current) {
          headers.set('Authorization', `Bearer ${nativeBearerRef.current}`);
        }
        if (target.apiKey && !headers.has('x-api-key')) {
          headers.set('x-api-key', target.apiKey);
        }
        return headers;
      };

      if (effectiveTargetsRef.current === null) {
        await resolveEffectiveSettings();
      }

      const targets =
        effectiveTargetsRef.current && effectiveTargetsRef.current.length > 0
          ? effectiveTargetsRef.current
          : buildCandidateServers(effectiveSettingsRef.current);

      const orderedTargets: ServerTarget[] = [];
      if (resolvedAuthBaseRef.current !== null) {
        const matched = targets.find((c) => c.baseUrl === resolvedAuthBaseRef.current);
        orderedTargets.push(
          matched ?? { role: resolvedAuthRoleRef.current, baseUrl: resolvedAuthBaseRef.current, apiKey: '' }
        );
      }
      for (const c of targets) {
        if (!orderedTargets.some((item) => item.baseUrl === c.baseUrl)) {
          orderedTargets.push(c);
        }
      }
      if (orderedTargets.length === 0 && !isNative) {
        orderedTargets.push({ role: 'primary', baseUrl: '', apiKey: '' });
      }
      if (orderedTargets.length === 0) {
        throw new Error('MISSING_CONFIG');
      }

      let lastErr: unknown = null;
      let lastRes: globalThis.Response | null = null;
      const cleanRawEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
      const normalizedEndpoint =
        resolvedAuthPrefixRef.current === '/dev'
          ? cleanRawEndpoint.replace(/^\/api\/dev(?=\/|$)/, '/dev')
          : cleanRawEndpoint;

      for (let i = 0; i < orderedTargets.length; i++) {
        const target = orderedTargets[i];
        const controller = new AbortController();
        const timeoutTimer = setTimeout(() => controller.abort(), 45000);
        const onExternalAbort = () => controller.abort();
        if (init.signal) {
          if (init.signal.aborted) {
            controller.abort();
          } else {
            init.signal.addEventListener('abort', onExternalAbort, { once: true });
          }
        }
        const attemptStart = Date.now();
        try {
          const baseClean = target.baseUrl ? target.baseUrl.replace(/\/api\/*$/, '') : '';
          const requestUrl = baseClean ? `${baseClean}${normalizedEndpoint}` : normalizedEndpoint;
          const res = await fetch(requestUrl, {
            ...init,
            headers: buildHeaders(target),
            credentials: isNative ? 'omit' : 'include',
            signal: controller.signal,
          });
          // If current server returned 404/502/503/504 and a backup candidate exists, try next candidate
          if (
            (res.status === 404 || res.status === 502 || res.status === 503 || res.status === 504) &&
            i < orderedTargets.length - 1
          ) {
            lastRes = res;
            continue;
          }
          resolvedAuthBaseRef.current = target.baseUrl;
          resolvedAuthRoleRef.current = target.role;
          if (
            target.role === 'backup' &&
            (effectiveSettingsRef.current.autoSwitchToBackup ?? true)
          ) {
            setStickyActiveServer('backup');
          }
          return res;
        } catch (err) {
          const isTimeout = (err as Error)?.name === 'AbortError' || controller.signal.aborted;
          const elapsedMs = Math.max(0, Date.now() - attemptStart);
          const safeErr = new Error(isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR') as Error & {
            isTimeout?: boolean;
            elapsedMs?: number;
            serverRole?: 'primary' | 'backup';
            endpoint?: string;
          };
          safeErr.isTimeout = isTimeout;
          safeErr.elapsedMs = elapsedMs;
          safeErr.serverRole = target.role;
          safeErr.endpoint = normalizedEndpoint;
          lastErr = safeErr;
        } finally {
          clearTimeout(timeoutTimer);
          init.signal?.removeEventListener('abort', onExternalAbort);
        }
      }

      if (lastRes) return lastRes;
      throw lastErr || new Error('NETWORK_ERROR');
    },
    [isNative, resolveEffectiveSettings]
  );

  // Auth flow state
  const [authStep, setAuthStep] = useState<AuthStep>('loading');
  const [authSubmitting, setAuthSubmitting] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authFailureInfo, setAuthFailureInfo] = useState<{
    kind: DevAuthProbeErrorKind;
    failureType?: DevAuthFailureType;
    message: string;
    httpStatus?: number;
    diagnostics?: SafeProbeDiagnostics;
  } | null>(null);
  const [safeProbeDiagnostics, setSafeProbeDiagnostics] = useState<SafeProbeDiagnostics | null>(null);
  const [probeRetryNonce, setProbeRetryNonce] = useState(0);

  // Step 1 credentials (never persisted)
  const [emailInput, setEmailInput] = useState('');
  const [passwordInput, setPasswordInput] = useState('');

  // Step 2 challenge & enrollment state
  const [pendingToken, setPendingToken] = useState<string | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [manualKey, setManualKey] = useState<string>('');
  const [copiedKey, setCopiedKey] = useState(false);
  const [totpCodeInput, setTotpCodeInput] = useState('');
  const [useRecoveryMode, setUseRecoveryMode] = useState(false);
  const [recoveryCodeInput, setRecoveryCodeInput] = useState('');
  const [hasRecoveryCodes, setHasRecoveryCodes] = useState(false);

  // One-time post-enrollment backup codes + Render env backup
  const [oneTimeRecoveryCodes, setOneTimeRecoveryCodes] = useState<string[]>([]);
  const [encryptedTotpBackup, setEncryptedTotpBackup] = useState<string>('');
  const [copiedRecovery, setCopiedRecovery] = useState(false);
  const [copiedEncryptedTotp, setCopiedEncryptedTotp] = useState(false);

  // Authenticated session & backend security data
  const [sessionInfo, setSessionInfo] = useState<DevSessionInfo | null>(null);
  const [securityInfo, setSecurityInfo] = useState<DevSecurityInfo | null>(null);
  const [serverDiagnostics, setServerDiagnostics] = useState<DevServerDiagnostics | null>(null);
  const [activeSessions, setActiveSessions] = useState<ListedSessionItem[]>([]);
  const [regenCodeInput, setRegenCodeInput] = useState('');
  const [regenBusy, setRegenBusy] = useState(false);
  const [regenError, setRegenError] = useState<string | null>(null);
  const [newlyGeneratedCodes, setNewlyGeneratedCodes] = useState<string[]>([]);
  const [revokeAllBusy, setRevokeAllBusy] = useState(false);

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

  const loadAuthorizedOverview = useCallback(async () => {
    try {
      const [diagRes, sessRes] = await Promise.all([
        devFetch('/api/dev/diagnostics'),
        devFetch('/api/dev/sessions'),
      ]);

      if (diagRes.status === 401 || diagRes.status === 503) {
        if (isNative) {
          nativeBearerRef.current = null;
          await VideoDownloader.clearDevSessionToken().catch(() => {});
        }
        setSessionInfo(null);
        setAuthStep(diagRes.status === 503 ? 'unconfigured' : 'credentials');
        return;
      }

      if (diagRes.ok) {
        const dData = await diagRes.json();
        if (dData?.session) setSessionInfo(dData.session);
        if (dData?.security) setSecurityInfo(dData.security);
        if (dData?.server) setServerDiagnostics(dData.server);
      }
      if (sessRes.ok) {
        const sData = await sessRes.json();
        if (Array.isArray(sData?.sessions)) {
          setActiveSessions(sData.sessions);
        }
      }
    } catch {
      // Ignore transient network errors inside dashboard refresh
    }
  }, [devFetch, isNative]);

  // Initial check on screen open: resolve backend URL (primary/backup/native), probe /api/dev/status, then restore session
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;

    (async () => {
      setAuthStep('loading');
      setAuthError(null);
      setAuthFailureInfo(null);
      setOneTimeRecoveryCodes([]);
      setEncryptedTotpBackup('');
      setNewlyGeneratedCodes([]);
      setPendingToken(null);
      setTotpCodeInput('');
      setRecoveryCodeInput('');
      setUseRecoveryMode(false);
      resolvedAuthBaseRef.current = null;
      effectiveTargetsRef.current = null;

      try {
        if (isNative) {
          const stored = await VideoDownloader.getDevSessionToken().catch(() => ({ token: null }));
          nativeBearerRef.current = stored?.token || null;
        } else {
          nativeBearerRef.current = null;
        }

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

        if (!cancelled && probe.diagnostics) {
          lastProbeDiagRef.current = probe.diagnostics;
          setSafeProbeDiagnostics(probe.diagnostics);
        }

        if (!probe.ok) {
          if (!cancelled) {
            setAuthFailureInfo({
              kind: probe.kind,
              failureType: probe.failureType,
              httpStatus: probe.httpStatus,
              message: probe.message,
              diagnostics: probe.diagnostics,
            });
            setAuthStep('unavailable');
          }
          return;
        }

        resolvedAuthBaseRef.current = probe.baseUrl;
        resolvedAuthRoleRef.current = probe.role;
        resolvedAuthPrefixRef.current = probe.authPrefix;
        if (probe.role === 'backup' && (resolved.settings.autoSwitchToBackup ?? true)) {
          setStickyActiveServer('backup');
          if (!cancelled) setActiveServerRole('backup');
        }

        if (!probe.status.ready) {
          if (!cancelled) setAuthStep('unconfigured');
          return;
        }

        // Check existing valid session (cookie on web or Keystore Bearer on Android)
        const sessionEndpoint = `${probe.authPrefix}/session`;
        const sessionStartMs = Date.now();
        const sRes = await devFetch(sessionEndpoint);
        const sessionElapsedMs = Math.max(0, Date.now() - sessionStartMs);
        const rawCt = sRes.headers?.get?.('content-type') || '';
        const sessionCt = rawCt ? rawCt.split(';')[0].trim().toLowerCase() : null;
        const baseDiag = lastProbeDiagRef.current;

        const buildSessionFailureDiag = (
          failureType: DevAuthFailureType,
          isJson: boolean,
          outcome: ProbeAttemptDiagnostic['outcome']
        ): SafeProbeDiagnostics => ({
          serverRole: baseDiag?.serverRole ?? probe.role,
          endpoint: sessionEndpoint,
          healthStatus: baseDiag?.healthStatus ?? null,
          healthContentType: baseDiag?.healthContentType ?? null,
          healthElapsedMs: baseDiag?.healthElapsedMs,
          devStatusStatus: baseDiag?.devStatusStatus ?? null,
          devStatusContentType: baseDiag?.devStatusContentType ?? null,
          devStatusElapsedMs: baseDiag?.devStatusElapsedMs,
          serviceLabel: baseDiag?.serviceLabel,
          buildId: baseDiag?.buildId,
          devAuthMounted: baseDiag?.devAuthMounted,
          isJson,
          failureType,
          probes: [
            ...(baseDiag?.probes || []),
            {
              endpoint: sessionEndpoint,
              httpStatus: sRes.status,
              contentType: sessionCt,
              elapsedMs: sessionElapsedMs,
              isJson,
              outcome,
            },
          ],
        });

        if (sRes.ok) {
          let sData: any = null;
          let parsedOk = false;
          try {
            const rawText = await sRes.text();
            sData = rawText ? JSON.parse(rawText) : null;
            parsedOk = sData !== null && typeof sData === 'object';
          } catch {
            parsedOk = false;
          }
          if (!parsedOk) {
            if (!cancelled) {
              setAuthFailureInfo({
                kind: 'invalid_response',
                failureType: 'invalid_json',
                httpStatus: sRes.status,
                message: `Session verification returned HTTP ${sRes.status} with non-JSON content (${sessionCt || 'unknown content-type'}).`,
                diagnostics: buildSessionFailureDiag('invalid_json', false, 'invalid_json'),
              });
              setAuthStep('unavailable');
            }
            return;
          }
          if (typeof sData.authenticated !== 'boolean') {
            if (!cancelled) {
              setAuthFailureInfo({
                kind: 'invalid_response',
                failureType: 'invalid_json',
                httpStatus: sRes.status,
                message: 'Server returned JSON with an unexpected session verification format.',
                diagnostics: buildSessionFailureDiag('invalid_json', true, 'invalid_json'),
              });
              setAuthStep('unavailable');
            }
            return;
          }
          if (!cancelled && sData.authenticated) {
            setSessionInfo(sData.session || null);
            setSecurityInfo(sData.security || null);
            setAuthStep('authenticated');
            return;
          }
        } else if (sRes.status === 503) {
          if (!cancelled) setAuthStep('unconfigured');
          return;
        } else if (sRes.status !== 401) {
          if (!cancelled) {
            const failureType: DevAuthFailureType =
              sRes.status === 404
                ? 'http_404'
                : sRes.status === 502 || sRes.status === 504
                ? 'gateway_unavailable'
                : 'http_error';
            setAuthFailureInfo({
              kind: 'http_error',
              failureType,
              httpStatus: sRes.status,
              message: `Session verification returned HTTP ${sRes.status}.`,
              diagnostics: buildSessionFailureDiag(
                failureType,
                Boolean(sessionCt?.includes('json')),
                'http_error'
              ),
            });
            setAuthStep('unavailable');
          }
          return;
        } else if (isNative && nativeBearerRef.current) {
          nativeBearerRef.current = null;
          await VideoDownloader.clearDevSessionToken().catch(() => {});
        }

        if (!cancelled) {
          setAuthStep('credentials');
        }
      } catch (err: any) {
        if (!cancelled) {
          const isTimeout = Boolean(err?.isTimeout) || err?.message === 'TIMEOUT';
          const isMissing = err?.message === 'MISSING_CONFIG';
          const baseDiag = lastProbeDiagRef.current;
          const failureType: DevAuthFailureType = isMissing
            ? 'missing_config'
            : isTimeout
            ? 'timeout'
            : 'network_error';
          setAuthFailureInfo({
            kind: isMissing ? 'missing_config' : isTimeout ? 'timeout' : 'network_error',
            failureType,
            message: isMissing
              ? 'No backend server is configured on this device.'
              : isTimeout
              ? 'Connection to the authentication server timed out.'
              : 'Could not reach the authentication server over the network.',
            diagnostics: isMissing
              ? undefined
              : {
                  serverRole: err?.serverRole ?? baseDiag?.serverRole ?? resolvedAuthRoleRef.current,
                  endpoint: err?.endpoint ?? `${resolvedAuthPrefixRef.current}/session`,
                  healthStatus: baseDiag?.healthStatus ?? null,
                  healthContentType: baseDiag?.healthContentType ?? null,
                  healthElapsedMs: baseDiag?.healthElapsedMs,
                  devStatusStatus: baseDiag?.devStatusStatus ?? null,
                  devStatusContentType: baseDiag?.devStatusContentType ?? null,
                  devStatusElapsedMs: baseDiag?.devStatusElapsedMs,
                  serviceLabel: baseDiag?.serviceLabel,
                  buildId: baseDiag?.buildId,
                  devAuthMounted: baseDiag?.devAuthMounted,
                  isJson: null,
                  failureType,
                  probes: [
                    ...(baseDiag?.probes || []),
                    {
                      endpoint: err?.endpoint ?? `${resolvedAuthPrefixRef.current}/session`,
                      httpStatus: null,
                      contentType: null,
                      elapsedMs: typeof err?.elapsedMs === 'number' ? err.elapsedMs : 0,
                      isJson: false,
                      outcome: isTimeout ? 'timeout' : 'network_error',
                    },
                  ],
                },
          });
          setAuthStep('unavailable');
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [isOpen, probeRetryNonce, devFetch, resolveEffectiveSettings, isNative]);

  const loadDeveloperDiagnostics = useCallback(async () => {
    setIsRunningChecks(true);
    try {
      const [checksRes, healthRes, kaRes, activeRes, crashRes, netLogRes, verRes] = await Promise.all([
        VideoDownloader.getSystemChecks().catch(() => null),
        checkServerHealth({
          ...settings,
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

  useEffect(() => {
    if (isOpen && authStep === 'authenticated') {
      loadAuthorizedOverview();
      loadDeveloperDiagnostics();
    }
  }, [isOpen, authStep, loadAuthorizedOverview, loadDeveloperDiagnostics]);

  if (!isOpen) return null;

  const completeNativeTokenIfReturned = async (data: any) => {
    if (isNative && typeof data?.token === 'string' && data.token) {
      nativeBearerRef.current = data.token;
      await VideoDownloader.saveDevSessionToken({ token: data.token }).catch(() => {});
    }
  };

  // Step 1: Submit Owner Email + Password
  const handleCredentialsSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    const cleanEmail = emailInput.trim();
    if (!cleanEmail || !passwordInput) {
      setAuthError('Owner email and password are required.');
      return;
    }

    setAuthSubmitting(true);
    try {
      const res = await devFetch('/api/dev/login', {
        method: 'POST',
        body: JSON.stringify({
          email: cleanEmail,
          password: passwordInput,
        }),
      });
      const rawText = await res.text();
      let data: any = null;
      try {
        data = rawText ? JSON.parse(rawText) : null;
      } catch {
        data = null;
      }

      if (!res.ok) {
        if (res.status === 503) {
          setAuthStep('unconfigured');
          return;
        }
        setAuthError(data?.error || `Authentication server returned HTTP ${res.status}.`);
        return;
      }

      if (!data || typeof data !== 'object') {
        setAuthError('Server returned an invalid authentication response.');
        return;
      }

      setPasswordInput('');
      setPendingToken(data.pendingToken || null);
      setTotpCodeInput('');
      setRecoveryCodeInput('');
      setUseRecoveryMode(false);

      if (data.step === 'enroll_totp') {
        setQrDataUrl(data.qrDataUrl || '');
        setManualKey(data.manualKey || '');
        setAuthStep('enroll_totp');
      } else if (data.step === 'verify_totp') {
        setHasRecoveryCodes(Boolean(data.hasRecoveryCodes));
        setAuthStep('verify_totp');
      } else {
        setAuthError('Unexpected server authentication challenge.');
      }
    } catch (err: any) {
      if (err?.message === 'MISSING_CONFIG') {
        setAuthError('No backend server is configured on this device.');
      } else if (err?.isTimeout || err?.message === 'TIMEOUT') {
        setAuthError('Connection to the authentication server timed out. Please retry.');
      } else {
        setAuthError('Could not connect to authentication server.');
      }
    } finally {
      setAuthSubmitting(false);
    }
  };

  // Step 2A: Verify first 6-digit TOTP code to finalize enrollment
  const handleEnrollTotpSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    const cleanCode = totpCodeInput.replace(/\s+/g, '');
    if (!/^\d{6}$/.test(cleanCode)) {
      setAuthError('Enter the 6-digit code from your authenticator app.');
      return;
    }
    if (!pendingToken) {
      setAuthStep('credentials');
      setAuthError('Enrollment session expired. Sign in again.');
      return;
    }

    setAuthSubmitting(true);
    try {
      const res = await devFetch('/api/dev/totp/enroll', {
        method: 'POST',
        body: JSON.stringify({
          pendingToken,
          code: cleanCode,
          clientPlatform: isNative ? 'android' : 'web',
        }),
      });
      const rawText = await res.text();
      let data: any = null;
      try {
        data = rawText ? JSON.parse(rawText) : null;
      } catch {
        data = null;
      }
      if (!res.ok) {
        setAuthError(data?.error || `Enrollment request returned HTTP ${res.status}.`);
        return;
      }
      if (!data || !data.authenticated) {
        setAuthError(data?.error || 'Server returned an invalid enrollment response.');
        return;
      }

      await completeNativeTokenIfReturned(data);
      setSessionInfo(data.session || null);
      setSecurityInfo(data.security || null);
      setOneTimeRecoveryCodes(Array.isArray(data.recoveryCodes) ? data.recoveryCodes : []);
      setEncryptedTotpBackup(typeof data.encryptedTotpBackup === 'string' ? data.encryptedTotpBackup : '');
      setPendingToken(null);
      setTotpCodeInput('');
      setManualKey('');
      setQrDataUrl('');
      setAuthStep('enroll_backup');
    } catch (err: any) {
      if (err?.message === 'MISSING_CONFIG') {
        setAuthError('No backend server is configured on this device.');
      } else if (err?.isTimeout || err?.message === 'TIMEOUT') {
        setAuthError('Connection to the authentication server timed out. Please retry.');
      } else {
        setAuthError('Could not connect to authentication server.');
      }
    } finally {
      setAuthSubmitting(false);
    }
  };

  // Step 2B: Verify 6-digit TOTP or Recovery Code
  const handleVerifySecondFactorSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    if (!pendingToken) {
      setAuthStep('credentials');
      setAuthError('Verification session expired. Sign in again.');
      return;
    }

    setAuthSubmitting(true);
    try {
      let res: globalThis.Response;
      if (useRecoveryMode) {
        const cleanRecovery = recoveryCodeInput.trim();
        if (!cleanRecovery) {
          setAuthError('Enter one of your single-use recovery codes.');
          setAuthSubmitting(false);
          return;
        }
        res = await devFetch('/api/dev/recovery', {
          method: 'POST',
          body: JSON.stringify({
            pendingToken,
            recoveryCode: cleanRecovery,
            clientPlatform: isNative ? 'android' : 'web',
          }),
        });
      } else {
        const cleanCode = totpCodeInput.replace(/\s+/g, '');
        if (!/^\d{6}$/.test(cleanCode)) {
          setAuthError('Enter the 6-digit authenticator code.');
          setAuthSubmitting(false);
          return;
        }
        res = await devFetch('/api/dev/totp/verify', {
          method: 'POST',
          body: JSON.stringify({
            pendingToken,
            code: cleanCode,
            clientPlatform: isNative ? 'android' : 'web',
          }),
        });
      }

      const rawText = await res.text();
      let data: any = null;
      try {
        data = rawText ? JSON.parse(rawText) : null;
      } catch {
        data = null;
      }
      if (!res.ok) {
        setAuthError(data?.error || `Verification request returned HTTP ${res.status}.`);
        return;
      }
      if (!data || !data.authenticated) {
        setAuthError(data?.error || 'Server returned an invalid verification response.');
        return;
      }

      await completeNativeTokenIfReturned(data);
      setSessionInfo(data.session || null);
      setSecurityInfo(data.security || null);
      setPendingToken(null);
      setTotpCodeInput('');
      setRecoveryCodeInput('');
      setAuthStep('authenticated');
    } catch (err: any) {
      if (err?.message === 'MISSING_CONFIG') {
        setAuthError('No backend server is configured on this device.');
      } else if (err?.isTimeout || err?.message === 'TIMEOUT') {
        setAuthError('Connection to the authentication server timed out. Please retry.');
      } else {
        setAuthError('Could not connect to authentication server.');
      }
    } finally {
      setAuthSubmitting(false);
    }
  };

  const handleLogout = async () => {
    try {
      await devFetch('/api/dev/logout', { method: 'POST' });
    } catch {}
    if (isNative) {
      nativeBearerRef.current = null;
      await VideoDownloader.clearDevSessionToken().catch(() => {});
    }
    setSessionInfo(null);
    setSecurityInfo(null);
    setServerDiagnostics(null);
    setActiveSessions([]);
    setAuthStep('credentials');
    onClose();
  };

  const handleRevokeAllSessions = async () => {
    setRevokeAllBusy(true);
    try {
      await devFetch('/api/dev/sessions/revoke-all', { method: 'POST' });
    } catch {}
    if (isNative) {
      nativeBearerRef.current = null;
      await VideoDownloader.clearDevSessionToken().catch(() => {});
    }
    setRevokeAllBusy(false);
    setSessionInfo(null);
    setSecurityInfo(null);
    setActiveSessions([]);
    setAuthStep('credentials');
  };

  const handleRegenerateRecoveryCodes = async (e: React.FormEvent) => {
    e.preventDefault();
    setRegenError(null);
    const cleanCode = regenCodeInput.replace(/\s+/g, '');
    if (!/^\d{6}$/.test(cleanCode)) {
      setRegenError('Enter your current 6-digit authenticator code to regenerate recovery codes.');
      return;
    }
    setRegenBusy(true);
    try {
      const res = await devFetch('/api/dev/recovery-codes/regenerate', {
        method: 'POST',
        body: JSON.stringify({ code: cleanCode }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setRegenError(data?.error || 'Failed to regenerate recovery codes.');
        return;
      }
      setRegenCodeInput('');
      setNewlyGeneratedCodes(Array.isArray(data.recoveryCodes) ? data.recoveryCodes : []);
      loadAuthorizedOverview();
    } catch {
      setRegenError('Request failed.');
    } finally {
      setRegenBusy(false);
    }
  };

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
          <Lock className="w-4 h-4 text-accent shrink-0" />
          <h2 className="text-base font-bold text-white truncate">OmniDrop Developer Options</h2>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {authStep === 'authenticated' && (
            <button
              type="button"
              onClick={handleLogout}
              className="vis-btn-secondary px-3 py-1.5 rounded-xl text-xs flex items-center gap-1.5"
              title="Log out and lock Developer Options"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>Log out</span>
            </button>
          )}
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
          {authStep === 'loading' && (
            <div className="vis-surface rounded-2xl p-8 flex flex-col items-center justify-center space-y-3">
              <Loader2 className="w-6 h-6 animate-spin text-accent" />
              <p className="text-xs text-neutral-400">Checking developer session...</p>
            </div>
          )}

          {authStep === 'unconfigured' && (
            <div className="vis-surface rounded-2xl p-5 space-y-3">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-2xl bg-red-500/15 text-red-400 flex items-center justify-center shrink-0">
                  <ShieldAlert className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white">Developer Access Locked</h3>
                  <p className="text-xs text-neutral-400 mt-0.5">
                    Server environment authentication secrets are not configured.
                  </p>
                </div>
              </div>
              <p className="text-xs text-neutral-400 leading-relaxed">
                Configure <span className="text-neutral-200 font-medium">DEV_OWNER_EMAIL</span>,{' '}
                <span className="text-neutral-200 font-medium">DEV_OWNER_PASSWORD_HASH</span>,{' '}
                <span className="text-neutral-200 font-medium">DEV_TOTP_ENCRYPTION_KEY</span>, and{' '}
                <span className="text-neutral-200 font-medium">DEV_SESSION_SECRET</span> on the Express backend server to unlock owner sign-in.
              </p>
            </div>
          )}

          {authStep === 'unavailable' && (
            <div className="vis-surface rounded-2xl p-5 space-y-4">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-2xl bg-amber-500/15 text-amber-400 flex items-center justify-center shrink-0">
                  <AlertTriangle className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white">
                    {authFailureInfo?.failureType === 'missing_config' || authFailureInfo?.kind === 'missing_config'
                      ? 'Backend Not Configured'
                      : authFailureInfo?.failureType === 'timeout' || authFailureInfo?.kind === 'timeout'
                      ? 'Authentication Server Timed Out'
                      : authFailureInfo?.failureType === 'missing_auth_routes'
                      ? 'Developer Auth Routes Not Found (HTTP 404)'
                      : authFailureInfo?.failureType === 'gateway_unavailable'
                      ? `Backend Temporarily Unavailable${authFailureInfo.httpStatus ? ` (HTTP ${authFailureInfo.httpStatus})` : ''}`
                      : authFailureInfo?.failureType === 'http_404'
                      ? 'Authentication Endpoint Not Found (HTTP 404)'
                      : authFailureInfo?.failureType === 'invalid_json' || authFailureInfo?.kind === 'invalid_response'
                      ? 'Invalid Non-JSON Server Response'
                      : authFailureInfo?.kind === 'http_error'
                      ? `Authentication Endpoint Error${authFailureInfo.httpStatus ? ` (HTTP ${authFailureInfo.httpStatus})` : ''}`
                      : 'Authentication Server Unreachable'}
                  </h3>
                  <p className="text-xs text-neutral-400 mt-0.5">
                    {authFailureInfo?.message ||
                      'Could not verify connection to the authentication backend.'}
                  </p>
                </div>
              </div>

              {authFailureInfo?.diagnostics && (
                <div className="p-3.5 rounded-xl bg-neutral-900/70 border border-neutral-800 text-xs space-y-1.5 font-mono">
                  <div className="text-[11px] font-sans font-semibold text-neutral-300 uppercase tracking-wider mb-1.5">
                    Safe Connection Diagnostics
                  </div>
                  <div className="flex justify-between text-neutral-400">
                    <span>Target Server Role:</span>
                    <span className="text-neutral-200 capitalize">{authFailureInfo.diagnostics.serverRole} Server</span>
                  </div>
                  <div className="flex justify-between text-neutral-400">
                    <span>Failure Type:</span>
                    <span className="text-amber-300">
                      {authFailureInfo.diagnostics.failureType === 'timeout'
                        ? 'Network Timeout'
                        : authFailureInfo.diagnostics.failureType === 'missing_auth_routes'
                        ? 'Missing Auth Routes'
                        : authFailureInfo.diagnostics.failureType === 'http_404'
                        ? 'HTTP 404 Not Found'
                        : authFailureInfo.diagnostics.failureType === 'gateway_unavailable'
                        ? 'Gateway Unavailable (502/503)'
                        : authFailureInfo.diagnostics.failureType === 'invalid_json'
                        ? 'Invalid JSON Response'
                        : authFailureInfo.diagnostics.failureType === 'http_error'
                        ? 'HTTP Error'
                        : authFailureInfo.diagnostics.failureType === 'missing_config'
                        ? 'Missing Config'
                        : 'Network Error'}
                    </span>
                  </div>
                  {authFailureInfo.diagnostics.serviceLabel && (
                    <div className="flex justify-between text-neutral-400">
                      <span>Service Label:</span>
                      <span className="text-neutral-200">{authFailureInfo.diagnostics.serviceLabel}</span>
                    </div>
                  )}
                  {authFailureInfo.diagnostics.buildId && (
                    <div className="flex justify-between text-neutral-400">
                      <span>Build ID:</span>
                      <span className="text-neutral-200">{authFailureInfo.diagnostics.buildId}</span>
                    </div>
                  )}
                  <div className="flex justify-between text-neutral-400">
                    <span>Response Format:</span>
                    <span className="text-neutral-200">
                      {authFailureInfo.diagnostics.isJson === true
                        ? 'JSON'
                        : authFailureInfo.diagnostics.isJson === false
                        ? 'Non-JSON'
                        : 'No Response'}
                    </span>
                  </div>
                  {typeof authFailureInfo.diagnostics.devAuthMounted === 'boolean' && (
                    <div className="flex justify-between text-neutral-400">
                      <span>Dev Routes Mounted:</span>
                      <span className={authFailureInfo.diagnostics.devAuthMounted ? 'text-emerald-400' : 'text-amber-400'}>
                        {authFailureInfo.diagnostics.devAuthMounted ? 'Yes' : 'No'}
                      </span>
                    </div>
                  )}

                  {Array.isArray(authFailureInfo.diagnostics.probes) && authFailureInfo.diagnostics.probes.length > 0 && (
                    <div className="pt-2 mt-2 border-t border-neutral-800 space-y-1.5">
                      <div className="text-[11px] font-sans font-semibold text-neutral-400 uppercase tracking-wider">
                        Probe Attempts
                      </div>
                      {authFailureInfo.diagnostics.probes.map((probeItem, idx) => (
                        <div
                          key={`${probeItem.endpoint}-${idx}`}
                          className="p-2 rounded-lg bg-black/40 border border-neutral-800/80 space-y-0.5 text-[11px]"
                        >
                          <div className="flex justify-between items-center">
                            <span className="text-neutral-200 font-semibold">{probeItem.endpoint}</span>
                            <span
                              className={
                                probeItem.outcome === 'ok'
                                  ? 'text-emerald-400 font-semibold'
                                  : 'text-amber-400 font-semibold'
                              }
                            >
                              {typeof probeItem.httpStatus === 'number'
                                ? `HTTP ${probeItem.httpStatus}`
                                : probeItem.outcome === 'timeout'
                                ? 'Timeout'
                                : 'Network Error'}
                            </span>
                          </div>
                          <div className="flex justify-between items-center text-neutral-500">
                            <span>{probeItem.contentType || 'no content-type'}</span>
                            <span>{probeItem.elapsedMs}ms</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <button
                type="button"
                onClick={() => setProbeRetryNonce((n) => n + 1)}
                className="vis-btn-secondary w-full py-2.5 rounded-xl text-xs flex items-center justify-center gap-1.5"
              >
                <RefreshCw className="w-3.5 h-3.5 text-accent" />
                <span>Retry Connection</span>
              </button>
            </div>
          )}

          {authStep === 'credentials' && (
            <form onSubmit={handleCredentialsSubmit} className="vis-surface rounded-2xl p-5 space-y-4">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-2xl bg-accent-soft text-accent flex items-center justify-center shrink-0">
                  <Lock className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white">Owner Authentication</h3>
                  <p className="text-xs text-neutral-400 mt-0.5">
                    Sign in with the configured owner email, password, and authenticator 2FA.
                  </p>
                </div>
              </div>

              <div className="space-y-3">
                <div>
                  <label className="block text-xs text-neutral-400 mb-1.5">Owner Email</label>
                  <input
                    type="email"
                    value={emailInput}
                    onChange={(e) => setEmailInput(e.target.value)}
                    placeholder="owner@example.com"
                    autoComplete="username"
                    className="vis-input w-full px-3.5 py-3 rounded-xl text-sm"
                    autoFocus
                  />
                </div>
                <div>
                  <label className="block text-xs text-neutral-400 mb-1.5">Password</label>
                  <input
                    type="password"
                    value={passwordInput}
                    onChange={(e) => setPasswordInput(e.target.value)}
                    placeholder="Enter owner password"
                    autoComplete="current-password"
                    className="vis-input w-full px-3.5 py-3 rounded-xl text-sm"
                  />
                </div>
              </div>

              {authError && (
                <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-200 flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
                  <span>{authError}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={authSubmitting}
                className="vis-btn w-full py-3 rounded-xl text-sm flex items-center justify-center gap-2 disabled:opacity-50"
              >
                {authSubmitting && <Loader2 className="w-4 h-4 animate-spin" />}
                <span>Continue to Two-Factor Verification</span>
              </button>
            </form>
          )}

          {authStep === 'enroll_totp' && (
            <form onSubmit={handleEnrollTotpSubmit} className="vis-surface rounded-2xl p-5 space-y-4">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-2xl bg-accent-soft text-accent flex items-center justify-center shrink-0">
                  <Smartphone className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white">Enroll Authenticator App</h3>
                  <p className="text-xs text-neutral-400 mt-0.5">
                    Scan the QR code in Google Authenticator, Authy, or 1Password, then confirm the first 6-digit code.
                  </p>
                </div>
              </div>

              {qrDataUrl && (
                <div className="bg-white rounded-2xl p-3 w-fit mx-auto">
                  <img
                    src={qrDataUrl}
                    alt="OmniDrop TOTP QR Code"
                    className="w-44 h-44 block"
                  />
                </div>
              )}

              {manualKey && (
                <div className="p-3 rounded-xl bg-[#161616] border border-white/[0.08] space-y-1.5">
                  <div className="flex items-center justify-between text-xs text-neutral-400">
                    <span>Manual setup key (Base32)</span>
                    <button
                      type="button"
                      onClick={async () => {
                        await navigator.clipboard.writeText(manualKey);
                        setCopiedKey(true);
                        setTimeout(() => setCopiedKey(false), 1800);
                      }}
                      className="text-accent font-semibold flex items-center gap-1"
                    >
                      <Copy className="w-3 h-3" />
                      <span>{copiedKey ? 'Copied' : 'Copy'}</span>
                    </button>
                  </div>
                  <div className="text-xs font-mono text-white break-all select-all">{manualKey}</div>
                </div>
              )}

              <div>
                <label className="block text-xs text-neutral-400 mb-1.5">
                  Verify First 6-Digit Code
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  value={totpCodeInput}
                  onChange={(e) => setTotpCodeInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="000000"
                  autoComplete="one-time-code"
                  className="vis-input w-full px-3.5 py-3 rounded-xl text-base tracking-[0.35em] text-center font-mono"
                  autoFocus
                />
              </div>

              {authError && (
                <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-200 flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
                  <span>{authError}</span>
                </div>
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setPendingToken(null);
                    setAuthError(null);
                    setAuthStep('credentials');
                  }}
                  className="vis-btn-secondary px-4 py-3 rounded-xl text-xs"
                >
                  Back
                </button>
                <button
                  type="submit"
                  disabled={authSubmitting}
                  className="vis-btn flex-1 py-3 rounded-xl text-sm flex items-center justify-center gap-2 disabled:opacity-50"
                >
                  {authSubmitting && <Loader2 className="w-4 h-4 animate-spin" />}
                  <span>Verify &amp; Complete Enrollment</span>
                </button>
              </div>
            </form>
          )}

          {authStep === 'enroll_backup' && (
            <div className="vis-surface rounded-2xl p-5 space-y-4">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-2xl bg-emerald-500/15 text-emerald-400 flex items-center justify-center shrink-0">
                  <CheckCircle2 className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white">Save Your Recovery Codes</h3>
                  <p className="text-xs text-neutral-400 mt-0.5">
                    Shown once only. Each code works a single time if you lose your authenticator device.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                {oneTimeRecoveryCodes.map((rc) => (
                  <div
                    key={rc}
                    className="px-3 py-2 rounded-xl bg-[#161616] border border-white/[0.08] text-xs font-mono text-white text-center select-all"
                  >
                    {rc}
                  </div>
                ))}
              </div>

              <button
                type="button"
                onClick={async () => {
                  await navigator.clipboard.writeText(oneTimeRecoveryCodes.join('\n'));
                  setCopiedRecovery(true);
                  setTimeout(() => setCopiedRecovery(false), 1800);
                }}
                className="vis-btn-secondary w-full py-2.5 rounded-xl text-xs flex items-center justify-center gap-1.5 text-accent"
              >
                <Copy className="w-3.5 h-3.5" />
                <span>{copiedRecovery ? 'Copied All Recovery Codes' : 'Copy All Recovery Codes'}</span>
              </button>

              {encryptedTotpBackup && securityInfo?.persistenceMode !== 'persistent_disk' && (
                <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/25 space-y-2 text-xs">
                  <div className="flex items-center justify-between text-amber-200 font-semibold">
                    <span>Render Free-Tier Backup Variable</span>
                    <button
                      type="button"
                      onClick={async () => {
                        await navigator.clipboard.writeText(encryptedTotpBackup);
                        setCopiedEncryptedTotp(true);
                        setTimeout(() => setCopiedEncryptedTotp(false), 1800);
                      }}
                      className="text-accent flex items-center gap-1"
                    >
                      <Copy className="w-3 h-3" />
                      <span>{copiedEncryptedTotp ? 'Copied' : 'Copy'}</span>
                    </button>
                  </div>
                  <p className="text-neutral-300 leading-relaxed">
                    Without a mounted Render Persistent Disk (<span className="font-mono">DEV_STATE_DIR</span>), set{' '}
                    <span className="font-mono text-white">DEV_TOTP_SECRET_ENCRYPTED</span> in Render Environment Variables so enrollment survives restarts:
                  </p>
                  <div className="p-2 rounded-lg bg-black/70 font-mono text-[11px] text-neutral-300 break-all select-all">
                    {encryptedTotpBackup}
                  </div>
                </div>
              )}

              <button
                type="button"
                onClick={() => {
                  setOneTimeRecoveryCodes([]);
                  setEncryptedTotpBackup('');
                  setAuthStep('authenticated');
                }}
                className="vis-btn w-full py-3 rounded-xl text-sm"
              >
                Continue to Developer Options
              </button>
            </div>
          )}

          {authStep === 'verify_totp' && (
            <form onSubmit={handleVerifySecondFactorSubmit} className="vis-surface rounded-2xl p-5 space-y-4">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-2xl bg-accent-soft text-accent flex items-center justify-center shrink-0">
                  <KeyRound className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white">
                    {useRecoveryMode ? 'Recovery Code Verification' : 'Authenticator Verification'}
                  </h3>
                  <p className="text-xs text-neutral-400 mt-0.5">
                    {useRecoveryMode
                      ? 'Enter one unused single-use recovery code.'
                      : 'Enter the 6-digit code from your authenticator app.'}
                  </p>
                </div>
              </div>

              {useRecoveryMode ? (
                <div>
                  <label className="block text-xs text-neutral-400 mb-1.5">Recovery Code</label>
                  <input
                    type="text"
                    value={recoveryCodeInput}
                    onChange={(e) => setRecoveryCodeInput(e.target.value.toUpperCase())}
                    placeholder="XXXX-XXXX-XXXX"
                    className="vis-input w-full px-3.5 py-3 rounded-xl text-sm font-mono tracking-wider text-center"
                    autoFocus
                  />
                </div>
              ) : (
                <div>
                  <label className="block text-xs text-neutral-400 mb-1.5">6-Digit Authenticator Code</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    value={totpCodeInput}
                    onChange={(e) => setTotpCodeInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="000000"
                    autoComplete="one-time-code"
                    className="vis-input w-full px-3.5 py-3 rounded-xl text-base tracking-[0.35em] text-center font-mono"
                    autoFocus
                  />
                </div>
              )}

              {authError && (
                <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-200 flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
                  <span>{authError}</span>
                </div>
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setPendingToken(null);
                    setAuthError(null);
                    setAuthStep('credentials');
                  }}
                  className="vis-btn-secondary px-4 py-3 rounded-xl text-xs"
                >
                  Back
                </button>
                <button
                  type="submit"
                  disabled={authSubmitting}
                  className="vis-btn flex-1 py-3 rounded-xl text-sm flex items-center justify-center gap-2 disabled:opacity-50"
                >
                  {authSubmitting && <Loader2 className="w-4 h-4 animate-spin" />}
                  <span>Verify &amp; Unlock</span>
                </button>
              </div>

              {hasRecoveryCodes && (
                <button
                  type="button"
                  onClick={() => {
                    setAuthError(null);
                    setUseRecoveryMode((prev) => !prev);
                  }}
                  className="w-full text-center text-xs text-accent font-medium pt-1"
                >
                  {useRecoveryMode ? 'Use 6-digit authenticator code instead' : 'Use a single-use recovery code'}
                </button>
              )}
            </form>
          )}

          {authStep === 'authenticated' && (
            <>
              {/* 1. Active Session & Security Status */}
              <div className="vis-surface rounded-2xl p-4 space-y-3">
                <div className="flex items-center justify-between pb-2.5 border-b border-white/[0.08]">
                  <div className="flex items-center gap-2">
                    <Clock className="w-4 h-4 text-accent" />
                    <h3 className="text-sm font-bold text-white">Security &amp; Active Session</h3>
                  </div>
                  <span className="text-xs font-semibold text-emerald-400">Owner Verified</span>
                </div>

                {sessionInfo && (
                  <div className="grid grid-cols-2 gap-2 text-xs">
                    <div className="p-2.5 rounded-xl bg-[#1a1a1a]">
                      <div className="text-neutral-500">Owner Account</div>
                      <div className="text-white font-semibold mt-0.5 truncate">{sessionInfo.email}</div>
                    </div>
                    <div className="p-2.5 rounded-xl bg-[#1a1a1a]">
                      <div className="text-neutral-500">Session Remaining</div>
                      <div className="text-accent font-semibold mt-0.5 tabular-nums">
                        {formatDurationRemaining(sessionInfo.remainingSeconds)} (72h max)
                      </div>
                    </div>
                    <div className="p-2.5 rounded-xl bg-[#1a1a1a]">
                      <div className="text-neutral-500">Issued</div>
                      <div className="text-white font-medium mt-0.5">{formatDateTime(sessionInfo.issuedAt)}</div>
                    </div>
                    <div className="p-2.5 rounded-xl bg-[#1a1a1a]">
                      <div className="text-neutral-500">Expires</div>
                      <div className="text-white font-medium mt-0.5">{formatDateTime(sessionInfo.expiresAt)}</div>
                    </div>
                  </div>
                )}

                {securityInfo && (
                  <div className="space-y-1.5 text-xs">
                    <div className="px-3 py-2 rounded-xl bg-[#1a1a1a] flex items-center justify-between">
                      <span className="text-neutral-300">2FA Authenticator (TOTP)</span>
                      <span className="text-emerald-400 font-medium">
                        {securityInfo.totpEnrolled ? 'Enabled (AES-256-GCM)' : 'Not enrolled'}
                      </span>
                    </div>
                    <div className="px-3 py-2 rounded-xl bg-[#1a1a1a] flex items-center justify-between">
                      <span className="text-neutral-300">Single-Use Recovery Codes</span>
                      <span className="text-white font-medium tabular-nums">
                        {securityInfo.remainingRecoveryCodes} / {securityInfo.totalRecoveryCodes} left
                      </span>
                    </div>
                    <div className="px-3 py-2 rounded-xl bg-[#1a1a1a] flex items-center justify-between">
                      <span className="text-neutral-300">Token Storage</span>
                      <span className="text-white font-medium">
                        {isNative ? 'Android Keystore (AES-GCM)' : 'HttpOnly Secure Cookie'}
                      </span>
                    </div>
                    <div className="px-3 py-2 rounded-xl bg-[#1a1a1a] flex items-center justify-between">
                      <span className="text-neutral-300">State Persistence</span>
                      <span className="text-neutral-200 font-medium">
                        {securityInfo.persistenceMode === 'persistent_disk'
                          ? 'Persistent Disk'
                          : securityInfo.persistenceMode === 'env_totp_hybrid'
                          ? 'Env Seeded + Local State'
                          : 'Local Disk State'}
                      </span>
                    </div>
                  </div>
                )}

                {activeSessions.length > 0 && (
                  <div className="pt-2 border-t border-white/[0.06] space-y-1.5">
                    <div className="text-xs font-semibold text-neutral-300">
                      Active Owner Sessions ({activeSessions.length})
                    </div>
                    {activeSessions.map((s) => (
                      <div
                        key={s.id}
                        className="px-3 py-2 rounded-xl bg-[#141414] flex items-center justify-between text-xs gap-2"
                      >
                        <div className="min-w-0">
                          <div className="text-white font-medium truncate">
                            {s.clientType === 'android' ? 'Android App' : 'Web Browser'}{' '}
                            {s.isCurrent ? '(Current)' : ''}
                          </div>
                          <div className="text-[11px] text-neutral-500">
                            ID {s.id.slice(0, 8)} • Expires {formatDateTime(s.expiresAt)}
                          </div>
                        </div>
                        <span className="text-neutral-400 tabular-nums shrink-0">
                          {formatDurationRemaining(s.remainingSeconds)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                <div className="flex items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={handleLogout}
                    className="vis-btn-secondary flex-1 py-2 rounded-xl text-xs text-neutral-200"
                  >
                    Log Out Current
                  </button>
                  <button
                    type="button"
                    onClick={handleRevokeAllSessions}
                    disabled={revokeAllBusy}
                    className="vis-btn-secondary flex-1 py-2 rounded-xl text-xs text-red-300 disabled:opacity-50"
                  >
                    {revokeAllBusy ? 'Revoking...' : 'Revoke All Sessions'}
                  </button>
                </div>

                {/* Regenerate Recovery Codes */}
                <form onSubmit={handleRegenerateRecoveryCodes} className="pt-2 border-t border-white/[0.06] space-y-2">
                  <div className="text-xs font-semibold text-neutral-300">Regenerate Recovery Codes</div>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      value={regenCodeInput}
                      onChange={(e) => setRegenCodeInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      placeholder="Current 6-digit TOTP"
                      className="vis-input flex-1 px-3 py-2 rounded-xl text-xs font-mono"
                    />
                    <button
                      type="submit"
                      disabled={regenBusy}
                      className="vis-btn-secondary px-3.5 py-2 rounded-xl text-xs text-accent disabled:opacity-50"
                    >
                      {regenBusy ? 'Working...' : 'Regenerate'}
                    </button>
                  </div>
                  {regenError && <div className="text-xs text-red-400">{regenError}</div>}
                  {newlyGeneratedCodes.length > 0 && (
                    <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/25 space-y-2">
                      <div className="text-xs font-semibold text-emerald-300">
                        New Single-Use Recovery Codes (save now)
                      </div>
                      <div className="grid grid-cols-2 gap-1.5">
                        {newlyGeneratedCodes.map((c) => (
                          <div key={c} className="px-2 py-1 rounded bg-black/70 text-[11px] font-mono text-white text-center select-all">
                            {c}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </form>
              </div>

              {/* 2. Server Endpoints */}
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

              {/* 3. Download Engine & Keep-Alive Monitoring */}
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

              {/* 4. Server Speed Test */}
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

              {/* 5. System Diagnostics (7/7) */}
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

              {/* 6. Build Info & Logs */}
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
            </>
          )}
        </div>
      </div>
    </div>
  );
};
