import { Capacitor } from '@capacitor/core';
import {
  AppSettings,
  VideoInfo,
  PlatformType,
  ServerHealthProbe,
  SpeedTestResult,
  GatewayWorkerView,
  GatewayConfigSettings,
  GatewaySummaryData,
  GatewayHealthClusterMeta,
  GatewayRoutingStrategy,
  GatewayAdminKeyStatus,
  GatewayAdminKeyGeneratedResult,
  WorkerId,
  ServerLogItem,
  DownloadAttributionItem,
  TestingModeInfo,
  BackendType,
} from '../types';
import { VideoDownloader } from '../plugins/videoDownloader';
import {
  NetworkErrorCode,
  NetworkOriginHint,
  WakePhase,
  WakeUpStatus,
  FailureSource,
  NetworkDiagnosticEntry,
  OmniDropNetworkError,
  isRetryableCode,
  shouldWakeCode,
  shouldFailoverCode,
  inferOriginHint,
  shouldTriggerServerWake,
  isRetryableNetworkError,
  isCancelledError,
  classifyHttpStatus,
  classifyRawError,
  formatWakeStatusMessage,
  computeBackoffDelayMs,
  sleepWithAbort,
  MovingWindowSpeedTracker,
  sanitizeBackendUrlForLog,
  redactDiagnosticSecrets,
  sanitizeDiagnosticBody,
  inferFailureSource,
  formatFriendlyHttpError,
  formatDiagnosticTransportLabel,
  formatErrorCategoryLabel,
  recordClientNetworkDiagnostic,
  formatDiagnosticLine,
  parseLegacyDiagnosticLines,
  getRecentErrorDiagnostics,
  mergeErrorDiagnostics,
  formatDiagnosticsReport,
  getRecentNetworkDiagnostics,
  clearMemoryNetworkDiagnostics,
} from './networkReliability';

export type {
  NetworkErrorCode,
  NetworkOriginHint,
  WakePhase,
  WakeUpStatus,
  FailureSource,
  NetworkDiagnosticEntry,
};
export {
  OmniDropNetworkError,
  isRetryableCode,
  shouldWakeCode,
  shouldFailoverCode,
  inferOriginHint,
  shouldTriggerServerWake,
  isRetryableNetworkError,
  isCancelledError,
  classifyHttpStatus,
  classifyRawError,
  formatWakeStatusMessage,
  computeBackoffDelayMs,
  sleepWithAbort,
  MovingWindowSpeedTracker,
  sanitizeBackendUrlForLog,
  redactDiagnosticSecrets,
  sanitizeDiagnosticBody,
  inferFailureSource,
  formatFriendlyHttpError,
  formatDiagnosticTransportLabel,
  formatErrorCategoryLabel,
  recordClientNetworkDiagnostic,
  formatDiagnosticLine,
  parseLegacyDiagnosticLines,
  getRecentErrorDiagnostics,
  mergeErrorDiagnostics,
  formatDiagnosticsReport,
  getRecentNetworkDiagnostics,
  clearMemoryNetworkDiagnostics,
};

function getActiveTransportHint(): string {
  try {
    const nav = typeof navigator !== 'undefined' ? (navigator as any) : null;
    const conn = nav?.connection || nav?.mozConnection || nav?.webkitConnection;
    const type = String(conn?.type || '').toLowerCase();
    if (type === 'wifi' || type === 'cellular' || type === 'ethernet') return type;
  } catch {}
  return 'unknown';
}

function isBrowserOffline(): boolean {
  try {
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  } catch {
    return false;
  }
}

export const SUPPORTED_DOMAINS = [
  'tiktok.com',
  'vt.tiktok.com',
  'youtube.com',
  'youtu.be',
  'instagram.com',
  'facebook.com',
  'fb.watch',
];

const ACTIVE_SERVER_STORAGE_KEY = 'omnidrop_active_server_v1';
const SPEED_TEST_HISTORY_KEY = 'omnidrop_speed_tests_v1';
const STICKY_BACKUP_WINDOW_MS = 10 * 60 * 1000; // 10 minutes

export function isSupportedUrl(url: string): boolean {
  if (!url || typeof url !== 'string') return false;
  try {
    const parsed = new URL(url.trim());
    const host = parsed.hostname.toLowerCase();
    return SUPPORTED_DOMAINS.some((d) => host === d || host.endsWith('.' + d));
  } catch {
    return false;
  }
}

export function extractFirstUrl(rawText: string): string {
  if (!rawText || typeof rawText !== 'string') return '';
  const trimmed = rawText.trim();
  const matches = trimmed.match(/https?:\/\/[^\s<>"']+/gi);
  if (!matches || matches.length === 0) return trimmed;
  const cleaned = matches
    .map((m) => m.replace(/[).,!?;:\]\}]+$/g, ''))
    .filter(Boolean);
  const firstSupported = cleaned.find((m) => isSupportedUrl(m));
  return firstSupported || cleaned[0] || trimmed;
}

export function normalizeUrl(rawUrl: string): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = extractFirstUrl(rawUrl);
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();

    if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
      if (parsed.pathname === '/watch') {
        const v = parsed.searchParams.get('v');
        return v ? `https://${parsed.host}/watch?v=${v}` : `https://${parsed.host}${parsed.pathname}`;
      }
      return `https://${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
    }

    if (host === 'youtu.be') {
      return `https://youtu.be${parsed.pathname.replace(/\/+$/, '')}`;
    }

    if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) {
      return `https://${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
    }

    if (host === 'instagram.com' || host.endsWith('.instagram.com')) {
      return `https://${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
    }

    if (host === 'facebook.com' || host.endsWith('.facebook.com') || host === 'fb.watch') {
      if (parsed.pathname.includes('/watch') && parsed.searchParams.has('v')) {
        const v = parsed.searchParams.get('v');
        return `https://${parsed.host}/watch?v=${v}`;
      }
      return `https://${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
    }

    return trimmed;
  } catch {
    return trimmed;
  }
}

export function detectPlatform(url: string): PlatformType {
  const lower = url.toLowerCase();
  if (lower.includes('tiktok.')) return 'tiktok';
  if (lower.includes('youtube.') || lower.includes('youtu.be')) return 'youtube';
  if (lower.includes('instagram.')) return 'instagram';
  if (lower.includes('facebook.') || lower.includes('fb.watch')) return 'facebook';
  return 'other';
}

export interface BackendUrlValidationResult {
  valid: boolean;
  normalizedUrl: string;
  error?: string;
}

export function validateBackendUrl(rawUrl: string): BackendUrlValidationResult {
  if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return {
      valid: false,
      normalizedUrl: '',
      error: 'Please enter a backend server URL (for example https://your-service.onrender.com).',
    };
  }
  let candidate = rawUrl.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    // Has an explicit scheme; validate below
  } else if (candidate.includes('://')) {
    return {
      valid: false,
      normalizedUrl: '',
      error: 'Invalid backend URL format. Use https:// followed by your server hostname.',
    };
  } else {
    candidate = 'https://' + candidate;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return {
      valid: false,
      normalizedUrl: '',
      error: 'Invalid backend URL format. Example: https://your-service.onrender.com',
    };
  }

  const protocol = parsed.protocol.toLowerCase();
  const host = parsed.hostname.toLowerCase();
  const isLocalHost =
    host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';

  if (protocol !== 'https:' && protocol !== 'http:') {
    return {
      valid: false,
      normalizedUrl: '',
      error: 'Backend URL must use https://.',
    };
  }
  if (protocol === 'http:' && !isLocalHost) {
    return {
      valid: false,
      normalizedUrl: '',
      error: 'Please use an HTTPS backend URL (https://...) for secure connections.',
    };
  }
  if (!host || (!isLocalHost && !host.includes('.'))) {
    return {
      valid: false,
      normalizedUrl: '',
      error: 'Please enter a valid server hostname (for example https://your-service.onrender.com).',
    };
  }
  if (parsed.username || parsed.password) {
    return {
      valid: false,
      normalizedUrl: '',
      error: 'Backend URL must not include embedded credentials.',
    };
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return {
    valid: true,
    normalizedUrl: `${parsed.origin}${cleanPath}`,
  };
}

export function cleanBackendUrl(rawUrl: string): string {
  if (!rawUrl || !rawUrl.trim()) return '';
  let url = rawUrl.trim();
  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    url = 'https://' + url;
  }
  return url.replace(/\/+$/, '');
}

/**
 * Single direct backend mode: always returns the user-configured backendUrl.
 * Legacy gatewayUrl is ignored so developer settings cannot override normal app traffic.
 */
export function getEffectivePrimaryUrl(
  settings: Pick<AppSettings, 'backendUrl' | 'gatewayUrl'>
): string {
  return cleanBackendUrl(settings.backendUrl || '');
}

export interface ServerTarget {
  role: 'primary' | 'backup';
  baseUrl: string;
  apiKey: string;
}

export function buildCandidateServers(
  settings: AppSettings,
  options?: { isNative?: boolean; stickyActive?: 'primary' | 'backup' }
): ServerTarget[] {
  const isNative = options?.isNative ?? Capacitor.isNativePlatform();
  const primaryBase = getEffectivePrimaryUrl(settings);
  if (primaryBase) {
    return [{ role: 'primary', baseUrl: primaryBase, apiKey: (settings.apiKey || '').trim() }];
  }
  if (!isNative) {
    return [{ role: 'primary', baseUrl: '', apiKey: (settings.apiKey || '').trim() }];
  }
  return [];
}

export interface AuthServerCandidate {
  role: 'primary' | 'backup';
  baseUrl: string;
}

export interface NativeServerConfigSnapshot {
  gatewayUrl?: string;
  backendUrl: string;
  backupBackendUrl: string;
  autoSwitchToBackup: boolean;
  activeServer: 'primary' | 'backup';
  candidates?: AuthServerCandidate[];
}

export interface ResolvedAuthoritativeServerConfig {
  settings: AppSettings;
  stickyActive: 'primary' | 'backup';
  candidates: AuthServerCandidate[];
  source: 'native' | 'settings';
}

export function getAuthServerCandidates(
  settings: AppSettings,
  options?: { isNative?: boolean; stickyActive?: 'primary' | 'backup' }
): AuthServerCandidate[] {
  const isNative = options?.isNative ?? Capacitor.isNativePlatform();
  const primaryBase = getEffectivePrimaryUrl(settings);
  const list: AuthServerCandidate[] = [];
  if (primaryBase) {
    list.push({ role: 'primary', baseUrl: primaryBase });
  }
  if (!isNative && !list.some((item) => item.baseUrl === '')) {
    list.push({ role: 'primary', baseUrl: '' });
  }
  return list;
}

export function getAuthBaseUrl(
  settings: AppSettings,
  options?: { isNative?: boolean; stickyActive?: 'primary' | 'backup' }
): string | null {
  const candidates = getAuthServerCandidates(settings, options);
  if (candidates.length === 0) return null;
  return candidates[0].baseUrl;
}

export async function resolveAuthoritativeServerConfig(
  settings: AppSettings,
  options?: {
    isNative?: boolean;
    stickyActive?: 'primary' | 'backup';
    getNativeServerConfigFn?: () => Promise<NativeServerConfigSnapshot | null>;
  }
): Promise<ResolvedAuthoritativeServerConfig> {
  const isNative = options?.isNative ?? Capacitor.isNativePlatform();

  if (isNative) {
    const fetchNativeCfg =
      options?.getNativeServerConfigFn ??
      (() => VideoDownloader.getNativeServerConfig().catch(() => null));
    const nativeCfg = await fetchNativeCfg().catch(() => null);

    if (nativeCfg) {
      const nativePrimary = cleanBackendUrl(nativeCfg.backendUrl || '');
      if (nativePrimary) {
        const merged: AppSettings = {
          ...settings,
          gatewayUrl: '',
          backendUrl: nativePrimary,
          backupBackendUrl: '',
          autoSwitchToBackup: false,
          keepBackupAwake: false,
          apiKey: '',
          backupApiKey: '',
        };
        return {
          settings: merged,
          stickyActive: 'primary',
          candidates: [{ role: 'primary', baseUrl: nativePrimary }],
          source: 'native',
        };
      }
    }
  }

  return {
    settings,
    stickyActive: 'primary',
    candidates: getAuthServerCandidates(settings, { isNative, stickyActive: 'primary' }),
    source: 'settings',
  };
}

export type DevAuthProbeErrorKind =
  | 'missing_config'
  | 'timeout'
  | 'network_error'
  | 'http_error'
  | 'invalid_response';

export type DevAuthFailureType =
  | 'missing_config'
  | 'timeout'
  | 'network_error'
  | 'http_404'
  | 'missing_auth_routes'
  | 'gateway_unavailable'
  | 'invalid_json'
  | 'http_error';

export interface DevAuthStatusData {
  ready: boolean;
  authRequired?: boolean;
  needsInitialSetup?: boolean;
  apiKeyProtectionEnabled?: boolean;
  enrolled?: boolean;
  authenticated?: boolean;
  activeSessionsCount?: number;
  persistenceMode?: string;
  gatewayEnabled?: boolean;
}

export interface ProbeAttemptDiagnostic {
  endpoint: string;
  httpStatus: number | null;
  contentType: string | null;
  elapsedMs: number;
  isJson: boolean;
  outcome: 'ok' | 'timeout' | 'network_error' | 'http_error' | 'invalid_json';
}

export interface SafeProbeDiagnostics {
  serverRole: 'primary' | 'backup';
  endpoint: string;
  healthStatus?: number | null;
  healthContentType?: string | null;
  healthElapsedMs?: number;
  devStatusStatus?: number | null;
  devStatusContentType?: string | null;
  devStatusElapsedMs?: number;
  serviceLabel?: string;
  buildId?: string;
  isJson: boolean | null;
  devAuthMounted?: boolean;
  failureType?: DevAuthFailureType;
  probes: ProbeAttemptDiagnostic[];
}

export type DevAuthProbeResult =
  | {
      ok: true;
      baseUrl: string;
      role: 'primary' | 'backup';
      authPrefix: '/api/dev' | '/dev';
      status: DevAuthStatusData;
      diagnostics: SafeProbeDiagnostics;
    }
  | {
      ok: false;
      kind: DevAuthProbeErrorKind;
      failureType: DevAuthFailureType;
      httpStatus?: number;
      message: string;
      diagnostics?: SafeProbeDiagnostics;
    };

export interface NativeDevRequestOptions {
  endpoint: string;
  method?: 'GET' | 'POST' | 'HEAD';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  allowFailover?: boolean;
  preferredRole?: 'primary' | 'backup';
  preferredBaseUrl?: string;
  targetRole?: 'primary' | 'backup';
  failoverStatuses?: number[];
}

export interface NativeDevRequestResult {
  ok: boolean;
  missingConfig?: boolean;
  unsupportedWeb?: boolean;
  status: number | null;
  contentType: string | null;
  body: string;
  elapsedMs: number;
  isTimeout: boolean;
  isOffline: boolean;
  serverRole: 'primary' | 'backup';
  baseUrl: string;
  connectDurationMs?: number;
  ttfbMs?: number;
  errorCategory?: string;
  isConnectTimeout?: boolean;
  isDnsFailure?: boolean;
  isConnectionError?: boolean;
  transport?: string;
  serverState?: string;
}

export type NativeDevRequestFn = (
  options: NativeDevRequestOptions
) => Promise<NativeDevRequestResult>;

function sanitizeContentType(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const base = raw.split(';')[0].trim().toLowerCase();
  return base || null;
}

function parseJsonBodySafely(text: string): { parsed: unknown; isJsonBody: boolean } {
  if (!text || !text.trim()) {
    return { parsed: null, isJsonBody: false };
  }
  try {
    return { parsed: JSON.parse(text), isJsonBody: true };
  } catch {
    return { parsed: null, isJsonBody: false };
  }
}

function toWebResponse(nativeRes: NativeDevRequestResult): globalThis.Response {
  const status = typeof nativeRes.status === 'number' && nativeRes.status >= 200 && nativeRes.status <= 599
    ? nativeRes.status
    : 500;
  const headers = new Headers();
  if (nativeRes.contentType) {
    headers.set('content-type', nativeRes.contentType);
  }
  const isNullBodyStatus = status === 204 || status === 205 || status === 304;
  return new Response(isNullBodyStatus ? null : (nativeRes.body ?? ''), {
    status,
    headers,
  });
}

export async function probeDevAuthStatus(
  settings: AppSettings,
  options?: {
    isNative?: boolean;
    stickyActive?: 'primary' | 'backup';
    candidates?: Array<ServerTarget | AuthServerCandidate>;
    fetchImpl?: typeof fetch;
    nativeDevRequestFn?: NativeDevRequestFn;
    getNativeServerConfigFn?: () => Promise<NativeServerConfigSnapshot | null>;
    timeoutMs?: number;
    online?: boolean;
  }
): Promise<DevAuthProbeResult> {
  const isNative = options?.isNative ?? Capacitor.isNativePlatform();
  const fetchFn = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? 45000;
  const shouldUseNativeBridge =
    Boolean(options?.nativeDevRequestFn) ||
    (Capacitor.isNativePlatform() && isNative && !options?.fetchImpl);
  const nativeRequestFn: NativeDevRequestFn =
    options?.nativeDevRequestFn ?? ((opts) => VideoDownloader.nativeDevRequest(opts));

  let rawCandidates = options?.candidates;
  if (!rawCandidates) {
    if (shouldUseNativeBridge && (Capacitor.isNativePlatform() || options?.getNativeServerConfigFn)) {
      const resolved = await resolveAuthoritativeServerConfig(settings, {
        isNative: true,
        stickyActive: options?.stickyActive,
        getNativeServerConfigFn: options?.getNativeServerConfigFn,
      });
      rawCandidates = resolved.candidates;
    } else if (!shouldUseNativeBridge) {
      rawCandidates = buildCandidateServers(settings, {
        isNative,
        stickyActive: options?.stickyActive,
      });
    } else {
      rawCandidates = [];
    }
  }

  type ProbeTargetEntry = {
    role: 'primary' | 'backup';
    baseUrl: string;
    apiKey: string;
    explicitTargetRole: boolean;
  };

  let targets: ProbeTargetEntry[] = rawCandidates.map((c) => ({
    role: c.role,
    baseUrl: c.baseUrl,
    apiKey: shouldUseNativeBridge
      ? ''
      : (c as ServerTarget).apiKey ||
        (c.role === 'backup' ? settings.backupApiKey || '' : settings.apiKey || ''),
    explicitTargetRole: true,
  }));

  if (targets.length === 0 && shouldUseNativeBridge && options?.nativeDevRequestFn && !options?.candidates && !options?.getNativeServerConfigFn) {
    // Direct native bridge test without pre-resolved candidates: delegate directly to native buildCandidateServers(context)
    targets = [{ role: 'primary', baseUrl: '', apiKey: '', explicitTargetRole: false }];
  }

  if (targets.length === 0) {
    return {
      ok: false,
      kind: 'missing_config',
      failureType: 'missing_config',
      message: 'No backend server is configured on this device.',
    };
  }

  let lastFailure: {
    kind: Exclude<DevAuthProbeErrorKind, 'missing_config'>;
    failureType: Exclude<DevAuthFailureType, 'missing_config'>;
    httpStatus?: number;
    message: string;
    diagnostics?: SafeProbeDiagnostics;
  } | null = null;

  const readJsonSafely = async (
    res: globalThis.Response
  ): Promise<{ parsed: unknown; isJsonBody: boolean }> => {
    try {
      if (typeof res.text === 'function') {
        const text = await res.text();
        return parseJsonBodySafely(text);
      }
      const parsed = await res.json();
      return { parsed, isJsonBody: true };
    } catch {
      return { parsed: null, isJsonBody: false };
    }
  };

  type TimedGetResult =
    | {
        ok: true;
        status: number;
        resOk: boolean;
        contentType: string | null;
        elapsedMs: number;
        serverRole?: 'primary' | 'backup';
        baseUrl?: string;
        readJson: () => Promise<{ parsed: unknown; isJsonBody: boolean }>;
      }
    | {
        ok: false;
        missingConfig?: boolean;
        isTimeout: boolean;
        isOffline: boolean;
        elapsedMs: number;
        serverRole?: 'primary' | 'backup';
        baseUrl?: string;
      };

  const runTimedGet = async (
    target: ProbeTargetEntry,
    baseClean: string,
    endpointPath: '/health' | '/api/dev/status' | '/dev/status',
    headers: Record<string, string>,
    probeTimeoutMs: number
  ): Promise<TimedGetResult> => {
    if (shouldUseNativeBridge) {
      const nativeRes = await nativeRequestFn({
        endpoint: endpointPath,
        method: 'GET',
        timeoutMs: probeTimeoutMs,
        allowFailover: false,
        targetRole: target.explicitTargetRole ? target.role : undefined,
      });
      if (nativeRes.missingConfig) {
        return {
          ok: false,
          missingConfig: true,
          isTimeout: false,
          isOffline: false,
          elapsedMs: nativeRes.elapsedMs,
          serverRole: nativeRes.serverRole,
          baseUrl: nativeRes.baseUrl,
        };
      }
      if (!nativeRes.ok || nativeRes.status === null) {
        return {
          ok: false,
          isTimeout: nativeRes.isTimeout,
          isOffline: nativeRes.isOffline,
          elapsedMs: nativeRes.elapsedMs,
          serverRole: nativeRes.serverRole,
          baseUrl: nativeRes.baseUrl,
        };
      }
      const status = nativeRes.status;
      const bodyText = nativeRes.body ?? '';
      return {
        ok: true,
        status,
        resOk: status >= 200 && status < 300,
        contentType: sanitizeContentType(nativeRes.contentType),
        elapsedMs: nativeRes.elapsedMs,
        serverRole: nativeRes.serverRole,
        baseUrl: nativeRes.baseUrl,
        readJson: async () => parseJsonBodySafely(bodyText),
      };
    }

    const url = baseClean ? `${baseClean}${endpointPath}` : endpointPath;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), probeTimeoutMs);
    const startMs = Date.now();
    try {
      const res = await fetchFn(url, {
        method: 'GET',
        headers,
        credentials: isNative ? 'omit' : 'include',
        cache: 'no-store',
        signal: controller.signal,
      });
      const elapsedMs = Math.max(0, Date.now() - startMs);
      const contentType = sanitizeContentType(res.headers?.get?.('content-type'));
      return {
        ok: true,
        status: res.status,
        resOk: res.ok,
        contentType,
        elapsedMs,
        readJson: () => readJsonSafely(res),
      };
    } catch (err) {
      const elapsedMs = Math.max(0, Date.now() - startMs);
      const isTimeout = (err as Error)?.name === 'AbortError' || controller.signal.aborted;
      const isOffline =
        typeof options?.online === 'boolean'
          ? !options.online
          : typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean'
          ? !navigator.onLine
          : false;
      return { ok: false, isTimeout, isOffline, elapsedMs };
    } finally {
      clearTimeout(timer);
    }
  };

  for (const target of targets) {
    const baseClean = target.baseUrl ? target.baseUrl.replace(/\/api\/*$/, '') : '';
    const headers: Record<string, string> = {};
    if (!shouldUseNativeBridge && target.apiKey) {
      headers['x-api-key'] = target.apiKey;
    }

    const probes: ProbeAttemptDiagnostic[] = [];
    let healthStatus: number | null = null;
    let healthContentType: string | null = null;
    let healthElapsedMs: number | undefined;
    let serviceLabel: string | undefined;
    let buildId: string | undefined;
    let devAuthMounted: boolean | undefined;

    // 1. Probe GET /health with its own timeout/AbortController (purely diagnostic; never rejects by service label)
    const healthAttempt = await runTimedGet(target, baseClean, '/health', headers, timeoutMs);
    if (!healthAttempt.ok && healthAttempt.missingConfig) {
      return {
        ok: false,
        kind: 'missing_config',
        failureType: 'missing_config',
        message: 'No backend server is configured on this device.',
      };
    }
    const effectiveRole = healthAttempt.serverRole ?? target.role;
    healthElapsedMs = healthAttempt.elapsedMs;

    if (healthAttempt.ok) {
      healthStatus = healthAttempt.status;
      healthContentType = healthAttempt.contentType;
      const { parsed: healthJson, isJsonBody } = await healthAttempt.readJson();
      if (healthJson && typeof healthJson === 'object') {
        const obj = healthJson as Record<string, any>;
        if (typeof obj.service === 'string' && obj.service.trim()) {
          serviceLabel = obj.service.trim();
        }
        if (typeof obj.buildId === 'string' && obj.buildId.trim()) {
          buildId = obj.buildId.trim();
        } else if (typeof obj.version === 'string' && obj.version.trim()) {
          buildId = obj.version.trim();
        }
        if (obj.devAuth && typeof obj.devAuth.mounted === 'boolean') {
          devAuthMounted = obj.devAuth.mounted;
        }
      }
      probes.push({
        endpoint: '/health',
        httpStatus: healthStatus,
        contentType: healthContentType,
        elapsedMs: healthAttempt.elapsedMs,
        isJson: isJsonBody,
        outcome: healthAttempt.resOk ? 'ok' : 'http_error',
      });
    } else {
      probes.push({
        endpoint: '/health',
        httpStatus: null,
        contentType: null,
        elapsedMs: healthAttempt.elapsedMs,
        isJson: false,
        outcome: healthAttempt.isTimeout ? 'timeout' : 'network_error',
      });
      if (healthAttempt.isOffline) {
        lastFailure = {
          kind: 'network_error',
          failureType: 'network_error',
          message: 'Device appears to be offline. Check your internet connection.',
          diagnostics: {
            serverRole: effectiveRole,
            endpoint: '/health',
            healthStatus: null,
            healthContentType: null,
            healthElapsedMs: healthAttempt.elapsedMs,
            isJson: null,
            failureType: 'network_error',
            probes,
          },
        };
        break;
      }
    }

    // 2. Probe GET /api/dev/status with a fresh AbortController against the exact same base URL
    const statusTimeoutMs =
      !healthAttempt.ok && healthAttempt.isTimeout ? Math.min(timeoutMs, 15000) : timeoutMs;
    let activeEndpoint: '/api/dev/status' | '/dev/status' = '/api/dev/status';
    let statusAttempt = await runTimedGet(target, baseClean, '/api/dev/status', headers, statusTimeoutMs);

    if (!statusAttempt.ok && statusAttempt.missingConfig) {
      return {
        ok: false,
        kind: 'missing_config',
        failureType: 'missing_config',
        message: 'No backend server is configured on this device.',
      };
    }

    if (!statusAttempt.ok) {
      const attemptRole = statusAttempt.serverRole ?? effectiveRole;
      probes.push({
        endpoint: '/api/dev/status',
        httpStatus: null,
        contentType: null,
        elapsedMs: statusAttempt.elapsedMs,
        isJson: false,
        outcome: statusAttempt.isTimeout ? 'timeout' : 'network_error',
      });
      const failureType: Exclude<DevAuthFailureType, 'missing_config'> = statusAttempt.isOffline
        ? 'network_error'
        : statusAttempt.isTimeout
        ? 'timeout'
        : 'network_error';
      lastFailure = {
        kind: statusAttempt.isTimeout && !statusAttempt.isOffline ? 'timeout' : 'network_error',
        failureType,
        message: statusAttempt.isOffline
          ? 'Device appears to be offline. Check your internet connection.'
          : statusAttempt.isTimeout
          ? 'Connection to the authentication server timed out.'
          : 'Could not reach the authentication server over the network.',
        diagnostics: {
          serverRole: attemptRole,
          endpoint: '/api/dev/status',
          healthStatus,
          healthContentType,
          healthElapsedMs,
          devStatusStatus: null,
          devStatusContentType: null,
          devStatusElapsedMs: statusAttempt.elapsedMs,
          serviceLabel,
          buildId,
          isJson: null,
          devAuthMounted,
          failureType,
          probes,
        },
      };
      if (statusAttempt.isOffline) {
        break;
      }
      continue;
    }

    // If /api/dev/status returns 404, record it and probe fallback /dev/status on the same target
    if (statusAttempt.status === 404) {
      probes.push({
        endpoint: '/api/dev/status',
        httpStatus: 404,
        contentType: statusAttempt.contentType,
        elapsedMs: statusAttempt.elapsedMs,
        isJson: Boolean(statusAttempt.contentType?.includes('json')),
        outcome: 'http_error',
      });

      const fallbackAttempt = await runTimedGet(target, baseClean, '/dev/status', headers, statusTimeoutMs);
      if (fallbackAttempt.ok) {
        if (fallbackAttempt.status !== 404) {
          activeEndpoint = '/dev/status';
          statusAttempt = fallbackAttempt;
        } else {
          probes.push({
            endpoint: '/dev/status',
            httpStatus: 404,
            contentType: fallbackAttempt.contentType,
            elapsedMs: fallbackAttempt.elapsedMs,
            isJson: Boolean(fallbackAttempt.contentType?.includes('json')),
            outcome: 'http_error',
          });
        }
      } else {
        probes.push({
          endpoint: '/dev/status',
          httpStatus: null,
          contentType: null,
          elapsedMs: fallbackAttempt.elapsedMs,
          isJson: false,
          outcome: fallbackAttempt.isTimeout ? 'timeout' : 'network_error',
        });
      }
    }

    const finalRole = statusAttempt.serverRole ?? effectiveRole;
    const finalBaseUrl = target.baseUrl || statusAttempt.baseUrl || '';
    const devStatusStatus = statusAttempt.status;
    const devStatusContentType = statusAttempt.contentType;
    const devStatusElapsedMs = statusAttempt.elapsedMs;
    const { parsed, isJsonBody } = await statusAttempt.readJson();
    const isJson = isJsonBody || Boolean(devStatusContentType?.includes('json'));

    if (!probes.some((p) => p.endpoint === activeEndpoint && p.httpStatus === devStatusStatus)) {
      probes.push({
        endpoint: activeEndpoint,
        httpStatus: devStatusStatus,
        contentType: devStatusContentType,
        elapsedMs: devStatusElapsedMs,
        isJson: isJsonBody,
        outcome: statusAttempt.resOk
          ? isJsonBody
            ? 'ok'
            : 'invalid_json'
          : 'http_error',
      });
    }

    const buildDiagnostics = (failureType?: DevAuthFailureType): SafeProbeDiagnostics => ({
      serverRole: finalRole,
      endpoint: activeEndpoint,
      healthStatus,
      healthContentType,
      healthElapsedMs,
      devStatusStatus,
      devStatusContentType,
      devStatusElapsedMs,
      serviceLabel,
      buildId,
      isJson: isJsonBody,
      devAuthMounted,
      failureType,
      probes,
    });

    if (devStatusStatus === 404) {
      const serverReachableViaHealth = healthStatus === 200 || devAuthMounted === false;
      const failureType: DevAuthFailureType = serverReachableViaHealth
        ? 'missing_auth_routes'
        : 'http_404';
      lastFailure = {
        kind: 'http_error',
        failureType,
        httpStatus: 404,
        message: serverReachableViaHealth
          ? 'Backend is reachable (/health returned HTTP 200), but it does not contain the expected route (/api/dev/status and /dev/status returned HTTP 404).'
          : 'Developer authentication endpoint returned HTTP 404: the deployed backend does not contain the expected route (/api/dev/status).',
        diagnostics: buildDiagnostics(failureType),
      };
      continue;
    }

    if (devStatusStatus === 502 || devStatusStatus === 503 || devStatusStatus === 504) {
      lastFailure = {
        kind: 'http_error',
        failureType: 'gateway_unavailable',
        httpStatus: devStatusStatus,
        message: `Backend server returned HTTP ${devStatusStatus} (starting up or temporarily unavailable). Wait a moment and retry.`,
        diagnostics: buildDiagnostics('gateway_unavailable'),
      };
      continue;
    }

    if (!statusAttempt.resOk) {
      lastFailure = {
        kind: 'http_error',
        failureType: 'http_error',
        httpStatus: devStatusStatus,
        message:
          devStatusStatus >= 500
            ? `Authentication server error (HTTP ${devStatusStatus}).`
            : `Authentication server rejected the status check (HTTP ${devStatusStatus}).`,
        diagnostics: buildDiagnostics('http_error'),
      };
      continue;
    }

    if (!isJsonBody || !isJson || (devStatusContentType && devStatusContentType.includes('text/html'))) {
      lastFailure = {
        kind: 'invalid_response',
        failureType: 'invalid_json',
        httpStatus: devStatusStatus,
        message: `Server returned HTTP ${devStatusStatus} with non-JSON content (${devStatusContentType || 'unknown content-type'}).`,
        diagnostics: buildDiagnostics('invalid_json'),
      };
      continue;
    }

    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof (parsed as DevAuthStatusData).ready !== 'boolean'
    ) {
      lastFailure = {
        kind: 'invalid_response',
        failureType: 'invalid_json',
        httpStatus: devStatusStatus,
        message: 'Server returned JSON with an unexpected authentication status format.',
        diagnostics: buildDiagnostics('invalid_json'),
      };
      continue;
    }

    return {
      ok: true,
      baseUrl: finalBaseUrl,
      role: finalRole,
      authPrefix: activeEndpoint === '/dev/status' ? '/dev' : '/api/dev',
      status: parsed as DevAuthStatusData,
      diagnostics: buildDiagnostics(),
    };
  }

  return {
    ok: false,
    kind: lastFailure?.kind ?? 'network_error',
    failureType: lastFailure?.failureType ?? 'network_error',
    httpStatus: lastFailure?.httpStatus,
    message: lastFailure?.message ?? 'Could not reach the authentication server.',
    diagnostics: lastFailure?.diagnostics,
  };
}

export interface DevApiRequestContext {
  isNative: boolean;
  settings: AppSettings;
  targets?: Array<ServerTarget | AuthServerCandidate>;
  stickyActive?: 'primary' | 'backup';
  resolvedBaseUrl?: string | null;
  resolvedRole?: 'primary' | 'backup';
  authPrefix?: '/api/dev' | '/dev';
  bearerToken?: string | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  nativeDevRequestFn?: NativeDevRequestFn;
  onResolvedTarget?: (role: 'primary' | 'backup', baseUrl: string) => void;
}

export async function executeDevApiRequest(
  endpoint: string,
  init: RequestInit = {},
  ctx: DevApiRequestContext
): Promise<globalThis.Response> {
  const method = ((init.method || 'GET').toUpperCase() || 'GET') as 'GET' | 'POST' | 'HEAD';
  const timeoutMs = ctx.timeoutMs ?? 45000;
  const cleanRawEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  const normalizedEndpoint =
    ctx.authPrefix === '/dev'
      ? cleanRawEndpoint.replace(/^\/api\/dev(?=\/|$)/, '/dev')
      : cleanRawEndpoint;

  const shouldUseNativeBridge =
    Boolean(ctx.nativeDevRequestFn) ||
    (Capacitor.isNativePlatform() && ctx.isNative && !ctx.fetchImpl);

  if (shouldUseNativeBridge) {
    if (init.signal?.aborted) {
      const abortErr = new Error('TIMEOUT') as Error & {
        isTimeout?: boolean;
        elapsedMs?: number;
        serverRole?: 'primary' | 'backup';
        endpoint?: string;
      };
      abortErr.isTimeout = true;
      abortErr.elapsedMs = 0;
      abortErr.serverRole = ctx.resolvedRole ?? 'primary';
      abortErr.endpoint = normalizedEndpoint;
      throw abortErr;
    }

    const nativeFn: NativeDevRequestFn =
      ctx.nativeDevRequestFn ?? ((opts) => VideoDownloader.nativeDevRequest(opts));

    const headerObj: Record<string, string> = {};
    if (init.headers) {
      const h = new Headers(init.headers);
      h.forEach((value, key) => {
        if (key.toLowerCase() !== 'x-api-key') {
          headerObj[key] = value;
        }
      });
    }
    if (method !== 'GET' && method !== 'HEAD') {
      headerObj['X-Requested-With'] = 'OmniDrop';
    }
    const bodyStr = typeof init.body === 'string' ? init.body : undefined;
    if (bodyStr && !Object.keys(headerObj).some((k) => k.toLowerCase() === 'content-type')) {
      headerObj['Content-Type'] = 'application/json';
    }
    if (ctx.isNative && ctx.bearerToken) {
      headerObj['Authorization'] = `Bearer ${ctx.bearerToken}`;
    }

    const nativeRes = await nativeFn({
      endpoint: normalizedEndpoint,
      method,
      headers: headerObj,
      body: bodyStr,
      timeoutMs,
      allowFailover: true,
      preferredRole: ctx.resolvedBaseUrl !== null ? ctx.resolvedRole : undefined,
      preferredBaseUrl: ctx.resolvedBaseUrl ?? undefined,
      failoverStatuses: [404, 502, 503, 504],
    });

    if (nativeRes.missingConfig) {
      throw new Error('MISSING_CONFIG');
    }

    if (!nativeRes.ok || nativeRes.status === null) {
      const safeErr = new Error(nativeRes.isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR') as Error & {
        isTimeout?: boolean;
        elapsedMs?: number;
        serverRole?: 'primary' | 'backup';
        endpoint?: string;
      };
      safeErr.isTimeout = Boolean(nativeRes.isTimeout);
      safeErr.elapsedMs = nativeRes.elapsedMs;
      safeErr.serverRole = nativeRes.serverRole;
      safeErr.endpoint = normalizedEndpoint;
      throw safeErr;
    }

    ctx.onResolvedTarget?.(nativeRes.serverRole, nativeRes.baseUrl);
    if (
      nativeRes.status >= 200 &&
      nativeRes.status < 300 &&
      nativeRes.serverRole === 'backup' &&
      (ctx.settings.autoSwitchToBackup ?? true)
    ) {
      setStickyActiveServer('backup');
    }

    return toWebResponse(nativeRes);
  }

  // Non-native / web fallback using fetch
  const fetchFn = ctx.fetchImpl ?? fetch;
  const targets: ServerTarget[] = (
    ctx.targets && ctx.targets.length > 0
      ? ctx.targets
      : buildCandidateServers(ctx.settings, {
          isNative: ctx.isNative,
          stickyActive: ctx.stickyActive,
        })
  ).map((c) => ({
    role: c.role,
    baseUrl: c.baseUrl,
    apiKey:
      (c as ServerTarget).apiKey ||
      (c.role === 'backup' ? ctx.settings.backupApiKey || '' : ctx.settings.apiKey || ''),
  }));

  const orderedTargets: ServerTarget[] = [];
  if (ctx.resolvedBaseUrl !== null && ctx.resolvedBaseUrl !== undefined) {
    const matched = targets.find((c) => c.baseUrl === ctx.resolvedBaseUrl);
    orderedTargets.push(
      matched ?? {
        role: ctx.resolvedRole ?? 'primary',
        baseUrl: ctx.resolvedBaseUrl,
        apiKey: '',
      }
    );
  }
  for (const c of targets) {
    if (!orderedTargets.some((item) => item.baseUrl === c.baseUrl)) {
      orderedTargets.push(c);
    }
  }
  if (orderedTargets.length === 0 && !ctx.isNative) {
    orderedTargets.push({ role: 'primary', baseUrl: '', apiKey: '' });
  }
  if (orderedTargets.length === 0) {
    throw new Error('MISSING_CONFIG');
  }

  let lastErr: unknown = null;
  let lastRes: globalThis.Response | null = null;

  for (let i = 0; i < orderedTargets.length; i++) {
    const target = orderedTargets[i];
    const headers = new Headers(init.headers || {});
    if (method !== 'GET' && method !== 'HEAD') {
      headers.set('X-Requested-With', 'OmniDrop');
    }
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    if (ctx.isNative && ctx.bearerToken) {
      headers.set('Authorization', `Bearer ${ctx.bearerToken}`);
    }
    if (target.apiKey && !headers.has('x-api-key')) {
      headers.set('x-api-key', target.apiKey);
    }

    const controller = new AbortController();
    const timeoutTimer = setTimeout(() => controller.abort(), timeoutMs);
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
      const res = await fetchFn(requestUrl, {
        ...init,
        headers,
        credentials: ctx.isNative ? 'omit' : 'include',
        signal: controller.signal,
      });
      if (
        (res.status === 404 || res.status === 502 || res.status === 503 || res.status === 504) &&
        i < orderedTargets.length - 1
      ) {
        lastRes = res;
        continue;
      }
      ctx.onResolvedTarget?.(target.role, target.baseUrl);
      if (
        res.status >= 200 &&
        res.status < 300 &&
        target.role === 'backup' &&
        (ctx.settings.autoSwitchToBackup ?? true)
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
}

export function getStickyActiveServer(_settings: AppSettings): 'primary' | 'backup' {
  return 'primary';
}

export function getStickyActiveServerRemainingMs(_settings: AppSettings): number {
  return 0;
}

export function setStickyActiveServer(_role: 'primary' | 'backup') {
  try {
    localStorage.setItem(
      ACTIVE_SERVER_STORAGE_KEY,
      JSON.stringify({
        activeServer: 'primary',
        setAt: 0,
      })
    );
  } catch {}
  VideoDownloader.setActiveServerStatus({ activeServer: 'primary' }).catch(() => {});
}

export function getActiveServerTarget(settings: AppSettings): ServerTarget {
  return {
    role: 'primary',
    baseUrl: getEffectivePrimaryUrl(settings),
    apiKey: (settings.apiKey || '').trim(),
  };
}

function extractGatewayClusterMeta(parsed: unknown): GatewayHealthClusterMeta | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const root = parsed as Record<string, any>;
  if (!root.gateway || typeof root.gateway !== 'object') return null;
  const gw = root.gateway as Record<string, any>;
  const validStrategies: GatewayRoutingStrategy[] = [
    'adaptive',
    'least_loaded',
    'latency',
    'round_robin',
    'priority',
  ];
  const validStatuses: Array<'healthy' | 'degraded' | 'offline' | 'unconfigured'> = [
    'healthy',
    'degraded',
    'offline',
    'unconfigured',
  ];
  return {
    instanceId: typeof gw.instanceId === 'string' ? gw.instanceId : typeof root.instanceId === 'string' ? root.instanceId : undefined,
    strategy:
      typeof gw.strategy === 'string' && validStrategies.includes(gw.strategy as GatewayRoutingStrategy)
        ? (gw.strategy as GatewayRoutingStrategy)
        : undefined,
    overallStatus:
      typeof gw.overallStatus === 'string' &&
      validStatuses.includes(gw.overallStatus as 'healthy' | 'degraded' | 'offline' | 'unconfigured')
        ? (gw.overallStatus as 'healthy' | 'degraded' | 'offline' | 'unconfigured')
        : undefined,
    onlineCount: typeof gw.onlineCount === 'number' ? gw.onlineCount : undefined,
    recoveringCount: typeof gw.recoveringCount === 'number' ? gw.recoveringCount : undefined,
    unhealthyCount: typeof gw.unhealthyCount === 'number' ? gw.unhealthyCount : undefined,
    configuredCount: typeof gw.configuredCount === 'number' ? gw.configuredCount : undefined,
    openCircuitsCount: typeof gw.openCircuitsCount === 'number' ? gw.openCircuitsCount : undefined,
    halfOpenCircuitsCount: typeof gw.halfOpenCircuitsCount === 'number' ? gw.halfOpenCircuitsCount : undefined,
    activeRequests: typeof gw.activeRequests === 'number' ? gw.activeRequests : undefined,
    activeServerId: typeof gw.activeServerId === 'string' ? (gw.activeServerId as WorkerId) : null,
  };
}

async function probeEndpointHealth(
  baseUrl: string,
  apiKey: string,
  role: 'primary' | 'backup' = 'primary'
): Promise<ServerHealthProbe & { errorCode?: NetworkErrorCode; serverState?: 'sleeping' | 'awake' | 'unknown' }> {
  const clean = cleanBackendUrl(baseUrl);
  const isNative = Capacitor.isNativePlatform();
  if (!clean && isNative) {
    return { configured: false, ok: false, latencyMs: 0, error: 'Not configured', errorCode: 'CONFIG_MISSING', serverState: 'unknown' };
  }
  const targetUrl = clean ? `${clean}/health` : '/api/health';
  const endpointPath = clean ? '/health' : '/api/health';
  const transport = getActiveTransportHint();
  const start = performance.now();
  const controller = new AbortController();
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 15000);
  try {
    const headers: Record<string, string> = {};
    if (apiKey) {
      headers['x-api-key'] = apiKey;
    }
    const res = await fetch(targetUrl, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    const latencyMs = Math.round(performance.now() - start);
    if (res.ok) {
      let gatewayMeta: GatewayHealthClusterMeta | null = null;
      let adminKeyConfigured: boolean | undefined;
      let gatewayAdminMounted: boolean | undefined;
      try {
        const text = await res.text();
        const { parsed } = parseJsonBodySafely(text);
        gatewayMeta = extractGatewayClusterMeta(parsed);
        if (parsed && typeof parsed === 'object') {
          const root = parsed as Record<string, any>;
          if (typeof root.devAuth?.adminKeyConfigured === 'boolean') {
            adminKeyConfigured = root.devAuth.adminKeyConfigured;
            if (gatewayMeta) {
              gatewayMeta.adminKeyConfigured = adminKeyConfigured;
            }
          }
          gatewayAdminMounted =
            typeof root.routes?.gatewayAdmin === 'boolean' ? root.routes.gatewayAdmin : false;
          if (gatewayMeta) {
            gatewayMeta.gatewayAdminMounted = gatewayAdminMounted;
          }
        }
      } catch {}
      recordClientNetworkDiagnostic({
        serverRole: role,
        baseUrl: clean,
        endpoint: endpointPath,
        method: 'GET',
        transport,
        ttfbMs: latencyMs,
        totalDurationMs: latencyMs,
        status: res.status,
        retryCount: 0,
        failoverUsed: false,
        errorCategory: 'ok',
        serverState: 'awake',
      });
      return {
        configured: true,
        ok: true,
        latencyMs,
        adminKeyConfigured,
        gatewayAdminMounted,
        gateway: gatewayMeta,
        serverState: 'awake',
      };
    }
    const errorCode = classifyHttpStatus(res.status);
    const serverState: 'sleeping' | 'awake' = errorCode === 'SERVER_SLEEPING' ? 'sleeping' : 'awake';
    let errText = '';
    const contentType = res.headers?.get?.('content-type') || null;
    try {
      errText = await res.text();
    } catch {}
    const { parsed } = parseJsonBodySafely(errText);
    const detail = (parsed as any)?.detail || (parsed as any)?.error || (parsed as any)?.message || '';
    const friendly = formatFriendlyHttpError(res.status, {
      detail,
      endpoint: endpointPath,
      contentType,
      responseBody: errText,
    });
    recordClientNetworkDiagnostic({
      serverRole: role,
      baseUrl: clean,
      endpoint: endpointPath,
      method: 'GET',
      transport,
      ttfbMs: latencyMs,
      totalDurationMs: latencyMs,
      status: res.status,
      retryCount: 0,
      failoverUsed: false,
      errorCategory: errorCode,
      serverState,
      reachedBackend: true,
      failureSource: friendly.failureSource,
      responseBody: errText || undefined,
      contentType,
      userMessage: friendly.message,
    });
    return {
      configured: true,
      ok: false,
      latencyMs,
      error: friendly.message,
      errorCode,
      serverState,
    };
  } catch (err: any) {
    clearTimeout(timeoutId);
    const latencyMs = Math.round(performance.now() - start);
    const code = classifyRawError(err, {
      wasTimeout: timedOut,
      phase: 'connect',
      isOffline: isBrowserOffline(),
    });
    const serverState: 'sleeping' | 'unknown' = shouldWakeCode(code) ? 'sleeping' : 'unknown';
    const label =
      code === 'OFFLINE'
        ? 'No internet connection.'
        : code === 'DNS_FAILURE'
        ? 'Could not resolve server address (DNS failure).'
        : code === 'CONNECT_TIMEOUT'
        ? 'Connection to server timed out.'
        : code === 'READ_TIMEOUT'
        ? 'Server took too long to respond (read timeout).'
        : code === 'SSL_ERROR'
        ? 'Secure connection failed (TLS/SSL).'
        : 'Could not reach server.';
    recordClientNetworkDiagnostic({
      serverRole: role,
      baseUrl: clean,
      endpoint: endpointPath,
      method: 'GET',
      transport,
      totalDurationMs: latencyMs,
      status: null,
      retryCount: 0,
      failoverUsed: false,
      errorCategory: code,
      serverState,
      reachedBackend: false,
      failureSource: 'network connection',
      userMessage: label,
    });
    return {
      configured: true,
      ok: false,
      latencyMs,
      error: label,
      errorCode: code,
      serverState,
    };
  }
}

export interface ServerHealthCheckResult {
  ok: boolean;
  latencyMs: number;
  error?: string;
  serverRole?: 'primary' | 'backup';
  errorCode?: NetworkErrorCode;
  serverState?: 'sleeping' | 'awake' | 'unknown';
  transport?: string;
}

export async function checkServerHealth(
  settings: AppSettings,
  options?: { nativeDevRequestFn?: NativeDevRequestFn }
): Promise<ServerHealthCheckResult> {
  const configuredUrl = getEffectivePrimaryUrl(settings);
  const shouldUseNative = Boolean(options?.nativeDevRequestFn) || Capacitor.isNativePlatform();
  if (shouldUseNative) {
    if (!configuredUrl && !options?.nativeDevRequestFn) {
      return {
        ok: false,
        latencyMs: 0,
        error: 'Backend server URL is not configured',
        serverRole: 'primary',
        errorCode: 'CONFIG_MISSING',
        serverState: 'unknown',
      };
    }
    const nativeFn: NativeDevRequestFn =
      options?.nativeDevRequestFn ?? ((opts) => VideoDownloader.nativeDevRequest(opts));
    const nativeRes = await nativeFn({
      endpoint: '/health',
      method: 'GET',
      timeoutMs: 12000,
      allowFailover: false,
      targetRole: 'primary',
    });
    if (nativeRes.missingConfig) {
      return {
        ok: false,
        latencyMs: 0,
        error: 'Backend server URL is not configured',
        serverRole: 'primary',
        errorCode: 'CONFIG_MISSING',
        serverState: 'unknown',
      };
    }
    if (!nativeRes.ok || nativeRes.status === null) {
      const code: NetworkErrorCode = nativeRes.isOffline
        ? 'OFFLINE'
        : nativeRes.isDnsFailure
        ? 'DNS_FAILURE'
        : nativeRes.errorCategory && nativeRes.errorCategory !== 'UNKNOWN'
        ? (nativeRes.errorCategory as NetworkErrorCode)
        : nativeRes.isTimeout
        ? 'CONNECT_TIMEOUT'
        : 'CONNECTION_RESET';
      return {
        ok: false,
        latencyMs: nativeRes.elapsedMs,
        error:
          code === 'OFFLINE'
            ? 'No internet'
            : code === 'DNS_FAILURE'
            ? 'DNS lookup failed'
            : nativeRes.isTimeout
            ? 'Timeout'
            : 'Offline',
        serverRole: 'primary',
        errorCode: code,
        serverState: shouldWakeCode(code) ? 'sleeping' : 'unknown',
        transport: nativeRes.transport,
      };
    }
    if (nativeRes.status >= 200 && nativeRes.status < 300) {
      return {
        ok: true,
        latencyMs: nativeRes.elapsedMs,
        serverRole: 'primary',
        serverState: 'awake',
        transport: nativeRes.transport,
      };
    }
    const code = classifyHttpStatus(nativeRes.status);
    return {
      ok: false,
      latencyMs: nativeRes.elapsedMs,
      error: `HTTP ${nativeRes.status}`,
      serverRole: 'primary',
      errorCode: code,
      serverState: code === 'SERVER_SLEEPING' ? 'sleeping' : 'awake',
      transport: nativeRes.transport,
    };
  }

  const isNative = Capacitor.isNativePlatform();
  const target = getActiveServerTarget(settings);
  if (isNative && !target.baseUrl) {
    return {
      ok: false,
      latencyMs: 0,
      error: 'Backend server URL is not configured',
      serverRole: 'primary',
      errorCode: 'CONFIG_MISSING',
      serverState: 'unknown',
    };
  }
  const res = await probeEndpointHealth(target.baseUrl, target.apiKey, 'primary');
  return {
    ok: res.ok,
    latencyMs: res.latencyMs,
    error: res.error,
    serverRole: 'primary',
    errorCode: res.errorCode,
    serverState: res.serverState,
    transport: getActiveTransportHint(),
  };
}

export type DirectConnectionState =
  | 'idle'
  | 'connecting'
  | 'waking'
  | 'online'
  | 'no_internet'
  | 'dns_failure'
  | 'timeout'
  | 'sleeping'
  | 'auth_error'
  | 'http_error'
  | 'invalid_url';

export interface DirectConnectionProgress {
  state: 'connecting' | 'waking';
  attempt: number;
  elapsedMs: number;
  message: string;
}

export interface DirectConnectionResult {
  ok: boolean;
  state: DirectConnectionState;
  normalizedUrl: string;
  httpStatus?: number;
  latencyMs: number;
  elapsedMs: number;
  attempts: number;
  apiKeyProtected?: boolean;
  checkedAt: number;
  message: string;
}

export interface DirectConnectionTestOptions {
  initialTimeoutMs?: number;
  maxWakeDurationMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  signal?: AbortSignal;
  onProgress?: (progress: DirectConnectionProgress) => void;
  fetchImpl?: typeof fetch;
  nativeApiRequestFn?: typeof VideoDownloader.nativeApiRequest;
  isNative?: boolean;
  isOfflineFn?: () => boolean;
}

export async function testDirectBackendConnection(
  rawUrl: string,
  options?: DirectConnectionTestOptions
): Promise<DirectConnectionResult> {
  const validation = validateBackendUrl(rawUrl);
  if (!validation.valid) {
    return {
      ok: false,
      state: 'invalid_url',
      normalizedUrl: '',
      latencyMs: 0,
      elapsedMs: 0,
      attempts: 0,
      checkedAt: Date.now(),
      message: validation.error || 'Invalid backend URL.',
    };
  }

  const normalizedUrl = validation.normalizedUrl;
  const isNative = options?.isNative ?? Capacitor.isNativePlatform();
  const useNative = Boolean(options?.nativeApiRequestFn) || (isNative && !options?.fetchImpl);
  const fetchFn = options?.fetchImpl ?? fetch;
  const offlineCheck = options?.isOfflineFn ?? isBrowserOffline;

  const initialTimeoutMs = options?.initialTimeoutMs ?? 10_000;
  const maxWakeDurationMs = options?.maxWakeDurationMs ?? 90_000;
  const baseBackoffMs = options?.baseBackoffMs ?? 2_000;
  const maxBackoffMs = options?.maxBackoffMs ?? 8_000;
  const signal = options?.signal;
  const startedAt = Date.now();
  let attempt = 0;

  while (true) {
    if (signal?.aborted) {
      return {
        ok: false,
        state: 'timeout',
        normalizedUrl,
        latencyMs: 0,
        elapsedMs: Date.now() - startedAt,
        attempts: attempt,
        checkedAt: Date.now(),
        message: 'Connection test cancelled.',
      };
    }

    attempt++;
    const elapsedBeforeAttempt = Date.now() - startedAt;
    const isWakeAttempt = attempt > 1;
    options?.onProgress?.({
      state: isWakeAttempt ? 'waking' : 'connecting',
      attempt,
      elapsedMs: elapsedBeforeAttempt,
      message: isWakeAttempt
        ? `Waking server... (${Math.max(1, Math.round(elapsedBeforeAttempt / 1000))}s elapsed)`
        : 'Connecting to server...',
    });

    const attemptStart = Date.now();
    let status: number | null = null;
    let bodyText = '';
    let contentType: string | null = null;
    let attemptTransport = getActiveTransportHint();
    let errorCode: NetworkErrorCode | null = null;
    let errStatusMessage = '';

    if (useNative) {
      const nativeApiFn =
        options?.nativeApiRequestFn ?? ((opts) => VideoDownloader.nativeApiRequest(opts));
      try {
        const nativeRes = await nativeApiFn({
          endpoint: '/health',
          method: 'GET',
          connectTimeoutMs: initialTimeoutMs,
          readTimeoutMs: initialTimeoutMs,
          allowFailover: false,
          overrideBaseUrl: normalizedUrl,
        });
        const attemptElapsed = nativeRes.elapsedMs || Date.now() - attemptStart;
        if (nativeRes.transport) attemptTransport = nativeRes.transport;
        if (nativeRes.contentType) contentType = nativeRes.contentType;
        if (nativeRes.missingConfig) {
          return {
            ok: false,
            state: 'invalid_url',
            normalizedUrl,
            latencyMs: attemptElapsed,
            elapsedMs: Date.now() - startedAt,
            attempts: attempt,
            checkedAt: Date.now(),
            message: 'Please enter and save a valid backend server URL.',
          };
        }
        if (nativeRes.status !== null && nativeRes.status > 0) {
          status = nativeRes.status;
          bodyText = nativeRes.body || '';
        } else if (nativeRes.isOffline) {
          errorCode = 'OFFLINE';
        } else if (nativeRes.isDnsFailure) {
          errorCode = 'DNS_FAILURE';
        } else if (nativeRes.errorCategory && nativeRes.errorCategory !== 'UNKNOWN') {
          errorCode = nativeRes.errorCategory as NetworkErrorCode;
        } else if (nativeRes.isConnectTimeout) {
          errorCode = 'CONNECT_TIMEOUT';
        } else if (nativeRes.isTimeout) {
          errorCode = 'READ_TIMEOUT';
        } else {
          errorCode = 'CONNECTION_RESET';
        }
      } catch (err: any) {
        errorCode = classifyRawError(err, {
          wasExternalAbort: Boolean(signal?.aborted),
          phase: 'connect',
          isOffline: offlineCheck(),
        });
      }
    } else {
      const controller = new AbortController();
      let timedOut = false;
      let externalAborted = false;
      const onExternalAbort = () => {
        externalAborted = true;
        controller.abort();
      };
      signal?.addEventListener('abort', onExternalAbort, { once: true });
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, initialTimeoutMs);

      try {
        const res = await fetchFn(`${normalizedUrl}/health`, {
          method: 'GET',
          cache: 'no-store',
          signal: controller.signal,
        });
        clearTimeout(timer);
        signal?.removeEventListener('abort', onExternalAbort);
        status = res.status;
        contentType = res.headers?.get?.('content-type') || null;
        try {
          bodyText = await res.text();
        } catch {
          bodyText = '';
        }
      } catch (err: any) {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onExternalAbort);
        errorCode = classifyRawError(err, {
          wasExternalAbort: externalAborted || Boolean(signal?.aborted),
          wasTimeout: timedOut,
          phase: 'connect',
          isOffline: offlineCheck(),
        });
      }
    }

    const attemptLatency = Math.max(0, Date.now() - attemptStart);
    const totalElapsed = Date.now() - startedAt;

    // 1. Confirmed HTTP 2xx -> Server Online
    if (status !== null && status >= 200 && status < 300) {
      let apiKeyProtected: boolean | undefined;
      const { parsed } = parseJsonBodySafely(bodyText);
      if (parsed && typeof parsed === 'object' && typeof (parsed as any).apiKeyProtected === 'boolean') {
        apiKeyProtected = (parsed as any).apiKeyProtected;
      }
      recordClientNetworkDiagnostic({
        serverRole: 'primary',
        baseUrl: normalizedUrl,
        endpoint: '/health',
        method: 'GET',
        transport: attemptTransport,
        ttfbMs: attemptLatency,
        totalDurationMs: attemptLatency,
        status,
        retryCount: attempt - 1,
        failoverUsed: false,
        errorCategory: 'ok',
        serverState: 'awake',
        reachedBackend: true,
      });
      return {
        ok: true,
        state: 'online',
        normalizedUrl,
        httpStatus: status,
        latencyMs: attemptLatency,
        elapsedMs: totalElapsed,
        attempts: attempt,
        apiKeyProtected,
        checkedAt: Date.now(),
        message: apiKeyProtected
          ? `Server online (${attemptLatency} ms) — API key required for downloads.`
          : `Server online (${attemptLatency} ms).`,
      };
    }

    // 2. Non-2xx HTTP status
    if (status !== null) {
      const { parsed } = parseJsonBodySafely(bodyText);
      const detail = (parsed as any)?.detail || (parsed as any)?.error || (parsed as any)?.message || '';
      const friendly = formatFriendlyHttpError(status, {
        detail,
        endpoint: '/health',
        contentType,
        responseBody: bodyText,
      });
      const httpCode = classifyHttpStatus(status);
      recordClientNetworkDiagnostic({
        serverRole: 'primary',
        baseUrl: normalizedUrl,
        endpoint: '/health',
        method: 'GET',
        transport: attemptTransport,
        ttfbMs: attemptLatency,
        totalDurationMs: attemptLatency,
        status,
        retryCount: attempt - 1,
        failoverUsed: false,
        errorCategory: httpCode,
        serverState: httpCode === 'SERVER_SLEEPING' ? 'sleeping' : 'awake',
        reachedBackend: true,
        failureSource: friendly.failureSource,
        responseBody: bodyText || undefined,
        contentType,
        userMessage: friendly.message,
      });

      if (status === 401 || status === 403) {
        return {
          ok: false,
          state: 'auth_error',
          normalizedUrl,
          httpStatus: status,
          latencyMs: attemptLatency,
          elapsedMs: totalElapsed,
          attempts: attempt,
          checkedAt: Date.now(),
          message: friendly.message,
        };
      }

      if (httpCode === 'SERVER_SLEEPING') {
        const remainingMs = maxWakeDurationMs - totalElapsed;
        if (remainingMs > 0 && !signal?.aborted) {
          const delayMs = Math.min(
            remainingMs,
            computeBackoffDelayMs(attempt, { baseMs: baseBackoffMs, maxMs: maxBackoffMs })
          );
          options?.onProgress?.({
            state: 'waking',
            attempt,
            elapsedMs: totalElapsed,
            message: `Waking server... (${Math.max(1, Math.round(totalElapsed / 1000))}s elapsed)`,
          });
          try {
            await sleepWithAbort(delayMs, signal);
            continue;
          } catch {
            return {
              ok: false,
              state: 'sleeping',
              normalizedUrl,
              httpStatus: status,
              latencyMs: attemptLatency,
              elapsedMs: Date.now() - startedAt,
              attempts: attempt,
              checkedAt: Date.now(),
              message: 'Connection test cancelled while waking server.',
            };
          }
        }
        return {
          ok: false,
          state: 'sleeping',
          normalizedUrl,
          httpStatus: status,
          latencyMs: attemptLatency,
          elapsedMs: totalElapsed,
          attempts: attempt,
          checkedAt: Date.now(),
          message: `Server is still starting up (HTTP ${status}) after ${Math.round(totalElapsed / 1000)}s.`,
        };
      }

      errStatusMessage = friendly.message;
      return {
        ok: false,
        state: 'http_error',
        normalizedUrl,
        httpStatus: status,
        latencyMs: attemptLatency,
        elapsedMs: totalElapsed,
        attempts: attempt,
        checkedAt: Date.now(),
        message: errStatusMessage,
      };
    }

    // 3. Transport / network errors
    if (errorCode === 'CANCELLED') {
      return {
        ok: false,
        state: 'timeout',
        normalizedUrl,
        latencyMs: attemptLatency,
        elapsedMs: totalElapsed,
        attempts: attempt,
        checkedAt: Date.now(),
        message: 'Connection test cancelled.',
      };
    }
    if (errorCode === 'OFFLINE') {
      const msg = 'No internet connection. Turn on mobile data or Wi-Fi and try again.';
      recordClientNetworkDiagnostic({
        serverRole: 'primary',
        baseUrl: normalizedUrl,
        endpoint: '/health',
        method: 'GET',
        transport: attemptTransport,
        totalDurationMs: attemptLatency,
        status: null,
        retryCount: attempt - 1,
        failoverUsed: false,
        errorCategory: 'OFFLINE',
        serverState: 'unknown',
        reachedBackend: false,
        failureSource: 'network connection',
        userMessage: msg,
      });
      return {
        ok: false,
        state: 'no_internet',
        normalizedUrl,
        latencyMs: attemptLatency,
        elapsedMs: totalElapsed,
        attempts: attempt,
        checkedAt: Date.now(),
        message: msg,
      };
    }
    if (errorCode === 'DNS_FAILURE') {
      const msg = 'Could not find this server address (DNS failure). Check the URL spelling.';
      recordClientNetworkDiagnostic({
        serverRole: 'primary',
        baseUrl: normalizedUrl,
        endpoint: '/health',
        method: 'GET',
        transport: attemptTransport,
        totalDurationMs: attemptLatency,
        status: null,
        retryCount: attempt - 1,
        failoverUsed: false,
        errorCategory: 'DNS_FAILURE',
        serverState: 'unknown',
        reachedBackend: false,
        failureSource: 'network connection',
        userMessage: msg,
      });
      return {
        ok: false,
        state: 'dns_failure',
        normalizedUrl,
        latencyMs: attemptLatency,
        elapsedMs: totalElapsed,
        attempts: attempt,
        checkedAt: Date.now(),
        message: msg,
      };
    }
    if (errorCode === 'SSL_ERROR') {
      const msg = 'Secure HTTPS connection failed (TLS/SSL error).';
      recordClientNetworkDiagnostic({
        serverRole: 'primary',
        baseUrl: normalizedUrl,
        endpoint: '/health',
        method: 'GET',
        transport: attemptTransport,
        totalDurationMs: attemptLatency,
        status: null,
        retryCount: attempt - 1,
        failoverUsed: false,
        errorCategory: 'SSL_ERROR',
        serverState: 'unknown',
        reachedBackend: false,
        failureSource: 'network connection',
        userMessage: msg,
      });
      return {
        ok: false,
        state: 'http_error',
        normalizedUrl,
        latencyMs: attemptLatency,
        elapsedMs: totalElapsed,
        attempts: attempt,
        checkedAt: Date.now(),
        message: msg,
      };
    }

    const transportErrorMsg =
      errorCode === 'CONNECT_TIMEOUT'
        ? `Connection timed out after ${Math.round(totalElapsed / 1000)}s. Server may be asleep or unreachable.`
        : errorCode === 'READ_TIMEOUT'
        ? `Server took too long to respond (read timeout after ${Math.round(totalElapsed / 1000)}s).`
        : 'Could not reach the backend server. Please check the URL and your mobile data.';

    recordClientNetworkDiagnostic({
      serverRole: 'primary',
      baseUrl: normalizedUrl,
      endpoint: '/health',
      method: 'GET',
      transport: attemptTransport,
      totalDurationMs: attemptLatency,
      status: null,
      retryCount: attempt - 1,
      failoverUsed: false,
      errorCategory: errorCode || 'CONNECTION_RESET',
      serverState: shouldWakeCode(errorCode || 'CONNECTION_RESET') ? 'sleeping' : 'unknown',
      reachedBackend: false,
      failureSource: errorCode === 'READ_TIMEOUT' ? 'OmniDrop backend' : 'network connection',
      userMessage: transportErrorMsg,
    });

    // Timeout or connection reset on Render free tier may indicate a sleeping server
    const canWakeRetry =
      errorCode === 'CONNECT_TIMEOUT' ||
      errorCode === 'READ_TIMEOUT' ||
      errorCode === 'CONNECTION_RESET';
    const remainingMs = maxWakeDurationMs - totalElapsed;
    if (canWakeRetry && remainingMs > 0 && !signal?.aborted) {
      const delayMs = Math.min(
        remainingMs,
        computeBackoffDelayMs(attempt, { baseMs: baseBackoffMs, maxMs: maxBackoffMs })
      );
      options?.onProgress?.({
        state: 'waking',
        attempt,
        elapsedMs: totalElapsed,
        message: `Waking server... (${Math.max(1, Math.round(totalElapsed / 1000))}s elapsed)`,
      });
      try {
        await sleepWithAbort(delayMs, signal);
        continue;
      } catch {
        return {
          ok: false,
          state: 'timeout',
          normalizedUrl,
          latencyMs: attemptLatency,
          elapsedMs: Date.now() - startedAt,
          attempts: attempt,
          checkedAt: Date.now(),
          message: 'Connection test cancelled.',
        };
      }
    }

    return {
      ok: false,
      state: 'timeout',
      normalizedUrl,
      latencyMs: attemptLatency,
      elapsedMs: totalElapsed,
      attempts: attempt,
      checkedAt: Date.now(),
      message: transportErrorMsg,
    };
  }
}

async function probeNativeRoleHealth(
  role: 'primary' | 'backup',
  nativeFn: NativeDevRequestFn
): Promise<ServerHealthProbe> {
  const res = await nativeFn({
    endpoint: '/health',
    method: 'GET',
    targetRole: role,
    allowFailover: false,
    timeoutMs: 15000,
  });
  if (res.missingConfig) {
    return { configured: false, ok: false, latencyMs: 0, error: 'Not configured' };
  }
  if (!res.ok || res.status === null) {
    return {
      configured: true,
      ok: false,
      latencyMs: res.elapsedMs,
      error: res.isOffline ? 'No internet' : res.isDnsFailure ? 'DNS lookup failed' : res.isTimeout ? 'Timeout' : 'Offline',
    };
  }
  if (res.status >= 200 && res.status < 300) {
    const { parsed } = parseJsonBodySafely(res.body || '');
    const gatewayMeta = extractGatewayClusterMeta(parsed);
    let adminKeyConfigured: boolean | undefined;
    let gatewayAdminMounted: boolean | undefined;
    if (parsed && typeof parsed === 'object') {
      const root = parsed as Record<string, any>;
      if (typeof root.devAuth?.adminKeyConfigured === 'boolean') {
        adminKeyConfigured = root.devAuth.adminKeyConfigured;
        if (gatewayMeta) {
          gatewayMeta.adminKeyConfigured = adminKeyConfigured;
        }
      }
      gatewayAdminMounted =
        typeof root.routes?.gatewayAdmin === 'boolean' ? root.routes.gatewayAdmin : false;
      if (gatewayMeta) {
        gatewayMeta.gatewayAdminMounted = gatewayAdminMounted;
      }
    }
    return {
      configured: true,
      ok: true,
      latencyMs: res.elapsedMs,
      adminKeyConfigured,
      gatewayAdminMounted,
      gateway: gatewayMeta,
    };
  }
  return { configured: true, ok: false, latencyMs: res.elapsedMs, error: `HTTP ${res.status}` };
}

export async function testBothServers(
  settings: AppSettings,
  options?: { nativeDevRequestFn?: NativeDevRequestFn }
): Promise<{
  primary: ServerHealthProbe;
  backup: ServerHealthProbe;
  activeServer: 'primary' | 'backup';
}> {
  const isNative = Capacitor.isNativePlatform();
  const useNativeBridge = Boolean(options?.nativeDevRequestFn) || isNative;
  const nativeFn: NativeDevRequestFn =
    options?.nativeDevRequestFn ?? ((opts) => VideoDownloader.nativeDevRequest(opts));

  const primaryUrl = getEffectivePrimaryUrl(settings);
  const primaryKey = (settings.apiKey || '').trim();

  const primary: ServerHealthProbe =
    useNativeBridge && !primaryKey
      ? (primaryUrl || options?.nativeDevRequestFn
          ? await probeNativeRoleHealth('primary', nativeFn)
          : { configured: false, ok: false, latencyMs: 0, error: 'Not configured' })
      : primaryUrl || !isNative
      ? await probeEndpointHealth(primaryUrl, primaryKey, 'primary')
      : { configured: false, ok: false, latencyMs: 0, error: 'Not configured' };

  const backup: ServerHealthProbe = { configured: false, ok: false, latencyMs: 0, error: 'Disabled (single backend mode)' };
  setStickyActiveServer('primary');
  return { primary, backup, activeServer: 'primary' };
}

export interface WakeUpServerOptions {
  maxAttempts?: number;
  maxDurationMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  onStatus?: (status: WakeUpStatus) => void;
  healthCheckFn?: (settings: AppSettings) => Promise<ServerHealthCheckResult>;
}

export async function wakeUpServerUntilReady(
  settings: AppSettings,
  onAttempt?: (count: number) => void,
  options?: WakeUpServerOptions
): Promise<boolean> {
  const isNative = Capacitor.isNativePlatform();
  if (isNative && !getEffectivePrimaryUrl(settings)) {
    options?.onStatus?.({
      phase: 'failed',
      attempt: 0,
      maxAttempts: 0,
      elapsedMs: 0,
      message: 'Backend server URL is not configured yet.',
      errorCode: 'CONFIG_MISSING',
    });
    return false;
  }

  const maxAttempts = options?.maxAttempts ?? 24;
  const maxDurationMs = options?.maxDurationMs ?? 120_000;
  const baseDelayMs = options?.baseDelayMs ?? 1500;
  const maxDelayMs = options?.maxDelayMs ?? 8000;
  const signal = options?.signal;
  const healthFn = options?.healthCheckFn ?? ((s) => checkServerHealth(s));
  const startedAt = Date.now();
  let attempts = 0;

  while (attempts < maxAttempts) {
    if (signal?.aborted) {
      options?.onStatus?.({
        phase: 'cancelled',
        attempt: attempts,
        maxAttempts,
        elapsedMs: Date.now() - startedAt,
        message: formatWakeStatusMessage('cancelled'),
        errorCode: 'CANCELLED',
      });
      return false;
    }

    const elapsedMs = Date.now() - startedAt;
    if (attempts > 0 && elapsedMs >= maxDurationMs) {
      break;
    }

    attempts++;
    onAttempt?.(attempts);

    const phase: WakePhase =
      attempts === 1 ? 'connecting' : attempts <= 3 ? 'waking' : 'waiting';
    options?.onStatus?.({
      phase,
      attempt: attempts,
      maxAttempts,
      elapsedMs: Date.now() - startedAt,
      message: formatWakeStatusMessage(phase, attempts, maxAttempts),
    });

    const health = await healthFn(settings);

    if (signal?.aborted) {
      options?.onStatus?.({
        phase: 'cancelled',
        attempt: attempts,
        maxAttempts,
        elapsedMs: Date.now() - startedAt,
        message: formatWakeStatusMessage('cancelled'),
        errorCode: 'CANCELLED',
      });
      return false;
    }

    if (health.ok) {
      options?.onStatus?.({
        phase: 'established',
        attempt: attempts,
        maxAttempts,
        elapsedMs: Date.now() - startedAt,
        message: formatWakeStatusMessage('established'),
        serverRole: health.serverRole,
      });
      return true;
    }

    // Stop immediately if the device explicitly has no internet connection
    if (health.errorCode === 'OFFLINE') {
      options?.onStatus?.({
        phase: 'failed',
        attempt: attempts,
        maxAttempts,
        elapsedMs: Date.now() - startedAt,
        message: 'No internet connection.',
        serverRole: health.serverRole,
        errorCode: 'OFFLINE',
      });
      return false;
    }

    const remainingMs = maxDurationMs - (Date.now() - startedAt);
    if (attempts >= maxAttempts || remainingMs <= 0) {
      break;
    }

    const delayMs = Math.min(
      remainingMs,
      computeBackoffDelayMs(attempts, { baseMs: baseDelayMs, maxMs: maxDelayMs })
    );
    const nextPhase: WakePhase =
      health.serverState === 'sleeping' ? 'waking' : 'retrying';
    options?.onStatus?.({
      phase: nextPhase,
      attempt: attempts,
      maxAttempts,
      elapsedMs: Date.now() - startedAt,
      message: formatWakeStatusMessage(nextPhase, attempts + 1, maxAttempts),
      serverRole: health.serverRole,
      errorCode: health.errorCode,
    });

    try {
      await sleepWithAbort(delayMs, signal);
    } catch {
      options?.onStatus?.({
        phase: 'cancelled',
        attempt: attempts,
        maxAttempts,
        elapsedMs: Date.now() - startedAt,
        message: formatWakeStatusMessage('cancelled'),
        errorCode: 'CANCELLED',
      });
      return false;
    }
  }

  options?.onStatus?.({
    phase: 'failed',
    attempt: attempts,
    maxAttempts,
    elapsedMs: Date.now() - startedAt,
    message: formatWakeStatusMessage('failed'),
  });
  return false;
}

export interface FetchVideoInfoOptions {
  timeoutMs?: number;
  connectTimeoutMs?: number;
  maxRetriesPerServer?: number;
  maxDurationMs?: number;
  baseRetryDelayMs?: number;
  maxRetryDelayMs?: number;
  signal?: AbortSignal;
  onStatus?: (message: string) => void;
  nativeApiRequestFn?: typeof VideoDownloader.nativeApiRequest;
}

function parseVideoInfoPayload(data: any, normalized: string): VideoInfo {
  if (data.type === 'photo') {
    return {
      type: 'photo',
      title: data.title || 'TikTok Photos',
      thumbnail: data.thumbnail || '',
      duration: 0,
      uploader: data.uploader || 'Creator',
      qualities: [],
      platform: 'tiktok',
      imageCount: data.imageCount || 0,
      url: normalized,
    };
  }

  let rawPlatform = data.platform || detectPlatform(normalized);
  if (rawPlatform === 'video') rawPlatform = 'other';

  return {
    type: 'video',
    title: data.title || 'Untitled Video',
    thumbnail: data.thumbnail || '',
    duration: data.duration || 0,
    uploader: data.uploader || 'Creator',
    qualities: data.qualities && data.qualities.length > 0 ? data.qualities : ['best', 'audio'],
    platform: rawPlatform,
    id: data.id,
    url: normalized,
    filesize: typeof data.filesize === 'number' ? data.filesize : undefined,
    filesize_approx: typeof data.filesize_approx === 'number' ? data.filesize_approx : undefined,
  };
}

export async function fetchVideoInfo(
  url: string,
  settings: AppSettings,
  options?: FetchVideoInfoOptions
): Promise<VideoInfo> {
  const isNative = Capacitor.isNativePlatform();
  const candidates = buildCandidateServers(settings);

  if (isNative && candidates.length === 0 && !options?.nativeApiRequestFn) {
    throw new OmniDropNetworkError('Download service is not configured on this device.', {
      code: 'CONFIG_MISSING',
      retryable: false,
      shouldWakeServer: false,
      shouldFailover: false,
    });
  }

  const normalized = normalizeUrl(url);
  const timeoutMs = options?.timeoutMs ?? 35000;
  const connectTimeoutMs = options?.connectTimeoutMs ?? 20000;
  const maxRetriesPerServer = options?.maxRetriesPerServer ?? 2;
  const maxDurationMs = options?.maxDurationMs ?? 90_000;
  const baseRetryDelayMs = options?.baseRetryDelayMs ?? 1200;
  const maxRetryDelayMs = options?.maxRetryDelayMs ?? 4500;
  const signal = options?.signal;
  const operationStart = Date.now();
  const transport = getActiveTransportHint();

  // Route through shared Kotlin HTTP layer on Android native
  if (isNative || options?.nativeApiRequestFn) {
    const nativeApiFn =
      options?.nativeApiRequestFn ?? ((opts) => VideoDownloader.nativeApiRequest(opts));
    const nativeRes = await nativeApiFn({
      endpoint: '/info',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: normalized }),
      connectTimeoutMs,
      readTimeoutMs: timeoutMs,
      allowFailover: false,
      targetRole: 'primary',
    });

    if (nativeRes.missingConfig) {
      throw new OmniDropNetworkError('Download service is not configured on this device.', {
        code: 'CONFIG_MISSING',
        retryable: false,
        shouldWakeServer: false,
        shouldFailover: false,
      });
    }

    if (nativeRes.status !== null && nativeRes.status >= 200 && nativeRes.status < 300) {
      const { parsed } = parseJsonBodySafely(nativeRes.body || '{}');
      if (parsed && typeof parsed === 'object') {
        setStickyActiveServer(nativeRes.serverRole);
        recordClientNetworkDiagnostic({
          serverRole: nativeRes.serverRole,
          baseUrl: nativeRes.baseUrl || getEffectivePrimaryUrl(settings),
          endpoint: '/info',
          method: 'POST',
          transport: nativeRes.transport || transport,
          connectDurationMs: nativeRes.connectDurationMs,
          ttfbMs: nativeRes.ttfbMs,
          totalDurationMs: nativeRes.elapsedMs,
          status: nativeRes.status,
          retryCount: 0,
          failoverUsed: Boolean(nativeRes.failoverUsed),
          errorCategory: 'ok',
          serverState: 'awake',
          reachedBackend: true,
        });
        return parseVideoInfoPayload(parsed, normalized);
      }
    }

    if (nativeRes.status !== null && nativeRes.status > 0) {
      const code = classifyHttpStatus(nativeRes.status);
      const { parsed } = parseJsonBodySafely(nativeRes.body || '');
      const detail = (parsed as any)?.detail || (parsed as any)?.error || (parsed as any)?.message || '';
      const friendly = formatFriendlyHttpError(nativeRes.status, {
        detail,
        endpoint: '/info',
        contentType: nativeRes.contentType,
        responseBody: nativeRes.body || nativeRes.friendlyError || '',
      });
      const serverState: 'sleeping' | 'awake' = code === 'SERVER_SLEEPING' ? 'sleeping' : 'awake';
      recordClientNetworkDiagnostic({
        serverRole: nativeRes.serverRole,
        baseUrl: nativeRes.baseUrl || getEffectivePrimaryUrl(settings),
        endpoint: '/info',
        method: 'POST',
        transport: nativeRes.transport || transport,
        connectDurationMs: nativeRes.connectDurationMs,
        ttfbMs: nativeRes.ttfbMs,
        totalDurationMs: nativeRes.elapsedMs,
        status: nativeRes.status,
        retryCount: 0,
        failoverUsed: Boolean(nativeRes.failoverUsed),
        errorCategory: code,
        serverState,
        reachedBackend: true,
        failureSource: friendly.failureSource,
        responseBody: nativeRes.body || nativeRes.friendlyError || undefined,
        contentType: nativeRes.contentType,
        userMessage: friendly.message,
      });
      throw new OmniDropNetworkError(friendly.message, {
        code,
        status: nativeRes.status,
        serverRole: nativeRes.serverRole,
        endpoint: '/info',
        transport: nativeRes.transport || transport,
        connectDurationMs: nativeRes.connectDurationMs,
        ttfbMs: nativeRes.ttfbMs,
        totalDurationMs: nativeRes.elapsedMs,
        failoverUsed: Boolean(nativeRes.failoverUsed),
        serverState,
      });
    }

    const code: NetworkErrorCode = nativeRes.isOffline
      ? 'OFFLINE'
      : nativeRes.isDnsFailure
      ? 'DNS_FAILURE'
      : nativeRes.errorCategory && nativeRes.errorCategory !== 'UNKNOWN'
      ? (nativeRes.errorCategory as NetworkErrorCode)
      : nativeRes.isConnectTimeout
      ? 'CONNECT_TIMEOUT'
      : nativeRes.isTimeout
      ? 'READ_TIMEOUT'
      : 'CONNECTION_RESET';

    const message =
      code === 'OFFLINE'
        ? 'No internet connection.'
        : code === 'DNS_FAILURE'
        ? 'Could not resolve server address (DNS failure).'
        : code === 'CONNECT_TIMEOUT'
        ? 'Connection to server timed out.'
        : code === 'READ_TIMEOUT'
        ? 'Server took too long to inspect the video link.'
        : nativeRes.friendlyError || 'Could not reach the server.';

    recordClientNetworkDiagnostic({
      serverRole: nativeRes.serverRole,
      baseUrl: nativeRes.baseUrl || getEffectivePrimaryUrl(settings),
      endpoint: '/info',
      method: 'POST',
      transport: nativeRes.transport || transport,
      connectDurationMs: nativeRes.connectDurationMs,
      ttfbMs: nativeRes.ttfbMs,
      totalDurationMs: nativeRes.elapsedMs,
      status: null,
      retryCount: 0,
      failoverUsed: Boolean(nativeRes.failoverUsed),
      errorCategory: code,
      serverState: shouldWakeCode(code) ? 'sleeping' : 'unknown',
      reachedBackend: false,
      failureSource: code === 'READ_TIMEOUT' ? 'OmniDrop backend' : 'network connection',
      responseBody: nativeRes.body || undefined,
      userMessage: message,
    });

    throw new OmniDropNetworkError(message, {
      code,
      serverRole: nativeRes.serverRole,
      endpoint: '/info',
      transport: nativeRes.transport || transport,
      connectDurationMs: nativeRes.connectDurationMs,
      ttfbMs: nativeRes.ttfbMs,
      totalDurationMs: nativeRes.elapsedMs,
      failoverUsed: Boolean(nativeRes.failoverUsed),
      serverState: shouldWakeCode(code) ? 'sleeping' : 'unknown',
    });
  }

  const targetsToTry =
    candidates.length > 0
      ? candidates
      : [{ role: 'primary' as const, baseUrl: '', apiKey: (settings.apiKey || '').trim() }];

  let lastError: OmniDropNetworkError | null = null;

  for (let i = 0; i < targetsToTry.length; i++) {
    const candidate = targetsToTry[i];
    const hasNextServer = i < targetsToTry.length - 1;
    const isFailoverAttempt = i > 0;
    const endpointPath = candidate.baseUrl ? '/info' : '/api/info';
    const targetUrl = candidate.baseUrl ? `${candidate.baseUrl}/info` : '/api/info';
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (candidate.apiKey) {
      headers['x-api-key'] = candidate.apiKey;
    }

    const totalAttemptsForServer = 1 + Math.max(0, maxRetriesPerServer);
    for (let attempt = 1; attempt <= totalAttemptsForServer; attempt++) {
      if (signal?.aborted) {
        throw new OmniDropNetworkError('Cancelled.', {
          code: 'CANCELLED',
          retryable: false,
          shouldWakeServer: false,
          shouldFailover: false,
          serverRole: candidate.role,
          endpoint: endpointPath,
        });
      }

      if (attempt > 1) {
        options?.onStatus?.(formatWakeStatusMessage('retrying', attempt, totalAttemptsForServer));
      }

      const attemptStart = Date.now();
      const controller = new AbortController();
      let timedOut = false;
      let externalAborted = false;

      const onExternalAbort = () => {
        externalAborted = true;
        controller.abort();
      };
      signal?.addEventListener('abort', onExternalAbort, { once: true });
      const timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);

      try {
        const res = await fetch(targetUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({ url: normalized }),
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
        signal?.removeEventListener('abort', onExternalAbort);
        const elapsedMs = Date.now() - attemptStart;

        if (!res.ok) {
          const contentType = res.headers?.get?.('content-type') || null;
          let rawErrText = '';
          try {
            rawErrText = await res.text();
          } catch {}
          const { parsed } = parseJsonBodySafely(rawErrText);
          const detail = (parsed as any)?.detail || (parsed as any)?.error || (parsed as any)?.message || '';
          const friendly = formatFriendlyHttpError(res.status, {
            detail,
            endpoint: endpointPath,
            contentType,
            responseBody: rawErrText,
          });

          const code = classifyHttpStatus(res.status);
          const serverState: 'sleeping' | 'awake' = code === 'SERVER_SLEEPING' ? 'sleeping' : 'awake';
          recordClientNetworkDiagnostic({
            serverRole: candidate.role,
            baseUrl: candidate.baseUrl,
            endpoint: endpointPath,
            method: 'POST',
            transport,
            ttfbMs: elapsedMs,
            totalDurationMs: elapsedMs,
            status: res.status,
            retryCount: attempt - 1,
            failoverUsed: isFailoverAttempt,
            errorCategory: code,
            serverState,
            reachedBackend: true,
            failureSource: friendly.failureSource,
            responseBody: rawErrText || undefined,
            contentType,
            userMessage: friendly.message,
          });

          const netErr = new OmniDropNetworkError(friendly.message, {
            code,
            status: res.status,
            serverRole: candidate.role,
            endpoint: endpointPath,
            transport,
            ttfbMs: elapsedMs,
            totalDurationMs: elapsedMs,
            retryCount: attempt - 1,
            failoverUsed: isFailoverAttempt,
            serverState,
          });
          lastError = netErr;

          // Never retry 4xx client errors
          if (code === 'HTTP_CLIENT_ERROR') {
            throw netErr;
          }

          const remainingMs = maxDurationMs - (Date.now() - operationStart);
          if (attempt < totalAttemptsForServer && remainingMs > 0) {
            const delayMs = Math.min(
              remainingMs,
              computeBackoffDelayMs(attempt, { baseMs: baseRetryDelayMs, maxMs: maxRetryDelayMs })
            );
            options?.onStatus?.(formatWakeStatusMessage('waking', attempt, totalAttemptsForServer));
            await sleepWithAbort(delayMs, signal);
            continue;
          }

          throw netErr;
        }

        const data = await res.json();
        const totalElapsed = Date.now() - attemptStart;
        setStickyActiveServer(candidate.role);
        recordClientNetworkDiagnostic({
          serverRole: candidate.role,
          baseUrl: candidate.baseUrl,
          endpoint: endpointPath,
          method: 'POST',
          transport,
          ttfbMs: elapsedMs,
          totalDurationMs: totalElapsed,
          status: res.status,
          retryCount: attempt - 1,
          failoverUsed: isFailoverAttempt,
          errorCategory: 'ok',
          serverState: 'awake',
          reachedBackend: true,
        });
        return parseVideoInfoPayload(data, normalized);
      } catch (err: any) {
        clearTimeout(timeoutId);
        signal?.removeEventListener('abort', onExternalAbort);

        if (err instanceof OmniDropNetworkError) {
          throw err;
        }

        const elapsedMs = Date.now() - attemptStart;
        const code = classifyRawError(err, {
          wasExternalAbort: externalAborted || Boolean(signal?.aborted),
          wasTimeout: timedOut,
          phase: 'read',
          isOffline: isBrowserOffline(),
        });
        const serverState: 'sleeping' | 'unknown' = shouldWakeCode(code) ? 'sleeping' : 'unknown';

        const msg =
          code === 'CANCELLED'
            ? 'Cancelled.'
            : code === 'OFFLINE'
            ? 'No internet connection.'
            : code === 'DNS_FAILURE'
            ? 'Could not resolve server address (DNS failure).'
            : code === 'CONNECT_TIMEOUT'
            ? 'Connection to server timed out.'
            : code === 'READ_TIMEOUT'
            ? 'Server took too long to inspect the video link.'
            : code === 'SSL_ERROR'
            ? 'Secure connection failed (TLS/SSL).'
            : err?.message || 'Connection error while inspecting link.';

        recordClientNetworkDiagnostic({
          serverRole: candidate.role,
          baseUrl: candidate.baseUrl,
          endpoint: endpointPath,
          method: 'POST',
          transport,
          totalDurationMs: elapsedMs,
          status: null,
          retryCount: attempt - 1,
          failoverUsed: isFailoverAttempt,
          errorCategory: code,
          serverState,
          reachedBackend: false,
          failureSource: code === 'READ_TIMEOUT' ? 'OmniDrop backend' : 'network connection',
          userMessage: msg,
        });

        const netErr = new OmniDropNetworkError(msg, {
          code,
          serverRole: candidate.role,
          endpoint: endpointPath,
          transport,
          totalDurationMs: elapsedMs,
          retryCount: attempt - 1,
          failoverUsed: isFailoverAttempt,
          serverState,
          cause: err,
        });
        lastError = netErr;

        if (code === 'CANCELLED' || code === 'OFFLINE' || code === 'SSL_ERROR') {
          throw netErr;
        }

        const remainingMs = maxDurationMs - (Date.now() - operationStart);
        if (isRetryableCode(code) && attempt < totalAttemptsForServer && remainingMs > 0) {
          const delayMs = Math.min(
            remainingMs,
            computeBackoffDelayMs(attempt, { baseMs: baseRetryDelayMs, maxMs: maxRetryDelayMs })
          );
          await sleepWithAbort(delayMs, signal);
          continue;
        }

        throw netErr;
      }
    }
  }

  throw lastError || new OmniDropNetworkError('Failed to extract video details.', { code: 'UNKNOWN' });
}

export function resolveEffectiveQuality(
  requestedQuality: string,
  dataSaver: boolean | undefined,
  isMobileData: boolean
): { effectiveQuality: string; cappedByDataSaver: boolean } {
  const q = (requestedQuality || 'best').toLowerCase();
  if (dataSaver && isMobileData && (q === 'best' || q === '1080p')) {
    return { effectiveQuality: '720p', cappedByDataSaver: true };
  }
  return { effectiveQuality: q, cappedByDataSaver: false };
}

export function formatDownloadFileName(
  title: string,
  platform: string,
  ext: string,
  style: AppSettings['fileNameStyle'] = 'title_platform'
): string {
  const cleanTitle =
    (title || 'video')
      .replace(/[\\/:*?"<>|\r\n]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 75) || 'OmniDrop';
  const platClean =
    !platform || platform === 'other' || platform === 'video'
      ? 'Other'
      : platform.charAt(0).toUpperCase() + platform.slice(1);
  const dateStr = new Date().toISOString().slice(0, 10);

  if (style === 'platform_title_date') {
    return `${platClean} - ${cleanTitle} - ${dateStr}${ext}`;
  }
  if (style === 'title_only') {
    return `${cleanTitle}${ext}`;
  }
  return `${cleanTitle} [${platClean}]${ext}`;
}

export interface LastDownloadAttribution {
  workerId?: WorkerId;
  workerName?: string;
  gatewayId?: string;
  requestId?: string;
  durationMs?: number;
}
let lastDownloadAttribution: LastDownloadAttribution | null = null;
export function getLastDownloadAttribution(): LastDownloadAttribution | null {
  return lastDownloadAttribution;
}

export interface DownloadVideoFileOptions {
  cachedVideoInfo?: VideoInfo | null;
  signal?: AbortSignal;
  maxAttempts?: number;
  maxDurationMs?: number;
  requestTimeoutMs?: number;
  baseRetryDelayMs?: number;
  maxRetryDelayMs?: number;
  stallThresholdMs?: number;
}

export async function downloadVideoFile(
  url: string,
  quality: string,
  title: string,
  settings: AppSettings,
  onProgress?: (percent: number, statusText: string, speedMb?: number) => void,
  options?: DownloadVideoFileOptions
): Promise<string> {
  const isNative = Capacitor.isNativePlatform();
  const normalized = normalizeUrl(url);
  const signal = options?.signal;
  const cachedInfo = options?.cachedVideoInfo ?? null;
  const transport = getActiveTransportHint();

  // 1. Native Capacitor platform: Stream straight to storage via MediaStore Kotlin plugin (single direct backend)
  if (isNative) {
    const primaryUrl = getEffectivePrimaryUrl(settings);
    if (!primaryUrl) {
      throw new OmniDropNetworkError('Backend server URL is not configured. Open Settings > Backend Server.', {
        code: 'CONFIG_MISSING',
        retryable: false,
        shouldWakeServer: false,
        shouldFailover: false,
      });
    }

    let progressHandle: any = null;
    const onAbort = () => {
      VideoDownloader.cancelDownload({ url: normalized }).catch(() => {});
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      if (signal?.aborted) {
        throw new OmniDropNetworkError('Download cancelled.', {
          code: 'CANCELLED',
          retryable: false,
          shouldWakeServer: false,
          shouldFailover: false,
        });
      }

      if (onProgress) {
        progressHandle = await VideoDownloader.addListener('onDownloadProgress', (data) => {
          onProgress(data.percent, data.statusText, data.speedMb);
        });
      }

      const res = await VideoDownloader.downloadAndSave({
        url: normalized,
        quality,
        title,
        gatewayUrl: '',
        backendUrl: primaryUrl,
        apiKey: (settings.apiKey || '').trim(),
        backupBackendUrl: '',
        backupApiKey: '',
        autoSwitchToBackup: false,
        skipInfoPrefetch: Boolean(cachedInfo),
        cachedPlatform: cachedInfo?.platform || '',
        cachedUploader: cachedInfo?.uploader || '',
        cachedThumbnail: cachedInfo?.thumbnail || '',
        cachedQualities: cachedInfo?.qualities || [],
        cachedDuration: cachedInfo?.duration || 0,
      });

      recordClientNetworkDiagnostic({
        serverRole: 'primary',
        baseUrl: primaryUrl,
        endpoint: '/download',
        method: 'POST',
        transport,
        totalDurationMs: res?.durationMs ?? 0,
        status: 200,
        retryCount: 0,
        failoverUsed: false,
        errorCategory: 'ok',
        serverState: 'awake',
      });

      if (onProgress) onProgress(100, 'Saved to phone gallery!', 0);
      return res.fileName;
    } catch (err: any) {
      if (signal?.aborted) {
        throw new OmniDropNetworkError('Download cancelled.', {
          code: 'CANCELLED',
          retryable: false,
          shouldWakeServer: false,
          shouldFailover: false,
        });
      }
      if (err instanceof OmniDropNetworkError) {
        throw err;
      }
      const rawMsg = String(err?.message || 'Download failed.');
      const statusMatch = rawMsg.match(/\bHTTP\s+(\d{3})\b|\breturned\s+(\d{3})\b/i);
      const parsedStatus = statusMatch ? Number(statusMatch[1] || statusMatch[2]) : null;
      const code = parsedStatus
        ? classifyHttpStatus(parsedStatus)
        : classifyRawError(err, { isOffline: isBrowserOffline() });
      const friendly =
        parsedStatus !== null
          ? formatFriendlyHttpError(parsedStatus, {
              detail: rawMsg,
              endpoint: '/download',
              responseBody: rawMsg,
            })
          : null;
      const userMsg = friendly?.message || rawMsg;
      recordClientNetworkDiagnostic({
        serverRole: 'primary',
        baseUrl: primaryUrl,
        endpoint: '/download',
        method: 'POST',
        transport,
        totalDurationMs: 0,
        status: parsedStatus,
        retryCount: 0,
        failoverUsed: false,
        errorCategory: code,
        serverState: shouldWakeCode(code) ? 'sleeping' : parsedStatus ? 'awake' : 'unknown',
        reachedBackend: parsedStatus !== null && parsedStatus > 0,
        failureSource: friendly?.failureSource,
        responseBody: rawMsg || undefined,
        userMessage: userMsg,
      });
      throw new OmniDropNetworkError(userMsg, {
        code,
        status: parsedStatus,
        endpoint: '/download',
        transport,
        serverState: shouldWakeCode(code) ? 'sleeping' : 'unknown',
        cause: err,
      });
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (progressHandle && typeof progressHandle.remove === 'function') {
        progressHandle.remove();
      }
    }
  }

  // 2. Web / PWA platform: Failover + jittered wake-up retries + stream-safe download
  const candidates = buildCandidateServers(settings);
  const targetsToTry =
    candidates.length > 0
      ? candidates
      : [{ role: 'primary' as const, baseUrl: '', apiKey: (settings.apiKey || '').trim() }];

  let lastError: OmniDropNetworkError | null = null;
  const maxAttempts = options?.maxAttempts ?? 6;
  const maxDurationMs = options?.maxDurationMs ?? 300_000;
  const requestTimeoutMs = options?.requestTimeoutMs ?? 180_000;
  const baseRetryDelayMs = options?.baseRetryDelayMs ?? 1800;
  const maxRetryDelayMs = options?.maxRetryDelayMs ?? 9000;
  const stallThresholdMs = options?.stallThresholdMs ?? 4000;
  const operationStart = Date.now();

  const jobIdempotencyKey =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `od-${crypto.randomUUID()}`
      : `od-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  for (let sIdx = 0; sIdx < targetsToTry.length; sIdx++) {
    const candidate = targetsToTry[sIdx];
    const hasNextServer = sIdx < targetsToTry.length - 1;
    const isFailoverAttempt = sIdx > 0;
    const endpointPath = candidate.baseUrl ? '/download' : '/api/download';
    const targetUrl = candidate.baseUrl ? `${candidate.baseUrl}/download` : '/api/download';
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-idempotency-key': jobIdempotencyKey,
    };
    if (candidate.apiKey) {
      headers['x-api-key'] = candidate.apiKey;
    }

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (signal?.aborted) {
        throw new OmniDropNetworkError('Download cancelled.', {
          code: 'CANCELLED',
          retryable: false,
          shouldWakeServer: false,
          shouldFailover: false,
          serverRole: candidate.role,
          endpoint: endpointPath,
        });
      }

      if (onProgress) {
        onProgress(
          15,
          attempt === 1
            ? 'Connecting to server.'
            : `Server is waking up. (${attempt}/${maxAttempts})`
        );
      }

      const attemptStart = Date.now();
      const controller = new AbortController();
      let timedOut = false;
      let externalAborted = false;
      let streamStarted = false;

      const onExternalAbort = () => {
        externalAborted = true;
        controller.abort();
      };
      signal?.addEventListener('abort', onExternalAbort, { once: true });
      const timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, requestTimeoutMs);

      try {
        const res = await fetch(targetUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({ url: normalized, quality }),
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
        const headerElapsedMs = Date.now() - attemptStart;

        if (!res.ok) {
          signal?.removeEventListener('abort', onExternalAbort);
          const contentType = res.headers?.get?.('content-type') || null;
          let rawErrText = '';
          try {
            rawErrText = await res.text();
          } catch {}
          const { parsed } = parseJsonBodySafely(rawErrText);
          const detail = (parsed as any)?.detail || (parsed as any)?.error || (parsed as any)?.message || '';
          const friendly = formatFriendlyHttpError(res.status, {
            detail,
            endpoint: endpointPath,
            contentType,
            responseBody: rawErrText,
          });

          const code = classifyHttpStatus(res.status);
          const serverState: 'sleeping' | 'awake' = code === 'SERVER_SLEEPING' ? 'sleeping' : 'awake';
          recordClientNetworkDiagnostic({
            serverRole: candidate.role,
            baseUrl: candidate.baseUrl,
            endpoint: endpointPath,
            method: 'POST',
            transport,
            ttfbMs: headerElapsedMs,
            totalDurationMs: headerElapsedMs,
            status: res.status,
            retryCount: attempt - 1,
            failoverUsed: isFailoverAttempt,
            errorCategory: code,
            serverState,
            reachedBackend: true,
            failureSource: friendly.failureSource,
            responseBody: rawErrText || undefined,
            contentType,
            userMessage: friendly.message,
          });

          if (code === 'SERVER_SLEEPING') {
            lastError = new OmniDropNetworkError(friendly.message, {
              code,
              status: res.status,
              serverRole: candidate.role,
              endpoint: endpointPath,
              transport,
              ttfbMs: headerElapsedMs,
              totalDurationMs: headerElapsedMs,
              retryCount: attempt - 1,
              failoverUsed: isFailoverAttempt,
              serverState: 'sleeping',
            });
            const remainingMs = maxDurationMs - (Date.now() - operationStart);
            if (attempt < maxAttempts && remainingMs > 0) {
              const delayMs = Math.min(
                remainingMs,
                computeBackoffDelayMs(attempt, { baseMs: baseRetryDelayMs, maxMs: maxRetryDelayMs })
              );
              if (onProgress) {
                onProgress(
                  18,
                  `Server is waking up. (${attempt + 1}/${maxAttempts})`
                );
              }
              await sleepWithAbort(delayMs, signal);
              continue;
            }
            break;
          }

          // 4xx / 500 immediate error (do not retry blindly)
          throw new OmniDropNetworkError(friendly.message, {
            code,
            status: res.status,
            retryable: false,
            shouldWakeServer: false,
            shouldFailover: false,
            serverRole: candidate.role,
            endpoint: endpointPath,
            transport,
            ttfbMs: headerElapsedMs,
            totalDurationMs: headerElapsedMs,
            retryCount: attempt - 1,
            failoverUsed: isFailoverAttempt,
            serverState: 'awake',
          });
        }

        const respWorkerId = (res.headers.get('x-omnidrop-worker') || '') as WorkerId | '';
        const respWorkerName = res.headers.get('x-omnidrop-worker-name') || '';
        const respGateway = res.headers.get('x-omnidrop-gateway') || '';
        const respRequestId = res.headers.get('x-omnidrop-request-id') || jobIdempotencyKey;
        const respDuration = res.headers.get('x-omnidrop-duration-ms');

        lastDownloadAttribution = {
          workerId: respWorkerId || undefined,
          workerName: respWorkerName || undefined,
          gatewayId: respGateway || undefined,
          requestId: respRequestId,
          durationMs: respDuration ? Number(respDuration) : undefined,
        };

        const contentType = res.headers.get('content-type') || '';
        const isZip = contentType.includes('application/zip');
        const contentDisposition = res.headers.get('content-disposition') || '';

        let serverFileName = '';
        const filenameMatch = contentDisposition.match(/filename=["']?([^"';]+)["']?/i);
        if (filenameMatch && filenameMatch[1]) {
          serverFileName = filenameMatch[1].trim();
        }

        if (onProgress) onProgress(50, isZip ? 'Downloading photos archive...' : 'Downloading...', 0);

        const contentLength = res.headers.get('content-length');
        const totalBytes = contentLength ? parseInt(contentLength, 10) : 0;

        let blob: Blob;
        if (res.body && typeof res.body.getReader === 'function') {
          const reader = res.body.getReader();
          let receivedBytes = 0;
          const speedTracker = new MovingWindowSpeedTracker(3000);
          const chunks: Uint8Array[] = [];

          while (true) {
            if (signal?.aborted) {
              try {
                await reader.cancel();
              } catch {}
              throw new OmniDropNetworkError('Download cancelled.', {
                code: 'CANCELLED',
                retryable: false,
                shouldWakeServer: false,
                shouldFailover: false,
                serverRole: candidate.role,
                endpoint: endpointPath,
              });
            }
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.length > 0) {
              streamStarted = true;
              chunks.push(value);
              receivedBytes += value.length;
              const nowMs = Date.now();
              speedTracker.record(receivedBytes, nowMs);
              const currentSpeedMb = speedTracker.getSpeedMbps(nowMs);
              const stalled = speedTracker.isStalled(nowMs, stallThresholdMs);
              const pct =
                totalBytes > 0
                  ? Math.min(95, Math.round(50 + (receivedBytes / totalBytes) * 45))
                  : 75;
              if (onProgress) {
                const mbText = (receivedBytes / (1024 * 1024)).toFixed(1);
                onProgress(
                  pct,
                  stalled ? `Waiting for data... ${mbText} MB` : `Downloading... ${mbText} MB`,
                  stalled ? 0 : currentSpeedMb
                );
              }
            }
          }
          blob = new Blob(chunks as BlobPart[], {
            type: isZip ? 'application/zip' : quality === 'audio' ? 'audio/mpeg' : 'video/mp4',
          });
        } else {
          streamStarted = true;
          blob = await res.blob();
        }

        signal?.removeEventListener('abort', onExternalAbort);

        if (!blob || blob.size <= 0) {
          throw new OmniDropNetworkError('Downloaded file was empty.', {
            code: 'STREAM_INTERRUPTED',
            retryable: false,
            shouldWakeServer: false,
            shouldFailover: false,
            serverRole: candidate.role,
            endpoint: endpointPath,
          });
        }

        recordClientNetworkDiagnostic({
          serverRole: candidate.role,
          baseUrl: candidate.baseUrl,
          endpoint: endpointPath,
          method: 'POST',
          transport,
          ttfbMs: headerElapsedMs,
          totalDurationMs: Date.now() - attemptStart,
          status: res.status,
          retryCount: attempt - 1,
          failoverUsed: isFailoverAttempt,
          errorCategory: 'ok',
          serverState: 'awake',
        });

        if (onProgress) onProgress(98, 'Saving file to device...', 0);

        const ext = quality === 'audio' ? '.mp3' : '.mp4';
        const inferredPlatform = detectPlatform(normalized);
        let fileName: string;
        if (isZip) {
          const sanitizedTitle =
            title.replace(/[^a-zA-Z0-9_\- ]/g, '_').trim().substring(0, 60) || 'TikTok_photos';
          fileName = serverFileName || `${sanitizedTitle} [TikTok photos].zip`;
        } else if (settings.fileNameStyle && settings.fileNameStyle !== 'title_platform') {
          fileName = formatDownloadFileName(title, inferredPlatform, ext, settings.fileNameStyle);
        } else {
          fileName = formatDownloadFileName(title, inferredPlatform, ext, 'title_platform');
        }

        if (typeof document !== 'undefined' && typeof window !== 'undefined' && window.URL?.createObjectURL) {
          const blobUrl = window.URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = blobUrl;
          a.download = fileName;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          setTimeout(() => {
            window.URL.revokeObjectURL(blobUrl);
          }, 60000);
        }

        if (onProgress) onProgress(100, isZip ? 'Photos ZIP saved!' : 'Saved successfully!', 0);
        return fileName;
      } catch (err: any) {
        clearTimeout(timeoutId);
        signal?.removeEventListener('abort', onExternalAbort);

        if (err instanceof OmniDropNetworkError) {
          throw err;
        }

        const elapsedMs = Date.now() - attemptStart;
        const code = classifyRawError(err, {
          wasExternalAbort: externalAborted || Boolean(signal?.aborted),
          wasTimeout: timedOut,
          phase: streamStarted ? 'stream' : 'connect',
          isOffline: isBrowserOffline(),
        });

        const msg =
          code === 'CANCELLED'
            ? 'Download cancelled.'
            : code === 'OFFLINE'
            ? 'No internet connection.'
            : streamStarted || code === 'STREAM_INTERRUPTED'
            ? 'Download was interrupted while transferring. Please retry.'
            : code === 'DNS_FAILURE'
            ? 'Could not resolve server address (DNS failure).'
            : code === 'CONNECT_TIMEOUT'
            ? 'Connection to server timed out.'
            : code === 'READ_TIMEOUT'
            ? 'Server took too long to start download.'
            : code === 'SSL_ERROR'
            ? 'Secure connection failed (TLS/SSL).'
            : err?.message || 'Connection failed';

        recordClientNetworkDiagnostic({
          serverRole: candidate.role,
          baseUrl: candidate.baseUrl,
          endpoint: endpointPath,
          method: 'POST',
          transport,
          totalDurationMs: elapsedMs,
          status: null,
          retryCount: attempt - 1,
          failoverUsed: isFailoverAttempt,
          errorCategory: streamStarted ? 'STREAM_INTERRUPTED' : code,
          serverState: shouldWakeCode(code) ? 'sleeping' : 'unknown',
          reachedBackend: streamStarted,
          failureSource: streamStarted
            ? 'network connection'
            : code === 'READ_TIMEOUT'
            ? 'OmniDrop backend'
            : 'network connection',
          userMessage: msg,
        });

        if (code === 'CANCELLED') {
          throw new OmniDropNetworkError('Download cancelled.', {
            code: 'CANCELLED',
            retryable: false,
            shouldWakeServer: false,
            shouldFailover: false,
            serverRole: candidate.role,
            endpoint: endpointPath,
          });
        }

        if (code === 'OFFLINE') {
          throw new OmniDropNetworkError('No internet connection.', {
            code: 'OFFLINE',
            retryable: false,
            shouldWakeServer: false,
            shouldFailover: false,
            serverRole: candidate.role,
            endpoint: endpointPath,
          });
        }

        // CRITICAL: Never automatically retry a download once stream bytes have started arriving
        if (streamStarted || code === 'STREAM_INTERRUPTED') {
          throw new OmniDropNetworkError(
            'Download was interrupted while transferring. Please retry.',
            {
              code: 'STREAM_INTERRUPTED',
              retryable: false,
              shouldWakeServer: false,
              shouldFailover: false,
              serverRole: candidate.role,
              endpoint: endpointPath,
              totalDurationMs: elapsedMs,
              retryCount: attempt - 1,
              failoverUsed: isFailoverAttempt,
              cause: err,
            }
          );
        }

        lastError = new OmniDropNetworkError(msg, {
          code,
          serverRole: candidate.role,
          endpoint: endpointPath,
          transport,
          totalDurationMs: elapsedMs,
          retryCount: attempt - 1,
          failoverUsed: isFailoverAttempt,
          serverState: shouldWakeCode(code) ? 'sleeping' : 'unknown',
          cause: err,
        });

        if (code === 'SSL_ERROR') {
          throw lastError;
        }

        const remainingMs = maxDurationMs - (Date.now() - operationStart);
        if (isRetryableCode(code) && attempt < maxAttempts && remainingMs > 0) {
          const delayMs = Math.min(
            remainingMs,
            computeBackoffDelayMs(attempt, { baseMs: baseRetryDelayMs, maxMs: maxRetryDelayMs })
          );
          await sleepWithAbort(delayMs, signal);
          continue;
        }

        throw lastError;
      }
    }
  }

  throw lastError || new OmniDropNetworkError('Download failed.', { code: 'UNKNOWN' });
}

export function getSpeedTestHistory(): SpeedTestResult[] {
  try {
    const raw = localStorage.getItem(SPEED_TEST_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(0, 5) : [];
  } catch {
    return [];
  }
}

export function saveSpeedTestHistory(item: SpeedTestResult): SpeedTestResult[] {
  const prev = getSpeedTestHistory();
  const next = [item, ...prev].slice(0, 5);
  try {
    localStorage.setItem(SPEED_TEST_HISTORY_KEY, JSON.stringify(next));
  } catch {}
  return next;
}

export async function performServerSpeedTest(settings: AppSettings): Promise<SpeedTestResult> {
  const activeTarget = getActiveServerTarget(settings);

  if (Capacitor.isNativePlatform()) {
    const nativeRes = await VideoDownloader.runServerSpeedTest({
      url: activeTarget.baseUrl,
      apiKey: activeTarget.apiKey,
      serverRole: activeTarget.role,
    });
    if (nativeRes.supported) {
      saveSpeedTestHistory(nativeRes);
    }
    return nativeRes;
  }

  // Web execution with fetch
  const base = activeTarget.baseUrl;
  const healthUrl = base ? `${base}/health` : '/api/health';
  const speedUrl = base ? `${base}/speedtest?size=2000000` : '/api/speedtest?size=2000000';
  const headers: Record<string, string> = {};
  if (activeTarget.apiKey) {
    headers['x-api-key'] = activeTarget.apiKey;
  }

  const latencies: number[] = [];
  for (let i = 0; i < 5; i++) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000);
    const t0 = performance.now();
    const res = await fetch(healthUrl, {
      method: 'GET',
      headers,
      cache: 'no-store',
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    const dt = Math.max(1, Math.round(performance.now() - t0));
    if (!res.ok) {
      throw new Error(`Health ping ${i + 1}/5 failed (HTTP ${res.status})`);
    }
    latencies.push(dt);
  }

  const minLatencyMs = Math.min(...latencies);
  const maxLatencyMs = Math.max(...latencies);
  const avgLatencyMs = Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length);

  const dlController = new AbortController();
  const dlTimeoutId = setTimeout(() => dlController.abort(), 60000);
  const s0 = performance.now();
  const sRes = await fetch(speedUrl, {
    method: 'GET',
    headers,
    cache: 'no-store',
    signal: dlController.signal,
  });
  clearTimeout(dlTimeoutId);

  if (sRes.status === 404 || sRes.status === 405) {
    return {
      supported: false,
      serverRole: activeTarget.role,
      serverUrl: base || window.location.origin,
      avgLatencyMs,
      minLatencyMs,
      maxLatencyMs,
      mbps: 0,
      bytesDownloaded: 0,
      downloadElapsedMs: 0,
      verdict: avgLatencyMs < 1500 ? 'GOOD' : avgLatencyMs >= 4000 ? 'VERY SLOW' : 'SLOW',
      testedAt: Date.now(),
      error: 'Update your server to use the speed test',
    };
  }

  if (!sRes.ok) {
    throw new Error(`Speed test endpoint failed (HTTP ${sRes.status})`);
  }

  const buf = await sRes.arrayBuffer();
  const elapsedMs = Math.max(1, Math.round(performance.now() - s0));
  const bytesDownloaded = buf.byteLength;
  const mbps = Number(((bytesDownloaded * 8) / ((elapsedMs / 1000) * 1_000_000)).toFixed(2));

  const verdict: SpeedTestResult['verdict'] =
    avgLatencyMs < 1500 && mbps > 2
      ? 'GOOD'
      : avgLatencyMs >= 4000 || mbps < 0.75
      ? 'VERY SLOW'
      : 'SLOW';

  const result: SpeedTestResult = {
    supported: true,
    serverRole: activeTarget.role,
    serverUrl: base || window.location.origin,
    avgLatencyMs,
    minLatencyMs,
    maxLatencyMs,
    mbps,
    bytesDownloaded,
    downloadElapsedMs: elapsedMs,
    verdict,
    testedAt: Date.now(),
  };
  saveSpeedTestHistory(result);
  return result;
}

// =========================================================================
// Enterprise Gateway Control Center Client (Gateway A <-> Gateway B Failover)
// =========================================================================

export class GatewayAdminRequestError extends Error {
  status?: number;
  code?: string;
  isMissingEndpoint: boolean;
  isAuthError: boolean;
  isNetworkError: boolean;

  constructor(
    message: string,
    opts?: {
      status?: number;
      code?: string;
      isMissingEndpoint?: boolean;
      isAuthError?: boolean;
      isNetworkError?: boolean;
    }
  ) {
    super(message);
    this.name = 'GatewayAdminRequestError';
    this.status = opts?.status;
    this.code = opts?.code;
    this.isMissingEndpoint = Boolean(opts?.isMissingEndpoint);
    this.isAuthError = Boolean(opts?.isAuthError);
    this.isNetworkError = Boolean(opts?.isNetworkError);
  }
}

export interface GatewayAdminOverviewResponse {
  summary: GatewaySummaryData;
  servers: GatewayWorkerView[];
  settings: GatewayConfigSettings;
  adminKeyStatus?: GatewayAdminKeyStatus;
  persistence?: { mode?: string; writable?: boolean };
  activeGatewayRole: 'primary' | 'backup';
  activeBaseUrl: string;
}

export interface GatewayAdminClientOptions {
  gatewayAdminKey?: string;
  targetRole?: 'primary' | 'backup';
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  nativeDevRequestFn?: NativeDevRequestFn;
}

export async function executeGatewayAdminRequest(
  endpoint: string,
  init: RequestInit = {},
  settings: AppSettings,
  options: GatewayAdminClientOptions = {}
): Promise<{
  response: globalThis.Response;
  activeGatewayRole: 'primary' | 'backup';
  activeBaseUrl: string;
}> {
  const cleanSub = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  const fullPath = cleanSub.startsWith('/gateway-admin') ? cleanSub : `/gateway-admin${cleanSub}`;
  const method = ((init.method || 'GET').toUpperCase() || 'GET') as 'GET' | 'POST' | 'HEAD';
  const timeoutMs = options.timeoutMs ?? 20000;
  const adminKey = (options.gatewayAdminKey || '').trim();
  const isNative = Capacitor.isNativePlatform();
  const shouldUseNative =
    Boolean(options.nativeDevRequestFn) || (isNative && !options.fetchImpl);

  if (shouldUseNative) {
    const nativeFn: NativeDevRequestFn =
      options.nativeDevRequestFn ?? ((opts) => VideoDownloader.nativeDevRequest(opts));
    const headerObj: Record<string, string> = {};
    if (adminKey) {
      headerObj['x-gateway-admin-key'] = adminKey;
    }
    if (method !== 'GET' && method !== 'HEAD') {
      headerObj['X-Requested-With'] = 'OmniDrop';
      headerObj['Content-Type'] = 'application/json';
    }
    const nativeRes = await nativeFn({
      endpoint: fullPath,
      method,
      headers: headerObj,
      body: typeof init.body === 'string' ? init.body : undefined,
      timeoutMs,
      allowFailover: !options.targetRole,
      targetRole: options.targetRole,
      failoverStatuses: [404, 502, 503, 504],
    });
    if (nativeRes.missingConfig) {
      throw new GatewayAdminRequestError('Gateway endpoint is not configured on this device.', {
        code: 'MISSING_CONFIG',
        isNetworkError: true,
      });
    }
    if (!nativeRes.ok || nativeRes.status === null) {
      throw new GatewayAdminRequestError(
        nativeRes.isTimeout
          ? 'Gateway admin request timed out.'
          : 'Gateway admin endpoint unreachable.',
        {
          code: nativeRes.isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
          isNetworkError: true,
        }
      );
    }
    return {
      response: toWebResponse(nativeRes),
      activeGatewayRole: nativeRes.serverRole,
      activeBaseUrl: nativeRes.baseUrl,
    };
  }

  const fetchFn = options.fetchImpl ?? fetch;
  let candidates = buildCandidateServers(settings, { isNative: false });
  if (options.targetRole) {
    candidates = candidates.filter((c) => c.role === options.targetRole);
  }
  if (candidates.length === 0) {
    candidates = [{ role: 'primary', baseUrl: '', apiKey: (settings.apiKey || '').trim() }];
  }

  let lastError: GatewayAdminRequestError | null = null;
  let lastRes: { res: globalThis.Response; role: 'primary' | 'backup'; baseUrl: string } | null = null;

  for (let i = 0; i < candidates.length; i++) {
    const target = candidates[i];
    const baseClean = target.baseUrl ? target.baseUrl.replace(/\/api\/*$/, '') : '';
    const url = baseClean ? `${baseClean}${fullPath}` : fullPath;
    const headers = new Headers(init.headers || {});
    if (method !== 'GET' && method !== 'HEAD') {
      headers.set('X-Requested-With', 'OmniDrop');
      if (init.body && !headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }
    }
    if (target.apiKey && !headers.has('x-api-key')) {
      headers.set('x-api-key', target.apiKey);
    }
    if (adminKey && !headers.has('x-gateway-admin-key')) {
      headers.set('x-gateway-admin-key', adminKey);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchFn(url, {
        ...init,
        method,
        headers,
        credentials: 'include',
        cache: 'no-store',
        signal: controller.signal,
      });
      if (
        (res.status === 404 || res.status === 502 || res.status === 503 || res.status === 504) &&
        i < candidates.length - 1
      ) {
        lastRes = { res, role: target.role, baseUrl: baseClean };
        continue;
      }
      return {
        response: res,
        activeGatewayRole: target.role,
        activeBaseUrl: baseClean,
      };
    } catch (err: any) {
      lastError = new GatewayAdminRequestError(
        err?.name === 'AbortError' ? 'Gateway admin request timed out.' : 'Gateway unreachable.',
        {
          code: err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR',
          isNetworkError: true,
        }
      );
    } finally {
      clearTimeout(timer);
    }
  }

  if (lastRes) {
    return {
      response: lastRes.res,
      activeGatewayRole: lastRes.role,
      activeBaseUrl: lastRes.baseUrl,
    };
  }
  throw (
    lastError ||
    new GatewayAdminRequestError('Gateway admin endpoints are unreachable.', {
      code: 'NETWORK_ERROR',
      isNetworkError: true,
    })
  );
}

async function parseGatewayJsonOrThrow<T>(res: globalThis.Response): Promise<T> {
  const text = await res.text();
  const { parsed } = parseJsonBodySafely(text);
  const obj = (parsed && typeof parsed === 'object' ? parsed : null) as Record<string, any> | null;
  if (!res.ok) {
    if (res.status === 404) {
      throw new GatewayAdminRequestError(
        'Backend is reachable, but /gateway-admin endpoints returned HTTP 404 (routes missing on the deployed server or needs Gateway redeployment).',
        {
          status: 404,
          code: 'MISSING_GATEWAY_ADMIN_ROUTES',
          isMissingEndpoint: true,
        }
      );
    }
    if (res.status === 401 || res.status === 403) {
      throw new GatewayAdminRequestError(
        String(obj?.error || `Gateway admin authentication required (HTTP ${res.status}).`),
        {
          status: res.status,
          code: typeof obj?.code === 'string' ? obj.code : 'GATEWAY_AUTH_REQUIRED',
          isAuthError: true,
        }
      );
    }
    const errMsg = obj?.error || `Gateway request failed (HTTP ${res.status})`;
    throw new GatewayAdminRequestError(String(errMsg), {
      status: res.status,
      code: typeof obj?.code === 'string' ? obj.code : undefined,
    });
  }
  if (!obj) {
    throw new GatewayAdminRequestError('Gateway returned invalid JSON payload.', {
      status: res.status,
      code: 'INVALID_JSON',
    });
  }
  return obj as T;
}

export async function fetchGatewayAdminOverview(
  settings: AppSettings,
  options: GatewayAdminClientOptions = {}
): Promise<GatewayAdminOverviewResponse> {
  const { response, activeGatewayRole, activeBaseUrl } = await executeGatewayAdminRequest(
    '/overview',
    { method: 'GET' },
    settings,
    options
  );
  const payload = await parseGatewayJsonOrThrow<{
    summary: GatewaySummaryData;
    servers: GatewayWorkerView[];
    settings: GatewayConfigSettings;
    adminKeyStatus?: GatewayAdminKeyStatus;
    persistence?: { mode?: string; writable?: boolean };
  }>(response);
  return {
    ...payload,
    activeGatewayRole,
    activeBaseUrl,
  };
}

export async function triggerGatewayCheckAll(
  settings: AppSettings,
  options: GatewayAdminClientOptions = {}
): Promise<{
  servers: GatewayWorkerView[];
  summary: GatewaySummaryData;
  activeGatewayRole: 'primary' | 'backup';
}> {
  const { response, activeGatewayRole } = await executeGatewayAdminRequest(
    '/servers/check-all',
    { method: 'POST', body: '{}' },
    settings,
    options
  );
  const payload = await parseGatewayJsonOrThrow<{
    servers: GatewayWorkerView[];
    summary: GatewaySummaryData;
  }>(response);
  return { ...payload, activeGatewayRole };
}

export async function triggerGatewayCheckServer(
  settings: AppSettings,
  id: WorkerId,
  options: GatewayAdminClientOptions = {}
): Promise<{
  server: GatewayWorkerView;
  summary: GatewaySummaryData;
  activeGatewayRole: 'primary' | 'backup';
}> {
  const { response, activeGatewayRole } = await executeGatewayAdminRequest(
    `/servers/${encodeURIComponent(id)}/check`,
    { method: 'POST', body: '{}' },
    settings,
    options
  );
  const payload = await parseGatewayJsonOrThrow<{
    server: GatewayWorkerView;
    summary: GatewaySummaryData;
  }>(response);
  return { ...payload, activeGatewayRole };
}

export async function saveGatewayWorkerConfig(
  settings: AppSettings,
  id: WorkerId,
  payloadBody: {
    name?: string;
    url?: string;
    apiKey?: string;
    clearApiKey?: boolean;
    enabled?: boolean;
    priority?: number;
    maxConcurrentRequests?: number;
    backendType?: BackendType;
  },
  options: GatewayAdminClientOptions = {}
): Promise<{
  server: GatewayWorkerView;
  summary: GatewaySummaryData;
  activeGatewayRole: 'primary' | 'backup';
}> {
  const { response, activeGatewayRole } = await executeGatewayAdminRequest(
    `/servers/${encodeURIComponent(id)}`,
    { method: 'POST', body: JSON.stringify(payloadBody) },
    settings,
    options
  );
  const payload = await parseGatewayJsonOrThrow<{
    server: GatewayWorkerView;
    summary: GatewaySummaryData;
  }>(response);
  return { ...payload, activeGatewayRole };
}

export async function saveGatewayClusterSettings(
  settings: AppSettings,
  payloadBody: Partial<GatewayConfigSettings>,
  options: GatewayAdminClientOptions = {}
): Promise<{
  settings: GatewayConfigSettings;
  summary: GatewaySummaryData;
  activeGatewayRole: 'primary' | 'backup';
}> {
  const { response, activeGatewayRole } = await executeGatewayAdminRequest(
    '/settings',
    { method: 'POST', body: JSON.stringify(payloadBody) },
    settings,
    options
  );
  const payload = await parseGatewayJsonOrThrow<{
    settings: GatewayConfigSettings;
    summary: GatewaySummaryData;
  }>(response);
  return { ...payload, activeGatewayRole };
}

export async function syncGatewayConfigBundle(
  settings: AppSettings,
  options: Omit<GatewayAdminClientOptions, 'targetRole'> & {
    sourceRole?: 'primary' | 'backup';
    previousGatewayAdminKey?: string;
  } = {}
): Promise<{
  synced: boolean;
  sourceRole: 'primary' | 'backup';
  targetRole: 'primary' | 'backup';
  message: string;
}> {
  const primaryBase = getEffectivePrimaryUrl(settings);
  const backupBase = cleanBackendUrl(settings.backupBackendUrl || '');
  if (!primaryBase || !backupBase) {
    throw new Error('Configure both Gateway A and Gateway B URLs to synchronize encrypted cluster config.');
  }
  const sourceRole = options.sourceRole ?? 'primary';
  const targetRole = sourceRole === 'primary' ? 'backup' : 'primary';

  const exportRes = await executeGatewayAdminRequest(
    '/config-bundle',
    { method: 'GET' },
    settings,
    { ...options, targetRole: sourceRole }
  );
  const exported = await parseGatewayJsonOrThrow<{ bundle: string; instanceId?: string }>(
    exportRes.response
  );
  if (!exported.bundle) {
    throw new Error('Source gateway did not return an encrypted configuration bundle.');
  }

  let importRes = await executeGatewayAdminRequest(
    '/config-bundle',
    {
      method: 'POST',
      body: JSON.stringify({ bundle: exported.bundle, checkNow: true }),
    },
    settings,
    { ...options, targetRole }
  );

  const prevKey = (options.previousGatewayAdminKey || '').trim();
  if (
    importRes.response.status === 401 &&
    prevKey &&
    prevKey !== (options.gatewayAdminKey || '').trim()
  ) {
    importRes = await executeGatewayAdminRequest(
      '/config-bundle',
      {
        method: 'POST',
        body: JSON.stringify({ bundle: exported.bundle, checkNow: true }),
      },
      settings,
      { ...options, gatewayAdminKey: prevKey, targetRole }
    );
  }

  await parseGatewayJsonOrThrow<{ synced: boolean }>(importRes.response);

  return {
    synced: true,
    sourceRole,
    targetRole,
    message: `Encrypted cluster configuration synchronized (${sourceRole === 'primary' ? 'Gateway A' : 'Gateway B'} → ${targetRole === 'primary' ? 'Gateway A' : 'Gateway B'}).`,
  };
}

export async function exportGatewayConfigBundle(
  settings: AppSettings,
  options: GatewayAdminClientOptions = {}
): Promise<string> {
  const { response } = await executeGatewayAdminRequest(
    '/config-bundle',
    { method: 'GET' },
    settings,
    options
  );
  const exported = await parseGatewayJsonOrThrow<{ bundle: string }>(response);
  if (!exported.bundle) {
    throw new Error('Gateway did not return an encrypted configuration bundle.');
  }
  return exported.bundle;
}

export async function importGatewayConfigBundle(
  settings: AppSettings,
  bundle: string,
  options: GatewayAdminClientOptions = {}
): Promise<{ synced: boolean; activeGatewayRole: 'primary' | 'backup' }> {
  const { response, activeGatewayRole } = await executeGatewayAdminRequest(
    '/config-bundle',
    {
      method: 'POST',
      body: JSON.stringify({ bundle, checkNow: true }),
    },
    settings,
    options
  );
  const payload = await parseGatewayJsonOrThrow<{ synced: boolean }>(response);
  return { synced: Boolean(payload.synced), activeGatewayRole };
}

export async function fetchGatewayAdminKeyStatus(
  settings: AppSettings,
  options: GatewayAdminClientOptions = {}
): Promise<{ status: GatewayAdminKeyStatus; activeGatewayRole: 'primary' | 'backup' }> {
  const { response, activeGatewayRole } = await executeGatewayAdminRequest(
    '/admin-key/status',
    { method: 'GET' },
    settings,
    options
  );
  const payload = await parseGatewayJsonOrThrow<{ status: GatewayAdminKeyStatus }>(response);
  return { status: payload.status, activeGatewayRole };
}

export async function bootstrapGatewayAdminKey(
  settings: AppSettings,
  options: GatewayAdminClientOptions = {}
): Promise<GatewayAdminKeyGeneratedResult> {
  const { response, activeGatewayRole } = await executeGatewayAdminRequest(
    '/admin-key/bootstrap',
    { method: 'POST', body: '{}' },
    settings,
    options
  );
  const payload = await parseGatewayJsonOrThrow<Omit<GatewayAdminKeyGeneratedResult, 'activeGatewayRole'>>(
    response
  );
  return { ...payload, activeGatewayRole };
}

export async function rotateGatewayAdminKey(
  settings: AppSettings,
  options: GatewayAdminClientOptions = {}
): Promise<GatewayAdminKeyGeneratedResult> {
  const { response, activeGatewayRole } = await executeGatewayAdminRequest(
    '/admin-key/rotate',
    { method: 'POST', body: '{}' },
    settings,
    options
  );
  const payload = await parseGatewayJsonOrThrow<Omit<GatewayAdminKeyGeneratedResult, 'activeGatewayRole'>>(
    response
  );
  return { ...payload, activeGatewayRole };
}

export async function revokePreviousGatewayAdminKey(
  settings: AppSettings,
  options: GatewayAdminClientOptions = {}
): Promise<{ revoked: boolean; status: GatewayAdminKeyStatus; activeGatewayRole: 'primary' | 'backup' }> {
  const { response, activeGatewayRole } = await executeGatewayAdminRequest(
    '/admin-key/revoke-previous',
    { method: 'POST', body: '{}' },
    settings,
    options
  );
  const payload = await parseGatewayJsonOrThrow<{ revoked: boolean; status: GatewayAdminKeyStatus }>(
    response
  );
  return { ...payload, activeGatewayRole };
}

export async function fetchGatewayLogs(
  settings: AppSettings,
  query?: {
    serverId?: string;
    eventType?: string;
    level?: string;
    search?: string;
    page?: number;
    limit?: number;
  },
  options: GatewayAdminClientOptions = {}
): Promise<{
  logs: ServerLogItem[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  activeGatewayRole: 'primary' | 'backup';
}> {
  const params = new URLSearchParams();
  if (query?.serverId) params.set('serverId', query.serverId);
  if (query?.eventType) params.set('eventType', query.eventType);
  if (query?.level) params.set('level', query.level);
  if (query?.search) params.set('search', query.search);
  if (query?.page) params.set('page', String(query.page));
  if (query?.limit) params.set('limit', String(query.limit));

  const queryStr = params.toString() ? `?${params.toString()}` : '';
  const { response, activeGatewayRole } = await executeGatewayAdminRequest(
    `/logs${queryStr}`,
    { method: 'GET' },
    settings,
    options
  );
  const payload = await parseGatewayJsonOrThrow<{
    logs: ServerLogItem[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  }>(response);
  return { ...payload, activeGatewayRole };
}

export async function fetchDownloadAttributions(
  settings: AppSettings,
  query?: {
    workerId?: string;
    gatewayId?: string;
    mediaType?: string;
    status?: string;
    search?: string;
    page?: number;
    limit?: number;
  },
  options: GatewayAdminClientOptions = {}
): Promise<{
  records: DownloadAttributionItem[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  activeGatewayRole: 'primary' | 'backup';
}> {
  const params = new URLSearchParams();
  if (query?.workerId) params.set('workerId', query.workerId);
  if (query?.gatewayId) params.set('gatewayId', query.gatewayId);
  if (query?.mediaType) params.set('mediaType', query.mediaType);
  if (query?.status) params.set('status', query.status);
  if (query?.search) params.set('search', query.search);
  if (query?.page) params.set('page', String(query.page));
  if (query?.limit) params.set('limit', String(query.limit));

  const queryStr = params.toString() ? `?${params.toString()}` : '';
  const { response, activeGatewayRole } = await executeGatewayAdminRequest(
    `/attribution${queryStr}`,
    { method: 'GET' },
    settings,
    options
  );
  const payload = await parseGatewayJsonOrThrow<{
    records: DownloadAttributionItem[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  }>(response);
  return { ...payload, activeGatewayRole };
}

export async function startSingleWorkerTestingMode(
  settings: AppSettings,
  workerId: WorkerId,
  options: GatewayAdminClientOptions = {}
): Promise<{
  ok: boolean;
  testingMode: TestingModeInfo;
  summary: GatewaySummaryData;
  activeGatewayRole: 'primary' | 'backup';
}> {
  const { response, activeGatewayRole } = await executeGatewayAdminRequest(
    '/testing-mode/start',
    { method: 'POST', body: JSON.stringify({ workerId }) },
    settings,
    options
  );
  const payload = await parseGatewayJsonOrThrow<{
    ok: boolean;
    testingMode: TestingModeInfo;
    summary: GatewaySummaryData;
  }>(response);
  return { ...payload, activeGatewayRole };
}

export async function stopSingleWorkerTestingMode(
  settings: AppSettings,
  options: GatewayAdminClientOptions = {}
): Promise<{
  ok: boolean;
  testingMode: TestingModeInfo;
  summary: GatewaySummaryData;
  activeGatewayRole: 'primary' | 'backup';
}> {
  const { response, activeGatewayRole } = await executeGatewayAdminRequest(
    '/testing-mode/stop',
    { method: 'POST', body: '{}' },
    settings,
    options
  );
  const payload = await parseGatewayJsonOrThrow<{
    ok: boolean;
    testingMode: TestingModeInfo;
    summary: GatewaySummaryData;
  }>(response);
  return { ...payload, activeGatewayRole };
}

export async function bulkToggleWorkers(
  settings: AppSettings,
  enabled: boolean,
  options: GatewayAdminClientOptions = {}
): Promise<{
  servers: GatewayWorkerView[];
  summary: GatewaySummaryData;
  activeGatewayRole: 'primary' | 'backup';
}> {
  const path = enabled ? '/workers/bulk-enable' : '/workers/bulk-disable';
  const { response, activeGatewayRole } = await executeGatewayAdminRequest(
    path,
    { method: 'POST', body: '{}' },
    settings,
    options
  );
  const payload = await parseGatewayJsonOrThrow<{
    servers: GatewayWorkerView[];
    summary: GatewaySummaryData;
  }>(response);
  return { ...payload, activeGatewayRole };
}

