import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import {
  ALLOWED_OWNER_EMAIL,
  createDevAuthController,
  generateTotpCodeForStep,
  hashPasswordScrypt,
} from '../server/devAuth';
import {
  getAuthBaseUrl,
  getAuthServerCandidates,
  probeDevAuthStatus,
  resolveAuthoritativeServerConfig,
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

function makeValidEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    DEV_OWNER_EMAIL: ALLOWED_OWNER_EMAIL,
    DEV_OWNER_PASSWORD_HASH: hashPasswordScrypt('OwnerPass!2026'),
    DEV_TOTP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    DEV_SESSION_SECRET: crypto.randomBytes(48).toString('hex'),
    ...overrides,
  };
}

function makeTempStateDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'omnidrop-devconn-test-'));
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
      assert.equal(resPrimary.status.enrolled, false);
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

    // Subsequent authentication requests use the exact same resolved server
    const loginRes = await fetch(`${statusProbe.baseUrl}/api/dev/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: ALLOWED_OWNER_EMAIL,
        password: 'OwnerPass!2026',
      }),
    });
    assert.equal(loginRes.status, 200);
    const loginData = await loginRes.json();
    assert.equal(loginData.step, 'enroll_totp');

    const step = Math.floor(Date.now() / 1000 / 30);
    const enrollRes = await fetch(`${statusProbe.baseUrl}/api/dev/totp/enroll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pendingToken: loginData.pendingToken,
        code: generateTotpCodeForStep(loginData.manualKey, step),
        clientPlatform: 'android',
      }),
    });
    assert.equal(enrollRes.status, 200);
    const enrollData = await enrollRes.json();
    assert.ok(enrollData.token);

    const sessionRes = await fetch(`${statusProbe.baseUrl}/api/dev/session`, {
      headers: { Authorization: `Bearer ${enrollData.token}` },
    });
    assert.equal(sessionRes.status, 200);
    const sessionData = await sessionRes.json();
    assert.equal(sessionData.authenticated, true);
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
      res.end(JSON.stringify({ ready: true, enrolled: true, authenticated: false, persistenceMode: 'persistent_disk' }));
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
      assert.equal(customResult.status.enrolled, true);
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
      res.end(JSON.stringify({ ready: true, enrolled: false, authenticated: false }));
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
      res.end(JSON.stringify({ ready: true, enrolled: false, authenticated: false }));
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
        'Access-Control-Request-Method': 'GET',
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


