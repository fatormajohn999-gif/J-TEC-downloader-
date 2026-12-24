import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AppSettings } from '../src/types';
import {
  OmniDropNetworkError,
  MovingWindowSpeedTracker,
  shouldTriggerServerWake,
  classifyHttpStatus,
  classifyRawError,
  computeBackoffDelayMs,
  getRecentNetworkDiagnostics,
  clearMemoryNetworkDiagnostics,
  formatDiagnosticLine,
  recordClientNetworkDiagnostic,
} from '../src/services/networkReliability';
import {
  fetchVideoInfo,
  downloadVideoFile,
  wakeUpServerUntilReady,
  resolveEffectiveQuality,
  setStickyActiveServer,
} from '../src/services/api';

const BASE_SETTINGS: AppSettings = {
  gatewayUrl: 'https://primary-sim.example.com',
  backendUrl: 'https://primary-sim.example.com',
  apiKey: 'secret-primary-api-key-DO-NOT-LOG',
  backupBackendUrl: 'https://backup-sim.example.com',
  backupApiKey: 'secret-backup-api-key-DO-NOT-LOG',
  autoSwitchToBackup: true,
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

function makeInfoJson(title = 'Simulated Video') {
  return {
    type: 'video',
    title,
    thumbnail: 'https://cdn.example.com/thumb.jpg',
    duration: 42,
    uploader: 'TestCreator',
    qualities: ['best', '720p', 'audio'],
    platform: 'tiktok',
  };
}

function setSimulatedNetwork(opts: { onLine: boolean; type?: 'wifi' | 'cellular' | 'ethernet' | 'unknown' }) {
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      onLine: opts.onLine,
      connection: opts.type ? { type: opts.type, saveData: false } : undefined,
    },
  });
}

test.beforeEach(() => {
  (globalThis as any).localStorage = makeLocalStorageMock();
  setStickyActiveServer('primary');
  clearMemoryNetworkDiagnostics();
  setSimulatedNetwork({ onLine: true, type: 'cellular' });
});

test('SIMULATED: fast Wi-Fi video inspection succeeds on first attempt', async () => {
  setSimulatedNetwork({ onLine: true, type: 'wifi' });
  let calls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls++;
    return new Response(JSON.stringify(makeInfoJson('Fast Wi-Fi Clip')), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const info = await fetchVideoInfo('https://www.tiktok.com/@user/video/123456', BASE_SETTINGS);
    assert.equal(info.title, 'Fast Wi-Fi Clip');
    assert.equal(calls, 1);
    const diags = getRecentNetworkDiagnostics();
    assert.equal(diags.length, 1);
    assert.equal(diags[0].transport, 'wifi');
    assert.equal(diags[0].serverState, 'awake');
    assert.equal(diags[0].errorCategory, 'ok');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('SIMULATED: slow mobile internet (high latency) completes within mobile timeout', async () => {
  setSimulatedNetwork({ onLine: true, type: 'cellular' });
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    await new Promise((r) => setTimeout(r, 80));
    return new Response(JSON.stringify(makeInfoJson('Slow Cellular Clip')), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const info = await fetchVideoInfo('https://www.tiktok.com/@user/video/234567', BASE_SETTINGS, {
      timeoutMs: 500,
      maxRetriesPerServer: 1,
      baseRetryDelayMs: 10,
      maxRetryDelayMs: 20,
    });
    assert.equal(info.title, 'Slow Cellular Clip');
    assert.equal(getRecentNetworkDiagnostics()[0].transport, 'cellular');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('SIMULATED: temporary packet loss during inspection retries and recovers', async () => {
  let attempts = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    attempts++;
    if (attempts === 1) {
      throw new TypeError('connection reset by peer');
    }
    return new Response(JSON.stringify(makeInfoJson('Recovered Clip')), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    // Single server so retry happens on same server instead of immediate backup failover
    const singleSettings: AppSettings = { ...BASE_SETTINGS, backupBackendUrl: '', autoSwitchToBackup: false };
    const info = await fetchVideoInfo('https://www.tiktok.com/@user/video/345678', singleSettings, {
      maxRetriesPerServer: 2,
      baseRetryDelayMs: 10,
      maxRetryDelayMs: 20,
    });
    assert.equal(info.title, 'Recovered Clip');
    assert.equal(attempts, 2);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('SIMULATED: DNS failure on configured backend fails cleanly without silent backup failover', async () => {
  const calledUrls: string[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calledUrls.push(url);
    const dnsErr = new Error('getaddrinfo ENOTFOUND primary-sim.example.com');
    (dnsErr as any).cause = { code: 'ENOTFOUND' };
    throw dnsErr;
  }) as typeof fetch;

  try {
    await assert.rejects(
      () =>
        fetchVideoInfo('https://www.tiktok.com/@user/video/456789', BASE_SETTINGS, {
          maxRetriesPerServer: 2,
          baseRetryDelayMs: 10,
          maxRetryDelayMs: 20,
        }),
      (err: unknown) => {
        assert.ok(err instanceof OmniDropNetworkError);
        assert.equal(err.code, 'DNS_FAILURE');
        return true;
      }
    );
    assert.ok(calledUrls.length >= 1);
    assert.ok(calledUrls.every((u) => u.includes('primary-sim.example.com')));
    assert.ok(calledUrls.every((u) => !u.includes('backup-sim.example.com')));
    const diags = getRecentNetworkDiagnostics();
    assert.equal(diags[0].errorCategory, 'DNS_FAILURE');
    assert.equal(diags[0].failoverUsed, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('SIMULATED: sleeping server returns 502/503/504 then wakes with status messages', async () => {
  const statuses: string[] = [];
  let healthAttempt = 0;
  const woke = await wakeUpServerUntilReady(
    BASE_SETTINGS,
    undefined,
    {
      maxAttempts: 6,
      maxDurationMs: 5000,
      baseDelayMs: 10,
      maxDelayMs: 30,
      onStatus: (s) => statuses.push(`${s.phase}:${s.message}`),
      healthCheckFn: async () => {
        healthAttempt++;
        if (healthAttempt === 1) {
          return { ok: false, latencyMs: 120, error: 'HTTP 502', errorCode: 'SERVER_SLEEPING', serverState: 'sleeping' };
        }
        if (healthAttempt === 2) {
          return { ok: false, latencyMs: 140, error: 'HTTP 503', errorCode: 'SERVER_SLEEPING', serverState: 'sleeping' };
        }
        if (healthAttempt === 3) {
          return { ok: false, latencyMs: 150, error: 'HTTP 504', errorCode: 'SERVER_SLEEPING', serverState: 'sleeping' };
        }
        return { ok: true, latencyMs: 90, serverRole: 'primary', serverState: 'awake' };
      },
    }
  );
  assert.equal(woke, true);
  assert.equal(healthAttempt, 4);
  assert.ok(statuses.some((s) => s.includes('Connecting to server.')));
  assert.ok(statuses.some((s) => s.includes('Server is waking up.')));
  assert.ok(statuses.some((s) => s.includes('Connection established.')));
});

test('SIMULATED: read timeout on /info throws structured READ_TIMEOUT that triggers wake-up', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    return new Promise((_resolve, reject) => {
      const onAbort = () => {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        reject(err);
      };
      if (init?.signal?.aborted) {
        onAbort();
        return;
      }
      init?.signal?.addEventListener('abort', onAbort, { once: true });
    });
  }) as typeof fetch;

  try {
    const singleSettings: AppSettings = { ...BASE_SETTINGS, backupBackendUrl: '', autoSwitchToBackup: false };
    await assert.rejects(
      () =>
        fetchVideoInfo('https://www.tiktok.com/@user/video/567890', singleSettings, {
          timeoutMs: 30,
          maxRetriesPerServer: 0,
        }),
      (err: unknown) => {
        assert.ok(err instanceof OmniDropNetworkError);
        assert.equal(err.code, 'READ_TIMEOUT');
        assert.equal(shouldTriggerServerWake(err), true);
        return true;
      }
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('SIMULATED: permanent 4xx error is NOT retried', async () => {
  let calls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls++;
    return new Response(JSON.stringify({ detail: 'Video is private' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    await assert.rejects(
      () =>
        fetchVideoInfo('https://www.tiktok.com/@user/video/678901', BASE_SETTINGS, {
          maxRetriesPerServer: 3,
          baseRetryDelayMs: 5,
        }),
      (err: unknown) => {
        assert.ok(err instanceof OmniDropNetworkError);
        assert.equal(err.code, 'HTTP_CLIENT_ERROR');
        assert.equal(err.status, 403);
        assert.equal(shouldTriggerServerWake(err), false);
        return true;
      }
    );
    assert.equal(calls, 1, '403 error must not be retried or failed over');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('SIMULATED: configured backend down fails cleanly without infinite loop or backup failover', async () => {
  const calledUrls: string[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calledUrls.push(String(input));
    return new Response('Bad Gateway', { status: 502 });
  }) as typeof fetch;

  try {
    await assert.rejects(
      () =>
        fetchVideoInfo('https://www.tiktok.com/@user/video/789012', BASE_SETTINGS, {
          maxRetriesPerServer: 1,
          baseRetryDelayMs: 5,
          maxRetryDelayMs: 10,
        }),
      (err: unknown) => {
        assert.ok(err instanceof OmniDropNetworkError);
        assert.equal(err.code, 'SERVER_SLEEPING');
        assert.equal(err.status, 502);
        return true;
      }
    );
    assert.equal(calledUrls.length, 2); // 2 attempts against single configured backend only
    assert.ok(calledUrls.every((u) => u.includes('primary-sim.example.com')));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('SIMULATED: interruption during download stream does NOT retry mid-stream', async () => {
  let calls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls++;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(64 * 1024));
        setTimeout(() => controller.error(new TypeError('network connection lost')), 10);
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'video/mp4',
        'Content-Length': String(1024 * 1024),
      },
    });
  }) as typeof fetch;

  try {
    await assert.rejects(
      () =>
        downloadVideoFile('https://www.tiktok.com/@user/video/890123', 'best', 'Interrupted Clip', BASE_SETTINGS, undefined, {
          maxAttempts: 3,
          baseRetryDelayMs: 5,
          maxRetryDelayMs: 10,
        }),
      (err: unknown) => {
        assert.ok(err instanceof OmniDropNetworkError);
        assert.equal(err.code, 'STREAM_INTERRUPTED');
        assert.equal(err.retryable, false);
        return true;
      }
    );
    assert.equal(calls, 1, 'Must never automatically retry download after bytes started arriving');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('SIMULATED: user cancellation stops wake-up immediately', async () => {
  const controller = new AbortController();
  let calls = 0;
  const woke = await wakeUpServerUntilReady(BASE_SETTINGS, undefined, {
    maxAttempts: 10,
    baseDelayMs: 200,
    signal: controller.signal,
    healthCheckFn: async () => {
      calls++;
      setTimeout(() => controller.abort(), 15);
      return { ok: false, latencyMs: 20, error: 'HTTP 503', errorCode: 'SERVER_SLEEPING', serverState: 'sleeping' };
    },
  });
  assert.equal(woke, false);
  assert.equal(calls, 1);
});

test('SIMULATED: no internet connection fails immediately as OFFLINE', async () => {
  setSimulatedNetwork({ onLine: false });
  let calls = 0;
  const woke = await wakeUpServerUntilReady(BASE_SETTINGS, undefined, {
    maxAttempts: 5,
    baseDelayMs: 10,
    healthCheckFn: async () => {
      calls++;
      return { ok: false, latencyMs: 5, error: 'No internet', errorCode: 'OFFLINE', serverState: 'unknown' };
    },
  });
  assert.equal(woke, false);
  assert.equal(calls, 1);
});

test('SIMULATED: large file streaming completes and records ok diagnostic', async () => {
  const totalChunks = 8;
  const chunkSize = 256 * 1024; // 2 MB simulated stream
  const progressEvents: number[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    let i = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (i >= totalChunks) {
          controller.close();
          return;
        }
        i++;
        controller.enqueue(new Uint8Array(chunkSize));
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'video/mp4',
        'Content-Length': String(totalChunks * chunkSize),
      },
    });
  }) as typeof fetch;

  try {
    const fileName = await downloadVideoFile(
      'https://www.tiktok.com/@user/video/901234',
      'best',
      'Large Simulated Clip',
      BASE_SETTINGS,
      (pct) => progressEvents.push(pct),
      { maxAttempts: 2 }
    );
    assert.ok(fileName.endsWith('.mp4'));
    assert.ok(progressEvents.includes(100));
    const lastDiag = getRecentNetworkDiagnostics().at(-1);
    assert.equal(lastDiag?.errorCategory, 'ok');
    assert.equal(lastDiag?.status, 200);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('SIMULATED: moving-window speed tracker smooths speed and reports 0 when stalled', () => {
  const tracker = new MovingWindowSpeedTracker(3000);
  tracker.record(1024 * 1024, 1000);
  tracker.record(2 * 1024 * 1024, 2000);
  const speed1 = tracker.getSpeedMbps(2000);
  assert.ok(speed1 > 0.9 && speed1 < 1.1, `Expected ~1 MB/s, got ${speed1}`);
  assert.equal(tracker.isStalled(3000, 4000), false);
  // Simulate 5-second stall
  assert.equal(tracker.getSpeedMbps(7000), 0);
  assert.equal(tracker.isStalled(7000, 4000), true);
});

test('SIMULATED: cellular never blocked; dataSaver caps only when explicitly enabled', () => {
  const withoutDataSaver = resolveEffectiveQuality('1080p', false, true);
  assert.equal(withoutDataSaver.effectiveQuality, '1080p');
  assert.equal(withoutDataSaver.cappedByDataSaver, false);

  const withDataSaver = resolveEffectiveQuality('1080p', true, true);
  assert.equal(withDataSaver.effectiveQuality, '720p');
  assert.equal(withDataSaver.cappedByDataSaver, true);

  const wifiWithDataSaver = resolveEffectiveQuality('1080p', true, false);
  assert.equal(wifiWithDataSaver.effectiveQuality, '1080p');
});

test('SIMULATED: diagnostics never contain API keys or secrets', () => {
  const entry = recordClientNetworkDiagnostic({
    serverRole: 'primary',
    baseUrl: 'https://primary-sim.example.com?apiKey=secret-primary-api-key-DO-NOT-LOG',
    endpoint: '/info?token=should-be-stripped',
    method: 'POST',
    transport: 'cellular',
    connectDurationMs: 420,
    ttfbMs: 880,
    totalDurationMs: 1200,
    status: 503,
    retryCount: 1,
    failoverUsed: false,
    errorCategory: 'SERVER_SLEEPING',
    serverState: 'sleeping',
  });
  const line = formatDiagnosticLine(entry);
  assert.ok(!line.includes('secret-primary-api-key-DO-NOT-LOG'));
  assert.ok(!line.includes('should-be-stripped'));
  assert.ok(line.includes('cellular'));
  assert.ok(line.includes('c:420ms'));
  assert.ok(line.includes('ttfb:880ms'));
  assert.ok(line.includes('SERVER_SLEEPING'));
  assert.ok(line.includes('render_startup'));
});

test('SIMULATED: backoff grows exponentially with bounded jitter', () => {
  const d1 = computeBackoffDelayMs(1, { baseMs: 1000, maxMs: 8000, jitterRatio: 0, randomFn: () => 0.5 });
  const d2 = computeBackoffDelayMs(2, { baseMs: 1000, maxMs: 8000, jitterRatio: 0, randomFn: () => 0.5 });
  const d3 = computeBackoffDelayMs(3, { baseMs: 1000, maxMs: 8000, jitterRatio: 0, randomFn: () => 0.5 });
  assert.ok(d2 > d1 && d3 > d2);
  const dMax = computeBackoffDelayMs(10, { baseMs: 1000, maxMs: 5000, jitterRatio: 0, randomFn: () => 0.5 });
  assert.equal(dMax, 5000);
  assert.equal(classifyHttpStatus(502), 'SERVER_SLEEPING');
  assert.equal(classifyHttpStatus(404), 'HTTP_CLIENT_ERROR');
  assert.equal(classifyRawError(new Error('certificate verify failed')), 'SSL_ERROR');
});

test('STRUCTURAL: HomeScreen and VideoDownloaderPlugin enforce reliability contracts', () => {
  const homeSource = fs.readFileSync(path.resolve('src/components/HomeScreen.tsx'), 'utf8');
  assert.ok(homeSource.includes('shouldTriggerServerWake(err)'), 'HomeScreen must use structured wake check');
  assert.ok(!homeSource.includes("msg.includes('timeout')"), 'HomeScreen must not rely on fragile timeout string matching');
  assert.ok(homeSource.includes('cachedVideoInfo: videoInfo'), 'HomeScreen must pass cachedVideoInfo to avoid duplicate /info');
  assert.ok(homeSource.includes('handleCancelActive'), 'HomeScreen must expose cancellation handler');

  const kotlinSource = fs.readFileSync(path.resolve('app/android-native/VideoDownloaderPlugin.kt'), 'utf8');
  assert.ok(kotlinSource.includes('fun detectNetworkSnapshot'), 'Kotlin plugin must provide unified NetworkSnapshot helper');
  assert.ok(kotlinSource.includes('fun nativeApiRequest'), 'Kotlin plugin must expose nativeApiRequest for /health and /info');
  assert.ok(kotlinSource.includes('fun cancelDownload'), 'Kotlin plugin must expose cancelDownload');
  assert.ok(kotlinSource.includes('ByteArray(32 * 1024)'), 'Kotlin plugin must use 32 KB streaming buffer');
  assert.ok(kotlinSource.includes('skipInfoPrefetch'), 'Kotlin plugin must support skipping duplicate /info');
  assert.ok(kotlinSource.includes('Blocked insecure redirect from HTTPS to HTTP'), 'Kotlin plugin must block HTTPS->HTTP downgrades');
  assert.ok(!kotlinSource.includes('TrustAll'), 'Kotlin plugin must never disable TLS certificate verification');
  assert.ok(!kotlinSource.includes('ALLOW_ALL_HOSTNAME_VERIFIER'), 'Kotlin plugin must never disable hostname verification');
});
