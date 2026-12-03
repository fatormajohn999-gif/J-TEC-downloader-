// server.ts
import "dotenv/config";
import express2 from "express";
import http from "http";
import cors from "cors";
import path2 from "path";
import { fileURLToPath } from "url";
import { spawn } from "child_process";
import fs2 from "fs";
import os from "os";

// server/devAuth.ts
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import QRCode from "qrcode";
var ALLOWED_OWNER_EMAIL = "fatormajohn999@gmail.com";
var SESSION_TTL_MS = 72 * 60 * 60 * 1e3;
var PENDING_AUTH_TTL_MS = 5 * 60 * 1e3;
var DEV_SESSION_COOKIE_NAME = "omnidrop_dev_session";
var TOTP_PERIOD_SECONDS = 30;
var TOTP_DIGITS = 6;
var TOTP_WINDOW = 1;
var RECOVERY_CODE_COUNT = 8;
var BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
var RECOVERY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
var EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function normalizeEmail(raw) {
  return raw.trim().toLowerCase();
}
function verifyPasswordScrypt(password, storedHash) {
  const parts = storedHash.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, saltHex, hashHex] = parts;
  if (!/^[0-9a-f]{32,128}$/i.test(saltHex) || !/^[0-9a-f]{128}$/i.test(hashHex)) {
    return false;
  }
  const salt = Buffer.from(saltHex, "hex");
  const expected = Buffer.from(hashHex, "hex");
  const candidate = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}
function parseEncryptionKey(rawKey) {
  const trimmed = rawKey.trim();
  if (!trimmed) return null;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    const buf = Buffer.from(trimmed, "hex");
    return buf.length === 32 ? buf : null;
  }
  try {
    const buf = Buffer.from(trimmed, "base64");
    return buf.length === 32 ? buf : null;
  } catch {
    return null;
  }
}
function encryptTotpSecret(secretBase32, key) {
  if (key.length !== 32) {
    throw new Error("DEV_TOTP_ENCRYPTION_KEY must be 32 bytes.");
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(secretBase32, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v1:${iv.toString("hex")}:${authTag.toString("hex")}:${ciphertext.toString("hex")}`;
}
function decryptTotpSecret(payload, key) {
  if (key.length !== 32) {
    throw new Error("DEV_TOTP_ENCRYPTION_KEY must be 32 bytes.");
  }
  const parts = payload.trim().split(":");
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new Error("Invalid encrypted TOTP payload format.");
  }
  const [, ivHex, tagHex, cipherHex] = parts;
  const iv = Buffer.from(ivHex, "hex");
  const authTag = Buffer.from(tagHex, "hex");
  const ciphertext = Buffer.from(cipherHex, "hex");
  if (iv.length !== 12 || authTag.length !== 16 || ciphertext.length === 0) {
    throw new Error("Invalid encrypted TOTP payload parameters.");
  }
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  return plaintext;
}
function generateBase32Secret(byteLength = 20) {
  const bytes = crypto.randomBytes(byteLength);
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of bytes) {
    value = value << 8 | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[value >>> bits - 5 & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[value << 5 - bits & 31];
  }
  return output;
}
function decodeBase32(input) {
  const clean = input.toUpperCase().replace(/[\s=-]+/g, "");
  if (!clean) throw new Error("Empty Base32 secret");
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) {
      throw new Error("Invalid Base32 character");
    }
    value = value << 5 | idx;
    bits += 5;
    if (bits >= 8) {
      out.push(value >>> bits - 8 & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}
function generateTotpCodeForStep(secretBase32, step) {
  const key = decodeBase32(secretBase32);
  const counterBuf = Buffer.alloc(8);
  const high = Math.floor(step / 4294967296);
  const low = step >>> 0;
  counterBuf.writeUInt32BE(high, 0);
  counterBuf.writeUInt32BE(low, 4);
  const hmac = crypto.createHmac("sha1", key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 15;
  const binary = (hmac[offset] & 127) << 24 | (hmac[offset + 1] & 255) << 16 | (hmac[offset + 2] & 255) << 8 | hmac[offset + 3] & 255;
  const otp = binary % Math.pow(10, TOTP_DIGITS);
  return otp.toString().padStart(TOTP_DIGITS, "0");
}
function verifyTotpCode(secretBase32, codeInput, nowMs, lastAcceptedStep = -1) {
  const cleanCode = codeInput.replace(/\s+/g, "");
  if (!/^\d{6}$/.test(cleanCode)) {
    return { valid: false, matchedStep: -1, replayed: false };
  }
  const currentStep = Math.floor(nowMs / 1e3 / TOTP_PERIOD_SECONDS);
  const inputBuf = Buffer.from(cleanCode, "utf8");
  let matchedStep = -1;
  for (let offset = -TOTP_WINDOW; offset <= TOTP_WINDOW; offset++) {
    const step = currentStep + offset;
    if (step < 0) continue;
    const expected = generateTotpCodeForStep(secretBase32, step);
    const expectedBuf = Buffer.from(expected, "utf8");
    if (inputBuf.length === expectedBuf.length && crypto.timingSafeEqual(inputBuf, expectedBuf)) {
      matchedStep = step;
      break;
    }
  }
  if (matchedStep === -1) {
    return { valid: false, matchedStep: -1, replayed: false };
  }
  if (matchedStep <= lastAcceptedStep) {
    return { valid: false, matchedStep, replayed: true };
  }
  return { valid: true, matchedStep, replayed: false };
}
function generateRandomRecoveryCodeString() {
  const bytes = crypto.randomBytes(12);
  let raw = "";
  for (let i = 0; i < 12; i++) {
    raw += RECOVERY_ALPHABET[bytes[i] % RECOVERY_ALPHABET.length];
  }
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}
function normalizeRecoveryCodeInput(raw) {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
}
function hashRecoveryCode(normalizedCode) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(normalizedCode, Buffer.from(salt, "hex"), 32, {
    N: 16384,
    r: 8,
    p: 1
  });
  return {
    id: crypto.randomUUID(),
    salt,
    hash: derived.toString("hex"),
    usedAt: null
  };
}
function verifyRecoveryCodeAgainstRecord(normalizedInput, record) {
  if (record.usedAt !== null) return false;
  const candidate = crypto.scryptSync(normalizedInput, Buffer.from(record.salt, "hex"), 32, {
    N: 16384,
    r: 8,
    p: 1
  });
  const expected = Buffer.from(record.hash, "hex");
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}
function validateDevAuthConfig(env = process.env, explicitStateDir) {
  const errors = [];
  const rawEmail = (env.DEV_OWNER_EMAIL || "").trim();
  const normalizedEmail = normalizeEmail(rawEmail);
  let validEmail = null;
  if (!rawEmail) {
    errors.push("DEV_OWNER_EMAIL is missing.");
  } else if (!EMAIL_REGEX.test(normalizedEmail)) {
    errors.push("DEV_OWNER_EMAIL is not a valid email address.");
  } else if (normalizedEmail !== ALLOWED_OWNER_EMAIL) {
    errors.push(`DEV_OWNER_EMAIL must be ${ALLOWED_OWNER_EMAIL}.`);
  } else {
    validEmail = normalizedEmail;
  }
  const rawPasswordHash = (env.DEV_OWNER_PASSWORD_HASH || "").trim();
  let validPasswordHash = null;
  if (!rawPasswordHash) {
    errors.push("DEV_OWNER_PASSWORD_HASH is missing.");
  } else {
    const parts = rawPasswordHash.split("$");
    if (parts.length !== 3 || parts[0] !== "scrypt" || !/^[0-9a-f]{32,128}$/i.test(parts[1]) || !/^[0-9a-f]{128}$/i.test(parts[2])) {
      errors.push("DEV_OWNER_PASSWORD_HASH must be in scrypt$<saltHex>$<hashHex> format.");
    } else {
      validPasswordHash = rawPasswordHash;
    }
  }
  const rawEncKey = (env.DEV_TOTP_ENCRYPTION_KEY || "").trim();
  let validEncKey = null;
  if (!rawEncKey) {
    errors.push("DEV_TOTP_ENCRYPTION_KEY is missing.");
  } else {
    validEncKey = parseEncryptionKey(rawEncKey);
    if (!validEncKey) {
      errors.push("DEV_TOTP_ENCRYPTION_KEY must decode to exactly 32 bytes (64 hex chars or 44-char base64).");
    }
  }
  const rawSessionSecret = (env.DEV_SESSION_SECRET || "").trim();
  let validSessionSecret = null;
  if (!rawSessionSecret) {
    errors.push("DEV_SESSION_SECRET is missing.");
  } else if (Buffer.byteLength(rawSessionSecret, "utf8") < 32) {
    errors.push("DEV_SESSION_SECRET must be at least 32 bytes long.");
  } else {
    validSessionSecret = rawSessionSecret;
  }
  const rawEnvTotp = (env.DEV_TOTP_SECRET_ENCRYPTED || "").trim();
  let validEnvTotp = null;
  if (rawEnvTotp) {
    if (!validEncKey) {
      errors.push("DEV_TOTP_SECRET_ENCRYPTED cannot be verified without a valid DEV_TOTP_ENCRYPTION_KEY.");
    } else {
      try {
        const plain = decryptTotpSecret(rawEnvTotp, validEncKey);
        decodeBase32(plain);
        if (plain.length < 16) {
          errors.push("DEV_TOTP_SECRET_ENCRYPTED decoded to an invalid short secret.");
        } else {
          validEnvTotp = rawEnvTotp;
        }
      } catch {
        errors.push("DEV_TOTP_SECRET_ENCRYPTED failed AES-256-GCM decryption or Base32 validation.");
      }
    }
  }
  const rawStateDir = (explicitStateDir || env.DEV_AUTH_STATE_DIR || env.DEV_STATE_DIR || "").trim();
  const hasCustomStateDir = Boolean(rawStateDir);
  const stateDir = rawStateDir ? path.resolve(rawStateDir) : path.resolve(process.cwd(), ".omnidrop-dev-state");
  return {
    ready: errors.length === 0,
    errors,
    ownerEmail: validEmail,
    passwordHash: validPasswordHash,
    totpEncryptionKey: validEncKey,
    envTotpEncrypted: validEnvTotp,
    sessionSecret: validSessionSecret,
    stateDir,
    hasCustomStateDir
  };
}
function emptyState() {
  return {
    totpSecretEncrypted: null,
    enrolledAt: null,
    lastAcceptedTotpStep: -1,
    recoveryCodes: [],
    revokedBeforeAt: 0,
    sessions: []
  };
}
function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}
function createDevAuthController(options = {}) {
  const env = options.env || process.env;
  const nowFn = options.nowFn || (() => Date.now());
  const validation = validateDevAuthConfig(env, options.stateDir);
  const stateFilePath = path.join(validation.stateDir, "dev-auth-state.json");
  const pendingChallenges = /* @__PURE__ */ new Map();
  const rateLimits = /* @__PURE__ */ new Map();
  function loadState() {
    let loaded = emptyState();
    try {
      if (fs.existsSync(stateFilePath)) {
        const raw = fs.readFileSync(stateFilePath, "utf8");
        const parsed = JSON.parse(raw);
        loaded = {
          totpSecretEncrypted: typeof parsed.totpSecretEncrypted === "string" ? parsed.totpSecretEncrypted : null,
          enrolledAt: typeof parsed.enrolledAt === "number" ? parsed.enrolledAt : null,
          lastAcceptedTotpStep: typeof parsed.lastAcceptedTotpStep === "number" ? parsed.lastAcceptedTotpStep : -1,
          recoveryCodes: Array.isArray(parsed.recoveryCodes) ? parsed.recoveryCodes : [],
          revokedBeforeAt: typeof parsed.revokedBeforeAt === "number" ? parsed.revokedBeforeAt : 0,
          sessions: Array.isArray(parsed.sessions) ? parsed.sessions : []
        };
      }
    } catch {
      loaded = emptyState();
    }
    if (validation.envTotpEncrypted && !loaded.totpSecretEncrypted) {
      loaded.totpSecretEncrypted = validation.envTotpEncrypted;
      if (!loaded.enrolledAt) {
        loaded.enrolledAt = 1;
      }
    }
    return loaded;
  }
  let stateCache = loadState();
  function saveState(next) {
    const pruneCutoff = nowFn() - 7 * 24 * 60 * 60 * 1e3;
    next.sessions = next.sessions.filter((s) => s.expiresAt > pruneCutoff).slice(-50);
    stateCache = next;
    try {
      fs.mkdirSync(validation.stateDir, { recursive: true, mode: 448 });
      const tmpFile = `${stateFilePath}.${crypto.randomBytes(6).toString("hex")}.tmp`;
      fs.writeFileSync(tmpFile, JSON.stringify(next, null, 2), { mode: 384 });
      fs.renameSync(tmpFile, stateFilePath);
    } catch (err) {
      if (process.env.NODE_ENV !== "test") {
        console.warn("[OmniDrop DevAuth] Unable to persist auth state to disk:", err.message);
      }
    }
  }
  function isEnrolled() {
    return Boolean(stateCache.totpSecretEncrypted || validation.envTotpEncrypted);
  }
  function getActiveEncryptedTotp() {
    return stateCache.totpSecretEncrypted || validation.envTotpEncrypted || null;
  }
  function getPersistenceMode() {
    if (validation.hasCustomStateDir) return "persistent_disk";
    if (validation.envTotpEncrypted) return "env_totp_hybrid";
    return "ephemeral";
  }
  function signToken(payloadObj) {
    if (!validation.sessionSecret) {
      throw new Error("DEV_SESSION_SECRET is not configured.");
    }
    const payload = Buffer.from(JSON.stringify(payloadObj), "utf8").toString("base64url");
    const sig = crypto.createHmac("sha256", validation.sessionSecret).update(payload).digest("base64url");
    return `${payload}.${sig}`;
  }
  function verifySignedToken(rawToken) {
    if (!validation.sessionSecret || !rawToken) return null;
    const dot = rawToken.indexOf(".");
    if (dot <= 0) return null;
    const payload = rawToken.slice(0, dot);
    const sig = rawToken.slice(dot + 1);
    if (!payload || !sig) return null;
    const expectedSig = crypto.createHmac("sha256", validation.sessionSecret).update(payload).digest("base64url");
    const sigBuf = Buffer.from(sig, "utf8");
    const expBuf = Buffer.from(expectedSig, "utf8");
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }
    try {
      return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    } catch {
      return null;
    }
  }
  function getClientKey(req, bucketName) {
    const ip = (req.ip || req.socket.remoteAddress || "unknown").replace(/^::ffff:/, "");
    return `${bucketName}:${ip}`;
  }
  function checkRateLimit(key) {
    const now = nowFn();
    const bucket = rateLimits.get(key);
    if (!bucket) return { allowed: true, retryAfterSeconds: 0 };
    if (bucket.lockedUntil > now) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((bucket.lockedUntil - now) / 1e3))
      };
    }
    if (now - bucket.firstFailureAt > 15 * 60 * 1e3) {
      rateLimits.delete(key);
      return { allowed: true, retryAfterSeconds: 0 };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }
  function recordAuthFailure(key, maxFailures = 5) {
    const now = nowFn();
    const existing = rateLimits.get(key);
    if (!existing || now - existing.firstFailureAt > 15 * 60 * 1e3) {
      rateLimits.set(key, { failures: 1, firstFailureAt: now, lockedUntil: 0 });
      return;
    }
    existing.failures += 1;
    if (existing.failures >= maxFailures) {
      const exponent = Math.min(4, existing.failures - maxFailures);
      const lockoutMs = Math.min(15 * 60 * 1e3, 60 * 1e3 * Math.pow(2, exponent));
      existing.lockedUntil = now + lockoutMs;
    }
    rateLimits.set(key, existing);
  }
  function clearRateLimit(key) {
    rateLimits.delete(key);
  }
  function extractPendingToken(rawPendingToken) {
    const decoded = verifySignedToken(rawPendingToken);
    if (!decoded || decoded.kind !== "pending_2fa" || typeof decoded.pid !== "string") {
      return null;
    }
    const now = nowFn();
    const record = pendingChallenges.get(decoded.pid);
    if (!record || record.consumed || record.expiresAt <= now) {
      if (record && record.expiresAt <= now) pendingChallenges.delete(decoded.pid);
      return null;
    }
    return record;
  }
  function prunePendingChallenges() {
    const now = nowFn();
    for (const [id, rec] of pendingChallenges.entries()) {
      if (rec.consumed || rec.expiresAt <= now) {
        pendingChallenges.delete(id);
      }
    }
  }
  function issueSession(req, clientPlatform) {
    const now = nowFn();
    const expiresAt = now + SESSION_TTL_MS;
    const id = crypto.randomUUID();
    const clientType = clientPlatform === "android" ? "android" : "web";
    const ua = String(req.headers["user-agent"] || "").slice(0, 100);
    const session = {
      id,
      email: validation.ownerEmail || ALLOWED_OWNER_EMAIL,
      clientType,
      issuedAt: now,
      expiresAt,
      revokedAt: null,
      userAgentHint: ua || (clientType === "android" ? "OmniDrop Android" : "Web Browser")
    };
    const nextState = {
      ...stateCache,
      sessions: [...stateCache.sessions, session]
    };
    saveState(nextState);
    const token = signToken({
      kind: "owner_session",
      jti: id,
      sub: session.email,
      iat: now,
      exp: expiresAt,
      ct: clientType
    });
    return { token, session };
  }
  function setSessionCookie(req, res, token) {
    const isHttps = req.secure || String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase() === "https";
    const parts = [
      `${DEV_SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
      "Path=/api/dev",
      "HttpOnly",
      `Max-Age=${Math.floor(SESSION_TTL_MS / 1e3)}`
    ];
    if (isHttps) {
      parts.push("Secure", "SameSite=None", "Partitioned");
    } else {
      parts.push("SameSite=Lax");
    }
    res.setHeader("Set-Cookie", parts.join("; "));
  }
  function clearSessionCookie(req, res) {
    const isHttps = req.secure || String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase() === "https";
    const parts = [
      `${DEV_SESSION_COOKIE_NAME}=`,
      "Path=/api/dev",
      "HttpOnly",
      "Max-Age=0"
    ];
    if (isHttps) {
      parts.push("Secure", "SameSite=None", "Partitioned");
    } else {
      parts.push("SameSite=Lax");
    }
    res.setHeader("Set-Cookie", parts.join("; "));
  }
  function extractAuthTokenFromRequest(req) {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
      const token = authHeader.slice(7).trim();
      if (token) return { token, source: "bearer" };
    }
    const cookies = parseCookies(req.headers.cookie);
    const cookieToken = cookies[DEV_SESSION_COOKIE_NAME];
    if (cookieToken) {
      return { token: cookieToken, source: "cookie" };
    }
    return { token: null, source: null };
  }
  function authenticateRequest(req) {
    if (!validation.ready) {
      return { valid: false, session: null, source: null, reason: "not_configured" };
    }
    const { token, source } = extractAuthTokenFromRequest(req);
    if (!token) {
      return { valid: false, session: null, source: null, reason: "missing_token" };
    }
    const decoded = verifySignedToken(token);
    if (!decoded || decoded.kind !== "owner_session" || !decoded.jti || !decoded.sub) {
      return { valid: false, session: null, source, reason: "invalid_token" };
    }
    if (normalizeEmail(decoded.sub) !== validation.ownerEmail) {
      return { valid: false, session: null, source, reason: "invalid_subject" };
    }
    const now = nowFn();
    if (typeof decoded.exp !== "number" || typeof decoded.iat !== "number" || now >= decoded.exp) {
      return { valid: false, session: null, source, reason: "expired" };
    }
    if (decoded.iat <= stateCache.revokedBeforeAt) {
      return { valid: false, session: null, source, reason: "revoked" };
    }
    const stored = stateCache.sessions.find((s) => s.id === decoded.jti);
    if (!stored || stored.revokedAt !== null || now >= stored.expiresAt) {
      return { valid: false, session: null, source, reason: "revoked_or_unknown" };
    }
    return { valid: true, session: stored, source };
  }
  function isTrustedOrigin(originHeader, req) {
    if (!originHeader) return true;
    if (originHeader === "capacitor://localhost" || originHeader === "ionic://localhost" || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(originHeader)) {
      return true;
    }
    const host = (req.headers["x-forwarded-host"] || req.headers.host || "").toString().split(",")[0].trim();
    const candidates = /* @__PURE__ */ new Set();
    if (host) {
      candidates.add(`https://${host}`);
      candidates.add(`http://${host}`);
    }
    if (env.APP_URL) {
      try {
        candidates.add(new URL(env.APP_URL).origin);
      } catch {
      }
    }
    if (env.ALLOWED_ORIGIN) {
      for (const item of env.ALLOWED_ORIGIN.split(",")) {
        const trimmed = item.trim();
        if (!trimmed) continue;
        try {
          candidates.add(new URL(trimmed).origin);
        } catch {
          candidates.add(trimmed.replace(/\/+$/, ""));
        }
      }
    }
    if (options.extraAllowedOrigins) {
      for (const o of options.extraAllowedOrigins) {
        try {
          candidates.add(new URL(o).origin);
        } catch {
          candidates.add(o.replace(/\/+$/, ""));
        }
      }
    }
    return candidates.has(originHeader);
  }
  function devCorsAndCsrfMiddleware(req, res, next) {
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : "";
    if (origin) {
      if (!isTrustedOrigin(origin, req)) {
        return res.status(403).json({ error: "Untrusted origin rejected." });
      }
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, X-Requested-With, x-api-key"
      );
      res.setHeader("Access-Control-Max-Age", "600");
    }
    if (req.method === "OPTIONS") {
      return res.status(204).end();
    }
    const isMutating = !["GET", "HEAD", "OPTIONS"].includes(req.method.toUpperCase());
    if (isMutating) {
      const { source } = extractAuthTokenFromRequest(req);
      if (source === "cookie") {
        const xrw = String(req.headers["x-requested-with"] || "");
        if (xrw !== "OmniDrop") {
          return res.status(403).json({ error: "Missing CSRF protection header." });
        }
      }
    }
    next();
  }
  function requireConfigured(_req, res, next) {
    if (!validation.ready) {
      return res.status(503).json({
        error: "Developer authentication is not configured on this server."
      });
    }
    next();
  }
  function requireOwnerAuth(req, res, next) {
    if (!validation.ready) {
      return res.status(503).json({
        error: "Developer authentication is not configured on this server."
      });
    }
    const authResult = authenticateRequest(req);
    if (!authResult.valid || !authResult.session) {
      return res.status(401).json({
        authenticated: false,
        error: "Owner authentication required."
      });
    }
    req.devSession = authResult.session;
    next();
  }
  function buildSessionPayload(session) {
    const now = nowFn();
    const remainingMs = Math.max(0, session.expiresAt - now);
    const activeSessions = stateCache.sessions.filter(
      (s) => s.revokedAt === null && s.expiresAt > now && s.issuedAt > stateCache.revokedBeforeAt
    );
    const remainingRecoveryCodes = stateCache.recoveryCodes.filter((c) => c.usedAt === null).length;
    return {
      authenticated: true,
      session: {
        id: session.id,
        email: session.email,
        issuedAt: session.issuedAt,
        expiresAt: session.expiresAt,
        remainingSeconds: Math.floor(remainingMs / 1e3),
        clientType: session.clientType,
        userAgentHint: session.userAgentHint
      },
      security: {
        totpEnrolled: isEnrolled(),
        persistenceMode: getPersistenceMode(),
        remainingRecoveryCodes,
        totalRecoveryCodes: stateCache.recoveryCodes.length,
        sessionTtlHours: 72,
        rateLimitEnabled: true,
        activeSessionsCount: activeSessions.length
      }
    };
  }
  const router = express.Router();
  router.use(devCorsAndCsrfMiddleware);
  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("Pragma", "no-cache");
    next();
  });
  router.get("/status", (req, res) => {
    if (!validation.ready) {
      return res.json({
        ready: false,
        enrolled: false,
        authenticated: false,
        persistenceMode: getPersistenceMode()
      });
    }
    const authResult = authenticateRequest(req);
    return res.json({
      ready: true,
      enrolled: isEnrolled(),
      authenticated: authResult.valid,
      ownerEmailHint: ALLOWED_OWNER_EMAIL,
      persistenceMode: getPersistenceMode()
    });
  });
  router.post("/login", requireConfigured, async (req, res) => {
    const key = getClientKey(req, "login");
    const rl = checkRateLimit(key);
    if (!rl.allowed) {
      res.setHeader("Retry-After", String(rl.retryAfterSeconds));
      return res.status(429).json({
        error: `Too many login attempts. Try again in ${rl.retryAfterSeconds}s.`
      });
    }
    const emailInput = typeof req.body?.email === "string" ? normalizeEmail(req.body.email) : "";
    const passwordInput = typeof req.body?.password === "string" ? req.body.password : "";
    if (!emailInput || !passwordInput) {
      recordAuthFailure(key);
      return res.status(400).json({ error: "Email and password are required." });
    }
    const expectedEmail = validation.ownerEmail || ALLOWED_OWNER_EMAIL;
    const emailMatches = emailInput.length === expectedEmail.length && crypto.timingSafeEqual(Buffer.from(emailInput, "utf8"), Buffer.from(expectedEmail, "utf8"));
    const passwordMatches = Boolean(validation.passwordHash) && verifyPasswordScrypt(passwordInput, validation.passwordHash);
    if (!emailMatches || !passwordMatches) {
      recordAuthFailure(key);
      return res.status(401).json({ error: "Invalid owner credentials." });
    }
    clearRateLimit(key);
    prunePendingChallenges();
    const pid = crypto.randomUUID();
    const now = nowFn();
    const expiresAt = now + PENDING_AUTH_TTL_MS;
    const enrolled = isEnrolled();
    if (!enrolled) {
      const secretBase32 = generateBase32Secret(20);
      const otpauthUrl = `otpauth://totp/${encodeURIComponent(
        `OmniDrop:${expectedEmail}`
      )}?secret=${secretBase32}&issuer=${encodeURIComponent(
        "OmniDrop"
      )}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_PERIOD_SECONDS}`;
      const qrDataUrl = await QRCode.toDataURL(otpauthUrl, {
        errorCorrectionLevel: "M",
        margin: 2,
        width: 240,
        color: {
          dark: "#000000",
          light: "#FFFFFF"
        }
      });
      pendingChallenges.set(pid, {
        id: pid,
        email: expectedEmail,
        mode: "enroll_totp",
        pendingSecretBase32: secretBase32,
        createdAt: now,
        expiresAt,
        consumed: false
      });
      const pendingToken2 = signToken({
        kind: "pending_2fa",
        pid,
        exp: expiresAt
      });
      return res.json({
        step: "enroll_totp",
        pendingToken: pendingToken2,
        expiresAt,
        manualKey: secretBase32,
        otpauthUrl,
        qrDataUrl
      });
    }
    pendingChallenges.set(pid, {
      id: pid,
      email: expectedEmail,
      mode: "verify_totp",
      pendingSecretBase32: null,
      createdAt: now,
      expiresAt,
      consumed: false
    });
    const pendingToken = signToken({
      kind: "pending_2fa",
      pid,
      exp: expiresAt
    });
    return res.json({
      step: "verify_totp",
      pendingToken,
      expiresAt,
      hasRecoveryCodes: stateCache.recoveryCodes.some((c) => c.usedAt === null)
    });
  });
  router.post("/totp/enroll", requireConfigured, (req, res) => {
    const key = getClientKey(req, "totp_enroll");
    const rl = checkRateLimit(key);
    if (!rl.allowed) {
      res.setHeader("Retry-After", String(rl.retryAfterSeconds));
      return res.status(429).json({
        error: `Too many verification attempts. Try again in ${rl.retryAfterSeconds}s.`
      });
    }
    if (isEnrolled()) {
      return res.status(409).json({ error: "Authenticator TOTP is already enrolled." });
    }
    const rawPendingToken = typeof req.body?.pendingToken === "string" ? req.body.pendingToken : "";
    const code = typeof req.body?.code === "string" ? req.body.code : "";
    const clientPlatform = req.body?.clientPlatform;
    const challenge = extractPendingToken(rawPendingToken);
    if (!challenge || challenge.mode !== "enroll_totp" || !challenge.pendingSecretBase32) {
      recordAuthFailure(key);
      return res.status(401).json({ error: "Enrollment session expired. Sign in again." });
    }
    const check = verifyTotpCode(challenge.pendingSecretBase32, code, nowFn(), -1);
    if (!check.valid) {
      recordAuthFailure(key);
      return res.status(401).json({
        error: "Invalid 6-digit authenticator code. Confirm your device clock and try again."
      });
    }
    clearRateLimit(key);
    challenge.consumed = true;
    pendingChallenges.delete(challenge.id);
    const encryptedTotp = encryptTotpSecret(
      challenge.pendingSecretBase32,
      validation.totpEncryptionKey
    );
    const plainRecoveryCodes = [];
    const hashedRecoveryCodes = [];
    for (let i = 0; i < RECOVERY_CODE_COUNT; i++) {
      const codeStr = generateRandomRecoveryCodeString();
      plainRecoveryCodes.push(codeStr);
      hashedRecoveryCodes.push(hashRecoveryCode(normalizeRecoveryCodeInput(codeStr)));
    }
    saveState({
      ...stateCache,
      totpSecretEncrypted: encryptedTotp,
      enrolledAt: nowFn(),
      lastAcceptedTotpStep: check.matchedStep,
      recoveryCodes: hashedRecoveryCodes
    });
    const { token, session } = issueSession(req, clientPlatform);
    if (session.clientType === "web") {
      setSessionCookie(req, res, token);
    }
    const payload = buildSessionPayload(session);
    return res.json({
      ...payload,
      ...session.clientType === "android" ? { token } : {},
      recoveryCodes: plainRecoveryCodes,
      encryptedTotpBackup: encryptedTotp
    });
  });
  router.post("/totp/verify", requireConfigured, (req, res) => {
    const key = getClientKey(req, "totp_verify");
    const rl = checkRateLimit(key);
    if (!rl.allowed) {
      res.setHeader("Retry-After", String(rl.retryAfterSeconds));
      return res.status(429).json({
        error: `Too many verification attempts. Try again in ${rl.retryAfterSeconds}s.`
      });
    }
    const rawPendingToken = typeof req.body?.pendingToken === "string" ? req.body.pendingToken : "";
    const code = typeof req.body?.code === "string" ? req.body.code : "";
    const clientPlatform = req.body?.clientPlatform;
    const challenge = extractPendingToken(rawPendingToken);
    if (!challenge || challenge.mode !== "verify_totp") {
      recordAuthFailure(key);
      return res.status(401).json({ error: "Verification challenge expired. Sign in again." });
    }
    const encrypted = getActiveEncryptedTotp();
    if (!encrypted || !validation.totpEncryptionKey) {
      return res.status(503).json({ error: "TOTP secret is not configured." });
    }
    let secretBase32;
    try {
      secretBase32 = decryptTotpSecret(encrypted, validation.totpEncryptionKey);
    } catch {
      return res.status(503).json({ error: "Failed to decrypt stored TOTP configuration." });
    }
    const check = verifyTotpCode(
      secretBase32,
      code,
      nowFn(),
      stateCache.lastAcceptedTotpStep
    );
    if (!check.valid) {
      recordAuthFailure(key);
      if (check.replayed) {
        return res.status(401).json({
          error: "This authenticator code was already used. Wait for the next 30-second code."
        });
      }
      return res.status(401).json({ error: "Invalid 6-digit authenticator code." });
    }
    clearRateLimit(key);
    challenge.consumed = true;
    pendingChallenges.delete(challenge.id);
    saveState({
      ...stateCache,
      lastAcceptedTotpStep: check.matchedStep
    });
    const { token, session } = issueSession(req, clientPlatform);
    if (session.clientType === "web") {
      setSessionCookie(req, res, token);
    }
    const payload = buildSessionPayload(session);
    return res.json({
      ...payload,
      ...session.clientType === "android" ? { token } : {}
    });
  });
  router.post("/recovery", requireConfigured, (req, res) => {
    const key = getClientKey(req, "recovery");
    const rl = checkRateLimit(key);
    if (!rl.allowed) {
      res.setHeader("Retry-After", String(rl.retryAfterSeconds));
      return res.status(429).json({
        error: `Too many recovery attempts. Try again in ${rl.retryAfterSeconds}s.`
      });
    }
    const rawPendingToken = typeof req.body?.pendingToken === "string" ? req.body.pendingToken : "";
    const recoveryInput = typeof req.body?.recoveryCode === "string" ? normalizeRecoveryCodeInput(req.body.recoveryCode) : "";
    const clientPlatform = req.body?.clientPlatform;
    const challenge = extractPendingToken(rawPendingToken);
    if (!challenge || challenge.mode !== "verify_totp") {
      recordAuthFailure(key);
      return res.status(401).json({ error: "Verification challenge expired. Sign in again." });
    }
    if (!recoveryInput || recoveryInput.length < 8) {
      recordAuthFailure(key);
      return res.status(400).json({ error: "Invalid recovery code format." });
    }
    const matchedIndex = stateCache.recoveryCodes.findIndex(
      (rec) => verifyRecoveryCodeAgainstRecord(recoveryInput, rec)
    );
    if (matchedIndex === -1) {
      recordAuthFailure(key);
      return res.status(401).json({ error: "Invalid or already used recovery code." });
    }
    clearRateLimit(key);
    challenge.consumed = true;
    pendingChallenges.delete(challenge.id);
    const updatedCodes = stateCache.recoveryCodes.map(
      (rec, idx) => idx === matchedIndex ? { ...rec, usedAt: nowFn() } : rec
    );
    saveState({
      ...stateCache,
      recoveryCodes: updatedCodes
    });
    const { token, session } = issueSession(req, clientPlatform);
    if (session.clientType === "web") {
      setSessionCookie(req, res, token);
    }
    const payload = buildSessionPayload(session);
    return res.json({
      ...payload,
      ...session.clientType === "android" ? { token } : {}
    });
  });
  const handleGetSession = (req, res) => {
    const devSession = req.devSession;
    return res.json(buildSessionPayload(devSession));
  };
  router.get("/session", requireOwnerAuth, handleGetSession);
  router.get("/verify", requireOwnerAuth, handleGetSession);
  router.post("/logout", requireConfigured, (req, res) => {
    const authResult = authenticateRequest(req);
    if (authResult.valid && authResult.session) {
      const revokedAt = nowFn();
      const updatedSessions = stateCache.sessions.map(
        (s) => s.id === authResult.session.id ? { ...s, revokedAt } : s
      );
      saveState({
        ...stateCache,
        sessions: updatedSessions
      });
    }
    clearSessionCookie(req, res);
    return res.json({ ok: true });
  });
  router.get("/sessions", requireOwnerAuth, (req, res) => {
    const currentSession = req.devSession;
    const now = nowFn();
    const sessions = stateCache.sessions.filter((s) => s.revokedAt === null && s.expiresAt > now && s.issuedAt > stateCache.revokedBeforeAt).map((s) => ({
      id: s.id,
      email: s.email,
      clientType: s.clientType,
      issuedAt: s.issuedAt,
      expiresAt: s.expiresAt,
      remainingSeconds: Math.max(0, Math.floor((s.expiresAt - now) / 1e3)),
      userAgentHint: s.userAgentHint,
      isCurrent: s.id === currentSession.id
    })).sort((a, b) => b.issuedAt - a.issuedAt);
    return res.json({ sessions });
  });
  router.post("/sessions/revoke-all", requireOwnerAuth, (req, res) => {
    const now = nowFn();
    let revokedCount = 0;
    const updatedSessions = stateCache.sessions.map((s) => {
      if (s.revokedAt === null && s.expiresAt > now) {
        revokedCount += 1;
        return { ...s, revokedAt: now };
      }
      return s;
    });
    saveState({
      ...stateCache,
      revokedBeforeAt: now,
      sessions: updatedSessions
    });
    clearSessionCookie(req, res);
    return res.json({ ok: true, revokedCount });
  });
  router.post("/recovery-codes/regenerate", requireOwnerAuth, (req, res) => {
    const encrypted = getActiveEncryptedTotp();
    if (!encrypted || !validation.totpEncryptionKey) {
      return res.status(400).json({ error: "Authenticator TOTP must be enrolled first." });
    }
    const code = typeof req.body?.code === "string" ? req.body.code : "";
    let secretBase32;
    try {
      secretBase32 = decryptTotpSecret(encrypted, validation.totpEncryptionKey);
    } catch {
      return res.status(503).json({ error: "Failed to decrypt stored TOTP configuration." });
    }
    const check = verifyTotpCode(
      secretBase32,
      code,
      nowFn(),
      stateCache.lastAcceptedTotpStep
    );
    if (!check.valid) {
      return res.status(401).json({
        error: check.replayed ? "This authenticator code was already used. Wait for the next 30-second code." : "Enter a valid current 6-digit authenticator code to regenerate recovery codes."
      });
    }
    const plainRecoveryCodes = [];
    const hashedRecoveryCodes = [];
    for (let i = 0; i < RECOVERY_CODE_COUNT; i++) {
      const codeStr = generateRandomRecoveryCodeString();
      plainRecoveryCodes.push(codeStr);
      hashedRecoveryCodes.push(hashRecoveryCode(normalizeRecoveryCodeInput(codeStr)));
    }
    saveState({
      ...stateCache,
      lastAcceptedTotpStep: check.matchedStep,
      recoveryCodes: hashedRecoveryCodes
    });
    return res.json({
      ok: true,
      recoveryCodes: plainRecoveryCodes,
      remainingRecoveryCodes: plainRecoveryCodes.length
    });
  });
  router.get("/diagnostics", requireOwnerAuth, (req, res) => {
    const devSession = req.devSession;
    const now = nowFn();
    const ytdlpConfigured = options.ytdlpBinPath ? options.ytdlpBinPath === "yt-dlp" || fs.existsSync(options.ytdlpBinPath) : false;
    const activeSessionsCount = stateCache.sessions.filter(
      (s) => s.revokedAt === null && s.expiresAt > now && s.issuedAt > stateCache.revokedBeforeAt
    ).length;
    return res.json({
      ...buildSessionPayload(devSession),
      server: {
        nodeVersion: process.version,
        platform: process.platform,
        uptimeSeconds: Math.floor(process.uptime()),
        environment: env.NODE_ENV || "development",
        ytdlpReady: ytdlpConfigured,
        apiKeyProtectionEnabled: Boolean((env.APP_API_KEY || "").trim()),
        envHealth: {
          ownerEmailConfigured: Boolean(validation.ownerEmail),
          passwordHashConfigured: Boolean(validation.passwordHash),
          totpEncryptionKeyConfigured: Boolean(validation.totpEncryptionKey),
          sessionSecretConfigured: Boolean(validation.sessionSecret),
          envTotpSeeded: Boolean(validation.envTotpEncrypted),
          persistentStateDirConfigured: validation.hasCustomStateDir
        },
        activeSessionsCount,
        enrolledAt: stateCache.enrolledAt
      }
    });
  });
  router.use((_req, res) => {
    return res.status(404).json({ error: "Not found" });
  });
  return {
    router,
    validation,
    // Exposed strictly for test inspection / unit assertions
    _internals: {
      getState: () => stateCache,
      stateFilePath
    }
  };
}

// server.ts
var __filename = fileURLToPath(import.meta.url);
var __dirname = path2.dirname(__filename);
var ROOT_DIR = path2.basename(__dirname) === "dist-server" ? path2.resolve(__dirname, "..") : __dirname;
var app = express2();
app.set("trust proxy", 1);
var PORT = parseInt(process.env.PORT || "3000", 10);
var APP_API_KEY = (process.env.APP_API_KEY || "").trim();
var LOCAL_YTDLP = path2.resolve(ROOT_DIR, "bin/yt-dlp");
var YTDLP_BIN = fs2.existsSync(LOCAL_YTDLP) ? LOCAL_YTDLP : fs2.existsSync("/tmp/yt-dlp") ? "/tmp/yt-dlp" : "yt-dlp";
var devAuth = createDevAuthController({ ytdlpBinPath: YTDLP_BIN });
if (!devAuth.validation.ready) {
  console.warn(
    `[OmniDrop DevAuth] Developer Access locked (fail-closed). Issues: ${devAuth.validation.errors.join(" ")}`
  );
} else {
  console.log("[OmniDrop DevAuth] Owner authentication ready.");
}
app.use("/api/dev", express2.json({ limit: "64kb" }), devAuth.router);
app.use("/dev", express2.json({ limit: "64kb" }), devAuth.router);
app.use(cors());
app.use(express2.json());
var ALLOWED_DOMAINS = [
  "tiktok.com",
  "vt.tiktok.com",
  "youtube.com",
  "youtu.be",
  "instagram.com",
  "facebook.com",
  "fb.watch"
];
function validateUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") {
    throw { status: 400, message: "Missing or empty URL" };
  }
  const cleanUrl = rawUrl.trim();
  let parsed;
  try {
    parsed = new URL(cleanUrl);
  } catch {
    throw { status: 400, message: "Invalid URL format provided" };
  }
  const hostname = parsed.hostname.toLowerCase();
  const isAllowed = ALLOWED_DOMAINS.some(
    (d) => hostname === d || hostname.endsWith("." + d)
  );
  if (!isAllowed) {
    throw {
      status: 400,
      message: `Unsupported domain '${hostname}'. Only TikTok, YouTube, Instagram, and Facebook links are supported.`
    };
  }
  return cleanUrl;
}
function verifyApiKey(req, res, next) {
  if (APP_API_KEY) {
    const key = req.headers["x-api-key"];
    if (key !== APP_API_KEY) {
      return res.status(401).json({ error: "Invalid or missing API key (x-api-key header required)" });
    }
  }
  next();
}
var handleHealth = (_req, res) => {
  res.json({
    status: "ok",
    service: "omnidrop-express",
    version: "1.0.0",
    buildId: "omnidrop-prod-mjs",
    timestamp: (/* @__PURE__ */ new Date()).toISOString(),
    routes: {
      health: true,
      info: true,
      download: true,
      speedtest: true,
      devStatus: true
    },
    devAuth: {
      mounted: true,
      routes: ["/api/dev", "/dev"],
      configured: devAuth.validation.ready
    }
  });
};
app.get("/health", handleHealth);
app.get("/api/health", handleHealth);
var handleSpeedtest = async (req, res) => {
  const { default: cryptoMod } = await import("node:crypto");
  const rawSize = parseInt(String(req.query?.size || "2000000"), 10);
  const size = Number.isFinite(rawSize) && rawSize > 0 ? Math.min(rawSize, 5e6) : 2e6;
  res.setHeader("Content-Type", "application/octet-stream");
  res.setHeader("Content-Length", String(size));
  res.setHeader("Content-Encoding", "identity");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.send(cryptoMod.randomBytes(size));
};
app.get("/speedtest", verifyApiKey, handleSpeedtest);
app.get("/api/speedtest", verifyApiKey, handleSpeedtest);
var handleInfo = async (req, res) => {
  try {
    const url = validateUrl(req.body?.url);
    const args = [
      "--dump-single-json",
      "--skip-download",
      "--no-warnings",
      "--socket-timeout",
      "15",
      url
    ];
    const child = spawn(YTDLP_BIN, args, { timeout: 3e4 });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("close", (code) => {
      if (code !== 0) {
        const lowerErr = stderr.toLowerCase();
        if (lowerErr.includes("private") || lowerErr.includes("login required")) {
          return res.status(403).json({ error: "This video is private or requires authentication to view." });
        }
        if (lowerErr.includes("404") || lowerErr.includes("not found") || lowerErr.includes("does not exist")) {
          return res.status(404).json({ error: "The requested video was not found or has been deleted." });
        }
        return res.status(400).json({ error: "Could not extract video details. Please ensure the link is public and accessible." });
      }
      try {
        const info = JSON.parse(stdout);
        const formats = info.formats || [];
        const detectedHeights = /* @__PURE__ */ new Set();
        let estFilesize = info.filesize || info.filesize_approx || 0;
        for (const f of formats) {
          if (typeof f.height === "number") {
            detectedHeights.add(f.height);
          }
          const fsVal = f.filesize || f.filesize_approx || 0;
          if (fsVal > estFilesize) {
            estFilesize = fsVal;
          }
        }
        const qualities = [];
        for (const h of [1080, 720, 480, 360]) {
          if (Array.from(detectedHeights).some((dh) => dh >= h)) {
            qualities.push(`${h}p`);
          }
        }
        if (qualities.length === 0) {
          qualities.push("best");
        } else if (!qualities.includes("best")) {
          qualities.unshift("best");
        }
        qualities.push("audio");
        let platform = "video";
        const extractor = (info.extractor_key || info.extractor || "").toLowerCase();
        if (extractor.includes("tiktok") || url.includes("tiktok")) platform = "tiktok";
        else if (extractor.includes("youtube") || url.includes("youtu")) platform = "youtube";
        else if (extractor.includes("instagram") || url.includes("instagr")) platform = "instagram";
        else if (extractor.includes("facebook") || url.includes("fb")) platform = "facebook";
        return res.json({
          title: info.title || "Video Download",
          thumbnail: info.thumbnail || "",
          duration: info.duration || 0,
          uploader: info.uploader || info.channel || info.creator || "Creator",
          qualities,
          platform,
          id: info.id || "",
          filesize: estFilesize > 0 ? estFilesize : void 0
        });
      } catch {
        return res.status(500).json({ error: "Failed to parse video metadata response." });
      }
    });
    child.on("error", () => {
      return res.status(500).json({ error: "Failed to spawn video extractor service." });
    });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || "Error processing video URL." });
  }
};
app.post("/info", verifyApiKey, handleInfo);
app.post("/api/info", verifyApiKey, handleInfo);
var handleDownload = async (req, res) => {
  let tempFilePath = "";
  try {
    const url = validateUrl(req.body?.url);
    const quality = (req.body?.quality || "best").toString().toLowerCase().trim();
    const uniqueId = Math.random().toString(36).substring(2, 10);
    const tempDir = os.tmpdir();
    const tempPrefix = path2.join(tempDir, `omnidrop_${uniqueId}`);
    let formatSpec = "bv*+ba/b";
    let isAudio = false;
    if (quality === "audio") {
      formatSpec = "ba/b";
      isAudio = true;
    } else if (quality === "1080p") {
      formatSpec = "bv*[height<=1080]+ba/b[height<=1080]/b";
    } else if (quality === "720p") {
      formatSpec = "bv*[height<=720]+ba/b[height<=720]/b";
    } else if (quality === "480p") {
      formatSpec = "bv*[height<=480]+ba/b[height<=480]/b";
    } else if (quality === "360p") {
      formatSpec = "bv*[height<=360]+ba/b[height<=360]/b";
    }
    const args = [
      "--format",
      formatSpec,
      "--no-warnings",
      "--socket-timeout",
      "30",
      "--output",
      `${tempPrefix}.%(ext)s`
    ];
    if (isAudio) {
      args.push("--extract-audio", "--audio-format", "mp3", "--audio-quality", "192K");
    } else {
      args.push("--merge-output-format", "mp4");
    }
    args.push(url);
    const child = spawn(YTDLP_BIN, args, { timeout: 15e4 });
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("close", (code) => {
      if (code !== 0) {
        return res.status(400).json({
          error: "Download failed. The media may be protected, restricted, or unavailable."
        });
      }
      const expectedExts = isAudio ? [".mp3", ".m4a"] : [".mp4", ".mkv", ".webm"];
      let foundPath = "";
      for (const ext2 of expectedExts) {
        const candidate = `${tempPrefix}${ext2}`;
        if (fs2.existsSync(candidate)) {
          foundPath = candidate;
          break;
        }
      }
      if (!foundPath) {
        const files = fs2.readdirSync(tempDir);
        const match = files.find((f) => f.startsWith(`omnidrop_${uniqueId}`));
        if (match) {
          foundPath = path2.join(tempDir, match);
        }
      }
      if (!foundPath || !fs2.existsSync(foundPath)) {
        return res.status(500).json({ error: "Downloaded file could not be finalized." });
      }
      tempFilePath = foundPath;
      const stat = fs2.statSync(foundPath);
      const ext = path2.extname(foundPath) || (isAudio ? ".mp3" : ".mp4");
      const filename = `OmniDrop_${uniqueId}${ext}`;
      const contentType = isAudio ? "audio/mpeg" : "video/mp4";
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.setHeader("Content-Type", contentType);
      res.setHeader("Content-Length", stat.size);
      const fileStream = fs2.createReadStream(foundPath);
      fileStream.pipe(res);
      const cleanup = () => {
        try {
          if (tempFilePath && fs2.existsSync(tempFilePath)) {
            fs2.unlinkSync(tempFilePath);
          }
        } catch {
        }
      };
      fileStream.on("end", cleanup);
      fileStream.on("close", cleanup);
      res.on("finish", cleanup);
      res.on("error", cleanup);
    });
    child.on("error", () => {
      return res.status(500).json({ error: "Failed to execute video download processor." });
    });
  } catch (err) {
    if (tempFilePath && fs2.existsSync(tempFilePath)) {
      try {
        fs2.unlinkSync(tempFilePath);
      } catch {
      }
    }
    return res.status(err.status || 500).json({ error: err.message || "Error executing download request." });
  }
};
app.post("/download", verifyApiKey, handleDownload);
app.post("/api/download", verifyApiKey, handleDownload);
async function startServer() {
  const httpServer = http.createServer(app);
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const isHmrDisabled = process.env.DISABLE_HMR === "true";
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false
      },
      appType: "spa"
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path2.resolve(ROOT_DIR, "dist");
    const indexPath = path2.resolve(distPath, "index.html");
    if (fs2.existsSync(distPath)) {
      app.use(express2.static(distPath));
    }
    app.get("*", (req, res) => {
      if (req.path.startsWith("/api/")) {
        return res.status(404).json({ error: "Not found" });
      }
      if (fs2.existsSync(indexPath)) {
        return res.sendFile(indexPath);
      }
      return res.status(404).json({ error: "Frontend bundle not built" });
    });
  }
  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(
      `[OmniDrop] Express server listening on port ${PORT} | routes=/health,/info,/download,/speedtest,/api/dev/status | devAuthConfigured=${devAuth.validation.ready}`
    );
  });
}
startServer().catch((err) => {
  console.error("[OmniDrop] Failed to start server:", err);
  process.exit(1);
});
