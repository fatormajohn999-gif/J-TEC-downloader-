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
  validateDevAuthConfig,
} from '../server/devAuth';

function makeTempStateDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'omnidrop-devauth-test-'));
}

async function startTestServer(options: {
  env: NodeJS.ProcessEnv;
  stateDir: string;
  nowFn?: () => number;
}) {
  const controller = createDevAuthController({
    env: options.env,
    stateDir: options.stateDir,
    nowFn: options.nowFn,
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

test('1. First-run owner claim, TOTP QR enrollment, 10 recovery codes, and session access work end-to-end', async () => {
  const tmpDir = makeTempStateDir();
  let fakeNow = 1_750_000_000_000;
  const validation = validateDevAuthConfig({ NODE_ENV: 'production' }, tmpDir);
  assert.equal(validation.ready, true);
  assert.equal(validation.apiKeyProtected, false);

  const srv = await startTestServer({
    env: {
      NODE_ENV: 'production',
      DEV_SESSION_SECRET: 'test-session-secret-0123456789abcdef',
      DEV_TOTP_ENCRYPTION_KEY: 'test-totp-key-0123456789abcdef',
    },
    stateDir: tmpDir,
    nowFn: () => fakeNow,
  });

  try {
    // 1. /status indicates owner auth required & initial setup needed
    const st = await fetch(`${srv.baseUrl}/api/dev/status`);
    assert.equal(st.status, 200);
    const stJson = await st.json();
    assert.equal(stJson.ready, true);
    assert.equal(stJson.authRequired, true);
    assert.equal(stJson.needsInitialSetup, true);
    assert.equal(stJson.enrolled, false);
    assert.equal(stJson.authenticated, false);
    assert.equal(stJson.persistenceMode, 'persistent_disk');

    // 2. Unauthenticated /diagnostics is rejected with 401
    const unauthDiag = await fetch(`${srv.baseUrl}/api/dev/diagnostics`);
    assert.equal(unauthDiag.status, 401);

    // 3. Owner claims account
    const claimRes = await fetch(`${srv.baseUrl}/api/dev/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'OmniDrop' },
      body: JSON.stringify({
        email: 'owner@omnidrop.example',
        password: 'StrongPassword#2026',
      }),
    });
    assert.equal(claimRes.status, 200);
    const claimJson = await claimRes.json();
    assert.equal(claimJson.claimed, true);
    assert.equal(claimJson.nextStep, 'totp_enroll');
    assert.ok(claimJson.challengeToken);

    // Second claim attempt fails cleanly with 409
    const secondClaim = await fetch(`${srv.baseUrl}/api/dev/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'OmniDrop' },
      body: JSON.stringify({
        email: 'attacker@evil.example',
        password: 'AttackerPassword#2026',
      }),
    });
    assert.equal(secondClaim.status, 409);

    // 4. Request TOTP QR & manual secret
    const qrRes = await fetch(`${srv.baseUrl}/api/dev/totp/enroll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'OmniDrop' },
      body: JSON.stringify({ challengeToken: claimJson.challengeToken }),
    });
    assert.equal(qrRes.status, 200);
    const qrJson = await qrRes.json();
    assert.equal(qrJson.pending, true);
    assert.match(qrJson.qrCodeDataUrl, /^data:image\/png;base64,/);
    assert.ok(qrJson.manualEntryKey.length >= 16);

    // 5. Confirm TOTP enrollment -> yields session token + 10 recovery codes
    const step = Math.floor(fakeNow / 1000 / 30);
    const totpCode = generateTotpCodeForStep(qrJson.manualEntryKey, step);
    const confirmRes = await fetch(`${srv.baseUrl}/api/dev/totp/enroll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'OmniDrop' },
      body: JSON.stringify({ challengeToken: claimJson.challengeToken, code: totpCode }),
    });
    assert.equal(confirmRes.status, 200);
    const confirmJson = await confirmRes.json();
    assert.equal(confirmJson.authenticated, true);
    assert.equal(confirmJson.enrolled, true);
    assert.ok(confirmJson.sessionToken);
    assert.equal(confirmJson.recoveryCodes.length, 10);

    // 6. Authenticated Bearer requests succeed on both /api/dev and /dev
    for (const prefix of ['/api/dev', '/dev'] as const) {
      const diag = await fetch(`${srv.baseUrl}${prefix}/diagnostics`, {
        headers: { Authorization: `Bearer ${confirmJson.sessionToken}` },
      });
      assert.equal(diag.status, 200);
      const diagJson = await diag.json();
      assert.equal(diagJson.ok, true);
      assert.equal(diagJson.authRequired, true);
      assert.equal(diagJson.server.ytdlpReady, true);
    }

    // 7. Session verify works and exposes zero secrets
    const sessRes = await fetch(`${srv.baseUrl}/api/dev/session`, {
      headers: { Authorization: `Bearer ${confirmJson.sessionToken}` },
    });
    assert.equal(sessRes.status, 200);
    const sessJson = await sessRes.json();
    assert.equal(sessJson.authenticated, true);
    assert.equal(sessJson.remainingRecoveryCodes, 10);
    assert.equal(JSON.stringify(sessJson).includes(qrJson.manualEntryKey), false);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('2. Env password login, TOTP anti-replay, recovery codes, rate limit, and session revocation work', async () => {
  const tmpDir = makeTempStateDir();
  let fakeNow = 1_750_000_000_000;
  const ownerEmail = 'owner@omnidrop.example';
  const ownerPassword = 'MySuperSecretOwnerPass#99';
  const passwordHash = hashPasswordScrypt(ownerPassword);

  const srv = await startTestServer({
    env: {
      NODE_ENV: 'production',
      DEV_OWNER_EMAIL: ownerEmail,
      DEV_OWNER_PASSWORD_HASH: passwordHash,
      DEV_SESSION_SECRET: 'session-secret-rotate-0123456789',
      DEV_TOTP_ENCRYPTION_KEY: 'totp-enc-key-0123456789abcdef',
    },
    stateDir: tmpDir,
    nowFn: () => fakeNow,
  });

  try {
    // 1. Wrong password triggers 401 and rate limit after 5 attempts -> 429
    for (let i = 0; i < 5; i++) {
      const bad = await fetch(`${srv.baseUrl}/api/dev/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'OmniDrop' },
        body: JSON.stringify({ email: ownerEmail, password: 'wrong-password' }),
      });
      assert.equal(bad.status, 401);
    }
    const locked = await fetch(`${srv.baseUrl}/api/dev/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'OmniDrop' },
      body: JSON.stringify({ email: ownerEmail, password: ownerPassword }),
    });
    assert.equal(locked.status, 429);

    // Advance clock past 15-minute window
    fakeNow += 16 * 60 * 1000;

    // 2. Valid login -> enroll TOTP -> receive recovery codes
    const loginRes = await fetch(`${srv.baseUrl}/api/dev/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'OmniDrop' },
      body: JSON.stringify({ email: ownerEmail, password: ownerPassword }),
    });
    assert.equal(loginRes.status, 200);
    const loginJson = await loginRes.json();
    assert.equal(loginJson.nextStep, 'totp_enroll');

    const qrRes = await fetch(`${srv.baseUrl}/api/dev/totp/enroll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'OmniDrop' },
      body: JSON.stringify({ challengeToken: loginJson.challengeToken }),
    });
    const { manualEntryKey } = await qrRes.json();

    const step1 = Math.floor(fakeNow / 1000 / 30);
    const enrollConfirm = await fetch(`${srv.baseUrl}/api/dev/totp/enroll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'OmniDrop' },
      body: JSON.stringify({
        challengeToken: loginJson.challengeToken,
        code: generateTotpCodeForStep(manualEntryKey, step1),
      }),
    });
    assert.equal(enrollConfirm.status, 200);
    const { recoveryCodes, sessionToken: session1 } = await enrollConfirm.json();

    // 3. Next login requires totp_verify; same TOTP step must be rejected (anti-replay)
    const login2Res = await fetch(`${srv.baseUrl}/api/dev/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'OmniDrop' },
      body: JSON.stringify({ email: ownerEmail, password: ownerPassword }),
    });
    const login2Json = await login2Res.json();
    assert.equal(login2Json.nextStep, 'totp_verify');

    const replayTotp = await fetch(`${srv.baseUrl}/api/dev/totp/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'OmniDrop' },
      body: JSON.stringify({
        challengeToken: login2Json.challengeToken,
        code: generateTotpCodeForStep(manualEntryKey, step1),
      }),
    });
    assert.equal(replayTotp.status, 401);

    // Advance 30s to next TOTP window -> succeeds
    fakeNow += 30 * 1000;
    const step2 = Math.floor(fakeNow / 1000 / 30);
    const verifyOk = await fetch(`${srv.baseUrl}/api/dev/totp/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'OmniDrop' },
      body: JSON.stringify({
        challengeToken: login2Json.challengeToken,
        code: generateTotpCodeForStep(manualEntryKey, step2),
      }),
    });
    assert.equal(verifyOk.status, 200);
    const { sessionToken: session2 } = await verifyOk.json();

    // 4. Consume single-use recovery code once -> succeeds; reuse fails
    const login3Res = await fetch(`${srv.baseUrl}/api/dev/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'OmniDrop' },
      body: JSON.stringify({ email: ownerEmail, password: ownerPassword }),
    });
    const { challengeToken: chall3 } = await login3Res.json();

    const recOk = await fetch(`${srv.baseUrl}/api/dev/recovery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'OmniDrop' },
      body: JSON.stringify({ challengeToken: chall3, recoveryCode: recoveryCodes[0] }),
    });
    assert.equal(recOk.status, 200);
    const { sessionToken: session3, remainingRecoveryCodes } = await recOk.json();
    assert.equal(remainingRecoveryCodes, 9);

    const recReuse = await fetch(`${srv.baseUrl}/api/dev/recovery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'OmniDrop' },
      body: JSON.stringify({ challengeToken: chall3, recoveryCode: recoveryCodes[0] }),
    });
    assert.equal(recReuse.status, 401);

    // 5. List sessions & revoke other sessions + logout current
    const listRes = await fetch(`${srv.baseUrl}/api/dev/sessions`, {
      headers: { Authorization: `Bearer ${session3}` },
    });
    const { sessions } = await listRes.json();
    assert.equal(sessions.length, 3);

    const revokeOther = await fetch(`${srv.baseUrl}/api/dev/sessions/revoke-all`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${session3}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ keepCurrent: true }),
    });
    assert.equal(revokeOther.status, 200);

    const s1Check = await fetch(`${srv.baseUrl}/api/dev/session`, {
      headers: { Authorization: `Bearer ${session1}` },
    });
    assert.equal(s1Check.status, 401);
    const s2Check = await fetch(`${srv.baseUrl}/api/dev/session`, {
      headers: { Authorization: `Bearer ${session2}` },
    });
    assert.equal(s2Check.status, 401);
    const s3Check = await fetch(`${srv.baseUrl}/api/dev/session`, {
      headers: { Authorization: `Bearer ${session3}` },
    });
    assert.equal(s3Check.status, 200);

    // 6. Logout revokes session3
    const logoutRes = await fetch(`${srv.baseUrl}/api/dev/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session3}` },
    });
    assert.equal(logoutRes.status, 200);
    const s3AfterLogout = await fetch(`${srv.baseUrl}/api/dev/session`, {
      headers: { Authorization: `Bearer ${session3}` },
    });
    assert.equal(s3AfterLogout.status, 401);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3. x-api-key validation is enforced via constant-time compare without leaking key or secrets', async () => {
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
    for (const endpoint of ['/api/dev/status', '/api/dev/diagnostics', '/dev/status']) {
      const noKeyRes = await fetch(`${srv.baseUrl}${endpoint}`);
      assert.equal(noKeyRes.status, 401);
      const noKeyBody = await noKeyRes.text();
      assert.equal(noKeyBody.includes(expectedKey), false);

      const wrongKeyRes = await fetch(`${srv.baseUrl}${endpoint}`, {
        headers: { 'x-api-key': 'wrong-key-value' },
      });
      assert.equal(wrongKeyRes.status, 401);
      const wrongBody = await wrongKeyRes.text();
      assert.equal(wrongBody.includes(expectedKey), false);
    }

    const statusOk = await fetch(`${srv.baseUrl}/api/dev/status`, {
      headers: { 'x-api-key': expectedKey },
    });
    assert.equal(statusOk.status, 200);
    const statusText = await statusOk.text();
    assert.equal(statusText.includes(expectedKey), false);
    assert.equal(statusText.includes(tmpDir), false);
    const statusJson = JSON.parse(statusText);
    assert.equal(statusJson.ready, true);
    assert.equal(statusJson.authRequired, true);
    assert.equal(statusJson.apiKeyProtectionEnabled, true);

    const preflight = await fetch(`${srv.baseUrl}/api/dev/status`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://localhost',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'Content-Type, x-api-key',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(
      (preflight.headers.get('access-control-allow-headers') || '').toLowerCase().includes('x-api-key'),
      true
    );
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('4. Origin isolation blocks untrusted origins and enforces CSRF check on cookie mutations', async () => {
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

    // Cookie-authenticated mutation without Origin or X-Requested-With is blocked by CSRF check
    const csrfBlocked = await fetch(`${srv.baseUrl}/api/dev/logout`, {
      method: 'POST',
      headers: { Cookie: 'omnidrop_dev_session=dummy.sig' },
    });
    assert.equal(csrfBlocked.status, 403);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5. Hidden 7-tap entry preserved and DeveloperScreen uses encrypted local auth without backend auth routes or localStorage/sessionStorage', () => {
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
  assert.equal(devUiSrc.includes('/api/dev/status'), false);
  assert.equal(devUiSrc.includes('/dev/status'), false);
  assert.equal(devUiSrc.includes('/api/dev/login'), false);
  assert.equal(devUiSrc.includes('/api/dev/session'), false);
  assert.equal(devUiSrc.includes('/api/dev/claim'), false);
  assert.equal(devUiSrc.includes('/api/dev/totp/'), false);
  assert.equal(devUiSrc.includes('/api/dev/recovery'), false);
  assert.equal(devUiSrc.includes('localDevAuth'), true);
  assert.equal(devUiSrc.includes('testBothServers'), true);

  const localAuthPath = path.resolve(process.cwd(), 'src/services/localDevAuth.ts');
  const localAuthSrc = fs.readFileSync(localAuthPath, 'utf8');
  assert.equal(localAuthSrc.includes('localStorage'), false);
  assert.equal(localAuthSrc.includes('sessionStorage'), false);
  assert.equal(localAuthSrc.includes('saveLocalDevAuthVault'), true);
  assert.equal(localAuthSrc.includes('getLocalDevAuthVault'), true);
  assert.equal(localAuthSrc.includes('clearLocalDevAuthVault'), true);
});

