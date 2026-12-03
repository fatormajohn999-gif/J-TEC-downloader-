import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { createDevAuthController, validateDevAuthConfig } from '../server/devAuth';

function makeTempStateDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'omnidrop-devauth-test-'));
}

async function startTestServer(options: {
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
  app.use('/dev', express.json({ limit: '64kb' }), controller.router);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    controller,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('1. Developer API starts ready with direct access and no owner/TOTP/session env vars required', async () => {
  const tmpDir = makeTempStateDir();
  const validation = validateDevAuthConfig({ NODE_ENV: 'production' }, tmpDir);
  assert.equal(validation.ready, true);
  assert.equal(validation.errors.length, 0);
  assert.equal(validation.apiKeyProtected, false);

  const srv = await startTestServer({
    env: { NODE_ENV: 'production' },
    stateDir: tmpDir,
  });

  try {
    for (const prefix of ['/api/dev', '/dev'] as const) {
      const st = await fetch(`${srv.baseUrl}${prefix}/status`);
      assert.equal(st.status, 200);
      const stJson = await st.json();
      assert.equal(stJson.ready, true);
      assert.equal(stJson.authRequired, false);
      assert.equal(stJson.apiKeyProtectionEnabled, false);
      assert.equal(stJson.persistenceMode, 'persistent_disk');

      const diag = await fetch(`${srv.baseUrl}${prefix}/diagnostics`);
      assert.equal(diag.status, 200);
      const diagJson = await diag.json();
      assert.equal(diagJson.ok, true);
      assert.equal(diagJson.authRequired, false);
      assert.equal(diagJson.server.ytdlpReady, true);
      assert.equal(diagJson.server.environment, 'production');
      assert.equal(diagJson.server.apiKeyProtectionEnabled, false);
      assert.equal(typeof diagJson.server.uptimeSeconds, 'number');
      assert.equal(typeof diagJson.server.nodeVersion, 'string');
    }
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('2. x-api-key validation is enforced via constant-time compare without leaking key or secrets', async () => {
  const tmpDir = makeTempStateDir();
  const expectedKey = 'omnidrop-secret-api-key-2026';
  const srv = await startTestServer({
    env: {
      NODE_ENV: 'production',
      APP_API_KEY: expectedKey,
    },
    stateDir: tmpDir,
  });

  try {
    // Missing or wrong x-api-key -> 401
    for (const endpoint of ['/api/dev/status', '/api/dev/diagnostics', '/dev/status', '/dev/diagnostics']) {
      const noKeyRes = await fetch(`${srv.baseUrl}${endpoint}`);
      assert.equal(noKeyRes.status, 401, `Expected 401 without x-api-key on ${endpoint}`);
      const noKeyBody = await noKeyRes.text();
      assert.equal(noKeyBody.includes(expectedKey), false);

      const wrongKeyRes = await fetch(`${srv.baseUrl}${endpoint}`, {
        headers: { 'x-api-key': 'wrong-key-value' },
      });
      assert.equal(wrongKeyRes.status, 401, `Expected 401 with wrong x-api-key on ${endpoint}`);
      const wrongBody = await wrongKeyRes.text();
      assert.equal(wrongBody.includes(expectedKey), false);
    }

    // Valid x-api-key -> 200 and no secret leakage
    const statusOk = await fetch(`${srv.baseUrl}/api/dev/status`, {
      headers: { 'x-api-key': expectedKey },
    });
    assert.equal(statusOk.status, 200);
    const statusText = await statusOk.text();
    assert.equal(statusText.includes(expectedKey), false);
    assert.equal(statusText.includes(tmpDir), false);
    const statusJson = JSON.parse(statusText);
    assert.equal(statusJson.ready, true);
    assert.equal(statusJson.authRequired, false);
    assert.equal(statusJson.apiKeyProtectionEnabled, true);

    const diagOk = await fetch(`${srv.baseUrl}/api/dev/diagnostics`, {
      headers: { 'x-api-key': expectedKey },
    });
    assert.equal(diagOk.status, 200);
    const diagText = await diagOk.text();
    assert.equal(diagText.includes(expectedKey), false);
    assert.equal(diagText.includes(tmpDir), false);
    const diagJson = JSON.parse(diagText);
    assert.equal(diagJson.ok, true);
    assert.equal(diagJson.server.apiKeyProtectionEnabled, true);

    // CORS preflight succeeds even without x-api-key header
    const preflight = await fetch(`${srv.baseUrl}/api/dev/status`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://localhost',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'Content-Type, x-api-key',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal((preflight.headers.get('access-control-allow-headers') || '').toLowerCase().includes('x-api-key'), true);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3. Removed owner-login, TOTP, recovery, and session endpoints return 404', async () => {
  const tmpDir = makeTempStateDir();
  const expectedKey = 'key-check-404';
  const srv = await startTestServer({
    env: { NODE_ENV: 'production', APP_API_KEY: expectedKey },
    stateDir: tmpDir,
  });

  try {
    const removedRoutes: Array<[string, string]> = [
      ['POST', '/api/dev/login'],
      ['POST', '/api/dev/totp/enroll'],
      ['POST', '/api/dev/totp/verify'],
      ['POST', '/api/dev/recovery'],
      ['GET', '/api/dev/session'],
      ['GET', '/api/dev/verify'],
      ['POST', '/api/dev/logout'],
      ['GET', '/api/dev/sessions'],
      ['POST', '/api/dev/sessions/revoke-all'],
      ['POST', '/api/dev/recovery-codes/regenerate'],
      ['POST', '/api/dev/claim'],
    ];

    for (const [method, endpoint] of removedRoutes) {
      const res = await fetch(`${srv.baseUrl}${endpoint}`, {
        method,
        headers: {
          'x-api-key': expectedKey,
          'Content-Type': 'application/json',
        },
        body: method === 'POST' ? JSON.stringify({}) : undefined,
      });
      assert.equal(res.status, 404, `Expected 404 for removed route ${method} ${endpoint}`);
    }
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('4. Origin isolation blocks untrusted origins and allows Capacitor/local origins', async () => {
  const tmpDir = makeTempStateDir();
  const srv = await startTestServer({
    env: { NODE_ENV: 'production', ALLOWED_ORIGIN: 'https://panel.omnidrop.example/' },
    stateDir: tmpDir,
  });

  try {
    for (const trustedOrigin of [
      'https://localhost',
      'http://localhost',
      'capacitor://localhost',
      'ionic://localhost',
      'https://panel.omnidrop.example',
    ]) {
      const res = await fetch(`${srv.baseUrl}/api/dev/status`, {
        headers: { Origin: trustedOrigin },
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('access-control-allow-origin'), trustedOrigin);
      assert.notEqual(res.headers.get('access-control-allow-origin'), '*');
    }

    const blocked = await fetch(`${srv.baseUrl}/api/dev/status`, {
      headers: { Origin: 'https://evil-attacker.example.com' },
    });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.headers.get('access-control-allow-origin'), null);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5. Hidden entry point is preserved and DeveloperScreen opens directly without owner auth or session storage', () => {
  const aboutPath = path.resolve(process.cwd(), 'src/components/AboutScreen.tsx');
  const aboutSrc = fs.readFileSync(aboutPath, 'utf8');
  assert.equal(aboutSrc.includes('handleVersionTap'), true);
  assert.equal(aboutSrc.includes('onOpenDeveloperOptions'), true);
  assert.equal(aboutSrc.includes('tapHint'), false);
  assert.equal(aboutSrc.includes('more time'), false);

  const devUiPath = path.resolve(process.cwd(), 'src/components/DeveloperScreen.tsx');
  const devUiSrc = fs.readFileSync(devUiPath, 'utf8');
  assert.equal(devUiSrc.includes('localStorage'), false);
  assert.equal(devUiSrc.includes('sessionStorage'), false);
  assert.equal(devUiSrc.includes('/api/dev/login'), false);
  assert.equal(devUiSrc.includes('/api/dev/totp'), false);
  assert.equal(devUiSrc.includes('/api/dev/recovery'), false);
  assert.equal(devUiSrc.includes('/api/dev/session'), false);
  assert.equal(devUiSrc.includes('/api/dev/claim'), false);
  assert.equal(devUiSrc.includes('saveDevSessionToken'), false);
  assert.equal(devUiSrc.includes('getDevSessionToken'), false);
  assert.equal(devUiSrc.includes('clearDevSessionToken'), false);
  assert.equal(devUiSrc.includes('executeDevApiRequest'), true);
  assert.equal(devUiSrc.includes('probeDevAuthStatus'), true);
  assert.equal(devUiSrc.includes('/api/dev/diagnostics'), true);
});
