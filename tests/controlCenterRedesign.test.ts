import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGatewayApp } from '../gateway';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startMockWorker(name: string, expectedApiKey: string) {
  let downloadHits = 0;
  const srv = http.createServer((req, res) => {
    const reqUrl = req.url || '/';
    if (reqUrl.startsWith('/health')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', ok: true, worker: name, ytdlpReady: true }));
      return;
    }
    if (reqUrl.startsWith('/download')) {
      if (req.headers['x-api-key'] !== expectedApiKey) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      downloadHits += 1;
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="test.mp4"',
      });
      res.end(`payload-from-${name}`);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    getDownloadHits: () => downloadHits,
    close: () =>
      new Promise<void>((resolve) => {
        srv.closeAllConnections?.();
        srv.close(() => resolve());
      }),
  };
}

async function startGateway(stateDir: string, adminKey: string) {
  const gw = createGatewayApp({
    env: {
      GATEWAY_ADMIN_KEY: adminKey,
      GATEWAY_CONFIG_KEY: 'test-config-key-32-bytes-long-abc123',
      GATEWAY_INSTANCE_ID: 'gateway-a',
    },
    stateDir,
    allowPrivateWorkers: true,
    startHealthScheduler: false,
    requireConfigKeyInProduction: false,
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

test('Control Center: attribution headers, attribution filtering, server logs filtering, and secret redaction', async () => {
  const dir = makeTempDir('omnidrop-cc-attr-');
  const adminKey = 'admin-secret-key-xyz-123456';
  const worker1 = await startMockWorker('alpha', 'w1-secret-key-999999');
  const worker2 = await startMockWorker('beta', 'w2-secret-key-888888');
  const gw = await startGateway(dir, adminKey);

  try {
    // Configure worker-01 & worker-02 with friendly display names and backendType
    const headers = {
      'Content-Type': 'application/json',
      'x-gateway-admin-key': adminKey,
    };
    const r1 = await fetch(`${gw.baseUrl}/gateway-admin/servers/worker-01`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'Render US-East Node',
        url: worker1.baseUrl,
        apiKey: 'w1-secret-key-999999',
        enabled: true,
        priority: 1,
        backendType: 'node_express',
      }),
    });
    assert.equal(r1.status, 200);
    const j1 = (await r1.json()) as any;
    assert.equal(j1.server.backendType, 'node_express');

    const r2 = await fetch(`${gw.baseUrl}/gateway-admin/servers/worker-02`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'Render EU-West Node',
        url: worker2.baseUrl,
        apiKey: 'w2-secret-key-888888',
        enabled: false,
        priority: 2,
        backendType: 'python_fastapi',
      }),
    });
    assert.equal(r2.status, 200);
    const j2 = (await r2.json()) as any;
    assert.equal(j2.server.backendType, 'python_fastapi');
    assert.equal(j2.server.id, 'worker-02');

    // Run health check on worker-01
    await fetch(`${gw.baseUrl}/gateway-admin/servers/worker-01/check`, {
      method: 'POST',
      headers,
    });

    // Perform a real video download through gateway (should attribute to worker-01)
    const dlRes = await fetch(`${gw.baseUrl}/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: 'https://example.com/video',
        quality: '720p',
        title: 'Sample Clip',
      }),
    });
    assert.equal(dlRes.status, 200);
    const body = await dlRes.text();
    assert.equal(body, 'payload-from-alpha');
    assert.ok(dlRes.headers.get('x-omnidrop-request-id'));
    assert.equal(dlRes.headers.get('x-omnidrop-worker'), 'worker-01');
    assert.equal(dlRes.headers.get('x-omnidrop-worker-name'), 'Render US-East Node');
    assert.equal(dlRes.headers.get('x-omnidrop-gateway'), 'gateway-a');

    // Verify GET /gateway-admin/attribution filtering and pagination
    const attrRes = await fetch(
      `${gw.baseUrl}/gateway-admin/attribution?workerId=worker-01&status=success&mediaType=video&page=1&limit=10`,
      { headers }
    );
    assert.equal(attrRes.status, 200);
    const attrJson = (await attrRes.json()) as any;
    assert.equal(attrJson.total >= 1, true);
    assert.equal(attrJson.records[0].workerId, 'worker-01');
    assert.equal(attrJson.records[0].workerName, 'Render US-East Node');
    assert.equal(attrJson.records[0].mediaType, 'video');
    assert.equal(attrJson.records[0].status, 'success');

    // Verify GET /gateway-admin/logs filtering and zero secret leakage
    const logsRes = await fetch(
      `${gw.baseUrl}/gateway-admin/logs?serverId=worker-01&page=1&limit=50`,
      { headers }
    );
    assert.equal(logsRes.status, 200);
    const logsJson = (await logsRes.json()) as any;
    assert.equal(logsJson.total >= 1, true);
    const serialized = JSON.stringify(logsJson);
    assert.equal(serialized.includes('w1-secret-key-999999'), false);
    assert.equal(serialized.includes('w2-secret-key-888888'), false);
    assert.equal(serialized.includes(adminKey), false);
  } finally {
    await gw.close();
    await worker1.close();
    await worker2.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Control Center: single-worker testing mode isolates traffic and bulk enable/disable works cleanly', async () => {
  const dir = makeTempDir('omnidrop-cc-testmode-');
  const adminKey = 'admin-secret-key-mode-789';
  const worker1 = await startMockWorker('w1', 'k1-secret-111111');
  const worker2 = await startMockWorker('w2', 'k2-secret-222222');
  const gw = await startGateway(dir, adminKey);
  const headers = {
    'Content-Type': 'application/json',
    'x-gateway-admin-key': adminKey,
  };

  try {
    // Configure worker-01 (enabled) and worker-02 (disabled)
    await fetch(`${gw.baseUrl}/gateway-admin/servers/worker-01`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'Worker One',
        url: worker1.baseUrl,
        apiKey: 'k1-secret-111111',
        enabled: true,
        priority: 1,
      }),
    });
    await fetch(`${gw.baseUrl}/gateway-admin/servers/worker-02`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'Worker Two',
        url: worker2.baseUrl,
        apiKey: 'k2-secret-222222',
        enabled: false,
        priority: 2,
      }),
    });

    await fetch(`${gw.baseUrl}/gateway-admin/servers/check-all`, {
      method: 'POST',
      headers,
    });

    // Activate single-worker testing mode targeting disabled worker-02
    const startRes = await fetch(`${gw.baseUrl}/gateway-admin/testing-mode/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workerId: 'worker-02' }),
    });
    assert.equal(startRes.status, 200);
    const startJson = (await startRes.json()) as any;
    assert.equal(startJson.testingMode.active, true);
    assert.equal(startJson.testingMode.targetWorkerId, 'worker-02');

    // Ordinary public download MUST NOT hit worker-02 (must hit worker-01)
    const pubDl = await fetch(`${gw.baseUrl}/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: 'https://example.com/public',
        quality: '720p',
      }),
    });
    assert.equal(pubDl.status, 200);
    assert.equal(pubDl.headers.get('x-omnidrop-worker'), 'worker-01');
    assert.equal(worker1.getDownloadHits(), 1);
    assert.equal(worker2.getDownloadHits(), 0);

    // Explicit test traffic MUST hit worker-02 even though it is disabled
    const testDl = await fetch(`${gw.baseUrl}/download`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-omnidrop-test-mode': 'true',
        'x-omnidrop-force-worker': 'worker-02',
      },
      body: JSON.stringify({
        url: 'https://example.com/probe',
        quality: '720p',
      }),
    });
    assert.equal(testDl.status, 200);
    assert.equal(testDl.headers.get('x-omnidrop-worker'), 'worker-02');
    assert.equal(worker2.getDownloadHits(), 1);

    // Exit testing mode
    const stopRes = await fetch(`${gw.baseUrl}/gateway-admin/testing-mode/stop`, {
      method: 'POST',
      headers,
    });
    assert.equal(stopRes.status, 200);
    const stopJson = (await stopRes.json()) as any;
    assert.equal(stopJson.testingMode.active, false);

    // Bulk disable all workers
    const disableRes = await fetch(`${gw.baseUrl}/gateway-admin/workers/bulk-disable`, {
      method: 'POST',
      headers,
    });
    assert.equal(disableRes.status, 200);
    const disableJson = (await disableRes.json()) as any;
    assert.equal(disableJson.servers.every((s: any) => s.enabled === false), true);

    // Bulk enable all workers
    const enableRes = await fetch(`${gw.baseUrl}/gateway-admin/workers/bulk-enable`, {
      method: 'POST',
      headers,
    });
    assert.equal(enableRes.status, 200);
    const enableJson = (await enableRes.json()) as any;
    assert.equal(enableJson.servers.every((s: any) => s.enabled === true), true);
  } finally {
    await gw.close();
    await worker1.close();
    await worker2.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Control Center UI: DeveloperScreen exposes all 7 redesigned tabs and preserves offline local auth rules', () => {
  const uiSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/DeveloperScreen.tsx'),
    'utf8'
  );
  for (const tab of ['overview', 'gateways', 'workers', 'history', 'logs', 'diagnostics', 'settings']) {
    assert.equal(uiSrc.includes(`id: "${tab}"`) || uiSrc.includes(`id: '${tab}'`), true, `Missing tab: ${tab}`);
  }
  assert.equal(uiSrc.includes('normalizeFourWorkerSlots'), true);
  assert.equal(uiSrc.includes('localStorage'), false);
  assert.equal(uiSrc.includes('sessionStorage'), false);
  assert.equal(uiSrc.includes('/api/dev/'), false);
  assert.equal(uiSrc.includes('DeveloperOverviewTab'), true);
  assert.equal(uiSrc.includes('DeveloperGatewaysTab'), true);
  assert.equal(uiSrc.includes('DeveloperWorkersTab'), true);
  assert.equal(uiSrc.includes('DeveloperHistoryTab'), true);
  assert.equal(uiSrc.includes('DeveloperLogsTab'), true);
  assert.equal(uiSrc.includes('DeveloperDiagnosticsTab'), true);
  assert.equal(uiSrc.includes('DeveloperSettingsTab'), true);
});
