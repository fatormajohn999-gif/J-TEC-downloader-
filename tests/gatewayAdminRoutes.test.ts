import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createGatewayApp } from '../gateway';
import { createWorkerApp } from '../server';
import {
  bootstrapGatewayAdminKey,
  fetchGatewayAdminOverview,
  GatewayAdminRequestError,
  testBothServers,
} from '../src/services/api';
import type { AppSettings } from '../src/types';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeClientSettings(
  primaryUrl: string,
  backupUrl = '',
  apiKey = ''
): AppSettings {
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

async function getFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      srv.close(() => resolve(addr.port));
    });
  });
}

async function waitForHttpReady(url: string, timeoutMs = 10_000): Promise<Response> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status > 0) return res;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw lastErr instanceof Error ? lastErr : new Error(`Timed out waiting for ${url}`);
}

test('Both Gateway and Worker Express apps mount /gateway-admin & /api/gateway-admin routes cleanly alongside /info & /download', async () => {
  const gwDir = makeTempDir('omnidrop-gw-routes-');
  const wkDir = makeTempDir('omnidrop-wk-routes-');

  const worker = createWorkerApp({
    env: {
      APP_API_KEY: 'worker-secret-key',
      GATEWAY_CONFIG_KEY: 'worker-gw-config-secret-2026',
    },
    stateDir: wkDir,
    allowPrivateWorkers: true,
  });
  const wkSrv = http.createServer(worker.app);
  await new Promise<void>((r) => wkSrv.listen(0, '127.0.0.1', r));
  const wkPort = (wkSrv.address() as { port: number }).port;
  const wkBase = `http://127.0.0.1:${wkPort}`;

  const gw = createGatewayApp({
    env: {
      APP_API_KEY: 'client-gateway-key',
      GATEWAY_CONFIG_KEY: 'gateway-config-secret-2026',
      GATEWAY_INSTANCE_ID: 'gateway-a',
    },
    stateDir: gwDir,
    allowPrivateWorkers: true,
    startHealthScheduler: false,
  });
  const gwSrv = http.createServer(gw.app);
  await new Promise<void>((r) => gwSrv.listen(0, '127.0.0.1', r));
  const gwPort = (gwSrv.address() as { port: number }).port;
  const gwBase = `http://127.0.0.1:${gwPort}`;

  try {
    // 1. Both Gateway and Worker report routes.gatewayAdmin: true on /health and expose /gateway-admin/health
    for (const base of [gwBase, wkBase]) {
      const hRes = await fetch(`${base}/health`);
      assert.equal(hRes.status, 200);
      const hJson = (await hRes.json()) as {
        routes?: { gatewayAdmin?: boolean; gateway?: boolean; info?: boolean; download?: boolean };
        devAuth?: { routes?: string[] };
      };
      assert.equal(hJson.routes?.gatewayAdmin, true);
      assert.equal(hJson.routes?.gateway, true);
      assert.equal(hJson.routes?.info, true);
      assert.equal(hJson.routes?.download, true);
      assert.ok(hJson.devAuth?.routes?.includes('/gateway-admin'));
      assert.ok(hJson.devAuth?.routes?.includes('/api/gateway-admin'));

      const gaHealth = await fetch(`${base}/gateway-admin/health`);
      assert.equal(gaHealth.status, 200);
      const gaJson = (await gaHealth.json()) as { ok?: boolean; mounted?: boolean; adminKeyConfigured?: boolean };
      assert.equal(gaJson.ok, true);
      assert.equal(gaJson.mounted, true);
      assert.equal(gaJson.adminKeyConfigured, false);

      const apiGaHealth = await fetch(`${base}/api/gateway-admin/health`);
      assert.equal(apiGaHealth.status, 200);

      // Unauthenticated privileged admin route returns 401 (never 404!)
      const unauthOverview = await fetch(`${base}/gateway-admin/overview`);
      assert.equal(unauthOverview.status, 401);
      const apiUnauthOverview = await fetch(`${base}/api/gateway-admin/overview`);
      assert.equal(apiUnauthOverview.status, 401);
    }

    // 2. Bootstrap key on Gateway -> configure Worker 1 -> probe -> verify overview -> repeat bootstrap returns 409
    const bootRes = await fetch(`${gwBase}/gateway-admin/admin-key/bootstrap`, {
      method: 'POST',
      headers: {
        'x-api-key': 'client-gateway-key',
        'X-Requested-With': 'OmniDrop',
      },
      body: '{}',
    });
    assert.equal(bootRes.status, 200);
    const bootData = (await bootRes.json()) as { adminKey: string };
    assert.match(bootData.adminKey, /^[0-9a-f]{64}$/);

    const repeatBoot = await fetch(`${gwBase}/gateway-admin/admin-key/bootstrap`, {
      method: 'POST',
      headers: {
        'x-api-key': 'client-gateway-key',
        'X-Requested-With': 'OmniDrop',
      },
      body: '{}',
    });
    assert.equal(repeatBoot.status, 409);

    // Configure Worker 1 via /gateway-admin/servers/server-1
    const saveWkRes = await fetch(`${gwBase}/gateway-admin/servers/server-1`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': 'client-gateway-key',
        'x-gateway-admin-key': bootData.adminKey,
        'X-Requested-With': 'OmniDrop',
      },
      body: JSON.stringify({
        name: 'Worker 1 Local',
        url: wkBase,
        apiKey: 'worker-secret-key',
        enabled: true,
        priority: 1,
      }),
    });
    assert.equal(saveWkRes.status, 200);

    // Check all peers via /gateway-admin/servers/check-all
    const checkAllRes = await fetch(`${gwBase}/gateway-admin/servers/check-all`, {
      method: 'POST',
      headers: {
        'x-api-key': 'client-gateway-key',
        'x-gateway-admin-key': bootData.adminKey,
        'X-Requested-With': 'OmniDrop',
      },
      body: '{}',
    });
    assert.equal(checkAllRes.status, 200);
    const checkJson = (await checkAllRes.json()) as { summary: { onlineCount: number } };
    assert.equal(checkJson.summary.onlineCount, 1);

    // Authenticated overview returns 200 & hides plaintext worker key
    const okOverview = await fetch(`${gwBase}/gateway-admin/overview`, {
      headers: {
        'x-gateway-admin-key': bootData.adminKey,
      },
    });
    assert.equal(okOverview.status, 200);
    const okText = await okOverview.text();
    assert.equal(okText.includes('worker-secret-key'), false);
    assert.equal(okText.includes(bootData.adminKey), false);

    // Client downloader routes (/info and /download validation) continue working through Gateway -> Worker
    const infoProxyRes = await fetch(`${gwBase}/info`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': 'client-gateway-key',
      },
      body: JSON.stringify({ url: 'invalid-url' }),
    });
    assert.equal(infoProxyRes.status, 400);

    const dlProxyRes = await fetch(`${gwBase}/download`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': 'client-gateway-key',
      },
      body: JSON.stringify({ url: 'invalid-url' }),
    });
    assert.equal(dlProxyRes.status, 400);
  } finally {
    try { gw.health.stopScheduler(); } catch {}
    try { worker.shutdownChildren(); } catch {}
    await new Promise<void>((r) => {
      gwSrv.closeAllConnections?.();
      gwSrv.close(() => r());
    });
    await new Promise<void>((r) => {
      wkSrv.closeAllConnections?.();
      wkSrv.close(() => r());
    });
    fs.rmSync(gwDir, { recursive: true, force: true });
    fs.rmSync(wkDir, { recursive: true, force: true });
  }
});

test('Production compiled bundles (dist-server/gateway.mjs & dist-server/server.mjs) expose /gateway-admin routes when launched under NODE_ENV=production', async (t) => {
  const gatewayBundle = path.resolve(process.cwd(), 'dist-server/gateway.mjs');
  const workerBundle = path.resolve(process.cwd(), 'dist-server/server.mjs');
  if (!fs.existsSync(gatewayBundle) || !fs.existsSync(workerBundle)) {
    t.skip('dist-server bundles not yet built; run npm run build first');
    return;
  }

  for (const target of [
    { label: 'gateway-bundle', entry: gatewayBundle },
    { label: 'worker-bundle', entry: workerBundle },
  ]) {
    const port = await getFreePort();
    const stateDir = makeTempDir(`omnidrop-prod-${target.label}-`);
    const child = spawn(process.execPath, [target.entry], {
      env: {
        ...process.env,
        NODE_ENV: 'production',
        PORT: String(port),
        APP_API_KEY: 'prod-bundle-client-key',
        GATEWAY_CONFIG_KEY: 'prod-bundle-config-secret-2026',
        GATEWAY_STATE_DIR: stateDir,
        DEV_AUTH_STATE_DIR: stateDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
      const base = `http://127.0.0.1:${port}`;
      const healthRes = await waitForHttpReady(`${base}/health`, 12_000);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as {
        routes?: { gatewayAdmin?: boolean };
        devAuth?: { routes?: string[] };
      };
      assert.equal(
        healthJson.routes?.gatewayAdmin,
        true,
        `${target.label} production /health must report routes.gatewayAdmin: true`
      );

      const gaHealthRes = await fetch(`${base}/gateway-admin/health`);
      assert.equal(gaHealthRes.status, 200);

      // Verify unauthenticated overview returns 401, NOT 404 from SPA catch-all
      const unauthOverview = await fetch(`${base}/gateway-admin/overview`);
      assert.equal(unauthOverview.status, 401);

      // Verify bootstrap works in production bundle -> 200, then repeat -> 409, then overview -> 200
      const bootRes = await fetch(`${base}/gateway-admin/admin-key/bootstrap`, {
        method: 'POST',
        headers: {
          'x-api-key': 'prod-bundle-client-key',
          'X-Requested-With': 'OmniDrop',
        },
        body: '{}',
      });
      assert.equal(bootRes.status, 200);
      const bootData = (await bootRes.json()) as { adminKey: string };
      assert.match(bootData.adminKey, /^[0-9a-f]{64}$/);

      const authOverview = await fetch(`${base}/gateway-admin/overview`, {
        headers: { 'x-gateway-admin-key': bootData.adminKey },
      });
      assert.equal(authOverview.status, 200);
    } finally {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 2_000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }
});

test('Frontend client distinguishes HTTP 404 (missing /gateway-admin routes) from HTTP 401/403 (auth error)', async () => {
  // Simulate an older backend or wrong deployment where /health -> 200, /gateway-admin/* -> 404
  const legacyServer = http.createServer((req, res) => {
    if (req.url === '/health' || req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', routes: { health: true } }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });
  await new Promise<void>((r) => legacyServer.listen(0, '127.0.0.1', r));
  const legacyPort = (legacyServer.address() as { port: number }).port;
  const legacySettings = makeClientSettings(`http://127.0.0.1:${legacyPort}`, '', 'my-saved-api-key');

  // Simulate an updated server rejecting wrong GATEWAY_ADMIN_KEY (401)
  const authRejectServer = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', routes: { health: true, gatewayAdmin: true } }));
      return;
    }
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Gateway Admin Key required.', code: 'GATEWAY_AUTH_REQUIRED' }));
  });
  await new Promise<void>((r) => authRejectServer.listen(0, '127.0.0.1', r));
  const authPort = (authRejectServer.address() as { port: number }).port;
  const authSettings = makeClientSettings(`http://127.0.0.1:${authPort}`, '', 'my-saved-api-key');

  try {
    // Health probe succeeds and flags gatewayAdminMounted === false
    const legacyProbes = await testBothServers(legacySettings);
    assert.equal(legacyProbes.primary.ok, true);
    assert.equal(legacyProbes.primary.gatewayAdminMounted, false);

    // /gateway-admin/overview 404 throws GatewayAdminRequestError with isMissingEndpoint=true, isAuthError=false
    await assert.rejects(
      () => fetchGatewayAdminOverview(legacySettings, { gatewayAdminKey: 'any-key' }),
      (err: unknown) => {
        assert.ok(err instanceof GatewayAdminRequestError);
        assert.equal(err.status, 404);
        assert.equal(err.isMissingEndpoint, true);
        assert.equal(err.isAuthError, false);
        assert.equal(err.code, 'MISSING_GATEWAY_ADMIN_ROUTES');
        return true;
      }
    );

    // /gateway-admin/admin-key/bootstrap 404 throws GatewayAdminRequestError with isMissingEndpoint=true
    await assert.rejects(
      () => bootstrapGatewayAdminKey(legacySettings),
      (err: unknown) => {
        assert.ok(err instanceof GatewayAdminRequestError);
        assert.equal(err.status, 404);
        assert.equal(err.isMissingEndpoint, true);
        assert.equal(err.isAuthError, false);
        return true;
      }
    );

    // Auth 401 throws GatewayAdminRequestError with isAuthError=true, isMissingEndpoint=false
    await assert.rejects(
      () => fetchGatewayAdminOverview(authSettings, { gatewayAdminKey: 'wrong-key' }),
      (err: unknown) => {
        assert.ok(err instanceof GatewayAdminRequestError);
        assert.equal(err.status, 401);
        assert.equal(err.isAuthError, true);
        assert.equal(err.isMissingEndpoint, false);
        return true;
      }
    );
  } finally {
    await new Promise<void>((r) => legacyServer.close(() => r()));
    await new Promise<void>((r) => authRejectServer.close(() => r()));
  }
});

test('DeveloperScreen guards against re-fetch loops, preserves saved config on 404, and stays offline-capable', () => {
  const uiSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/DeveloperScreen.tsx'),
    'utf8'
  );

  // Must remain cleanly decoupled from browser storage & legacy /api/dev routes
  assert.equal(uiSrc.includes('localStorage'), false);
  assert.equal(uiSrc.includes('sessionStorage'), false);
  assert.equal(uiSrc.includes('/api/dev/'), false);

  // Loop-prevention & 404 missing-endpoint diagnostic contracts
  assert.equal(uiSrc.includes('wasOpenRef.current'), true);
  assert.equal(uiSrc.includes('GatewayAdminRequestError'), true);
  assert.equal(uiSrc.includes('showMissingEndpointDiagnostic'), true);
  assert.equal(uiSrc.includes('Gateway Admin Endpoints Missing (HTTP 404)'), true);
  assert.equal(uiSrc.includes('Retry Gateway Check'), true);

  // Ensure loadGatewayOverview never clears user URLs, API keys, or signs user out on error
  const loadOverviewBlock = uiSrc.match(/const loadGatewayOverview = useCallback\([\s\S]*?\n  \);/);
  assert.ok(loadOverviewBlock, 'loadGatewayOverview must exist');
  assert.equal(loadOverviewBlock[0].includes('setGatewayUrlInput'), false);
  assert.equal(loadOverviewBlock[0].includes('setApiKey'), false);
  assert.equal(loadOverviewBlock[0].includes('setBackupBackendUrl'), false);
  assert.equal(loadOverviewBlock[0].includes('setBackupApiKey'), false);
  assert.equal(loadOverviewBlock[0].includes('setAuthPhase'), false);
});
