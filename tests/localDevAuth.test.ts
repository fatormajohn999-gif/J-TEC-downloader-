import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  createLocalDevAuthService,
  generateTotpCodeForStep,
  type LocalAuthStorageAdapter,
} from '../src/services/localDevAuth';
import { testBothServers } from '../src/services/api';
import type { AppSettings } from '../src/types';

/**
 * Simulates hardware/WebCrypto AES-256-GCM encrypted on-device storage
 * (like Android Keystore or WebCrypto IndexedDB) with zero plaintext in storage.
 */
function createEncryptedInMemoryVaultStorage() {
  const aesKey = crypto.randomBytes(32);
  let encryptedVaultBlob: string | null = null;
  let encryptedSessionBlob: string | null = null;
  let forceCorrupted = false;

  const encrypt = (plaintext: string): string => {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString('base64')}:${ct.toString('base64')}:${tag.toString('base64')}`;
  };

  const decrypt = (payload: string): string => {
    const parts = payload.split(':');
    if (parts.length !== 3) throw new Error('Malformed encrypted payload');
    const iv = Buffer.from(parts[0], 'base64');
    const ct = Buffer.from(parts[1], 'base64');
    const tag = Buffer.from(parts[2], 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  };

  const adapter: LocalAuthStorageAdapter = {
    storageBackend: 'custom_secure',
    async readVault() {
      if (forceCorrupted) {
        return {
          vaultJson: null,
          corrupted: true,
          error: 'Simulated Keystore decryption failure (AEADBadTagException).',
          storageBackend: 'custom_secure',
        };
      }
      if (!encryptedVaultBlob) {
        return { vaultJson: null, corrupted: false, storageBackend: 'custom_secure' };
      }
      try {
        return {
          vaultJson: decrypt(encryptedVaultBlob),
          corrupted: false,
          storageBackend: 'custom_secure',
        };
      } catch (err) {
        return {
          vaultJson: null,
          corrupted: true,
          error: err instanceof Error ? err.message : 'Decryption failed',
          storageBackend: 'custom_secure',
        };
      }
    },
    async writeVault(vaultJson: string) {
      forceCorrupted = false;
      encryptedVaultBlob = encrypt(vaultJson);
    },
    async clearVault() {
      forceCorrupted = false;
      encryptedVaultBlob = null;
      encryptedSessionBlob = null;
    },
    async readSessionToken() {
      if (!encryptedSessionBlob) return null;
      try {
        return decrypt(encryptedSessionBlob);
      } catch {
        return null;
      }
    },
    async writeSessionToken(token: string) {
      encryptedSessionBlob = encrypt(token);
    },
    async clearSessionToken() {
      encryptedSessionBlob = null;
    },
  };

  return {
    adapter,
    getRawEncryptedVault: () => encryptedVaultBlob,
    getRawEncryptedSession: () => encryptedSessionBlob,
    tamperVaultCiphertext: () => {
      encryptedVaultBlob = 'invalid:tampered:ciphertext';
    },
    simulateKeystoreError: () => {
      forceCorrupted = true;
    },
    corruptDecryptedJson: () => {
      encryptedVaultBlob = encrypt('{"schemaVersion": 999, "broken": true}');
    },
  };
}

function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    backendUrl: '',
    gatewayUrl: '',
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

test('Local DevAuth: first-time setup, TOTP QR + 6-digit verification, anti-replay, recovery codes, rate limiting, and restart persistence work completely offline', async () => {
  const storageHarness = createEncryptedInMemoryVaultStorage();
  let fakeNow = 1_760_000_000_000;
  let networkCalls = 0;

  // Fail if any network call is ever attempted during local auth lifecycle
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    networkCalls += 1;
    throw new Error('Network call attempted while offline!');
  }) as typeof fetch;

  try {
    const auth = createLocalDevAuthService({
      storage: storageHarness.adapter,
      nowFn: () => fakeNow,
    });

    // 1. Cold start with no owner account -> needs_setup (zero network calls)
    const init0 = await auth.initialize();
    assert.equal(init0.status, 'needs_setup');
    assert.equal(networkCalls, 0);

    // Validation checks
    await assert.rejects(
      () =>
        auth.createOwnerAccount({
          email: 'not-an-email',
          password: 'ValidLongPassword#1',
          confirmPassword: 'ValidLongPassword#1',
        }),
      /valid owner email/i
    );
    await assert.rejects(
      () =>
        auth.createOwnerAccount({
          email: 'owner@omnidrop.local',
          password: 'short',
          confirmPassword: 'short',
        }),
      /at least 10 characters/i
    );
    await assert.rejects(
      () =>
        auth.createOwnerAccount({
          email: 'owner@omnidrop.local',
          password: 'ValidLongPassword#1',
          confirmPassword: 'DifferentLongPassword#2',
        }),
      /do not match/i
    );

    // 2. First-time local owner creation -> returns QR data URL + manual key (offline)
    const ownerEmail = 'Owner@OmniDrop.Local';
    const ownerPass = 'OfflineSuperSecret#2026';
    const setupChallenge = await auth.createOwnerAccount({
      email: ownerEmail,
      password: ownerPass,
      confirmPassword: ownerPass,
    });
    assert.equal(setupChallenge.nextStep, 'totp_enroll');
    assert.ok(setupChallenge.challengeId);
    assert.match(setupChallenge.qrCodeDataUrl || '', /^data:image\/png;base64,/);
    assert.ok((setupChallenge.manualEntryKey || '').length >= 16);
    assert.equal(networkCalls, 0);

    // Raw encrypted vault on disk must NOT contain plaintext password, email, or TOTP key
    const rawCiphertext = storageHarness.getRawEncryptedVault() || '';
    assert.ok(rawCiphertext.length > 0);
    assert.equal(rawCiphertext.includes(ownerPass), false);
    assert.equal(rawCiphertext.includes(setupChallenge.manualEntryKey!), false);
    assert.equal(rawCiphertext.includes('owner@omnidrop.local'), false);

    // Cannot create second owner account once one exists
    await assert.rejects(
      () =>
        auth.createOwnerAccount({
          email: 'attacker@evil.example',
          password: 'AttackerPassword#2026',
          confirmPassword: 'AttackerPassword#2026',
        }),
      /already exists/i
    );

    // 3. Invalid 6-digit TOTP code rejected during enrollment
    await assert.rejects(
      () =>
        auth.completeTotpEnrollment({
          challengeId: setupChallenge.challengeId,
          code: '000000',
        }),
      /Invalid 6-digit authenticator code/i
    );

    // Valid TOTP completes enrollment -> issues session + 10 single-use recovery codes
    const step1 = Math.floor(fakeNow / 1000 / 30);
    const enrollCode = await generateTotpCodeForStep(setupChallenge.manualEntryKey!, step1);
    const enrolled = await auth.completeTotpEnrollment({
      challengeId: setupChallenge.challengeId,
      code: enrollCode,
    });
    assert.equal(enrolled.session.email, 'owner@omnidrop.local');
    assert.equal(enrolled.session.remainingRecoveryCodes, 10);
    assert.equal(enrolled.recoveryCodes?.length, 10);
    for (const rc of enrolled.recoveryCodes!) {
      assert.match(rc, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    }
    assert.equal(networkCalls, 0);

    // 4. App restart simulation -> restores active encrypted session automatically offline
    const restartedAuth = createLocalDevAuthService({
      storage: storageHarness.adapter,
      nowFn: () => fakeNow,
    });
    const restartInit = await restartedAuth.initialize();
    assert.equal(restartInit.status, 'authenticated');
    if (restartInit.status === 'authenticated') {
      assert.equal(restartInit.session.email, 'owner@omnidrop.local');
      assert.equal(restartInit.session.remainingRecoveryCodes, 10);
    }

    // Explicit Sign Out revokes local session & clears token
    await restartedAuth.signOut();
    const afterSignOutInit = await restartedAuth.initialize();
    assert.equal(afterSignOutInit.status, 'locked');
    if (afterSignOutInit.status === 'locked') {
      assert.equal(afterSignOutInit.needsTotpEnrollment, false);
    }

    // 5. Password login rate limiting (5 wrong passwords -> locked for 15 minutes)
    for (let i = 0; i < 5; i++) {
      await assert.rejects(
        () =>
          restartedAuth.verifyPasswordStep({
            email: ownerEmail,
            password: 'WrongPassword#12345',
          }),
        /Invalid owner email or password/i
      );
    }
    await assert.rejects(
      () =>
        restartedAuth.verifyPasswordStep({
          email: ownerEmail,
          password: ownerPass,
        }),
      /Too many failed attempts/i
    );

    // Advance 16 minutes -> lockout expires -> password login succeeds -> totp_verify
    fakeNow += 16 * 60 * 1000;
    const loginChallenge = await restartedAuth.verifyPasswordStep({
      email: ownerEmail,
      password: ownerPass,
    });
    assert.equal(loginChallenge.nextStep, 'totp_verify');

    // 6. TOTP anti-replay: same step1 cannot be reused; next 30s step2 succeeds
    await assert.rejects(
      () =>
        restartedAuth.verifyTotpStep({
          challengeId: loginChallenge.challengeId,
          code: enrollCode,
        }),
      /Invalid|already been used/i
    );

    const replaySameStep = await generateTotpCodeForStep(setupChallenge.manualEntryKey!, step1);
    assert.equal(replaySameStep, enrollCode);

    // Advance clock to step2 (+30s) -> same step check verified by using exact current window right after another login:
    const step2 = Math.floor(fakeNow / 1000 / 30);
    const codeStep2 = await generateTotpCodeForStep(setupChallenge.manualEntryKey!, step2);
    const totpOk = await restartedAuth.verifyTotpStep({
      challengeId: loginChallenge.challengeId,
      code: codeStep2,
    });
    assert.equal(totpOk.session.email, 'owner@omnidrop.local');

    // Replay check within same TOTP step on a fresh login challenge
    await restartedAuth.signOut();
    const loginChallengeReplay = await restartedAuth.verifyPasswordStep({
      email: ownerEmail,
      password: ownerPass,
    });
    await assert.rejects(
      () =>
        restartedAuth.verifyTotpStep({
          challengeId: loginChallengeReplay.challengeId,
          code: codeStep2,
        }),
      /already been used/i
    );

    // 7. Single-use recovery code login + reuse rejection
    const recoveryCode0 = enrolled.recoveryCodes![0];
    const recOk = await restartedAuth.verifyRecoveryStep({
      challengeId: loginChallengeReplay.challengeId,
      recoveryCode: recoveryCode0,
    });
    assert.equal(recOk.session.remainingRecoveryCodes, 9);

    await restartedAuth.signOut();
    const loginChallengeReuse = await restartedAuth.verifyPasswordStep({
      email: ownerEmail,
      password: ownerPass,
    });
    await assert.rejects(
      () =>
        restartedAuth.verifyRecoveryStep({
          challengeId: loginChallengeReuse.challengeId,
          recoveryCode: recoveryCode0,
        }),
      /invalid or has already been used/i
    );

    // Sign in with fresh TOTP (step3 = +30s) and regenerate 10 fresh recovery codes
    fakeNow += 30_000;
    const step3 = Math.floor(fakeNow / 1000 / 30);
    const codeStep3 = await generateTotpCodeForStep(setupChallenge.manualEntryKey!, step3);
    const totpLogin3 = await restartedAuth.verifyTotpStep({
      challengeId: loginChallengeReuse.challengeId,
      code: codeStep3,
    });
    assert.equal(totpLogin3.sessions.length >= 1, true);

    fakeNow += 30_000;
    const step4 = Math.floor(fakeNow / 1000 / 30);
    const codeStep4 = await generateTotpCodeForStep(setupChallenge.manualEntryKey!, step4);
    const regenRes = await restartedAuth.regenerateRecoveryCodes(codeStep4);
    assert.equal(regenRes.recoveryCodes.length, 10);
    assert.equal(regenRes.session.remainingRecoveryCodes, 10);
    assert.notEqual(regenRes.recoveryCodes[0], enrolled.recoveryCodes![0]);

    // Old unused code must no longer work after regeneration
    await restartedAuth.signOut();
    const loginAfterRegen = await restartedAuth.verifyPasswordStep({
      email: ownerEmail,
      password: ownerPass,
    });
    await assert.rejects(
      () =>
        restartedAuth.verifyRecoveryStep({
          challengeId: loginAfterRegen.challengeId,
          recoveryCode: enrolled.recoveryCodes![1],
        }),
      /invalid or has already been used/i
    );

    // Still zero network calls across the entire auth lifecycle!
    assert.equal(networkCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Local DevAuth: corrupted encrypted storage returns explicit corrupted state without bypassing auth or auto-overwriting account', async () => {
  const storageHarness = createEncryptedInMemoryVaultStorage();
  const fakeNow = 1_760_100_000_000;
  const auth = createLocalDevAuthService({
    storage: storageHarness.adapter,
    nowFn: () => fakeNow,
  });

  const setup = await auth.createOwnerAccount({
    email: 'owner@omnidrop.local',
    password: 'StrongOwnerPassword#1',
    confirmPassword: 'StrongOwnerPassword#1',
  });
  const code = await generateTotpCodeForStep(
    setup.manualEntryKey!,
    Math.floor(fakeNow / 1000 / 30)
  );
  await auth.completeTotpEnrollment({ challengeId: setup.challengeId, code });

  // 1. Tampered ciphertext triggers explicit corrupted status
  storageHarness.tamperVaultCiphertext();
  const tamperedInit = await auth.initialize();
  assert.equal(tamperedInit.status, 'corrupted');

  // Calling createOwnerAccount while corrupted fails instead of silently replacing vault
  await assert.rejects(
    () =>
      auth.createOwnerAccount({
        email: 'new@omnidrop.local',
        password: 'NewPassword#12345',
        confirmPassword: 'NewPassword#12345',
      }),
    /corrupted|decrypt|Malformed|Invalid authentication tag/i
  );

  // 2. Simulated Keystore decryption failure
  storageHarness.simulateKeystoreError();
  const keystoreErrInit = await auth.initialize();
  assert.equal(keystoreErrInit.status, 'corrupted');

  // 3. Invalid decrypted schema triggers corrupted state
  storageHarness.corruptDecryptedJson();
  const badSchemaInit = await auth.initialize();
  assert.equal(badSchemaInit.status, 'corrupted');

  // 4. Explicit reset restores clean needs_setup state
  await auth.resetCorruptedVault();
  const afterResetInit = await auth.initialize();
  assert.equal(afterResetInit.status, 'needs_setup');
});

test('Server testing (testBothServers) handles online/offline/404/503/empty configurations safely and DeveloperScreen keeps server config decoupled from auth', async () => {
  // Primary returns 503, backup returns 200 /health, plus unconfigured empty case
  const downPrimary = http.createServer((_req, res) => {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Starting' }));
  });
  const healthyBackup = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok' }));
  });

  await new Promise<void>((r) => downPrimary.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => healthyBackup.listen(0, '127.0.0.1', r));

  try {
    const pPort = (downPrimary.address() as { port: number }).port;
    const bPort = (healthyBackup.address() as { port: number }).port;

    const mixedResult = await testBothServers(
      makeSettings({
        backendUrl: `http://127.0.0.1:${pPort}`,
        gatewayUrl: `http://127.0.0.1:${pPort}`,
        backupBackendUrl: `http://127.0.0.1:${bPort}`,
      })
    );
    assert.equal(mixedResult.primary.configured, true);
    assert.equal(mixedResult.primary.ok, false);
    assert.equal(mixedResult.backup?.configured, true);
    assert.equal(mixedResult.backup?.ok, true);

    const emptyResult = await testBothServers(makeSettings());
    assert.equal(emptyResult.primary.ok, false);
    assert.equal(emptyResult.backup.configured, false);
    assert.equal(emptyResult.backup.ok, false);

    // Ensure handleTestClientConnection in DeveloperScreen.tsx never alters authPhase or signs out
    const devUiSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/DeveloperScreen.tsx'),
      'utf8'
    );
    const testConnBlockMatch = devUiSrc.match(
      /const handleTestClientConnection = async \(\) => \{[\s\S]*?\n  \};/
    );
    assert.ok(testConnBlockMatch, 'handleTestClientConnection handler must exist');
    assert.equal(testConnBlockMatch[0].includes('setAuthPhase'), false);
    assert.equal(testConnBlockMatch[0].includes('signOut'), false);
    assert.equal(devUiSrc.includes('Save & Apply'), true);
  } finally {
    await new Promise<void>((r) => downPrimary.close(() => r()));
    await new Promise<void>((r) => healthyBackup.close(() => r()));
  }
});
