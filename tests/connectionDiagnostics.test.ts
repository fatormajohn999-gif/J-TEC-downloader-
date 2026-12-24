import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AppSettings } from '../src/types';
import {
  sanitizeBackendUrlForLog,
  sanitizeDiagnosticBody,
  inferFailureSource,
  formatFriendlyHttpError,
  formatDiagnosticTransportLabel,
  formatErrorCategoryLabel,
  recordClientNetworkDiagnostic,
  getRecentErrorDiagnostics,
  parseLegacyDiagnosticLines,
  mergeErrorDiagnostics,
  formatDiagnosticsReport,
  clearMemoryNetworkDiagnostics,
} from '../src/services/networkReliability';
import {
  fetchVideoInfo,
  downloadVideoFile,
  testDirectBackendConnection,
  OmniDropNetworkError,
} from '../src/services/api';

function makeLocalStorageMock() {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    get length() {
      return store.size;
    },
  } as Storage;
}

const SETTINGS: AppSettings = {
  gatewayUrl: '',
  backendUrl: 'https://my-backend.onrender.com',
  apiKey: 'top-secret-api-key-12345',
  backupBackendUrl: '',
  backupApiKey: '',
  autoSwitchToBackup: false,
  defaultQuality: 'best',
  floatingBubbleEnabled: false,
  persistentNotificationEnabled: false,
  autoDetectClipboard: false,
  autoDownloadOnPaste: false,
  autoPlayNext: false,
  repeatMode: 'off',
  floatingSide: 'right',
  floatingShowMs: false,
  floatingAutoClear: false,
  floatingVibrate: false,
  floatingHideInsideApp: true,
  autoCheckUpdates: false,
  dataSaver: false,
  mobileDataPromptMb: 'off',
  fallbackToBestQuality: true,
  fileNameStyle: 'title_platform',
  notifyDownloadFinish: false,
  notifyDownloadFail: false,
};

test.beforeEach(() => {
  (globalThis as any).localStorage = makeLocalStorageMock();
  clearMemoryNetworkDiagnostics();
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { onLine: true, connection: { type: 'cellular' } },
  });
});

test('caps stored error diagnostics at the last 20 errors and preserves legacy log', () => {
  for (let i = 1; i <= 25; i++) {
    recordClientNetworkDiagnostic({
      serverRole: 'primary',
      baseUrl: 'https://my-backend.onrender.com',
      endpoint: `/item-${i}`,
      method: 'POST',
      transport: i % 2 === 0 ? 'wifi' : 'cellular',
      totalDurationMs: 100 + i,
      status: 500,
      retryCount: 0,
      failoverUsed: false,
      errorCategory: 'HTTP_SERVER_ERROR',
      serverState: 'awake',
      userMessage: `Failure #${i}`,
    });
  }

  const errors = getRecentErrorDiagnostics(20);
  assert.equal(errors.length, 20);
  assert.equal(errors[0].endpoint, '/item-25');
  assert.equal(errors[19].endpoint, '/item-6');

  const legacyRaw = localStorage.getItem('omnidrop_network_log') || '';
  assert.ok(legacyRaw.includes('/item-25'), 'Legacy omnidrop_network_log must be preserved');
});

test('strips credentials, query strings, and fragments from backend URL', () => {
  const sanitized = sanitizeBackendUrlForLog(
    'https://admin:hunter2@my-backend.onrender.com:8443/v1/?api_key=SECRET&token=ABC#frag'
  );
  assert.equal(sanitized, 'https://my-backend.onrender.com:8443/v1');
  assert.ok(!sanitized.includes('hunter2'));
  assert.ok(!sanitized.includes('SECRET'));
  assert.ok(!sanitized.includes('ABC'));
});

test('scrubs secrets and summarizes HTML response bodies safely', () => {
  const secretJson = JSON.stringify({
    error: 'Unauthorized',
    apiKey: 'sk-live-secret-999',
    authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.secret',
    password: 'my-password-123',
    cookie: 'session=abc123xyz',
  });
  const scrubbed = sanitizeDiagnosticBody(secretJson, 'application/json');
  assert.ok(!scrubbed.includes('sk-live-secret-999'));
  assert.ok(!scrubbed.includes('eyJhbGciOiJIUzI1NiJ9'));
  assert.ok(!scrubbed.includes('my-password-123'));
  assert.ok(!scrubbed.includes('abc123xyz'));

  const html404 = '<!DOCTYPE html><html><head><title>Error</title></head><body><pre>Cannot POST /download</pre></body></html>';
  assert.equal(sanitizeDiagnosticBody(html404, 'text/html; charset=utf-8'), 'Cannot POST /download');

  const plainHtml = '<!DOCTYPE html><html><body><div>Big error dump</div></body></html>';
  assert.equal(sanitizeDiagnosticBody(plainHtml, 'text/html'), '[HTML response omitted]');
});

test('produces useful messages and failure sources for HTTP 400/401/403/404/429/500/502/503/504', () => {
  const codes = [400, 401, 403, 404, 429, 500, 502, 503, 504];
  for (const status of codes) {
    const res = formatFriendlyHttpError(status, { endpoint: '/download' });
    assert.notEqual(res.message.trim(), String(status));
    assert.ok(res.message.length > 15, `Expected descriptive message for HTTP ${status}`);
  }

  // Express HTML 404 -> OmniDrop backend
  const backend404 = formatFriendlyHttpError(404, {
    endpoint: '/download',
    contentType: 'text/html',
    responseBody: '<!DOCTYPE html><html><body><pre>Cannot POST /download</pre></body></html>',
  });
  assert.equal(backend404.failureSource, 'OmniDrop backend');
  assert.ok(backend404.message.toLowerCase().includes('endpoint'));

  // yt-dlp video deleted 404 -> external video platform
  const platform404 = formatFriendlyHttpError(404, {
    endpoint: '/info',
    contentType: 'application/json',
    detail: 'ERROR: [TikTok] Video not found or deleted',
    responseBody: '{"detail":"ERROR: [TikTok] Video not found or deleted"}',
  });
  assert.equal(platform404.failureSource, 'external video platform');
  assert.ok(platform404.message.toLowerCase().includes('video'));

  // 401 -> OmniDrop backend
  const auth401 = formatFriendlyHttpError(401, { endpoint: '/download' });
  assert.equal(auth401.failureSource, 'OmniDrop backend');

  // 403 private video -> external video platform
  const private403 = formatFriendlyHttpError(403, {
    endpoint: '/info',
    detail: 'This YouTube video is private',
  });
  assert.equal(private403.failureSource, 'external video platform');

  // 403 bad API key -> OmniDrop backend
  const key403 = formatFriendlyHttpError(403, {
    endpoint: '/download',
    detail: 'Invalid API key',
  });
  assert.equal(key403.failureSource, 'OmniDrop backend');

  // 429 platform rate limit -> external video platform
  const rate429 = formatFriendlyHttpError(429, {
    endpoint: '/info',
    detail: 'YouTube rate limit exceeded, try again later',
  });
  assert.equal(rate429.failureSource, 'external video platform');

  // 500/502/503/504 -> OmniDrop backend
  assert.equal(formatFriendlyHttpError(500, { endpoint: '/download' }).failureSource, 'OmniDrop backend');
  assert.equal(formatFriendlyHttpError(502, { endpoint: '/health' }).failureSource, 'OmniDrop backend');
  assert.equal(formatFriendlyHttpError(503, { endpoint: '/download' }).failureSource, 'OmniDrop backend');
  assert.equal(formatFriendlyHttpError(504, { endpoint: '/info' }).failureSource, 'OmniDrop backend');
});

test('distinguishes connection timeout, DNS failure, read timeout, and server errors separately', () => {
  assert.equal(formatErrorCategoryLabel({ errorCategory: 'CONNECT_TIMEOUT', status: null }), 'Connection timeout');
  assert.equal(formatErrorCategoryLabel({ errorCategory: 'DNS_FAILURE', status: null }), 'DNS failure');
  assert.equal(formatErrorCategoryLabel({ errorCategory: 'READ_TIMEOUT', status: null }), 'Read timeout');
  assert.equal(formatErrorCategoryLabel({ errorCategory: 'HTTP_SERVER_ERROR', status: 500 }), 'Server error (500)');
  assert.equal(inferFailureSource({ code: 'DNS_FAILURE', status: null }), 'network connection');
  assert.equal(inferFailureSource({ code: 'CONNECT_TIMEOUT', status: null }), 'network connection');
  assert.equal(inferFailureSource({ code: 'READ_TIMEOUT', status: null }), 'OmniDrop backend');
  assert.equal(formatDiagnosticTransportLabel('cellular'), 'Cellular data');
  assert.equal(formatDiagnosticTransportLabel('wifi'), 'Wi-Fi');
});

test('records exact backend URL, response body, reachedBackend, transport, and source on download 404', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    return new Response(
      '<!DOCTYPE html><html><body><pre>Cannot POST /download</pre></body></html>',
      { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
    );
  }) as typeof fetch;

  try {
    await assert.rejects(
      () => downloadVideoFile('https://www.tiktok.com/@u/video/1', 'best', 'Clip', SETTINGS, undefined, { maxAttempts: 1 }),
      (err: unknown) => {
        assert.ok(err instanceof OmniDropNetworkError);
        assert.equal(err.status, 404);
        assert.ok(err.message.includes('Backend endpoint'));
        return true;
      }
    );
    const [latest] = getRecentErrorDiagnostics(1);
    assert.equal(latest.backendUrl, 'https://my-backend.onrender.com');
    assert.equal(latest.endpoint, '/download');
    assert.equal(latest.status, 404);
    assert.equal(latest.transport, 'cellular');
    assert.equal(latest.reachedBackend, true);
    assert.equal(latest.failureSource, 'OmniDrop backend');
    assert.equal(latest.responseBody, 'Cannot POST /download');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('records testDirectBackendConnection failures including DNS failure (reachedBackend = false)', async () => {
  const result = await testDirectBackendConnection('https://missing-host.example.com', {
    maxWakeDurationMs: 100,
    isNative: false,
    isOfflineFn: () => false,
    fetchImpl: (async () => {
      const e = new Error('getaddrinfo ENOTFOUND missing-host.example.com');
      (e as any).cause = { code: 'ENOTFOUND' };
      throw e;
    }) as typeof fetch,
  });
  assert.equal(result.ok, false);
  assert.equal(result.state, 'dns_failure');
  const [latest] = getRecentErrorDiagnostics(1);
  assert.equal(latest.errorCategory, 'DNS_FAILURE');
  assert.equal(latest.reachedBackend, false);
  assert.equal(latest.failureSource, 'network connection');
  assert.equal(latest.backendUrl, 'https://missing-host.example.com');
  assert.equal(latest.endpoint, '/health');
});

test('preserves and merges legacy pipe-delimited logs with structured error records', () => {
  const legacyLog = [
    '10:15:22 | primary:old-host.onrender.com | POST /download | wifi | 500 | c:120ms ttfb:450ms tot:900ms | r:0 - | HTTP_SERVER_ERROR | awake | backend_processing',
    '10:16:00 | primary:new-host.onrender.com | POST /info | cellular | 404 | c:80ms ttfb:210ms tot:290ms | r:0 - | HTTP_CLIENT_ERROR | awake | Video not found | url=https://new-host.onrender.com ; reached=yes ; source=external video platform ; body=detail: Video deleted',
  ].join('\n');

  const parsed = parseLegacyDiagnosticLines(legacyLog);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].transport, 'wifi');
  assert.equal(parsed[0].status, 500);
  assert.equal(parsed[0].reachedBackend, true);
  assert.equal(parsed[1].failureSource, 'external video platform');
  assert.equal(parsed[1].responseBody, 'detail: Video deleted');

  const merged = mergeErrorDiagnostics(getRecentErrorDiagnostics(20), legacyLog, 20);
  assert.equal(merged.length, 2);
});

test('formatDiagnosticsReport produces secret-free copyable diagnostics text', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    return new Response(
      JSON.stringify({
        detail: 'Invalid api_key=top-secret-api-key-12345 Authorization: Bearer supersecret999',
      }),
      { status: 401, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    await assert.rejects(() =>
      fetchVideoInfo('https://www.tiktok.com/@u/video/2', SETTINGS, { maxRetriesPerServer: 0 })
    );
    const report = formatDiagnosticsReport(getRecentErrorDiagnostics(20));
    assert.ok(report.includes('OmniDrop Connection Diagnostics'));
    assert.ok(report.includes('HTTP 401'));
    assert.ok(report.includes('https://my-backend.onrender.com/info'));
    assert.ok(report.includes('Cellular data'));
    assert.ok(report.includes('Reached backend: Yes'));
    assert.ok(report.includes('OmniDrop backend'));
    assert.ok(!report.includes('top-secret-api-key-12345'));
    assert.ok(!report.includes('supersecret999'));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('STRUCTURAL: SettingsScreen exposes Connection Diagnostics and Copy Diagnostics without Developer Page', () => {
  const settingsSrc = fs.readFileSync(path.resolve('src/components/SettingsScreen.tsx'), 'utf8');
  assert.ok(settingsSrc.includes('Connection Diagnostics'));
  assert.ok(settingsSrc.includes('Copy Diagnostics'));
  assert.ok(settingsSrc.includes('getRecentErrorDiagnostics(20)'));
  assert.ok(settingsSrc.includes('VideoDownloader.getNetworkLog()'));
  assert.ok(settingsSrc.includes('mergeErrorDiagnostics'));
  assert.ok(!settingsSrc.includes('DeveloperScreen'));

  const kotlinSrc = fs.readFileSync(path.resolve('app/android-native/VideoDownloaderPlugin.kt'), 'utf8');
  assert.ok(kotlinSrc.includes('sanitizeSecretText'));
  assert.ok(kotlinSrc.includes('sanitizeBaseUrlForLog'));
  assert.ok(kotlinSrc.includes('sanitizeResponseBodyForLog'));
  assert.ok(kotlinSrc.includes('inferFailureSource'));
  assert.ok(kotlinSrc.includes('formatFriendlyHttpMessage'));
});
