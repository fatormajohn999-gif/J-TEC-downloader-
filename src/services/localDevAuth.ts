import { Capacitor } from '@capacitor/core';
import QRCode from 'qrcode';
import { VideoDownloader } from '../plugins/videoDownloader';
import type { DevSessionSummary } from '../types';

export type LocalStorageBackend = 'android_keystore' | 'indexeddb_webcrypto' | 'custom_secure';

export interface LocalVaultReadResult {
  vaultJson: string | null;
  corrupted: boolean;
  error?: string;
  storageBackend: LocalStorageBackend;
}

export interface LocalAuthStorageAdapter {
  readonly storageBackend: LocalStorageBackend;
  readVault(): Promise<LocalVaultReadResult>;
  writeVault(vaultJson: string): Promise<void>;
  clearVault(): Promise<void>;
  readSessionToken(): Promise<string | null>;
  writeSessionToken(token: string): Promise<void>;
  clearSessionToken(): Promise<void>;
}

export interface LocalRecoveryCodeRecord {
  id: string;
  hash: string;
  usedAt: number | null;
}

export interface LocalSessionRecord {
  id: string;
  tokenHash: string;
  deviceLabel: string;
  createdAt: number;
  lastActiveAt: number;
  expiresAt: number;
  revokedAt: number | null;
}

export interface LocalDevVaultV1 {
  schemaVersion: 1;
  vaultId: string;
  deviceLabel: string;
  createdAt: number;
  updatedAt: number;
  owner: {
    email: string;
    passwordHash: string;
    totpSecretBase32: string | null;
    pendingTotpSecretBase32: string | null;
    totpEnrolledAt: number | null;
    lastAcceptedTotpStep: number | null;
    recoveryCodes: LocalRecoveryCodeRecord[];
  };
  sessions: LocalSessionRecord[];
  rateLimits: {
    login: number[];
    totp: number[];
    recovery: number[];
  };
}

export interface LocalActiveSessionMeta {
  id: string;
  email: string;
  expiresAt: number;
  remainingRecoveryCodes: number;
  storageBackend: LocalStorageBackend;
  enrolledAt: number | null;
}

export type LocalAuthInitResult =
  | {
      status: 'corrupted';
      error: string;
      storageBackend: LocalStorageBackend;
    }
  | {
      status: 'needs_setup';
      storageBackend: LocalStorageBackend;
    }
  | {
      status: 'locked';
      needsTotpEnrollment: boolean;
      ownerEmailHint: string;
      storageBackend: LocalStorageBackend;
    }
  | {
      status: 'authenticated';
      session: LocalActiveSessionMeta;
      sessions: DevSessionSummary[];
      storageBackend: LocalStorageBackend;
    };

export interface LocalAuthChallengeResult {
  challengeId: string;
  nextStep: 'totp_enroll' | 'totp_verify';
  qrCodeDataUrl?: string;
  manualEntryKey?: string;
}

export interface LocalAuthSuccessResult {
  session: LocalActiveSessionMeta;
  sessions: DevSessionSummary[];
  recoveryCodes?: string[];
}

export interface LocalDevAuthDeps {
  storage?: LocalAuthStorageAdapter;
  nowFn?: () => number;
  qrGeneratorFn?: (otpauthUri: string) => Promise<string>;
  deviceLabelFn?: () => string;
}

const PASSWORD_PBKDF2_ITERATIONS = 100_000;
const RECOVERY_PBKDF2_ITERATIONS = 50_000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CHALLENGE_TTL_MS = 10 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_MAX_ATTEMPTS = 5;
const TOTP_STEP_SECONDS = 30;
const MAX_LOCAL_SESSIONS = 20;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const IDB_NAME = 'omnidrop_local_dev_auth_v1';
const IDB_VERSION = 1;
const IDB_KEYS_STORE = 'crypto_keys';
const IDB_VAULT_STORE = 'encrypted_vault';
const IDB_KEY_ID = 'vault_aes_gcm_key_v1';
const IDB_VAULT_RECORD_ID = 'owner_vault_v1';
const IDB_SESSION_RECORD_ID = 'owner_session_v1';

interface EncryptedBlobRecord {
  id: string;
  v: 1;
  ivBase64: string;
  ciphertextBase64: string;
  updatedAt: number;
}

function getCryptoApi(): Crypto {
  if (
    typeof globalThis === 'undefined' ||
    !globalThis.crypto ||
    !globalThis.crypto.subtle ||
    typeof globalThis.crypto.getRandomValues !== 'function'
  ) {
    throw new Error('WebCrypto API is unavailable in this environment.');
  }
  return globalThis.crypto;
}

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  getCryptoApi().getRandomValues(bytes);
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function timingSafeEqualAscii(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function encodeBase32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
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

export function decodeBase32(input: string): Uint8Array {
  const cleaned = input.trim().toUpperCase().replace(/[\s=-]+/g, '');
  if (!cleaned) {
    throw new Error('Invalid TOTP secret');
  }
  let bits = 0;
  let value = 0;
  const output: number[] = [];
  for (let i = 0; i < cleaned.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]);
    if (idx === -1) {
      throw new Error('Invalid Base32 character in TOTP secret');
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(output);
}

export async function generateTotpCodeForStep(secretBase32: string, step: number): Promise<string> {
  const cryptoApi = getCryptoApi();
  const keyBytes = decodeBase32(secretBase32);
  const counter = new Uint8Array(8);
  let remaining = Math.floor(step);
  for (let i = 7; i >= 0; i--) {
    counter[i] = remaining & 0xff;
    remaining = Math.floor(remaining / 256);
  }

  const hmacKey = await cryptoApi.subtle.importKey(
    'raw',
    toArrayBuffer(keyBytes),
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign']
  );
  const signature = new Uint8Array(
    await cryptoApi.subtle.sign('HMAC', hmacKey, toArrayBuffer(counter))
  );
  const offset = signature[signature.length - 1] & 0x0f;
  const binary =
    ((signature[offset] & 0x7f) << 24) |
    ((signature[offset + 1] & 0xff) << 16) |
    ((signature[offset + 2] & 0xff) << 8) |
    (signature[offset + 3] & 0xff);
  const otp = binary % 1_000_000;
  return String(otp).padStart(6, '0');
}

export async function verifyTotpCode(
  secretBase32: string,
  codeInput: string,
  nowMs: number,
  lastAcceptedStep: number | null
): Promise<{ valid: boolean; matchedStep: number | null; replayed: boolean }> {
  const code = codeInput.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(code)) {
    return { valid: false, matchedStep: null, replayed: false };
  }
  const currentStep = Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);
  for (const offset of [-1, 0, 1]) {
    const candidateStep = currentStep + offset;
    if (candidateStep < 0) continue;
    const expected = await generateTotpCodeForStep(secretBase32, candidateStep);
    if (timingSafeEqualAscii(code, expected)) {
      if (lastAcceptedStep !== null && candidateStep <= lastAcceptedStep) {
        return { valid: false, matchedStep: null, replayed: true };
      }
      return { valid: true, matchedStep: candidateStep, replayed: false };
    }
  }
  return { valid: false, matchedStep: null, replayed: false };
}

async function hashSecretPbkdf2(
  secret: string,
  iterations: number
): Promise<string> {
  const cryptoApi = getCryptoApi();
  const salt = randomBytes(16);
  const encoded = new TextEncoder().encode(secret);
  const baseKey = await cryptoApi.subtle.importKey(
    'raw',
    toArrayBuffer(encoded),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await cryptoApi.subtle.deriveBits(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: toArrayBuffer(salt),
      iterations,
    },
    baseKey,
    256
  );
  const hashBytes = new Uint8Array(bits);
  return `pbkdf2_sha256$${iterations}$${bytesToHex(salt)}$${bytesToHex(hashBytes)}`;
}

async function verifySecretPbkdf2(secret: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2_sha256') return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 10_000 || iterations > 2_000_000) {
    return false;
  }
  const saltBytes = hexToBytes(parts[2]);
  const expectedBytes = hexToBytes(parts[3]);
  if (!saltBytes || !expectedBytes || saltBytes.length < 8 || expectedBytes.length !== 32) {
    return false;
  }
  const cryptoApi = getCryptoApi();
  const encoded = new TextEncoder().encode(secret);
  const baseKey = await cryptoApi.subtle.importKey(
    'raw',
    toArrayBuffer(encoded),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const derivedBits = await cryptoApi.subtle.deriveBits(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: toArrayBuffer(saltBytes),
      iterations,
    },
    baseKey,
    expectedBytes.length * 8
  );
  return timingSafeEqualBytes(new Uint8Array(derivedBits), expectedBytes);
}

async function hashSha256Hex(value: string): Promise<string> {
  const cryptoApi = getCryptoApi();
  const bytes = new TextEncoder().encode(value);
  const digest = await cryptoApi.subtle.digest('SHA-256', toArrayBuffer(bytes));
  return bytesToHex(new Uint8Array(digest));
}

function generateId(prefix: string): string {
  return `${prefix}_${bytesToHex(randomBytes(12))}`;
}

function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

function isValidEmail(email: string): boolean {
  return email.length >= 5 && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function normalizeRecoveryCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function generatePlainRecoveryCodes(count = 10): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    const bytes = randomBytes(12);
    let chars = '';
    for (let j = 0; j < 12; j++) {
      chars += RECOVERY_ALPHABET[bytes[j] % RECOVERY_ALPHABET.length];
    }
    codes.push(`${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`);
  }
  return codes;
}

function buildOtpAuthUri(email: string, secretBase32: string): string {
  const label = encodeURIComponent(`OmniDrop:${email}`);
  const issuer = encodeURIComponent('OmniDrop');
  return `otpauth://totp/${label}?secret=${secretBase32}&issuer=${issuer}&algorithm=SHA1&digits=6&period=${TOTP_STEP_SECONDS}`;
}

async function defaultQrGenerator(otpauthUri: string): Promise<string> {
  return QRCode.toDataURL(otpauthUri, {
    width: 240,
    margin: 2,
    errorCorrectionLevel: 'M',
    color: {
      dark: '#000000',
      light: '#ffffff',
    },
  });
}

function defaultDeviceLabel(): string {
  if (Capacitor.isNativePlatform()) {
    return 'Android Device (Local Keystore)';
  }
  if (typeof navigator !== 'undefined' && navigator.userAgent) {
    if (/android/i.test(navigator.userAgent)) return 'Android Browser';
    if (/iphone|ipad|ipod/i.test(navigator.userAgent)) return 'iOS Browser';
    if (/mac/i.test(navigator.userAgent)) return 'macOS Browser';
    if (/win/i.test(navigator.userAgent)) return 'Windows Browser';
    return 'Web Browser';
  }
  return 'Local Device';
}

function validateVaultShape(raw: unknown): raw is LocalDevVaultV1 {
  if (!raw || typeof raw !== 'object') return false;
  const v = raw as Record<string, unknown>;
  if (v.schemaVersion !== 1) return false;
  if (typeof v.vaultId !== 'string' || !v.vaultId) return false;
  if (typeof v.createdAt !== 'number' || typeof v.updatedAt !== 'number') return false;
  if (!v.owner || typeof v.owner !== 'object') return false;
  const owner = v.owner as Record<string, unknown>;
  if (typeof owner.email !== 'string' || !isValidEmail(owner.email)) return false;
  if (typeof owner.passwordHash !== 'string' || !owner.passwordHash.startsWith('pbkdf2_sha256$')) {
    return false;
  }
  if (owner.totpSecretBase32 !== null && typeof owner.totpSecretBase32 !== 'string') return false;
  if (
    owner.pendingTotpSecretBase32 !== null &&
    typeof owner.pendingTotpSecretBase32 !== 'string'
  ) {
    return false;
  }
  if (!Array.isArray(owner.recoveryCodes)) return false;
  for (const rc of owner.recoveryCodes) {
    if (
      !rc ||
      typeof rc !== 'object' ||
      typeof (rc as LocalRecoveryCodeRecord).id !== 'string' ||
      typeof (rc as LocalRecoveryCodeRecord).hash !== 'string'
    ) {
      return false;
    }
  }
  if (!Array.isArray(v.sessions)) return false;
  if (!v.rateLimits || typeof v.rateLimits !== 'object') return false;
  const rl = v.rateLimits as Record<string, unknown>;
  if (!Array.isArray(rl.login) || !Array.isArray(rl.totp) || !Array.isArray(rl.recovery)) {
    return false;
  }
  return true;
}

// ==================== STORAGE ADAPTERS ====================

class AndroidKeystoreLocalAuthStorage implements LocalAuthStorageAdapter {
  readonly storageBackend: LocalStorageBackend = 'android_keystore';

  async readVault(): Promise<LocalVaultReadResult> {
    const res = await VideoDownloader.getLocalDevAuthVault();
    if (res.corrupted) {
      return {
        vaultJson: null,
        corrupted: true,
        error: res.error || 'Android Keystore local owner vault is corrupted.',
        storageBackend: this.storageBackend,
      };
    }
    return {
      vaultJson: res.vault ?? null,
      corrupted: false,
      storageBackend: this.storageBackend,
    };
  }

  async writeVault(vaultJson: string): Promise<void> {
    const res = await VideoDownloader.saveLocalDevAuthVault({ vault: vaultJson });
    if (!res.saved) {
      throw new Error('Failed to save encrypted local owner vault in Android Keystore.');
    }
  }

  async clearVault(): Promise<void> {
    await VideoDownloader.clearLocalDevAuthVault();
  }

  async readSessionToken(): Promise<string | null> {
    const res = await VideoDownloader.getDevSessionToken();
    return res.token ?? null;
  }

  async writeSessionToken(token: string): Promise<void> {
    const res = await VideoDownloader.saveDevSessionToken({ token });
    if (!res.saved) {
      throw new Error('Failed to save local session token in Android Keystore.');
    }
  }

  async clearSessionToken(): Promise<void> {
    await VideoDownloader.clearDevSessionToken();
  }
}

function openAuthIndexedDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(
      new Error('IndexedDB is unavailable in this browser; encrypted local storage requires IndexedDB.')
    );
  }
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_KEYS_STORE)) {
        db.createObjectStore(IDB_KEYS_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(IDB_VAULT_STORE)) {
        db.createObjectStore(IDB_VAULT_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () =>
      reject(req.error || new Error('Failed to open encrypted local auth IndexedDB store.'));
  });
}

async function idbGet<T>(db: IDBDatabase, storeName: string, key: string): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    const req = store.get(key);
    req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
    req.onerror = () => reject(req.error || new Error(`IndexedDB read failed on ${storeName}`));
  });
}

async function idbPut<T>(db: IDBDatabase, storeName: string, value: T): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    const req = store.put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error(`IndexedDB write failed on ${storeName}`));
    req.onerror = () => reject(req.error || new Error(`IndexedDB put failed on ${storeName}`));
  });
}

async function idbDelete(db: IDBDatabase, storeName: string, key: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    const req = store.delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error(`IndexedDB delete failed on ${storeName}`));
    req.onerror = () => reject(req.error || new Error(`IndexedDB delete error on ${storeName}`));
  });
}

class IndexedDbWebCryptoLocalAuthStorage implements LocalAuthStorageAdapter {
  readonly storageBackend: LocalStorageBackend = 'indexeddb_webcrypto';

  private async getKey(db: IDBDatabase, createIfMissing: boolean): Promise<CryptoKey | null> {
    const existing = await idbGet<{ id: string; key: CryptoKey }>(db, IDB_KEYS_STORE, IDB_KEY_ID);
    if (existing?.key) {
      return existing.key;
    }
    if (!createIfMissing) {
      return null;
    }
    const cryptoApi = getCryptoApi();
    const generatedKey = await cryptoApi.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false, // Non-extractable key stored securely inside IndexedDB
      ['encrypt', 'decrypt']
    );
    await idbPut(db, IDB_KEYS_STORE, { id: IDB_KEY_ID, key: generatedKey });
    return generatedKey;
  }

  private async encryptString(db: IDBDatabase, id: string, plaintext: string): Promise<void> {
    const cryptoApi = getCryptoApi();
    const key = await this.getKey(db, true);
    if (!key) throw new Error('Unable to initialize WebCrypto vault key.');
    const iv = randomBytes(12);
    const encoded = new TextEncoder().encode(plaintext);
    const cipherBuf = await cryptoApi.subtle.encrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(iv) },
      key,
      toArrayBuffer(encoded)
    );
    const record: EncryptedBlobRecord = {
      id,
      v: 1,
      ivBase64: bytesToBase64(iv),
      ciphertextBase64: bytesToBase64(new Uint8Array(cipherBuf)),
      updatedAt: Date.now(),
    };
    await idbPut(db, IDB_VAULT_STORE, record);
  }

  private async decryptRecord(
    db: IDBDatabase,
    record: EncryptedBlobRecord
  ): Promise<string> {
    const cryptoApi = getCryptoApi();
    const key = await this.getKey(db, false);
    if (!key) {
      throw new Error('Encryption key missing for stored local owner vault.');
    }
    if (
      record.v !== 1 ||
      typeof record.ivBase64 !== 'string' ||
      typeof record.ciphertextBase64 !== 'string'
    ) {
      throw new Error('Encrypted vault record format is invalid.');
    }
    const iv = base64ToBytes(record.ivBase64);
    const cipherBytes = base64ToBytes(record.ciphertextBase64);
    const plainBuf = await cryptoApi.subtle.decrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(iv) },
      key,
      toArrayBuffer(cipherBytes)
    );
    return new TextDecoder().decode(plainBuf);
  }

  async readVault(): Promise<LocalVaultReadResult> {
    const db = await openAuthIndexedDb();
    try {
      const record = await idbGet<EncryptedBlobRecord>(db, IDB_VAULT_STORE, IDB_VAULT_RECORD_ID);
      if (!record) {
        return {
          vaultJson: null,
          corrupted: false,
          storageBackend: this.storageBackend,
        };
      }
      try {
        const vaultJson = await this.decryptRecord(db, record);
        return {
          vaultJson,
          corrupted: false,
          storageBackend: this.storageBackend,
        };
      } catch (err) {
        return {
          vaultJson: null,
          corrupted: true,
          error:
            err instanceof Error
              ? err.message
              : 'Encrypted local owner vault could not be decrypted.',
          storageBackend: this.storageBackend,
        };
      }
    } finally {
      db.close();
    }
  }

  async writeVault(vaultJson: string): Promise<void> {
    const db = await openAuthIndexedDb();
    try {
      await this.encryptString(db, IDB_VAULT_RECORD_ID, vaultJson);
    } finally {
      db.close();
    }
  }

  async clearVault(): Promise<void> {
    const db = await openAuthIndexedDb();
    try {
      await idbDelete(db, IDB_VAULT_STORE, IDB_VAULT_RECORD_ID);
      await idbDelete(db, IDB_VAULT_STORE, IDB_SESSION_RECORD_ID);
      await idbDelete(db, IDB_KEYS_STORE, IDB_KEY_ID);
    } finally {
      db.close();
    }
  }

  async readSessionToken(): Promise<string | null> {
    const db = await openAuthIndexedDb();
    try {
      const record = await idbGet<EncryptedBlobRecord>(db, IDB_VAULT_STORE, IDB_SESSION_RECORD_ID);
      if (!record) return null;
      try {
        return await this.decryptRecord(db, record);
      } catch {
        return null;
      }
    } finally {
      db.close();
    }
  }

  async writeSessionToken(token: string): Promise<void> {
    const db = await openAuthIndexedDb();
    try {
      await this.encryptString(db, IDB_SESSION_RECORD_ID, token);
    } finally {
      db.close();
    }
  }

  async clearSessionToken(): Promise<void> {
    const db = await openAuthIndexedDb();
    try {
      await idbDelete(db, IDB_VAULT_STORE, IDB_SESSION_RECORD_ID);
    } finally {
      db.close();
    }
  }
}

function createDefaultStorageAdapter(): LocalAuthStorageAdapter {
  if (Capacitor.isNativePlatform()) {
    return new AndroidKeystoreLocalAuthStorage();
  }
  return new IndexedDbWebCryptoLocalAuthStorage();
}

// ==================== LOCAL AUTH SERVICE ====================

interface PendingChallenge {
  id: string;
  vaultId: string;
  purpose: 'totp_enroll' | 'totp_verify';
  expiresAt: number;
}

export function createLocalDevAuthService(deps: LocalDevAuthDeps = {}) {
  const storage = deps.storage ?? createDefaultStorageAdapter();
  const nowFn = deps.nowFn ?? (() => Date.now());
  const qrGeneratorFn = deps.qrGeneratorFn ?? defaultQrGenerator;
  const deviceLabelFn = deps.deviceLabelFn ?? defaultDeviceLabel;

  const pendingChallenges = new Map<string, PendingChallenge>();
  let activeSessionTokenInMemory: string | null = null;
  let activeSessionIdInMemory: string | null = null;

  function pruneChallenges(now: number) {
    for (const [id, ch] of pendingChallenges.entries()) {
      if (ch.expiresAt <= now) {
        pendingChallenges.delete(id);
      }
    }
  }

  function requireValidChallenge(
    challengeId: string,
    vault: LocalDevVaultV1,
    expectedPurpose?: PendingChallenge['purpose']
  ): PendingChallenge {
    const now = nowFn();
    pruneChallenges(now);
    const ch = pendingChallenges.get(challengeId);
    if (!ch || ch.expiresAt <= now || ch.vaultId !== vault.vaultId) {
      throw new Error('Verification step expired. Please sign in again.');
    }
    if (expectedPurpose && ch.purpose !== expectedPurpose) {
      throw new Error('Invalid verification step for current account state.');
    }
    return ch;
  }

  function checkAndRecordFailure(
    vault: LocalDevVaultV1,
    scope: 'login' | 'totp' | 'recovery',
    recordFailure: boolean
  ): { allowed: boolean; waitMinutes: number } {
    const now = nowFn();
    const recent = vault.rateLimits[scope].filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
    vault.rateLimits[scope] = recent;
    if (recent.length >= RATE_LIMIT_MAX_ATTEMPTS) {
      const oldest = Math.min(...recent);
      const waitMs = Math.max(1000, RATE_LIMIT_WINDOW_MS - (now - oldest));
      return { allowed: false, waitMinutes: Math.ceil(waitMs / 60000) };
    }
    if (recordFailure) {
      vault.rateLimits[scope].push(now);
    }
    return { allowed: true, waitMinutes: 0 };
  }

  function assertNotRateLimited(vault: LocalDevVaultV1, scope: 'login' | 'totp' | 'recovery') {
    const status = checkAndRecordFailure(vault, scope, false);
    if (!status.allowed) {
      throw new Error(
        `Too many failed attempts. Wait ${status.waitMinutes} minute(s) before trying again.`
      );
    }
  }

  async function loadVaultOrThrow(): Promise<LocalDevVaultV1 | null> {
    const readRes = await storage.readVault();
    if (readRes.corrupted) {
      throw new Error(
        readRes.error ||
          'Local owner security vault is corrupted or cannot be decrypted. Reset the local owner vault to recover access.'
      );
    }
    if (!readRes.vaultJson) {
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readRes.vaultJson);
    } catch {
      throw new Error(
        'Local owner security vault JSON is corrupted. Reset the local owner vault to recover access.'
      );
    }
    if (!validateVaultShape(parsed)) {
      throw new Error(
        'Local owner security vault schema is invalid or damaged. Reset the local owner vault to recover access.'
      );
    }
    return parsed;
  }

  async function loadVaultWithCorruptionStatus(): Promise<
    | { ok: true; vault: LocalDevVaultV1 | null }
    | { ok: false; error: string }
  > {
    const readRes = await storage.readVault();
    if (readRes.corrupted) {
      return {
        ok: false,
        error:
          readRes.error ||
          'Local owner security vault is corrupted or could not be decrypted.',
      };
    }
    if (!readRes.vaultJson) {
      return { ok: true, vault: null };
    }
    try {
      const parsed = JSON.parse(readRes.vaultJson);
      if (!validateVaultShape(parsed)) {
        return {
          ok: false,
          error: 'Local owner security vault schema is invalid or damaged.',
        };
      }
      return { ok: true, vault: parsed };
    } catch {
      return {
        ok: false,
        error: 'Local owner security vault data is malformed.',
      };
    }
  }

  async function saveVault(vault: LocalDevVaultV1): Promise<void> {
    vault.updatedAt = nowFn();
    await storage.writeVault(JSON.stringify(vault));
  }

  function pruneSessions(vault: LocalDevVaultV1, now: number) {
    vault.sessions = vault.sessions
      .filter((s) => !s.revokedAt && s.expiresAt > now)
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
      .slice(0, MAX_LOCAL_SESSIONS);
  }

  function toSessionSummaries(
    vault: LocalDevVaultV1,
    currentSessionId: string | null,
    now: number
  ): DevSessionSummary[] {
    return vault.sessions
      .filter((s) => !s.revokedAt && s.expiresAt > now)
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
      .map((s) => ({
        id: s.id,
        createdAt: s.createdAt,
        expiresAt: s.expiresAt,
        lastUsedAt: s.lastActiveAt,
        ipHint: 'On-Device Vault',
        userAgent: s.deviceLabel,
        isCurrent: currentSessionId !== null && s.id === currentSessionId,
      }));
  }

  function toActiveSessionMeta(
    vault: LocalDevVaultV1,
    sess: LocalSessionRecord
  ): LocalActiveSessionMeta {
    return {
      id: sess.id,
      email: vault.owner.email,
      expiresAt: sess.expiresAt,
      remainingRecoveryCodes: vault.owner.recoveryCodes.filter((c) => c.usedAt === null).length,
      storageBackend: storage.storageBackend,
      enrolledAt: vault.owner.totpEnrolledAt,
    };
  }

  async function issueLocalSession(vault: LocalDevVaultV1): Promise<{
    session: LocalActiveSessionMeta;
    sessions: DevSessionSummary[];
  }> {
    const now = nowFn();
    pruneSessions(vault, now);
    const rawToken = `odloc_${bytesToHex(randomBytes(32))}`;
    const tokenHash = await hashSha256Hex(rawToken);
    const newSession: LocalSessionRecord = {
      id: generateId('sess'),
      tokenHash,
      deviceLabel: deviceLabelFn(),
      createdAt: now,
      lastActiveAt: now,
      expiresAt: now + SESSION_TTL_MS,
      revokedAt: null,
    };
    vault.sessions.unshift(newSession);
    pruneSessions(vault, now);

    await saveVault(vault);
    await storage.writeSessionToken(rawToken);
    activeSessionTokenInMemory = rawToken;
    activeSessionIdInMemory = newSession.id;

    return {
      session: toActiveSessionMeta(vault, newSession),
      sessions: toSessionSummaries(vault, newSession.id, now),
    };
  }

  async function resolveCurrentSession(vault: LocalDevVaultV1): Promise<LocalSessionRecord | null> {
    const now = nowFn();
    const token = activeSessionTokenInMemory || (await storage.readSessionToken());
    if (!token) {
      return null;
    }
    const tokenHash = await hashSha256Hex(token);
    const matched = vault.sessions.find(
      (s) => !s.revokedAt && s.expiresAt > now && timingSafeEqualAscii(s.tokenHash, tokenHash)
    );
    if (!matched) {
      activeSessionTokenInMemory = null;
      activeSessionIdInMemory = null;
      await storage.clearSessionToken().catch(() => {});
      return null;
    }
    activeSessionTokenInMemory = token;
    activeSessionIdInMemory = matched.id;
    return matched;
  }

  function createChallenge(vault: LocalDevVaultV1, purpose: PendingChallenge['purpose']): string {
    const now = nowFn();
    pruneChallenges(now);
    const id = generateId('chal');
    pendingChallenges.set(id, {
      id,
      vaultId: vault.vaultId,
      purpose,
      expiresAt: now + CHALLENGE_TTL_MS,
    });
    return id;
  }

  async function initialize(): Promise<LocalAuthInitResult> {
    const loaded = await loadVaultWithCorruptionStatus();
    if (!loaded.ok) {
      return {
        status: 'corrupted',
        error: loaded.error,
        storageBackend: storage.storageBackend,
      };
    }
    const vault = loaded.vault;
    if (!vault) {
      return {
        status: 'needs_setup',
        storageBackend: storage.storageBackend,
      };
    }

    const activeSess = await resolveCurrentSession(vault);
    if (activeSess) {
      const now = nowFn();
      activeSess.lastActiveAt = now;
      await saveVault(vault);
      return {
        status: 'authenticated',
        session: toActiveSessionMeta(vault, activeSess),
        sessions: toSessionSummaries(vault, activeSess.id, now),
        storageBackend: storage.storageBackend,
      };
    }

    return {
      status: 'locked',
      needsTotpEnrollment: !vault.owner.totpSecretBase32,
      ownerEmailHint: vault.owner.email,
      storageBackend: storage.storageBackend,
    };
  }

  async function createOwnerAccount(input: {
    email: string;
    password: string;
    confirmPassword: string;
  }): Promise<LocalAuthChallengeResult> {
    const existingCheck = await loadVaultWithCorruptionStatus();
    if (!existingCheck.ok) {
      throw new Error(existingCheck.error);
    }
    if (existingCheck.vault !== null) {
      throw new Error('A local owner account already exists on this device. Please sign in.');
    }

    const email = normalizeEmail(input.email);
    if (!isValidEmail(email)) {
      throw new Error('Please enter a valid owner email address.');
    }
    if (!input.password || input.password.length < 10) {
      throw new Error('Password must be at least 10 characters.');
    }
    if (input.password.length > 256) {
      throw new Error('Password is too long.');
    }
    if (input.password !== input.confirmPassword) {
      throw new Error('Passwords do not match.');
    }

    const now = nowFn();
    const passwordHash = await hashSecretPbkdf2(input.password, PASSWORD_PBKDF2_ITERATIONS);
    const pendingTotpSecret = encodeBase32(randomBytes(20));

    const vault: LocalDevVaultV1 = {
      schemaVersion: 1,
      vaultId: generateId('vault'),
      deviceLabel: deviceLabelFn(),
      createdAt: now,
      updatedAt: now,
      owner: {
        email,
        passwordHash,
        totpSecretBase32: null,
        pendingTotpSecretBase32: pendingTotpSecret,
        totpEnrolledAt: null,
        lastAcceptedTotpStep: null,
        recoveryCodes: [],
      },
      sessions: [],
      rateLimits: {
        login: [],
        totp: [],
        recovery: [],
      },
    };

    await saveVault(vault);
    const challengeId = createChallenge(vault, 'totp_enroll');
    const otpauthUri = buildOtpAuthUri(email, pendingTotpSecret);
    const qrCodeDataUrl = await qrGeneratorFn(otpauthUri);

    return {
      challengeId,
      nextStep: 'totp_enroll',
      qrCodeDataUrl,
      manualEntryKey: pendingTotpSecret,
    };
  }

  async function verifyPasswordStep(input: {
    email: string;
    password: string;
  }): Promise<LocalAuthChallengeResult> {
    const vault = await loadVaultOrThrow();
    if (!vault) {
      throw new Error('No local owner account exists yet. Create one first.');
    }
    assertNotRateLimited(vault, 'login');

    const normalizedEmail = normalizeEmail(input.email);
    const emailMatches = timingSafeEqualAscii(normalizedEmail, vault.owner.email);
    const passMatches =
      emailMatches && (await verifySecretPbkdf2(input.password, vault.owner.passwordHash));

    if (!emailMatches || !passMatches) {
      checkAndRecordFailure(vault, 'login', true);
      await saveVault(vault);
      throw new Error('Invalid owner email or password.');
    }

    vault.rateLimits.login = [];

    if (!vault.owner.totpSecretBase32) {
      const secret = vault.owner.pendingTotpSecretBase32 || encodeBase32(randomBytes(20));
      vault.owner.pendingTotpSecretBase32 = secret;
      await saveVault(vault);
      const challengeId = createChallenge(vault, 'totp_enroll');
      const qrCodeDataUrl = await qrGeneratorFn(buildOtpAuthUri(vault.owner.email, secret));
      return {
        challengeId,
        nextStep: 'totp_enroll',
        qrCodeDataUrl,
        manualEntryKey: secret,
      };
    }

    await saveVault(vault);
    const challengeId = createChallenge(vault, 'totp_verify');
    return {
      challengeId,
      nextStep: 'totp_verify',
    };
  }

  async function completeTotpEnrollment(input: {
    challengeId: string;
    code: string;
  }): Promise<LocalAuthSuccessResult> {
    const vault = await loadVaultOrThrow();
    if (!vault) {
      throw new Error('No local owner account found.');
    }
    assertNotRateLimited(vault, 'totp');
    requireValidChallenge(input.challengeId, vault, 'totp_enroll');

    const secret = vault.owner.pendingTotpSecretBase32;
    if (!secret) {
      throw new Error('Authenticator setup was not initialized. Please sign in again.');
    }

    const now = nowFn();
    const check = await verifyTotpCode(secret, input.code, now, vault.owner.lastAcceptedTotpStep);
    if (!check.valid || check.matchedStep === null) {
      checkAndRecordFailure(vault, 'totp', true);
      await saveVault(vault);
      throw new Error(
        check.replayed
          ? 'This 6-digit code was already used. Wait for the next code.'
          : 'Invalid 6-digit authenticator code.'
      );
    }

    const plainRecoveryCodes = generatePlainRecoveryCodes(10);
    const hashedRecoveryRecords: LocalRecoveryCodeRecord[] = [];
    for (const rc of plainRecoveryCodes) {
      const normalized = normalizeRecoveryCode(rc);
      hashedRecoveryRecords.push({
        id: generateId('rc'),
        hash: await hashSecretPbkdf2(normalized, RECOVERY_PBKDF2_ITERATIONS),
        usedAt: null,
      });
    }

    vault.owner.totpSecretBase32 = secret;
    vault.owner.pendingTotpSecretBase32 = null;
    vault.owner.totpEnrolledAt = now;
    vault.owner.lastAcceptedTotpStep = check.matchedStep;
    vault.owner.recoveryCodes = hashedRecoveryRecords;
    vault.rateLimits.totp = [];
    pendingChallenges.delete(input.challengeId);

    const issued = await issueLocalSession(vault);
    return {
      ...issued,
      recoveryCodes: plainRecoveryCodes,
    };
  }

  async function verifyTotpStep(input: {
    challengeId: string;
    code: string;
  }): Promise<LocalAuthSuccessResult> {
    const vault = await loadVaultOrThrow();
    if (!vault || !vault.owner.totpSecretBase32) {
      throw new Error('Authenticator 2FA is not enrolled for this owner account.');
    }
    assertNotRateLimited(vault, 'totp');
    requireValidChallenge(input.challengeId, vault, 'totp_verify');

    const now = nowFn();
    const check = await verifyTotpCode(
      vault.owner.totpSecretBase32,
      input.code,
      now,
      vault.owner.lastAcceptedTotpStep
    );
    if (!check.valid || check.matchedStep === null) {
      checkAndRecordFailure(vault, 'totp', true);
      await saveVault(vault);
      throw new Error(
        check.replayed
          ? 'This 6-digit code has already been used. Wait for the next 30s code.'
          : 'Invalid 6-digit authenticator code.'
      );
    }

    vault.owner.lastAcceptedTotpStep = check.matchedStep;
    vault.rateLimits.totp = [];
    pendingChallenges.delete(input.challengeId);

    return issueLocalSession(vault);
  }

  async function verifyRecoveryStep(input: {
    challengeId: string;
    recoveryCode: string;
  }): Promise<LocalAuthSuccessResult> {
    const vault = await loadVaultOrThrow();
    if (!vault || !vault.owner.totpSecretBase32) {
      throw new Error('Local owner account does not have recovery codes configured.');
    }
    assertNotRateLimited(vault, 'recovery');
    requireValidChallenge(input.challengeId, vault, 'totp_verify');

    const normalized = normalizeRecoveryCode(input.recoveryCode);
    if (normalized.length < 8) {
      checkAndRecordFailure(vault, 'recovery', true);
      await saveVault(vault);
      throw new Error('Invalid recovery code format.');
    }

    let matchedRecord: LocalRecoveryCodeRecord | null = null;
    for (const rec of vault.owner.recoveryCodes) {
      if (rec.usedAt !== null) continue;
      if (await verifySecretPbkdf2(normalized, rec.hash)) {
        matchedRecord = rec;
        break;
      }
    }

    if (!matchedRecord) {
      checkAndRecordFailure(vault, 'recovery', true);
      await saveVault(vault);
      throw new Error('Recovery code is invalid or has already been used.');
    }

    matchedRecord.usedAt = nowFn();
    vault.rateLimits.recovery = [];
    pendingChallenges.delete(input.challengeId);

    return issueLocalSession(vault);
  }

  async function getAuthenticatedSnapshot(): Promise<{
    session: LocalActiveSessionMeta;
    sessions: DevSessionSummary[];
  }> {
    const vault = await loadVaultOrThrow();
    if (!vault) {
      throw new Error('Local owner session expired or unavailable.');
    }
    const sess = await resolveCurrentSession(vault);
    if (!sess) {
      throw new Error('Local owner session expired or revoked.');
    }
    return {
      session: toActiveSessionMeta(vault, sess),
      sessions: toSessionSummaries(vault, sess.id, nowFn()),
    };
  }

  async function signOut(): Promise<void> {
    try {
      const vault = await loadVaultOrThrow();
      if (vault) {
        const sess = await resolveCurrentSession(vault);
        if (sess) {
          sess.revokedAt = nowFn();
          await saveVault(vault);
        }
      }
    } finally {
      activeSessionTokenInMemory = null;
      activeSessionIdInMemory = null;
      pendingChallenges.clear();
      await storage.clearSessionToken().catch(() => {});
    }
  }

  async function revokeSession(sessionId: string): Promise<{
    revokedCurrent: boolean;
    sessions: DevSessionSummary[];
  }> {
    const vault = await loadVaultOrThrow();
    if (!vault) throw new Error('Local owner vault missing.');
    const current = await resolveCurrentSession(vault);
    if (!current) throw new Error('Session expired.');

    const now = nowFn();
    const target = vault.sessions.find((s) => s.id === sessionId);
    let revokedCurrent = false;
    if (target) {
      target.revokedAt = now;
      if (target.id === current.id) {
        revokedCurrent = true;
      }
    }
    pruneSessions(vault, now);
    await saveVault(vault);
    if (revokedCurrent) {
      activeSessionTokenInMemory = null;
      activeSessionIdInMemory = null;
      await storage.clearSessionToken().catch(() => {});
    }
    return {
      revokedCurrent,
      sessions: toSessionSummaries(vault, revokedCurrent ? null : current.id, now),
    };
  }

  async function revokeOtherSessions(): Promise<{
    revokedCount: number;
    sessions: DevSessionSummary[];
  }> {
    const vault = await loadVaultOrThrow();
    if (!vault) throw new Error('Local owner vault missing.');
    const current = await resolveCurrentSession(vault);
    if (!current) throw new Error('Session expired.');

    const now = nowFn();
    let revokedCount = 0;
    for (const s of vault.sessions) {
      if (s.id !== current.id && !s.revokedAt && s.expiresAt > now) {
        s.revokedAt = now;
        revokedCount += 1;
      }
    }
    pruneSessions(vault, now);
    await saveVault(vault);
    return {
      revokedCount,
      sessions: toSessionSummaries(vault, current.id, now),
    };
  }

  async function regenerateRecoveryCodes(totpCode: string): Promise<{
    recoveryCodes: string[];
    session: LocalActiveSessionMeta;
    sessions: DevSessionSummary[];
  }> {
    const vault = await loadVaultOrThrow();
    if (!vault || !vault.owner.totpSecretBase32) {
      throw new Error('Authenticator 2FA must be configured first.');
    }
    const current = await resolveCurrentSession(vault);
    if (!current) {
      throw new Error('Local session expired. Sign in again.');
    }
    assertNotRateLimited(vault, 'totp');

    const now = nowFn();
    const check = await verifyTotpCode(
      vault.owner.totpSecretBase32,
      totpCode,
      now,
      vault.owner.lastAcceptedTotpStep
    );
    if (!check.valid || check.matchedStep === null) {
      checkAndRecordFailure(vault, 'totp', true);
      await saveVault(vault);
      throw new Error(
        check.replayed
          ? 'This 6-digit code was already used. Wait for the next code.'
          : 'Invalid 6-digit authenticator code.'
      );
    }

    const plainRecoveryCodes = generatePlainRecoveryCodes(10);
    const hashedRecords: LocalRecoveryCodeRecord[] = [];
    for (const rc of plainRecoveryCodes) {
      hashedRecords.push({
        id: generateId('rc'),
        hash: await hashSecretPbkdf2(normalizeRecoveryCode(rc), RECOVERY_PBKDF2_ITERATIONS),
        usedAt: null,
      });
    }

    vault.owner.lastAcceptedTotpStep = check.matchedStep;
    vault.owner.recoveryCodes = hashedRecords;
    vault.rateLimits.totp = [];
    await saveVault(vault);

    return {
      recoveryCodes: plainRecoveryCodes,
      session: toActiveSessionMeta(vault, current),
      sessions: toSessionSummaries(vault, current.id, now),
    };
  }

  async function resetCorruptedVault(): Promise<void> {
    activeSessionTokenInMemory = null;
    activeSessionIdInMemory = null;
    pendingChallenges.clear();
    await storage.clearSessionToken().catch(() => {});
    await storage.clearVault();
  }

  function getActiveSessionId(): string | null {
    return activeSessionIdInMemory;
  }

  return {
    storageBackend: storage.storageBackend,
    initialize,
    createOwnerAccount,
    verifyPasswordStep,
    completeTotpEnrollment,
    verifyTotpStep,
    verifyRecoveryStep,
    getAuthenticatedSnapshot,
    signOut,
    revokeSession,
    revokeOtherSessions,
    regenerateRecoveryCodes,
    resetCorruptedVault,
    getActiveSessionId,
  };
}

export const localDevAuth = createLocalDevAuthService();
