// gateway.ts
import "dotenv/config";
import express3 from "express";
import http3 from "node:http";
import crypto4 from "node:crypto";
import cors from "cors";
import path3 from "node:path";
import fs3 from "node:fs";
import { fileURLToPath } from "node:url";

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

// server/gateway/store.ts
import fs2 from "node:fs";
import path2 from "node:path";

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

// server/gateway/proxy.ts
import http2 from "node:http";
import https2 from "node:https";
import { URL as URL3 } from "node:url";
var RETRYABLE_UPSTREAM_STATUSES = /* @__PURE__ */ new Set([502, 503, 504]);
var SAFE_RESPONSE_HEADERS = [
  "content-type",
  "content-length",
  "content-disposition",
  "content-encoding",
  "cache-control",
  "accept-ranges",
  "content-range"
];
function serializeRequestBody(req) {
  if (req.method === "GET" || req.method === "HEAD") {
    return null;
  }
  if (req.body === void 0 || req.body === null) {
    return null;
  }
  if (Buffer.isBuffer(req.body)) {
    return req.body;
  }
  if (typeof req.body === "string") {
    return Buffer.from(req.body, "utf8");
  }
  return Buffer.from(JSON.stringify(req.body), "utf8");
}
function computeBackoffWithJitterMs(attemptIndex, baseMs, maxMs) {
  if (baseMs <= 0 || maxMs <= 0) return 0;
  const exp = Math.min(maxMs, baseMs * Math.pow(2, attemptIndex));
  const jitter = Math.floor(Math.random() * Math.max(1, Math.round(exp * 0.35)));
  return Math.min(maxMs, Math.round(exp * 0.75) + jitter);
}
function sleepAbortable(ms, signal) {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(t);
      signal.offAbort(done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal.onAbort(done);
  });
}
function dispatchWorkerPreHeader(options) {
  const {
    worker,
    upstreamPath,
    method,
    bodyBuffer,
    connectTimeoutMs,
    responseTimeoutMs,
    idempotencyKey,
    clientSignal
  } = options;
  return new Promise((resolve) => {
    let target;
    try {
      target = new URL3(`${worker.url}${upstreamPath}`);
    } catch {
      resolve({
        kind: "retryable_failure",
        errorCode: "INVALID_WORKER_URL",
        errorReason: "Malformed worker URL",
        openCircuit: true
      });
      return;
    }
    const transport = target.protocol === "https:" ? https2 : http2;
    const headers = {
      Accept: "*/*",
      "User-Agent": "OmniDrop-Gateway/2.0"
    };
    if (worker.apiKey) {
      headers["x-api-key"] = worker.apiKey;
    }
    if (idempotencyKey) {
      headers["x-request-id"] = idempotencyKey;
    }
    if (bodyBuffer !== null) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = bodyBuffer.length;
    }
    let settled = false;
    let connectTimer = null;
    let responseTimer = null;
    let socketConnected = false;
    const clearTimers = () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (responseTimer) {
        clearTimeout(responseTimer);
        responseTimer = null;
      }
    };
    const workerReq = transport.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === "https:" ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method,
      headers
    });
    const onClientAbort = () => {
      clearTimers();
      if (!settled) {
        settled = true;
        workerReq.destroy(new Error("CLIENT_ABORTED"));
        resolve({
          kind: "retryable_failure",
          errorCode: "CLIENT_ABORTED",
          errorReason: "Client disconnected before response",
          openCircuit: false
        });
      }
    };
    if (clientSignal.aborted) {
      onClientAbort();
      return;
    }
    clientSignal.onAbort(onClientAbort);
    connectTimer = setTimeout(() => {
      if (!socketConnected && !settled) {
        settled = true;
        clearTimers();
        clientSignal.offAbort(onClientAbort);
        workerReq.destroy(new Error("ETIMEDOUT"));
        resolve({
          kind: "retryable_failure",
          errorCode: "CONNECT_TIMEOUT",
          errorReason: `Worker connect timed out after ${connectTimeoutMs}ms`,
          openCircuit: true
        });
      }
    }, connectTimeoutMs);
    responseTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        clearTimers();
        clientSignal.offAbort(onClientAbort);
        workerReq.destroy(new Error("ETIMEDOUT"));
        resolve({
          kind: "retryable_failure",
          errorCode: "RESPONSE_TIMEOUT",
          errorReason: `Worker response headers timed out after ${responseTimeoutMs}ms`,
          openCircuit: false
        });
      }
    }, responseTimeoutMs);
    workerReq.on("socket", (sock) => {
      sock.once("connect", () => {
        socketConnected = true;
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
      });
    });
    workerReq.on("response", (upstreamRes) => {
      clearTimers();
      clientSignal.offAbort(onClientAbort);
      if (settled) {
        upstreamRes.destroy();
        return;
      }
      settled = true;
      const status = upstreamRes.statusCode || 502;
      if (status === 401) {
        upstreamRes.resume();
        resolve({
          kind: "retryable_failure",
          statusCode: 502,
          errorCode: "WORKER_AUTH_401",
          errorReason: "Worker rejected gateway credentials",
          openCircuit: true
        });
        return;
      }
      if (RETRYABLE_UPSTREAM_STATUSES.has(status)) {
        upstreamRes.resume();
        resolve({
          kind: "retryable_failure",
          statusCode: status,
          errorCode: `HTTP_${status}`,
          errorReason: `Worker returned HTTP ${status}`,
          openCircuit: status === 502 || status === 503
        });
        return;
      }
      if (status >= 200 && status < 300) {
        resolve({
          kind: "headers_ready",
          statusCode: status,
          upstreamRes,
          workerReq
        });
        return;
      }
      resolve({
        kind: "direct_http_response",
        statusCode: status,
        upstreamRes,
        workerReq
      });
    });
    workerReq.on("error", (err) => {
      clearTimers();
      clientSignal.offAbort(onClientAbort);
      if (settled) return;
      settled = true;
      resolve({
        kind: "retryable_failure",
        errorCode: err.code || "UPSTREAM_ERROR",
        errorReason: "Worker connection failed",
        openCircuit: true
      });
    });
    if (bodyBuffer !== null) {
      workerReq.write(bodyBuffer);
    }
    workerReq.end();
  });
}
function createGatewayProxy(store) {
  const activeIdempotencyKeys = /* @__PURE__ */ new Set();
  async function handleProxyRequest(req, res, options) {
    const isLongDownload = Boolean(options.isLongDownload);
    const isTestTraffic = req.headers["x-omnidrop-test-mode"] === "true" || Boolean(req.headers["x-omnidrop-force-worker"]);
    const forceWorkerRaw = req.headers["x-omnidrop-force-worker"];
    const forceWorkerId = typeof forceWorkerRaw === "string" && forceWorkerRaw.trim() ? forceWorkerRaw.trim() : void 0;
    const idempotencyHeader = String(
      req.headers["x-idempotency-key"] || req.headers["x-request-id"] || ""
    ).trim();
    const uniqueRequestId = idempotencyHeader || `req_${store.nowFn().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const reqBodyObj = req.body && typeof req.body === "object" ? req.body : {};
    const quality = String(reqBodyObj.quality || "best");
    const isAudio = quality === "audio";
    const mediaType = isAudio ? "audio" : "video";
    const mediaTitle = String(
      reqBodyObj.title || reqBodyObj.url || (isLongDownload ? "Media Download" : "Media Info")
    ).slice(0, 100);
    if (isLongDownload && idempotencyHeader) {
      if (activeIdempotencyKeys.has(idempotencyHeader)) {
        return res.status(409).json({
          error: "A download job with this request identifier is already in progress.",
          code: "DUPLICATE_JOB_IN_PROGRESS"
        });
      }
      activeIdempotencyKeys.add(idempotencyHeader);
    }
    const abortListeners = /* @__PURE__ */ new Set();
    const clientSignal = {
      aborted: res.destroyed || res.writableEnded,
      onAbort: (fn) => abortListeners.add(fn),
      offAbort: (fn) => abortListeners.delete(fn)
    };
    const handlePreHeaderClose = () => {
      if (!res.headersSent && !res.writableFinished) {
        clientSignal.aborted = true;
        for (const fn of abortListeners) {
          try {
            fn();
          } catch {
          }
        }
      }
    };
    res.on("close", handlePreHeaderClose);
    try {
      const gatewaySettings = store.getPublicSettings();
      const candidates = store.getInternalRankedCandidates({
        isLongDownload,
        advanceCursor: true,
        isTestTraffic,
        forceWorkerId
      });
      if (candidates.length === 0) {
        const allServers = store.getPublicServers().filter((s) => s.enabled && Boolean(s.url));
        const anyClosedHealthy = allServers.some((s) => s.circuitState === "closed" && s.healthStatus !== "unhealthy");
        if (anyClosedHealthy) {
          res.setHeader("Retry-After", "3");
          return res.status(503).json({
            error: "All healthy workers are currently at maximum concurrent capacity. Please retry shortly.",
            code: "WORKERS_AT_CAPACITY"
          });
        }
        return res.status(503).json({
          error: "No healthy backend workers are currently available. Please try again shortly.",
          code: "NO_AVAILABLE_WORKERS"
        });
      }
      const bodyBuffer = serializeRequestBody(req);
      const maxAttempts = gatewaySettings.failoverEnabled ? Math.min(candidates.length, gatewaySettings.maxRetryAttempts) : 1;
      const baseResponseTimeoutMs = isLongDownload ? Math.max(gatewaySettings.responseTimeoutMs, 15e4) : gatewaySettings.responseTimeoutMs;
      const totalDeadlineMs = isLongDownload ? Math.max(gatewaySettings.requestDeadlineMs, 18e4) : gatewaySettings.requestDeadlineMs;
      const deadlineAt = store.nowFn() + totalDeadlineMs;
      let lastFailureMessage = "Backend workers failed to respond.";
      let lastStatus = 502;
      let attemptsMade = 0;
      for (let i = 0; i < candidates.length && attemptsMade < maxAttempts; i++) {
        if (clientSignal.aborted || res.headersSent) return;
        const remainingBudgetMs = deadlineAt - store.nowFn();
        if (remainingBudgetMs <= 100 && attemptsMade > 0) {
          lastFailureMessage = "Request failover budget exceeded";
          lastStatus = 504;
          break;
        }
        const worker = candidates[i];
        const slot = store.tryAcquireWorkerSlot(worker.id, { isLongDownload, isTestTraffic });
        if (!slot.acquired) {
          if (slot.reason === "WORKER_AT_CAPACITY") {
            lastFailureMessage = "Workers are currently busy";
            lastStatus = 503;
          }
          continue;
        }
        if (attemptsMade > 0 && gatewaySettings.retryBaseDelayMs > 0) {
          const backoffMs = computeBackoffWithJitterMs(
            attemptsMade - 1,
            gatewaySettings.retryBaseDelayMs,
            gatewaySettings.retryMaxDelayMs
          );
          const boundedSleepMs = Math.min(backoffMs, Math.max(0, deadlineAt - store.nowFn() - 150));
          if (boundedSleepMs > 0) {
            await sleepAbortable(boundedSleepMs, clientSignal);
            if (clientSignal.aborted || res.headersSent) {
              store.releaseWorkerSlot(worker.id, slot.isHalfOpenProbe);
              return;
            }
          }
        }
        attemptsMade += 1;
        const attemptStartNs = process.hrtime.bigint();
        const effectiveResponseTimeoutMs = Math.max(
          250,
          Math.min(baseResponseTimeoutMs, Math.max(250, deadlineAt - store.nowFn()))
        );
        const effectiveConnectTimeoutMs = Math.min(
          gatewaySettings.connectTimeoutMs,
          effectiveResponseTimeoutMs
        );
        let slotReleased = false;
        const releaseSlotOnce = () => {
          if (!slotReleased) {
            slotReleased = true;
            store.releaseWorkerSlot(worker.id, slot.isHalfOpenProbe);
          }
        };
        try {
          const attempt = await dispatchWorkerPreHeader({
            worker,
            upstreamPath: options.upstreamPath,
            method: req.method,
            bodyBuffer,
            connectTimeoutMs: effectiveConnectTimeoutMs,
            responseTimeoutMs: effectiveResponseTimeoutMs,
            idempotencyKey: idempotencyHeader || void 0,
            clientSignal
          });
          if (clientSignal.aborted) {
            attempt.upstreamRes?.destroy();
            attempt.workerReq?.destroy();
            releaseSlotOnce();
            return;
          }
          if (attempt.kind === "retryable_failure") {
            releaseSlotOnce();
            store.recordProxyFailure(
              worker.id,
              attempt.errorCode || "UPSTREAM_ERROR",
              attempt.errorReason || "Worker failed before headers",
              Boolean(attempt.openCircuit)
            );
            lastFailureMessage = attempt.errorReason || lastFailureMessage;
            if (attempt.statusCode) {
              lastStatus = attempt.statusCode;
            } else if (attempt.errorCode === "RESPONSE_TIMEOUT" || attempt.errorCode === "CONNECT_TIMEOUT") {
              lastStatus = 504;
            }
            continue;
          }
          const upstreamRes = attempt.upstreamRes;
          const workerReq = attempt.workerReq;
          const statusCode = attempt.statusCode || 200;
          if (attempt.kind === "direct_http_response") {
            const elapsedMs = Number(process.hrtime.bigint() - attemptStartNs) / 1e6;
            if (statusCode >= 500) {
              store.recordProxyFailure(worker.id, `HTTP_${statusCode}`, `Worker returned HTTP ${statusCode}`, false);
            } else {
              store.recordProxySuccess(worker.id, elapsedMs);
            }
            res.status(statusCode);
            for (const hdr of SAFE_RESPONSE_HEADERS) {
              const val = upstreamRes.headers[hdr];
              if (val !== void 0) res.setHeader(hdr, val);
            }
            res.setHeader("X-OmniDrop-Request-Id", uniqueRequestId);
            res.setHeader("X-OmniDrop-Worker", worker.id);
            res.setHeader("X-OmniDrop-Worker-Name", worker.name);
            res.setHeader("X-OmniDrop-Gateway", store.meta.instanceId);
            res.setHeader("X-OmniDrop-Duration-Ms", String(Math.round(elapsedMs)));
            upstreamRes.on("end", releaseSlotOnce);
            upstreamRes.on("close", releaseSlotOnce);
            upstreamRes.on("error", () => {
              releaseSlotOnce();
              if (!res.writableEnded) res.destroy();
            });
            res.once("close", releaseSlotOnce);
            upstreamRes.pipe(res);
            res.off("close", handlePreHeaderClose);
            return;
          }
          res.off("close", handlePreHeaderClose);
          res.status(statusCode);
          for (const hdr of SAFE_RESPONSE_HEADERS) {
            const val = upstreamRes.headers[hdr];
            if (val !== void 0) res.setHeader(hdr, val);
          }
          res.setHeader("X-OmniDrop-Request-Id", uniqueRequestId);
          res.setHeader("X-OmniDrop-Worker", worker.id);
          res.setHeader("X-OmniDrop-Worker-Name", worker.name);
          res.setHeader("X-OmniDrop-Gateway", store.meta.instanceId);
          let streamFinishedCleanly = false;
          let streamFailed = false;
          await new Promise((resolveStream) => {
            const finalize = () => {
              releaseSlotOnce();
              resolveStream();
            };
            const onClientCloseDuringStream = () => {
              if (!streamFinishedCleanly) {
                workerReq.destroy();
                upstreamRes.destroy();
                finalize();
              }
            };
            res.once("close", onClientCloseDuringStream);
            upstreamRes.on("end", () => {
              if (!upstreamRes.complete) {
                streamFailed = true;
                store.recordProxyFailure(
                  worker.id,
                  "MID_STREAM_TRUNCATED",
                  "Upstream stream ended before completion",
                  false
                );
                if (isLongDownload) {
                  store.appendAttribution({
                    requestId: uniqueRequestId,
                    timestamp: store.nowFn(),
                    durationMs: Math.round(Number(process.hrtime.bigint() - attemptStartNs) / 1e6),
                    mediaTitle,
                    mediaType,
                    quality,
                    platform: String(reqBodyObj.platform || "video"),
                    gatewayId: store.meta.instanceId,
                    gatewayName: `Gateway (${store.meta.instanceId})`,
                    workerId: worker.id,
                    workerName: worker.name,
                    status: "failed",
                    statusCode: 500,
                    errorCode: "MID_STREAM_TRUNCATED",
                    errorMessage: "Upstream stream ended before completion"
                  });
                }
                if (!res.writableEnded) {
                  res.destroy(new Error("Upstream stream terminated early"));
                }
                res.off("close", onClientCloseDuringStream);
                finalize();
                return;
              }
              streamFinishedCleanly = true;
              const elapsedMs = Number(process.hrtime.bigint() - attemptStartNs) / 1e6;
              store.recordProxySuccess(worker.id, elapsedMs);
              if (isLongDownload) {
                store.appendAttribution({
                  requestId: uniqueRequestId,
                  timestamp: store.nowFn(),
                  durationMs: Math.round(elapsedMs),
                  mediaTitle,
                  mediaType,
                  quality,
                  platform: String(reqBodyObj.platform || "video"),
                  gatewayId: store.meta.instanceId,
                  gatewayName: `Gateway (${store.meta.instanceId})`,
                  workerId: worker.id,
                  workerName: worker.name,
                  status: "success",
                  statusCode
                });
              }
              res.off("close", onClientCloseDuringStream);
              finalize();
            });
            const abortMidStream = (err) => {
              if (streamFinishedCleanly || streamFailed) return;
              streamFailed = true;
              store.recordProxyFailure(
                worker.id,
                err?.code || "MID_STREAM_ERROR",
                "Stream error after response headers were sent",
                false
              );
              if (isLongDownload) {
                store.appendAttribution({
                  requestId: uniqueRequestId,
                  timestamp: store.nowFn(),
                  durationMs: Math.round(Number(process.hrtime.bigint() - attemptStartNs) / 1e6),
                  mediaTitle,
                  mediaType,
                  quality,
                  platform: String(reqBodyObj.platform || "video"),
                  gatewayId: store.meta.instanceId,
                  gatewayName: `Gateway (${store.meta.instanceId})`,
                  workerId: worker.id,
                  workerName: worker.name,
                  status: "failed",
                  statusCode: 500,
                  errorCode: err?.code || "MID_STREAM_ERROR",
                  errorMessage: "Stream error after response headers were sent"
                });
              }
              workerReq.destroy();
              upstreamRes.destroy();
              if (!res.writableEnded) {
                res.destroy(err);
              }
              res.off("close", onClientCloseDuringStream);
              finalize();
            };
            upstreamRes.on("error", abortMidStream);
            upstreamRes.once("aborted", () => abortMidStream(new Error("Upstream aborted mid-stream")));
            upstreamRes.once("close", () => {
              if (!streamFinishedCleanly && !streamFailed) {
                abortMidStream(new Error("Upstream connection closed before completion"));
              }
            });
            workerReq.on("error", abortMidStream);
            res.on("error", () => {
              workerReq.destroy();
              upstreamRes.destroy();
              finalize();
            });
            upstreamRes.pipe(res);
          });
          return;
        } catch {
          releaseSlotOnce();
        }
      }
      if (!res.headersSent) {
        if (isLongDownload) {
          store.appendAttribution({
            requestId: uniqueRequestId,
            timestamp: store.nowFn(),
            durationMs: 0,
            mediaTitle,
            mediaType,
            quality,
            platform: String(reqBodyObj.platform || "video"),
            gatewayId: store.meta.instanceId,
            gatewayName: `Gateway (${store.meta.instanceId})`,
            workerId: candidates[0]?.id || "worker-01",
            workerName: candidates[0]?.name || "All Workers",
            status: "failed",
            statusCode: lastStatus,
            errorCode: attemptsMade === 0 ? "WORKERS_AT_CAPACITY" : "ALL_WORKERS_UNAVAILABLE",
            errorMessage: lastFailureMessage
          });
        }
        if (lastStatus === 503) {
          res.setHeader("Retry-After", "3");
        }
        res.status(lastStatus).json({
          error: `Backend workers unavailable (${lastFailureMessage}).`,
          code: attemptsMade === 0 ? "WORKERS_AT_CAPACITY" : "ALL_WORKERS_UNAVAILABLE"
        });
      }
    } finally {
      if (isLongDownload && idempotencyHeader) {
        activeIdempotencyKeys.delete(idempotencyHeader);
      }
      res.off("close", handlePreHeaderClose);
    }
  }
  return {
    handleProxyRequest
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

// gateway.ts
var __filename = fileURLToPath(import.meta.url);
var __dirname = path3.dirname(__filename);
var ROOT_DIR = path3.basename(__dirname) === "dist-server" ? path3.resolve(__dirname, "..") : __dirname;
function createGatewayApp(options) {
  const env = options?.env || process.env;
  const app = express3();
  app.set("trust proxy", 1);
  const APP_API_KEY = (env.APP_API_KEY || "").trim();
  const store = createGatewayStore({
    env,
    stateDir: options?.stateDir,
    allowPrivateWorkers: options?.allowPrivateWorkers,
    requireConfigKeyInProduction: options?.requireConfigKeyInProduction ?? true
  });
  const health = createGatewayHealthManager(store);
  const proxy = createGatewayProxy(store);
  if (options?.startHealthScheduler !== false) {
    health.startScheduler(true);
  }
  const devAuth = createDevAuthController({
    env,
    stateDir: options?.stateDir,
    gateway: {
      store,
      health,
      onSettingsUpdated: () => {
        if (options?.startHealthScheduler !== false) {
          health.startScheduler(false);
        }
      }
    }
  });
  const envRateMax = env.RATE_LIMIT_MAX ? parseInt(env.RATE_LIMIT_MAX, 10) : NaN;
  const rateLimitEnabled = options?.rateLimitMax !== void 0 || Number.isFinite(envRateMax) || env.NODE_ENV !== "test";
  const resolvedRateMax = options?.rateLimitMax ?? (Number.isFinite(envRateMax) && envRateMax > 0 ? envRateMax : 120);
  const resolvedRateWindow = options?.rateLimitWindowMs ?? 6e4;
  const proxyRateLimiter = createSlidingRateLimiter({
    enabled: rateLimitEnabled,
    maxRequests: resolvedRateMax,
    windowMs: resolvedRateWindow,
    bucket: "gw-proxy"
  });
  const adminRateLimiter = createSlidingRateLimiter({
    enabled: rateLimitEnabled,
    maxRequests: Math.min(resolvedRateMax, 120),
    windowMs: resolvedRateWindow,
    bucket: "gw-admin"
  });
  function verifyClientApiKey(req, res, next) {
    if (APP_API_KEY) {
      const key = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"].trim() : "";
      if (!key || !timingSafeMatch(key, APP_API_KEY)) {
        return res.status(401).json({
          error: "Invalid or missing API key (x-api-key header required)"
        });
      }
    }
    next();
  }
  app.use("/api/dev", express3.json({ limit: "64kb" }), devAuth.router);
  app.use("/dev", express3.json({ limit: "64kb" }), devAuth.router);
  const gatewayAdminRouter = createGatewayAdminRouter({
    store,
    health,
    corsMiddleware: devAuth.devCorsMiddleware,
    requireGatewayAccess: devAuth.requireGatewayAccess,
    verifyClientApiKey,
    rateLimiter: adminRateLimiter,
    onSettingsUpdated: () => {
      if (options?.startHealthScheduler !== false) {
        health.startScheduler(false);
      }
    }
  });
  app.use("/gateway-admin", express3.json({ limit: "64kb" }), gatewayAdminRouter);
  app.use("/api/gateway-admin", express3.json({ limit: "64kb" }), gatewayAdminRouter);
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
  const handleHealth = (req, res) => {
    const startNs = process.hrtime.bigint();
    const summary = store.getGatewaySummary();
    res.json({
      status: "ok",
      service: "omnidrop-gateway",
      role: "gateway",
      instanceId: summary.instanceId,
      version: "2.1.0",
      buildId: "omnidrop-gateway-4node-enterprise",
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      routes: {
        health: true,
        info: true,
        download: true,
        speedtest: true,
        devStatus: true,
        gateway: true,
        gatewayAdmin: true
      },
      gateway: {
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
      },
      devAuth: {
        mounted: true,
        routes: ["/api/dev", "/dev", "/gateway-admin", "/api/gateway-admin"],
        configured: devAuth.validation.ready,
        authRequired: true,
        apiKeyProtected: Boolean(APP_API_KEY),
        adminKeyConfigured: store.isAdminKeyConfigured()
      }
    });
    const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
    if (env.NODE_ENV !== "test") {
      console.log(
        `[OmniDrop Gateway Health] ${req.method} ${req.path} -> ${res.statusCode} (${elapsedMs.toFixed(1)}ms, online=${summary.onlineCount}/${summary.configuredCount})`
      );
    }
  };
  app.get("/health", handleHealth);
  app.get("/api/health", handleHealth);
  app.post(
    "/info",
    verifyClientApiKey,
    proxyRateLimiter,
    express3.json({ limit: "64kb" }),
    (req, res) => proxy.handleProxyRequest(req, res, { upstreamPath: "/info", isLongDownload: false })
  );
  app.post(
    "/api/info",
    verifyClientApiKey,
    proxyRateLimiter,
    express3.json({ limit: "64kb" }),
    (req, res) => proxy.handleProxyRequest(req, res, { upstreamPath: "/info", isLongDownload: false })
  );
  app.post(
    "/download",
    verifyClientApiKey,
    proxyRateLimiter,
    express3.json({ limit: "64kb" }),
    (req, res) => proxy.handleProxyRequest(req, res, { upstreamPath: "/download", isLongDownload: true })
  );
  app.post(
    "/api/download",
    verifyClientApiKey,
    proxyRateLimiter,
    express3.json({ limit: "64kb" }),
    (req, res) => proxy.handleProxyRequest(req, res, { upstreamPath: "/download", isLongDownload: true })
  );
  const handleSpeedtestProxy = (req, res) => {
    const queryIdx = req.originalUrl.indexOf("?");
    const query = queryIdx >= 0 ? req.originalUrl.slice(queryIdx) : "";
    const candidates = store.getInternalRankedCandidates();
    if (candidates.length === 0) {
      const rawSize = parseInt(String(req.query?.size || "2000000"), 10);
      const size = Number.isFinite(rawSize) && rawSize > 0 ? Math.min(rawSize, 5e6) : 2e6;
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Length", String(size));
      res.setHeader("Content-Encoding", "identity");
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      return res.send(crypto4.randomBytes(size));
    }
    return proxy.handleProxyRequest(req, res, {
      upstreamPath: `/speedtest${query}`,
      isLongDownload: false
    });
  };
  app.get("/speedtest", verifyClientApiKey, proxyRateLimiter, handleSpeedtestProxy);
  app.get("/api/speedtest", verifyClientApiKey, proxyRateLimiter, handleSpeedtestProxy);
  return { app, store, health, proxy, devAuth };
}
async function startGatewayServer() {
  const PORT = parseInt(process.env.PORT || "3000", 10);
  const { app, store, health } = createGatewayApp({ requireConfigKeyInProduction: true });
  const httpServer = http3.createServer(app);
  httpServer.requestTimeout = 3e5;
  httpServer.headersTimeout = 3e4;
  httpServer.keepAliveTimeout = 65e3;
  if (process.env.NODE_ENV === "production") {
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
    console.error(`[OmniDrop Gateway] Bind failed on 0.0.0.0:${PORT} (code=${err.code || "UNKNOWN"}): ${err.message}`);
    health.stopScheduler();
    process.exit(1);
  });
  const shutdown = (signal) => {
    console.log(`[OmniDrop Gateway] Received ${signal}, shutting down cleanly...`);
    health.stopScheduler();
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5e3).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  const summary = store.getGatewaySummary();
  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(
      `[OmniDrop Gateway] (${summary.instanceId}) listening on 0.0.0.0:${PORT} | configuredWorkers=${summary.configuredCount}/4 | persistenceWritable=${store.meta.persistenceWritable}`
    );
  });
}
var isEntrypoint = typeof process !== "undefined" && Array.isArray(process.argv) && process.argv[1] && (process.argv[1].endsWith("gateway.ts") || process.argv[1].endsWith("gateway.mjs"));
if (isEntrypoint) {
  startGatewayServer().catch((err) => {
    console.error("[OmniDrop Gateway] Fatal startup error:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
export {
  createGatewayApp
};
