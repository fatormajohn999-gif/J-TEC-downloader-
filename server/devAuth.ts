import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { Request, Response, NextFunction, Router } from 'express';
import QRCode from 'qrcode';
import type { GatewayHealthManager } from './gateway/health';
import type { GatewayStore } from './gateway/store';
import type { AdminKeyAuthMethod } from './gateway/adminKey';
import { isValidWorkerId } from './gateway/types';

export interface DevAuthEnvValidation {
  ready: boolean;
  errors: string[];
  apiKeyProtected: boolean;
  stateDir: string;
  hasCustomStateDir: boolean;
  ownerEmailConfigured: boolean;
  passwordConfigured: boolean;
  sessionSecretConfigured: boolean;
  totpKeyConfigured: boolean;
}

export interface DevAuthDiagnosticsProvider {
  getStats?: () => Record<string, unknown>;
}

export interface DevAuthGatewayAttachment {
  store: GatewayStore;
  health: GatewayHealthManager;
  onSettingsUpdated?: () => void;
}

export interface DevAuthOptions {
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  nowFn?: () => number;
  extraAllowedOrigins?: string[];
  ytdlpBinPath?: string;
  diagnosticsProvider?: DevAuthDiagnosticsProvider;
  gateway?: DevAuthGatewayAttachment;
}

const SESSION_COOKIE_NAME = 'omnidrop_dev_session';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const CHALLENGE_TTL_MS = 10 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_MAX_ATTEMPTS = 5;
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

interface SessionRecord {
  id: string;
  email: string;
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number;
  userAgent: string;
  ipHint: string;
  revokedAt: number | null;
}

interface RecoveryCodeRecord {
  id: string;
  salt: string;
  hash: string;
  usedAt: number | null;
}

interface PersistedDevAuthState {
  version: 2;
  claimedOwnerEmail: string | null;
  claimedPasswordHash: string | null;
  encryptedTotpSecret: string | null;
  pendingEncryptedTotpSecret: string | null;
  totpEnrolledAt: number | null;
  lastAcceptedTotpStep: number | null;
  recoveryCodes: RecoveryCodeRecord[];
  sessions: SessionRecord[];
}

export function validateDevAuthConfig(
  env: NodeJS.ProcessEnv = process.env,
  explicitStateDir?: string
): DevAuthEnvValidation {
  const rawStateDir = (
    explicitStateDir ||
    env.DEV_AUTH_STATE_DIR ||
    env.DEV_STATE_DIR ||
    env.GATEWAY_STATE_DIR ||
    ''
  ).trim();
  const hasCustomStateDir = Boolean(rawStateDir);
  const stateDir = rawStateDir
    ? path.resolve(rawStateDir)
    : path.resolve(process.cwd(), '.omnidrop-dev-state');

  const ownerEmailConfigured = Boolean((env.DEV_OWNER_EMAIL || '').trim());
  const passwordConfigured = Boolean((env.DEV_OWNER_PASSWORD_HASH || '').trim());
  const sessionSecretConfigured = Boolean((env.DEV_SESSION_SECRET || '').trim());
  const totpKeyConfigured = Boolean((env.DEV_TOTP_ENCRYPTION_KEY || '').trim());

  const errors: string[] = [];
  if (passwordConfigured && !(env.DEV_OWNER_PASSWORD_HASH || '').trim().startsWith('scrypt$')) {
    errors.push('DEV_OWNER_PASSWORD_HASH must be a valid scrypt hash');
  }

  return {
    ready: errors.length === 0,
    errors,
    apiKeyProtected: Boolean((env.APP_API_KEY || '').trim()),
    stateDir,
    hasCustomStateDir,
    ownerEmailConfigured,
    passwordConfigured,
    sessionSecretConfigured,
    totpKeyConfigured,
  };
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, 'utf8');
  const bBuf = Buffer.from(b, 'utf8');
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

export function hashPasswordScrypt(password: string): string {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
}

export function verifyPasswordScrypt(password: string, encodedHash: string): boolean {
  const clean = (encodedHash || '').trim();
  const parts = clean.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  try {
    const salt = Buffer.from(parts[1], 'hex');
    const expected = Buffer.from(parts[2], 'hex');
    if (salt.length < 8 || expected.length !== 64) return false;
    const derived = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function encodeBase32(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function decodeBase32(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateTotpCodeForStep(base32Secret: string, step: number): string {
  const key = decodeBase32(base32Secret);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = crypto.createHmac('sha1', key).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

function verifyTotpCode(
  base32Secret: string,
  codeInput: string,
  nowMs: number,
  lastAcceptedStep: number | null
): { valid: boolean; matchedStep: number | null } {
  const cleanCode = codeInput.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(cleanCode)) {
    return { valid: false, matchedStep: null };
  }
  const currentStep = Math.floor(nowMs / 1000 / 30);
  for (const delta of [-1, 0, 1]) {
    const step = currentStep + delta;
    if (lastAcceptedStep !== null && step <= lastAcceptedStep) {
      continue;
    }
    const candidate = generateTotpCodeForStep(base32Secret, step);
    if (timingSafeEqualStr(cleanCode, candidate)) {
      return { valid: true, matchedStep: step };
    }
  }
  return { valid: false, matchedStep: null };
}

function deriveEncryptionKey(raw: string): Buffer {
  const clean = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(clean)) {
    return Buffer.from(clean, 'hex');
  }
  return crypto.createHash('sha256').update(`omnidrop-totp:${clean}`, 'utf8').digest();
}

function encryptText(plaintext: string, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
}

function decryptText(payload: string, key: Buffer): string {
  if (!payload || !payload.startsWith('v1:')) return '';
  const parts = payload.split(':');
  if (parts.length !== 4) return '';
  try {
    const iv = Buffer.from(parts[1], 'base64');
    const tag = Buffer.from(parts[2], 'base64');
    const enc = Buffer.from(parts[3], 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

function normalizeRecoveryCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function hashRecoveryCode(normalizedCode: string, salt: string): string {
  return crypto.scryptSync(normalizedCode, salt, 32, { N: 16384, r: 8, p: 1 }).toString('hex');
}

function createRecoveryCodeBatch(): { plaintextCodes: string[]; records: RecoveryCodeRecord[] } {
  const plaintextCodes: string[] = [];
  const records: RecoveryCodeRecord[] = [];
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let i = 0; i < 10; i++) {
    let raw = '';
    const rnd = crypto.randomBytes(12);
    for (let j = 0; j < 12; j++) {
      raw += alphabet[rnd[j] % alphabet.length];
    }
    const formatted = `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
    const salt = crypto.randomBytes(8).toString('hex');
    const hash = hashRecoveryCode(raw, salt);
    plaintextCodes.push(formatted);
    records.push({
      id: crypto.randomBytes(6).toString('hex'),
      salt,
      hash,
      usedAt: null,
    });
  }
  return { plaintextCodes, records };
}

function parseCookies(header: string | undefined): Record<string, string> {
  if (!header) return {};
  const map: Record<string, string> = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        map[k] = decodeURIComponent(v);
      } catch {
        map[k] = v;
      }
    }
  }
  return map;
}

function maskIpHint(req: Request): string {
  const raw = (req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  if (!raw) return 'unknown';
  if (raw.includes('.')) {
    const segs = raw.split('.');
    return segs.length === 4 ? `${segs[0]}.${segs[1]}.*.*` : 'ipv4';
  }
  return raw.slice(0, 8) + '::*';
}

export function createDevAuthController(options: DevAuthOptions = {}) {
  const env = options.env || process.env;
  const nowFn = options.nowFn || (() => Date.now());
  const validation = validateDevAuthConfig(env, options.stateDir);

  const sessionSecret =
    (env.DEV_SESSION_SECRET || '').trim() || crypto.randomBytes(32).toString('hex');
  const totpEncKeyRaw =
    (env.DEV_TOTP_ENCRYPTION_KEY || '').trim() ||
    (env.DEV_SESSION_SECRET || '').trim() ||
    sessionSecret;
  const totpKey = deriveEncryptionKey(totpEncKeyRaw);

  const stateFilePath = path.resolve(validation.stateDir, 'dev-auth-state.json');

  function createEmptyState(): PersistedDevAuthState {
    return {
      version: 2,
      claimedOwnerEmail: null,
      claimedPasswordHash: null,
      encryptedTotpSecret: null,
      pendingEncryptedTotpSecret: null,
      totpEnrolledAt: null,
      lastAcceptedTotpStep: null,
      recoveryCodes: [],
      sessions: [],
    };
  }

  let state: PersistedDevAuthState = createEmptyState();

  function loadState() {
    try {
      if (fs.existsSync(stateFilePath)) {
        const raw = fs.readFileSync(stateFilePath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<PersistedDevAuthState>;
        state = {
          ...createEmptyState(),
          ...parsed,
          recoveryCodes: Array.isArray(parsed.recoveryCodes) ? parsed.recoveryCodes : [],
          sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
        };
      }
    } catch {
      state = createEmptyState();
    }

    // Seed pre-encrypted TOTP backup from env if present and disk has none
    const envTotp = (env.DEV_TOTP_SECRET_ENCRYPTED || '').trim();
    if (!state.encryptedTotpSecret && envTotp) {
      const dec = decryptText(envTotp, totpKey);
      if (dec) {
        state.encryptedTotpSecret = envTotp;
        state.totpEnrolledAt = state.totpEnrolledAt || nowFn();
      }
    }
  }

  function saveState() {
    try {
      const now = nowFn();
      // Prune expired/old sessions beyond 50
      state.sessions = state.sessions
        .filter((s) => s.expiresAt > now - 3600_000)
        .slice(0, 50);
      fs.mkdirSync(validation.stateDir, { recursive: true });
      const tmp = `${stateFilePath}.${process.pid}.${now}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, stateFilePath);
    } catch (err) {
      console.warn(
        `[OmniDrop DevAuth] Warning: failed to persist auth state (${err instanceof Error ? err.message : 'write error'}).`
      );
    }
  }

  loadState();

  function getConfiguredApiKey(): string {
    return (env.APP_API_KEY || '').trim();
  }

  function getPersistenceMode(): 'persistent_disk' | 'ephemeral' {
    return validation.hasCustomStateDir ? 'persistent_disk' : 'ephemeral';
  }

  function getEffectiveOwnerCredentials(): {
    email: string | null;
    passwordHash: string | null;
    source: 'env' | 'claimed' | 'unconfigured';
  } {
    const envHash = (env.DEV_OWNER_PASSWORD_HASH || '').trim();
    const envEmail = (env.DEV_OWNER_EMAIL || '').trim().toLowerCase();
    if (envHash) {
      return {
        email: envEmail || state.claimedOwnerEmail || 'fatormajohn999@gmail.com',
        passwordHash: envHash,
        source: 'env',
      };
    }
    if (state.claimedOwnerEmail && state.claimedPasswordHash) {
      return {
        email: state.claimedOwnerEmail,
        passwordHash: state.claimedPasswordHash,
        source: 'claimed',
      };
    }
    return {
      email: envEmail || null,
      passwordHash: null,
      source: 'unconfigured',
    };
  }

  function isEnrolled(): boolean {
    if (!state.encryptedTotpSecret) return false;
    return Boolean(decryptText(state.encryptedTotpSecret, totpKey));
  }

  // Signed token creation & verification (uses HMAC-SHA256)
  interface SignedTokenPayload {
    typ: 'pre_enroll' | 'pending_totp' | 'session';
    sid: string;
    email: string;
    iat: number;
    exp: number;
  }

  function signPayload(payload: SignedTokenPayload): string {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto
      .createHmac('sha256', sessionSecret)
      .update(encoded)
      .digest('base64url');
    return `${encoded}.${sig}`;
  }

  function verifySignedToken(
    token: string,
    expectedTypes: Array<SignedTokenPayload['typ']>
  ): SignedTokenPayload | null {
    const clean = (token || '').trim();
    const dotIdx = clean.indexOf('.');
    if (dotIdx <= 0) return null;
    const encoded = clean.slice(0, dotIdx);
    const sig = clean.slice(dotIdx + 1);
    const expectedSig = crypto
      .createHmac('sha256', sessionSecret)
      .update(encoded)
      .digest('base64url');
    if (!timingSafeEqualStr(sig, expectedSig)) return null;
    try {
      const payload = JSON.parse(
        Buffer.from(encoded, 'base64url').toString('utf8')
      ) as SignedTokenPayload;
      if (!expectedTypes.includes(payload.typ)) return null;
      if (typeof payload.exp !== 'number' || nowFn() > payload.exp) return null;
      if (!payload.sid || !payload.email) return null;
      return payload;
    } catch {
      return null;
    }
  }

  // Sliding-window rate limiter for auth endpoints
  const attemptBuckets = new Map<string, { count: number; resetAt: number }>();

  function getRateLimitKey(req: Request, bucket: string, extra?: string): string {
    const ip = (req.ip || req.socket?.remoteAddress || 'unknown').trim();
    return `${bucket}:${ip}:${extra || ''}`;
  }

  function checkRateLimit(key: string): { allowed: boolean; retryAfterSec: number } {
    const now = nowFn();
    const entry = attemptBuckets.get(key);
    if (!entry || now >= entry.resetAt) {
      return { allowed: true, retryAfterSec: 0 };
    }
    if (entry.count >= RATE_LIMIT_MAX_ATTEMPTS) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
      };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  function recordFailedAttempt(key: string) {
    const now = nowFn();
    const entry = attemptBuckets.get(key);
    if (!entry || now >= entry.resetAt) {
      attemptBuckets.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    } else {
      entry.count += 1;
    }
  }

  function clearFailedAttempts(key: string) {
    attemptBuckets.delete(key);
  }

  function isTrustedOrigin(originHeader: string, req: Request): boolean {
    if (!originHeader) return true;
    if (
      originHeader === 'capacitor://localhost' ||
      originHeader === 'ionic://localhost' ||
      /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(originHeader)
    ) {
      return true;
    }
    const host = (req.headers['x-forwarded-host'] || req.headers.host || '')
      .toString()
      .split(',')[0]
      .trim();
    const candidates = new Set<string>();
    if (host) {
      candidates.add(`https://${host}`);
      candidates.add(`http://${host}`);
    }
    if (env.APP_URL) {
      try {
        candidates.add(new URL(env.APP_URL).origin);
      } catch {}
    }
    if (env.ALLOWED_ORIGIN) {
      for (const item of env.ALLOWED_ORIGIN.split(',')) {
        const trimmed = item.trim();
        if (!trimmed) continue;
        try {
          candidates.add(new URL(trimmed).origin);
        } catch {
          candidates.add(trimmed.replace(/\/+$/, ''));
        }
      }
    }
    if (options.extraAllowedOrigins) {
      for (const o of options.extraAllowedOrigins) {
        try {
          candidates.add(new URL(o).origin);
        } catch {
          candidates.add(o.replace(/\/+$/, ''));
        }
      }
    }
    return candidates.has(originHeader);
  }

  function devCorsMiddleware(req: Request, res: Response, next: NextFunction) {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    if (origin) {
      if (!isTrustedOrigin(origin, req)) {
        return res.status(403).json({ error: 'Untrusted origin rejected.' });
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, X-Requested-With, x-api-key, x-gateway-admin-key, x-idempotency-key, x-request-id'
      );
      res.setHeader('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }
    next();
  }

  function requireApiKey(req: Request, res: Response, next: NextFunction) {
    const configuredKey = getConfiguredApiKey();
    if (configuredKey) {
      const providedRaw = req.headers['x-api-key'];
      const providedKey = typeof providedRaw === 'string' ? providedRaw.trim() : '';
      if (!providedKey || !timingSafeEqualStr(providedKey, configuredKey)) {
        return res.status(401).json({
          error: 'Invalid or missing API key (x-api-key header required)',
        });
      }
    }
    next();
  }

  function requireCsrfOnMutation(req: Request, res: Response, next: NextFunction) {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
      return next();
    }
    const authHeader = (req.headers.authorization || '').trim();
    if (authHeader.startsWith('Bearer ')) {
      // Bearer-authenticated native/API requests do not rely on implicit cookies
      return next();
    }
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    const xRequested = typeof req.headers['x-requested-with'] === 'string' ? req.headers['x-requested-with'].trim() : '';
    if (origin && isTrustedOrigin(origin, req)) {
      return next();
    }
    if (xRequested) {
      return next();
    }
    const cookies = parseCookies(req.headers.cookie);
    if (cookies[SESSION_COOKIE_NAME]) {
      return res.status(403).json({ error: 'CSRF check failed for cookie-authenticated mutation.' });
    }
    return next();
  }

  function extractTokenFromRequest(req: Request): { token: string; source: 'bearer' | 'cookie' | 'none' } {
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
    if (authHeader.toLowerCase().startsWith('bearer ')) {
      const token = authHeader.slice(7).trim();
      if (token) return { token, source: 'bearer' };
    }
    const cookies = parseCookies(req.headers.cookie);
    if (cookies[SESSION_COOKIE_NAME]) {
      return { token: cookies[SESSION_COOKIE_NAME], source: 'cookie' };
    }
    return { token: '', source: 'none' };
  }

  function resolveActiveSession(req: Request): { payload: SignedTokenPayload; record: SessionRecord } | null {
    const { token } = extractTokenFromRequest(req);
    if (!token) return null;
    const payload = verifySignedToken(token, ['session']);
    if (!payload) return null;
    const now = nowFn();
    const record = state.sessions.find((s) => s.id === payload.sid);
    if (!record || record.revokedAt !== null || now > record.expiresAt) {
      return null;
    }
    record.lastUsedAt = now;
    return { payload, record };
  }

  function issueFullSession(req: Request, res: Response, email: string): {
    sessionToken: string;
    session: SessionRecord;
  } {
    const now = nowFn();
    const sid = crypto.randomBytes(16).toString('hex');
    const expiresAt = now + SESSION_TTL_MS;
    const record: SessionRecord = {
      id: sid,
      email,
      createdAt: now,
      expiresAt,
      lastUsedAt: now,
      userAgent: String(req.headers['user-agent'] || 'Unknown').slice(0, 120),
      ipHint: maskIpHint(req),
      revokedAt: null,
    };
    state.sessions.unshift(record);
    saveState();

    const sessionToken = signPayload({
      typ: 'session',
      sid,
      email,
      iat: now,
      exp: expiresAt,
    });

    const isHttps =
      req.secure ||
      String(req.headers['x-forwarded-proto'] || '')
        .toLowerCase()
        .includes('https');

    res.cookie(SESSION_COOKIE_NAME, sessionToken, {
      httpOnly: true,
      secure: isHttps,
      sameSite: isHttps ? 'none' : 'lax',
      partitioned: isHttps ? true : undefined,
      maxAge: SESSION_TTL_MS,
      path: '/',
    });

    return { sessionToken, session: record };
  }

  function resolveGatewayAdminKey(req: Request): {
    valid: boolean;
    method?: AdminKeyAuthMethod;
    keyId?: string;
  } {
    const raw = req.headers['x-gateway-admin-key'];
    const provided = typeof raw === 'string' ? raw.trim() : '';
    if (!provided) return { valid: false };

    if (options.gateway) {
      return options.gateway.store.verifyAdminKey(provided);
    }

    const configuredAdminKey = (env.GATEWAY_ADMIN_KEY || '').trim();
    if (!configuredAdminKey) return { valid: false };
    if (timingSafeEqualStr(provided, configuredAdminKey)) {
      return { valid: true, method: 'env' };
    }
    return { valid: false };
  }

  function verifyGatewayAdminKey(req: Request): boolean {
    return resolveGatewayAdminKey(req).valid;
  }

  function requireOwnerSession(
    req: Request,
    res: Response,
    next: NextFunction
  ) {
    const active = resolveActiveSession(req);
    if (!active) {
      return res.status(401).json({
        error: 'Developer owner authentication required.',
        code: 'AUTH_REQUIRED',
      });
    }
    (req as Request & { devSession?: SessionRecord }).devSession = active.record;
    next();
  }

  function requireGatewayAccess(
    req: Request,
    res: Response,
    next: NextFunction
  ) {
    const active = resolveActiveSession(req);
    if (active) {
      (req as Request & { devSession?: SessionRecord; gatewayAuthMethod?: AdminKeyAuthMethod }).devSession =
        active.record;
      (req as Request & { gatewayAuthMethod?: AdminKeyAuthMethod }).gatewayAuthMethod = 'owner_session';
      return next();
    }
    const keyRes = resolveGatewayAdminKey(req);
    if (keyRes.valid) {
      (req as Request & { gatewayAuthMethod?: AdminKeyAuthMethod }).gatewayAuthMethod = keyRes.method;
      return next();
    }
    return res.status(401).json({
      error: 'Gateway admin authentication required (owner session or valid x-gateway-admin-key).',
      code: 'GATEWAY_AUTH_REQUIRED',
    });
  }

  const router: Router = express.Router();
  router.use(devCorsMiddleware);
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    next();
  });
  router.use((req, res, next) => {
    // Allow valid x-gateway-admin-key to bypass client APP_API_KEY only if admin key itself matches,
    // otherwise keep requireApiKey strict on /api/dev/*
    if (req.path.startsWith('/gateway') && verifyGatewayAdminKey(req)) {
      return next();
    }
    return requireApiKey(req, res, next);
  });
  router.use(requireCsrfOnMutation);

  // Public status check (requires x-api-key if APP_API_KEY configured; exposes zero secrets)
  router.get('/status', (req: Request, res: Response) => {
    const creds = getEffectiveOwnerCredentials();
    const active = resolveActiveSession(req);
    const activeCount = state.sessions.filter((s) => s.revokedAt === null && s.expiresAt > nowFn()).length;
    return res.json({
      ready: validation.ready,
      authRequired: true,
      needsInitialSetup: creds.source === 'unconfigured',
      enrolled: isEnrolled(),
      authenticated: Boolean(active),
      activeSessionsCount: activeCount,
      apiKeyProtectionEnabled: Boolean(getConfiguredApiKey()),
      persistenceMode: getPersistenceMode(),
      gatewayEnabled: Boolean(options.gateway),
    });
  });

  // One-time initial owner setup if DEV_OWNER_PASSWORD_HASH is unset in env
  router.post('/claim', (req: Request, res: Response) => {
    if ((env.DEV_OWNER_PASSWORD_HASH || '').trim()) {
      return res.status(409).json({
        error: 'Owner credentials are already locked by server configuration.',
      });
    }
    if (state.claimedPasswordHash) {
      return res.status(409).json({
        error: 'Owner account has already been claimed on this server.',
      });
    }

    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Valid owner email is required.' });
    }
    const configuredEmail = (env.DEV_OWNER_EMAIL || '').trim().toLowerCase();
    if (configuredEmail && !timingSafeEqualStr(email, configuredEmail)) {
      return res.status(403).json({ error: 'Email does not match configured owner email.' });
    }
    if (password.length < 10) {
      return res.status(400).json({ error: 'Password must be at least 10 characters.' });
    }

    state.claimedOwnerEmail = email;
    state.claimedPasswordHash = hashPasswordScrypt(password);
    saveState();

    const now = nowFn();
    const challengeToken = signPayload({
      typ: 'pre_enroll',
      sid: crypto.randomBytes(12).toString('hex'),
      email,
      iat: now,
      exp: now + CHALLENGE_TTL_MS,
    });

    return res.json({
      claimed: true,
      nextStep: 'totp_enroll',
      challengeToken,
    });
  });

  // Step 1: Email + Password verification -> pre_enroll or pending_totp challenge
  router.post('/login', (req: Request, res: Response) => {
    const emailInput = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const passwordInput = typeof req.body?.password === 'string' ? req.body.password : '';
    const rateKey = getRateLimitKey(req, 'login', emailInput);
    const limit = checkRateLimit(rateKey);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSec));
      return res.status(429).json({
        error: `Too many login attempts. Retry in ${limit.retryAfterSec}s.`,
      });
    }

    const creds = getEffectiveOwnerCredentials();
    if (!creds.email || !creds.passwordHash) {
      return res.status(503).json({
        error: 'Owner credentials are not configured yet. Complete initial setup first.',
        needsInitialSetup: true,
      });
    }

    const emailMatch = timingSafeEqualStr(emailInput, creds.email);
    const passMatch = verifyPasswordScrypt(passwordInput, creds.passwordHash);
    if (!emailMatch || !passMatch) {
      recordFailedAttempt(rateKey);
      return res.status(401).json({ error: 'Invalid owner email or password.' });
    }

    clearFailedAttempts(rateKey);
    const now = nowFn();
    const enrolled = isEnrolled();
    const challengeToken = signPayload({
      typ: enrolled ? 'pending_totp' : 'pre_enroll',
      sid: crypto.randomBytes(12).toString('hex'),
      email: creds.email,
      iat: now,
      exp: now + CHALLENGE_TTL_MS,
    });

    return res.json({
      nextStep: enrolled ? 'totp_verify' : 'totp_enroll',
      enrolled,
      challengeToken,
      expiresAt: now + CHALLENGE_TTL_MS,
    });
  });

  // Step 2a: Enroll TOTP (request QR/secret, then confirm with 6-digit code)
  router.post('/totp/enroll', async (req: Request, res: Response) => {
    if (isEnrolled()) {
      return res.status(409).json({
        error: 'TOTP authenticator is already enrolled for this owner account.',
      });
    }
    const challengeToken =
      typeof req.body?.challengeToken === 'string' ? req.body.challengeToken.trim() : '';
    const challenge = verifySignedToken(challengeToken, ['pre_enroll']);
    if (!challenge) {
      return res.status(401).json({ error: 'Valid pre-enrollment login challenge is required.' });
    }

    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    if (!code) {
      // Generate or reuse pending secret and render QR code
      let secretBase32 = state.pendingEncryptedTotpSecret
        ? decryptText(state.pendingEncryptedTotpSecret, totpKey)
        : '';
      if (!secretBase32) {
        secretBase32 = encodeBase32(crypto.randomBytes(20));
        state.pendingEncryptedTotpSecret = encryptText(secretBase32, totpKey);
        saveState();
      }
      const otpauthUrl = `otpauth://totp/${encodeURIComponent('OmniDrop')}:${encodeURIComponent(
        challenge.email
      )}?secret=${secretBase32}&issuer=${encodeURIComponent('OmniDrop')}&algorithm=SHA1&digits=6&period=30`;
      const qrCodeDataUrl = await QRCode.toDataURL(otpauthUrl, {
        width: 220,
        margin: 1,
        color: { dark: '#000000', light: '#FFFFFF' },
      });
      return res.json({
        pending: true,
        qrCodeDataUrl,
        manualEntryKey: secretBase32,
      });
    }

    // Confirm enrollment with 6-digit verification code
    const rateKey = getRateLimitKey(req, 'totp_enroll', challenge.email);
    const limit = checkRateLimit(rateKey);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSec));
      return res.status(429).json({
        error: `Too many TOTP attempts. Retry in ${limit.retryAfterSec}s.`,
      });
    }

    const pendingSecret = state.pendingEncryptedTotpSecret
      ? decryptText(state.pendingEncryptedTotpSecret, totpKey)
      : '';
    if (!pendingSecret) {
      return res.status(400).json({ error: 'Request QR enrollment setup first.' });
    }

    const check = verifyTotpCode(pendingSecret, code, nowFn(), null);
    if (!check.valid) {
      recordFailedAttempt(rateKey);
      return res.status(401).json({ error: 'Invalid 6-digit authenticator code.' });
    }

    clearFailedAttempts(rateKey);
    const { plaintextCodes, records } = createRecoveryCodeBatch();
    state.encryptedTotpSecret = state.pendingEncryptedTotpSecret;
    state.pendingEncryptedTotpSecret = null;
    state.totpEnrolledAt = nowFn();
    state.lastAcceptedTotpStep = check.matchedStep;
    state.recoveryCodes = records;
    saveState();

    const { sessionToken, session } = issueFullSession(req, res, challenge.email);
    return res.json({
      authenticated: true,
      enrolled: true,
      sessionToken,
      sessionId: session.id,
      expiresAt: session.expiresAt,
      recoveryCodes: plaintextCodes,
    });
  });

  // Step 2b: Verify 6-digit TOTP code -> issue full session
  router.post('/totp/verify', (req: Request, res: Response) => {
    const challengeToken =
      typeof req.body?.challengeToken === 'string' ? req.body.challengeToken.trim() : '';
    const challenge = verifySignedToken(challengeToken, ['pending_totp']);
    if (!challenge) {
      return res.status(401).json({ error: 'Session verification challenge expired or invalid.' });
    }

    const rateKey = getRateLimitKey(req, 'totp_verify', challenge.email);
    const limit = checkRateLimit(rateKey);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSec));
      return res.status(429).json({
        error: `Too many verification attempts. Retry in ${limit.retryAfterSec}s.`,
      });
    }

    const secretBase32 = state.encryptedTotpSecret
      ? decryptText(state.encryptedTotpSecret, totpKey)
      : '';
    if (!secretBase32) {
      return res.status(400).json({ error: 'TOTP authenticator is not enrolled.' });
    }

    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    const check = verifyTotpCode(secretBase32, code, nowFn(), state.lastAcceptedTotpStep);
    if (!check.valid) {
      recordFailedAttempt(rateKey);
      return res.status(401).json({ error: 'Invalid or already-used 6-digit TOTP code.' });
    }

    clearFailedAttempts(rateKey);
    state.lastAcceptedTotpStep = check.matchedStep;
    saveState();

    const { sessionToken, session } = issueFullSession(req, res, challenge.email);
    return res.json({
      authenticated: true,
      sessionToken,
      sessionId: session.id,
      expiresAt: session.expiresAt,
    });
  });

  // Step 2c: Consume single-use recovery code -> issue full session
  router.post('/recovery', (req: Request, res: Response) => {
    const challengeToken =
      typeof req.body?.challengeToken === 'string' ? req.body.challengeToken.trim() : '';
    const challenge = verifySignedToken(challengeToken, ['pending_totp']);
    if (!challenge) {
      return res.status(401).json({ error: 'Login challenge expired or invalid.' });
    }

    const rateKey = getRateLimitKey(req, 'recovery', challenge.email);
    const limit = checkRateLimit(rateKey);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSec));
      return res.status(429).json({
        error: `Too many recovery attempts. Retry in ${limit.retryAfterSec}s.`,
      });
    }

    const normalized = normalizeRecoveryCode(
      typeof req.body?.recoveryCode === 'string' ? req.body.recoveryCode : ''
    );
    if (!normalized) {
      return res.status(400).json({ error: 'Recovery code is required.' });
    }

    const matched = state.recoveryCodes.find((rec) => {
      if (rec.usedAt !== null) return false;
      const computed = hashRecoveryCode(normalized, rec.salt);
      return timingSafeEqualStr(computed, rec.hash);
    });

    if (!matched) {
      recordFailedAttempt(rateKey);
      return res.status(401).json({ error: 'Invalid or already used recovery code.' });
    }

    clearFailedAttempts(rateKey);
    matched.usedAt = nowFn();
    saveState();

    const remainingCodes = state.recoveryCodes.filter((r) => r.usedAt === null).length;
    const { sessionToken, session } = issueFullSession(req, res, challenge.email);
    return res.json({
      authenticated: true,
      sessionToken,
      sessionId: session.id,
      expiresAt: session.expiresAt,
      remainingRecoveryCodes: remainingCodes,
    });
  });

  // Check active session status
  const handleCheckSession = (req: Request, res: Response) => {
    const active = resolveActiveSession(req);
    if (!active) {
      return res.status(401).json({ authenticated: false, error: 'Not authenticated' });
    }
    const now = nowFn();
    const activeSessionsCount = state.sessions.filter(
      (s) => s.revokedAt === null && s.expiresAt > now
    ).length;
    const remainingRecoveryCodes = state.recoveryCodes.filter((r) => r.usedAt === null).length;

    return res.json({
      authenticated: true,
      enrolled: isEnrolled(),
      session: {
        id: active.record.id,
        email: active.record.email,
        createdAt: active.record.createdAt,
        expiresAt: active.record.expiresAt,
        lastUsedAt: active.record.lastUsedAt,
      },
      activeSessionsCount,
      remainingRecoveryCodes,
      persistenceMode: getPersistenceMode(),
    });
  };
  router.get('/session', handleCheckSession);
  router.get('/verify', handleCheckSession);

  // Logout (revoke current session)
  router.post('/logout', requireOwnerSession, (req: Request, res: Response) => {
    const devSession = (req as Request & { devSession?: SessionRecord }).devSession;
    if (devSession) {
      devSession.revokedAt = nowFn();
      saveState();
    }
    res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    return res.json({ authenticated: false, loggedOut: true });
  });

  // List active sessions safely
  router.get('/sessions', requireOwnerSession, (req: Request, res: Response) => {
    const now = nowFn();
    const current = (req as Request & { devSession?: SessionRecord }).devSession;
    const sessions = state.sessions
      .filter((s) => s.revokedAt === null && s.expiresAt > now)
      .map((s) => ({
        id: s.id,
        createdAt: s.createdAt,
        expiresAt: s.expiresAt,
        lastUsedAt: s.lastUsedAt,
        userAgent: s.userAgent,
        ipHint: s.ipHint,
        isCurrent: current ? s.id === current.id : false,
      }));
    return res.json({ sessions });
  });

  // Revoke a single session
  router.post('/sessions/revoke', requireOwnerSession, (req: Request, res: Response) => {
    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : '';
    if (!sessionId) {
      return res.status(400).json({ error: 'sessionId is required' });
    }
    const target = state.sessions.find((s) => s.id === sessionId);
    if (!target) {
      return res.status(404).json({ error: 'Session not found' });
    }
    target.revokedAt = nowFn();
    saveState();
    return res.json({ revoked: true, sessionId });
  });

  // Revoke all sessions
  router.post('/sessions/revoke-all', requireOwnerSession, (req: Request, res: Response) => {
    const current = (req as Request & { devSession?: SessionRecord }).devSession;
    const keepCurrent = Boolean(req.body?.keepCurrent);
    const now = nowFn();
    let count = 0;
    for (const s of state.sessions) {
      if (keepCurrent && current && s.id === current.id) continue;
      if (s.revokedAt === null) {
        s.revokedAt = now;
        count += 1;
      }
    }
    saveState();
    if (!keepCurrent) {
      res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    }
    return res.json({ revokedCount: count });
  });

  // Regenerate recovery codes (requires current session + valid TOTP code)
  router.post('/recovery-codes/regenerate', requireOwnerSession, (req: Request, res: Response) => {
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    const secretBase32 = state.encryptedTotpSecret
      ? decryptText(state.encryptedTotpSecret, totpKey)
      : '';
    if (!secretBase32) {
      return res.status(400).json({ error: 'TOTP is not enrolled.' });
    }
    const check = verifyTotpCode(secretBase32, code, nowFn(), state.lastAcceptedTotpStep);
    if (!check.valid) {
      return res.status(401).json({ error: 'Valid 6-digit TOTP code required to regenerate recovery codes.' });
    }
    const { plaintextCodes, records } = createRecoveryCodeBatch();
    state.lastAcceptedTotpStep = check.matchedStep;
    state.recoveryCodes = records;
    saveState();
    return res.json({ recoveryCodes: plaintextCodes });
  });

  // Safe runtime diagnostics (owner session required)
  router.get('/diagnostics', requireOwnerSession, (_req: Request, res: Response) => {
    const ytdlpConfigured = options.ytdlpBinPath
      ? options.ytdlpBinPath === 'yt-dlp' || fs.existsSync(options.ytdlpBinPath)
      : false;
    const providerStats = options.diagnosticsProvider?.getStats?.() || {};

    return res.json({
      ok: true,
      authRequired: true,
      server: {
        nodeVersion: process.version,
        platform: process.platform,
        uptimeSeconds: Math.floor(process.uptime()),
        environment: env.NODE_ENV || 'development',
        memoryRssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
        ytdlpReady: ytdlpConfigured,
        apiKeyProtectionEnabled: Boolean(getConfiguredApiKey()),
        gatewayEnabled: Boolean(options.gateway),
        ...providerStats,
      },
      gateway: options.gateway
        ? {
            summary: options.gateway.store.getGatewaySummary(),
            servers: options.gateway.store.getPublicServers(),
            settings: options.gateway.store.getPublicSettings(),
          }
        : undefined,
    });
  });

  // Gateway Management Routes (owner session OR configured x-gateway-admin-key; NEVER expose worker keys)
  if (options.gateway) {
    const gw = options.gateway;

    router.get('/gateway/overview', requireGatewayAccess, (_req: Request, res: Response) => {
      return res.json({
        summary: gw.store.getGatewaySummary(),
        servers: gw.store.getPublicServers(),
        settings: gw.store.getPublicSettings(),
        persistence: {
          mode: gw.store.meta.hasPersistentDisk ? 'persistent_disk' : 'ephemeral',
          writable: gw.store.meta.persistenceWritable,
        },
      });
    });

    router.get('/gateway/servers', requireGatewayAccess, (_req: Request, res: Response) => {
      return res.json({
        summary: gw.store.getGatewaySummary(),
        servers: gw.store.getPublicServers(),
      });
    });

    router.post('/gateway/servers/check-all', requireGatewayAccess, async (_req: Request, res: Response) => {
      const servers = await gw.health.checkAllServers({ force: true });
      return res.json({
        servers,
        summary: gw.store.getGatewaySummary(),
      });
    });

    router.post('/gateway/servers/:id/check', requireGatewayAccess, async (req: Request, res: Response) => {
      const id = String(req.params.id || '').trim();
      if (!isValidWorkerId(id)) {
        return res.status(404).json({ error: 'Unknown worker node id' });
      }
      const server = await gw.health.checkServer(id, { force: true });
      return res.json({
        server,
        summary: gw.store.getGatewaySummary(),
      });
    });

    router.post('/gateway/servers/:id', requireGatewayAccess, (req: Request, res: Response) => {
      const id = String(req.params.id || '').trim();
      if (!isValidWorkerId(id)) {
        return res.status(404).json({ error: 'Unknown worker node id' });
      }
      try {
        const updated = gw.store.updateServer(id, {
          name: typeof req.body?.name === 'string' ? req.body.name : undefined,
          url: typeof req.body?.url === 'string' ? req.body.url : undefined,
          apiKey: typeof req.body?.apiKey === 'string' ? req.body.apiKey : undefined,
          clearApiKey: Boolean(req.body?.clearApiKey),
          enabled: typeof req.body?.enabled === 'boolean' ? req.body.enabled : undefined,
          priority: typeof req.body?.priority === 'number' ? req.body.priority : undefined,
          maxConcurrentRequests:
            typeof req.body?.maxConcurrentRequests === 'number'
              ? req.body.maxConcurrentRequests
              : undefined,
        });
        return res.json({
          server: updated,
          summary: gw.store.getGatewaySummary(),
        });
      } catch (err) {
        return res.status(400).json({
          error: err instanceof Error ? err.message : 'Invalid server configuration',
        });
      }
    });

    router.post('/gateway/settings', requireGatewayAccess, (req: Request, res: Response) => {
      const nextSettings = gw.store.updateSettings(req.body || {});
      gw.onSettingsUpdated?.();
      return res.json({
        settings: nextSettings,
        summary: gw.store.getGatewaySummary(),
      });
    });

    router.get('/gateway/config-bundle', requireGatewayAccess, (_req: Request, res: Response) => {
      return res.json({
        instanceId: gw.store.meta.instanceId,
        bundle: gw.store.exportEncryptedSyncBundle(),
        exportedAt: nowFn(),
      });
    });

    router.post('/gateway/config-bundle', requireGatewayAccess, async (req: Request, res: Response) => {
      const bundle = typeof req.body?.bundle === 'string' ? req.body.bundle.trim() : '';
      if (!bundle) {
        return res.status(400).json({ error: 'Encrypted config bundle is required.' });
      }
      try {
        const imported = gw.store.importEncryptedSyncBundle(bundle);
        gw.onSettingsUpdated?.();
        const servers = req.body?.checkNow ? await gw.health.checkAllServers({ force: true }) : imported.servers;
        return res.json({
          synced: true,
          instanceId: gw.store.meta.instanceId,
          servers,
          settings: imported.settings,
          summary: gw.store.getGatewaySummary(),
        });
      } catch (err) {
        return res.status(400).json({
          error: err instanceof Error ? err.message : 'Failed to import encrypted config bundle',
        });
      }
    });
  }

  router.use((_req: Request, res: Response) => {
    return res.status(404).json({ error: 'Not found' });
  });

  return {
    router,
    validation,
    devCorsMiddleware,
    requireGatewayAccess,
    resolveActiveSession,
  };
}
