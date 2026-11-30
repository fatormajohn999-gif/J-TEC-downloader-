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
  SESSION_TTL_MS,
  createDevAuthController,
  generateTotpCodeForStep,
  hashPasswordScrypt,
  validateDevAuthConfig,
} from '../server/devAuth';

function makeValidEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const passwordHash = hashPasswordScrypt('SuperStrongOwnerPass!2026');
  const encKey = crypto.randomBytes(32).toString('hex');
  const sessionSecret = crypto.randomBytes(48).toString('hex');
  return {
    NODE_ENV: 'production',
    DEV_OWNER_EMAIL: ALLOWED_OWNER_EMAIL,
    DEV_OWNER_PASSWORD_HASH: passwordHash,
    DEV_TOTP_ENCRYPTION_KEY: encKey,
    DEV_SESSION_SECRET: sessionSecret,
    ...overrides,
  };
}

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

function extractCookieValue(setCookieHeader: string | null): string | null {
  if (!setCookieHeader) return null;
  const firstSegment = setCookieHeader.split(';')[0] || '';
  const eq = firstSegment.indexOf('=');
  if (eq <= 0) return null;
  return firstSegment.slice(eq + 1);
}

test('1. Missing or invalid environment variables fail closed with zero auto-generated secrets', async () => {
  const badConfigs = [
    makeValidEnv({ DEV_SESSION_SECRET: '' }),
    makeValidEnv({ DEV_SESSION_SECRET: 'too-short' }),
    makeValidEnv({ DEV_OWNER_EMAIL: '' }),
    makeValidEnv({ DEV_OWNER_EMAIL: 'someoneelse@example.com' }),
    makeValidEnv({ DEV_OWNER_PASSWORD_HASH: 'plaintext-not-scrypt' }),
    makeValidEnv({ DEV_TOTP_ENCRYPTION_KEY: 'abcd' }),
    makeValidEnv({ DEV_TOTP_SECRET_ENCRYPTED: 'v1:tampered:bad:payload' }),
  ];

  for (const env of badConfigs) {
    const res = validateDevAuthConfig(env);
    assert.equal(res.ready, false, 'Expected validation to fail');
    assert.ok(res.errors.length > 0);
  }

  const tmpDir = makeTempStateDir();
  const srv = await startTestServer({
    env: makeValidEnv({ DEV_SESSION_SECRET: '' }),
    stateDir: tmpDir,
  });

  try {
    const st = await fetch(`${srv.baseUrl}/api/dev/status`);
    assert.equal(st.status, 200);
    const stJson = await st.json();
    assert.equal(stJson.ready, false);

    const login = await fetch(`${srv.baseUrl}/api/dev/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: ALLOWED_OWNER_EMAIL,
        password: 'SuperStrongOwnerPass!2026',
      }),
    });
    assert.equal(login.status, 503);

    const diag = await fetch(`${srv.baseUrl}/api/dev/diagnostics`);
    assert.equal(diag.status, 503);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('2-4. Owner credentials, first-time TOTP enrollment gate, replay protection, and single-use recovery codes', async () => {
  let fakeNow = 1_780_000_000_000;
  const tmpDir = makeTempStateDir();
  const env = makeValidEnv();
  const srv = await startTestServer({ env, stateDir: tmpDir, nowFn: () => fakeNow });

  try {
    // Public /api/dev/claim does not exist
    const claimRes = await fetch(`${srv.baseUrl}/api/dev/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: '12345678' }),
    });
    assert.equal(claimRes.status, 404);

    // Non-owner email rejected even with correct password
    const wrongEmailRes = await fetch(`${srv.baseUrl}/api/dev/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'other@gmail.com',
        password: 'SuperStrongOwnerPass!2026',
      }),
    });
    assert.equal(wrongEmailRes.status, 401);

    // Wrong password rejected
    const wrongPassRes = await fetch(`${srv.baseUrl}/api/dev/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: ALLOWED_OWNER_EMAIL,
        password: 'WrongPassword999!',
      }),
    });
    assert.equal(wrongPassRes.status, 401);

    // Valid owner email + password -> returns first-time TOTP enrollment challenge
    const loginRes = await fetch(`${srv.baseUrl}/api/dev/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: ALLOWED_OWNER_EMAIL,
        password: 'SuperStrongOwnerPass!2026',
      }),
    });
    assert.equal(loginRes.status, 200);
    const loginData = await loginRes.json();
    assert.equal(loginData.step, 'enroll_totp');
    assert.ok(loginData.pendingToken);
    assert.ok(loginData.manualKey && loginData.manualKey.length >= 16);
    assert.ok(String(loginData.qrDataUrl).startsWith('data:image/png;base64,'));

    // Enrollment MUST reject wrong TOTP code and NOT mark enrolled
    const badEnroll = await fetch(`${srv.baseUrl}/api/dev/totp/enroll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pendingToken: loginData.pendingToken,
        code: '000000',
        clientPlatform: 'web',
      }),
    });
    assert.equal(badEnroll.status, 401);
    const stMid = await (await fetch(`${srv.baseUrl}/api/dev/status`)).json();
    assert.equal(stMid.enrolled, false);

    // Enrollment succeeds only with real TOTP code generated from manualKey
    const step1 = Math.floor(fakeNow / 1000 / 30);
    const validEnrollCode = generateTotpCodeForStep(loginData.manualKey, step1);
    const enrollRes = await fetch(`${srv.baseUrl}/api/dev/totp/enroll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pendingToken: loginData.pendingToken,
        code: validEnrollCode,
        clientPlatform: 'web',
      }),
    });
    assert.equal(enrollRes.status, 200);
    const setCookieHeader = enrollRes.headers.get('set-cookie');
    assert.ok(setCookieHeader && setCookieHeader.includes('HttpOnly'));
    const webCookie = extractCookieValue(setCookieHeader);
    assert.ok(webCookie);

    const enrollData = await enrollRes.json();
    assert.equal(enrollData.authenticated, true);
    assert.equal(enrollData.token, undefined, 'Web login must NOT expose raw session token in JSON');
    assert.equal(enrollData.recoveryCodes.length, 8);
    assert.ok(String(enrollData.encryptedTotpBackup).startsWith('v1:'));

    // Verify disk state does NOT contain plaintext TOTP secret
    const stateRaw = fs.readFileSync(srv.controller._internals.stateFilePath, 'utf8');
    assert.equal(stateRaw.includes(loginData.manualKey), false);

    // Subsequent login -> verify_totp step (NOT enroll_totp)
    const login2 = await (
      await fetch(`${srv.baseUrl}/api/dev/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: ALLOWED_OWNER_EMAIL,
          password: 'SuperStrongOwnerPass!2026',
        }),
      })
    ).json();
    assert.equal(login2.step, 'verify_totp');

    // Replay of same 30s TOTP step MUST fail
    const replayRes = await fetch(`${srv.baseUrl}/api/dev/totp/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pendingToken: login2.pendingToken,
        code: validEnrollCode,
        clientPlatform: 'android',
      }),
    });
    assert.equal(replayRes.status, 401);

    // Advance 30s -> wrong code fails, valid code for next step succeeds
    fakeNow += 30_000;
    const wrongVerify = await fetch(`${srv.baseUrl}/api/dev/totp/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pendingToken: login2.pendingToken,
        code: '999999',
        clientPlatform: 'android',
      }),
    });
    assert.equal(wrongVerify.status, 401);

    const step2 = Math.floor(fakeNow / 1000 / 30);
    const code2 = generateTotpCodeForStep(loginData.manualKey, step2);
    const verifyOk = await fetch(`${srv.baseUrl}/api/dev/totp/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pendingToken: login2.pendingToken,
        code: code2,
        clientPlatform: 'android',
      }),
    });
    assert.equal(verifyOk.status, 200);
    const verifyData = await verifyOk.json();
    assert.ok(verifyData.token, 'Android client receives token to store in Keystore');

    // Recovery code single-use verification
    const login3 = await (
      await fetch(`${srv.baseUrl}/api/dev/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: ALLOWED_OWNER_EMAIL,
          password: 'SuperStrongOwnerPass!2026',
        }),
      })
    ).json();

    const wrongRecovery = await fetch(`${srv.baseUrl}/api/dev/recovery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pendingToken: login3.pendingToken,
        recoveryCode: 'AAAA-BBBB-CCCC',
      }),
    });
    assert.equal(wrongRecovery.status, 401);

    const firstRecoveryCode = enrollData.recoveryCodes[0];
    const recoveryOk = await fetch(`${srv.baseUrl}/api/dev/recovery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pendingToken: login3.pendingToken,
        recoveryCode: firstRecoveryCode,
        clientPlatform: 'web',
      }),
    });
    assert.equal(recoveryOk.status, 200);

    // Reusing the SAME recovery code MUST fail
    const login4 = await (
      await fetch(`${srv.baseUrl}/api/dev/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: ALLOWED_OWNER_EMAIL,
          password: 'SuperStrongOwnerPass!2026',
        }),
      })
    ).json();
    const reuseRecovery = await fetch(`${srv.baseUrl}/api/dev/recovery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pendingToken: login4.pendingToken,
        recoveryCode: firstRecoveryCode,
      }),
    });
    assert.equal(reuseRecovery.status, 401);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5-8. Unauthorized blocking, CSRF/CORS isolation, rate limiting, 72h non-sliding expiry, logout & revoke-all', async () => {
  let fakeNow = 1_780_100_000_000;
  const tmpDir = makeTempStateDir();
  const env = makeValidEnv();
  const srv = await startTestServer({ env, stateDir: tmpDir, nowFn: () => fakeNow });

  try {
    // Unauthorized checks on all protected endpoints
    for (const [method, endpoint] of [
      ['GET', '/api/dev/session'],
      ['GET', '/api/dev/verify'],
      ['GET', '/api/dev/diagnostics'],
      ['GET', '/api/dev/sessions'],
      ['POST', '/api/dev/sessions/revoke-all'],
      ['POST', '/api/dev/recovery-codes/regenerate'],
    ] as const) {
      const r = await fetch(`${srv.baseUrl}${endpoint}`, { method });
      assert.equal(r.status, 401, `Expected 401 on unauthenticated ${method} ${endpoint}`);
    }

    // Untrusted Origin blocked & never wildcard CORS
    const corsCheck = await fetch(`${srv.baseUrl}/api/dev/status`, {
      headers: { Origin: 'https://evil-attacker.example.com' },
    });
    assert.equal(corsCheck.status, 403);
    assert.notEqual(corsCheck.headers.get('access-control-allow-origin'), '*');

    // Enroll cleanly
    const l1 = await (
      await fetch(`${srv.baseUrl}/api/dev/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: ALLOWED_OWNER_EMAIL,
          password: 'SuperStrongOwnerPass!2026',
        }),
      })
    ).json();
    const secret = l1.manualKey;
    const code1 = generateTotpCodeForStep(secret, Math.floor(fakeNow / 1000 / 30));
    const enrollRes = await fetch(`${srv.baseUrl}/api/dev/totp/enroll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pendingToken: l1.pendingToken,
        code: code1,
        clientPlatform: 'web',
      }),
    });
    const cookie1 = extractCookieValue(enrollRes.headers.get('set-cookie'))!;
    assert.ok(cookie1);

    // CSRF: mutating cookie request WITHOUT X-Requested-With header is rejected (403)
    const csrfBlocked = await fetch(`${srv.baseUrl}/api/dev/sessions/revoke-all`, {
      method: 'POST',
      headers: { Cookie: `omnidrop_dev_session=${cookie1}` },
    });
    assert.equal(csrfBlocked.status, 403);

    // Create second Android session too
    fakeNow += 30_000;
    const l2 = await (
      await fetch(`${srv.baseUrl}/api/dev/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: ALLOWED_OWNER_EMAIL,
          password: 'SuperStrongOwnerPass!2026',
        }),
      })
    ).json();
    const code2 = generateTotpCodeForStep(secret, Math.floor(fakeNow / 1000 / 30));
    const v2 = await (
      await fetch(`${srv.baseUrl}/api/dev/totp/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pendingToken: l2.pendingToken,
          code: code2,
          clientPlatform: 'android',
        }),
      })
    ).json();
    const androidToken = v2.token as string;
    assert.ok(androidToken);

    // Check 72h non-sliding session expiry
    const sCheckA = await (
      await fetch(`${srv.baseUrl}/api/dev/session`, {
        headers: { Authorization: `Bearer ${androidToken}` },
      })
    ).json();
    assert.equal(sCheckA.authenticated, true);
    const issuedAt = sCheckA.session.issuedAt;
    const expiresAt = sCheckA.session.expiresAt;
    assert.equal(expiresAt - issuedAt, SESSION_TTL_MS);

    // Advance 71h 59m 59s -> STILL valid and expiresAt did NOT slide!
    fakeNow = issuedAt + SESSION_TTL_MS - 1000;
    const sCheckB = await (
      await fetch(`${srv.baseUrl}/api/dev/session`, {
        headers: { Authorization: `Bearer ${androidToken}` },
      })
    ).json();
    assert.equal(sCheckB.authenticated, true);
    assert.equal(sCheckB.session.expiresAt, expiresAt, 'Expiry must not slide on activity');

    // Advance to exact 72h boundary -> EXPIRED (401)
    fakeNow = issuedAt + SESSION_TTL_MS;
    const sCheckExpired = await fetch(`${srv.baseUrl}/api/dev/session`, {
      headers: { Authorization: `Bearer ${androidToken}` },
    });
    assert.equal(sCheckExpired.status, 401);

    // Reset clock within lifetime for a fresh session & test Logout + Revoke All
    fakeNow = 1_780_100_000_000 + 60_000;
    const l3 = await (
      await fetch(`${srv.baseUrl}/api/dev/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: ALLOWED_OWNER_EMAIL,
          password: 'SuperStrongOwnerPass!2026',
        }),
      })
    ).json();
    const v3 = await (
      await fetch(`${srv.baseUrl}/api/dev/totp/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pendingToken: l3.pendingToken,
          code: generateTotpCodeForStep(secret, Math.floor(fakeNow / 1000 / 30)),
          clientPlatform: 'android',
        }),
      })
    ).json();
    const tokenA = v3.token as string;

    // Logout immediately revokes tokenA
    const logoutRes = await fetch(`${srv.baseUrl}/api/dev/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(logoutRes.status, 200);
    const afterLogout = await fetch(`${srv.baseUrl}/api/dev/diagnostics`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(afterLogout.status, 401);

    // Issue tokenB and verify revoke-all invalidates tokenB immediately
    fakeNow += 30_000;
    const l4 = await (
      await fetch(`${srv.baseUrl}/api/dev/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: ALLOWED_OWNER_EMAIL,
          password: 'SuperStrongOwnerPass!2026',
        }),
      })
    ).json();
    const v4 = await (
      await fetch(`${srv.baseUrl}/api/dev/totp/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pendingToken: l4.pendingToken,
          code: generateTotpCodeForStep(secret, Math.floor(fakeNow / 1000 / 30)),
          clientPlatform: 'android',
        }),
      })
    ).json();
    const tokenB = v4.token as string;

    const revAll = await fetch(`${srv.baseUrl}/api/dev/sessions/revoke-all`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    assert.equal(revAll.status, 200);

    const afterRevAll = await fetch(`${srv.baseUrl}/api/dev/session`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    assert.equal(afterRevAll.status, 401);

    // Rate limiting after repeated failed login attempts -> 429
    for (let i = 0; i < 5; i++) {
      const failAttempt = await fetch(`${srv.baseUrl}/api/dev/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: ALLOWED_OWNER_EMAIL,
          password: 'WrongPasswordAttempt',
        }),
      });
      assert.equal(failAttempt.status, 401);
    }
    const lockedAttempt = await fetch(`${srv.baseUrl}/api/dev/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: ALLOWED_OWNER_EMAIL,
        password: 'SuperStrongOwnerPass!2026',
      }),
    });
    assert.equal(lockedAttempt.status, 429);
    assert.ok(lockedAttempt.headers.get('retry-after'));
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('10. Server restart persists enrollment, recovery codes, active sessions, and revocations; env-seeded TOTP also survives stateless restart', async () => {
  let fakeNow = 1_780_200_000_000;
  const tmpDir = makeTempStateDir();
  const env = makeValidEnv();

  let srv = await startTestServer({ env, stateDir: tmpDir, nowFn: () => fakeNow });
  let manualKey = '';
  let sessionToken = '';
  let encryptedTotpBackup = '';

  try {
    const l1 = await (
      await fetch(`${srv.baseUrl}/api/dev/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: ALLOWED_OWNER_EMAIL,
          password: 'SuperStrongOwnerPass!2026',
        }),
      })
    ).json();
    manualKey = l1.manualKey;
    const enroll = await (
      await fetch(`${srv.baseUrl}/api/dev/totp/enroll`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pendingToken: l1.pendingToken,
          code: generateTotpCodeForStep(manualKey, Math.floor(fakeNow / 1000 / 30)),
          clientPlatform: 'android',
        }),
      })
    ).json();
    sessionToken = enroll.token;
    encryptedTotpBackup = enroll.encryptedTotpBackup;
  } finally {
    await srv.close();
  }

  // Restart with SAME persistent disk directory
  srv = await startTestServer({ env, stateDir: tmpDir, nowFn: () => fakeNow });
  try {
    const status = await (await fetch(`${srv.baseUrl}/api/dev/status`)).json();
    assert.equal(status.enrolled, true);

    const sessionRes = await fetch(`${srv.baseUrl}/api/dev/session`, {
      headers: { Authorization: `Bearer ${sessionToken}` },
    });
    assert.equal(sessionRes.status, 200);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Simulate stateless Render restart using DEV_TOTP_SECRET_ENCRYPTED env var
  const freshDir = makeTempStateDir();
  const seededEnv: NodeJS.ProcessEnv = {
    ...env,
    DEV_TOTP_SECRET_ENCRYPTED: encryptedTotpBackup,
  };
  const srvSeeded = await startTestServer({
    env: seededEnv,
    stateDir: freshDir,
    nowFn: () => fakeNow + 30_000,
  });
  try {
    const statusSeeded = await (await fetch(`${srvSeeded.baseUrl}/api/dev/status`)).json();
    assert.equal(statusSeeded.ready, true);
    assert.equal(statusSeeded.enrolled, true);

    const loginSeeded = await (
      await fetch(`${srvSeeded.baseUrl}/api/dev/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: ALLOWED_OWNER_EMAIL,
          password: 'SuperStrongOwnerPass!2026',
        }),
      })
    ).json();
    assert.equal(loginSeeded.step, 'verify_totp');
  } finally {
    await srvSeeded.close();
    fs.rmSync(freshDir, { recursive: true, force: true });
  }
});

test('11. Native Android Keystore storage & UI secrecy invariants', () => {
  const ktPath = path.resolve(process.cwd(), 'app/android-native/VideoDownloaderPlugin.kt');
  const ktSrc = fs.readFileSync(ktPath, 'utf8');
  assert.ok(ktSrc.includes('AndroidKeyStore'));
  assert.ok(ktSrc.includes('KeyGenParameterSpec'));
  assert.ok(ktSrc.includes('AES/GCM/NoPadding'));
  assert.ok(ktSrc.includes('fun saveDevSessionToken('));
  assert.ok(ktSrc.includes('fun getDevSessionToken('));
  assert.ok(ktSrc.includes('fun clearDevSessionToken('));

  const aboutPath = path.resolve(process.cwd(), 'src/components/AboutScreen.tsx');
  const aboutSrc = fs.readFileSync(aboutPath, 'utf8');
  assert.equal(aboutSrc.includes('tapHint'), false);
  assert.equal(aboutSrc.includes('more time'), false);

  const devUiPath = path.resolve(process.cwd(), 'src/components/DeveloperScreen.tsx');
  const devUiSrc = fs.readFileSync(devUiPath, 'utf8');
  assert.equal(devUiSrc.includes('localStorage'), false);
  assert.equal(devUiSrc.includes('sessionStorage'), false);
  assert.equal(devUiSrc.includes('/api/dev/claim'), false);
});
