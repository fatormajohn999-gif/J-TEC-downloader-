// server.ts
import "dotenv/config";
import express3 from "express";
import http2 from "node:http";
import crypto4 from "node:crypto";
import cors from "cors";
import path3 from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import fs3 from "node:fs";
import os from "node:os";

// server/devAuth.ts
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import QRCode from "qrcode";

// server/gateway/types.ts
var WORKER_SLOTS = [1, 2, 3, 4];
var MAX_HEALTH_HISTORY = 20;
function slotToWorkerId(slot) {
  return `worker-0${slot}`;
}
function normalizeWorkerId(id) {
  if (id === "server-1") return "worker-01";
  if (id === "server-2") return "worker-02";
  if (id === "server-3") return "worker-03";
  if (id === "server-4") return "worker-04";
  return id;
}
function isValidWorkerId(id) {
  return id === "worker-01" || id === "worker-02" || id === "worker-03" || id === "worker-04" || id === "server-1" || id === "server-2" || id === "server-3" || id === "server-4";
}

// server/devAuth.ts
var SESSION_COOKIE_NAME = "omnidrop_dev_session";
var SESSION_TTL_MS = 24 * 60 * 60 * 1e3;
var CHALLENGE_TTL_MS = 10 * 60 * 1e3;
var RATE_LIMIT_WINDOW_MS = 15 * 60 * 1e3;
var RATE_LIMIT_MAX_ATTEMPTS = 5;
var BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function validateDevAuthConfig(env = process.env, explicitStateDir) {
  const rawStateDir = (explicitStateDir || env.DEV_AUTH_STATE_DIR || env.DEV_STATE_DIR || env.GATEWAY_STATE_DIR || "").trim();
  const hasCustomStateDir = Boolean(rawStateDir);
  const stateDir = rawStateDir ? path.resolve(rawStateDir) : path.resolve(process.cwd(), ".omnidrop-dev-state");
  const ownerEmailConfigured = Boolean((env.DEV_OWNER_EMAIL || "").trim());
  const passwordConfigured = Boolean((env.DEV_OWNER_PASSWORD_HASH || "").trim());
  const sessionSecretConfigured = Boolean((env.DEV_SESSION_SECRET || "").trim());
  const totpKeyConfigured = Boolean((env.DEV_TOTP_ENCRYPTION_KEY || "").trim());
  const errors = [];
  if (passwordConfigured && !(env.DEV_OWNER_PASSWORD_HASH || "").trim().startsWith("scrypt$")) {
    errors.push("DEV_OWNER_PASSWORD_HASH must be a valid scrypt hash");
  }
  return {
    ready: errors.length === 0,
    errors,
    apiKeyProtected: Boolean((env.APP_API_KEY || "").trim()),
    stateDir,
    hasCustomStateDir,
    ownerEmailConfigured,
    passwordConfigured,
    sessionSecretConfigured,
    totpKeyConfigured
  };
}
function timingSafeEqualStr(a, b) {
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}
function hashPasswordScrypt(password) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString("hex")}$${derived.toString("hex")}`;
}
function verifyPasswordScrypt(password, encodedHash) {
  const clean = (encodedHash || "").trim();
  const parts = clean.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  try {
    const salt = Buffer.from(parts[1], "hex");
    const expected = Buffer.from(parts[2], "hex");
    if (salt.length < 8 || expected.length !== 64) return false;
    const derived = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}
function encodeBase32(bytes) {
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
  const clean = input.toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = value << 5 | idx;
    bits += 5;
    if (bits >= 8) {
      out.push(value >>> bits - 8 & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}
function generateTotpCodeForStep(base32Secret, step) {
  const key = decodeBase32(base32Secret);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = crypto.createHmac("sha1", key).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 15;
  const binary = (hmac[offset] & 127) << 24 | (hmac[offset + 1] & 255) << 16 | (hmac[offset + 2] & 255) << 8 | hmac[offset + 3] & 255;
  return String(binary % 1e6).padStart(6, "0");
}
function verifyTotpCode(base32Secret, codeInput, nowMs, lastAcceptedStep) {
  const cleanCode = codeInput.replace(/\s+/g, "");
  if (!/^\d{6}$/.test(cleanCode)) {
    return { valid: false, matchedStep: null };
  }
  const currentStep = Math.floor(nowMs / 1e3 / 30);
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
function deriveEncryptionKey(raw) {
  const clean = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(clean)) {
    return Buffer.from(clean, "hex");
  }
  return crypto.createHash("sha256").update(`omnidrop-totp:${clean}`, "utf8").digest();
}
function encryptText(plaintext, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;
}
function decryptText(payload, key) {
  if (!payload || !payload.startsWith("v1:")) return "";
  const parts = payload.split(":");
  if (parts.length !== 4) return "";
  try {
    const iv = Buffer.from(parts[1], "base64");
    const tag = Buffer.from(parts[2], "base64");
    const enc = Buffer.from(parts[3], "base64");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
  } catch {
    return "";
  }
}
function normalizeRecoveryCode(raw) {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
}
function hashRecoveryCode(normalizedCode, salt) {
  return crypto.scryptSync(normalizedCode, salt, 32, { N: 16384, r: 8, p: 1 }).toString("hex");
}
function createRecoveryCodeBatch() {
  const plaintextCodes = [];
  const records = [];
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  for (let i = 0; i < 10; i++) {
    let raw = "";
    const rnd = crypto.randomBytes(12);
    for (let j = 0; j < 12; j++) {
      raw += alphabet[rnd[j] % alphabet.length];
    }
    const formatted = `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
    const salt = crypto.randomBytes(8).toString("hex");
    const hash = hashRecoveryCode(raw, salt);
    plaintextCodes.push(formatted);
    records.push({
      id: crypto.randomBytes(6).toString("hex"),
      salt,
      hash,
      usedAt: null
    });
  }
  return { plaintextCodes, records };
}
function parseCookies(header) {
  if (!header) return {};
  const map = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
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
function maskIpHint(req) {
  const raw = (req.ip || req.socket?.remoteAddress || "").replace(/^::ffff:/, "");
  if (!raw) return "unknown";
  if (raw.includes(".")) {
    const segs = raw.split(".");
    return segs.length === 4 ? `${segs[0]}.${segs[1]}.*.*` : "ipv4";
  }
  return raw.slice(0, 8) + "::*";
}
function createDevAuthController(options = {}) {
  const env = options.env || process.env;
  const nowFn = options.nowFn || (() => Date.now());
  const validation = validateDevAuthConfig(env, options.stateDir);
  const sessionSecret = (env.DEV_SESSION_SECRET || "").trim() || crypto.randomBytes(32).toString("hex");
  const totpEncKeyRaw = (env.DEV_TOTP_ENCRYPTION_KEY || "").trim() || (env.DEV_SESSION_SECRET || "").trim() || sessionSecret;
  const totpKey = deriveEncryptionKey(totpEncKeyRaw);
  const stateFilePath = path.resolve(validation.stateDir, "dev-auth-state.json");
  function createEmptyState() {
    return {
      version: 2,
      claimedOwnerEmail: null,
      claimedPasswordHash: null,
      encryptedTotpSecret: null,
      pendingEncryptedTotpSecret: null,
      totpEnrolledAt: null,
      lastAcceptedTotpStep: null,
      recoveryCodes: [],
      sessions: []
    };
  }
  let state = createEmptyState();
  function loadState() {
    try {
      if (fs.existsSync(stateFilePath)) {
        const raw = fs.readFileSync(stateFilePath, "utf8");
        const parsed = JSON.parse(raw);
        state = {
          ...createEmptyState(),
          ...parsed,
          recoveryCodes: Array.isArray(parsed.recoveryCodes) ? parsed.recoveryCodes : [],
          sessions: Array.isArray(parsed.sessions) ? parsed.sessions : []
        };
      }
    } catch {
      state = createEmptyState();
    }
    const envTotp = (env.DEV_TOTP_SECRET_ENCRYPTED || "").trim();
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
      state.sessions = state.sessions.filter((s) => s.expiresAt > now - 36e5).slice(0, 50);
      fs.mkdirSync(validation.stateDir, { recursive: true });
      const tmp = `${stateFilePath}.${process.pid}.${now}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 384 });
      fs.renameSync(tmp, stateFilePath);
    } catch (err) {
      console.warn(
        `[OmniDrop DevAuth] Warning: failed to persist auth state (${err instanceof Error ? err.message : "write error"}).`
      );
    }
  }
  loadState();
  function getConfiguredApiKey() {
    return (env.APP_API_KEY || "").trim();
  }
  function getPersistenceMode() {
    return validation.hasCustomStateDir ? "persistent_disk" : "ephemeral";
  }
  function getEffectiveOwnerCredentials() {
    const envHash = (env.DEV_OWNER_PASSWORD_HASH || "").trim();
    const envEmail = (env.DEV_OWNER_EMAIL || "").trim().toLowerCase();
    if (envHash) {
      return {
        email: envEmail || state.claimedOwnerEmail || "fatormajohn999@gmail.com",
        passwordHash: envHash,
        source: "env"
      };
    }
    if (state.claimedOwnerEmail && state.claimedPasswordHash) {
      return {
        email: state.claimedOwnerEmail,
        passwordHash: state.claimedPasswordHash,
        source: "claimed"
      };
    }
    return {
      email: envEmail || null,
      passwordHash: null,
      source: "unconfigured"
    };
  }
  function isEnrolled() {
    if (!state.encryptedTotpSecret) return false;
    return Boolean(decryptText(state.encryptedTotpSecret, totpKey));
  }
  function signPayload(payload) {
    const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const sig = crypto.createHmac("sha256", sessionSecret).update(encoded).digest("base64url");
    return `${encoded}.${sig}`;
  }
  function verifySignedToken(token, expectedTypes) {
    const clean = (token || "").trim();
    const dotIdx = clean.indexOf(".");
    if (dotIdx <= 0) return null;
    const encoded = clean.slice(0, dotIdx);
    const sig = clean.slice(dotIdx + 1);
    const expectedSig = crypto.createHmac("sha256", sessionSecret).update(encoded).digest("base64url");
    if (!timingSafeEqualStr(sig, expectedSig)) return null;
    try {
      const payload = JSON.parse(
        Buffer.from(encoded, "base64url").toString("utf8")
      );
      if (!expectedTypes.includes(payload.typ)) return null;
      if (typeof payload.exp !== "number" || nowFn() > payload.exp) return null;
      if (!payload.sid || !payload.email) return null;
      return payload;
    } catch {
      return null;
    }
  }
  const attemptBuckets = /* @__PURE__ */ new Map();
  function getRateLimitKey(req, bucket, extra) {
    const ip = (req.ip || req.socket?.remoteAddress || "unknown").trim();
    return `${bucket}:${ip}:${extra || ""}`;
  }
  function checkRateLimit(key) {
    const now = nowFn();
    const entry = attemptBuckets.get(key);
    if (!entry || now >= entry.resetAt) {
      return { allowed: true, retryAfterSec: 0 };
    }
    if (entry.count >= RATE_LIMIT_MAX_ATTEMPTS) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1e3))
      };
    }
    return { allowed: true, retryAfterSec: 0 };
  }
  function recordFailedAttempt(key) {
    const now = nowFn();
    const entry = attemptBuckets.get(key);
    if (!entry || now >= entry.resetAt) {
      attemptBuckets.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    } else {
      entry.count += 1;
    }
  }
  function clearFailedAttempts(key) {
    attemptBuckets.delete(key);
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
  function devCorsMiddleware(req, res, next) {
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
        "Content-Type, Authorization, X-Requested-With, x-api-key, x-gateway-admin-key, x-idempotency-key, x-request-id"
      );
      res.setHeader("Access-Control-Max-Age", "600");
    }
    if (req.method === "OPTIONS") {
      return res.status(204).end();
    }
    next();
  }
  function requireApiKey(req, res, next) {
    const configuredKey = getConfiguredApiKey();
    if (configuredKey) {
      const providedRaw = req.headers["x-api-key"];
      const providedKey = typeof providedRaw === "string" ? providedRaw.trim() : "";
      if (!providedKey || !timingSafeEqualStr(providedKey, configuredKey)) {
        return res.status(401).json({
          error: "Invalid or missing API key (x-api-key header required)"
        });
      }
    }
    next();
  }
  function requireCsrfOnMutation(req, res, next) {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
      return next();
    }
    const authHeader = (req.headers.authorization || "").trim();
    if (authHeader.startsWith("Bearer ")) {
      return next();
    }
    const origin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
    const xRequested = typeof req.headers["x-requested-with"] === "string" ? req.headers["x-requested-with"].trim() : "";
    if (origin && isTrustedOrigin(origin, req)) {
      return next();
    }
    if (xRequested) {
      return next();
    }
    const cookies = parseCookies(req.headers.cookie);
    if (cookies[SESSION_COOKIE_NAME]) {
      return res.status(403).json({ error: "CSRF check failed for cookie-authenticated mutation." });
    }
    return next();
  }
  function extractTokenFromRequest(req) {
    const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization.trim() : "";
    if (authHeader.toLowerCase().startsWith("bearer ")) {
      const token = authHeader.slice(7).trim();
      if (token) return { token, source: "bearer" };
    }
    const cookies = parseCookies(req.headers.cookie);
    if (cookies[SESSION_COOKIE_NAME]) {
      return { token: cookies[SESSION_COOKIE_NAME], source: "cookie" };
    }
    return { token: "", source: "none" };
  }
  function resolveActiveSession(req) {
    const { token } = extractTokenFromRequest(req);
    if (!token) return null;
    const payload = verifySignedToken(token, ["session"]);
    if (!payload) return null;
    const now = nowFn();
    const record = state.sessions.find((s) => s.id === payload.sid);
    if (!record || record.revokedAt !== null || now > record.expiresAt) {
      return null;
    }
    record.lastUsedAt = now;
    return { payload, record };
  }
  function issueFullSession(req, res, email) {
    const now = nowFn();
    const sid = crypto.randomBytes(16).toString("hex");
    const expiresAt = now + SESSION_TTL_MS;
    const record = {
      id: sid,
      email,
      createdAt: now,
      expiresAt,
      lastUsedAt: now,
      userAgent: String(req.headers["user-agent"] || "Unknown").slice(0, 120),
      ipHint: maskIpHint(req),
      revokedAt: null
    };
    state.sessions.unshift(record);
    saveState();
    const sessionToken = signPayload({
      typ: "session",
      sid,
      email,
      iat: now,
      exp: expiresAt
    });
    const isHttps = req.secure || String(req.headers["x-forwarded-proto"] || "").toLowerCase().includes("https");
    res.cookie(SESSION_COOKIE_NAME, sessionToken, {
      httpOnly: true,
      secure: isHttps,
      sameSite: isHttps ? "none" : "lax",
      partitioned: isHttps ? true : void 0,
      maxAge: SESSION_TTL_MS,
      path: "/"
    });
    return { sessionToken, session: record };
  }
  function resolveGatewayAdminKey(req) {
    const raw = req.headers["x-gateway-admin-key"];
    const provided = typeof raw === "string" ? raw.trim() : "";
    if (!provided) return { valid: false };
    if (options.gateway) {
      return options.gateway.store.verifyAdminKey(provided);
    }
    const configuredAdminKey = (env.GATEWAY_ADMIN_KEY || "").trim();
    if (!configuredAdminKey) return { valid: false };
    if (timingSafeEqualStr(provided, configuredAdminKey)) {
      return { valid: true, method: "env" };
    }
    return { valid: false };
  }
  function verifyGatewayAdminKey(req) {
    return resolveGatewayAdminKey(req).valid;
  }
  function requireOwnerSession(req, res, next) {
    const active = resolveActiveSession(req);
    if (!active) {
      return res.status(401).json({
        error: "Developer owner authentication required.",
        code: "AUTH_REQUIRED"
      });
    }
    req.devSession = active.record;
    next();
  }
  function requireGatewayAccess(req, res, next) {
    const active = resolveActiveSession(req);
    if (active) {
      req.devSession = active.record;
      req.gatewayAuthMethod = "owner_session";
      return next();
    }
    const keyRes = resolveGatewayAdminKey(req);
    if (keyRes.valid) {
      req.gatewayAuthMethod = keyRes.method;
      return next();
    }
    return res.status(401).json({
      error: "Gateway admin authentication required (owner session or valid x-gateway-admin-key).",
      code: "GATEWAY_AUTH_REQUIRED"
    });
  }
  const router = express.Router();
  router.use(devCorsMiddleware);
  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("Pragma", "no-cache");
    next();
  });
  router.use((req, res, next) => {
    if (req.path.startsWith("/gateway") && verifyGatewayAdminKey(req)) {
      return next();
    }
    return requireApiKey(req, res, next);
  });
  router.use(requireCsrfOnMutation);
  router.get("/status", (req, res) => {
    const creds = getEffectiveOwnerCredentials();
    const active = resolveActiveSession(req);
    const activeCount = state.sessions.filter((s) => s.revokedAt === null && s.expiresAt > nowFn()).length;
    return res.json({
      ready: validation.ready,
      authRequired: true,
      needsInitialSetup: creds.source === "unconfigured",
      enrolled: isEnrolled(),
      authenticated: Boolean(active),
      activeSessionsCount: activeCount,
      apiKeyProtectionEnabled: Boolean(getConfiguredApiKey()),
      persistenceMode: getPersistenceMode(),
      gatewayEnabled: Boolean(options.gateway)
    });
  });
  router.post("/claim", (req, res) => {
    if ((env.DEV_OWNER_PASSWORD_HASH || "").trim()) {
      return res.status(409).json({
        error: "Owner credentials are already locked by server configuration."
      });
    }
    if (state.claimedPasswordHash) {
      return res.status(409).json({
        error: "Owner account has already been claimed on this server."
      });
    }
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: "Valid owner email is required." });
    }
    const configuredEmail = (env.DEV_OWNER_EMAIL || "").trim().toLowerCase();
    if (configuredEmail && !timingSafeEqualStr(email, configuredEmail)) {
      return res.status(403).json({ error: "Email does not match configured owner email." });
    }
    if (password.length < 10) {
      return res.status(400).json({ error: "Password must be at least 10 characters." });
    }
    state.claimedOwnerEmail = email;
    state.claimedPasswordHash = hashPasswordScrypt(password);
    saveState();
    const now = nowFn();
    const challengeToken = signPayload({
      typ: "pre_enroll",
      sid: crypto.randomBytes(12).toString("hex"),
      email,
      iat: now,
      exp: now + CHALLENGE_TTL_MS
    });
    return res.json({
      claimed: true,
      nextStep: "totp_enroll",
      challengeToken
    });
  });
  router.post("/login", (req, res) => {
    const emailInput = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const passwordInput = typeof req.body?.password === "string" ? req.body.password : "";
    const rateKey = getRateLimitKey(req, "login", emailInput);
    const limit = checkRateLimit(rateKey);
    if (!limit.allowed) {
      res.setHeader("Retry-After", String(limit.retryAfterSec));
      return res.status(429).json({
        error: `Too many login attempts. Retry in ${limit.retryAfterSec}s.`
      });
    }
    const creds = getEffectiveOwnerCredentials();
    if (!creds.email || !creds.passwordHash) {
      return res.status(503).json({
        error: "Owner credentials are not configured yet. Complete initial setup first.",
        needsInitialSetup: true
      });
    }
    const emailMatch = timingSafeEqualStr(emailInput, creds.email);
    const passMatch = verifyPasswordScrypt(passwordInput, creds.passwordHash);
    if (!emailMatch || !passMatch) {
      recordFailedAttempt(rateKey);
      return res.status(401).json({ error: "Invalid owner email or password." });
    }
    clearFailedAttempts(rateKey);
    const now = nowFn();
    const enrolled = isEnrolled();
    const challengeToken = signPayload({
      typ: enrolled ? "pending_totp" : "pre_enroll",
      sid: crypto.randomBytes(12).toString("hex"),
      email: creds.email,
      iat: now,
      exp: now + CHALLENGE_TTL_MS
    });
    return res.json({
      nextStep: enrolled ? "totp_verify" : "totp_enroll",
      enrolled,
      challengeToken,
      expiresAt: now + CHALLENGE_TTL_MS
    });
  });
  router.post("/totp/enroll", async (req, res) => {
    if (isEnrolled()) {
      return res.status(409).json({
        error: "TOTP authenticator is already enrolled for this owner account."
      });
    }
    const challengeToken = typeof req.body?.challengeToken === "string" ? req.body.challengeToken.trim() : "";
    const challenge = verifySignedToken(challengeToken, ["pre_enroll"]);
    if (!challenge) {
      return res.status(401).json({ error: "Valid pre-enrollment login challenge is required." });
    }
    const code = typeof req.body?.code === "string" ? req.body.code.trim() : "";
    if (!code) {
      let secretBase32 = state.pendingEncryptedTotpSecret ? decryptText(state.pendingEncryptedTotpSecret, totpKey) : "";
      if (!secretBase32) {
        secretBase32 = encodeBase32(crypto.randomBytes(20));
        state.pendingEncryptedTotpSecret = encryptText(secretBase32, totpKey);
        saveState();
      }
      const otpauthUrl = `otpauth://totp/${encodeURIComponent("OmniDrop")}:${encodeURIComponent(
        challenge.email
      )}?secret=${secretBase32}&issuer=${encodeURIComponent("OmniDrop")}&algorithm=SHA1&digits=6&period=30`;
      const qrCodeDataUrl = await QRCode.toDataURL(otpauthUrl, {
        width: 220,
        margin: 1,
        color: { dark: "#000000", light: "#FFFFFF" }
      });
      return res.json({
        pending: true,
        qrCodeDataUrl,
        manualEntryKey: secretBase32
      });
    }
    const rateKey = getRateLimitKey(req, "totp_enroll", challenge.email);
    const limit = checkRateLimit(rateKey);
    if (!limit.allowed) {
      res.setHeader("Retry-After", String(limit.retryAfterSec));
      return res.status(429).json({
        error: `Too many TOTP attempts. Retry in ${limit.retryAfterSec}s.`
      });
    }
    const pendingSecret = state.pendingEncryptedTotpSecret ? decryptText(state.pendingEncryptedTotpSecret, totpKey) : "";
    if (!pendingSecret) {
      return res.status(400).json({ error: "Request QR enrollment setup first." });
    }
    const check = verifyTotpCode(pendingSecret, code, nowFn(), null);
    if (!check.valid) {
      recordFailedAttempt(rateKey);
      return res.status(401).json({ error: "Invalid 6-digit authenticator code." });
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
      recoveryCodes: plaintextCodes
    });
  });
  router.post("/totp/verify", (req, res) => {
    const challengeToken = typeof req.body?.challengeToken === "string" ? req.body.challengeToken.trim() : "";
    const challenge = verifySignedToken(challengeToken, ["pending_totp"]);
    if (!challenge) {
      return res.status(401).json({ error: "Session verification challenge expired or invalid." });
    }
    const rateKey = getRateLimitKey(req, "totp_verify", challenge.email);
    const limit = checkRateLimit(rateKey);
    if (!limit.allowed) {
      res.setHeader("Retry-After", String(limit.retryAfterSec));
      return res.status(429).json({
        error: `Too many verification attempts. Retry in ${limit.retryAfterSec}s.`
      });
    }
    const secretBase32 = state.encryptedTotpSecret ? decryptText(state.encryptedTotpSecret, totpKey) : "";
    if (!secretBase32) {
      return res.status(400).json({ error: "TOTP authenticator is not enrolled." });
    }
    const code = typeof req.body?.code === "string" ? req.body.code.trim() : "";
    const check = verifyTotpCode(secretBase32, code, nowFn(), state.lastAcceptedTotpStep);
    if (!check.valid) {
      recordFailedAttempt(rateKey);
      return res.status(401).json({ error: "Invalid or already-used 6-digit TOTP code." });
    }
    clearFailedAttempts(rateKey);
    state.lastAcceptedTotpStep = check.matchedStep;
    saveState();
    const { sessionToken, session } = issueFullSession(req, res, challenge.email);
    return res.json({
      authenticated: true,
      sessionToken,
      sessionId: session.id,
      expiresAt: session.expiresAt
    });
  });
  router.post("/recovery", (req, res) => {
    const challengeToken = typeof req.body?.challengeToken === "string" ? req.body.challengeToken.trim() : "";
    const challenge = verifySignedToken(challengeToken, ["pending_totp"]);
    if (!challenge) {
      return res.status(401).json({ error: "Login challenge expired or invalid." });
    }
    const rateKey = getRateLimitKey(req, "recovery", challenge.email);
    const limit = checkRateLimit(rateKey);
    if (!limit.allowed) {
      res.setHeader("Retry-After", String(limit.retryAfterSec));
      return res.status(429).json({
        error: `Too many recovery attempts. Retry in ${limit.retryAfterSec}s.`
      });
    }
    const normalized = normalizeRecoveryCode(
      typeof req.body?.recoveryCode === "string" ? req.body.recoveryCode : ""
    );
    if (!normalized) {
      return res.status(400).json({ error: "Recovery code is required." });
    }
    const matched = state.recoveryCodes.find((rec) => {
      if (rec.usedAt !== null) return false;
      const computed = hashRecoveryCode(normalized, rec.salt);
      return timingSafeEqualStr(computed, rec.hash);
    });
    if (!matched) {
      recordFailedAttempt(rateKey);
      return res.status(401).json({ error: "Invalid or already used recovery code." });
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
      remainingRecoveryCodes: remainingCodes
    });
  });
  const handleCheckSession = (req, res) => {
    const active = resolveActiveSession(req);
    if (!active) {
      return res.status(401).json({ authenticated: false, error: "Not authenticated" });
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
        lastUsedAt: active.record.lastUsedAt
      },
      activeSessionsCount,
      remainingRecoveryCodes,
      persistenceMode: getPersistenceMode()
    });
  };
  router.get("/session", handleCheckSession);
  router.get("/verify", handleCheckSession);
  router.post("/logout", requireOwnerSession, (req, res) => {
    const devSession = req.devSession;
    if (devSession) {
      devSession.revokedAt = nowFn();
      saveState();
    }
    res.clearCookie(SESSION_COOKIE_NAME, { path: "/" });
    return res.json({ authenticated: false, loggedOut: true });
  });
  router.get("/sessions", requireOwnerSession, (req, res) => {
    const now = nowFn();
    const current = req.devSession;
    const sessions = state.sessions.filter((s) => s.revokedAt === null && s.expiresAt > now).map((s) => ({
      id: s.id,
      createdAt: s.createdAt,
      expiresAt: s.expiresAt,
      lastUsedAt: s.lastUsedAt,
      userAgent: s.userAgent,
      ipHint: s.ipHint,
      isCurrent: current ? s.id === current.id : false
    }));
    return res.json({ sessions });
  });
  router.post("/sessions/revoke", requireOwnerSession, (req, res) => {
    const sessionId = typeof req.body?.sessionId === "string" ? req.body.sessionId.trim() : "";
    if (!sessionId) {
      return res.status(400).json({ error: "sessionId is required" });
    }
    const target = state.sessions.find((s) => s.id === sessionId);
    if (!target) {
      return res.status(404).json({ error: "Session not found" });
    }
    target.revokedAt = nowFn();
    saveState();
    return res.json({ revoked: true, sessionId });
  });
  router.post("/sessions/revoke-all", requireOwnerSession, (req, res) => {
    const current = req.devSession;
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
      res.clearCookie(SESSION_COOKIE_NAME, { path: "/" });
    }
    return res.json({ revokedCount: count });
  });
  router.post("/recovery-codes/regenerate", requireOwnerSession, (req, res) => {
    const code = typeof req.body?.code === "string" ? req.body.code.trim() : "";
    const secretBase32 = state.encryptedTotpSecret ? decryptText(state.encryptedTotpSecret, totpKey) : "";
    if (!secretBase32) {
      return res.status(400).json({ error: "TOTP is not enrolled." });
    }
    const check = verifyTotpCode(secretBase32, code, nowFn(), state.lastAcceptedTotpStep);
    if (!check.valid) {
      return res.status(401).json({ error: "Valid 6-digit TOTP code required to regenerate recovery codes." });
    }
    const { plaintextCodes, records } = createRecoveryCodeBatch();
    state.lastAcceptedTotpStep = check.matchedStep;
    state.recoveryCodes = records;
    saveState();
    return res.json({ recoveryCodes: plaintextCodes });
  });
  router.get("/diagnostics", requireOwnerSession, (_req, res) => {
    const ytdlpConfigured = options.ytdlpBinPath ? options.ytdlpBinPath === "yt-dlp" || fs.existsSync(options.ytdlpBinPath) : false;
    const providerStats = options.diagnosticsProvider?.getStats?.() || {};
    return res.json({
      ok: true,
      authRequired: true,
      server: {
        nodeVersion: process.version,
        platform: process.platform,
        uptimeSeconds: Math.floor(process.uptime()),
        environment: env.NODE_ENV || "development",
        memoryRssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
        ytdlpReady: ytdlpConfigured,
        apiKeyProtectionEnabled: Boolean(getConfiguredApiKey()),
        gatewayEnabled: Boolean(options.gateway),
        ...providerStats
      },
      gateway: options.gateway ? {
        summary: options.gateway.store.getGatewaySummary(),
        servers: options.gateway.store.getPublicServers(),
        settings: options.gateway.store.getPublicSettings()
      } : void 0
    });
  });
  if (options.gateway) {
    const gw = options.gateway;
    router.get("/gateway/overview", requireGatewayAccess, (_req, res) => {
      return res.json({
        summary: gw.store.getGatewaySummary(),
        servers: gw.store.getPublicServers(),
        settings: gw.store.getPublicSettings(),
        persistence: {
          mode: gw.store.meta.hasPersistentDisk ? "persistent_disk" : "ephemeral",
          writable: gw.store.meta.persistenceWritable
        }
      });
    });
    router.get("/gateway/servers", requireGatewayAccess, (_req, res) => {
      return res.json({
        summary: gw.store.getGatewaySummary(),
        servers: gw.store.getPublicServers()
      });
    });
    router.post("/gateway/servers/check-all", requireGatewayAccess, async (_req, res) => {
      const servers = await gw.health.checkAllServers({ force: true });
      return res.json({
        servers,
        summary: gw.store.getGatewaySummary()
      });
    });
    router.post("/gateway/servers/:id/check", requireGatewayAccess, async (req, res) => {
      const id = String(req.params.id || "").trim();
      if (!isValidWorkerId(id)) {
        return res.status(404).json({ error: "Unknown worker node id" });
      }
      const server = await gw.health.checkServer(id, { force: true });
      return res.json({
        server,
        summary: gw.store.getGatewaySummary()
      });
    });
    router.post("/gateway/servers/:id", requireGatewayAccess, (req, res) => {
      const id = String(req.params.id || "").trim();
      if (!isValidWorkerId(id)) {
        return res.status(404).json({ error: "Unknown worker node id" });
      }
      try {
        const updated = gw.store.updateServer(id, {
          name: typeof req.body?.name === "string" ? req.body.name : void 0,
          url: typeof req.body?.url === "string" ? req.body.url : void 0,
          apiKey: typeof req.body?.apiKey === "string" ? req.body.apiKey : void 0,
          clearApiKey: Boolean(req.body?.clearApiKey),
          enabled: typeof req.body?.enabled === "boolean" ? req.body.enabled : void 0,
          priority: typeof req.body?.priority === "number" ? req.body.priority : void 0,
          maxConcurrentRequests: typeof req.body?.maxConcurrentRequests === "number" ? req.body.maxConcurrentRequests : void 0
        });
        return res.json({
          server: updated,
          summary: gw.store.getGatewaySummary()
        });
      } catch (err) {
        return res.status(400).json({
          error: err instanceof Error ? err.message : "Invalid server configuration"
        });
      }
    });
    router.post("/gateway/settings", requireGatewayAccess, (req, res) => {
      const nextSettings = gw.store.updateSettings(req.body || {});
      gw.onSettingsUpdated?.();
      return res.json({
        settings: nextSettings,
        summary: gw.store.getGatewaySummary()
      });
    });
    router.get("/gateway/config-bundle", requireGatewayAccess, (_req, res) => {
      return res.json({
        instanceId: gw.store.meta.instanceId,
        bundle: gw.store.exportEncryptedSyncBundle(),
        exportedAt: nowFn()
      });
    });
    router.post("/gateway/config-bundle", requireGatewayAccess, async (req, res) => {
      const bundle = typeof req.body?.bundle === "string" ? req.body.bundle.trim() : "";
      if (!bundle) {
        return res.status(400).json({ error: "Encrypted config bundle is required." });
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
          summary: gw.store.getGatewaySummary()
        });
      } catch (err) {
        return res.status(400).json({
          error: err instanceof Error ? err.message : "Failed to import encrypted config bundle"
        });
      }
    });
  }
  router.use((_req, res) => {
    return res.status(404).json({ error: "Not found" });
  });
  return {
    router,
    validation,
    devCorsMiddleware,
    requireGatewayAccess,
    resolveActiveSession
  };
}

// server/gateway/crypto.ts
import crypto2 from "node:crypto";
import net from "node:net";
function deriveGatewayKey(env = process.env, options = {}) {
  const gwRaw = (env.GATEWAY_CONFIG_KEY || "").trim();
  if (gwRaw) {
    if (/^[0-9a-fA-F]{64}$/.test(gwRaw)) {
      return { key: Buffer.from(gwRaw, "hex"), source: "GATEWAY_CONFIG_KEY" };
    }
    return {
      key: crypto2.createHash("sha256").update(`omnidrop-gw-cfg:${gwRaw}`, "utf8").digest(),
      source: "GATEWAY_CONFIG_KEY"
    };
  }
  if (options.requireConfigKeyInProduction && env.NODE_ENV === "production") {
    throw new Error(
      "GATEWAY_CONFIG_KEY is required in production so worker API keys remain decryptable across restarts and shared Gateway A/B instances."
    );
  }
  const totpRaw = (env.DEV_TOTP_ENCRYPTION_KEY || "").trim();
  if (totpRaw) {
    return {
      key: crypto2.createHmac("sha256", totpRaw).update("omnidrop-gateway-worker-key-v1").digest(),
      source: "DEV_TOTP_ENCRYPTION_KEY"
    };
  }
  const sessionRaw = (env.DEV_SESSION_SECRET || "").trim();
  if (sessionRaw) {
    return {
      key: crypto2.createHmac("sha256", sessionRaw).update("omnidrop-gateway-worker-key-v1").digest(),
      source: "DEV_SESSION_SECRET"
    };
  }
  return {
    key: crypto2.randomBytes(32),
    source: "ephemeral"
  };
}
function encryptGatewaySecret(plaintext, key) {
  const clean = plaintext.trim();
  if (!clean) return "";
  const iv = crypto2.randomBytes(12);
  const cipher = crypto2.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(clean, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`;
}
function decryptGatewaySecret(payload, key) {
  if (!payload || !payload.startsWith("v1:")) return "";
  const parts = payload.split(":");
  if (parts.length !== 4) return "";
  try {
    const iv = Buffer.from(parts[1], "base64");
    const tag = Buffer.from(parts[2], "base64");
    const cipherBytes = Buffer.from(parts[3], "base64");
    if (iv.length !== 12 || tag.length !== 16) return "";
    const decipher = crypto2.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(cipherBytes), decipher.final()]);
    return decrypted.toString("utf8");
  } catch {
    return "";
  }
}
function encryptGatewayBundle(payload, key) {
  const serialized = JSON.stringify(payload);
  return encryptGatewaySecret(serialized, key);
}
function decryptGatewayBundle(bundle, key) {
  const plain = decryptGatewaySecret(bundle, key);
  if (!plain) return null;
  try {
    return JSON.parse(plain);
  } catch {
    return null;
  }
}
function maskApiKeyHint(plaintext) {
  const clean = plaintext.trim();
  if (!clean) return "";
  if (clean.length <= 4) return "\u2022\u2022\u2022\u2022";
  return `\u2022\u2022\u2022\u2022${clean.slice(-4)}`;
}
function timingSafeMatch(provided, expected) {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto2.timingSafeEqual(a, b);
}
function isPrivateOrLoopbackIPv4(ip) {
  const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 0) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}
function isPrivateOrLoopbackIPv6(ip) {
  const normalized = ip.toLowerCase();
  if (normalized === "::1" || normalized === "::") return true;
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
  if (normalized.startsWith("fe80:")) return true;
  if (normalized.startsWith("::ffff:")) {
    const v4 = normalized.slice(7);
    if (net.isIPv4(v4)) return isPrivateOrLoopbackIPv4(v4);
  }
  return false;
}
function normalizeAndValidateWorkerUrl(rawUrl, options = {}) {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return "";
  const withScheme = trimmed.startsWith("http://") || trimmed.startsWith("https://") ? trimmed : `https://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error("Invalid worker URL format");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Worker URL must use http:// or https://");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Worker URL must not contain embedded credentials");
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) {
    throw new Error("Worker URL hostname is required");
  }
  if (host === "169.254.169.254" || host === "metadata.google.internal" || host === "metadata.goog") {
    throw new Error("Worker URL cannot target cloud metadata endpoints");
  }
  if (!options.allowPrivateWorkers) {
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
      throw new Error("Worker URL cannot target localhost or local addresses");
    }
    const ipVersion = net.isIP(host);
    if (ipVersion === 4 && isPrivateOrLoopbackIPv4(host)) {
      throw new Error("Worker URL cannot target private or loopback IPv4 ranges");
    }
    if (ipVersion === 6 && isPrivateOrLoopbackIPv6(host)) {
      throw new Error("Worker URL cannot target private or loopback IPv6 ranges");
    }
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

// server/gateway/store.ts
import fs2 from "node:fs";
import path2 from "node:path";

// server/gateway/adminKey.ts
import crypto3 from "node:crypto";
var DEFAULT_ADMIN_KEY_GRACE_MS = 24 * 60 * 60 * 1e3;
function createEmptyAdminKeyState() {
  return {
    version: 1,
    primaryVerifier: null,
    previousVerifier: null,
    rotatedAt: null,
    revokedEnvDigests: []
  };
}
function generateGatewayAdminKeyMaterial() {
  return crypto3.randomBytes(32).toString("hex");
}
function deriveAdminKeyId(plaintextKey) {
  const digest = crypto3.createHash("sha256").update(`omnidrop-gw-admin-id:${plaintextKey.trim()}`, "utf8").digest("hex").slice(0, 8);
  return `k_${digest}`;
}
function digestEnvAdminKey(plaintextKey) {
  return crypto3.createHash("sha256").update(`omnidrop-gw-env:${plaintextKey.trim()}`, "utf8").digest("hex");
}
function hashGatewayAdminKeyVerifier(plaintextKey) {
  const clean = plaintextKey.trim();
  if (!clean) {
    throw new Error("Cannot hash an empty Gateway Admin Key.");
  }
  const salt = crypto3.randomBytes(16);
  const derived = crypto3.scryptSync(clean, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString("hex")}$${derived.toString("hex")}`;
}
function verifyGatewayAdminKeyVerifier(plaintextKey, encodedHash) {
  const cleanKey = (plaintextKey || "").trim();
  const cleanHash = (encodedHash || "").trim();
  if (!cleanKey || !cleanHash) return false;
  const parts = cleanHash.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  try {
    const salt = Buffer.from(parts[1], "hex");
    const expected = Buffer.from(parts[2], "hex");
    if (salt.length < 8 || expected.length !== 64) return false;
    const derived = crypto3.scryptSync(cleanKey, salt, 64, { N: 16384, r: 8, p: 1 });
    return crypto3.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}
function sanitizeVerifier(raw) {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw;
  const keyId = typeof obj.keyId === "string" && obj.keyId.trim() ? obj.keyId.trim().slice(0, 24) : "";
  const verifierHash = typeof obj.verifierHash === "string" && obj.verifierHash.trim().startsWith("scrypt$") ? obj.verifierHash.trim() : "";
  const createdAt = typeof obj.createdAt === "number" && Number.isFinite(obj.createdAt) ? obj.createdAt : Date.now();
  const expiresAt = typeof obj.expiresAt === "number" && Number.isFinite(obj.expiresAt) ? obj.expiresAt : null;
  if (!keyId || !verifierHash) return null;
  return { keyId, verifierHash, createdAt, expiresAt };
}
function sanitizeAdminKeyState(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== "object") {
    return createEmptyAdminKeyState();
  }
  const obj = raw;
  const primaryVerifier = sanitizeVerifier(obj.primaryVerifier);
  let previousVerifier = sanitizeVerifier(obj.previousVerifier);
  if (previousVerifier && previousVerifier.expiresAt !== null && nowMs > previousVerifier.expiresAt) {
    previousVerifier = null;
  }
  const rotatedAt = typeof obj.rotatedAt === "number" && Number.isFinite(obj.rotatedAt) ? obj.rotatedAt : null;
  const revokedEnvDigests = Array.isArray(obj.revokedEnvDigests) ? obj.revokedEnvDigests.filter((d) => typeof d === "string" && /^[0-9a-f]{64}$/i.test(d)).slice(-16) : [];
  return {
    version: 1,
    primaryVerifier,
    previousVerifier,
    rotatedAt,
    revokedEnvDigests
  };
}
function isEnvKeyActive(envAdminKey, state) {
  const clean = envAdminKey.trim();
  if (!clean) return false;
  const digest = digestEnvAdminKey(clean);
  return !state.revokedEnvDigests.includes(digest);
}
function isAdminKeyConfiguredInState(options) {
  const { state, envAdminKey, now } = options;
  if (state.primaryVerifier) return true;
  if (isEnvKeyActive(envAdminKey, state)) return true;
  if (state.previousVerifier && (state.previousVerifier.expiresAt === null || now <= state.previousVerifier.expiresAt)) {
    return true;
  }
  return false;
}
function verifyAdminKeyAgainstState(options) {
  const provided = (options.provided || "").trim();
  if (!provided) return { valid: false };
  const { state, envAdminKey, now } = options;
  const cleanEnv = (envAdminKey || "").trim();
  if (state.primaryVerifier && verifyGatewayAdminKeyVerifier(provided, state.primaryVerifier.verifierHash)) {
    return {
      valid: true,
      method: "primary_verifier",
      keyId: state.primaryVerifier.keyId
    };
  }
  if (isEnvKeyActive(cleanEnv, state) && timingSafeMatch(provided, cleanEnv)) {
    const isSuperseded = Boolean(state.primaryVerifier) && !verifyGatewayAdminKeyVerifier(cleanEnv, state.primaryVerifier.verifierHash);
    return {
      valid: true,
      method: isSuperseded ? "superseded_env" : "env",
      keyId: deriveAdminKeyId(cleanEnv)
    };
  }
  if (state.previousVerifier && (state.previousVerifier.expiresAt === null || now <= state.previousVerifier.expiresAt) && verifyGatewayAdminKeyVerifier(provided, state.previousVerifier.verifierHash)) {
    return {
      valid: true,
      method: "previous_verifier",
      keyId: state.previousVerifier.keyId
    };
  }
  return { valid: false };
}
function computeGatewayAdminKeyStatus(options) {
  const { state, now, authMethodUsed } = options;
  const cleanEnv = (options.envAdminKey || "").trim();
  const envConfigured = isEnvKeyActive(cleanEnv, state);
  const verifierConfigured = Boolean(state.primaryVerifier);
  const configured = isAdminKeyConfiguredInState({ state, envAdminKey: cleanEnv, now });
  const previousGraceValid = Boolean(
    state.previousVerifier && (state.previousVerifier.expiresAt === null || now <= state.previousVerifier.expiresAt)
  );
  let envMatchesPrimary = false;
  if (verifierConfigured && cleanEnv) {
    envMatchesPrimary = verifyGatewayAdminKeyVerifier(cleanEnv, state.primaryVerifier.verifierHash);
  } else if (!verifierConfigured && envConfigured) {
    envMatchesPrimary = true;
  }
  const envNeedsUpdate = verifierConfigured && !envMatchesPrimary;
  const activeKeyId = state.primaryVerifier ? state.primaryVerifier.keyId : envConfigured ? deriveAdminKeyId(cleanEnv) : null;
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
    previousKeyExpiresAt: previousGraceValid ? state.previousVerifier?.expiresAt ?? null : null,
    authMethodUsed
  };
}
function bootstrapAdminKeyInState(options) {
  const { state, envAdminKey, now } = options;
  if (isAdminKeyConfiguredInState({ state, envAdminKey, now })) {
    throw new Error("Gateway Admin Key is already configured. Use authenticated rotation instead.");
  }
  const plaintextKey = generateGatewayAdminKeyMaterial();
  const keyId = deriveAdminKeyId(plaintextKey);
  const verifierHash = hashGatewayAdminKeyVerifier(plaintextKey);
  const nextState = {
    version: 1,
    primaryVerifier: {
      keyId,
      verifierHash,
      createdAt: now,
      expiresAt: null
    },
    previousVerifier: null,
    rotatedAt: null,
    revokedEnvDigests: [...state.revokedEnvDigests]
  };
  return { plaintextKey, keyId, createdAt: now, nextState };
}
function rotateAdminKeyInState(options) {
  const { state, envAdminKey, now, graceWindowMs = DEFAULT_ADMIN_KEY_GRACE_MS } = options;
  const cleanEnv = (envAdminKey || "").trim();
  const graceUntil = now + Math.max(6e4, graceWindowMs);
  let nextPrevious = null;
  if (state.primaryVerifier) {
    nextPrevious = {
      keyId: state.primaryVerifier.keyId,
      verifierHash: state.primaryVerifier.verifierHash,
      createdAt: state.primaryVerifier.createdAt,
      expiresAt: graceUntil
    };
  } else if (isEnvKeyActive(cleanEnv, state)) {
    nextPrevious = {
      keyId: deriveAdminKeyId(cleanEnv),
      verifierHash: hashGatewayAdminKeyVerifier(cleanEnv),
      createdAt: now,
      expiresAt: graceUntil
    };
  }
  const plaintextKey = generateGatewayAdminKeyMaterial();
  const keyId = deriveAdminKeyId(plaintextKey);
  const verifierHash = hashGatewayAdminKeyVerifier(plaintextKey);
  const nextState = {
    version: 1,
    primaryVerifier: {
      keyId,
      verifierHash,
      createdAt: now,
      expiresAt: null
    },
    previousVerifier: nextPrevious,
    rotatedAt: now,
    revokedEnvDigests: [...state.revokedEnvDigests]
  };
  return {
    plaintextKey,
    keyId,
    createdAt: now,
    rotatedAt: now,
    previousKeyGraceUntil: nextPrevious ? graceUntil : null,
    nextState
  };
}
function revokePreviousAdminKeyInState(options) {
  const { state, envAdminKey, authMethodUsed } = options;
  if (authMethodUsed === "previous_verifier" || authMethodUsed === "superseded_env") {
    throw new Error(
      "Authenticate with your newly generated Gateway Admin Key before revoking the previous key so you do not lock yourself out."
    );
  }
  const revoked = [...state.revokedEnvDigests];
  const cleanEnv = (envAdminKey || "").trim();
  if (cleanEnv && state.primaryVerifier && !verifyGatewayAdminKeyVerifier(cleanEnv, state.primaryVerifier.verifierHash)) {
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
    revokedEnvDigests: revoked.slice(-16)
  };
}

// server/gateway/store.ts
var DEFAULT_GATEWAY_SETTINGS = {
  healthCheckIntervalMs: 3e4,
  connectTimeoutMs: 1e4,
  responseTimeoutMs: 45e3,
  failoverEnabled: true,
  maxRetryAttempts: 4,
  routingStrategy: "adaptive",
  circuitBreakerThreshold: 3,
  circuitCooldownMs: 3e4,
  halfOpenMaxProbes: 1,
  halfOpenSuccessThreshold: 2,
  requestDeadlineMs: 12e4,
  retryBaseDelayMs: 60,
  retryMaxDelayMs: 800,
  perWorkerMaxConcurrent: 0
};
function createInitialRuntime() {
  return {
    healthStatus: "disabled",
    circuitState: "closed",
    activeRequests: 0,
    halfOpenInFlight: 0,
    workerActiveDownloads: null,
    workerMaxDownloads: null,
    workerActiveInfo: null,
    workerMaxInfo: null,
    lastSuccessfulHealthCheck: null,
    lastFailureAt: null,
    lastCheckedAt: null,
    lastLatencyMs: null,
    avgResponseTimeMs: null,
    requestCount: 0,
    successCount: 0,
    errorCount: 0,
    consecutiveFailures: 0,
    consecutiveSuccesses: 0,
    circuitOpenUntil: null,
    lastErrorCode: null,
    lastErrorReason: null,
    healthHistory: []
  };
}
function sanitizeStrategy(raw, fallback) {
  if (raw === "adaptive" || raw === "latency" || raw === "least_loaded" || raw === "round_robin" || raw === "priority") {
    return raw;
  }
  return fallback;
}
function sanitizeGatewaySettings(raw, base = DEFAULT_GATEWAY_SETTINGS) {
  const clamp = (val, fallback, min, max) => {
    const num = typeof val === "number" ? val : Number(val);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.round(num)));
  };
  return {
    healthCheckIntervalMs: clamp(raw?.healthCheckIntervalMs, base.healthCheckIntervalMs, 1e3, 3e5),
    connectTimeoutMs: clamp(raw?.connectTimeoutMs, base.connectTimeoutMs, 200, 6e4),
    responseTimeoutMs: clamp(raw?.responseTimeoutMs, base.responseTimeoutMs, 500, 3e5),
    failoverEnabled: typeof raw?.failoverEnabled === "boolean" ? raw.failoverEnabled : base.failoverEnabled,
    maxRetryAttempts: clamp(raw?.maxRetryAttempts, base.maxRetryAttempts, 1, 4),
    routingStrategy: sanitizeStrategy(raw?.routingStrategy, base.routingStrategy),
    circuitBreakerThreshold: clamp(raw?.circuitBreakerThreshold, base.circuitBreakerThreshold, 1, 10),
    circuitCooldownMs: clamp(raw?.circuitCooldownMs, base.circuitCooldownMs, 500, 6e5),
    halfOpenMaxProbes: clamp(raw?.halfOpenMaxProbes, base.halfOpenMaxProbes, 1, 5),
    halfOpenSuccessThreshold: clamp(raw?.halfOpenSuccessThreshold, base.halfOpenSuccessThreshold, 1, 5),
    requestDeadlineMs: clamp(raw?.requestDeadlineMs, base.requestDeadlineMs, 1e3, 3e5),
    retryBaseDelayMs: clamp(raw?.retryBaseDelayMs, base.retryBaseDelayMs, 0, 5e3),
    retryMaxDelayMs: clamp(raw?.retryMaxDelayMs, base.retryMaxDelayMs, 0, 1e4),
    perWorkerMaxConcurrent: clamp(raw?.perWorkerMaxConcurrent, base.perWorkerMaxConcurrent, 0, 100)
  };
}
function parseBoolEnv(val, fallback) {
  if (!val) return fallback;
  const low = val.trim().toLowerCase();
  if (low === "false" || low === "0" || low === "no" || low === "off") return false;
  if (low === "true" || low === "1" || low === "yes" || low === "on") return true;
  return fallback;
}
function createGatewayStore(options = {}) {
  const env = options.env || process.env;
  const nowFn = options.nowFn || (() => Date.now());
  const allowPrivateWorkers = options.allowPrivateWorkers ?? (env.GATEWAY_ALLOW_PRIVATE_WORKERS === "true" || env.NODE_ENV === "test");
  const instanceId = (env.GATEWAY_INSTANCE_ID || "gateway").trim().slice(0, 32) || "gateway";
  const rawStateDir = (options.stateDir || env.GATEWAY_STATE_DIR || env.DEV_AUTH_STATE_DIR || env.DEV_STATE_DIR || "").trim();
  const hasPersistentDisk = Boolean(rawStateDir);
  const stateDir = rawStateDir ? path2.resolve(rawStateDir) : path2.resolve(process.cwd(), ".omnidrop-dev-state");
  const configFilePath = path2.resolve(stateDir, "gateway-config.json");
  const keyInfo = deriveGatewayKey(env, {
    requireConfigKeyInProduction: options.requireConfigKeyInProduction
  });
  let settings = { ...DEFAULT_GATEWAY_SETTINGS };
  let adminKeyState = createEmptyAdminKeyState();
  const serversMap = /* @__PURE__ */ new Map();
  const runtimeMap = /* @__PURE__ */ new Map();
  const keyCache = /* @__PURE__ */ new Map();
  let persistenceWritable = false;
  let lastPersistenceError = null;
  let roundRobinCursor = 0;
  const normId = (id) => normalizeWorkerId(String(id));
  const MAX_SERVER_LOGS = 1e3;
  const serverLogs = [];
  const MAX_ATTRIBUTION_RECORDS = 500;
  const attributionRecords = [];
  let testingMode = {
    active: false,
    targetWorkerId: null,
    targetWorkerName: null,
    startedAt: null,
    previousStrategy: null
  };
  function makeDefaultNode(slot) {
    return {
      slot,
      id: slotToWorkerId(slot),
      name: `Worker 0${slot}`,
      url: "",
      encryptedApiKey: "",
      enabled: true,
      priority: slot,
      backendType: "node_express"
    };
  }
  function syncRuntimeStatusOnConfigChange(cfg) {
    const rt = runtimeMap.get(cfg.id) || createInitialRuntime();
    if (!cfg.enabled || !cfg.url) {
      rt.healthStatus = "disabled";
      rt.circuitState = "closed";
      rt.circuitOpenUntil = null;
      rt.consecutiveFailures = 0;
      rt.halfOpenInFlight = 0;
    } else if (rt.healthStatus === "disabled") {
      rt.healthStatus = "recovering";
      rt.circuitState = "closed";
      rt.circuitOpenUntil = null;
      rt.consecutiveFailures = 0;
      rt.consecutiveSuccesses = 0;
    }
    runtimeMap.set(cfg.id, rt);
  }
  function persistConfig() {
    try {
      fs2.mkdirSync(stateDir, { recursive: true });
      const payload = {
        version: 1,
        updatedAt: nowFn(),
        settings,
        servers: WORKER_SLOTS.map((slot) => serversMap.get(slotToWorkerId(slot)) || makeDefaultNode(slot)),
        adminKey: adminKeyState,
        testingMode: { ...testingMode },
        attributions: attributionRecords.slice(0, 100),
        logs: serverLogs.slice(0, 200)
      };
      const tmpPath = `${configFilePath}.${process.pid}.${nowFn()}.tmp`;
      fs2.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { mode: 384 });
      fs2.renameSync(tmpPath, configFilePath);
      persistenceWritable = true;
      lastPersistenceError = null;
    } catch (err) {
      persistenceWritable = false;
      lastPersistenceError = err instanceof Error ? err.message : "Failed to persist gateway config";
      console.warn(`[OmniDrop Gateway] Warning: could not persist gateway config (${lastPersistenceError}).`);
    }
  }
  function loadAndBootstrap() {
    for (const slot of WORKER_SLOTS) {
      const def = makeDefaultNode(slot);
      serversMap.set(def.id, def);
      runtimeMap.set(def.id, createInitialRuntime());
    }
    settings = sanitizeGatewaySettings({
      healthCheckIntervalMs: env.GATEWAY_HEALTH_INTERVAL_MS ? Number(env.GATEWAY_HEALTH_INTERVAL_MS) : void 0,
      connectTimeoutMs: env.GATEWAY_CONNECT_TIMEOUT_MS ? Number(env.GATEWAY_CONNECT_TIMEOUT_MS) : void 0,
      responseTimeoutMs: env.GATEWAY_RESPONSE_TIMEOUT_MS ? Number(env.GATEWAY_RESPONSE_TIMEOUT_MS) : void 0,
      failoverEnabled: env.GATEWAY_FAILOVER_ENABLED ? parseBoolEnv(env.GATEWAY_FAILOVER_ENABLED, true) : void 0,
      maxRetryAttempts: env.GATEWAY_MAX_RETRY_ATTEMPTS ? Number(env.GATEWAY_MAX_RETRY_ATTEMPTS) : void 0,
      routingStrategy: env.GATEWAY_ROUTING_STRATEGY ? sanitizeStrategy(env.GATEWAY_ROUTING_STRATEGY, DEFAULT_GATEWAY_SETTINGS.routingStrategy) : void 0,
      circuitBreakerThreshold: env.GATEWAY_CIRCUIT_THRESHOLD ? Number(env.GATEWAY_CIRCUIT_THRESHOLD) : void 0,
      circuitCooldownMs: env.GATEWAY_CIRCUIT_COOLDOWN_MS ? Number(env.GATEWAY_CIRCUIT_COOLDOWN_MS) : void 0,
      perWorkerMaxConcurrent: env.GATEWAY_PER_WORKER_MAX_CONCURRENT ? Number(env.GATEWAY_PER_WORKER_MAX_CONCURRENT) : void 0
    });
    let loadedFromDisk = false;
    if (fs2.existsSync(configFilePath)) {
      try {
        const raw = fs2.readFileSync(configFilePath, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed.settings) {
          settings = sanitizeGatewaySettings(parsed.settings, settings);
        }
        if (parsed.adminKey) {
          adminKeyState = sanitizeAdminKeyState(parsed.adminKey, nowFn());
        }
        if (parsed.testingMode && typeof parsed.testingMode.active === "boolean") {
          testingMode = {
            active: parsed.testingMode.active,
            targetWorkerId: parsed.testingMode.targetWorkerId ? normId(parsed.testingMode.targetWorkerId) : null,
            targetWorkerName: parsed.testingMode.targetWorkerName || null,
            startedAt: parsed.testingMode.startedAt || null,
            previousStrategy: parsed.testingMode.previousStrategy || null
          };
        }
        if (Array.isArray(parsed.attributions)) {
          attributionRecords.push(...parsed.attributions.slice(0, 100));
        }
        if (Array.isArray(parsed.logs)) {
          serverLogs.push(...parsed.logs.slice(0, 200));
        }
        if (Array.isArray(parsed.servers)) {
          for (const item of parsed.servers) {
            if (!item || !isValidWorkerId(String(item.id || ""))) continue;
            const slotNum = Number(item.slot);
            if (![1, 2, 3, 4].includes(slotNum)) continue;
            let safeUrl = "";
            try {
              safeUrl = item.url ? normalizeAndValidateWorkerUrl(String(item.url), { allowPrivateWorkers }) : "";
            } catch {
              safeUrl = "";
            }
            const encKey = typeof item.encryptedApiKey === "string" ? item.encryptedApiKey : "";
            const decryptedKey = decryptGatewaySecret(encKey, keyInfo.key);
            const nodeCfg = {
              slot: slotNum,
              id: slotToWorkerId(slotNum),
              name: typeof item.name === "string" && item.name.trim() ? item.name.trim().slice(0, 48) : `Worker 0${slotNum}`,
              url: safeUrl,
              encryptedApiKey: decryptedKey ? encKey : "",
              enabled: typeof item.enabled === "boolean" ? item.enabled : true,
              priority: typeof item.priority === "number" && Number.isFinite(item.priority) ? Math.min(10, Math.max(1, Math.round(item.priority))) : slotNum,
              maxConcurrentRequests: typeof item.maxConcurrentRequests === "number" && Number.isFinite(item.maxConcurrentRequests) && item.maxConcurrentRequests > 0 ? Math.min(100, Math.max(1, Math.round(item.maxConcurrentRequests))) : void 0,
              backendType: item.backendType === "python_fastapi" || item.backendType === "unknown" ? item.backendType : "node_express"
            };
            serversMap.set(nodeCfg.id, nodeCfg);
            keyCache.set(nodeCfg.id, decryptedKey);
          }
          loadedFromDisk = true;
        }
      } catch (err) {
        console.warn(
          `[OmniDrop Gateway] Warning: ignored corrupt gateway-config.json (${err instanceof Error ? err.message : "parse error"}).`
        );
      }
    }
    let envApplied = false;
    for (const slot of WORKER_SLOTS) {
      const id = slotToWorkerId(slot);
      const current = serversMap.get(id) || makeDefaultNode(slot);
      const envUrlRaw = (env[`GATEWAY_SERVER_${slot}_URL`] || "").trim();
      const envKeyRaw = (env[`GATEWAY_SERVER_${slot}_KEY`] || env[`GATEWAY_SERVER_${slot}_API_KEY`] || "").trim();
      const envNameRaw = (env[`GATEWAY_SERVER_${slot}_NAME`] || "").trim();
      const envEnabledRaw = env[`GATEWAY_SERVER_${slot}_ENABLED`];
      if (!current.url && envUrlRaw) {
        try {
          const validUrl = normalizeAndValidateWorkerUrl(envUrlRaw, { allowPrivateWorkers });
          if (validUrl) {
            current.url = validUrl;
            envApplied = true;
          }
        } catch (err) {
          console.warn(
            `[OmniDrop Gateway] Ignored invalid GATEWAY_SERVER_${slot}_URL: ${err instanceof Error ? err.message : "invalid"}`
          );
        }
      }
      if (!keyCache.get(id) && envKeyRaw) {
        current.encryptedApiKey = encryptGatewaySecret(envKeyRaw, keyInfo.key);
        keyCache.set(id, envKeyRaw);
        envApplied = true;
      }
      if (envNameRaw && (current.name === `Worker ${slot}` || current.name === `Server ${slot}`)) {
        current.name = envNameRaw.slice(0, 48);
        envApplied = true;
      }
      if (!loadedFromDisk && envEnabledRaw !== void 0) {
        current.enabled = parseBoolEnv(envEnabledRaw, true);
        envApplied = true;
      }
      serversMap.set(id, current);
      syncRuntimeStatusOnConfigChange(current);
    }
    if (envApplied || !loadedFromDisk && hasPersistentDisk) {
      persistConfig();
    } else {
      persistenceWritable = fs2.existsSync(configFilePath);
    }
  }
  loadAndBootstrap();
  function effectiveCircuitState(cfg, rt, now) {
    if (!cfg.enabled || !cfg.url) return "closed";
    if (rt.circuitState === "open" && rt.circuitOpenUntil !== null && now >= rt.circuitOpenUntil) {
      return "half_open";
    }
    return rt.circuitState;
  }
  function toPublicView(id) {
    const realId = normId(id);
    const cfg = serversMap.get(realId);
    const rt = runtimeMap.get(realId) || createInitialRuntime();
    const plainKey = keyCache.get(realId) || "";
    const now = nowFn();
    const effectiveStatus = !cfg.enabled || !cfg.url ? "disabled" : rt.healthStatus;
    const effCircuit = effectiveCircuitState(cfg, rt, now);
    return {
      slot: cfg.slot,
      id: cfg.id,
      name: cfg.name,
      url: cfg.url,
      hasApiKey: Boolean(plainKey),
      apiKeyHint: maskApiKeyHint(plainKey),
      enabled: cfg.enabled,
      priority: cfg.priority,
      maxConcurrentRequests: cfg.maxConcurrentRequests,
      backendType: cfg.backendType || "node_express",
      healthStatus: effectiveStatus,
      circuitState: effCircuit,
      activeRequests: rt.activeRequests,
      workerActiveDownloads: rt.workerActiveDownloads,
      workerMaxDownloads: rt.workerMaxDownloads,
      workerActiveInfo: rt.workerActiveInfo,
      workerMaxInfo: rt.workerMaxInfo,
      lastSuccessfulHealthCheck: rt.lastSuccessfulHealthCheck,
      lastFailureAt: rt.lastFailureAt,
      lastCheckedAt: rt.lastCheckedAt,
      lastLatencyMs: rt.lastLatencyMs,
      avgResponseTimeMs: rt.avgResponseTimeMs,
      requestCount: rt.requestCount,
      successCount: rt.successCount,
      errorCount: rt.errorCount,
      consecutiveFailures: rt.consecutiveFailures,
      circuitOpenUntil: rt.circuitOpenUntil,
      lastErrorCode: rt.lastErrorCode,
      lastErrorReason: rt.lastErrorReason,
      healthHistory: [...rt.healthHistory]
    };
  }
  function getPublicServers() {
    return WORKER_SLOTS.map((slot) => toPublicView(slotToWorkerId(slot)));
  }
  function getPublicSettings() {
    return { ...settings };
  }
  function getInternalServer(id) {
    const realId = normId(id);
    const cfg = serversMap.get(realId);
    if (!cfg) return null;
    const rt = runtimeMap.get(realId) || createInitialRuntime();
    return {
      ...cfg,
      ...rt,
      apiKey: keyCache.get(realId) || ""
    };
  }
  function getEffectiveConcurrencyLimit(node, isLongDownload) {
    if (typeof node.maxConcurrentRequests === "number" && node.maxConcurrentRequests > 0) {
      return node.maxConcurrentRequests;
    }
    if (settings.perWorkerMaxConcurrent > 0) {
      return settings.perWorkerMaxConcurrent;
    }
    if (isLongDownload && typeof node.workerMaxDownloads === "number" && node.workerMaxDownloads > 0) {
      return node.workerMaxDownloads;
    }
    if (!isLongDownload && typeof node.workerMaxInfo === "number" && node.workerMaxInfo > 0) {
      return node.workerMaxInfo;
    }
    return Number.POSITIVE_INFINITY;
  }
  function getNodeCurrentLoad(node, isLongDownload) {
    const workerReported = isLongDownload ? node.workerActiveDownloads ?? 0 : node.workerActiveInfo ?? 0;
    return Math.max(node.activeRequests, workerReported);
  }
  function scoreNode(node, cursor, isLongDownload) {
    const rrRank = (node.slot - 1 - cursor % 4 + 4) % 4;
    const activeLoad = getNodeCurrentLoad(node, isLongDownload);
    const latency = node.avgResponseTimeMs ?? node.lastLatencyMs ?? 120;
    switch (settings.routingStrategy) {
      case "priority":
        return node.priority * 1e5 + activeLoad * 1e3 + latency;
      case "round_robin":
        return rrRank * 1e4 + activeLoad * 1e3 + latency;
      case "least_loaded":
        return activeLoad * 1e5 + latency * 10 + rrRank;
      case "latency":
        return activeLoad * 1e4 + latency * 50 + rrRank * 5;
      case "adaptive":
      default: {
        const latencyBucket = Math.floor(latency / 25) * 25;
        const cap = getEffectiveConcurrencyLimit(node, isLongDownload);
        const utilizationPenalty = Number.isFinite(cap) && cap > 0 ? Math.round(activeLoad / cap * 1e3) : activeLoad * 400;
        return utilizationPenalty * 10 + latencyBucket + rrRank * 40;
      }
    }
  }
  function getInternalRankedCandidates(options2) {
    const now = nowFn();
    const isLongDownload = Boolean(options2?.isLongDownload);
    const cursor = options2?.advanceCursor ? roundRobinCursor++ : roundRobinCursor;
    const testTarget = options2?.forceWorkerId ? normId(options2.forceWorkerId) : options2?.isTestTraffic && testingMode.active && testingMode.targetWorkerId ? testingMode.targetWorkerId : null;
    if (testTarget) {
      const node = getInternalServer(testTarget);
      if (node && node.url) {
        return [node];
      }
    }
    const healthy = [];
    const recovering = [];
    const halfOpenOrCooledDown = [];
    for (const slot of WORKER_SLOTS) {
      const id = slotToWorkerId(slot);
      if (testingMode.active && testingMode.targetWorkerId === id) {
        continue;
      }
      const node = getInternalServer(id);
      if (!node || !node.enabled || !node.url) continue;
      const cap = getEffectiveConcurrencyLimit(node, isLongDownload);
      const currentLoad = getNodeCurrentLoad(node, isLongDownload);
      const isAtCap = Number.isFinite(cap) && currentLoad >= cap;
      if (node.circuitState === "open") {
        if (node.circuitOpenUntil === null || now >= node.circuitOpenUntil) {
          if (node.halfOpenInFlight < settings.halfOpenMaxProbes && !isAtCap) {
            halfOpenOrCooledDown.push(node);
          }
        }
        continue;
      }
      if (node.circuitState === "half_open") {
        if (node.halfOpenInFlight < settings.halfOpenMaxProbes && !isAtCap) {
          halfOpenOrCooledDown.push(node);
        }
        continue;
      }
      if (isAtCap) continue;
      if (node.healthStatus === "healthy") {
        healthy.push(node);
      } else if (node.healthStatus === "recovering") {
        recovering.push(node);
      } else if (node.healthStatus === "unhealthy") {
        if (node.circuitOpenUntil === null || now >= node.circuitOpenUntil) {
          if (node.halfOpenInFlight < settings.halfOpenMaxProbes) {
            halfOpenOrCooledDown.push(node);
          }
        }
      }
    }
    healthy.sort((a, b) => scoreNode(a, cursor, isLongDownload) - scoreNode(b, cursor, isLongDownload));
    recovering.sort((a, b) => scoreNode(a, cursor, isLongDownload) - scoreNode(b, cursor, isLongDownload));
    halfOpenOrCooledDown.sort((a, b) => a.priority - b.priority || (a.lastFailureAt ?? 0) - (b.lastFailureAt ?? 0));
    return [...healthy, ...recovering, ...halfOpenOrCooledDown];
  }
  function tryAcquireWorkerSlot(id, options2) {
    const realId = normId(id);
    const cfg = serversMap.get(realId);
    const rt = runtimeMap.get(realId);
    if (!cfg || !rt || !cfg.url) {
      return { acquired: false, isHalfOpenProbe: false, reason: "NOT_CONFIGURED" };
    }
    const isTestProbe = Boolean(
      options2?.isTestTraffic && testingMode.active && testingMode.targetWorkerId === realId
    );
    if (!cfg.enabled && !isTestProbe) {
      return { acquired: false, isHalfOpenProbe: false, reason: "NOT_CONFIGURED" };
    }
    const now = nowFn();
    const isLongDownload = Boolean(options2?.isLongDownload);
    let isHalfOpenProbe = false;
    if (rt.circuitState === "open") {
      if (rt.circuitOpenUntil !== null && now < rt.circuitOpenUntil) {
        return { acquired: false, isHalfOpenProbe: false, reason: "CIRCUIT_OPEN" };
      }
      if (rt.halfOpenInFlight >= settings.halfOpenMaxProbes) {
        return { acquired: false, isHalfOpenProbe: false, reason: "HALF_OPEN_PROBE_LIMIT" };
      }
      rt.circuitState = "half_open";
      rt.healthStatus = "recovering";
      rt.circuitOpenUntil = null;
      rt.halfOpenInFlight += 1;
      isHalfOpenProbe = true;
    } else if (rt.circuitState === "half_open") {
      if (rt.halfOpenInFlight >= settings.halfOpenMaxProbes) {
        return { acquired: false, isHalfOpenProbe: false, reason: "HALF_OPEN_PROBE_LIMIT" };
      }
      rt.halfOpenInFlight += 1;
      isHalfOpenProbe = true;
    }
    const node = { ...cfg, ...rt, apiKey: keyCache.get(realId) || "" };
    const cap = getEffectiveConcurrencyLimit(node, isLongDownload);
    const load = getNodeCurrentLoad(node, isLongDownload);
    if (Number.isFinite(cap) && load >= cap) {
      if (isHalfOpenProbe) {
        rt.halfOpenInFlight = Math.max(0, rt.halfOpenInFlight - 1);
      }
      return { acquired: false, isHalfOpenProbe: false, reason: "WORKER_AT_CAPACITY" };
    }
    rt.activeRequests += 1;
    runtimeMap.set(realId, rt);
    return { acquired: true, isHalfOpenProbe };
  }
  function releaseWorkerSlot(id, isHalfOpenProbe = false) {
    const realId = normId(id);
    const rt = runtimeMap.get(realId);
    if (!rt) return;
    rt.activeRequests = Math.max(0, rt.activeRequests - 1);
    if (isHalfOpenProbe) {
      rt.halfOpenInFlight = Math.max(0, rt.halfOpenInFlight - 1);
    }
    runtimeMap.set(realId, rt);
  }
  function getGatewaySummary() {
    const views = getPublicServers();
    const ranked = getInternalRankedCandidates();
    const configured = views.filter((v) => Boolean(v.url));
    const enabled = configured.filter((v) => v.enabled);
    const onlineCount = enabled.filter((v) => v.healthStatus === "healthy").length;
    const recoveringCount = enabled.filter((v) => v.healthStatus === "recovering").length;
    const unhealthyCount = enabled.filter((v) => v.healthStatus === "unhealthy").length;
    const disabledCount = views.filter((v) => !v.enabled || !v.url).length;
    const openCircuitsCount = enabled.filter((v) => v.circuitState === "open").length;
    const halfOpenCircuitsCount = enabled.filter((v) => v.circuitState === "half_open").length;
    const activeRequests = views.reduce((s, v) => s + v.activeRequests, 0);
    let overallStatus = "unconfigured";
    if (configured.length === 0 || enabled.length === 0) {
      overallStatus = "unconfigured";
    } else if (onlineCount > 0 && unhealthyCount === 0 && recoveringCount === 0) {
      overallStatus = "healthy";
    } else if (onlineCount > 0 || recoveringCount > 0) {
      overallStatus = "degraded";
    } else {
      overallStatus = "offline";
    }
    const active = ranked[0] || null;
    const totalRequests = views.reduce((s, v) => s + v.requestCount, 0);
    const totalSuccesses = views.reduce((s, v) => s + v.successCount, 0);
    const totalErrors = views.reduce((s, v) => s + v.errorCount, 0);
    const latencies = enabled.map((v) => v.avgResponseTimeMs ?? v.lastLatencyMs).filter((x) => typeof x === "number" && Number.isFinite(x));
    const avgLatencyMs = latencies.length > 0 ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null;
    return {
      instanceId,
      overallStatus,
      strategy: settings.routingStrategy,
      onlineCount,
      recoveringCount,
      unhealthyCount,
      disabledCount,
      configuredCount: configured.length,
      openCircuitsCount,
      halfOpenCircuitsCount,
      activeRequests,
      activeServerId: active ? active.id : null,
      activeServerName: active ? active.name : null,
      totalRequests,
      totalSuccesses,
      totalErrors,
      avgLatencyMs,
      lastUpdatedAt: nowFn(),
      testingMode: { ...testingMode }
    };
  }
  function updateServer(id, input) {
    const realId = normId(id);
    const existing = serversMap.get(realId);
    if (!existing) {
      throw new Error(`Unknown worker slot: ${id}`);
    }
    const next = { ...existing };
    if (typeof input.name === "string") {
      const cleanName = input.name.trim().slice(0, 48);
      if (!cleanName) throw new Error("Worker name cannot be empty");
      next.name = cleanName;
    }
    if (typeof input.url === "string") {
      const normalized = input.url.trim() ? normalizeAndValidateWorkerUrl(input.url, { allowPrivateWorkers }) : "";
      if (normalized !== next.url) {
        runtimeMap.set(realId, createInitialRuntime());
      }
      next.url = normalized;
    }
    if (input.clearApiKey) {
      next.encryptedApiKey = "";
      keyCache.set(realId, "");
    } else if (typeof input.apiKey === "string" && input.apiKey.trim()) {
      const cleanKey = input.apiKey.trim();
      next.encryptedApiKey = encryptGatewaySecret(cleanKey, keyInfo.key);
      keyCache.set(realId, cleanKey);
    }
    if (typeof input.enabled === "boolean") {
      next.enabled = input.enabled;
    }
    if (typeof input.priority === "number" && Number.isFinite(input.priority)) {
      next.priority = Math.min(10, Math.max(1, Math.round(input.priority)));
    }
    if (typeof input.maxConcurrentRequests === "number") {
      next.maxConcurrentRequests = Number.isFinite(input.maxConcurrentRequests) && input.maxConcurrentRequests > 0 ? Math.min(100, Math.max(1, Math.round(input.maxConcurrentRequests))) : void 0;
    }
    if (input.backendType) {
      next.backendType = input.backendType;
    }
    serversMap.set(realId, next);
    syncRuntimeStatusOnConfigChange(next);
    appendServerLog({
      serverId: realId,
      serverName: next.name,
      eventType: "admin_action",
      level: "info",
      message: `Worker ${next.name} (${realId}) configuration updated.`
    });
    persistConfig();
    return toPublicView(realId);
  }
  function updateSettings(input) {
    settings = sanitizeGatewaySettings(input, settings);
    persistConfig();
    return getPublicSettings();
  }
  function updateEmaLatency(rt, latencyMs) {
    const clean = Math.max(1, Math.round(latencyMs));
    rt.lastLatencyMs = clean;
    rt.avgResponseTimeMs = rt.avgResponseTimeMs === null ? clean : Math.round(rt.avgResponseTimeMs * 0.7 + clean * 0.3);
  }
  function appendHealthHistory(rt, entry) {
    rt.healthHistory.push(entry);
    if (rt.healthHistory.length > MAX_HEALTH_HISTORY) {
      rt.healthHistory.splice(0, rt.healthHistory.length - MAX_HEALTH_HISTORY);
    }
  }
  function recordHealthProbeResult(id, result) {
    const realId = normId(id);
    const cfg = serversMap.get(realId);
    const rt = runtimeMap.get(realId) || createInitialRuntime();
    const now = nowFn();
    if (!cfg || !cfg.enabled || !cfg.url) {
      rt.healthStatus = "disabled";
      rt.circuitState = "closed";
      runtimeMap.set(realId, rt);
      return toPublicView(realId);
    }
    rt.lastCheckedAt = now;
    if (result.capacity) {
      rt.workerActiveDownloads = result.capacity.activeDownloadJobs;
      rt.workerMaxDownloads = result.capacity.maxConcurrentDownloads;
      rt.workerActiveInfo = result.capacity.activeInfoJobs;
      rt.workerMaxInfo = result.capacity.maxConcurrentInfo;
    }
    appendHealthHistory(rt, {
      timestamp: now,
      ok: result.ok,
      latencyMs: Math.max(0, Math.round(result.latencyMs)),
      statusCode: result.statusCode ?? null,
      errorCode: result.ok ? null : result.errorCode || "HEALTH_FAILED"
    });
    if (result.ok) {
      updateEmaLatency(rt, result.latencyMs);
      rt.lastSuccessfulHealthCheck = now;
      rt.consecutiveFailures = 0;
      rt.consecutiveSuccesses += 1;
      rt.circuitOpenUntil = null;
      rt.lastErrorCode = null;
      rt.lastErrorReason = null;
      if (rt.circuitState === "open" || rt.circuitState === "half_open" || rt.healthStatus === "unhealthy") {
        if (rt.consecutiveSuccesses >= settings.halfOpenSuccessThreshold) {
          rt.circuitState = "closed";
          rt.healthStatus = "healthy";
        } else {
          rt.circuitState = "half_open";
          rt.healthStatus = "recovering";
        }
      } else {
        rt.circuitState = "closed";
        rt.healthStatus = "healthy";
      }
    } else {
      rt.consecutiveSuccesses = 0;
      rt.consecutiveFailures += 1;
      rt.lastFailureAt = now;
      rt.lastLatencyMs = Math.max(0, Math.round(result.latencyMs));
      rt.lastErrorCode = result.errorCode || "HEALTH_FAILED";
      rt.lastErrorReason = result.errorReason || "Health check failed";
      rt.healthStatus = "unhealthy";
      rt.circuitState = "open";
      rt.circuitOpenUntil = now + settings.circuitCooldownMs;
    }
    runtimeMap.set(id, rt);
    return toPublicView(id);
  }
  function recordProxySuccess(id, latencyMs) {
    const cfg = serversMap.get(id);
    const rt = runtimeMap.get(id) || createInitialRuntime();
    const now = nowFn();
    rt.requestCount += 1;
    rt.successCount += 1;
    rt.consecutiveFailures = 0;
    rt.consecutiveSuccesses += 1;
    rt.circuitOpenUntil = null;
    rt.lastErrorCode = null;
    rt.lastErrorReason = null;
    rt.lastSuccessfulHealthCheck = now;
    updateEmaLatency(rt, latencyMs);
    if (cfg && cfg.enabled && cfg.url) {
      if (rt.circuitState === "half_open" && rt.consecutiveSuccesses < settings.halfOpenSuccessThreshold) {
        rt.healthStatus = "recovering";
      } else {
        rt.circuitState = "closed";
        rt.healthStatus = "healthy";
      }
    }
    runtimeMap.set(id, rt);
  }
  function recordProxyFailure(id, errorCode, errorReason, openCircuitImmediately = false) {
    const realId = normId(id);
    const cfg = serversMap.get(realId);
    const rt = runtimeMap.get(realId) || createInitialRuntime();
    const now = nowFn();
    const currentCircuit = effectiveCircuitState(cfg, rt, now);
    rt.requestCount += 1;
    rt.errorCount += 1;
    rt.consecutiveSuccesses = 0;
    rt.consecutiveFailures += 1;
    rt.lastFailureAt = now;
    rt.lastErrorCode = errorCode;
    rt.lastErrorReason = errorReason;
    if (cfg && cfg.enabled && cfg.url) {
      if (currentCircuit === "half_open" || currentCircuit === "open" || openCircuitImmediately || rt.consecutiveFailures >= settings.circuitBreakerThreshold) {
        rt.circuitState = "open";
        rt.healthStatus = "unhealthy";
        rt.circuitOpenUntil = now + settings.circuitCooldownMs;
      } else if (rt.healthStatus === "healthy") {
        rt.healthStatus = "recovering";
      }
    }
    runtimeMap.set(realId, rt);
  }
  function exportEncryptedSyncBundle() {
    const payload = {
      version: 1,
      exportedAt: nowFn(),
      settings,
      adminKey: sanitizeAdminKeyState(adminKeyState, nowFn()),
      servers: WORKER_SLOTS.map((slot) => {
        const id = slotToWorkerId(slot);
        const cfg = serversMap.get(id) || makeDefaultNode(slot);
        return {
          slot: cfg.slot,
          id: cfg.id,
          name: cfg.name,
          url: cfg.url,
          apiKey: keyCache.get(id) || "",
          enabled: cfg.enabled,
          priority: cfg.priority,
          maxConcurrentRequests: cfg.maxConcurrentRequests
        };
      })
    };
    return encryptGatewayBundle(payload, keyInfo.key);
  }
  function importEncryptedSyncBundle(bundle) {
    const parsed = decryptGatewayBundle(bundle, keyInfo.key);
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.servers)) {
      throw new Error("Invalid or mismatched encrypted gateway config bundle (check GATEWAY_CONFIG_KEY parity).");
    }
    if (parsed.settings) {
      settings = sanitizeGatewaySettings(parsed.settings, settings);
    }
    if (parsed.adminKey) {
      adminKeyState = sanitizeAdminKeyState(parsed.adminKey, nowFn());
    }
    for (const item of parsed.servers) {
      if (!item || !isValidWorkerId(String(item.id || ""))) continue;
      const id = item.id;
      const existing = serversMap.get(id);
      if (!existing) continue;
      const cleanUrl = item.url ? normalizeAndValidateWorkerUrl(String(item.url), { allowPrivateWorkers }) : "";
      if (cleanUrl !== existing.url) {
        runtimeMap.set(id, createInitialRuntime());
      }
      const cleanKey = typeof item.apiKey === "string" ? item.apiKey.trim() : "";
      const updatedCfg = {
        slot: existing.slot,
        id,
        name: typeof item.name === "string" && item.name.trim() ? item.name.trim().slice(0, 48) : existing.name,
        url: cleanUrl,
        encryptedApiKey: cleanKey ? encryptGatewaySecret(cleanKey, keyInfo.key) : "",
        enabled: typeof item.enabled === "boolean" ? item.enabled : existing.enabled,
        priority: typeof item.priority === "number" && Number.isFinite(item.priority) ? Math.min(10, Math.max(1, Math.round(item.priority))) : existing.priority,
        maxConcurrentRequests: typeof item.maxConcurrentRequests === "number" && Number.isFinite(item.maxConcurrentRequests) && item.maxConcurrentRequests > 0 ? Math.min(100, Math.max(1, Math.round(item.maxConcurrentRequests))) : void 0
      };
      serversMap.set(id, updatedCfg);
      keyCache.set(id, cleanKey);
      syncRuntimeStatusOnConfigChange(updatedCfg);
    }
    persistConfig();
    return {
      servers: getPublicServers(),
      settings: getPublicSettings()
    };
  }
  function getEnvAdminKey() {
    return (env.GATEWAY_ADMIN_KEY || "").trim();
  }
  function isAdminKeyConfigured() {
    return isAdminKeyConfiguredInState({
      state: adminKeyState,
      envAdminKey: getEnvAdminKey(),
      now: nowFn()
    });
  }
  function verifyAdminKey(provided) {
    return verifyAdminKeyAgainstState({
      provided,
      envAdminKey: getEnvAdminKey(),
      state: adminKeyState,
      now: nowFn()
    });
  }
  function getAdminKeyStatus(authMethodUsed) {
    return computeGatewayAdminKeyStatus({
      state: adminKeyState,
      envAdminKey: getEnvAdminKey(),
      now: nowFn(),
      authMethodUsed
    });
  }
  function bootstrapAdminKey() {
    const res = bootstrapAdminKeyInState({
      state: adminKeyState,
      envAdminKey: getEnvAdminKey(),
      now: nowFn()
    });
    adminKeyState = res.nextState;
    persistConfig();
    return {
      plaintextKey: res.plaintextKey,
      keyId: res.keyId,
      createdAt: res.createdAt,
      status: getAdminKeyStatus("primary_verifier")
    };
  }
  function rotateAdminKey(graceWindowMs) {
    const res = rotateAdminKeyInState({
      state: adminKeyState,
      envAdminKey: getEnvAdminKey(),
      now: nowFn(),
      graceWindowMs
    });
    adminKeyState = res.nextState;
    persistConfig();
    return {
      plaintextKey: res.plaintextKey,
      keyId: res.keyId,
      createdAt: res.createdAt,
      rotatedAt: res.rotatedAt,
      previousKeyGraceUntil: res.previousKeyGraceUntil,
      status: getAdminKeyStatus("primary_verifier")
    };
  }
  function revokePreviousAdminKey(authMethodUsed) {
    adminKeyState = revokePreviousAdminKeyInState({
      state: adminKeyState,
      envAdminKey: getEnvAdminKey(),
      authMethodUsed
    });
    persistConfig();
    return getAdminKeyStatus(authMethodUsed);
  }
  function appendServerLog(entry) {
    const cleanLog = {
      id: entry.id || `log_${nowFn().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      timestamp: entry.timestamp || nowFn(),
      serverId: entry.serverId,
      serverName: entry.serverName,
      eventType: entry.eventType,
      level: entry.level,
      message: entry.message.slice(0, 300),
      requestId: entry.requestId,
      mediaTitle: entry.mediaTitle,
      mediaType: entry.mediaType,
      durationMs: entry.durationMs,
      statusCode: entry.statusCode,
      errorCode: entry.errorCode,
      details: entry.details
    };
    serverLogs.unshift(cleanLog);
    if (serverLogs.length > MAX_SERVER_LOGS) {
      serverLogs.length = MAX_SERVER_LOGS;
    }
    return cleanLog;
  }
  function getServerLogs(query) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const serverFilter = (query.serverId || "").trim();
    const eventFilter = (query.eventType || "").trim();
    const levelFilter = (query.level || "").trim();
    const searchFilter = (query.search || "").trim().toLowerCase();
    let filtered = serverLogs;
    if (serverFilter && serverFilter !== "all") {
      const norm = normId(serverFilter);
      filtered = filtered.filter((l) => l.serverId === serverFilter || l.serverId === norm);
    }
    if (eventFilter && eventFilter !== "all") {
      filtered = filtered.filter((l) => l.eventType === eventFilter);
    }
    if (levelFilter && levelFilter !== "all") {
      filtered = filtered.filter((l) => l.level === levelFilter);
    }
    if (searchFilter) {
      filtered = filtered.filter(
        (l) => l.message.toLowerCase().includes(searchFilter) || l.requestId && l.requestId.toLowerCase().includes(searchFilter) || l.mediaTitle && l.mediaTitle.toLowerCase().includes(searchFilter) || l.serverName && l.serverName.toLowerCase().includes(searchFilter) || l.errorCode && l.errorCode.toLowerCase().includes(searchFilter)
      );
    }
    const total = filtered.length;
    const startIndex = (page - 1) * limit;
    const logs = filtered.slice(startIndex, startIndex + limit);
    return {
      logs,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1
    };
  }
  function appendAttribution(record) {
    attributionRecords.unshift(record);
    if (attributionRecords.length > MAX_ATTRIBUTION_RECORDS) {
      attributionRecords.length = MAX_ATTRIBUTION_RECORDS;
    }
    appendServerLog({
      serverId: record.workerId,
      serverName: record.workerName,
      eventType: record.status === "success" ? "download_completed" : "download_failed",
      level: record.status === "success" ? "info" : "error",
      message: record.status === "success" ? `Download completed in ${record.durationMs}ms: ${record.mediaTitle}` : `Download failed: ${record.errorMessage || record.errorCode || "Unknown error"}`,
      requestId: record.requestId,
      mediaTitle: record.mediaTitle,
      mediaType: record.mediaType,
      durationMs: record.durationMs,
      statusCode: record.statusCode,
      errorCode: record.errorCode
    });
    persistConfig();
  }
  function getAttributionRecords(query) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const workerFilter = (query.workerId || "").trim();
    const gatewayFilter = (query.gatewayId || "").trim();
    const mediaTypeFilter = (query.mediaType || "").trim();
    const statusFilter = (query.status || "").trim();
    const searchFilter = (query.search || "").trim().toLowerCase();
    let filtered = attributionRecords;
    if (workerFilter && workerFilter !== "all") {
      const norm = normId(workerFilter);
      filtered = filtered.filter((r) => r.workerId === workerFilter || r.workerId === norm);
    }
    if (gatewayFilter && gatewayFilter !== "all") {
      filtered = filtered.filter((r) => r.gatewayId === gatewayFilter);
    }
    if (mediaTypeFilter && mediaTypeFilter !== "all") {
      filtered = filtered.filter((r) => r.mediaType === mediaTypeFilter);
    }
    if (statusFilter && statusFilter !== "all") {
      filtered = filtered.filter((r) => r.status === statusFilter);
    }
    if (searchFilter) {
      filtered = filtered.filter(
        (r) => r.mediaTitle.toLowerCase().includes(searchFilter) || r.requestId.toLowerCase().includes(searchFilter) || r.workerName.toLowerCase().includes(searchFilter) || r.errorMessage && r.errorMessage.toLowerCase().includes(searchFilter)
      );
    }
    const total = filtered.length;
    const startIndex = (page - 1) * limit;
    const records = filtered.slice(startIndex, startIndex + limit);
    return {
      records,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1
    };
  }
  function setTestingMode(active, targetWorkerId) {
    if (active) {
      if (!targetWorkerId || !isValidWorkerId(targetWorkerId)) {
        throw new Error("A valid worker ID is required to start single-worker testing mode.");
      }
      const realId = normId(targetWorkerId);
      const targetNode = serversMap.get(realId);
      if (!targetNode || !targetNode.url) {
        throw new Error(`Worker ${targetWorkerId} is not configured with a server URL.`);
      }
      testingMode = {
        active: true,
        targetWorkerId: realId,
        targetWorkerName: targetNode.name,
        startedAt: nowFn(),
        previousStrategy: settings.routingStrategy
      };
      appendServerLog({
        serverId: instanceId,
        serverName: `Gateway (${instanceId})`,
        eventType: "admin_action",
        level: "warn",
        message: `Single-worker testing mode activated for ${targetNode.name} (${realId}). Normal worker selection paused for test traffic.`
      });
    } else {
      const prevTarget = testingMode.targetWorkerName || testingMode.targetWorkerId;
      testingMode = {
        active: false,
        targetWorkerId: null,
        targetWorkerName: null,
        startedAt: null,
        previousStrategy: null
      };
      appendServerLog({
        serverId: instanceId,
        serverName: `Gateway (${instanceId})`,
        eventType: "admin_action",
        level: "info",
        message: `Single-worker testing mode exited (previously targeting ${prevTarget || "none"}). Normal routing restored.`
      });
    }
    persistConfig();
    return { ...testingMode };
  }
  function getTestingMode() {
    return { ...testingMode };
  }
  function bulkSetWorkersEnabled(enabled) {
    for (const slot of WORKER_SLOTS) {
      const id = slotToWorkerId(slot);
      const cfg = serversMap.get(id);
      if (cfg) {
        cfg.enabled = enabled;
        serversMap.set(id, cfg);
        syncRuntimeStatusOnConfigChange(cfg);
      }
    }
    appendServerLog({
      serverId: instanceId,
      serverName: `Gateway (${instanceId})`,
      eventType: "admin_action",
      level: enabled ? "info" : "warn",
      message: enabled ? "All workers enabled by administrator." : "All workers disabled by administrator."
    });
    persistConfig();
    return getPublicServers();
  }
  return {
    getPublicServers,
    getPublicServer: (id) => toPublicView(id),
    getPublicSettings,
    getInternalServer,
    getInternalRankedCandidates,
    tryAcquireWorkerSlot,
    releaseWorkerSlot,
    getGatewaySummary,
    updateServer,
    updateSettings,
    recordHealthProbeResult,
    recordProxySuccess,
    recordProxyFailure,
    exportEncryptedSyncBundle,
    importEncryptedSyncBundle,
    isAdminKeyConfigured,
    verifyAdminKey,
    getAdminKeyStatus,
    bootstrapAdminKey,
    rotateAdminKey,
    revokePreviousAdminKey,
    appendServerLog,
    getServerLogs,
    appendAttribution,
    getAttributionRecords,
    setTestingMode,
    getTestingMode,
    bulkSetWorkersEnabled,
    nowFn,
    meta: {
      instanceId,
      hasPersistentDisk,
      persistenceWritable,
      lastPersistenceError,
      keySource: keyInfo.source
    }
  };
}

// server/gateway/health.ts
import http from "node:http";
import https from "node:https";
import { URL as URL2 } from "node:url";
function probeHttpHealth(baseUrl, apiKey, timeoutMs) {
  return new Promise((resolve) => {
    const startNs = process.hrtime.bigint();
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      const elapsedMs = Math.max(1, Math.round(Number(process.hrtime.bigint() - startNs) / 1e6));
      resolve({ ...res, latencyMs: elapsedMs });
    };
    let target;
    try {
      target = new URL2(`${baseUrl}/health`);
    } catch {
      finish({ ok: false, errorCode: "INVALID_URL", errorReason: "Invalid worker URL" });
      return;
    }
    const transport = target.protocol === "https:" ? https : http;
    const headers = {
      Accept: "application/json",
      "User-Agent": "OmniDrop-Gateway-Health/2.0"
    };
    if (apiKey) {
      headers["x-api-key"] = apiKey;
    }
    const req = transport.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === "https:" ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: "GET",
        headers,
        timeout: timeoutMs
      },
      (res) => {
        const chunks = [];
        let bytes = 0;
        res.on("data", (chunk) => {
          if (bytes < 16384) {
            chunks.push(chunk);
            bytes += chunk.length;
          }
        });
        res.on("end", () => {
          const status = res.statusCode || 0;
          if (status < 200 || status >= 300) {
            finish({
              ok: false,
              statusCode: status,
              errorCode: `HTTP_${status}`,
              errorReason: `Health endpoint returned HTTP ${status}`
            });
            return;
          }
          const rawText = Buffer.concat(chunks).toString("utf8").trim();
          const cType = String(res.headers["content-type"] || "").toLowerCase();
          if (cType && !cType.includes("json")) {
            finish({
              ok: false,
              statusCode: status,
              errorCode: "INVALID_HEALTH_CONTENT_TYPE",
              errorReason: "Health endpoint did not return JSON"
            });
            return;
          }
          let parsed;
          try {
            parsed = JSON.parse(rawText);
          } catch {
            finish({
              ok: false,
              statusCode: status,
              errorCode: "INVALID_HEALTH_JSON",
              errorReason: "Health endpoint returned malformed JSON"
            });
            return;
          }
          if (!parsed || typeof parsed !== "object" || parsed.status !== "ok") {
            finish({
              ok: false,
              statusCode: status,
              errorCode: "UNHEALTHY_PAYLOAD",
              errorReason: "Worker health JSON status was not ok"
            });
            return;
          }
          let capacity = null;
          if (parsed.capacity && typeof parsed.capacity === "object") {
            const cap = parsed.capacity;
            const numOrNull = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
            capacity = {
              activeInfoJobs: numOrNull(cap.activeInfoJobs),
              maxConcurrentInfo: numOrNull(cap.maxConcurrentInfo),
              activeDownloadJobs: numOrNull(cap.activeDownloadJobs),
              maxConcurrentDownloads: numOrNull(cap.maxConcurrentDownloads)
            };
          }
          finish({ ok: true, statusCode: status, capacity });
        });
        res.on("error", (err) => {
          finish({
            ok: false,
            errorCode: err?.code || "STREAM_ERROR",
            errorReason: err.message || "Response stream failed"
          });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error("ETIMEDOUT"));
      finish({ ok: false, errorCode: "ETIMEDOUT", errorReason: "Health check timed out" });
    });
    req.on("error", (err) => {
      finish({
        ok: false,
        errorCode: err.code || "CONNECT_ERROR",
        errorReason: err.message || "Connection failed"
      });
    });
    req.end();
  });
}
function createGatewayHealthManager(store) {
  let timer = null;
  let runningCheckAll = false;
  async function checkServer(id, options) {
    const node = store.getInternalServer(id);
    if (!node || !node.enabled || !node.url) {
      return store.getPublicServer(id);
    }
    const now = store.nowFn();
    if (!options?.force && node.circuitState === "open" && node.circuitOpenUntil !== null && now < node.circuitOpenUntil) {
      return store.getPublicServer(id);
    }
    const cfg = store.getPublicSettings();
    const probe = await probeHttpHealth(node.url, node.apiKey, cfg.connectTimeoutMs);
    return store.recordHealthProbeResult(id, probe);
  }
  async function checkAllServers(options) {
    if (runningCheckAll) {
      return store.getPublicServers();
    }
    runningCheckAll = true;
    try {
      const results = await Promise.all(
        WORKER_SLOTS.map((slot) => checkServer(slotToWorkerId(slot), options))
      );
      return results;
    } finally {
      runningCheckAll = false;
    }
  }
  function scheduleNext() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const intervalMs = store.getPublicSettings().healthCheckIntervalMs;
    timer = setTimeout(async () => {
      try {
        await checkAllServers({ force: false });
      } catch {
      } finally {
        if (timer !== null) {
          scheduleNext();
        }
      }
    }, intervalMs);
    timer.unref?.();
  }
  function startScheduler(runImmediate = true) {
    stopScheduler();
    if (runImmediate) {
      void checkAllServers({ force: true }).catch(() => {
      });
    }
    scheduleNext();
  }
  function stopScheduler() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }
  return {
    checkServer,
    checkAllServers,
    startScheduler,
    stopScheduler
  };
}

// server/gateway/adminRouter.ts
import express2 from "express";
function createGatewayAdminRouter(options) {
  const {
    store,
    health,
    corsMiddleware,
    requireGatewayAccess,
    verifyClientApiKey,
    rateLimiter,
    onSettingsUpdated
  } = options;
  const router = express2.Router();
  router.use(corsMiddleware);
  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("Pragma", "no-cache");
    next();
  });
  if (rateLimiter) {
    router.use(rateLimiter);
  }
  router.get("/health", (_req, res) => {
    const summary = store.getGatewaySummary();
    return res.json({
      ok: true,
      mounted: true,
      role: "gateway-admin",
      instanceId: summary.instanceId,
      adminKeyConfigured: store.isAdminKeyConfigured()
    });
  });
  const bootstrapHandlers = [];
  if (verifyClientApiKey) {
    bootstrapHandlers.push(verifyClientApiKey);
  }
  router.post("/admin-key/bootstrap", ...bootstrapHandlers, (req, res) => {
    const hasOrigin = typeof req.headers.origin === "string" && req.headers.origin.trim().length > 0;
    const hasCustomHdr = typeof req.headers["x-requested-with"] === "string" && req.headers["x-requested-with"].trim().length > 0;
    if (!hasOrigin && !hasCustomHdr) {
      return res.status(403).json({ error: "CSRF protection header required for bootstrap." });
    }
    if (store.isAdminKeyConfigured()) {
      return res.status(409).json({
        error: "Gateway Admin Key is already configured. Authenticate with your current key to rotate.",
        code: "ADMIN_KEY_ALREADY_CONFIGURED"
      });
    }
    try {
      const generated = store.bootstrapAdminKey();
      return res.json({
        adminKey: generated.plaintextKey,
        oneTimeReveal: true,
        keyId: generated.keyId,
        createdAt: generated.createdAt,
        envVarName: "GATEWAY_ADMIN_KEY",
        status: generated.status
      });
    } catch (err) {
      return res.status(409).json({
        error: err instanceof Error ? err.message : "Unable to bootstrap Gateway Admin Key."
      });
    }
  });
  router.use(requireGatewayAccess);
  const getAuthMethod = (req) => req.gatewayAuthMethod;
  router.get("/admin-key/status", (req, res) => {
    return res.json({
      status: store.getAdminKeyStatus(getAuthMethod(req))
    });
  });
  router.post("/admin-key/rotate", (_req, res) => {
    const rotated = store.rotateAdminKey();
    return res.json({
      adminKey: rotated.plaintextKey,
      oneTimeReveal: true,
      keyId: rotated.keyId,
      createdAt: rotated.createdAt,
      rotatedAt: rotated.rotatedAt,
      previousKeyGraceUntil: rotated.previousKeyGraceUntil,
      envVarName: "GATEWAY_ADMIN_KEY",
      status: rotated.status
    });
  });
  router.post("/admin-key/revoke-previous", (req, res) => {
    try {
      const status = store.revokePreviousAdminKey(getAuthMethod(req));
      return res.json({
        revoked: true,
        status
      });
    } catch (err) {
      return res.status(409).json({
        error: err instanceof Error ? err.message : "Switch to your new Gateway Admin Key before revoking the previous key.",
        code: "ROTATION_SWITCH_REQUIRED"
      });
    }
  });
  router.get("/overview", (req, res) => {
    return res.json({
      summary: store.getGatewaySummary(),
      servers: store.getPublicServers(),
      settings: store.getPublicSettings(),
      adminKeyStatus: store.getAdminKeyStatus(getAuthMethod(req)),
      persistence: {
        mode: store.meta.hasPersistentDisk ? "persistent_disk" : "ephemeral",
        writable: store.meta.persistenceWritable
      }
    });
  });
  router.get("/servers", (_req, res) => {
    return res.json({
      summary: store.getGatewaySummary(),
      servers: store.getPublicServers()
    });
  });
  router.post("/servers/check-all", async (_req, res) => {
    const servers = await health.checkAllServers({ force: true });
    return res.json({
      servers,
      summary: store.getGatewaySummary()
    });
  });
  router.post("/servers/:id/check", async (req, res) => {
    const id = String(req.params.id || "").trim();
    if (!isValidWorkerId(id)) {
      return res.status(404).json({ error: "Unknown worker node id" });
    }
    const server = await health.checkServer(id, { force: true });
    return res.json({
      server,
      summary: store.getGatewaySummary()
    });
  });
  router.post("/servers/:id", (req, res) => {
    const id = String(req.params.id || "").trim();
    if (!isValidWorkerId(id)) {
      return res.status(404).json({ error: "Unknown worker node id" });
    }
    try {
      const updated = store.updateServer(id, {
        name: typeof req.body?.name === "string" ? req.body.name : void 0,
        url: typeof req.body?.url === "string" ? req.body.url : void 0,
        apiKey: typeof req.body?.apiKey === "string" ? req.body.apiKey : void 0,
        clearApiKey: Boolean(req.body?.clearApiKey),
        enabled: typeof req.body?.enabled === "boolean" ? req.body.enabled : void 0,
        priority: typeof req.body?.priority === "number" ? req.body.priority : void 0,
        maxConcurrentRequests: typeof req.body?.maxConcurrentRequests === "number" ? req.body.maxConcurrentRequests : void 0,
        backendType: typeof req.body?.backendType === "string" ? req.body.backendType : void 0
      });
      return res.json({
        server: updated,
        summary: store.getGatewaySummary()
      });
    } catch (err) {
      return res.status(400).json({
        error: err instanceof Error ? err.message : "Invalid server configuration"
      });
    }
  });
  router.post("/workers/bulk-enable", (_req, res) => {
    const servers = store.bulkSetWorkersEnabled(true);
    return res.json({
      servers,
      summary: store.getGatewaySummary()
    });
  });
  router.post("/workers/bulk-disable", (_req, res) => {
    const servers = store.bulkSetWorkersEnabled(false);
    return res.json({
      servers,
      summary: store.getGatewaySummary()
    });
  });
  router.get("/testing-mode", (_req, res) => {
    return res.json({
      testingMode: store.getTestingMode()
    });
  });
  router.post("/testing-mode/start", (req, res) => {
    const workerId = String(req.body?.workerId || "").trim();
    try {
      const state = store.setTestingMode(true, workerId);
      return res.json({
        ok: true,
        testingMode: state,
        summary: store.getGatewaySummary()
      });
    } catch (err) {
      return res.status(400).json({
        error: err instanceof Error ? err.message : "Failed to start testing mode"
      });
    }
  });
  router.post("/testing-mode/stop", (_req, res) => {
    const state = store.setTestingMode(false);
    return res.json({
      ok: true,
      testingMode: state,
      summary: store.getGatewaySummary()
    });
  });
  router.get("/logs", (req, res) => {
    const query = {
      serverId: typeof req.query.serverId === "string" ? req.query.serverId : void 0,
      eventType: typeof req.query.eventType === "string" ? req.query.eventType : void 0,
      level: typeof req.query.level === "string" ? req.query.level : void 0,
      search: typeof req.query.search === "string" ? req.query.search : void 0,
      page: Number(req.query.page) || 1,
      limit: Number(req.query.limit) || 25
    };
    return res.json(store.getServerLogs(query));
  });
  router.get("/attribution", (req, res) => {
    const query = {
      workerId: typeof req.query.workerId === "string" ? req.query.workerId : void 0,
      gatewayId: typeof req.query.gatewayId === "string" ? req.query.gatewayId : void 0,
      mediaType: typeof req.query.mediaType === "string" ? req.query.mediaType : void 0,
      status: typeof req.query.status === "string" ? req.query.status : void 0,
      search: typeof req.query.search === "string" ? req.query.search : void 0,
      page: Number(req.query.page) || 1,
      limit: Number(req.query.limit) || 25
    };
    return res.json(store.getAttributionRecords(query));
  });
  router.post("/settings", (req, res) => {
    const nextSettings = store.updateSettings(req.body || {});
    onSettingsUpdated?.();
    return res.json({
      settings: nextSettings,
      summary: store.getGatewaySummary()
    });
  });
  router.get("/config-bundle", (_req, res) => {
    return res.json({
      instanceId: store.meta.instanceId,
      bundle: store.exportEncryptedSyncBundle(),
      exportedAt: store.nowFn()
    });
  });
  router.post("/config-bundle", async (req, res) => {
    const bundle = typeof req.body?.bundle === "string" ? req.body.bundle.trim() : "";
    if (!bundle) {
      return res.status(400).json({ error: "Encrypted config bundle is required." });
    }
    try {
      const imported = store.importEncryptedSyncBundle(bundle);
      onSettingsUpdated?.();
      const servers = req.body?.checkNow ? await health.checkAllServers({ force: true }) : imported.servers;
      return res.json({
        synced: true,
        instanceId: store.meta.instanceId,
        servers,
        settings: imported.settings,
        summary: store.getGatewaySummary(),
        adminKeyStatus: store.getAdminKeyStatus(getAuthMethod(req))
      });
    } catch (err) {
      return res.status(400).json({
        error: err instanceof Error ? err.message : "Failed to import encrypted config bundle"
      });
    }
  });
  router.use((_req, res) => {
    return res.status(404).json({ error: "Not found" });
  });
  return router;
}

// server/rateLimit.ts
function createSlidingRateLimiter(options = {}) {
  const windowMs = Math.max(1e3, options.windowMs ?? 6e4);
  const maxRequests = Math.max(1, options.maxRequests ?? 120);
  const enabled = options.enabled ?? true;
  const bucket = options.bucket || "default";
  const hits = /* @__PURE__ */ new Map();
  return function rateLimitMiddleware(req, res, next) {
    if (!enabled) return next();
    const ip = (req.ip || req.socket?.remoteAddress || "unknown").trim();
    const key = `${bucket}:${ip}`;
    const now = Date.now();
    const cutoff = now - windowMs;
    const existing = hits.get(key) || [];
    const recent = existing.filter((ts) => ts > cutoff);
    if (recent.length >= maxRequests) {
      const oldest = recent[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1e3));
      res.setHeader("Retry-After", String(retryAfterSec));
      return res.status(429).json({
        error: `Rate limit exceeded. Retry in ${retryAfterSec}s.`,
        code: "RATE_LIMITED"
      });
    }
    recent.push(now);
    hits.set(key, recent);
    if (hits.size > 5e3) {
      for (const [k, list] of hits.entries()) {
        if (list.length === 0 || list[list.length - 1] <= cutoff) {
          hits.delete(k);
        }
      }
    }
    next();
  };
}

// server.ts
var __filename = fileURLToPath(import.meta.url);
var __dirname = path3.dirname(__filename);
var ROOT_DIR = path3.basename(__dirname) === "dist-server" ? path3.resolve(__dirname, "..") : __dirname;
var ALLOWED_DOMAINS = [
  "tiktok.com",
  "vt.tiktok.com",
  "youtube.com",
  "youtu.be",
  "instagram.com",
  "facebook.com",
  "fb.watch"
];
function isExecutableFile(filePath) {
  try {
    fs3.accessSync(filePath, fs3.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
function resolveYtdlpBin(candidates) {
  for (const candidate of candidates) {
    if (!fs3.existsSync(candidate)) continue;
    if (isExecutableFile(candidate)) return candidate;
    try {
      fs3.chmodSync(candidate, 493);
      if (isExecutableFile(candidate)) return candidate;
    } catch {
    }
  }
  return "yt-dlp";
}
function checkBinaryAvailable(bin) {
  if (bin.includes(path3.sep)) {
    return isExecutableFile(bin);
  }
  try {
    const res = spawnSync(bin, ["--version"], { timeout: 3e3, stdio: "ignore" });
    return res.status === 0 || res.error === void 0;
  } catch {
    return false;
  }
}
function cleanupTempFilesWithPrefix(tempDir, prefixName) {
  try {
    const files = fs3.readdirSync(tempDir);
    for (const f of files) {
      if (f.startsWith(prefixName)) {
        try {
          fs3.unlinkSync(path3.join(tempDir, f));
        } catch {
        }
      }
    }
  } catch {
  }
}
function sweepOrphanedTempFiles(tempDir = os.tmpdir(), maxAgeMs = 30 * 60 * 1e3) {
  let removed = 0;
  try {
    const now = Date.now();
    const files = fs3.readdirSync(tempDir);
    for (const f of files) {
      if (!f.startsWith("omnidrop_")) continue;
      const fullPath = path3.join(tempDir, f);
      try {
        const st = fs3.statSync(fullPath);
        if (st.isFile() && now - st.mtimeMs > maxAgeMs) {
          fs3.unlinkSync(fullPath);
          removed += 1;
        }
      } catch {
      }
    }
  } catch {
  }
  return removed;
}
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
function terminateChildProcess(child) {
  try {
    if (!child.killed) {
      child.kill("SIGTERM");
    }
    const forceTimer = setTimeout(() => {
      try {
        if (child.exitCode === null && !child.killed) {
          child.kill("SIGKILL");
        }
      } catch {
      }
    }, 1500);
    forceTimer.unref?.();
  } catch {
  }
}
function createWorkerApp(options = {}) {
  const env = options.env || process.env;
  const app = express3();
  app.set("trust proxy", 1);
  const APP_API_KEY = (env.APP_API_KEY || "").trim();
  const LOCAL_YTDLP = path3.resolve(ROOT_DIR, "bin/yt-dlp");
  const YTDLP_BIN = options.ytdlpBinPath || resolveYtdlpBin([LOCAL_YTDLP, "/tmp/yt-dlp"]);
  const maxConcurrentInfo = options.maxConcurrentInfo ?? Math.max(1, parseInt(env.MAX_CONCURRENT_INFO || "4", 10) || 4);
  const maxConcurrentDownloads = options.maxConcurrentDownloads ?? Math.max(1, parseInt(env.MAX_CONCURRENT_DOWNLOADS || "2", 10) || 2);
  let activeInfoJobs = 0;
  let activeDownloadJobs = 0;
  const activeChildren = /* @__PURE__ */ new Set();
  const activeDownloadIds = /* @__PURE__ */ new Set();
  const ytdlpReady = YTDLP_BIN === "yt-dlp" ? true : isExecutableFile(YTDLP_BIN);
  const ffmpegReady = env.NODE_ENV === "test" ? true : checkBinaryAvailable("ffmpeg");
  const useEmbeddedGateway = options.enableEmbeddedGatewayRoutes ?? env.GATEWAY_EMBEDDED !== "false";
  const gwStore = useEmbeddedGateway ? createGatewayStore({
    env,
    stateDir: options.stateDir,
    allowPrivateWorkers: options.allowPrivateWorkers
  }) : null;
  const gwHealth = gwStore ? createGatewayHealthManager(gwStore) : null;
  const devAuth = createDevAuthController({
    env,
    stateDir: options.stateDir,
    ytdlpBinPath: YTDLP_BIN,
    diagnosticsProvider: {
      getStats: () => ({
        activeInfoJobs,
        maxConcurrentInfo,
        activeDownloadJobs,
        maxConcurrentDownloads,
        ffmpegReady
      })
    },
    gateway: gwStore && gwHealth ? {
      store: gwStore,
      health: gwHealth
    } : void 0
  });
  const envRateMax = env.RATE_LIMIT_MAX ? parseInt(env.RATE_LIMIT_MAX, 10) : NaN;
  const rateLimitEnabled = options.rateLimitMax !== void 0 || Number.isFinite(envRateMax) || env.NODE_ENV !== "test";
  const resolvedRateMax = options.rateLimitMax ?? (Number.isFinite(envRateMax) && envRateMax > 0 ? envRateMax : 120);
  const resolvedRateWindow = options.rateLimitWindowMs ?? 6e4;
  const workerRateLimiter = createSlidingRateLimiter({
    enabled: rateLimitEnabled,
    maxRequests: resolvedRateMax,
    windowMs: resolvedRateWindow,
    bucket: "worker-api"
  });
  const adminRateLimiter = createSlidingRateLimiter({
    enabled: rateLimitEnabled,
    maxRequests: Math.min(resolvedRateMax, 120),
    windowMs: resolvedRateWindow,
    bucket: "worker-gw-admin"
  });
  function verifyApiKey(req, res, next) {
    if (APP_API_KEY) {
      const providedRaw = req.headers["x-api-key"];
      const key = typeof providedRaw === "string" ? providedRaw.trim() : "";
      if (!key || !timingSafeMatch(key, APP_API_KEY)) {
        return res.status(401).json({ error: "Invalid or missing API key (x-api-key header required)" });
      }
    }
    next();
  }
  app.use("/api/dev", express3.json({ limit: "64kb" }), devAuth.router);
  app.use("/dev", express3.json({ limit: "64kb" }), devAuth.router);
  if (gwStore && gwHealth) {
    const gwAdminRouter = createGatewayAdminRouter({
      store: gwStore,
      health: gwHealth,
      corsMiddleware: devAuth.devCorsMiddleware,
      requireGatewayAccess: devAuth.requireGatewayAccess,
      verifyClientApiKey: verifyApiKey,
      rateLimiter: adminRateLimiter
    });
    app.use("/gateway-admin", express3.json({ limit: "64kb" }), gwAdminRouter);
    app.use("/api/gateway-admin", express3.json({ limit: "64kb" }), gwAdminRouter);
  }
  app.use(
    cors({
      allowedHeaders: [
        "Content-Type",
        "Authorization",
        "X-Requested-With",
        "x-api-key",
        "x-gateway-admin-key",
        "x-idempotency-key",
        "x-request-id"
      ]
    })
  );
  app.use(express3.json({ limit: "64kb" }));
  const handleHealth = (req, res) => {
    const startNs = process.hrtime.bigint();
    res.json({
      status: "ok",
      service: "omnidrop-worker",
      role: "worker",
      version: "2.0.0",
      buildId: "omnidrop-worker-hardened",
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      capacity: {
        activeInfoJobs,
        maxConcurrentInfo,
        availableInfoSlots: Math.max(0, maxConcurrentInfo - activeInfoJobs),
        activeDownloadJobs,
        maxConcurrentDownloads,
        availableDownloadSlots: Math.max(0, maxConcurrentDownloads - activeDownloadJobs)
      },
      routes: {
        health: true,
        info: true,
        download: true,
        speedtest: true,
        devStatus: true,
        gateway: Boolean(gwStore),
        gatewayAdmin: Boolean(gwStore)
      },
      gateway: gwStore ? (() => {
        const summary = gwStore.getGatewaySummary();
        return {
          instanceId: summary.instanceId,
          strategy: summary.strategy,
          overallStatus: summary.overallStatus,
          onlineCount: summary.onlineCount,
          recoveringCount: summary.recoveringCount,
          unhealthyCount: summary.unhealthyCount,
          configuredCount: summary.configuredCount,
          openCircuitsCount: summary.openCircuitsCount,
          halfOpenCircuitsCount: summary.halfOpenCircuitsCount,
          activeRequests: summary.activeRequests,
          activeServerId: summary.activeServerId
        };
      })() : void 0,
      devAuth: {
        mounted: true,
        routes: gwStore ? ["/api/dev", "/dev", "/gateway-admin", "/api/gateway-admin"] : ["/api/dev", "/dev"],
        configured: devAuth.validation.ready,
        authRequired: true,
        apiKeyProtected: Boolean(APP_API_KEY),
        adminKeyConfigured: gwStore ? gwStore.isAdminKeyConfigured() : Boolean((env.GATEWAY_ADMIN_KEY || "").trim())
      }
    });
    const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
    if (env.NODE_ENV !== "test") {
      console.log(`[OmniDrop Health] ${req.method} ${req.path} -> ${res.statusCode} (${elapsedMs.toFixed(1)}ms)`);
    }
  };
  app.get("/health", handleHealth);
  app.get("/api/health", handleHealth);
  const handleSpeedtest = async (req, res) => {
    const rawSize = parseInt(String(req.query?.size || "2000000"), 10);
    const size = Number.isFinite(rawSize) && rawSize > 0 ? Math.min(rawSize, 5e6) : 2e6;
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Length", String(size));
    res.setHeader("Content-Encoding", "identity");
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    res.send(crypto4.randomBytes(size));
  };
  app.get("/speedtest", verifyApiKey, workerRateLimiter, handleSpeedtest);
  app.get("/api/speedtest", verifyApiKey, workerRateLimiter, handleSpeedtest);
  const handleInfo = async (req, res) => {
    let url;
    try {
      url = validateUrl(req.body?.url);
    } catch (err) {
      return res.status(err.status || 400).json({ error: err.message || "Invalid video URL." });
    }
    if (activeInfoJobs >= maxConcurrentInfo) {
      res.setHeader("Retry-After", "3");
      return res.status(503).json({
        error: "Worker metadata queue is busy. Retrying shortly...",
        code: "WORKER_BUSY"
      });
    }
    activeInfoJobs += 1;
    let released = false;
    const releaseSlot = () => {
      if (!released) {
        released = true;
        activeInfoJobs = Math.max(0, activeInfoJobs - 1);
      }
    };
    const args = [
      "--dump-single-json",
      "--skip-download",
      "--no-warnings",
      "--socket-timeout",
      "15",
      url
    ];
    const child = spawn(YTDLP_BIN, args, { timeout: 3e4 });
    activeChildren.add(child);
    let stdout = "";
    let stderr = "";
    let settled = false;
    const onClientClose = () => {
      if (!settled && !res.writableFinished) {
        settled = true;
        terminateChildProcess(child);
        releaseSlot();
      }
    };
    res.once("close", onClientClose);
    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("close", (code) => {
      activeChildren.delete(child);
      res.off("close", onClientClose);
      releaseSlot();
      if (settled || res.headersSent) return;
      settled = true;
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
          if (typeof f.height === "number") detectedHeights.add(f.height);
          const fsVal = f.filesize || f.filesize_approx || 0;
          if (fsVal > estFilesize) estFilesize = fsVal;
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
    child.on("error", (err) => {
      activeChildren.delete(child);
      res.off("close", onClientClose);
      releaseSlot();
      if (settled || res.headersSent) return;
      settled = true;
      console.error(`[OmniDrop Extractor] /info spawn failed (code=${err?.code || "UNKNOWN"})`);
      return res.status(500).json({ error: "Failed to spawn video extractor service." });
    });
  };
  app.post("/info", verifyApiKey, workerRateLimiter, handleInfo);
  app.post("/api/info", verifyApiKey, workerRateLimiter, handleInfo);
  const handleDownload = async (req, res) => {
    let url;
    try {
      url = validateUrl(req.body?.url);
    } catch (err) {
      return res.status(err.status || 400).json({ error: err.message || "Invalid video URL." });
    }
    const idempotencyKeyRaw = typeof req.headers["x-idempotency-key"] === "string" && req.headers["x-idempotency-key"].trim() || typeof req.headers["x-request-id"] === "string" && req.headers["x-request-id"].trim() || "";
    if (idempotencyKeyRaw) {
      if (activeDownloadIds.has(idempotencyKeyRaw)) {
        return res.status(409).json({
          error: "Duplicate download job already in progress.",
          code: "DUPLICATE_JOB_IN_PROGRESS"
        });
      }
      activeDownloadIds.add(idempotencyKeyRaw);
    }
    if (activeDownloadJobs >= maxConcurrentDownloads) {
      if (idempotencyKeyRaw) activeDownloadIds.delete(idempotencyKeyRaw);
      res.setHeader("Retry-After", "5");
      return res.status(503).json({
        error: "Worker download capacity is full. Please retry shortly.",
        code: "WORKER_BUSY"
      });
    }
    activeDownloadJobs += 1;
    let released = false;
    const releaseSlot = () => {
      if (!released) {
        released = true;
        activeDownloadJobs = Math.max(0, activeDownloadJobs - 1);
        if (idempotencyKeyRaw) {
          activeDownloadIds.delete(idempotencyKeyRaw);
        }
      }
    };
    const quality = (req.body?.quality || "best").toString().toLowerCase().trim();
    const uniqueId = `${Date.now().toString(36)}_${crypto4.randomBytes(4).toString("hex")}`;
    const tempDir = os.tmpdir();
    const prefixName = `omnidrop_${uniqueId}`;
    const tempPrefix = path3.join(tempDir, prefixName);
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
    activeChildren.add(child);
    let settled = false;
    let stderr = "";
    let clientDisconnected = false;
    const cleanupAll = () => cleanupTempFilesWithPrefix(tempDir, prefixName);
    const onClientCloseBeforeStream = () => {
      if (!res.writableFinished && !settled) {
        clientDisconnected = true;
        settled = true;
        terminateChildProcess(child);
        cleanupAll();
        releaseSlot();
      }
    };
    res.once("close", onClientCloseBeforeStream);
    req.once("aborted", onClientCloseBeforeStream);
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("close", (code) => {
      activeChildren.delete(child);
      res.off("close", onClientCloseBeforeStream);
      req.off("aborted", onClientCloseBeforeStream);
      if (clientDisconnected || settled || res.headersSent) {
        cleanupAll();
        releaseSlot();
        return;
      }
      settled = true;
      if (code !== 0) {
        cleanupAll();
        releaseSlot();
        const lower = stderr.toLowerCase();
        const statusCode = lower.includes("404") || lower.includes("not found") ? 404 : 400;
        return res.status(statusCode).json({
          error: "Download failed. The media may be protected, restricted, or unavailable."
        });
      }
      const expectedExts = isAudio ? [".mp3", ".m4a"] : [".mp4", ".mkv", ".webm"];
      let foundPath = "";
      for (const ext2 of expectedExts) {
        const candidate = `${tempPrefix}${ext2}`;
        if (fs3.existsSync(candidate)) {
          foundPath = candidate;
          break;
        }
      }
      if (!foundPath) {
        try {
          const files = fs3.readdirSync(tempDir);
          const match = files.find((f) => f.startsWith(prefixName));
          if (match) foundPath = path3.join(tempDir, match);
        } catch {
        }
      }
      if (!foundPath || !fs3.existsSync(foundPath)) {
        cleanupAll();
        releaseSlot();
        return res.status(500).json({ error: "Downloaded file could not be finalized." });
      }
      const stat = fs3.statSync(foundPath);
      const ext = path3.extname(foundPath) || (isAudio ? ".mp3" : ".mp4");
      const filename = `OmniDrop_${uniqueId}${ext}`;
      const contentType = isAudio ? "audio/mpeg" : "video/mp4";
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.setHeader("Content-Type", contentType);
      res.setHeader("Content-Length", stat.size);
      res.setHeader("X-OmniDrop-Request-Id", uniqueId);
      res.setHeader("X-OmniDrop-Worker", (env.WORKER_ID || "worker-01").trim());
      res.setHeader("X-OmniDrop-Worker-Name", (env.WORKER_NAME || "Worker 01").trim());
      res.setHeader("X-OmniDrop-Gateway", "direct-worker");
      const fileStream = fs3.createReadStream(foundPath);
      const finishStreamCleanup = () => {
        cleanupAll();
        releaseSlot();
      };
      fileStream.on("error", () => {
        finishStreamCleanup();
        if (!res.writableEnded) res.destroy();
      });
      res.once("close", () => {
        fileStream.destroy();
        finishStreamCleanup();
      });
      res.once("finish", finishStreamCleanup);
      fileStream.pipe(res);
    });
    child.on("error", (err) => {
      activeChildren.delete(child);
      res.off("close", onClientCloseBeforeStream);
      req.off("aborted", onClientCloseBeforeStream);
      cleanupAll();
      releaseSlot();
      if (settled || res.headersSent) return;
      settled = true;
      console.error(`[OmniDrop Extractor] /download spawn failed (code=${err?.code || "UNKNOWN"})`);
      return res.status(500).json({ error: "Failed to execute video download processor." });
    });
  };
  app.post("/download", verifyApiKey, workerRateLimiter, handleDownload);
  app.post("/api/download", verifyApiKey, workerRateLimiter, handleDownload);
  return {
    app,
    devAuth,
    ytdlpReady,
    ffmpegReady,
    shutdownChildren: () => {
      for (const c of activeChildren) terminateChildProcess(c);
      gwHealth?.stopScheduler();
    },
    getStats: () => ({ activeInfoJobs, activeDownloadJobs, maxConcurrentInfo, maxConcurrentDownloads })
  };
}
async function startServer() {
  const PORT = parseInt(process.env.PORT || "3000", 10);
  const removedOrphans = sweepOrphanedTempFiles();
  const orphanInterval = setInterval(() => sweepOrphanedTempFiles(), 10 * 60 * 1e3);
  orphanInterval.unref?.();
  const worker = createWorkerApp();
  const { app } = worker;
  const httpServer = http2.createServer(app);
  httpServer.requestTimeout = 3e5;
  httpServer.headersTimeout = 3e4;
  httpServer.keepAliveTimeout = 65e3;
  console.log(
    `[OmniDrop Startup] Initializing server (pid=${process.pid}, env=${process.env.NODE_ENV || "development"}, port=${PORT}, ytdlpReady=${worker.ytdlpReady}, ffmpegReady=${worker.ffmpegReady}, sweptOrphans=${removedOrphans})`
  );
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false
      },
      appType: "spa"
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path3.resolve(ROOT_DIR, "dist");
    const indexPath = path3.resolve(distPath, "index.html");
    if (fs3.existsSync(distPath)) {
      app.use(express3.static(distPath));
    }
    app.get("*", (req, res) => {
      if (req.path.startsWith("/api/") || req.path.startsWith("/dev/") || req.path.startsWith("/gateway-admin")) {
        return res.status(404).json({ error: "Not found" });
      }
      if (fs3.existsSync(indexPath)) {
        return res.sendFile(indexPath);
      }
      return res.status(404).json({ error: "Frontend bundle not built" });
    });
  }
  httpServer.on("error", (err) => {
    console.error(
      `[OmniDrop Startup] HTTP bind failed on 0.0.0.0:${PORT} (code=${err.code || "UNKNOWN"}): ${err.message}`
    );
    clearInterval(orphanInterval);
    worker.shutdownChildren();
    process.exit(1);
  });
  const handleSignal = (signal) => {
    console.log(`[OmniDrop Shutdown] Received ${signal}, closing server...`);
    clearInterval(orphanInterval);
    worker.shutdownChildren();
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5e3).unref();
  };
  process.on("SIGTERM", () => handleSignal("SIGTERM"));
  process.on("SIGINT", () => handleSignal("SIGINT"));
  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(
      `[OmniDrop] Express worker listening on 0.0.0.0:${PORT} | routes=/health,/api/health,/info,/download,/speedtest,/api/dev/status`
    );
  });
}
var isEntrypoint = typeof process !== "undefined" && Array.isArray(process.argv) && process.argv[1] && (process.argv[1].endsWith("server.ts") || process.argv[1].endsWith("server.mjs"));
if (isEntrypoint) {
  startServer().catch((err) => {
    console.error("[OmniDrop Startup] Failed to start server:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
export {
  createWorkerApp,
  sweepOrphanedTempFiles
};
