import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  bootstrapAdminKeyInState,
  createEmptyAdminKeyState,
  deriveAdminKeyId,
  generateGatewayAdminKeyMaterial,
  hashGatewayAdminKeyVerifier,
  revokePreviousAdminKeyInState,
  rotateAdminKeyInState,
  verifyAdminKeyAgainstState,
  verifyGatewayAdminKeyVerifier,
} from '../server/gateway/adminKey';
import { createGatewayApp } from '../gateway';
import {
  bootstrapGatewayAdminKey,
  fetchGatewayAdminKeyStatus,
  fetchGatewayAdminOverview,
  revokePreviousGatewayAdminKey,
  rotateGatewayAdminKey,
  syncGatewayConfigBundle,
  testBothServers,
} from '../src/services/api';
import type { AppSettings } from '../src/types';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startTestGateway(options: {
  stateDir: string;
  env?: NodeJS.ProcessEnv;
}) {
  const gw = createGatewayApp({
    env: options.env ?? {},
    stateDir: options.stateDir,
    allowPrivateWorkers: true,
    startHealthScheduler: false,
    requireConfigKeyInProduction: true,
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

function makeGatewayClientSettings(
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

test('generateGatewayAdminKeyMaterial produces cryptographically random unique 256-bit hex keys and salted scrypt verifiers', () => {
  const seen = new Set<string>();
  for (let i = 0; i < 8; i++) {
    const key = generateGatewayAdminKeyMaterial();
    assert.match(key, /^[0-9a-f]{64}$/, 'Key must be 32 bytes (64 lowercase hex chars)');
    assert.equal(Buffer.from(key, 'hex').length, 32);
    assert.equal(seen.has(key), false, 'Keys must be unique');
    seen.add(key);

    const hashA = hashGatewayAdminKeyVerifier(key);
    const hashB = hashGatewayAdminKeyVerifier(key);
    assert.ok(hashA.startsWith('scrypt$'));
    assert.notEqual(hashA, hashB, 'Salted scrypt verifiers must differ per hash');
    assert.equal(hashA.includes(key), false, 'Verifier must never contain plaintext key');
    assert.equal(verifyGatewayAdminKeyVerifier(key, hashA), true);
    assert.equal(verifyGatewayAdminKeyVerifier(key + '00', hashA), false);
    assert.equal(verifyGatewayAdminKeyVerifier('', hashA), false);
    assert.match(deriveAdminKeyId(key), /^k_[0-9a-f]{8}$/);
  }
});

test('Unit lifecycle: bootstrap -> zero-lockout grace rotation -> self-lockout guard -> clean revoke', () => {
  let now = 1_700_000_000_000;
  const empty = createEmptyAdminKeyState();

  // Unconfigured state rejects empty and arbitrary keys
  assert.equal(
    verifyAdminKeyAgainstState({ provided: '', envAdminKey: '', state: empty, now }).valid,
    false
  );
  assert.equal(
    verifyAdminKeyAgainstState({ provided: 'anything', envAdminKey: '', state: empty, now }).valid,
    false
  );

  // Bootstrap Key 1
  const boot = bootstrapAdminKeyInState({ state: empty, envAdminKey: '', now });
  assert.match(boot.plaintextKey, /^[0-9a-f]{64}$/);
  assert.equal(
    verifyAdminKeyAgainstState({
      provided: boot.plaintextKey,
      envAdminKey: '',
      state: boot.nextState,
      now,
    }).method,
    'primary_verifier'
  );

  // Repeat bootstrap rejected
  assert.throws(() => {
    bootstrapAdminKeyInState({ state: boot.nextState, envAdminKey: '', now });
  }, /already configured/i);

  // Rotate Key 1 -> Key 2
  now += 5_000;
  const rot = rotateAdminKeyInState({
    state: boot.nextState,
    envAdminKey: '',
    now,
    graceWindowMs: 60_000,
  });
  assert.notEqual(rot.plaintextKey, boot.plaintextKey);
  assert.equal(
    verifyAdminKeyAgainstState({
      provided: boot.plaintextKey,
      envAdminKey: '',
      state: rot.nextState,
      now,
    }).method,
    'previous_verifier'
  );
  assert.equal(
    verifyAdminKeyAgainstState({
      provided: rot.plaintextKey,
      envAdminKey: '',
      state: rot.nextState,
      now,
    }).method,
    'primary_verifier'
  );

  // Self-lockout guard prevents revoking previous key while authenticated with previous key
  assert.throws(() => {
    revokePreviousAdminKeyInState({
      state: rot.nextState,
      envAdminKey: '',
      authMethodUsed: 'previous_verifier',
    });
  }, /do not lock yourself out/i);

  // Revoke succeeds when authenticated with newly generated primary key
  const revokedState = revokePreviousAdminKeyInState({
    state: rot.nextState,
    envAdminKey: '',
    authMethodUsed: 'primary_verifier',
  });
  assert.equal(
    verifyAdminKeyAgainstState({
      provided: boot.plaintextKey,
      envAdminKey: '',
      state: revokedState,
      now,
    }).valid,
    false
  );
  assert.equal(
    verifyAdminKeyAgainstState({
      provided: rot.plaintextKey,
      envAdminKey: '',
      state: revokedState,
      now,
    }).valid,
    true
  );

  // Grace expiration automatically invalidates previous key without manual revoke
  const expiredCheck = verifyAdminKeyAgainstState({
    provided: boot.plaintextKey,
    envAdminKey: '',
    state: rot.nextState,
    now: now + 60_001,
  });
  assert.equal(expiredCheck.valid, false);
});

test('HTTP Gateway integration: unconfigured rejection, bootstrap one-time reveal, verifier-only storage, and independent health probe', async () => {
  const dir = makeTempDir('omnidrop-admin-http-');
  const gw = await startTestGateway({
    stateDir: dir,
    env: {
      APP_API_KEY: 'client-only-token',
      GATEWAY_CONFIG_KEY: 'gw-config-test-secret-2026',
      GATEWAY_INSTANCE_ID: 'gateway-a',
    },
  });

  try {
    // 1. /health and server URL testing NEVER require GATEWAY_ADMIN_KEY
    const settings = makeGatewayClientSettings(gw.baseUrl, '', 'client-only-token');
    const probes = await testBothServers(settings);
    assert.equal(probes.primary.ok, true);
    assert.equal(probes.primary.adminKeyConfigured, false);

    // 2. Unconfigured gateway rejects empty or guessed admin key with 401
    const noKeyOverview = await fetch(`${gw.baseUrl}/gateway-admin/overview`, {
      headers: { 'x-api-key': 'client-only-token' },
    });
    assert.equal(noKeyOverview.status, 401);

    const guessedKeyOverview = await fetch(`${gw.baseUrl}/gateway-admin/overview`, {
      headers: { 'x-gateway-admin-key': 'default-admin-key' },
    });
    assert.equal(guessedKeyOverview.status, 401);

    // 3. Bootstrap requires client APP_API_KEY when APP_API_KEY is configured + CSRF header
    const noApiKeyBoot = await fetch(`${gw.baseUrl}/gateway-admin/admin-key/bootstrap`, {
      method: 'POST',
      headers: { 'X-Requested-With': 'OmniDrop' },
      body: '{}',
    });
    assert.equal(noApiKeyBoot.status, 401);

    const noCsrfBoot = await fetch(`${gw.baseUrl}/gateway-admin/admin-key/bootstrap`, {
      method: 'POST',
      headers: { 'x-api-key': 'client-only-token' },
      body: '{}',
    });
    assert.equal(noCsrfBoot.status, 403);

    // 4. Valid bootstrap generates 32-byte key once with Cache-Control: no-store
    const bootHttp = await fetch(`${gw.baseUrl}/gateway-admin/admin-key/bootstrap`, {
      method: 'POST',
      headers: {
        'x-api-key': 'client-only-token',
        'X-Requested-With': 'OmniDrop',
      },
      body: '{}',
    });
    assert.equal(bootHttp.status, 200);
    assert.match(bootHttp.headers.get('cache-control') || '', /no-store/);
    const bootJson = (await bootHttp.json()) as {
      adminKey: string;
      oneTimeReveal: boolean;
      envVarName: string;
      keyId: string;
      status: { configured: boolean; envNeedsUpdate: boolean };
    };
    const key1 = bootJson.adminKey;
    assert.match(key1, /^[0-9a-f]{64}$/);
    assert.equal(bootJson.oneTimeReveal, true);
    assert.equal(bootJson.envVarName, 'GATEWAY_ADMIN_KEY');
    assert.equal(bootJson.status.configured, true);
    assert.equal(bootJson.status.envNeedsUpdate, true);

    // 5. Repeat bootstrap permanently rejected with 409
    const secondBoot = await fetch(`${gw.baseUrl}/gateway-admin/admin-key/bootstrap`, {
      method: 'POST',
      headers: {
        'x-api-key': 'client-only-token',
        'X-Requested-With': 'OmniDrop',
      },
      body: '{}',
    });
    assert.equal(secondBoot.status, 409);

    // 6. Plaintext key NEVER stored on disk & NEVER exposed by /health, /overview, or /admin-key/status
    const configPath = path.join(dir, 'gateway-config.json');
    const diskRaw = fs.readFileSync(configPath, 'utf8');
    assert.equal(diskRaw.includes(key1), false, 'Plaintext admin key must never exist on disk');
    assert.ok(diskRaw.includes('scrypt$'), 'Salted scrypt verifier must exist on disk');

    const healthAfter = await testBothServers(settings);
    assert.equal(healthAfter.primary.ok, true);
    assert.equal(healthAfter.primary.adminKeyConfigured, true);

    const overviewRes = await fetchGatewayAdminOverview(settings, { gatewayAdminKey: key1 });
    assert.equal(overviewRes.adminKeyStatus?.configured, true);
    assert.equal(JSON.stringify(overviewRes).includes(key1), false);

    const statusRes = await fetchGatewayAdminKeyStatus(settings, { gatewayAdminKey: key1 });
    assert.equal(statusRes.status.activeKeyId, bootJson.keyId);
    assert.equal(JSON.stringify(statusRes).includes(key1), false);
  } finally {
    await gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Zero-lockout rotation with env GATEWAY_ADMIN_KEY, self-lockout protection, and Gateway A <-> B verifier sync', async () => {
  const dirA = makeTempDir('omnidrop-rot-a-');
  const dirB = makeTempDir('omnidrop-rot-b-');
  const initialEnvKey = generateGatewayAdminKeyMaterial();

  const gwA = await startTestGateway({
    stateDir: dirA,
    env: {
      APP_API_KEY: 'cluster-client-key',
      GATEWAY_ADMIN_KEY: initialEnvKey,
      GATEWAY_CONFIG_KEY: 'shared-sync-secret-2026',
      GATEWAY_INSTANCE_ID: 'gateway-a',
    },
  });
  const gwB = await startTestGateway({
    stateDir: dirB,
    env: {
      APP_API_KEY: 'cluster-client-key',
      GATEWAY_ADMIN_KEY: initialEnvKey,
      GATEWAY_CONFIG_KEY: 'shared-sync-secret-2026',
      GATEWAY_INSTANCE_ID: 'gateway-b',
    },
  });

  try {
    const settings = makeGatewayClientSettings(gwA.baseUrl, gwB.baseUrl, 'cluster-client-key');

    // Bootstrap is blocked immediately when GATEWAY_ADMIN_KEY is already configured in env
    await assert.rejects(
      () => bootstrapGatewayAdminKey(settings, { targetRole: 'primary' }),
      /already configured/i
    );

    // 1. Rotate from initialEnvKey -> key2
    const rot = await rotateGatewayAdminKey(settings, {
      gatewayAdminKey: initialEnvKey,
      targetRole: 'primary',
    });
    const key2 = rot.adminKey;
    assert.match(key2, /^[0-9a-f]{64}$/);
    assert.notEqual(key2, initialEnvKey);
    assert.equal(rot.status.previousKeyGraceActive, true);
    assert.equal(rot.status.envNeedsUpdate, true);

    // 2. Sync encrypted config bundle A -> B so Gateway B receives the rotated salted verifier using grace key on B
    const syncRes = await syncGatewayConfigBundle(settings, {
      gatewayAdminKey: key2,
      previousGatewayAdminKey: initialEnvKey,
      sourceRole: 'primary',
    });
    assert.equal(syncRes.synced, true);

    // Both initialEnvKey (grace / superseded env) AND key2 work across Gateway A and Gateway B!
    const oldAccessA = await fetchGatewayAdminOverview(settings, {
      gatewayAdminKey: initialEnvKey,
      targetRole: 'primary',
    });
    assert.equal(oldAccessA.adminKeyStatus?.authMethodUsed, 'superseded_env');

    const newAccessB = await fetchGatewayAdminOverview(settings, {
      gatewayAdminKey: key2,
      targetRole: 'backup',
    });
    assert.equal(newAccessB.adminKeyStatus?.authMethodUsed, 'primary_verifier');

    // 3. Attempting revoke-previous using initialEnvKey fails with self-lockout guard
    await assert.rejects(
      () =>
        revokePreviousGatewayAdminKey(settings, {
          gatewayAdminKey: initialEnvKey,
          targetRole: 'primary',
        }),
      /do not lock yourself out|newly generated/i
    );

    // 4. Revoke previous using key2 succeeds and invalidates initialEnvKey permanently on Gateway A
    const revoked = await revokePreviousGatewayAdminKey(settings, {
      gatewayAdminKey: key2,
      targetRole: 'primary',
    });
    assert.equal(revoked.revoked, true);
    assert.equal(revoked.status.previousKeyGraceActive, false);

    // Sync revocation to Gateway B too
    await syncGatewayConfigBundle(settings, {
      gatewayAdminKey: key2,
      sourceRole: 'primary',
    });

    // Old env key is now rejected on both gateways, while key2 continues authenticating!
    const rejectedA = await fetch(`${gwA.baseUrl}/gateway-admin/overview`, {
      headers: { 'x-gateway-admin-key': initialEnvKey },
    });
    assert.equal(rejectedA.status, 401);

    const rejectedB = await fetch(`${gwB.baseUrl}/gateway-admin/overview`, {
      headers: { 'x-gateway-admin-key': initialEnvKey },
    });
    assert.equal(rejectedB.status, 401);

    const okAfterRevoke = await fetchGatewayAdminOverview(settings, {
      gatewayAdminKey: key2,
      targetRole: 'primary',
    });
    assert.equal(okAfterRevoke.summary.instanceId, 'gateway-a');

    // Verify encrypted bundle itself does not leak key2 plaintext
    const bundleHttp = await fetch(`${gwA.baseUrl}/gateway-admin/config-bundle`, {
      headers: { 'x-gateway-admin-key': key2 },
    });
    const bundleBody = await bundleHttp.text();
    assert.equal(bundleBody.includes(key2), false);
    assert.equal(bundleBody.includes(initialEnvKey), false);
  } finally {
    await gwA.close();
    await gwB.close();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('Static security audit: DeveloperScreen exposes one-time key + Copy button + GATEWAY_ADMIN_KEY guide without browser storage', () => {
  const uiPath = path.resolve(process.cwd(), 'src/components/DeveloperScreen.tsx');
  const uiSrc = fs.readFileSync(uiPath, 'utf8');
  assert.equal(uiSrc.includes('localStorage'), false);
  assert.equal(uiSrc.includes('sessionStorage'), false);
  assert.equal(uiSrc.includes('GATEWAY_ADMIN_KEY'), true);
  assert.equal(uiSrc.includes('Generated 256-bit Admin Key (Shown Once)'), true);
  assert.equal(uiSrc.includes('Rotate Key (Zero-Lockout)'), true);

  const adminKeyModule = fs.readFileSync(
    path.resolve(process.cwd(), 'server/gateway/adminKey.ts'),
    'utf8'
  );
  assert.equal(adminKeyModule.includes('crypto.randomBytes(32)'), true);
  assert.equal(adminKeyModule.includes('default-admin-key'), false);
});
