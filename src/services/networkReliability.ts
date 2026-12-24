export type NetworkErrorCode =
  | 'OFFLINE'
  | 'DNS_FAILURE'
  | 'CONNECT_TIMEOUT'
  | 'READ_TIMEOUT'
  | 'CONNECTION_RESET'
  | 'SERVER_SLEEPING'
  | 'HTTP_CLIENT_ERROR'
  | 'HTTP_SERVER_ERROR'
  | 'SSL_ERROR'
  | 'CANCELLED'
  | 'STREAM_INTERRUPTED'
  | 'CONFIG_MISSING'
  | 'UNKNOWN';

export type NetworkOriginHint =
  | 'android_app'
  | 'dns'
  | 'mobile_connectivity'
  | 'render_startup'
  | 'backend_processing'
  | 'download_streaming'
  | 'unknown';

export type WakePhase =
  | 'connecting'
  | 'waking'
  | 'waiting'
  | 'retrying'
  | 'established'
  | 'failed'
  | 'cancelled';

export interface WakeUpStatus {
  phase: WakePhase;
  attempt: number;
  maxAttempts: number;
  elapsedMs: number;
  message: string;
  serverRole?: 'primary' | 'backup';
  errorCode?: NetworkErrorCode;
}

export interface NetworkDiagnosticEntry {
  timestamp: string;
  serverRole: 'primary' | 'backup';
  serverHost: string;
  endpoint: string;
  method: string;
  transport: string;
  connectDurationMs?: number;
  ttfbMs?: number;
  totalDurationMs: number;
  status: number | null;
  retryCount: number;
  failoverUsed: boolean;
  errorCategory: NetworkErrorCode | 'ok';
  serverState: 'sleeping' | 'awake' | 'unknown';
  originHint: NetworkOriginHint;
}

export interface OmniDropNetworkErrorOptions {
  code: NetworkErrorCode;
  status?: number | null;
  retryable?: boolean;
  shouldWakeServer?: boolean;
  shouldFailover?: boolean;
  serverRole?: 'primary' | 'backup';
  endpoint?: string;
  transport?: string;
  connectDurationMs?: number;
  ttfbMs?: number;
  totalDurationMs?: number;
  retryCount?: number;
  failoverUsed?: boolean;
  serverState?: 'sleeping' | 'awake' | 'unknown';
  originHint?: NetworkOriginHint;
  cause?: unknown;
}

export class OmniDropNetworkError extends Error {
  readonly code: NetworkErrorCode;
  readonly status: number | null;
  readonly retryable: boolean;
  readonly shouldWakeServer: boolean;
  readonly shouldFailover: boolean;
  readonly serverRole: 'primary' | 'backup';
  readonly endpoint: string;
  readonly transport: string;
  readonly connectDurationMs?: number;
  readonly ttfbMs?: number;
  readonly totalDurationMs?: number;
  readonly retryCount: number;
  readonly failoverUsed: boolean;
  readonly serverState: 'sleeping' | 'awake' | 'unknown';
  readonly originHint: NetworkOriginHint;

  constructor(message: string, options: OmniDropNetworkErrorOptions) {
    super(message);
    this.name = 'OmniDropNetworkError';
    this.code = options.code;
    this.status = options.status ?? null;
    this.retryable = options.retryable ?? isRetryableCode(options.code);
    this.shouldWakeServer = options.shouldWakeServer ?? shouldWakeCode(options.code);
    this.shouldFailover = options.shouldFailover ?? shouldFailoverCode(options.code);
    this.serverRole = options.serverRole ?? 'primary';
    this.endpoint = options.endpoint ?? '';
    this.transport = options.transport ?? 'unknown';
    this.connectDurationMs = options.connectDurationMs;
    this.ttfbMs = options.ttfbMs;
    this.totalDurationMs = options.totalDurationMs;
    this.retryCount = options.retryCount ?? 0;
    this.failoverUsed = options.failoverUsed ?? false;
    this.serverState = options.serverState ?? 'unknown';
    this.originHint = options.originHint ?? inferOriginHint(options.code);
    if (options.cause !== undefined && 'cause' in Error.prototype) {
      (this as { cause?: unknown }).cause = options.cause;
    }
  }
}

export function isRetryableCode(code: NetworkErrorCode): boolean {
  return (
    code === 'SERVER_SLEEPING' ||
    code === 'CONNECT_TIMEOUT' ||
    code === 'READ_TIMEOUT' ||
    code === 'CONNECTION_RESET' ||
    code === 'DNS_FAILURE' ||
    code === 'HTTP_SERVER_ERROR'
  );
}

export function shouldWakeCode(code: NetworkErrorCode): boolean {
  return (
    code === 'SERVER_SLEEPING' ||
    code === 'CONNECT_TIMEOUT' ||
    code === 'READ_TIMEOUT' ||
    code === 'CONNECTION_RESET'
  );
}

export function shouldFailoverCode(code: NetworkErrorCode): boolean {
  return (
    code === 'SERVER_SLEEPING' ||
    code === 'CONNECT_TIMEOUT' ||
    code === 'READ_TIMEOUT' ||
    code === 'CONNECTION_RESET' ||
    code === 'DNS_FAILURE' ||
    code === 'HTTP_SERVER_ERROR'
  );
}

export function inferOriginHint(code: NetworkErrorCode): NetworkOriginHint {
  switch (code) {
    case 'DNS_FAILURE':
      return 'dns';
    case 'OFFLINE':
    case 'CONNECT_TIMEOUT':
    case 'CONNECTION_RESET':
    case 'SSL_ERROR':
      return 'mobile_connectivity';
    case 'SERVER_SLEEPING':
      return 'render_startup';
    case 'READ_TIMEOUT':
    case 'HTTP_SERVER_ERROR':
    case 'HTTP_CLIENT_ERROR':
      return 'backend_processing';
    case 'STREAM_INTERRUPTED':
      return 'download_streaming';
    case 'CONFIG_MISSING':
    case 'CANCELLED':
      return 'android_app';
    default:
      return 'unknown';
  }
}

export function shouldTriggerServerWake(err: unknown): boolean {
  if (err instanceof OmniDropNetworkError) {
    return err.shouldWakeServer;
  }
  return false;
}

export function isRetryableNetworkError(err: unknown): boolean {
  if (err instanceof OmniDropNetworkError) {
    return err.retryable;
  }
  return false;
}

export function isCancelledError(err: unknown): boolean {
  if (err instanceof OmniDropNetworkError) {
    return err.code === 'CANCELLED';
  }
  return false;
}

export function classifyHttpStatus(status: number): NetworkErrorCode {
  if (status === 502 || status === 503 || status === 504) {
    return 'SERVER_SLEEPING';
  }
  if (status >= 500) {
    return 'HTTP_SERVER_ERROR';
  }
  return 'HTTP_CLIENT_ERROR';
}

export function classifyRawError(
  err: unknown,
  context: {
    wasExternalAbort?: boolean;
    wasTimeout?: boolean;
    phase?: 'connect' | 'read' | 'stream';
    isOffline?: boolean;
  } = {}
): NetworkErrorCode {
  if (context.wasExternalAbort) {
    return 'CANCELLED';
  }
  if (err instanceof OmniDropNetworkError) {
    return err.code;
  }
  if (context.isOffline) {
    return 'OFFLINE';
  }
  if (context.wasTimeout) {
    return context.phase === 'connect' ? 'CONNECT_TIMEOUT' : 'READ_TIMEOUT';
  }
  const name = (err as { name?: string })?.name || '';
  const msg = String((err as { message?: string })?.message || '').toLowerCase();
  const causeCode = String((err as { cause?: { code?: string } })?.cause?.code || '').toUpperCase();

  if (name === 'AbortError' && !context.wasExternalAbort) {
    return context.phase === 'connect' ? 'CONNECT_TIMEOUT' : 'READ_TIMEOUT';
  }
  if (
    causeCode === 'ENOTFOUND' ||
    causeCode === 'EAI_AGAIN' ||
    msg.includes('unknownhost') ||
    msg.includes('getaddrinfo') ||
    msg.includes('dns')
  ) {
    return 'DNS_FAILURE';
  }
  if (
    causeCode === 'ETIMEDOUT' ||
    causeCode === 'UND_ERR_CONNECT_TIMEOUT' ||
    msg.includes('connect timed out')
  ) {
    return 'CONNECT_TIMEOUT';
  }
  if (
    causeCode === 'ECONNRESET' ||
    causeCode === 'ECONNREFUSED' ||
    causeCode === 'EPIPE' ||
    causeCode === 'UND_ERR_SOCKET' ||
    msg.includes('connection reset') ||
    msg.includes('connection refused') ||
    msg.includes('socket') ||
    msg.includes('failed to fetch') ||
    msg.includes('networkerror')
  ) {
    if (context.phase === 'stream') {
      return 'STREAM_INTERRUPTED';
    }
    return 'CONNECTION_RESET';
  }
  if (
    msg.includes('certificate') ||
    msg.includes('ssl') ||
    msg.includes('tls') ||
    causeCode.startsWith('CERT_')
  ) {
    return 'SSL_ERROR';
  }
  if (err instanceof TypeError) {
    return context.phase === 'stream' ? 'STREAM_INTERRUPTED' : 'CONNECTION_RESET';
  }
  return 'UNKNOWN';
}

export function formatWakeStatusMessage(phase: WakePhase, attempt?: number, maxAttempts?: number): string {
  switch (phase) {
    case 'connecting':
      return 'Connecting to server.';
    case 'waking':
      return attempt && maxAttempts
        ? `Server is waking up. (${attempt}/${maxAttempts})`
        : 'Server is waking up.';
    case 'waiting':
      return 'Waiting for server response.';
    case 'retrying':
      return attempt && maxAttempts
        ? `Retrying connection. (${attempt}/${maxAttempts})`
        : 'Retrying connection.';
    case 'established':
      return 'Connection established.';
    case 'cancelled':
      return 'Cancelled.';
    case 'failed':
      return 'Could not reach server.';
  }
}

export function computeBackoffDelayMs(
  attempt: number,
  options: {
    baseMs?: number;
    maxMs?: number;
    jitterRatio?: number;
    randomFn?: () => number;
  } = {}
): number {
  const baseMs = options.baseMs ?? 1500;
  const maxMs = options.maxMs ?? 8000;
  const jitterRatio = options.jitterRatio ?? 0.25;
  const randomFn = options.randomFn ?? Math.random;

  const exp = Math.min(maxMs, baseMs * Math.pow(1.6, Math.max(0, attempt - 1)));
  const jitterSpan = exp * jitterRatio;
  const jitterOffset = (randomFn() * 2 - 1) * jitterSpan;
  return Math.max(200, Math.round(exp + jitterOffset));
}

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      new OmniDropNetworkError('Operation cancelled.', {
        code: 'CANCELLED',
        retryable: false,
        shouldWakeServer: false,
        shouldFailover: false,
      })
    );
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(
        new OmniDropNetworkError('Operation cancelled.', {
          code: 'CANCELLED',
          retryable: false,
          shouldWakeServer: false,
          shouldFailover: false,
        })
      );
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class MovingWindowSpeedTracker {
  private readonly windowMs: number;
  private readonly samples: Array<{ t: number; bytes: number }> = [];
  private lastByteTime = 0;

  constructor(windowMs: number = 3000) {
    this.windowMs = windowMs;
  }

  record(totalBytes: number, nowMs: number = Date.now()): void {
    const last = this.samples[this.samples.length - 1];
    if (!last || totalBytes > last.bytes) {
      this.lastByteTime = nowMs;
    }
    this.samples.push({ t: nowMs, bytes: totalBytes });
    const cutoff = nowMs - this.windowMs;
    while (this.samples.length > 2 && this.samples[0].t < cutoff) {
      this.samples.shift();
    }
  }

  getSpeedMbps(nowMs: number = Date.now()): number {
    if (this.samples.length < 2) return 0;
    // If no bytes arrived for >2.5s, report 0 rather than stale speed
    if (this.lastByteTime > 0 && nowMs - this.lastByteTime > 2500) {
      return 0;
    }
    const oldest = this.samples[0];
    const newest = this.samples[this.samples.length - 1];
    const dtSec = (newest.t - oldest.t) / 1000;
    const dBytes = newest.bytes - oldest.bytes;
    if (dtSec < 0.2 || dBytes <= 0) return 0;
    return dBytes / (1024 * 1024) / dtSec;
  }

  isStalled(nowMs: number = Date.now(), thresholdMs: number = 4000): boolean {
    if (this.lastByteTime === 0) return false;
    return nowMs - this.lastByteTime >= thresholdMs;
  }
}

const NETWORK_LOG_STORAGE_KEY = 'omnidrop_network_log';
const MAX_DIAGNOSTIC_LINES = 40;
const memoryDiagnosticEntries: NetworkDiagnosticEntry[] = [];

function sanitizeHostOnly(rawBaseUrl: string): string {
  if (!rawBaseUrl) return 'relative';
  try {
    return new URL(rawBaseUrl).host || 'unknown';
  } catch {
    return 'configured';
  }
}

function sanitizePathOnly(endpoint: string): string {
  const clean = (endpoint || '/').split('?')[0].replace(/[\r\n|]/g, '').trim();
  return clean.startsWith('/') ? clean : `/${clean}`;
}

export function formatDiagnosticLine(entry: NetworkDiagnosticEntry): string {
  const time = entry.timestamp.slice(11, 19);
  const statusStr = entry.status !== null ? String(entry.status) : 'ERR';
  const connectStr = typeof entry.connectDurationMs === 'number' ? `c:${entry.connectDurationMs}ms` : 'c:-';
  const ttfbStr = typeof entry.ttfbMs === 'number' ? `ttfb:${entry.ttfbMs}ms` : 'ttfb:-';
  const foStr = entry.failoverUsed ? 'FO' : '-';
  return `${time} | ${entry.serverRole}:${entry.serverHost} | ${entry.method} ${entry.endpoint} | ${entry.transport} | ${statusStr} | ${connectStr} ${ttfbStr} tot:${entry.totalDurationMs}ms | r:${entry.retryCount} ${foStr} | ${entry.errorCategory} | ${entry.serverState} | ${entry.originHint}`;
}

export function recordClientNetworkDiagnostic(input: {
  serverRole: 'primary' | 'backup';
  baseUrl: string;
  endpoint: string;
  method: string;
  transport?: string;
  connectDurationMs?: number;
  ttfbMs?: number;
  totalDurationMs: number;
  status: number | null;
  retryCount: number;
  failoverUsed: boolean;
  errorCategory: NetworkErrorCode | 'ok';
  serverState: 'sleeping' | 'awake' | 'unknown';
  originHint?: NetworkOriginHint;
}): NetworkDiagnosticEntry {
  const entry: NetworkDiagnosticEntry = {
    timestamp: new Date().toISOString(),
    serverRole: input.serverRole,
    serverHost: sanitizeHostOnly(input.baseUrl),
    endpoint: sanitizePathOnly(input.endpoint),
    method: input.method.toUpperCase(),
    transport: (input.transport || 'unknown').toLowerCase(),
    connectDurationMs: input.connectDurationMs,
    ttfbMs: input.ttfbMs,
    totalDurationMs: Math.max(0, Math.round(input.totalDurationMs)),
    status: input.status,
    retryCount: input.retryCount,
    failoverUsed: input.failoverUsed,
    errorCategory: input.errorCategory,
    serverState: input.serverState,
    originHint: input.originHint ?? (input.errorCategory === 'ok' ? 'unknown' : inferOriginHint(input.errorCategory)),
  };

  memoryDiagnosticEntries.push(entry);
  if (memoryDiagnosticEntries.length > MAX_DIAGNOSTIC_LINES) {
    memoryDiagnosticEntries.splice(0, memoryDiagnosticEntries.length - MAX_DIAGNOSTIC_LINES);
  }

  try {
    if (typeof localStorage !== 'undefined') {
      const existing = localStorage.getItem(NETWORK_LOG_STORAGE_KEY) || '';
      const lines = existing
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      lines.push(formatDiagnosticLine(entry));
      const trimmed = lines.slice(-MAX_DIAGNOSTIC_LINES);
      localStorage.setItem(NETWORK_LOG_STORAGE_KEY, trimmed.join('\n') + '\n');
    }
  } catch {
    // Ignore storage quota errors in restricted webviews
  }

  return entry;
}

export function getRecentNetworkDiagnostics(): NetworkDiagnosticEntry[] {
  return [...memoryDiagnosticEntries];
}

export function clearMemoryNetworkDiagnostics(): void {
  memoryDiagnosticEntries.length = 0;
}
