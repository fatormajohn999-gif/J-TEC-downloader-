import crypto from 'node:crypto';
import net from 'node:net';

export interface DerivedGatewayKeyInfo {
  key: Buffer;
  source: 'GATEWAY_CONFIG_KEY' | 'DEV_TOTP_ENCRYPTION_KEY' | 'DEV_SESSION_SECRET' | 'ephemeral';
}

export interface DeriveGatewayKeyOptions {
  requireConfigKeyInProduction?: boolean;
}

export function deriveGatewayKey(
  env: NodeJS.ProcessEnv = process.env,
  options: DeriveGatewayKeyOptions = {}
): DerivedGatewayKeyInfo {
  const gwRaw = (env.GATEWAY_CONFIG_KEY || '').trim();
  if (gwRaw) {
    if (/^[0-9a-fA-F]{64}$/.test(gwRaw)) {
      return { key: Buffer.from(gwRaw, 'hex'), source: 'GATEWAY_CONFIG_KEY' };
    }
    return {
      key: crypto.createHash('sha256').update(`omnidrop-gw-cfg:${gwRaw}`, 'utf8').digest(),
      source: 'GATEWAY_CONFIG_KEY',
    };
  }

  if (options.requireConfigKeyInProduction && env.NODE_ENV === 'production') {
    throw new Error(
      'GATEWAY_CONFIG_KEY is required in production so worker API keys remain decryptable across restarts and shared Gateway A/B instances.'
    );
  }

  const totpRaw = (env.DEV_TOTP_ENCRYPTION_KEY || '').trim();
  if (totpRaw) {
    return {
      key: crypto.createHmac('sha256', totpRaw).update('omnidrop-gateway-worker-key-v1').digest(),
      source: 'DEV_TOTP_ENCRYPTION_KEY',
    };
  }

  const sessionRaw = (env.DEV_SESSION_SECRET || '').trim();
  if (sessionRaw) {
    return {
      key: crypto.createHmac('sha256', sessionRaw).update('omnidrop-gateway-worker-key-v1').digest(),
      source: 'DEV_SESSION_SECRET',
    };
  }

  return {
    key: crypto.randomBytes(32),
    source: 'ephemeral',
  };
}

export function encryptGatewaySecret(plaintext: string, key: Buffer): string {
  const clean = plaintext.trim();
  if (!clean) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptGatewaySecret(payload: string, key: Buffer): string {
  if (!payload || !payload.startsWith('v1:')) return '';
  const parts = payload.split(':');
  if (parts.length !== 4) return '';
  try {
    const iv = Buffer.from(parts[1], 'base64');
    const tag = Buffer.from(parts[2], 'base64');
    const cipherBytes = Buffer.from(parts[3], 'base64');
    if (iv.length !== 12 || tag.length !== 16) return '';
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(cipherBytes), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    return '';
  }
}

export function encryptGatewayBundle(payload: unknown, key: Buffer): string {
  const serialized = JSON.stringify(payload);
  return encryptGatewaySecret(serialized, key);
}

export function decryptGatewayBundle<T = unknown>(bundle: string, key: Buffer): T | null {
  const plain = decryptGatewaySecret(bundle, key);
  if (!plain) return null;
  try {
    return JSON.parse(plain) as T;
  } catch {
    return null;
  }
}

export function maskApiKeyHint(plaintext: string): string {
  const clean = plaintext.trim();
  if (!clean) return '';
  if (clean.length <= 4) return '••••';
  return `••••${clean.slice(-4)}`;
}

export function timingSafeMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function isPrivateOrLoopbackIPv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  return false;
}

function isPrivateOrLoopbackIPv6(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized === '::1' || normalized === '::') return true;
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // unique local
  if (normalized.startsWith('fe80:')) return true; // link-local
  if (normalized.startsWith('::ffff:')) {
    const v4 = normalized.slice(7);
    if (net.isIPv4(v4)) return isPrivateOrLoopbackIPv4(v4);
  }
  return false;
}

export interface ValidateWorkerUrlOptions {
  allowPrivateWorkers?: boolean;
}

export function normalizeAndValidateWorkerUrl(
  rawUrl: string,
  options: ValidateWorkerUrlOptions = {}
): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';

  const withScheme =
    trimmed.startsWith('http://') || trimmed.startsWith('https://')
      ? trimmed
      : `https://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error('Invalid worker URL format');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Worker URL must use http:// or https://');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Worker URL must not contain embedded credentials');
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) {
    throw new Error('Worker URL hostname is required');
  }

  // Always block cloud metadata endpoints
  if (
    host === '169.254.169.254' ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog'
  ) {
    throw new Error('Worker URL cannot target cloud metadata endpoints');
  }

  if (!options.allowPrivateWorkers) {
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
      throw new Error('Worker URL cannot target localhost or local addresses');
    }
    const ipVersion = net.isIP(host);
    if (ipVersion === 4 && isPrivateOrLoopbackIPv4(host)) {
      throw new Error('Worker URL cannot target private or loopback IPv4 ranges');
    }
    if (ipVersion === 6 && isPrivateOrLoopbackIPv6(host)) {
      throw new Error('Worker URL cannot target private or loopback IPv6 ranges');
    }
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}
