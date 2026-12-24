import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AppSettings } from '../src/types';
import {
  validateBackendUrl,
  normalizeUrl,
  extractFirstUrl,
  getEffectivePrimaryUrl,
  buildCandidateServers,
  getAuthServerCandidates,
  getStickyActiveServer,
  setStickyActiveServer,
  getActiveServerTarget,
  testDirectBackendConnection,
  fetchVideoInfo,
  downloadVideoFile,
  OmniDropNetworkError,
} from '../src/services/api';

const ROOT = process.cwd();

const SINGLE_SETTINGS: AppSettings = {
  backendUrl: 'https://my-direct-backend.onrender.com',
  gatewayUrl: 'https://old-gateway.example.com',
  backupBackendUrl: 'https://old-backup.example.com',
  apiKey: '',
  backupApiKey: 'legacy-backup-secret',
  autoSwitchToBackup: true,
  keepBackupAwake: true,
  defaultQuality: 'best',
  floatingBubbleEnabled: false,
  persistentNotificationEnabled: false,
  autoDetectClipboard: true,
};

function makeInfoJson(title = 'Direct Video') {
  return {
    type: 'video',
    title,
    thumbnail: '',
    duration: 18,
    uploader: 'Creator',
    qualities: ['best', '720p', 'audio'],
    platform: 'tiktok',
  };
}

test('Scenario 1: Valid backend URL formats pass validation and HTTPS is enforced', () => {
  const httpsRes = validateBackendUrl('https://my-app.onrender.com/');
  assert.equal(httpsRes.valid, true);
  assert.equal(httpsRes.normalizedUrl, 'https://my-app.onrender.com');

  const bareHost = validateBackendUrl('my-app.onrender.com');
  assert.equal(bareHost.valid, true);
  assert.equal(bareHost.normalizedUrl, 'https://my-app.onrender.com');

  const localDev = validateBackendUrl('http://localhost:3000/');
  assert.equal(localDev.valid, true);
  assert.equal(localDev.normalizedUrl, 'http://localhost:3000');

  // Direct backend URL ignores legacy gatewayUrl and backupBackendUrl even if populated
  assert.equal(getEffectivePrimaryUrl(SINGLE_SETTINGS), 'https://my-direct-backend.onrender.com');
  assert.deepEqual(
    buildCandidateServers(SINGLE_SETTINGS).map((c) => c.baseUrl),
    ['https://my-direct-backend.onrender.com']
  );
  assert.deepEqual(
    getAuthServerCandidates(SINGLE_SETTINGS, { isNative: true }).map((c) => c.baseUrl),
    ['https://my-direct-backend.onrender.com']
  );
  setStickyActiveServer('backup');
  assert.equal(getStickyActiveServer(SINGLE_SETTINGS), 'primary');
  assert.equal(getActiveServerTarget(SINGLE_SETTINGS).baseUrl, 'https://my-direct-backend.onrender.com');
});

test('Scenario 2: Invalid backend URLs are rejected without network calls', async () => {
  const badUrls = [
    '',
    '   ',
    'http://insecure.onrender.com',
    'ftp://files.example.com',
    'not-a-hostname',
    'https://user:pass@my-app.onrender.com',
    '://broken',
  ];

  let fetchCalls = 0;
  const mockFetch = (async () => {
    fetchCalls++;
    return new Response('ok', { status: 200 });
  }) as typeof fetch;

  for (const raw of badUrls) {
    const v = validateBackendUrl(raw);
    assert.equal(v.valid, false, `Expected invalid URL: ${raw}`);
    const r = await testDirectBackendConnection(raw, { fetchImpl: mockFetch, isNative: false });
    assert.equal(r.ok, false);
    assert.equal(r.state, 'invalid_url');
  }
  assert.equal(fetchCalls, 0);
});

test('Scenario 3: Render server asleep stops at deadline and reports sleeping status honestly', async () => {
  const statuses: string[] = [];
  let calls = 0;
  const mockFetch = (async () => {
    calls++;
    return new Response('Starting', { status: 503 });
  }) as typeof fetch;

  const result = await testDirectBackendConnection('https://sleepy.onrender.com', {
    fetchImpl: mockFetch,
    isNative: false,
    initialTimeoutMs: 500,
    maxWakeDurationMs: 60,
    baseBackoffMs: 15,
    maxBackoffMs: 25,
    onProgress: (p) => statuses.push(p.state),
  });

  assert.equal(result.ok, false);
  assert.equal(result.state, 'sleeping');
  assert.equal(result.httpStatus, 503);
  assert.ok(calls >= 1);
  assert.ok(statuses.includes('connecting'));
  assert.ok(statuses.includes('waking'));
});

test('Scenario 4: Render server waking up polls with backoff and reports Connected only on 2xx /health', async () => {
  const progressMessages: string[] = [];
  const calledUrls: string[] = [];
  let calls = 0;
  const mockFetch = (async (input: RequestInfo | URL) => {
    calledUrls.push(String(input));
    calls++;
    if (calls === 1) return new Response('Bad Gateway', { status: 502 });
    if (calls === 2) return new Response('Service Unavailable', { status: 503 });
    return new Response(JSON.stringify({ ok: true, apiKeyProtected: false }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  const result = await testDirectBackendConnection('https://waking.onrender.com', {
    fetchImpl: mockFetch,
    isNative: false,
    initialTimeoutMs: 500,
    maxWakeDurationMs: 2000,
    baseBackoffMs: 10,
    maxBackoffMs: 20,
    onProgress: (p) => progressMessages.push(`${p.state}:${p.message}`),
  });

  assert.equal(result.ok, true);
  assert.equal(result.state, 'online');
  assert.equal(result.httpStatus, 200);
  assert.equal(result.attempts, 3);
  assert.equal(result.apiKeyProtected, false);
  assert.ok(calledUrls.every((u) => u === 'https://waking.onrender.com/health'));
  assert.ok(progressMessages.some((m) => m.startsWith('waking:Waking server...')));
});

test('Scenario 5: Server unavailable (DNS failure), offline, and 401 auth error are clearly distinguished', async () => {
  const dnsResult = await testDirectBackendConnection('https://missing.invalid.example', {
    isNative: false,
    maxWakeDurationMs: 500,
    fetchImpl: (async () => {
      const err = new Error('getaddrinfo ENOTFOUND missing.invalid.example');
      (err as any).cause = { code: 'ENOTFOUND' };
      throw err;
    }) as typeof fetch,
  });
  assert.equal(dnsResult.ok, false);
  assert.equal(dnsResult.state, 'dns_failure');
  assert.equal(dnsResult.attempts, 1);

  const offlineResult = await testDirectBackendConnection('https://my-app.onrender.com', {
    isNative: false,
    isOfflineFn: () => true,
    fetchImpl: (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch,
  });
  assert.equal(offlineResult.ok, false);
  assert.equal(offlineResult.state, 'no_internet');
  assert.equal(offlineResult.attempts, 1);

  const authResult = await testDirectBackendConnection('https://locked.onrender.com', {
    isNative: false,
    fetchImpl: (async () => new Response('Unauthorized', { status: 401 })) as typeof fetch,
  });
  assert.equal(authResult.ok, false);
  assert.equal(authResult.state, 'auth_error');
  assert.equal(authResult.httpStatus, 401);
  assert.equal(authResult.attempts, 1);
});

test('Scenario 6 & 7: Slow high-latency mobile internet and fast Wi-Fi both succeed directly', async () => {
  const slowMobileRes = await testDirectBackendConnection('https://mobile-test.onrender.com', {
    isNative: false,
    initialTimeoutMs: 1000,
    fetchImpl: (async () => {
      await new Promise((r) => setTimeout(r, 80));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(slowMobileRes.ok, true);
  assert.equal(slowMobileRes.state, 'online');
  assert.ok(slowMobileRes.latencyMs >= 60);

  const fastWifiRes = await testDirectBackendConnection('https://wifi-test.onrender.com', {
    isNative: false,
    initialTimeoutMs: 1000,
    fetchImpl: (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch,
  });
  assert.equal(fastWifiRes.ok, true);
  assert.equal(fastWifiRes.attempts, 1);
});

test('Scenario 8 & 9: Metadata inspection and video download hit ONLY configured backendUrl (never gateway/backup)', async () => {
  const calledUrls: string[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calledUrls.push(url);
    if (url.endsWith('/info')) {
      return new Response(JSON.stringify(makeInfoJson('Single Backend Video')), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.endsWith('/download')) {
      const payload = new Uint8Array(1024).fill(7);
      return new Response(payload, {
        status: 200,
        headers: {
          'Content-Type': 'video/mp4',
          'Content-Length': String(payload.length),
        },
      });
    }
    return new Response('unexpected', { status: 404 });
  }) as typeof fetch;

  try {
    const info = await fetchVideoInfo('https://www.tiktok.com/@creator/video/123456', SINGLE_SETTINGS);
    assert.equal(info.title, 'Single Backend Video');

    const fileName = await downloadVideoFile(
      'https://www.tiktok.com/@creator/video/123456',
      'best',
      info.title,
      SINGLE_SETTINGS
    );
    assert.ok(fileName.endsWith('.mp4'));
    assert.deepEqual(calledUrls, [
      'https://my-direct-backend.onrender.com/info',
      'https://my-direct-backend.onrender.com/download',
    ]);
    assert.ok(calledUrls.every((u) => !u.includes('old-gateway.example.com')));
    assert.ok(calledUrls.every((u) => !u.includes('old-backup.example.com')));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Scenario 10: Interrupted download stream does not auto-retry mid-stream and clean retry succeeds', async () => {
  let calls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls++;
    if (calls === 1) {
      const brokenStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(4096));
          setTimeout(() => controller.error(new TypeError('network connection lost')), 5);
        },
      });
      return new Response(brokenStream, {
        status: 200,
        headers: { 'Content-Type': 'video/mp4', 'Content-Length': '65536' },
      });
    }
    const okBytes = new Uint8Array(2048).fill(9);
    return new Response(okBytes, {
      status: 200,
      headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(okBytes.length) },
    });
  }) as typeof fetch;

  try {
    await assert.rejects(
      () =>
        downloadVideoFile('https://www.tiktok.com/@creator/video/999', 'best', 'Clip', SINGLE_SETTINGS, undefined, {
          maxAttempts: 4,
          baseRetryDelayMs: 5,
          maxRetryDelayMs: 10,
        }),
      (err: unknown) => {
        assert.ok(err instanceof OmniDropNetworkError);
        assert.equal(err.code, 'STREAM_INTERRUPTED');
        return true;
      }
    );
    assert.equal(calls, 1, 'Mid-stream drop must NOT trigger automatic duplicate request');

    const retried = await downloadVideoFile(
      'https://www.tiktok.com/@creator/video/999',
      'best',
      'Clip',
      SINGLE_SETTINGS
    );
    assert.ok(retried.endsWith('.mp4'));
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('TikTok Lite sharing message cleaning strips appended text and extra URLs', () => {
  const messyShare =
    'Check out this awesome video on TikTok Lite! https://vm.tiktok.com/ZM6abc123/?_r=1&u_code=xyz, Download TikTok Lite now: https://example.com/promo';
  assert.equal(extractFirstUrl(messyShare), 'https://vm.tiktok.com/ZM6abc123/?_r=1&u_code=xyz');
  assert.equal(normalizeUrl(messyShare), 'https://vm.tiktok.com/ZM6abc123');

  const ytShare = 'Watch this https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123&feature=share)';
  assert.equal(normalizeUrl(ytShare), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
});

test('Scenario 11: Structural guarantees — persistence, DeveloperScreen isolation, and native single-backend enforcement', () => {
  const appTsx = fs.readFileSync(path.join(ROOT, 'src/App.tsx'), 'utf8');
  assert.match(appTsx, /const handleLegacyDeveloperUpdateSettings = useCallback\(/);
  assert.match(appTsx, /onUpdateSettings=\{handleLegacyDeveloperUpdateSettings\}/);
  assert.match(appTsx, /gatewayUrl:\s*''/);
  assert.match(appTsx, /backupBackendUrl:\s*''/);
  assert.match(appTsx, /autoSwitchToBackup:\s*false/);
  assert.match(appTsx, /parsed\?\.backendUrl \|\| parsed\?\.gatewayUrl/);

  const settingsTsx = fs.readFileSync(path.join(ROOT, 'src/components/SettingsScreen.tsx'), 'utf8');
  assert.match(settingsTsx, />Backend Server</);
  assert.match(settingsTsx, /Test Connection/);
  assert.match(settingsTsx, /Last successful connection/);
  assert.match(settingsTsx, /testDirectBackendConnection/);
  assert.doesNotMatch(settingsTsx, /Worker 01|gatewayAdmin|backupBackendUrl.*input/i);

  const pluginKt = fs.readFileSync(path.join(ROOT, 'app/android-native/VideoDownloaderPlugin.kt'), 'utf8');
  assert.match(pluginKt, /fun getStickyActiveRole\(context: Context\): String \{\s*\/\/[^\n]*\n\s*return "primary"/);
  assert.match(pluginKt, /val maxTargets = 1/);
  assert.match(pluginKt, /fun extractFirstUrlFromShareText\(/);
  assert.match(pluginKt, /call\.getString\("overrideBaseUrl"\)/);

  const bubbleKt = fs.readFileSync(path.join(ROOT, 'app/android-native/FloatingBubbleService.kt'), 'utf8');
  assert.doesNotMatch(bubbleKt, /Optional keep-alive ping for backup server/);
  assert.match(bubbleKt, /activeServerStatusText\?\.text = "BACKEND"/);
});
