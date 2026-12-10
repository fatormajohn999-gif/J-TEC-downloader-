import crypto from 'node:crypto';
import { timingSafeMatch } from './crypto';

export interface StoredAdminKeyVerifier {
  keyId: string;
  verifierHash: string;
  createdAt: number;
  expiresAt: number | null;
}

export interface PersistedGatewayAdminKeyState {
  version: 1;
  primaryVerifier: StoredAdminKeyVerifier | null;
  previousVerifier: StoredAdminKeyVerifier | null;
  rotatedAt: number | null;
  revokedEnvDigests: string[];
}

export type AdminKeyAuthMethod =
  | 'env'
  | 'primary_verifier'
  | 'previous_verifier'
  | 'superseded_env'
  | 'owner_session';

export interface GatewayAdminKeyVerifyResult {
  valid: boolean;
  method?: Exclude<AdminKeyAuthMethod, 'owner_session'>;
  keyId?: string;
}

export interface GatewayAdminKeyPublicStatus {
  configured: boolean;
  envConfigured: boolean;
  verifierConfigured: boolean;
  envMatchesPrimary: boolean;
  envNeedsUpdate: boolean;
  activeKeyId: string | null;
  createdAt: number | null;
  rotatedAt: number | null;
  previousKeyGraceActive: boolean;
  previousKeyExpiresAt: number | null;
  authMethodUsed?: AdminKeyAuthMethod;
}

export const DEFAULT_ADMIN_KEY_GRACE_MS = 24 * 60 * 60 * 1000;

export function createEmptyAdminKeyState(): PersistedGatewayAdminKeyState {
  return {
    version: 1,
    primaryVerifier: null,
    previousVerifier: null,
    rotatedAt: null,
    revokedEnvDigests: [],
  };
}

/**
 * Generates a cryptographically secure random 32-byte (256-bit) Gateway Admin Key
 * using Node.js crypto.randomBytes(). Never uses hardcoded defaults.
 */
export function generateGatewayAdminKeyMaterial(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function deriveAdminKeyId(plaintextKey: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(`omnidrop-gw-admin-id:${plaintextKey.trim()}`, 'utf8')
    .digest('hex')
    .slice(0, 8);
  return `k_${digest}`;
}

export function digestEnvAdminKey(plaintextKey: string): string {
  return crypto
    .createHash('sha256')
    .update(`omnidrop-gw-env:${plaintextKey.trim()}`, 'utf8')
    .digest('hex');
}

export function hashGatewayAdminKeyVerifier(plaintextKey: string): string {
  const clean = plaintextKey.trim();
  if (!clean) {
    throw new Error('Cannot hash an empty Gateway Admin Key.');
  }
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(clean, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
}

export function verifyGatewayAdminKeyVerifier(plaintextKey: string, encodedHash: string): boolean {
  const cleanKey = (plaintextKey || '').trim();
  const cleanHash = (encodedHash || '').trim();
  if (!cleanKey || !cleanHash) return false;
  const parts = cleanHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  try {
    const salt = Buffer.from(parts[1], 'hex');
    const expected = Buffer.from(parts[2], 'hex');
    if (salt.length < 8 || expected.length !== 64) return false;
    const derived = crypto.scryptSync(cleanKey, salt, 64, { N: 16384, r: 8, p: 1 });
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function sanitizeVerifier(raw: unknown): StoredAdminKeyVerifier | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const keyId = typeof obj.keyId === 'string' && obj.keyId.trim() ? obj.keyId.trim().slice(0, 24) : '';
  const verifierHash =
    typeof obj.verifierHash === 'string' && obj.verifierHash.trim().startsWith('scrypt$')
      ? obj.verifierHash.trim()
      : '';
  const createdAt =
    typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) ? obj.createdAt : Date.now();
  const expiresAt =
    typeof obj.expiresAt === 'number' && Number.isFinite(obj.expiresAt) ? obj.expiresAt : null;
  if (!keyId || !verifierHash) return null;
  return { keyId, verifierHash, createdAt, expiresAt };
}

export function sanitizeAdminKeyState(
  raw: unknown,
  nowMs: number = Date.now()
): PersistedGatewayAdminKeyState {
  if (!raw || typeof raw !== 'object') {
    return createEmptyAdminKeyState();
  }
  const obj = raw as Record<string, unknown>;
  const primaryVerifier = sanitizeVerifier(obj.primaryVerifier);
  let previousVerifier = sanitizeVerifier(obj.previousVerifier);
  if (previousVerifier && previousVerifier.expiresAt !== null && nowMs > previousVerifier.expiresAt) {
    previousVerifier = null;
  }
  const rotatedAt =
    typeof obj.rotatedAt === 'number' && Number.isFinite(obj.rotatedAt) ? obj.rotatedAt : null;
  const revokedEnvDigests = Array.isArray(obj.revokedEnvDigests)
    ? obj.revokedEnvDigests
        .filter((d): d is string => typeof d === 'string' && /^[0-9a-f]{64}$/i.test(d))
        .slice(-16)
    : [];
  return {
    version: 1,
    primaryVerifier,
    previousVerifier,
    rotatedAt,
    revokedEnvDigests,
  };
}

function isEnvKeyActive(envAdminKey: string, state: PersistedGatewayAdminKeyState): boolean {
  const clean = envAdminKey.trim();
  if (!clean) return false;
  const digest = digestEnvAdminKey(clean);
  return !state.revokedEnvDigests.includes(digest);
}

export function isAdminKeyConfiguredInState(options: {
  state: PersistedGatewayAdminKeyState;
  envAdminKey: string;
  now: number;
}): boolean {
  const { state, envAdminKey, now } = options;
  if (state.primaryVerifier) return true;
  if (isEnvKeyActive(envAdminKey, state)) return true;
  if (
    state.previousVerifier &&
    (state.previousVerifier.expiresAt === null || now <= state.previousVerifier.expiresAt)
  ) {
    return true;
  }
  return false;
}

export function verifyAdminKeyAgainstState(options: {
  provided: string;
  envAdminKey: string;
  state: PersistedGatewayAdminKeyState;
  now: number;
}): GatewayAdminKeyVerifyResult {
  const provided = (options.provided || '').trim();
  if (!provided) return { valid: false };

  const { state, envAdminKey, now } = options;
  const cleanEnv = (envAdminKey || '').trim();

  if (state.primaryVerifier && verifyGatewayAdminKeyVerifier(provided, state.primaryVerifier.verifierHash)) {
    return {
      valid: true,
      method: 'primary_verifier',
      keyId: state.primaryVerifier.keyId,
    };
  }

  if (isEnvKeyActive(cleanEnv, state) && timingSafeMatch(provided, cleanEnv)) {
    const isSuperseded =
      Boolean(state.primaryVerifier) &&
      !verifyGatewayAdminKeyVerifier(cleanEnv, state.primaryVerifier!.verifierHash);
    return {
      valid: true,
      method: isSuperseded ? 'superseded_env' : 'env',
      keyId: deriveAdminKeyId(cleanEnv),
    };
  }

  if (
    state.previousVerifier &&
    (state.previousVerifier.expiresAt === null || now <= state.previousVerifier.expiresAt) &&
    verifyGatewayAdminKeyVerifier(provided, state.previousVerifier.verifierHash)
  ) {
    return {
      valid: true,
      method: 'previous_verifier',
      keyId: state.previousVerifier.keyId,
    };
  }

  return { valid: false };
}

export function computeGatewayAdminKeyStatus(options: {
  state: PersistedGatewayAdminKeyState;
  envAdminKey: string;
  now: number;
  authMethodUsed?: AdminKeyAuthMethod;
}): GatewayAdminKeyPublicStatus {
  const { state, now, authMethodUsed } = options;
  const cleanEnv = (options.envAdminKey || '').trim();
  const envConfigured = isEnvKeyActive(cleanEnv, state);
  const verifierConfigured = Boolean(state.primaryVerifier);
  const configured = isAdminKeyConfiguredInState({ state, envAdminKey: cleanEnv, now });

  const previousGraceValid = Boolean(
    state.previousVerifier &&
      (state.previousVerifier.expiresAt === null || now <= state.previousVerifier.expiresAt)
  );

  let envMatchesPrimary = false;
  if (verifierConfigured && cleanEnv) {
    envMatchesPrimary = verifyGatewayAdminKeyVerifier(cleanEnv, state.primaryVerifier!.verifierHash);
  } else if (!verifierConfigured && envConfigured) {
    envMatchesPrimary = true;
  }

  const envNeedsUpdate = verifierConfigured && !envMatchesPrimary;

  const activeKeyId = state.primaryVerifier
    ? state.primaryVerifier.keyId
    : envConfigured
    ? deriveAdminKeyId(cleanEnv)
    : null;

  return {
    configured,
    envConfigured,
    verifierConfigured,
    envMatchesPrimary,
    envNeedsUpdate,
    activeKeyId,
    createdAt: state.primaryVerifier?.createdAt ?? null,
    rotatedAt: state.rotatedAt,
    previousKeyGraceActive: previousGraceValid,
    previousKeyExpiresAt: previousGraceValid ? (state.previousVerifier?.expiresAt ?? null) : null,
    authMethodUsed,
  };
}

export function bootstrapAdminKeyInState(options: {
  state: PersistedGatewayAdminKeyState;
  envAdminKey: string;
  now: number;
}): {
  plaintextKey: string;
  keyId: string;
  createdAt: number;
  nextState: PersistedGatewayAdminKeyState;
} {
  const { state, envAdminKey, now } = options;
  if (isAdminKeyConfiguredInState({ state, envAdminKey, now })) {
    throw new Error('Gateway Admin Key is already configured. Use authenticated rotation instead.');
  }
  const plaintextKey = generateGatewayAdminKeyMaterial();
  const keyId = deriveAdminKeyId(plaintextKey);
  const verifierHash = hashGatewayAdminKeyVerifier(plaintextKey);
  const nextState: PersistedGatewayAdminKeyState = {
    version: 1,
    primaryVerifier: {
      keyId,
      verifierHash,
      createdAt: now,
      expiresAt: null,
    },
    previousVerifier: null,
    rotatedAt: null,
    revokedEnvDigests: [...state.revokedEnvDigests],
  };
  return { plaintextKey, keyId, createdAt: now, nextState };
}

export function rotateAdminKeyInState(options: {
  state: PersistedGatewayAdminKeyState;
  envAdminKey: string;
  now: number;
  graceWindowMs?: number;
}): {
  plaintextKey: string;
  keyId: string;
  createdAt: number;
  rotatedAt: number;
  previousKeyGraceUntil: number | null;
  nextState: PersistedGatewayAdminKeyState;
} {
  const { state, envAdminKey, now, graceWindowMs = DEFAULT_ADMIN_KEY_GRACE_MS } = options;
  const cleanEnv = (envAdminKey || '').trim();
  const graceUntil = now + Math.max(60_000, graceWindowMs);

  let nextPrevious: StoredAdminKeyVerifier | null = null;
  if (state.primaryVerifier) {
    nextPrevious = {
      keyId: state.primaryVerifier.keyId,
      verifierHash: state.primaryVerifier.verifierHash,
      createdAt: state.primaryVerifier.createdAt,
      expiresAt: graceUntil,
    };
  } else if (isEnvKeyActive(cleanEnv, state)) {
    nextPrevious = {
      keyId: deriveAdminKeyId(cleanEnv),
      verifierHash: hashGatewayAdminKeyVerifier(cleanEnv),
      createdAt: now,
      expiresAt: graceUntil,
    };
  }

  const plaintextKey = generateGatewayAdminKeyMaterial();
  const keyId = deriveAdminKeyId(plaintextKey);
  const verifierHash = hashGatewayAdminKeyVerifier(plaintextKey);

  const nextState: PersistedGatewayAdminKeyState = {
    version: 1,
    primaryVerifier: {
      keyId,
      verifierHash,
      createdAt: now,
      expiresAt: null,
    },
    previousVerifier: nextPrevious,
    rotatedAt: now,
    revokedEnvDigests: [...state.revokedEnvDigests],
  };

  return {
    plaintextKey,
    keyId,
    createdAt: now,
    rotatedAt: now,
    previousKeyGraceUntil: nextPrevious ? graceUntil : null,
    nextState,
  };
}

export function revokePreviousAdminKeyInState(options: {
  state: PersistedGatewayAdminKeyState;
  envAdminKey: string;
  authMethodUsed?: AdminKeyAuthMethod;
}): PersistedGatewayAdminKeyState {
  const { state, envAdminKey, authMethodUsed } = options;
  if (authMethodUsed === 'previous_verifier' || authMethodUsed === 'superseded_env') {
    throw new Error(
      'Authenticate with your newly generated Gateway Admin Key before revoking the previous key so you do not lock yourself out.'
    );
  }
  const revoked = [...state.revokedEnvDigests];
  const cleanEnv = (envAdminKey || '').trim();
  if (
    cleanEnv &&
    state.primaryVerifier &&
    !verifyGatewayAdminKeyVerifier(cleanEnv, state.primaryVerifier.verifierHash)
  ) {
    const digest = digestEnvAdminKey(cleanEnv);
    if (!revoked.includes(digest)) {
      revoked.push(digest);
    }
  }
  return {
    version: 1,
    primaryVerifier: state.primaryVerifier,
    previousVerifier: null,
    rotatedAt: state.rotatedAt,
    revokedEnvDigests: revoked.slice(-16),
  };
}
