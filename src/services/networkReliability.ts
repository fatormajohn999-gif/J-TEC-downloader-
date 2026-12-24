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

export type FailureSource =
  | 'OmniDrop backend'
  | 'external video platform'
  | 'network connection'
  | 'unknown';

export interface NetworkDiagnosticEntry {
  timestamp: string;
  serverRole: 'primary' | 'backup';
  serverHost: string;
  backendUrl?: string;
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
  reachedBackend?: boolean;
  failureSource?: FailureSource;
  responseBody?: string;
  userMessage?: string;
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
const ERROR_DIAGNOSTICS_STORAGE_KEY = 'omnidrop_error_diagnostics_v1';
const MAX_DIAGNOSTIC_LINES = 40;
const MAX_ERROR_DIAGNOSTICS = 20;
const MAX_BODY_SNIPPET_LEN = 300;
const memoryDiagnosticEntries: NetworkDiagnosticEntry[] = [];

const PLATFORM_FAILURE_CUE_REGEX =
  /\b(yt-dlp|ytdlp|youtube|youtu\.be|tiktok|instagram|facebook|fb\.watch|twitter|x\.com|reddit|vimeo|private|unavailable|deleted|removed|age[- ]?restrict|geo[- ]?block|not available in your country|copyright|blocked|sign in|login required|cookies? required|bot|captcha|unsupported url|no video formats|format not available|requested format|video not found|media not found|members[- ]only|live event|post may have been)\b/i;

const BACKEND_ROUTE_MISS_REGEX =
  /\b(cannot (get|post|put|delete|patch)|route not found|endpoint not found|no route|unknown endpoint|not found<\/|express)\b/i;

const BACKEND_AUTH_CUE_REGEX =
  /\b(api key|x-api-key|unauthorized|invalid key|missing key|forbidden|admin key|authentication|auth required|access denied)\b/i;

const SECRET_REDACTION_PATTERNS: Array<[RegExp, string]> = [
  [/((?:https?:\/\/))[^/\s:@]+:[^/\s@]+@/gi, '$1[redacted]@'],
  [/\b(bearer\s+)[A-Za-z0-9._~+/=-]{4,}/gi, '$1[redacted]'],
  [/\b(basic\s+)[A-Za-z0-9+/=]{4,}/gi, '$1[redacted]'],
  [/(["']?(?:x-api-key|api[_-]?key|admin[_-]?key|authorization|password|passwd|secret|client[_-]?secret|access[_-]?token|refresh[_-]?token|id[_-]?token|token|cookie|set-cookie|session(?:id)?)["']?\s*[:=]\s*["']?)([^"',\s;&}\]]+)/gi, '$1[redacted]'],
  [/([?&](?:api[_-]?key|key|token|access[_-]?token|password|secret|sig|signature|auth)=)[^&#\s]+/gi, '$1[redacted]'],
];

function sanitizeHostOnly(rawBaseUrl: string): string {
  if (!rawBaseUrl) return 'relative';
  try {
    return new URL(rawBaseUrl).host || 'unknown';
  } catch {
    return 'configured';
  }
}

export function sanitizeBackendUrlForLog(rawBaseUrl: string): string {
  const trimmed = (rawBaseUrl || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol}//${parsed.host}${cleanPath}`;
  } catch {
    // Strip query, hash, and userinfo even if URL is partially malformed
    return trimmed
      .split(/[?#]/)[0]
      .replace(/^((?:https?:\/\/))[^/@]+@/i, '$1')
      .replace(/\/+$/, '')
      .replace(/[\r\n|]/g, '');
  }
}

function sanitizePathOnly(endpoint: string): string {
  const clean = (endpoint || '/').split(/[?#]/)[0].replace(/[\r\n|]/g, '').trim();
  return clean.startsWith('/') ? clean : `/${clean}`;
}

export function redactDiagnosticSecrets(raw: string): string {
  let text = raw;
  for (const [pattern, replacement] of SECRET_REDACTION_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  return text;
}

export function sanitizeDiagnosticBody(
  rawBody: string | null | undefined,
  contentType?: string | null
): string {
  if (!rawBody) return '';
  const trimmed = String(rawBody).trim();
  if (!trimmed) return '';

  const ct = String(contentType || '').toLowerCase();
  const looksHtml =
    ct.includes('text/html') ||
    /^\s*<!doctype\s+html/i.test(trimmed) ||
    /^\s*<html[\s>]/i.test(trimmed) ||
    /<(body|head|script|style|div|pre)\b/i.test(trimmed);

  let working = trimmed;
  if (looksHtml) {
    const preMatch = trimmed.match(/<pre[^>]*>([\s\S]*?)<\/pre>/i);
    const titleMatch = trimmed.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const preText = preMatch ? preMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '';
    const titleText = titleMatch ? titleMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '';
    if (preText && BACKEND_ROUTE_MISS_REGEX.test(preText)) {
      working = preText;
    } else if (preText) {
      working = `[HTML] ${preText}`;
    } else if (titleText) {
      working = `[HTML: ${titleText}]`;
    } else {
      return '[HTML response omitted]';
    }
  } else {
    // Prefer safe structured error fields when JSON, avoiding dumping large unrelated payloads
    try {
      const parsed = JSON.parse(working);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const summaryParts: string[] = [];
        for (const key of ['error', 'detail', 'message', 'code', 'reason', 'source']) {
          const val = obj[key];
          if (typeof val === 'string' && val.trim()) {
            summaryParts.push(`${key}: ${val.trim()}`);
          } else if (typeof val === 'number' || typeof val === 'boolean') {
            summaryParts.push(`${key}: ${String(val)}`);
          }
        }
        if (summaryParts.length > 0) {
          working = summaryParts.join('; ');
        }
      }
    } catch {
      // Keep plain-text body as-is before redacting & truncating
    }
  }

  working = redactDiagnosticSecrets(working)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\|/g, '/')
    .replace(/\s+/g, ' ')
    .trim();

  if (working.length > MAX_BODY_SNIPPET_LEN) {
    return `${working.slice(0, MAX_BODY_SNIPPET_LEN - 3)}...`;
  }
  return working;
}

export function inferFailureSource(params: {
  code: NetworkErrorCode | 'ok';
  status: number | null;
  endpoint?: string;
  responseBody?: string;
  message?: string;
  contentType?: string | null;
}): FailureSource {
  const { code, status, endpoint = '', responseBody = '', message = '', contentType = '' } = params;
  if (code === 'ok') return 'unknown';

  if (
    code === 'OFFLINE' ||
    code === 'DNS_FAILURE' ||
    code === 'CONNECT_TIMEOUT' ||
    code === 'CONNECTION_RESET' ||
    code === 'SSL_ERROR' ||
    code === 'STREAM_INTERRUPTED'
  ) {
    return 'network connection';
  }

  if (code === 'CONFIG_MISSING') {
    return 'OmniDrop backend';
  }

  const combined = `${message} ${responseBody}`.trim();
  const ep = endpoint.toLowerCase();
  const isHealthEndpoint = ep.endsWith('/health');
  const isMediaEndpoint = ep.endsWith('/info') || ep.endsWith('/download');
  const isHtml = String(contentType || '').toLowerCase().includes('text/html') || /^\[HTML/i.test(responseBody);

  if (code === 'SERVER_SLEEPING' || status === 502 || status === 503 || status === 504) {
    return 'OmniDrop backend';
  }

  if (status === 401) {
    return 'OmniDrop backend';
  }

  if (status !== null && status > 0) {
    if (isHealthEndpoint) {
      return 'OmniDrop backend';
    }
    if (BACKEND_ROUTE_MISS_REGEX.test(combined) || (status === 404 && isHtml)) {
      return 'OmniDrop backend';
    }
    if (status === 403 && BACKEND_AUTH_CUE_REGEX.test(combined)) {
      return 'OmniDrop backend';
    }
    if (isMediaEndpoint && PLATFORM_FAILURE_CUE_REGEX.test(combined)) {
      return 'external video platform';
    }
    if (status === 429 && isMediaEndpoint && /\b(rate[- ]?limit|too many requests|slow down|try again later)\b/i.test(combined)) {
      return /\b(backend|server|quota|ip)\b/i.test(combined)
        ? 'OmniDrop backend'
        : 'external video platform';
    }
    if (status === 400 || status === 403 || status === 404 || status === 422) {
      if (isMediaEndpoint && !isHtml && PLATFORM_FAILURE_CUE_REGEX.test(combined)) {
        return 'external video platform';
      }
      if (status === 404 && isMediaEndpoint && !isHtml && !combined) {
        return 'unknown';
      }
      return 'OmniDrop backend';
    }
    if (status >= 500) {
      return 'OmniDrop backend';
    }
  }

  if (code === 'READ_TIMEOUT' || code === 'HTTP_SERVER_ERROR') {
    return 'OmniDrop backend';
  }
  if (PLATFORM_FAILURE_CUE_REGEX.test(combined)) {
    return 'external video platform';
  }
  if (code === 'HTTP_CLIENT_ERROR') {
    return 'OmniDrop backend';
  }
  return 'unknown';
}

export function formatFriendlyHttpError(
  status: number,
  options: {
    detail?: string;
    endpoint?: string;
    contentType?: string | null;
    responseBody?: string;
  } = {}
): { message: string; failureSource: FailureSource; responseBodySnippet: string } {
  const endpoint = options.endpoint || '';
  const epLower = endpoint.toLowerCase();
  const isHealthEndpoint = epLower.endsWith('/health');
  const isMediaEndpoint = epLower.endsWith('/info') || epLower.endsWith('/download');
  const safeSnippet = sanitizeDiagnosticBody(options.responseBody || options.detail || '', options.contentType);
  const rawDetail = redactDiagnosticSecrets(String(options.detail || '').replace(/[\r\n]+/g, ' ').trim());
  const cleanDetail = rawDetail && !/^\s*<!doctype|^\s*<html/i.test(rawDetail)
    ? (rawDetail.length > 180 ? `${rawDetail.slice(0, 177)}...` : rawDetail)
    : '';
  const isHtml =
    String(options.contentType || '').toLowerCase().includes('text/html') ||
    /^\s*<!doctype\s+html|^\s*<html[\s>]/i.test(String(options.responseBody || ''));
  const routeMissing =
    BACKEND_ROUTE_MISS_REGEX.test(`${cleanDetail} ${safeSnippet}`) || (status === 404 && isHtml);

  const failureSource = inferFailureSource({
    code: classifyHttpStatus(status),
    status,
    endpoint,
    responseBody: safeSnippet,
    message: cleanDetail,
    contentType: options.contentType,
  });

  // Never surface bare "404" or bare status code as the user message
  const detailWithoutBareCode =
    cleanDetail && cleanDetail !== String(status) && cleanDetail.toLowerCase() !== `http ${status}`
      ? cleanDetail
      : '';

  let message: string;
  switch (status) {
    case 400:
      message = detailWithoutBareCode
        ? `Invalid request (HTTP 400): ${detailWithoutBareCode}`
        : 'Invalid request or unsupported video link (HTTP 400).';
      break;
    case 401:
      message = detailWithoutBareCode
        ? `Authentication required (HTTP 401): ${detailWithoutBareCode}`
        : 'Backend rejected the request (HTTP 401). An API key or valid authorization is required.';
      break;
    case 403:
      if (failureSource === 'OmniDrop backend') {
        message = detailWithoutBareCode
          ? `Backend denied access (HTTP 403): ${detailWithoutBareCode}`
          : 'Backend denied access (HTTP 403). Check your server access settings or API key.';
      } else {
        message = detailWithoutBareCode
          ? `Video is private or restricted (HTTP 403): ${detailWithoutBareCode}`
          : 'Video is private, age-restricted, or blocked by the platform (HTTP 403).';
      }
      break;
    case 404:
      if (isHealthEndpoint || routeMissing) {
        message = detailWithoutBareCode && !/^\[HTML/i.test(detailWithoutBareCode)
          ? `Backend endpoint not found (HTTP 404): ${detailWithoutBareCode}. Check your Backend URL.`
          : `Backend endpoint ${endpoint || 'route'} was not found (HTTP 404). Check your Backend URL and confirm the server is deployed properly.`;
      } else if (failureSource === 'external video platform' && detailWithoutBareCode) {
        message = `Video not found or unavailable (HTTP 404): ${detailWithoutBareCode}`;
      } else if (failureSource === 'external video platform') {
        message = 'Video not found or was deleted on the source platform (HTTP 404).';
      } else if (isMediaEndpoint) {
        message = detailWithoutBareCode
          ? `Not found (HTTP 404): ${detailWithoutBareCode}`
          : `Endpoint or video not found (HTTP 404) at ${endpoint || '/download'}. Check your Backend URL or verify the video link still exists.`;
      } else {
        message = detailWithoutBareCode
          ? `Not found (HTTP 404): ${detailWithoutBareCode}`
          : 'Requested backend endpoint was not found (HTTP 404). Check your Backend URL.';
      }
      break;
    case 429:
      if (failureSource === 'external video platform') {
        message = detailWithoutBareCode
          ? `Platform rate limit reached (HTTP 429): ${detailWithoutBareCode}`
          : 'The video platform is temporarily rate limiting requests (HTTP 429). Wait a bit and try again.';
      } else {
        message = detailWithoutBareCode
          ? `Too many requests (HTTP 429): ${detailWithoutBareCode}`
          : 'Too many requests sent to the server (HTTP 429). Wait a moment and try again.';
      }
      break;
    case 500:
      message = detailWithoutBareCode
        ? `Server error (HTTP 500): ${detailWithoutBareCode}`
        : 'OmniDrop backend hit an internal error while processing this request (HTTP 500).';
      break;
    case 502:
    case 503:
    case 504:
      message = detailWithoutBareCode && !/^bad gateway$|^service unavailable$|^gateway timeout$/i.test(detailWithoutBareCode)
        ? `Server is starting up or temporarily unavailable (HTTP ${status}): ${detailWithoutBareCode}`
        : `Server is starting up or temporarily unavailable (HTTP ${status}). Wait a moment and retry.`;
      break;
    default:
      message = detailWithoutBareCode
        ? `Server returned HTTP ${status}: ${detailWithoutBareCode}`
        : status >= 500
        ? `OmniDrop backend returned a server error (HTTP ${status}).`
        : `Request failed with HTTP ${status}.`;
      break;
  }

  return { message, failureSource, responseBodySnippet: safeSnippet };
}

export function formatDiagnosticTransportLabel(transport?: string): string {
  const t = String(transport || '').toLowerCase();
  if (t === 'cellular' || t === 'mobile') return 'Cellular data';
  if (t === 'wifi') return 'Wi-Fi';
  if (t === 'ethernet') return 'Ethernet';
  if (t === 'offline' || t === 'none') return 'Offline';
  return 'Unknown';
}

export function formatErrorCategoryLabel(entry: Pick<NetworkDiagnosticEntry, 'errorCategory' | 'status'>): string {
  switch (entry.errorCategory) {
    case 'CONNECT_TIMEOUT':
      return 'Connection timeout';
    case 'DNS_FAILURE':
      return 'DNS failure';
    case 'READ_TIMEOUT':
      return 'Read timeout';
    case 'OFFLINE':
      return 'No internet';
    case 'CONNECTION_RESET':
      return 'Connection reset';
    case 'SSL_ERROR':
      return 'TLS/SSL error';
    case 'STREAM_INTERRUPTED':
      return 'Stream interrupted';
    case 'SERVER_SLEEPING':
      return entry.status ? `Server starting (${entry.status})` : 'Server starting';
    case 'HTTP_SERVER_ERROR':
      return entry.status ? `Server error (${entry.status})` : 'Server error';
    case 'HTTP_CLIENT_ERROR':
      return entry.status ? `HTTP ${entry.status}` : 'Request error';
    case 'CONFIG_MISSING':
      return 'Backend URL missing';
    case 'CANCELLED':
      return 'Cancelled';
    case 'ok':
      return entry.status ? `HTTP ${entry.status}` : 'OK';
    default:
      return entry.status ? `HTTP ${entry.status}` : 'Network error';
  }
}

export function formatDiagnosticLine(entry: NetworkDiagnosticEntry): string {
  const time = entry.timestamp.slice(11, 19);
  const statusStr = entry.status !== null ? String(entry.status) : 'ERR';
  const connectStr = typeof entry.connectDurationMs === 'number' ? `c:${entry.connectDurationMs}ms` : 'c:-';
  const ttfbStr = typeof entry.ttfbMs === 'number' ? `ttfb:${entry.ttfbMs}ms` : 'ttfb:-';
  const foStr = entry.failoverUsed ? 'FO' : '-';
  const extras: string[] = [];
  if (entry.backendUrl) {
    extras.push(`url=${sanitizeBackendUrlForLog(entry.backendUrl)}`);
  }
  if (typeof entry.reachedBackend === 'boolean') {
    extras.push(`reached=${entry.reachedBackend ? 'yes' : 'no'}`);
  }
  if (entry.failureSource) {
    extras.push(`source=${entry.failureSource}`);
  }
  if (entry.responseBody) {
    extras.push(`body=${sanitizeDiagnosticBody(entry.responseBody)}`);
  }
  const extraSuffix = extras.length > 0 ? ` | ${extras.join(' ; ')}` : '';
  return `${time} | ${entry.serverRole}:${entry.serverHost} | ${entry.method} ${entry.endpoint} | ${entry.transport} | ${statusStr} | ${connectStr} ${ttfbStr} tot:${entry.totalDurationMs}ms | r:${entry.retryCount} ${foStr} | ${entry.errorCategory} | ${entry.serverState} | ${entry.originHint}${extraSuffix}`;
}

function loadStoredErrorDiagnostics(): NetworkDiagnosticEntry[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(ERROR_DIAGNOSTICS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is NetworkDiagnosticEntry => Boolean(item && typeof item === 'object' && item.timestamp));
  } catch {
    return [];
  }
}

function saveStoredErrorDiagnostics(entries: NetworkDiagnosticEntry[]): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const trimmed = entries.slice(-MAX_ERROR_DIAGNOSTICS);
    localStorage.setItem(ERROR_DIAGNOSTICS_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // Ignore storage quota errors in restricted webviews
  }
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
  reachedBackend?: boolean;
  failureSource?: FailureSource;
  responseBody?: string;
  contentType?: string | null;
  userMessage?: string;
}): NetworkDiagnosticEntry {
  const safeBaseUrl = sanitizeBackendUrlForLog(input.baseUrl);
  const safeEndpoint = sanitizePathOnly(input.endpoint);
  const safeBody = input.responseBody
    ? sanitizeDiagnosticBody(input.responseBody, input.contentType)
    : undefined;
  const reachedBackend =
    typeof input.reachedBackend === 'boolean'
      ? input.reachedBackend
      : input.status !== null && input.status > 0;
  const failureSource: FailureSource =
    input.failureSource ??
    (input.errorCategory === 'ok'
      ? 'unknown'
      : inferFailureSource({
          code: input.errorCategory,
          status: input.status,
          endpoint: safeEndpoint,
          responseBody: safeBody,
          message: input.userMessage,
          contentType: input.contentType,
        }));
  const safeUserMessage = input.userMessage
    ? redactDiagnosticSecrets(input.userMessage).replace(/[\r\n]+/g, ' ').trim().slice(0, 260)
    : undefined;

  const entry: NetworkDiagnosticEntry = {
    timestamp: new Date().toISOString(),
    serverRole: input.serverRole,
    serverHost: sanitizeHostOnly(safeBaseUrl || input.baseUrl),
    backendUrl: safeBaseUrl || undefined,
    endpoint: safeEndpoint,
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
    reachedBackend,
    failureSource,
    responseBody: safeBody || undefined,
    userMessage: safeUserMessage || undefined,
  };

  memoryDiagnosticEntries.push(entry);
  if (memoryDiagnosticEntries.length > MAX_DIAGNOSTIC_LINES) {
    memoryDiagnosticEntries.splice(0, memoryDiagnosticEntries.length - MAX_DIAGNOSTIC_LINES);
  }

  // Persist structured error diagnostics (last 20 errors) without overwriting legacy log
  if (entry.errorCategory !== 'ok' && entry.errorCategory !== 'CANCELLED') {
    const storedErrors = loadStoredErrorDiagnostics();
    storedErrors.push(entry);
    saveStoredErrorDiagnostics(storedErrors);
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

function normalizeErrorCodeToken(raw: string): NetworkErrorCode | 'ok' {
  const upper = raw.trim().toUpperCase();
  const known: NetworkErrorCode[] = [
    'OFFLINE',
    'DNS_FAILURE',
    'CONNECT_TIMEOUT',
    'READ_TIMEOUT',
    'CONNECTION_RESET',
    'SERVER_SLEEPING',
    'HTTP_CLIENT_ERROR',
    'HTTP_SERVER_ERROR',
    'SSL_ERROR',
    'CANCELLED',
    'STREAM_INTERRUPTED',
    'CONFIG_MISSING',
    'UNKNOWN',
  ];
  if (upper === 'OK') return 'ok';
  if (known.includes(upper as NetworkErrorCode)) return upper as NetworkErrorCode;
  return 'UNKNOWN';
}

function parseOriginHintToken(raw: string): NetworkOriginHint {
  const lower = raw.trim().toLowerCase();
  const known: NetworkOriginHint[] = [
    'android_app',
    'dns',
    'mobile_connectivity',
    'render_startup',
    'backend_processing',
    'download_streaming',
    'unknown',
  ];
  return known.includes(lower as NetworkOriginHint) ? (lower as NetworkOriginHint) : 'unknown';
}

function parseFailureSourceToken(raw: string): FailureSource {
  const lower = raw.trim().toLowerCase();
  if (lower === 'omnidrop backend') return 'OmniDrop backend';
  if (lower === 'external video platform') return 'external video platform';
  if (lower === 'network connection') return 'network connection';
  return 'unknown';
}

export function parseLegacyDiagnosticLines(rawLog: string): NetworkDiagnosticEntry[] {
  if (!rawLog || !rawLog.trim()) return [];
  const lines = rawLog
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const parsed: NetworkDiagnosticEntry[] = [];
  for (const line of lines) {
    const parts = line.split('|').map((p) => p.trim());
    if (parts.length < 8) continue;

    const timePart = parts[0] || '';
    const serverPart = parts[1] || 'server';
    const [serverRoleRaw, hostRaw] = serverPart.includes(':')
      ? serverPart.split(/:(.+)/)
      : ['primary', serverPart];
    const serverRole: 'primary' | 'backup' = serverRoleRaw === 'backup' ? 'backup' : 'primary';
    const serverHost = (hostRaw || 'configured').trim();

    const methodEndpoint = (parts[2] || 'GET /').split(/\s+/);
    const method = (methodEndpoint[0] || 'GET').toUpperCase();
    const endpoint = sanitizePathOnly(methodEndpoint.slice(1).join(' ') || '/');

    const transport = (parts[3] || 'unknown').toLowerCase();
    const statusRaw = parts[4] || 'ERR';
    const statusNum = /^\d{3}$/.test(statusRaw) ? Number(statusRaw) : null;

    const timingPart = parts[5] || '';
    const connectMatch = timingPart.match(/c:(\d+)ms/i);
    const ttfbMatch = timingPart.match(/ttfb:(\d+)ms/i);
    const totMatch = timingPart.match(/tot:(\d+)ms/i);

    const retryPart = parts[6] || '';
    const retryMatch = retryPart.match(/r:(\d+)/i);
    const failoverUsed = /\bFO\b/.test(retryPart);

    const errorCategory = normalizeErrorCodeToken(parts[7] || 'UNKNOWN');
    if (errorCategory === 'ok' || errorCategory === 'CANCELLED') continue;

    const serverStateRaw = (parts[8] || 'unknown').toLowerCase();
    const serverState: 'sleeping' | 'awake' | 'unknown' =
      serverStateRaw === 'sleeping' || serverStateRaw === 'awake' ? serverStateRaw : 'unknown';

    const ninth = parts[9] || '';
    const originHint = parseOriginHintToken(ninth);

    // Optional enriched metadata appended in parts[10+] or native detail in parts[9]
    let backendUrl: string | undefined;
    let reachedBackend: boolean | undefined = statusNum !== null && statusNum > 0;
    let failureSource: FailureSource | undefined;
    let responseBody: string | undefined;
    let userMessage: string | undefined;

    const extraJoined = parts.slice(10).join(' | ');
    if (extraJoined) {
      const kvItems = extraJoined.split(';').map((s) => s.trim()).filter(Boolean);
      for (const kv of kvItems) {
        const eqIdx = kv.indexOf('=');
        if (eqIdx <= 0) continue;
        const k = kv.slice(0, eqIdx).trim().toLowerCase();
        const v = kv.slice(eqIdx + 1).trim();
        if (k === 'url' && v) backendUrl = sanitizeBackendUrlForLog(v);
        else if (k === 'reached') reachedBackend = v.toLowerCase() === 'yes' || v.toLowerCase() === 'true';
        else if (k === 'source' && v) failureSource = parseFailureSourceToken(v);
        else if (k === 'body' && v) responseBody = sanitizeDiagnosticBody(v);
        else if (k === 'msg' && v) userMessage = redactDiagnosticSecrets(v);
      }
    }

    // Native Kotlin logs put the friendly detail text in parts[9] when it is not an originHint token
    if (!userMessage && ninth && originHint === 'unknown' && ninth.toLowerCase() !== 'unknown' && ninth !== 'OK') {
      userMessage = redactDiagnosticSecrets(ninth);
    }

    const inferredBackendUrl =
      backendUrl || (serverHost && serverHost !== 'relative' && serverHost !== 'configured' && serverHost !== 'server'
        ? `https://${serverHost}`
        : undefined);

    const finalFailureSource =
      failureSource && failureSource !== 'unknown'
        ? failureSource
        : inferFailureSource({
            code: errorCategory,
            status: statusNum,
            endpoint,
            responseBody,
            message: userMessage,
          });

    parsed.push({
      timestamp: timePart.includes('T') ? timePart : `${new Date().toISOString().slice(0, 10)}T${timePart || '00:00:00'}.000Z`,
      serverRole,
      serverHost,
      backendUrl: inferredBackendUrl,
      endpoint,
      method,
      transport,
      connectDurationMs: connectMatch ? Number(connectMatch[1]) : undefined,
      ttfbMs: ttfbMatch ? Number(ttfbMatch[1]) : undefined,
      totalDurationMs: totMatch ? Number(totMatch[1]) : 0,
      status: statusNum,
      retryCount: retryMatch ? Number(retryMatch[1]) : 0,
      failoverUsed,
      errorCategory,
      serverState,
      originHint,
      reachedBackend,
      failureSource: finalFailureSource,
      responseBody,
      userMessage:
        userMessage ||
        (statusNum !== null && statusNum > 0
          ? formatFriendlyHttpError(statusNum, { endpoint, responseBody }).message
          : formatErrorCategoryLabel({ errorCategory, status: statusNum })),
    });
  }
  return parsed;
}

function diagnosticDedupKey(e: NetworkDiagnosticEntry): string {
  const sec = (e.timestamp || '').slice(11, 19);
  return `${sec}|${e.method}|${e.backendUrl || e.serverHost}|${e.endpoint}|${e.status ?? 'ERR'}|${e.errorCategory}`;
}

export function getRecentErrorDiagnostics(limit: number = MAX_ERROR_DIAGNOSTICS): NetworkDiagnosticEntry[] {
  const stored = loadStoredErrorDiagnostics();
  const memErrors = memoryDiagnosticEntries.filter(
    (e) => e.errorCategory !== 'ok' && e.errorCategory !== 'CANCELLED'
  );
  const seen = new Map<string, { entry: NetworkDiagnosticEntry; order: number }>();
  let order = 0;
  for (const entry of [...memErrors, ...stored]) {
    const key = diagnosticDedupKey(entry);
    const prev = seen.get(key);
    if (!prev) {
      seen.set(key, { entry, order: order++ });
    } else if ((!prev.entry.responseBody && entry.responseBody) || (!prev.entry.backendUrl && entry.backendUrl)) {
      // Keep original order position when enriching an existing entry
      seen.set(key, { entry, order: prev.order });
    }
  }
  return Array.from(seen.values())
    .sort((a, b) => {
      const cmp = (b.entry.timestamp || '').localeCompare(a.entry.timestamp || '');
      return cmp !== 0 ? cmp : b.order - a.order;
    })
    .slice(0, Math.max(1, limit))
    .map((item) => item.entry);
}

export function mergeErrorDiagnostics(
  structuredEntries: NetworkDiagnosticEntry[],
  legacyLogText: string,
  limit: number = MAX_ERROR_DIAGNOSTICS
): NetworkDiagnosticEntry[] {
  const legacyEntries = parseLegacyDiagnosticLines(legacyLogText);
  const seen = new Map<string, NetworkDiagnosticEntry>();
  // Insert legacy first so richer structured entries overwrite matching keys
  for (const entry of legacyEntries) {
    seen.set(diagnosticDedupKey(entry), entry);
  }
  for (const entry of structuredEntries) {
    if (entry.errorCategory === 'ok' || entry.errorCategory === 'CANCELLED') continue;
    const key = diagnosticDedupKey(entry);
    const prev = seen.get(key);
    if (!prev || (!prev.responseBody && entry.responseBody) || (!prev.userMessage && entry.userMessage) || entry.backendUrl) {
      seen.set(key, entry);
    }
  }
  return Array.from(seen.values())
    .sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''))
    .slice(0, Math.max(1, limit));
}

export function formatDiagnosticsReport(entries: NetworkDiagnosticEntry[]): string {
  const header = [
    'OmniDrop Connection Diagnostics',
    `Generated: ${new Date().toISOString()}`,
    `Errors shown: ${entries.length} (last ${MAX_ERROR_DIAGNOSTICS} max)`,
  ];
  if (entries.length === 0) {
    return [...header, '', 'No network or download errors recorded.'].join('\n');
  }
  const blocks = entries.map((e, idx) => {
    const target = `${e.method} ${e.backendUrl ? `${e.backendUrl}${e.endpoint}` : e.endpoint}`;
    const statusText = e.status !== null ? `HTTP ${e.status}` : formatErrorCategoryLabel(e);
    const reached = e.reachedBackend ? 'Yes' : 'No';
    const lines = [
      `#${idx + 1} [${e.timestamp}] ${statusText} (${e.errorCategory})`,
      `  Message: ${redactDiagnosticSecrets(e.userMessage || formatErrorCategoryLabel(e))}`,
      `  Request: ${target}`,
      `  Network: ${formatDiagnosticTransportLabel(e.transport)} | Reached backend: ${reached}`,
      `  Source: ${e.failureSource || 'unknown'} | Duration: ${e.totalDurationMs}ms | Retries: ${e.retryCount}`,
    ];
    if (e.responseBody) {
      lines.push(`  Response: ${sanitizeDiagnosticBody(e.responseBody)}`);
    }
    return lines.join('\n');
  });
  return [...header, '', ...blocks].join('\n\n');
}

export function getRecentNetworkDiagnostics(): NetworkDiagnosticEntry[] {
  return [...memoryDiagnosticEntries];
}

export function clearMemoryNetworkDiagnostics(): void {
  memoryDiagnosticEntries.length = 0;
}

