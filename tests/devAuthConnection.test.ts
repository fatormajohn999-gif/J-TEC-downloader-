import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import {
  createDevAuthController,
  generateTotpCodeForStep,
  hashPasswordScrypt,
} from '../server/devAuth';
import {
  checkServerHealth,
  executeDevApiRequest,
  getAuthBaseUrl,
  getAuthServerCandidates,
  probeDevAuthStatus,
  resolveAuthoritativeServerConfig,
  testBothServers,
  type NativeDevRequestOptions,
  type NativeDevRequestResult,
  type NativeServerConfigSnapshot,
} from '../src/services/api';
import type { AppSettings } from '../src/types';

function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    backendUrl: '',
    apiKey: '',
    backupBackendUrl: '',
    backupApiKey: '',
    autoSwitchToBackup: true,
    defaultQuality: 'best',
    floatingBubbleEnabled: false,
    persistentNotificationEnabled: false,
    autoDetectClipboard: true,
    ...overrides,
  };
}

const TEST_OWNER_EMAIL = 'owner@omnidrop.example';
const TEST_OWNER_PASSWORD = 'OwnerStrongPassword#2026';

function makeValidEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    DEV_OWNER_EMAIL: TEST_OWNER_EMAIL,
    DEV_OWNER_PASSWORD_HASH: hashPasswordScrypt(TEST_OWNER_PASSWORD),
    DEV_SESSION_SECRET: 'devconn-test-session-secret-0123456',
    DEV_TOTP_ENCRYPTION_KEY: 'devconn-test-totp-key-0123456789ab',
    ...overrides,
  };
}

function makeTempStateDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'omnidrop-devconn-test-'));
}

async function authenticateTestSession(
  baseUrl: string,
  headers: Record<string, string> = {}
): Promise<string> {
  const loginRes = await fetch(`${baseUrl}/api/dev/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'OmniDrop', ...headers },
    body: JSON.stringify({ email: TEST_OWNER_EMAIL, password: TEST_OWNER_PASSWORD }),
  });
  const loginJson = await loginRes.json();
  const qrRes = await fetch(`${baseUrl}/api/dev/totp/enroll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'OmniDrop', ...headers },
    body: JSON.stringify({ challengeToken: loginJson.challengeToken }),
  });
  const qrJson = await qrRes.json();
  const code = generateTotpCodeForStep(qrJson.manualEntryKey, Math.floor(Date.now() / 1000 / 30));
  const confirmRes = await fetch(`${baseUrl}/api/dev/totp/enroll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'OmniDrop', ...headers },
    body: JSON.stringify({ challengeToken: loginJson.challengeToken, code }),
  });
  const confirmJson = await confirmRes.json();
  return confirmJson.sessionToken;
}

async function startAuthServer(options: {
  env: NodeJS.ProcessEnv;
  stateDir: string;
}) {
  const controller = createDevAuthController({
    env: options.env,
    stateDir: options.stateDir,
    ytdlpBinPath: 'yt-dlp',
  });
  const app = express();
  app.set('trust proxy', 1);
  app.use('/api/dev', express.json({ limit: '64kb' }), controller.router);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function startCustomHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('URL resolution: Android uses primary, backup-only when backendUrl is empty, sticky backup order, and null when unconfigured', () => {
  const primaryOnly = makeSettings({ backendUrl: 'primary.example.com/' });
  assert.equal(getAuthBaseUrl(primaryOnly, { isNative: true }), 'https://primary.example.com');

  const backupOnlyAutoOn = makeSettings({
    backendUrl: '',
    backupBackendUrl: 'https://backup.example.com/',
    autoSwitchToBackup: true,
  });
  assert.equal(getAuthBaseUrl(backupOnlyAutoOn, { isNative: true }), 'https://backup.example.com');

  const backupOnlyAutoOff = makeSettings({
    backendUrl: '   ',
    backupBackendUrl: 'https://backup.example.com',
    autoSwitchToBackup: false,
  });
  assert.equal(getAuthBaseUrl(backupOnlyAutoOff, { isNative: true }), 'https://backup.example.com');

  const bothStickyBackup = makeSettings({
    backendUrl: 'https://primary.example.com',
    backupBackendUrl: 'https://backup.example.com',
    autoSwitchToBackup: true,
  });
  assert.deepEqual(
    getAuthServerCandidates(bothStickyBackup, { isNative: true, stickyActive: 'backup' }),
    [
      { role: 'backup', baseUrl: 'https://backup.example.com' },
      { role: 'primary', baseUrl: 'https://primary.example.com' },
    ]
  );
  assert.equal(
    getAuthBaseUrl(bothStickyBackup, { isNative: true, stickyActive: 'backup' }),
    'https://backup.example.com'
  );

  const unconfigured = makeSettings({ backendUrl: '', backupBackendUrl: '' });
  assert.equal(getAuthBaseUrl(unconfigured, { isNative: true }), null);
  assert.deepEqual(getAuthServerCandidates(unconfigured, { isNative: true }), []);

  // Web resolves same-origin '' fallback when remote URLs are absent or appended
  assert.equal(getAuthBaseUrl(unconfigured, { isNative: false }), '');
  assert.deepEqual(getAuthServerCandidates(bothStickyBackup, { isNative: false, stickyActive: 'primary' }), [
    { role: 'primary', baseUrl: 'https://primary.example.com' },
    { role: 'backup', baseUrl: 'https://backup.example.com' },
    { role: 'primary', baseUrl: '' },
  ]);
});

test('Android with configured primary server and backup-only (empty backendUrl) hits /api/dev/status cleanly', async () => {
  const dir = makeTempStateDir();
  const srv = await startAuthServer({ env: makeValidEnv(), stateDir: dir });

  try {
    const resPrimary = await probeDevAuthStatus(
      makeSettings({ backendUrl: srv.baseUrl }),
      { isNative: true }
    );
    assert.equal(resPrimary.ok, true);
    if (resPrimary.ok) {
      assert.equal(resPrimary.baseUrl, srv.baseUrl);
      assert.equal(resPrimary.role, 'primary');
      assert.equal(resPrimary.status.ready, true);
      assert.equal(resPrimary.status.authRequired, true);
    }

    const resBackupOnly = await probeDevAuthStatus(
      makeSettings({ backendUrl: '', backupBackendUrl: srv.baseUrl, autoSwitchToBackup: false }),
      { isNative: true }
    );
    assert.equal(resBackupOnly.ok, true);
    if (resBackupOnly.ok) {
      assert.equal(resBackupOnly.baseUrl, srv.baseUrl);
      assert.equal(resBackupOnly.role, 'backup');
      assert.equal(resBackupOnly.status.ready, true);
    }
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Primary failure (network error and HTTP 503/404) automatically falls back to configured backup server', async () => {
  const dirBackup = makeTempStateDir();
  const backupSrv = await startAuthServer({ env: makeValidEnv(), stateDir: dirBackup });
  const failingPrimarySrv = await startCustomHttpServer((_req, res) => {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Starting up' }));
  });

  // Closed port simulating unreachable primary network failure
  const closedSrv = await startCustomHttpServer((_req, res) => res.end());
  const deadPrimaryUrl = closedSrv.baseUrl;
  await closedSrv.close();

  try {
    const afterHttp503 = await probeDevAuthStatus(
      makeSettings({
        backendUrl: failingPrimarySrv.baseUrl,
        backupBackendUrl: backupSrv.baseUrl,
        autoSwitchToBackup: true,
      }),
      { isNative: true }
    );
    assert.equal(afterHttp503.ok, true);
    if (afterHttp503.ok) {
      assert.equal(afterHttp503.role, 'backup');
      assert.equal(afterHttp503.baseUrl, backupSrv.baseUrl);
      assert.equal(afterHttp503.status.ready, true);
    }

    const afterNetFail = await probeDevAuthStatus(
      makeSettings({
        backendUrl: deadPrimaryUrl,
        backupBackendUrl: backupSrv.baseUrl,
        autoSwitchToBackup: true,
      }),
      { isNative: true }
    );
    assert.equal(afterNetFail.ok, true);
    if (afterNetFail.ok) {
      assert.equal(afterNetFail.role, 'backup');
      assert.equal(afterNetFail.baseUrl, backupSrv.baseUrl);
    }
  } finally {
    await failingPrimarySrv.close();
    await backupSrv.close();
    fs.rmSync(dirBackup, { recursive: true, force: true });
  }
});

test('Error classification: separates missing_config, http_error, invalid_response, and network_error without leaking URLs or secrets', async () => {
  let fetchCalled = false;
  const unconfiguredRes = await probeDevAuthStatus(
    makeSettings({ backendUrl: '', backupBackendUrl: '' }),
    {
      isNative: true,
      fetchImpl: (async () => {
        fetchCalled = true;
        throw new Error('Should not be called');
      }) as typeof fetch,
    }
  );
  assert.equal(fetchCalled, false);
  assert.equal(unconfiguredRes.ok, false);
  if (!unconfiguredRes.ok) {
    assert.equal(unconfiguredRes.kind, 'missing_config');
  }

  const secretKey = 'super-secret-api-key-123';
  const secretUrl = 'https://secret-backend.internal.example:8443';

  const httpErrSrv = await startCustomHttpServer((_req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });
  const htmlSrv = await startCustomHttpServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><html><body>SPA Index</body></html>');
  });
  const badJsonShapeSrv = await startCustomHttpServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  const closedSrv = await startCustomHttpServer((_req, res) => res.end());
  const closedUrl = closedSrv.baseUrl;
  await closedSrv.close();

  try {
    const httpErrRes = await probeDevAuthStatus(
      makeSettings({ backendUrl: httpErrSrv.baseUrl, apiKey: secretKey }),
      { isNative: true }
    );
    assert.equal(httpErrRes.ok, false);
    if (!httpErrRes.ok) {
      assert.equal(httpErrRes.kind, 'http_error');
      assert.equal(httpErrRes.httpStatus, 404);
      assert.equal(httpErrRes.message.includes(httpErrSrv.baseUrl), false);
      assert.equal(httpErrRes.message.includes(secretKey), false);
    }

    const htmlRes = await probeDevAuthStatus(
      makeSettings({ backendUrl: htmlSrv.baseUrl }),
      { isNative: true }
    );
    assert.equal(htmlRes.ok, false);
    if (!htmlRes.ok) {
      assert.equal(htmlRes.kind, 'invalid_response');
      assert.equal(htmlRes.message.includes(htmlSrv.baseUrl), false);
    }

    const badShapeRes = await probeDevAuthStatus(
      makeSettings({ backendUrl: badJsonShapeSrv.baseUrl }),
      { isNative: true }
    );
    assert.equal(badShapeRes.ok, false);
    if (!badShapeRes.ok) {
      assert.equal(badShapeRes.kind, 'invalid_response');
    }

    const netErrRes = await probeDevAuthStatus(
      makeSettings({ backendUrl: closedUrl, apiKey: secretKey }),
      { isNative: true, online: true }
    );
    assert.equal(netErrRes.ok, false);
    if (!netErrRes.ok) {
      assert.equal(netErrRes.kind, 'network_error');
      assert.equal(netErrRes.message.includes(closedUrl), false);
      assert.equal(netErrRes.message.includes(secretKey), false);
    }

    const offlineRes = await probeDevAuthStatus(
      makeSettings({ backendUrl: secretUrl, apiKey: secretKey }),
      {
        isNative: true,
        online: false,
        fetchImpl: (async () => {
          throw new TypeError('Failed to fetch');
        }) as typeof fetch,
      }
    );
    assert.equal(offlineRes.ok, false);
    if (!offlineRes.ok) {
      assert.equal(offlineRes.kind, 'network_error');
      assert.match(offlineRes.message, /offline/i);
      assert.equal(offlineRes.message.includes(secretUrl), false);
      assert.equal(offlineRes.message.includes(secretKey), false);
    }
  } finally {
    await httpErrSrv.close();
    await htmlSrv.close();
    await badJsonShapeSrv.close();
  }
});

test('CORS, Origin validation, CSRF protection, and Android Capacitor origins work securely together', async () => {
  const dir = makeTempStateDir();
  const env = makeValidEnv({
    ALLOWED_ORIGIN: 'https://panel.omnidrop.example/',
  });
  const srv = await startAuthServer({ env, stateDir: dir });

  try {
    const trustedOrigins = [
      'https://localhost',
      'http://localhost',
      'http://localhost:5173',
      'http://127.0.0.1:3000',
      'capacitor://localhost',
      'ionic://localhost',
      'https://panel.omnidrop.example',
    ];

    for (const origin of trustedOrigins) {
      const preflight = await fetch(`${srv.baseUrl}/api/dev/status`, {
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'Content-Type, Authorization, X-Requested-With',
        },
      });
      assert.equal(preflight.status, 204, `Preflight failed for ${origin}`);
      assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
      assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');
      assert.notEqual(preflight.headers.get('access-control-allow-origin'), '*');

      const getRes = await fetch(`${srv.baseUrl}/api/dev/status`, {
        headers: { Origin: origin },
      });
      assert.equal(getRes.status, 200, `GET /api/dev/status failed for ${origin}`);
      assert.equal(getRes.headers.get('access-control-allow-origin'), origin);
    }

    const untrusted = await fetch(`${srv.baseUrl}/api/dev/status`, {
      headers: { Origin: 'https://evil-site.example.org' },
    });
    assert.equal(untrusted.status, 403);
    assert.equal(untrusted.headers.get('access-control-allow-origin'), null);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Android ignores stale non-empty settings.backendUrl when native configuration provides actual server; status and subsequent auth hit same backend', async () => {
  const dir = makeTempStateDir();
  const actualSrv = await startAuthServer({ env: makeValidEnv(), stateDir: dir });

  let staleHitCount = 0;
  const staleSrv = await startCustomHttpServer((_req, res) => {
    staleHitCount += 1;
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Outdated server' }));
  });

  try {
    const staleSavedSettings = makeSettings({
      backendUrl: staleSrv.baseUrl,
      backupBackendUrl: 'https://outdated-backup.invalid',
      autoSwitchToBackup: true,
    });

    let nativeLookupCount = 0;
    const resolved = await resolveAuthoritativeServerConfig(staleSavedSettings, {
      isNative: true,
      getNativeServerConfigFn: async () => {
        nativeLookupCount += 1;
        return {
          backendUrl: actualSrv.baseUrl,
          backupBackendUrl: '',
          autoSwitchToBackup: true,
          activeServer: 'primary',
          candidates: [{ role: 'primary', baseUrl: actualSrv.baseUrl }],
        };
      },
    });

    assert.equal(nativeLookupCount, 1, 'Must always query native server config even when settings.backendUrl is non-empty');
    assert.equal(resolved.source, 'native');
    assert.equal(resolved.settings.backendUrl, actualSrv.baseUrl);
    assert.deepEqual(resolved.candidates, [{ role: 'primary', baseUrl: actualSrv.baseUrl }]);

    const statusProbe = await probeDevAuthStatus(resolved.settings, {
      isNative: true,
      stickyActive: resolved.stickyActive,
      candidates: resolved.candidates,
    });
    assert.equal(statusProbe.ok, true);
    assert.equal(staleHitCount, 0, 'Stale URL must never be contacted when native config provides actual server');
    if (!statusProbe.ok) return;

    assert.equal(statusProbe.baseUrl, actualSrv.baseUrl);
    assert.equal(statusProbe.status.ready, true);
    assert.equal(statusProbe.status.authRequired, true);

    // Unauthenticated /diagnostics fails closed (401); authenticated Bearer request hits same resolved server
    const unauthDiagRes = await executeDevApiRequest(
      '/api/dev/diagnostics',
      {},
      {
        isNative: true,
        settings: resolved.settings,
        targets: resolved.candidates,
        stickyActive: resolved.stickyActive,
        resolvedBaseUrl: statusProbe.baseUrl,
        resolvedRole: statusProbe.role,
        authPrefix: statusProbe.authPrefix,
      }
    );
    assert.equal(unauthDiagRes.status, 401);

    const token = await authenticateTestSession(actualSrv.baseUrl);
    const diagRes = await executeDevApiRequest(
      '/api/dev/diagnostics',
      {},
      {
        isNative: true,
        settings: resolved.settings,
        targets: resolved.candidates,
        stickyActive: resolved.stickyActive,
        resolvedBaseUrl: statusProbe.baseUrl,
        resolvedRole: statusProbe.role,
        authPrefix: statusProbe.authPrefix,
        bearerToken: token,
      }
    );
    assert.equal(diagRes.status, 200);
    const diagData = await diagRes.json();
    assert.equal(diagData.ok, true);
    assert.equal(diagData.authRequired, true);
    assert.equal(staleHitCount, 0);
  } finally {
    await staleSrv.close();
    await actualSrv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Android preserves native sticky-backup ordering and automatic failover from buildCandidateServers', async () => {
  const dirBackup = makeTempStateDir();
  const backupSrv = await startAuthServer({ env: makeValidEnv(), stateDir: dirBackup });
  const downPrimarySrv = await startCustomHttpServer((_req, res) => {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Bad gateway' }));
  });

  try {
    const resolvedStickyBackup = await resolveAuthoritativeServerConfig(
      makeSettings({ backendUrl: 'https://stale.example.com' }),
      {
        isNative: true,
        getNativeServerConfigFn: async () => ({
          backendUrl: downPrimarySrv.baseUrl,
          backupBackendUrl: backupSrv.baseUrl,
          autoSwitchToBackup: true,
          activeServer: 'backup',
          candidates: [
            { role: 'backup', baseUrl: backupSrv.baseUrl },
            { role: 'primary', baseUrl: downPrimarySrv.baseUrl },
          ],
        }),
      }
    );

    assert.equal(resolvedStickyBackup.stickyActive, 'backup');
    assert.deepEqual(resolvedStickyBackup.candidates, [
      { role: 'backup', baseUrl: backupSrv.baseUrl },
      { role: 'primary', baseUrl: downPrimarySrv.baseUrl },
    ]);

    const probe = await probeDevAuthStatus(resolvedStickyBackup.settings, {
      isNative: true,
      stickyActive: resolvedStickyBackup.stickyActive,
      candidates: resolvedStickyBackup.candidates,
    });
    assert.equal(probe.ok, true);
    if (probe.ok) {
      assert.equal(probe.role, 'backup');
      assert.equal(probe.baseUrl, backupSrv.baseUrl);
    }
  } finally {
    await downPrimarySrv.close();
    await backupSrv.close();
    fs.rmSync(dirBackup, { recursive: true, force: true });
  }
});

test('Health identity validation treats service label as diagnostic info and records safe diagnostics; 404 reports route missing', async () => {
  // Server with custom service label on /health and valid dev status
  const customHealthSrv = await startCustomHttpServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', service: 'custom-python-backend', version: '2.4.0' }));
    } else if (req.url === '/api/dev/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ready: true, authRequired: true, persistenceMode: 'persistent_disk' }));
    } else {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    }
  });

  // Server where /health succeeds but /api/dev/status returns 404
  const missingRouteSrv = await startCustomHttpServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', service: 'downloader-only' }));
    } else {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Route not mounted' }));
    }
  });

  try {
    const customResult = await probeDevAuthStatus(
      makeSettings({ backendUrl: customHealthSrv.baseUrl }),
      { isNative: true }
    );
    assert.equal(customResult.ok, true, 'Must not reject reachable backend due to custom service label');
    if (customResult.ok) {
      assert.equal(customResult.status.ready, true);
      assert.equal(customResult.status.authRequired, true);
      assert.ok(customResult.diagnostics);
      assert.equal(customResult.diagnostics.serverRole, 'primary');
      assert.equal(customResult.diagnostics.healthStatus, 200);
      assert.equal(customResult.diagnostics.devStatusStatus, 200);
      assert.equal(customResult.diagnostics.serviceLabel, 'custom-python-backend');
      assert.equal(customResult.diagnostics.buildId, '2.4.0');
      assert.equal(customResult.diagnostics.isJson, true);
    }

    const missingResult = await probeDevAuthStatus(
      makeSettings({ backendUrl: missingRouteSrv.baseUrl }),
      { isNative: true }
    );
    assert.equal(missingResult.ok, false);
    if (!missingResult.ok) {
      assert.equal(missingResult.kind, 'http_error');
      assert.equal(missingResult.httpStatus, 404);
      assert.match(missingResult.message, /does not contain the expected route/i);
      assert.equal(missingResult.message.includes(missingRouteSrv.baseUrl), false);
      assert.ok(missingResult.diagnostics);
      assert.equal(missingResult.diagnostics.healthStatus, 200);
      assert.equal(missingResult.diagnostics.devStatusStatus, 404);
      assert.equal(missingResult.diagnostics.serviceLabel, 'downloader-only');
    }
  } finally {
    await customHealthSrv.close();
    await missingRouteSrv.close();
  }
});

test('Timeout isolation: /health timing out does not abort /api/dev/status; slow /api/dev/status reports timeout without leaking secrets', async () => {
  const secretKey = 'secret-api-key-timeout-999';
  const slowHealthFastStatusSrv = await startCustomHttpServer((req, res) => {
    if (req.url === '/health') {
      // Hang longer than probe timeout so AbortController aborts /health
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok' }));
        }
      }, 400);
    } else if (req.url === '/api/dev/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ready: true, authRequired: false }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });

  const allSlowSrv = await startCustomHttpServer((_req, res) => {
    setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ready: true }));
      }
    }, 400);
  });

  try {
    // 1. /health times out at 80ms, but /api/dev/status gets a fresh AbortController and succeeds
    const isolatedRes = await probeDevAuthStatus(
      makeSettings({ backendUrl: slowHealthFastStatusSrv.baseUrl, apiKey: secretKey }),
      { isNative: true, timeoutMs: 80, online: true }
    );
    assert.equal(isolatedRes.ok, true, 'Timed-out /health must not abort /api/dev/status');
    if (isolatedRes.ok) {
      assert.equal(isolatedRes.authPrefix, '/api/dev');
      assert.equal(isolatedRes.status.ready, true);
      assert.equal(isolatedRes.diagnostics.probes.length, 2);
      assert.equal(isolatedRes.diagnostics.probes[0].endpoint, '/health');
      assert.equal(isolatedRes.diagnostics.probes[0].outcome, 'timeout');
      assert.equal(isolatedRes.diagnostics.probes[0].httpStatus, null);
      assert.equal(isolatedRes.diagnostics.probes[1].endpoint, '/api/dev/status');
      assert.equal(isolatedRes.diagnostics.probes[1].outcome, 'ok');
      assert.equal(isolatedRes.diagnostics.probes[1].httpStatus, 200);
    }

    // 2. Both /health and /api/dev/status time out -> classified as timeout with isJson: null
    const timeoutRes = await probeDevAuthStatus(
      makeSettings({ backendUrl: allSlowSrv.baseUrl, apiKey: secretKey }),
      { isNative: true, timeoutMs: 60, online: true }
    );
    assert.equal(timeoutRes.ok, false);
    if (!timeoutRes.ok) {
      assert.equal(timeoutRes.kind, 'timeout');
      assert.equal(timeoutRes.failureType, 'timeout');
      assert.ok(timeoutRes.diagnostics);
      assert.equal(timeoutRes.diagnostics.isJson, null);
      assert.equal(timeoutRes.diagnostics.failureType, 'timeout');
      assert.equal(timeoutRes.diagnostics.probes.length, 2);
      for (const p of timeoutRes.diagnostics.probes) {
        assert.equal(p.outcome, 'timeout');
        assert.equal(p.httpStatus, null);
        assert.equal(p.contentType, null);
        assert.equal(typeof p.elapsedMs, 'number');
        assert.ok(p.elapsedMs >= 0);
      }
      const serialized = JSON.stringify(timeoutRes);
      assert.equal(serialized.includes(allSlowSrv.baseUrl), false);
      assert.equal(serialized.includes('127.0.0.1'), false);
      assert.equal(serialized.includes(secretKey), false);
    }
  } finally {
    await slowHealthFastStatusSrv.close();
    await allSlowSrv.close();
  }
});

test('Failure classification distinguishes HTTP 502/503 gateway_unavailable, HTTP 404 vs missing_auth_routes, /dev fallback, and invalid JSON/HTML', async () => {
  const secretKey = 'secret-gateway-key-777';

  const srv502 = await startCustomHttpServer((req, res) => {
    res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><body>502 Bad Gateway</body></html>');
  });
  const srv503 = await startCustomHttpServer((req, res) => {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Service starting up' }));
  });
  const srvAll404 = await startCustomHttpServer((_req, res) => {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  });
  const srvHealth200MissingAuth = await startCustomHttpServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', service: 'omnidrop-downloader' }));
    } else {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ detail: 'Not Found' }));
    }
  });
  const srvDevFallback = await startCustomHttpServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
    } else if (req.url === '/dev/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ready: true, authRequired: false }));
    } else {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not Found' }));
    }
  });
  const srvMalformedJson = await startCustomHttpServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{not-valid-json');
  });

  try {
    for (const [label, srv, expectedStatus] of [
      ['502', srv502, 502],
      ['503', srv503, 503],
    ] as const) {
      const r = await probeDevAuthStatus(
        makeSettings({ backendUrl: srv.baseUrl, apiKey: secretKey }),
        { isNative: true }
      );
      assert.equal(r.ok, false, `Expected failure for HTTP ${label}`);
      if (!r.ok) {
        assert.equal(r.kind, 'http_error');
        assert.equal(r.failureType, 'gateway_unavailable');
        assert.equal(r.httpStatus, expectedStatus);
        assert.ok(r.diagnostics);
        assert.equal(r.diagnostics.failureType, 'gateway_unavailable');
        assert.equal(r.diagnostics.devStatusStatus, expectedStatus);
        assert.equal(typeof r.diagnostics.devStatusElapsedMs, 'number');
        assert.equal(JSON.stringify(r).includes(srv.baseUrl), false);
        assert.equal(JSON.stringify(r).includes(secretKey), false);
      }
    }

    // All endpoints 404 -> http_404
    const all404Res = await probeDevAuthStatus(
      makeSettings({ backendUrl: srvAll404.baseUrl }),
      { isNative: true }
    );
    assert.equal(all404Res.ok, false);
    if (!all404Res.ok) {
      assert.equal(all404Res.failureType, 'http_404');
      assert.equal(all404Res.httpStatus, 404);
      assert.equal(all404Res.diagnostics?.probes.some((p) => p.endpoint === '/api/dev/status' && p.httpStatus === 404), true);
      assert.equal(all404Res.diagnostics?.probes.some((p) => p.endpoint === '/dev/status' && p.httpStatus === 404), true);
    }

    // /health 200 but /api/dev/status & /dev/status 404 -> missing_auth_routes
    const missingAuthRes = await probeDevAuthStatus(
      makeSettings({ backendUrl: srvHealth200MissingAuth.baseUrl }),
      { isNative: true }
    );
    assert.equal(missingAuthRes.ok, false);
    if (!missingAuthRes.ok) {
      assert.equal(missingAuthRes.failureType, 'missing_auth_routes');
      assert.equal(missingAuthRes.httpStatus, 404);
      assert.equal(missingAuthRes.diagnostics?.healthStatus, 200);
      assert.equal(missingAuthRes.diagnostics?.devStatusStatus, 404);
    }

    // /dev/status succeeds when /api/dev/status returns 404 -> resolves authPrefix '/dev'
    const devFallbackRes = await probeDevAuthStatus(
      makeSettings({ backendUrl: srvDevFallback.baseUrl }),
      { isNative: true }
    );
    assert.equal(devFallbackRes.ok, true);
    if (devFallbackRes.ok) {
      assert.equal(devFallbackRes.authPrefix, '/dev');
      assert.equal(devFallbackRes.diagnostics.endpoint, '/dev/status');
    }

    // Malformed JSON body -> invalid_json
    const malformedRes = await probeDevAuthStatus(
      makeSettings({ backendUrl: srvMalformedJson.baseUrl }),
      { isNative: true }
    );
    assert.equal(malformedRes.ok, false);
    if (!malformedRes.ok) {
      assert.equal(malformedRes.kind, 'invalid_response');
      assert.equal(malformedRes.failureType, 'invalid_json');
      assert.equal(malformedRes.diagnostics?.isJson, false);
      assert.equal(malformedRes.diagnostics?.devStatusContentType, 'application/json');
    }
  } finally {
    await srv502.close();
    await srv503.close();
    await srvAll404.close();
    await srvHealth200MissingAuth.close();
    await srvDevFallback.close();
    await srvMalformedJson.close();
  }
});

test('CORS preflight permits x-api-key header for Developer authentication requests', async () => {
  const dir = makeTempStateDir();
  const srv = await startAuthServer({ env: makeValidEnv(), stateDir: dir });

  try {
    const preflight = await fetch(`${srv.baseUrl}/api/dev/status`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://localhost',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Content-Type, Authorization, X-Requested-With, x-api-key',
      },
    });
    assert.equal(preflight.status, 204);
    const allowHeaders = (preflight.headers.get('access-control-allow-headers') || '').toLowerCase();
    assert.equal(allowHeaders.includes('x-api-key'), true);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface SimulatedNativePrefs {
  backendUrl: string;
  apiKey: string;
  backupBackendUrl: string;
  backupApiKey: string;
  autoSwitchToBackup: boolean;
  activeServer: 'primary' | 'backup';
}

function createSimulatedNativeBridge(prefs: SimulatedNativePrefs) {
  const buildNativeCandidates = () => {
    const norm = (raw: string) => {
      const trimmed = raw.trim().replace(/\/+$/, '');
      if (!trimmed) return '';
      return trimmed.startsWith('http://') || trimmed.startsWith('https://')
        ? trimmed
        : `https://${trimmed}`;
    };
    const pUrl = norm(prefs.backendUrl);
    const bUrl = norm(prefs.backupBackendUrl);
    const pEp = pUrl ? { role: 'primary' as const, baseUrl: pUrl, apiKey: prefs.apiKey.trim() } : null;
    const bEp =
      prefs.autoSwitchToBackup && bUrl && bUrl !== pUrl
        ? { role: 'backup' as const, baseUrl: bUrl, apiKey: prefs.backupApiKey.trim() }
        : null;
    if (pEp && bEp) {
      return prefs.activeServer === 'backup' ? [bEp, pEp] : [pEp, bEp];
    }
    if (pEp) return [pEp];
    if (bEp) return [bEp];
    return [];
  };

  const getNativeServerConfigFn = async (): Promise<NativeServerConfigSnapshot> => {
    const candidates = buildNativeCandidates();
    return {
      backendUrl: prefs.backendUrl.trim().replace(/\/+$/, ''),
      backupBackendUrl: prefs.backupBackendUrl.trim().replace(/\/+$/, ''),
      autoSwitchToBackup: prefs.autoSwitchToBackup,
      activeServer: prefs.activeServer,
      candidates: candidates.map((c) => ({ role: c.role, baseUrl: c.baseUrl })),
    };
  };

  const observedCallerXApiKeyHeaders: string[] = [];

  const nativeDevRequestFn = async (opts: NativeDevRequestOptions): Promise<NativeDevRequestResult> => {
    if (opts.headers) {
      for (const [k, v] of Object.entries(opts.headers)) {
        if (k.toLowerCase() === 'x-api-key') {
          observedCallerXApiKeyHeaders.push(v);
        }
      }
    }

    const baseCandidates = buildNativeCandidates();
    let orderedTargets = [...baseCandidates];
    if (opts.targetRole) {
      orderedTargets = baseCandidates.filter((c) => c.role === opts.targetRole);
    } else if (opts.preferredBaseUrl || opts.preferredRole) {
      const matched = baseCandidates.find(
        (c) =>
          (opts.preferredBaseUrl && c.baseUrl === opts.preferredBaseUrl) ||
          (opts.preferredRole && c.role === opts.preferredRole)
      );
      if (matched) {
        orderedTargets = [matched, ...baseCandidates.filter((c) => c !== matched)];
      }
    }

    if (orderedTargets.length === 0) {
      return {
        ok: false,
        missingConfig: true,
        status: null,
        contentType: null,
        body: '',
        elapsedMs: 0,
        isTimeout: false,
        isOffline: false,
        serverRole: 'primary',
        baseUrl: '',
      };
    }

    const allowFailover = opts.allowFailover ?? true;
    const maxAttempts = allowFailover ? orderedTargets.length : 1;
    const failoverSet = new Set(opts.failoverStatuses ?? (allowFailover ? [404, 502, 503, 504] : []));
    const cleanEndpoint = opts.endpoint.startsWith('/') ? opts.endpoint : `/${opts.endpoint}`;

    let lastHttp: { res: NativeDevRequestResult } | null = null;
    let lastNet: NativeDevRequestResult | null = null;

    for (let i = 0; i < maxAttempts; i++) {
      const server = orderedTargets[i];
      const hasNext = i < maxAttempts - 1;
      const reqHeaders: Record<string, string> = {};
      if (opts.headers) {
        for (const [k, v] of Object.entries(opts.headers)) {
          if (k.toLowerCase() !== 'x-api-key') {
            reqHeaders[k] = v;
          }
        }
      }
      // Inject authoritative per-server native API key
      if (server.apiKey) {
        reqHeaders['x-api-key'] = server.apiKey;
      }

      const t0 = Date.now();
      try {
        const res = await fetch(`${server.baseUrl.replace(/\/api\/*$/, '')}${cleanEndpoint}`, {
          method: opts.method || 'GET',
          headers: reqHeaders,
          body: opts.body,
        });
        const body = await res.text();
        const ctRaw = res.headers.get('content-type');
        const ct = ctRaw ? ctRaw.split(';')[0].trim().toLowerCase() : null;
        const result: NativeDevRequestResult = {
          ok: true,
          missingConfig: false,
          status: res.status,
          contentType: ct,
          body,
          elapsedMs: Math.max(1, Date.now() - t0),
          isTimeout: false,
          isOffline: false,
          serverRole: server.role,
          baseUrl: server.baseUrl,
        };
        lastHttp = { res: result };
        if (hasNext && failoverSet.has(res.status)) {
          continue;
        }
        if (allowFailover && res.status >= 200 && res.status < 300 && server.role === 'backup' && prefs.autoSwitchToBackup) {
          prefs.activeServer = 'backup';
        }
        return result;
      } catch {
        lastNet = {
          ok: false,
          missingConfig: false,
          status: null,
          contentType: null,
          body: '',
          elapsedMs: Math.max(1, Date.now() - t0),
          isTimeout: false,
          isOffline: false,
          serverRole: server.role,
          baseUrl: server.baseUrl,
        };
      }
    }

    if (lastHttp) return lastHttp.res;
    return lastNet!;
  };

  return {
    getNativeServerConfigFn,
    nativeDevRequestFn,
    observedCallerXApiKeyHeaders,
  };
}

async function startKeyProtectedAuthServer(options: {
  requiredApiKey: string;
  env: NodeJS.ProcessEnv;
  stateDir: string;
  forceErrorStatus?: () => number | null;
}) {
  const controller = createDevAuthController({
    env: options.env,
    stateDir: options.stateDir,
    ytdlpBinPath: 'yt-dlp',
  });
  const seenKeys: Array<string | undefined> = [];
  const app = express();
  app.set('trust proxy', 1);
  app.use((req, res, next) => {
    const forced = options.forceErrorStatus?.() ?? null;
    if (forced) {
      res.status(forced).json({ error: `Simulated HTTP ${forced}` });
      return;
    }
    const provided = req.headers['x-api-key'];
    const keyStr = typeof provided === 'string' ? provided : undefined;
    seenKeys.push(keyStr);
    if (keyStr !== options.requiredApiKey) {
      res.status(401).json({ error: 'Invalid API key' });
      return;
    }
    next();
  });
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'omnidrop-backend', devAuth: { mounted: true } });
  });
  app.use('/api/dev', express.json({ limit: '64kb' }), controller.router);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    seenKeys,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('Android Developer API uses native primary/backup target and matching x-api-key even with stale frontend settings and never leaks keys to JS', async () => {
  const dirPrimary = makeTempStateDir();
  const dirBackup = makeTempStateDir();
  const primarySecretKey = 'native-primary-secret-key-AAA111';
  const backupSecretKey = 'native-backup-secret-key-BBB222';
  const staleFrontendKey = 'stale-wrong-frontend-key-999';

  const primarySrv = await startKeyProtectedAuthServer({
    requiredApiKey: primarySecretKey,
    env: makeValidEnv(),
    stateDir: dirPrimary,
  });
  const backupSrv = await startKeyProtectedAuthServer({
    requiredApiKey: backupSecretKey,
    env: makeValidEnv(),
    stateDir: dirBackup,
  });

  let staleHits = 0;
  const staleSrv = await startCustomHttpServer((_req, res) => {
    staleHits += 1;
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Stale frontend server' }));
  });

  try {
    const nativePrefs: SimulatedNativePrefs = {
      backendUrl: `${primarySrv.baseUrl}///`,
      apiKey: primarySecretKey,
      backupBackendUrl: `${backupSrv.baseUrl}/`,
      backupApiKey: backupSecretKey,
      autoSwitchToBackup: true,
      activeServer: 'primary',
    };
    const bridge = createSimulatedNativeBridge(nativePrefs);

    // Frontend localStorage had completely stale URLs and stale API keys (or empty keys stripped by App.tsx)
    const staleSettings = makeSettings({
      backendUrl: staleSrv.baseUrl,
      apiKey: staleFrontendKey,
      backupBackendUrl: staleSrv.baseUrl,
      backupApiKey: staleFrontendKey,
      autoSwitchToBackup: false,
    });

    const resolved = await resolveAuthoritativeServerConfig(staleSettings, {
      isNative: true,
      getNativeServerConfigFn: bridge.getNativeServerConfigFn,
    });

    assert.equal(resolved.source, 'native');
    assert.equal(resolved.settings.apiKey, '');
    assert.equal(resolved.settings.backupApiKey, '');
    assert.deepEqual(resolved.candidates, [
      { role: 'primary', baseUrl: primarySrv.baseUrl },
      { role: 'backup', baseUrl: backupSrv.baseUrl },
    ]);
    assert.equal(JSON.stringify(resolved).includes(primarySecretKey), false);
    assert.equal(JSON.stringify(resolved).includes(backupSecretKey), false);

    // Probe /health and /api/dev/status through native bridge
    const probe = await probeDevAuthStatus(resolved.settings, {
      isNative: true,
      stickyActive: resolved.stickyActive,
      candidates: resolved.candidates,
      nativeDevRequestFn: bridge.nativeDevRequestFn,
    });
    assert.equal(probe.ok, true);
    assert.equal(staleHits, 0);
    assert.equal(bridge.observedCallerXApiKeyHeaders.length, 0);
    assert.equal(JSON.stringify(probe).includes(primarySecretKey), false);
    assert.equal(JSON.stringify(probe).includes(backupSecretKey), false);
    assert.equal(primarySrv.seenKeys.every((k) => k === primarySecretKey), true);
    assert.ok(primarySrv.seenKeys.length >= 2);
    if (!probe.ok) return;

    assert.equal(probe.role, 'primary');
    assert.equal(probe.baseUrl, primarySrv.baseUrl);
    assert.equal(probe.status.ready, true);

    // Health check helper also uses native bridge + native x-api-key
    const healthRes = await checkServerHealth(staleSettings, {
      nativeDevRequestFn: bridge.nativeDevRequestFn,
    });
    assert.equal(healthRes.ok, true);
    assert.equal(healthRes.serverRole, 'primary');

    // Direct diagnostics & testBothServers checks use native bridge + native x-api-key (even when JS keys are stripped/empty)
    const envWithPrimaryKey = makeValidEnv({ APP_API_KEY: primarySecretKey });
    assert.ok(envWithPrimaryKey);

    let activeRole: 'primary' | 'backup' = probe.role;
    let activeBaseUrl = probe.baseUrl;
    const primarySessionToken = await authenticateTestSession(primarySrv.baseUrl, {
      'x-api-key': primarySecretKey,
    });
    const callDev = (endpoint: string, init: RequestInit = {}) =>
      executeDevApiRequest(endpoint, init, {
        isNative: true,
        settings: resolved.settings,
        targets: resolved.candidates,
        stickyActive: resolved.stickyActive,
        resolvedBaseUrl: activeBaseUrl,
        resolvedRole: activeRole,
        authPrefix: probe.authPrefix,
        bearerToken: primarySessionToken,
        nativeDevRequestFn: bridge.nativeDevRequestFn,
        onResolvedTarget: (role, baseUrl) => {
          activeRole = role;
          activeBaseUrl = baseUrl;
        },
      });

    // Even if JS attempts to pass a stale x-api-key header, native bridge strips it and injects native primarySecretKey
    const diagRes = await callDev('/api/dev/diagnostics', {
      headers: { 'x-api-key': staleFrontendKey },
    });
    assert.equal(diagRes.status, 200);
    const diagData = await diagRes.json();
    assert.equal(diagData.ok, true);
    assert.equal(diagData.authRequired, true);
    assert.equal(diagData.server.ytdlpReady, true);

    const bothRes = await testBothServers(resolved.settings, {
      nativeDevRequestFn: bridge.nativeDevRequestFn,
    });
    assert.equal(bothRes.primary.ok, true);
    assert.equal(bothRes.backup.ok, true);

    // JS must never have sent x-api-key across the native bridge
    assert.equal(bridge.observedCallerXApiKeyHeaders.length, 0);
    assert.equal(staleHits, 0);
    assert.equal(primarySrv.seenKeys.every((k) => k === primarySecretKey), true);
    assert.equal(backupSrv.seenKeys.every((k) => k === backupSecretKey), true);
  } finally {
    await staleSrv.close();
    await primarySrv.close();
    await backupSrv.close();
    fs.rmSync(dirPrimary, { recursive: true, force: true });
    fs.rmSync(dirBackup, { recursive: true, force: true });
  }
});

test('Android Developer API fails over to backup with backup x-api-key and honors sticky-backup ordering', async () => {
  const dirPrimary = makeTempStateDir();
  const dirBackup = makeTempStateDir();
  const primarySecretKey = 'primary-only-key-111';
  const backupSecretKey = 'backup-only-key-222';
  let primaryStatusOverride: number | null = 502;
  let backupStatusOverride: number | null = null;

  const primarySrv = await startKeyProtectedAuthServer({
    requiredApiKey: primarySecretKey,
    env: makeValidEnv(),
    stateDir: dirPrimary,
    forceErrorStatus: () => primaryStatusOverride,
  });
  const backupSrv = await startKeyProtectedAuthServer({
    requiredApiKey: backupSecretKey,
    env: makeValidEnv(),
    stateDir: dirBackup,
    forceErrorStatus: () => backupStatusOverride,
  });

  try {
    const nativePrefs: SimulatedNativePrefs = {
      backendUrl: primarySrv.baseUrl,
      apiKey: primarySecretKey,
      backupBackendUrl: backupSrv.baseUrl,
      backupApiKey: backupSecretKey,
      autoSwitchToBackup: true,
      activeServer: 'primary',
    };
    const bridge = createSimulatedNativeBridge(nativePrefs);

    // Stale JS settings have swapped/wrong keys and empty URLs
    const staleSettings = makeSettings({
      apiKey: 'wrong-key',
      backupApiKey: 'also-wrong-key',
    });

    const resolved1 = await resolveAuthoritativeServerConfig(staleSettings, {
      isNative: true,
      getNativeServerConfigFn: bridge.getNativeServerConfigFn,
    });
    assert.deepEqual(resolved1.candidates, [
      { role: 'primary', baseUrl: primarySrv.baseUrl },
      { role: 'backup', baseUrl: backupSrv.baseUrl },
    ]);

    // Primary returns 502 -> probeDevAuthStatus fails over to backup using backupSecretKey
    const probe1 = await probeDevAuthStatus(resolved1.settings, {
      isNative: true,
      stickyActive: resolved1.stickyActive,
      candidates: resolved1.candidates,
      nativeDevRequestFn: bridge.nativeDevRequestFn,
    });
    assert.equal(probe1.ok, true);
    if (!probe1.ok) return;
    assert.equal(probe1.role, 'backup');
    assert.equal(probe1.baseUrl, backupSrv.baseUrl);
    assert.equal(backupSrv.seenKeys.every((k) => k === backupSecretKey), true);

    // Authenticate on backup so session exists when primary 502s over to backup
    const backupSessionToken = await authenticateTestSession(backupSrv.baseUrl, {
      'x-api-key': backupSecretKey,
    });

    // executeDevApiRequest targeting primary fails over to backup, injects backupSecretKey, and sets sticky activeServer='backup'
    let resolvedRole: 'primary' | 'backup' = 'primary';
    let resolvedBaseUrl: string | null = primarySrv.baseUrl;
    const diagFailoverRes = await executeDevApiRequest(
      '/api/dev/diagnostics',
      { method: 'GET' },
      {
        isNative: true,
        settings: resolved1.settings,
        targets: resolved1.candidates,
        stickyActive: resolved1.stickyActive,
        resolvedBaseUrl,
        resolvedRole,
        authPrefix: '/api/dev',
        bearerToken: backupSessionToken,
        nativeDevRequestFn: bridge.nativeDevRequestFn,
        onResolvedTarget: (role, baseUrl) => {
          resolvedRole = role;
          resolvedBaseUrl = baseUrl;
        },
      }
    );
    assert.equal(diagFailoverRes.status, 200);
    const diagFailoverData = await diagFailoverRes.json();
    assert.equal(diagFailoverData.ok, true);
    assert.equal(resolvedRole, 'backup');
    assert.equal(resolvedBaseUrl, backupSrv.baseUrl);
    assert.equal(nativePrefs.activeServer, 'backup');
    assert.equal(backupSrv.seenKeys.every((k) => k === backupSecretKey), true);

    // On next open while primary is healthy again, sticky-backup still orders [backup, primary] first
    primaryStatusOverride = null;
    const resolvedSticky = await resolveAuthoritativeServerConfig(staleSettings, {
      isNative: true,
      getNativeServerConfigFn: bridge.getNativeServerConfigFn,
    });
    assert.equal(resolvedSticky.stickyActive, 'backup');
    assert.deepEqual(resolvedSticky.candidates, [
      { role: 'backup', baseUrl: backupSrv.baseUrl },
      { role: 'primary', baseUrl: primarySrv.baseUrl },
    ]);

    const probeSticky = await probeDevAuthStatus(resolvedSticky.settings, {
      isNative: true,
      stickyActive: resolvedSticky.stickyActive,
      candidates: resolvedSticky.candidates,
      nativeDevRequestFn: bridge.nativeDevRequestFn,
    });
    assert.equal(probeSticky.ok, true);
    if (probeSticky.ok) {
      assert.equal(probeSticky.role, 'backup');
    }

    // Now if backup goes down (503) while sticky, failover hits primary using primarySecretKey!
    backupStatusOverride = 503;
    const probeFallbackToPrimary = await probeDevAuthStatus(resolvedSticky.settings, {
      isNative: true,
      stickyActive: resolvedSticky.stickyActive,
      candidates: resolvedSticky.candidates,
      nativeDevRequestFn: bridge.nativeDevRequestFn,
    });
    assert.equal(probeFallbackToPrimary.ok, true);
    if (probeFallbackToPrimary.ok) {
      assert.equal(probeFallbackToPrimary.role, 'primary');
      assert.equal(probeFallbackToPrimary.baseUrl, primarySrv.baseUrl);
    }
    assert.equal(primarySrv.seenKeys.every((k) => k === primarySecretKey), true);
  } finally {
    await primarySrv.close();
    await backupSrv.close();
    fs.rmSync(dirPrimary, { recursive: true, force: true });
    fs.rmSync(dirBackup, { recursive: true, force: true });
  }
});

test('Android VideoDownloaderPlugin.kt keeps native API keys private and routes Developer requests via buildCandidateServers(context)', () => {
  const ktPath = path.join(process.cwd(), 'app', 'android-native', 'VideoDownloaderPlugin.kt');
  const ktSource = fs.readFileSync(ktPath, 'utf-8');

  const getCfgMatch = ktSource.match(/fun getNativeServerConfig\([\s\S]*?\n    \}/);
  assert.ok(getCfgMatch, 'getNativeServerConfig method must exist');
  const getCfgBody = getCfgMatch[0];
  assert.equal(getCfgBody.includes('buildCandidateServers(context)'), true);
  assert.equal(getCfgBody.includes('apiKey'), false, 'getNativeServerConfig must never return apiKey');
  assert.equal(getCfgBody.includes('backupApiKey'), false, 'getNativeServerConfig must never return backupApiKey');
  assert.equal(getCfgBody.includes('api_key'), false, 'getNativeServerConfig must never read/return raw api_key');

  const devReqMatch = ktSource.match(/fun nativeDevRequest\([\s\S]*?\n    \}/);
  assert.ok(devReqMatch, 'nativeDevRequest method must exist');
  const devReqBody = devReqMatch[0];
  assert.equal(devReqBody.includes('buildCandidateServers(ctx)'), true);
  assert.equal(devReqBody.includes('k.equals("x-api-key", ignoreCase = true)'), true);
  assert.equal(devReqBody.includes('reqHeaders["x-api-key"] = server.apiKey'), true);
  assert.equal(devReqBody.includes('setStickyActiveRole(ctx, "backup")'), true);
  assert.equal(devReqBody.includes('isAllowedEndpoint'), true);
  // Ensure JS result object in nativeDevRequest never puts server.apiKey
  assert.equal(devReqBody.includes('this.put("apiKey"'), false);
  assert.equal(devReqBody.includes('this.put("x-api-key"'), false);
});


