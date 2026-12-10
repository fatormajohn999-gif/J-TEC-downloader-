import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGatewayStore } from '../server/gateway/store';
import { createGatewayApp } from '../gateway';
import { generateTotpCodeForStep, hashPasswordScrypt } from '../server/devAuth';
import { sweepOrphanedTempFiles } from '../server';
import { isValidImageDataUri, sanitizeMediaThumbnailSrc } from '../src/utils/thumbnail';
import { getEffectivePrimaryUrl } from '../src/services/api';
import type { AppSettings } from '../src/types';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startCustomServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
) {
  const srv = http.createServer(handler);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        srv.closeAllConnections?.();
        srv.close(() => resolve());
      }),
  };
}

async function startGatewayInstance(options: {
  stateDir: string;
  env?: NodeJS.ProcessEnv;
}) {
  const gw = createGatewayApp({
    env: options.env ?? {},
    stateDir: options.stateDir,
    allowPrivateWorkers: true,
    startHealthScheduler: false,
  });
  const srv = http.createServer(gw.app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address() as { port: number };
  return {
    ...gw,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      gw.health.stopScheduler();
      await new Promise<void>((resolve) => {
        srv.closeAllConnections?.();
        srv.close(() => resolve());
      });
    },
  };
}

async function signInGatewayOwner(baseUrl: string, email: string, password: string): Promise<string> {
  const loginRes = await fetch(`${baseUrl}/api/dev/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'OmniDrop' },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(loginRes.status, 200);
  const { challengeToken } = await loginRes.json();

  const qrRes = await fetch(`${baseUrl}/api/dev/totp/enroll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'OmniDrop' },
    body: JSON.stringify({ challengeToken }),
  });
  const { manualEntryKey } = await qrRes.json();
  const code = generateTotpCodeForStep(manualEntryKey, Math.floor(Date.now() / 1000 / 30));

  const confirmRes = await fetch(`${baseUrl}/api/dev/totp/enroll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'OmniDrop' },
    body: JSON.stringify({ challengeToken, code }),
  });
  assert.equal(confirmRes.status, 200);
  const data = await confirmRes.json();
  return data.sessionToken;
}

test('1. Gateway encrypts worker keys at rest, persists across restarts, and never exposes plaintext keys', async () => {
  const dir = makeTempDir('omnidrop-gw-crypto-');
  const workerKey1 = 'worker-secret-one-xyz-987654';
  const workerKey2 = 'worker-secret-two-abc-123456';
  const gatewayEncKey = 'super-strong-gateway-encryption-key-2026';

  try {
    const store1 = createGatewayStore({
      stateDir: dir,
      env: { GATEWAY_CONFIG_KEY: gatewayEncKey },
      allowPrivateWorkers: true,
    });

    store1.updateServer('server-1', {
      name: 'Render US East',
      url: 'https://worker1.omnidrop.example/',
      apiKey: workerKey1,
      enabled: true,
      priority: 1,
    });
    store1.updateServer('server-2', {
      name: 'Render EU',
      url: 'https://worker2.omnidrop.example',
      apiKey: workerKey2,
      enabled: true,
      priority: 2,
    });

    // Disk file must NOT contain plaintext keys
    const configOnDisk = fs.readFileSync(path.join(dir, 'gateway-config.json'), 'utf8');
    assert.equal(configOnDisk.includes(workerKey1), false);
    assert.equal(configOnDisk.includes(workerKey2), false);
    assert.match(configOnDisk, /"encryptedApiKey": "v1:/);

    // Public view exposes hints ONLY
    const publicView = store1.getPublicServers();
    assert.equal(publicView[0].hasApiKey, true);
    assert.equal(JSON.stringify(publicView).includes(workerKey1), false);
    assert.equal(JSON.stringify(publicView).includes(workerKey2), false);

    // SSRF / metadata protection blocks cloud metadata IPs
    assert.throws(() => {
      store1.updateServer('server-3', { url: 'http://169.254.169.254/latest/meta-data' });
    });

    // Restart store with same encryption key -> decrypts internal keys intact
    const store2 = createGatewayStore({
      stateDir: dir,
      env: { GATEWAY_CONFIG_KEY: gatewayEncKey },
      allowPrivateWorkers: true,
    });
    const ranked = store2.getInternalRankedCandidates();
    assert.equal(ranked.length, 2);
    assert.equal(
      ranked.find((s) => s.id === 'server-1' || s.id === 'worker-01')?.apiKey,
      workerKey1
    );
    assert.equal(
      ranked.find((s) => s.id === 'server-2' || s.id === 'worker-02')?.apiKey,
      workerKey2
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('2. Gateway performs pre-header failover across Server 1..4, injects per-worker x-api-key, and tracks latency/health', async () => {
  const dir = makeTempDir('omnidrop-gw-failover-');
  const w1Key = 'key-for-worker-1';
  const w2Key = 'key-for-worker-2';
  const ownerEmail = 'gw-owner@omnidrop.example';
  const ownerPass = 'GatewayPass#2026!';

  let w1Attempts = 0;
  let w2SeenKey = '';

  const worker1 = await startCustomServer((req, res) => {
    w1Attempts += 1;
    if (req.url === '/health') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'starting' }));
      return;
    }
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Worker 1 bad gateway' }));
  });

  const worker2 = await startCustomServer((req, res) => {
    w2SeenKey = String(req.headers['x-api-key'] || '');
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', service: 'omnidrop-worker-2' }));
      return;
    }
    if (req.url === '/info') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            type: 'video',
            title: `Info for ${parsed.url}`,
            platform: 'tiktok',
            qualities: ['best', '720p'],
          })
        );
      });
      return;
    }
    if (req.url === '/download') {
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Disposition': 'attachment; filename="sample.mp4"',
      });
      res.write(Buffer.from('CHUNK_1_'));
      res.end(Buffer.from('CHUNK_2'));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const gw = await startGatewayInstance({
    stateDir: dir,
    env: {
      NODE_ENV: 'production',
      GATEWAY_CONFIG_KEY: 'gw-config-secret-2026',
      DEV_OWNER_EMAIL: ownerEmail,
      DEV_OWNER_PASSWORD_HASH: hashPasswordScrypt(ownerPass),
      DEV_SESSION_SECRET: 'gw-session-secret-2026',
      DEV_TOTP_ENCRYPTION_KEY: 'gw-totp-secret-2026',
      GATEWAY_SERVER_1_NAME: 'Primary Node',
      GATEWAY_SERVER_1_URL: worker1.baseUrl,
      GATEWAY_SERVER_1_KEY: w1Key,
      GATEWAY_SERVER_2_NAME: 'Backup Node',
      GATEWAY_SERVER_2_URL: worker2.baseUrl,
      GATEWAY_SERVER_2_KEY: w2Key,
    },
  });

  try {
    // 1. Pre-header failover: priority 1 worker returns 502 -> fails over seamlessly to priority 2 worker
    gw.store.updateSettings({ routingStrategy: 'priority' });
    gw.store.updateServer('server-1', { priority: 1 });
    gw.store.updateServer('server-2', { priority: 2 });
    const w1Before = w1Attempts;
    const failoverInfoRes = await fetch(`${gw.baseUrl}/info`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://youtu.be/abc' }),
    });
    assert.equal(failoverInfoRes.status, 200);
    assert.ok(w1Attempts > w1Before, 'Should try priority 1 worker first');
    assert.equal(w2SeenKey, w2Key, 'Should fail over pre-header to priority 2 worker');

    // 2. Owner runs health check across all configured nodes via Control Center API
    const token = await signInGatewayOwner(gw.baseUrl, ownerEmail, ownerPass);
    const checkAllRes = await fetch(`${gw.baseUrl}/api/dev/gateway/servers/check-all`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(checkAllRes.status, 200);
    const checkAllJson = await checkAllRes.json();
    const s1View = checkAllJson.servers.find((s: { id: string }) => s.id === 'server-1' || s.id === 'worker-01');
    const s2View = checkAllJson.servers.find((s: { id: string }) => s.id === 'server-2' || s.id === 'worker-02');
    assert.equal(s1View.healthStatus, 'unhealthy'); // Failed health probe marks node unhealthy + opens circuit
    assert.equal(s2View.healthStatus, 'healthy');
    assert.equal(JSON.stringify(checkAllJson).includes(w1Key), false);
    assert.equal(JSON.stringify(checkAllJson).includes(w2Key), false);

    // 3. With server-1 circuit open, /info and /download go straight to healthy server-2 with injected w2Key
    const w1AfterCheck = w1Attempts;
    w2SeenKey = '';
    const infoRes = await fetch(`${gw.baseUrl}/info`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://www.tiktok.com/@test/video/12345' }),
    });
    assert.equal(infoRes.status, 200);
    const infoJson = await infoRes.json();
    assert.equal(infoJson.title, 'Info for https://www.tiktok.com/@test/video/12345');
    assert.equal(w2SeenKey, w2Key);
    assert.equal(w1Attempts, w1AfterCheck, 'Circuit-broken worker 1 should be skipped');

    const dlRes = await fetch(`${gw.baseUrl}/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://www.tiktok.com/@test/video/12345', quality: 'best' }),
    });
    assert.equal(dlRes.status, 200);
    const dlText = await dlRes.text();
    assert.equal(dlText, 'CHUNK_1_CHUNK_2');
  } finally {
    await gw.close();
    await worker1.close();
    await worker2.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3. Mid-stream upstream abort strictly terminates download WITHOUT retrying or failing over to another node', async () => {
  const dir = makeTempDir('omnidrop-gw-midstream-');
  let worker2DownloadHits = 0;

  const midAbortWorker1 = await startCustomServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (req.url === '/download') {
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      res.write(Buffer.from('PARTIAL_STREAM_DATA'));
      setTimeout(() => {
        // Simulate upstream crash after headers and partial bytes were already flushed
        req.socket?.destroy();
        res.destroy();
      }, 25);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const standbyWorker2 = await startCustomServer((req, res) => {
    if (req.url === '/download') {
      worker2DownloadHits += 1;
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      res.end(Buffer.from('SHOULD_NEVER_SERVE_SECOND_WORKER'));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok' }));
  });

  const gw = await startGatewayInstance({
    stateDir: dir,
    env: {
      NODE_ENV: 'production',
      GATEWAY_CONFIG_KEY: 'gw-midstream-key',
      GATEWAY_SERVER_1_URL: midAbortWorker1.baseUrl,
      GATEWAY_SERVER_2_URL: standbyWorker2.baseUrl,
    },
  });

  try {
    gw.store.updateSettings({ routingStrategy: 'priority', failoverEnabled: true, maxRetryAttempts: 3 });

    // Perform raw HTTP request so we can observe mid-stream destruction / incomplete EOF accurately
    const streamResult = await new Promise<{ status: number; aborted: boolean; received: string }>(
      (resolve) => {
        const req = http.request(
          `${gw.baseUrl}/download`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
          },
          (res) => {
            let received = '';
            let settled = false;
            const finish = (aborted: boolean) => {
              if (settled) return;
              settled = true;
              resolve({ status: res.statusCode || 0, aborted, received });
            };
            res.on('data', (chunk) => {
              received += chunk.toString();
            });
            res.on('aborted', () => finish(true));
            res.on('error', () => finish(true));
            res.on('end', () => finish(!res.complete));
            res.on('close', () => finish(!res.complete));
          }
        );
        req.setTimeout(5000, () => {
          req.destroy(new Error('Client test request timeout'));
        });
        req.on('error', () => {
          resolve({ status: 0, aborted: true, received: '' });
        });
        req.write(JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }));
        req.end();
      }
    );

    assert.equal(worker2DownloadHits, 0, 'Mid-stream error must NEVER fail over to worker 2');
    assert.equal(streamResult.received.includes('SHOULD_NEVER_SERVE_SECOND_WORKER'), false);
    assert.equal(streamResult.aborted, true);
  } finally {
    await gw.close();
    await midAbortWorker1.close();
    await standbyWorker2.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4. Worker temp-file sweeper cleans only orphaned omnidrop temp files', () => {
  const fakeTmp = makeTempDir('omnidrop-tmp-sweep-');
  try {
    const oldOrphan = path.join(fakeTmp, 'omnidrop_stale_video.mp4');
    const unrelatedFile = path.join(fakeTmp, 'other_app_file.tmp');
    const freshOmnidrop = path.join(fakeTmp, 'omnidrop_active_video.mp4');

    fs.writeFileSync(oldOrphan, 'stale');
    fs.writeFileSync(unrelatedFile, 'keep');
    fs.writeFileSync(freshOmnidrop, 'fresh');

    const ancientTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(oldOrphan, ancientTime, ancientTime);
    fs.utimesSync(unrelatedFile, ancientTime, ancientTime);

    const removed = sweepOrphanedTempFiles(fakeTmp, 30 * 60 * 1000);
    assert.equal(removed, 1);
    assert.equal(fs.existsSync(oldOrphan), false);
    assert.equal(fs.existsSync(unrelatedFile), true);
    assert.equal(fs.existsSync(freshOmnidrop), true);
  } finally {
    fs.rmSync(fakeTmp, { recursive: true, force: true });
  }
});

test('5. Thumbnail validators, dark-bar layout, Kotlin cache/backfill, and gatewayUrl unification pass structural contracts', () => {
  // Thumbnail validators reject broken/truncated/empty strings and accept valid JPEGs/HTTPS URLs
  assert.equal(isValidImageDataUri('data:image/jpeg;base64,'), false);
  assert.equal(isValidImageDataUri('data:image/png;base64,AAAA'), false);
  assert.equal(isValidImageDataUri('data:image/jpeg;base64,' + 'A'.repeat(40)), true);
  assert.equal(sanitizeMediaThumbnailSrc('javascript:alert(1)'), null);
  assert.equal(sanitizeMediaThumbnailSrc('https://cdn.example.com/thumb.jpg'), 'https://cdn.example.com/thumb.jpg');
  assert.equal(sanitizeMediaThumbnailSrc('capacitor://localhost/_capacitor_file_/thumb.jpg'), 'capacitor://localhost/_capacitor_file_/thumb.jpg');
  assert.equal(sanitizeMediaThumbnailSrc('/assets/thumb.jpg'), null);

  // Effective primary URL prioritizes gatewayUrl cleanly
  const settingsOnlyGateway = { gatewayUrl: 'gw.omnidrop.example/', backendUrl: '' } as AppSettings;
  assert.equal(getEffectivePrimaryUrl(settingsOnlyGateway), 'https://gw.omnidrop.example');
  const settingsLegacy = { backendUrl: 'legacy.omnidrop.example/' } as AppSettings;
  assert.equal(getEffectivePrimaryUrl(settingsLegacy), 'https://legacy.omnidrop.example');

  // Dark system bars in Capacitor config, CSS safe-areas, and Android APK workflow
  const capConfig = fs.readFileSync(path.join(process.cwd(), 'capacitor.config.ts'), 'utf8');
  assert.match(capConfig, /backgroundColor:\s*'#000000'/);
  assert.match(capConfig, /androidScheme:\s*'https'/);
  assert.match(capConfig, /android:\s*\{[\s\S]*backgroundColor:\s*'#000000'/);

  const buildApkYml = fs.readFileSync(
    path.join(process.cwd(), '.github/workflows/build-apk.yml'),
    'utf8'
  );
  assert.match(buildApkYml, /android:windowLightStatusBar">false/);
  assert.match(buildApkYml, /android:statusBarColor">@color\/omnidrop_black/);
  assert.match(buildApkYml, /setDecorFitsSystemWindows/);

  // Kotlin thumbnail verification & gateway_url sync
  const pluginKt = fs.readFileSync(
    path.join(process.cwd(), 'app/android-native/VideoDownloaderPlugin.kt'),
    'utf8'
  );
  assert.match(pluginKt, /fun isValidImageBytes\(/);
  assert.match(pluginKt, /fun extractPhotoThumbnailBase64\(/);
  assert.match(pluginKt, /const val PREF_GATEWAY_URL = "gateway_url"/);

  // React media components use resilient MediaThumbnail
  for (const comp of ['HomeScreen.tsx', 'VideosScreen.tsx', 'PhotosScreen.tsx']) {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/components', comp), 'utf8');
    assert.equal(src.includes('MediaThumbnail'), true, `${comp} must use MediaThumbnail`);
  }
});
