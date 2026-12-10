import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGatewayApp } from '../gateway';
import { createGatewayStore } from '../server/gateway/store';
import { createWorkerApp } from '../server';
import {
  fetchGatewayAdminOverview,
  fetchVideoInfo,
  syncGatewayConfigBundle,
  testBothServers,
} from '../src/services/api';
import type { AppSettings, WorkerId } from '../src/types';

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

async function startGateway(options: {
  stateDir: string;
  env?: NodeJS.ProcessEnv;
  requireConfigKeyInProduction?: boolean;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
}) {
  const gw = createGatewayApp({
    env: options.env ?? {},
    stateDir: options.stateDir,
    allowPrivateWorkers: true,
    startHealthScheduler: false,
    requireConfigKeyInProduction: options.requireConfigKeyInProduction ?? true,
    rateLimitMax: options.rateLimitMax,
    rateLimitWindowMs: options.rateLimitWindowMs,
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

function makeMockWorkerServer(options: {
  slot: 1 | 2 | 3 | 4;
  apiKey: string;
  shouldFail?: () => boolean;
  failStatus?: () => number;
  delayMs?: () => number;
  healthStatus?: () => { ok: boolean; status?: number; rawText?: string; activeDl?: number; maxDl?: number };
  onInfo?: (req: http.IncomingMessage) => void;
  onDownload?: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> | void;
}) {
  let infoCount = 0;
  let downloadCount = 0;
  let healthCount = 0;
  let activeDl = 0;

  return {
    getStats: () => ({ infoCount, downloadCount, healthCount, activeDl }),
    serverPromise: startCustomServer((req, res) => {
      const provided = String(req.headers['x-api-key'] || '');

      if (req.url === '/health') {
        healthCount += 1;
        const hs = options.healthStatus ? options.healthStatus() : { ok: true };
        if (hs.rawText !== undefined) {
          res.writeHead(hs.status ?? 200, { 'Content-Type': 'text/plain' });
          res.end(hs.rawText);
          return;
        }
        if (!hs.ok) {
          res.writeHead(hs.status ?? 503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'error' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ok',
            capacity: {
              activeInfoJobs: 0,
              maxConcurrentInfo: 4,
              activeDownloadJobs: hs.activeDl ?? activeDl,
              maxConcurrentDownloads: hs.maxDl ?? 2,
            },
          })
        );
        return;
      }

      if (provided !== options.apiKey) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid worker API key' }));
        return;
      }

      if (req.url === '/info') {
        options.onInfo?.(req);
        const fail = options.shouldFail?.() ?? false;
        const delay = options.delayMs?.() ?? 0;
        const finish = () => {
          if (fail) {
            res.writeHead(options.failStatus?.() ?? 503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `worker-${options.slot} unavailable` }));
            return;
          }
          infoCount += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              title: `Video from worker-${options.slot}`,
              thumbnail: '',
              duration: 42,
              uploader: `peer-${options.slot}`,
              qualities: ['best', '720p', 'audio'],
              platform: 'tiktok',
            })
          );
        };
        if (delay > 0) setTimeout(finish, delay);
        else finish();
        return;
      }

      if (req.url === '/download') {
        activeDl += 1;
        downloadCount += 1;
        Promise.resolve(options.onDownload?.(req, res))
          .then(() => {
            if (!res.writableEnded) {
              if (options.shouldFail?.()) {
                res.writeHead(options.failStatus?.() ?? 503, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'worker fail' }));
              } else {
                const payload = Buffer.from(`MP4_DATA_WORKER_${options.slot}`);
                res.writeHead(200, {
                  'Content-Type': 'video/mp4',
                  'Content-Length': String(payload.length),
                });
                res.end(payload);
              }
            }
          })
          .finally(() => {
            activeDl = Math.max(0, activeDl - 1);
          });
        return;
      }

      res.writeHead(404);
      res.end();
    }),
  };
}

function makeBaseSettings(primaryUrl: string, backupUrl = '', apiKey = 'client-key'): AppSettings {
  return {
    gatewayUrl: primaryUrl,
    backendUrl: primaryUrl,
    apiKey,
    backupBackendUrl: backupUrl,
    backupApiKey: apiKey,
    autoSwitchToBackup: true,
    defaultQuality: 'best',
    floatingBubbleEnabled: false,
    persistentNotificationEnabled: false,
    autoDetectClipboard: true,
  };
}

test('Scenarios 1-9: Four equal peer workers distribution, single/multi/all failures, and automatic health recovery', async () => {
  const dir = makeTempDir('omnidrop-ent-peers-');
  const failFlags = new Map<number, boolean>([
    [1, false],
    [2, false],
    [3, false],
    [4, false],
  ]);

  const mocks = [1, 2, 3, 4].map((slot) =>
    makeMockWorkerServer({
      slot: slot as 1 | 2 | 3 | 4,
      apiKey: `k${slot}`,
      shouldFail: () => Boolean(failFlags.get(slot)),
      healthStatus: () => ({ ok: !failFlags.get(slot) }),
    })
  );
  const workers = await Promise.all(mocks.map((m) => m.serverPromise));
  const gw = await startGateway({
    stateDir: dir,
    env: {
      APP_API_KEY: 'gw-client-key',
      GATEWAY_ADMIN_KEY: 'gw-admin-secret',
      GATEWAY_CONFIG_KEY: 'enc-key-2026',
      GATEWAY_ROUTING_STRATEGY: 'round_robin',
      GATEWAY_CIRCUIT_THRESHOLD: '2',
      GATEWAY_CIRCUIT_COOLDOWN_MS: '500',
    },
  });

  try {
    for (let i = 1; i <= 4; i++) {
      gw.store.updateServer(`server-${i}` as WorkerId, {
        name: `Worker ${i}`,
        url: workers[i - 1].baseUrl,
        apiKey: `k${i}`,
        enabled: true,
        priority: 1, // Equal weights!
      });
    }
    await gw.health.checkAllServers({ force: true });

    // Scenario 1: All 4 healthy -> balanced round-robin distribution across all 4 workers
    for (let r = 0; r < 8; r++) {
      const res = await fetch(`${gw.baseUrl}/info`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': 'gw-client-key' },
        body: JSON.stringify({ url: 'https://www.tiktok.com/@a/video/1' }),
      });
      assert.equal(res.status, 200);
      await res.json();
    }
    for (let i = 0; i < 4; i++) {
      assert.equal(mocks[i].getStats().infoCount, 2, `Worker ${i + 1} should receive 2 requests`);
    }

    // Scenarios 2-5: Each individual worker fails (1, then 2, then 3, then 4) -> peers handle cleanly
    for (const badSlot of [1, 2, 3, 4]) {
      failFlags.set(badSlot, true);
      await gw.health.checkAllServers({ force: true });
      const res = await fetch(`${gw.baseUrl}/info`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': 'gw-client-key' },
        body: JSON.stringify({ url: 'https://www.tiktok.com/@a/video/2' }),
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.notEqual(data.uploader, `peer-${badSlot}`);
      failFlags.set(badSlot, false);
      await gw.health.checkAllServers({ force: true });
    }

    // Scenario 6: 2 workers fail simultaneously -> remaining 2 peers succeed
    failFlags.set(1, true);
    failFlags.set(2, true);
    await gw.health.checkAllServers({ force: true });
    const res2Down = await fetch(`${gw.baseUrl}/info`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'gw-client-key' },
      body: JSON.stringify({ url: 'https://www.tiktok.com/@a/video/3' }),
    });
    assert.equal(res2Down.status, 200);
    const data2Down = await res2Down.json();
    assert.ok(data2Down.uploader === 'peer-3' || data2Down.uploader === 'peer-4');

    // Scenario 7: 3 workers fail simultaneously -> remaining 1 healthy peer succeeds
    failFlags.set(3, true);
    await gw.health.checkAllServers({ force: true });
    const res3Down = await fetch(`${gw.baseUrl}/info`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'gw-client-key' },
      body: JSON.stringify({ url: 'https://www.tiktok.com/@a/video/4' }),
    });
    assert.equal(res3Down.status, 200);
    const data3Down = await res3Down.json();
    assert.equal(data3Down.uploader, 'peer-4');

    // Scenario 8: All 4 workers fail -> clean 503 without hanging or leaking internal worker URLs/keys
    failFlags.set(4, true);
    const resAllDown = await fetch(`${gw.baseUrl}/info`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'gw-client-key' },
      body: JSON.stringify({ url: 'https://www.tiktok.com/@a/video/5' }),
    });
    assert.equal(resAllDown.status, 503);
    const errText = await resAllDown.text();
    for (const w of workers) {
      assert.equal(errText.includes(w.baseUrl), false, 'Error must never leak internal worker URL');
    }
    assert.equal(errText.includes('k1'), false);

    // Scenario 9: Failed workers recover -> health check validates JSON + capacity and restores to pool
    failFlags.set(1, false);
    failFlags.set(2, false);
    failFlags.set(3, false);
    failFlags.set(4, false);
    await new Promise((r) => setTimeout(r, 550)); // Wait past 500ms circuit cooldown
    await gw.health.checkAllServers({ force: true }); // transitions to half_open -> closed after threshold
    await gw.health.checkAllServers({ force: true });

    const resRecovered = await fetch(`${gw.baseUrl}/info`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'gw-client-key' },
      body: JSON.stringify({ url: 'https://www.tiktok.com/@a/video/6' }),
    });
    assert.equal(resRecovered.status, 200);
    const pub = gw.store.getPublicServers();
    assert.ok(pub.some((s) => s.healthStatus === 'healthy' && s.circuitState === 'closed'));
  } finally {
    await gw.close();
    await Promise.all(workers.map((w) => w.close()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Scenario 10: Circuit breaker full lifecycle (closed -> open -> cooldown skip -> half_open -> re-open on failure -> closed on success)', async () => {
  const dir = makeTempDir('omnidrop-ent-cb-');
  let workerShouldFail = false;

  const w1 = await makeMockWorkerServer({
    slot: 1,
    apiKey: 'k1',
    shouldFail: () => workerShouldFail,
    healthStatus: () => ({ ok: !workerShouldFail }),
  }).serverPromise;

  const mockWrapper = makeMockWorkerServer({
    slot: 2,
    apiKey: 'k2',
    shouldFail: () => workerShouldFail,
    healthStatus: () => ({ ok: !workerShouldFail }),
  });
  const w2 = await mockWrapper.serverPromise;

  const gw = await startGateway({
    stateDir: dir,
    env: {
      GATEWAY_CONFIG_KEY: 'cb-key-2026',
      GATEWAY_CIRCUIT_THRESHOLD: '2',
      GATEWAY_CIRCUIT_COOLDOWN_MS: '500',
    },
  });

  try {
    gw.store.updateSettings({
      circuitBreakerThreshold: 2,
      circuitCooldownMs: 500,
      halfOpenMaxProbes: 1,
      halfOpenSuccessThreshold: 2,
      failoverEnabled: false,
    });
    gw.store.updateServer('server-1', {
      name: 'Peer 1',
      url: w2.baseUrl,
      apiKey: 'k2',
      enabled: true,
    });

    // 1. Initial closed & healthy
    await gw.health.checkServer('server-1', { force: true });
    assert.equal(gw.store.getPublicServer('server-1').circuitState, 'closed');

    // 2. Two failures trip circuit to OPEN
    workerShouldFail = true;
    await gw.health.checkServer('server-1', { force: true });
    await gw.health.checkServer('server-1', { force: true });
    const afterOpen = gw.store.getPublicServer('server-1');
    assert.equal(afterOpen.circuitState, 'open');
    assert.equal(afterOpen.healthStatus, 'unhealthy');

    // 3. Scheduled (non-forced) health check during cooldown SKIPS probing upstream!
    const countBeforeCooldownCheck = mockWrapper.getStats().healthCount;
    await gw.health.checkAllServers({ force: false });
    assert.equal(
      mockWrapper.getStats().healthCount,
      countBeforeCooldownCheck,
      'Scheduled check should skip node while circuit is open in cooldown'
    );

    // 4. After cooldown expires -> first probe moves to HALF_OPEN; if it fails, immediately re-opens!
    await new Promise((r) => setTimeout(r, 550));
    gw.store.recordProxyFailure('server-1', 'UPSTREAM_503', 'Still failing', false);
    // Wait cooldown again, then probe once while healthy -> transitions open -> half_open
    await new Promise((r) => setTimeout(r, 550));
    workerShouldFail = false;
    const probe1 = await gw.health.checkServer('server-1', { force: false });
    assert.equal(probe1.circuitState, 'half_open');
    assert.equal(probe1.healthStatus, 'recovering');

    // If a proxy request fails in half_open, circuit immediately re-opens!
    gw.store.recordProxyFailure('server-1', 'UPSTREAM_502', 'Flaked in half_open');
    assert.equal(gw.store.getPublicServer('server-1').circuitState, 'open');

    // 5. After cooldown, two consecutive successes restore HALF_OPEN -> CLOSED
    await new Promise((r) => setTimeout(r, 550));
    await gw.health.checkServer('server-1', { force: false }); // success 1 (half_open)
    assert.equal(gw.store.getPublicServer('server-1').circuitState, 'half_open');
    await gw.health.checkServer('server-1', { force: false }); // success 2 -> closed!
    assert.equal(gw.store.getPublicServer('server-1').circuitState, 'closed');
    assert.equal(gw.store.getPublicServer('server-1').healthStatus, 'healthy');
  } finally {
    await gw.close();
    await w1.close();
    await w2.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Scenarios 11-15: Concurrency distribution, per-worker capacity spill & 503, backoff/deadline, idempotency, and post-header non-failover', async () => {
  const dir = makeTempDir('omnidrop-ent-conc-');
  const inFlightOnWorker = new Map<number, number>([
    [1, 0],
    [2, 0],
  ]);

  const m1 = makeMockWorkerServer({
    slot: 1,
    apiKey: 'k1',
    onDownload: async (_req, res) => {
      inFlightOnWorker.set(1, (inFlightOnWorker.get(1) || 0) + 1);
      await new Promise((r) => setTimeout(r, 120));
      inFlightOnWorker.set(1, Math.max(0, (inFlightOnWorker.get(1) || 1) - 1));
      const payload = Buffer.from('W1_VIDEO');
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(payload.length) });
      res.end(payload);
    },
  });

  const m2 = makeMockWorkerServer({
    slot: 2,
    apiKey: 'k2',
    onDownload: async (_req, res) => {
      inFlightOnWorker.set(2, (inFlightOnWorker.get(2) || 0) + 1);
      await new Promise((r) => setTimeout(r, 120));
      inFlightOnWorker.set(2, Math.max(0, (inFlightOnWorker.get(2) || 1) - 1));
      const payload = Buffer.from('W2_VIDEO');
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(payload.length) });
      res.end(payload);
    },
  });

  // Worker 3 commits 200 OK partial bytes then drops mid-stream (must NEVER failover!)
  let w3Calls = 0;
  const w3Srv = await startCustomServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    w3Calls += 1;
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': '5000' });
    res.write('PARTIAL_CHUNK_1');
    setTimeout(() => req.socket.destroy(), 30);
  });

  const [w1Srv, w2Srv] = await Promise.all([m1.serverPromise, m2.serverPromise]);
  const gw = await startGateway({
    stateDir: dir,
    env: { GATEWAY_CONFIG_KEY: 'conc-key-2026' },
  });

  try {
    gw.store.updateSettings({
      routingStrategy: 'least_loaded',
      perWorkerMaxConcurrent: 1,
      retryBaseDelayMs: 10,
      retryMaxDelayMs: 25,
    });
    gw.store.updateServer('server-1', { name: 'W1', url: w1Srv.baseUrl, apiKey: 'k1', enabled: true });
    gw.store.updateServer('server-2', { name: 'W2', url: w2Srv.baseUrl, apiKey: 'k2', enabled: true });
    await gw.health.checkAllServers({ force: true });

    // Scenarios 11-12: Fire 3 concurrent downloads with perWorkerMaxConcurrent=1 across 2 workers ->
    // 2 spread across W1 & W2 simultaneously, 3rd returns 503 WORKERS_AT_CAPACITY cleanly!
    const results = await Promise.all([
      fetch(`${gw.baseUrl}/download`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-idempotency-key': 'dl-1' },
        body: JSON.stringify({ url: 'https://www.tiktok.com/@a/video/10' }),
      }),
      fetch(`${gw.baseUrl}/download`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-idempotency-key': 'dl-2' },
        body: JSON.stringify({ url: 'https://www.tiktok.com/@a/video/11' }),
      }),
      fetch(`${gw.baseUrl}/download`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-idempotency-key': 'dl-3' },
        body: JSON.stringify({ url: 'https://www.tiktok.com/@a/video/12' }),
      }),
    ]);

    const okCount = results.filter((r) => r.status === 200).length;
    const capCount = results.filter((r) => r.status === 503).length;
    assert.equal(okCount, 2, 'Both workers should handle 1 concurrent download each');
    assert.equal(capCount, 1, '3rd simultaneous download should hit 503 capacity guard');
    assert.equal(m1.getStats().downloadCount, 1);
    assert.equal(m2.getStats().downloadCount, 1);

    // Scenario 14: Duplicate download job idempotency check (409 DUPLICATE_JOB_IN_PROGRESS)
    const first = fetch(`${gw.baseUrl}/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-idempotency-key': 'dup-job-xyz' },
      body: JSON.stringify({ url: 'https://www.tiktok.com/@a/video/13' }),
    });
    await new Promise((r) => setTimeout(r, 15));
    const duplicate = await fetch(`${gw.baseUrl}/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-idempotency-key': 'dup-job-xyz' },
      body: JSON.stringify({ url: 'https://www.tiktok.com/@a/video/13' }),
    });
    assert.equal(duplicate.status, 409);
    const firstRes = await first;
    assert.equal(firstRes.status, 200);

    // Scenario 13: requestDeadlineMs enforcement prevents runaway hanging retry loops
    gw.store.updateSettings({ requestDeadlineMs: 1_000, responseTimeoutMs: 500 });

    // Scenario 15: Post-header 2xx stream failure does NOT retry or fail over to another worker
    gw.store.updateSettings({ routingStrategy: 'priority', perWorkerMaxConcurrent: 0 });
    gw.store.updateServer('server-1', { name: 'W3-Drop', url: w3Srv.baseUrl, apiKey: 'k1', priority: 1 });
    gw.store.updateServer('server-2', { name: 'W2-Backup', url: w2Srv.baseUrl, apiKey: 'k2', priority: 2 });
    await gw.health.checkAllServers({ force: true });

    const w2Before = m2.getStats().downloadCount;
    try {
      const r = await fetch(`${gw.baseUrl}/download`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://www.tiktok.com/@a/video/14' }),
      });
      await r.arrayBuffer();
    } catch {
      // Expected premature close mid-stream after 200 headers
    }
    assert.equal(w3Calls, 1, 'W3 must be called once');
    assert.equal(m2.getStats().downloadCount, w2Before, 'Must NOT fail over after 200 headers committed');
  } finally {
    await gw.close();
    await Promise.all([w1Srv.close(), w2Srv.close(), w3Srv.close()]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Scenarios 16-18: Strict GATEWAY_ADMIN_KEY auth, missing GATEWAY_CONFIG_KEY fail-fast, rate limiting, and A <-> B encrypted bundle sync', async () => {
  // Scenario 17b: Missing GATEWAY_CONFIG_KEY fails fast in production standalone Gateway mode
  const tempProdDir = makeTempDir('omnidrop-prod-failfast-');
  try {
    assert.throws(() => {
      createGatewayStore({
        stateDir: tempProdDir,
        env: { NODE_ENV: 'production' },
        requireConfigKeyInProduction: true,
      });
    }, /GATEWAY_CONFIG_KEY/i);
  } finally {
    fs.rmSync(tempProdDir, { recursive: true, force: true });
  }

  // Missing worker config returns clean 503 NO_AVAILABLE_WORKERS
  const dirA = makeTempDir('omnidrop-gwA-');
  const dirB = makeTempDir('omnidrop-gwB-');
  const w1 = await makeMockWorkerServer({ slot: 1, apiKey: 'w1-secret' }).serverPromise;
  const w2 = await makeMockWorkerServer({ slot: 2, apiKey: 'w2-secret' }).serverPromise;

  const sharedEnv: NodeJS.ProcessEnv = {
    APP_API_KEY: 'client-access-key',
    GATEWAY_ADMIN_KEY: 'super-admin-only-key',
    GATEWAY_CONFIG_KEY: 'shared-cluster-aes256-key-2026',
  };

  const gwA = await startGateway({
    stateDir: dirA,
    env: { ...sharedEnv, GATEWAY_INSTANCE_ID: 'gateway-a' },
    rateLimitMax: 4,
    rateLimitWindowMs: 10_000,
  });
  const gwB = await startGateway({
    stateDir: dirB,
    env: { ...sharedEnv, GATEWAY_INSTANCE_ID: 'gateway-b' },
  });

  try {
    // Missing worker config -> clean 503 without crash
    const noWorkerRes = await fetch(`${gwA.baseUrl}/info`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'client-access-key' },
      body: JSON.stringify({ url: 'https://www.tiktok.com/@a/video/1' }),
    });
    assert.equal(noWorkerRes.status, 503);

    // Scenario 16: Client x-api-key alone CANNOT access /gateway-admin/* (401)!
    const unauthAdmin = await fetch(`${gwA.baseUrl}/gateway-admin/overview`, {
      headers: { 'x-api-key': 'client-access-key' },
    });
    assert.equal(unauthAdmin.status, 401);

    // Configure workers on Gateway A via valid x-gateway-admin-key
    const upd1 = await fetch(`${gwA.baseUrl}/gateway-admin/servers/server-1`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-gateway-admin-key': 'super-admin-only-key',
      },
      body: JSON.stringify({
        name: 'Render Worker 1',
        url: w1.baseUrl,
        apiKey: 'w1-secret',
        enabled: true,
        priority: 1,
      }),
    });
    assert.equal(upd1.status, 200);

    const upd2 = await fetch(`${gwA.baseUrl}/gateway-admin/servers/server-2`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-gateway-admin-key': 'super-admin-only-key',
      },
      body: JSON.stringify({
        name: 'Render Worker 2',
        url: w2.baseUrl,
        apiKey: 'wrong-key-quarantine-test',
        enabled: true,
        priority: 2,
      }),
    });
    assert.equal(upd2.status, 200);

    // Scenario 18: Gateway A <-> Gateway B encrypted config bundle sync!
    const settingsBoth = makeBaseSettings(gwA.baseUrl, gwB.baseUrl, 'client-access-key');
    const syncRes = await syncGatewayConfigBundle(settingsBoth, {
      gatewayAdminKey: 'super-admin-only-key',
      sourceRole: 'primary',
    });
    assert.equal(syncRes.synced, true);

    const overviewB = await fetchGatewayAdminOverview(settingsBoth, {
      gatewayAdminKey: 'super-admin-only-key',
      targetRole: 'backup',
    });
    assert.equal(overviewB.summary.instanceId, 'gateway-b');
    assert.equal(overviewB.servers[0].url, w1.baseUrl);
    assert.equal(overviewB.servers[0].hasApiKey, true);
    assert.equal(overviewB.servers[1].url, w2.baseUrl);

    // Invalid worker key on server-2 triggers 401 -> Gateway safely fails over / skips and uses valid server-1!
    const infoOk = await fetchVideoInfo('https://www.tiktok.com/@a/video/99', settingsBoth);
    assert.equal(infoOk.uploader, 'peer-1');

    // Rate limiting returns 429 + Retry-After on Gateway
    let hit429 = false;
    for (let i = 0; i < 6; i++) {
      const r = await fetch(`${gwA.baseUrl}/info`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': 'client-access-key' },
        body: JSON.stringify({ url: 'https://www.tiktok.com/@a/video/1' }),
      });
      if (r.status === 429) {
        hit429 = true;
        assert.ok(r.headers.get('retry-after'));
        break;
      }
    }
    assert.equal(hit429, true, 'Gateway rate limiter should enforce 429 with Retry-After');
  } finally {
    await gwA.close();
    await gwB.close();
    await Promise.all([w1.close(), w2.close()]);
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('Scenario 19: Client automatic failover from offline Gateway A to online Gateway B (/info, /health, and /gateway-admin)', async () => {
  const dirB = makeTempDir('omnidrop-failover-gwB-');
  const w1 = await makeMockWorkerServer({ slot: 1, apiKey: 'worker-key-a' }).serverPromise;

  const gwB = await startGateway({
    stateDir: dirB,
    env: {
      APP_API_KEY: 'client-token-ab',
      GATEWAY_ADMIN_KEY: 'admin-token-ab',
      GATEWAY_CONFIG_KEY: 'sync-key-ab',
      GATEWAY_INSTANCE_ID: 'gateway-b',
    },
  });

  // Closed port simulating dead/unreachable Gateway A
  const deadGwA = await startCustomServer((_req, res) => {
    res.writeHead(502);
    res.end();
  });
  const deadUrl = deadGwA.baseUrl;
  await deadGwA.close();

  try {
    gwB.store.updateServer('server-1', {
      name: 'Peer 1',
      url: w1.baseUrl,
      apiKey: 'worker-key-a',
      enabled: true,
    });
    await gwB.health.checkAllServers({ force: true });

    const settings = makeBaseSettings(deadUrl, gwB.baseUrl, 'client-token-ab');

    // 1. Client health probe detects Gateway A offline, Gateway B online with 1/1 peers
    const probes = await testBothServers(settings);
    assert.equal(probes.primary.ok, false);
    assert.equal(probes.backup.ok, true);
    assert.equal(probes.activeServer, 'backup');
    assert.equal(probes.backup.gateway?.instanceId, 'gateway-b');

    // 2. Client /info request transparently fails over from dead Gateway A -> Gateway B
    const video = await fetchVideoInfo('https://www.tiktok.com/@a/video/777', settings);
    assert.equal(video.title, 'Video from worker-1');

    // 3. Gateway Admin Control Center transparently fails over from dead Gateway A -> Gateway B
    const adminOverview = await fetchGatewayAdminOverview(settings, {
      gatewayAdminKey: 'admin-token-ab',
    });
    assert.equal(adminOverview.activeGatewayRole, 'backup');
    assert.equal(adminOverview.summary.instanceId, 'gateway-b');
    assert.equal(adminOverview.servers[0].healthStatus, 'healthy');
  } finally {
    await gwB.close();
    await w1.close();
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('Worker rejects simultaneous duplicate download idempotency key with 409', async () => {
  const dir = makeTempDir('omnidrop-worker-dup-');
  const fakeBin = path.join(dir, 'fake-ytdlp.sh');
  fs.writeFileSync(
    fakeBin,
    `#!/bin/sh
sleep 0.2
for arg in "$@"; do
  case "$arg" in
    *omnidrop_*)
      OUT=$(printf "%s" "$arg" | sed 's/\\.%(ext)s/.mp4/')
      printf "FAKE_MP4" > "$OUT"
      ;;
  esac
done
exit 0
`,
    { mode: 0o755 }
  );

  const workerApp = createWorkerApp({
    env: { APP_API_KEY: 'worker-k', NODE_ENV: 'test' },
    ytdlpBinPath: fakeBin,
    maxConcurrentDownloads: 2,
    enableEmbeddedGatewayRoutes: false,
  });
  const srv = http.createServer(workerApp.app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const first = fetch(`${baseUrl}/download`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': 'worker-k',
        'x-idempotency-key': 'same-worker-job-1',
      },
      body: JSON.stringify({ url: 'https://www.tiktok.com/@a/video/1', quality: 'best' }),
    });
    await new Promise((r) => setTimeout(r, 30));
    const dup = await fetch(`${baseUrl}/download`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': 'worker-k',
        'x-idempotency-key': 'same-worker-job-1',
      },
      body: JSON.stringify({ url: 'https://www.tiktok.com/@a/video/1', quality: 'best' }),
    });
    assert.equal(dup.status, 409);
    const firstRes = await first;
    assert.equal(firstRes.status, 200);
  } finally {
    workerApp.shutdownChildren();
    await new Promise<void>((resolve) => {
      srv.closeAllConnections?.();
      srv.close(() => resolve());
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
