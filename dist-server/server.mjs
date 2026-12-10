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
function validateDevAuthConfig(env = process.env, explicitStateDir) {
  const rawStateDir = (explicitStateDir || env.DEV_AUTH_STATE_DIR || env.DEV_STATE_DIR || "").trim();
  const hasCustomStateDir = Boolean(rawStateDir);
  const stateDir = rawStateDir ? path.resolve(rawStateDir) : path.resolve(process.cwd(), ".omnidrop-dev-state");
  return {
    ready: true,
    errors: [],
    apiKeyProtected: Boolean((env.APP_API_KEY || "").trim()),
    stateDir,
    hasCustomStateDir
  };
}
function timingSafeKeyMatch(provided, expected) {
  const providedBuf = Buffer.from(provided, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (providedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}
function createDevAuthController(options = {}) {
  const env = options.env || process.env;
  const validation = validateDevAuthConfig(env, options.stateDir);
  function getConfiguredApiKey() {
    return (env.APP_API_KEY || "").trim();
  }
  function getPersistenceMode() {
    return validation.hasCustomStateDir ? "persistent_disk" : "ephemeral";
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
        "Content-Type, Authorization, X-Requested-With, x-api-key"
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
      if (!providedKey || !timingSafeKeyMatch(providedKey, configuredKey)) {
        return res.status(401).json({
          error: "Invalid or missing API key (x-api-key header required)"
        });
      }
    }
    next();
  }
  const router = express.Router();
  router.use(devCorsMiddleware);
  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("Pragma", "no-cache");
    next();
  });
  router.use(requireApiKey);
  router.get("/status", (_req, res) => {
    return res.json({
      ready: true,
      authRequired: false,
      apiKeyProtectionEnabled: Boolean(getConfiguredApiKey()),
      persistenceMode: getPersistenceMode()
    });
  });
  router.get("/diagnostics", (_req, res) => {
    const ytdlpConfigured = options.ytdlpBinPath ? options.ytdlpBinPath === "yt-dlp" || fs.existsSync(options.ytdlpBinPath) : false;
    return res.json({
      ok: true,
      authRequired: false,
      server: {
        nodeVersion: process.version,
        platform: process.platform,
        uptimeSeconds: Math.floor(process.uptime()),
        environment: env.NODE_ENV || "development",
        ytdlpReady: ytdlpConfigured,
        apiKeyProtectionEnabled: Boolean(getConfiguredApiKey())
      }
    });
  });
  router.use((_req, res) => {
    return res.status(404).json({ error: "Not found" });
  });
  return {
    router,
    validation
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
function isExecutableFile(filePath) {
  try {
    fs2.accessSync(filePath, fs2.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
function resolveYtdlpBin(candidates) {
  for (const candidate of candidates) {
    if (!fs2.existsSync(candidate)) continue;
    if (isExecutableFile(candidate)) return candidate;
    try {
      fs2.chmodSync(candidate, 493);
      if (isExecutableFile(candidate)) return candidate;
    } catch {
    }
  }
  return "yt-dlp";
}
var LOCAL_YTDLP = path2.resolve(ROOT_DIR, "bin/yt-dlp");
var YTDLP_BIN = resolveYtdlpBin([LOCAL_YTDLP, "/tmp/yt-dlp"]);
var devAuth = createDevAuthController({ ytdlpBinPath: YTDLP_BIN });
var ytdlpReady = YTDLP_BIN === "yt-dlp" || isExecutableFile(YTDLP_BIN);
console.log(
  `[OmniDrop Startup] Initializing server (pid=${process.pid}, env=${process.env.NODE_ENV || "development"}, port=${PORT}, ytdlpReady=${ytdlpReady}, apiKeyProtected=${Boolean(APP_API_KEY)}, devRoutes=[/api/dev,/dev]).`
);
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
var handleHealth = (req, res) => {
  const startNs = process.hrtime.bigint();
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
      configured: true,
      authRequired: false,
      apiKeyProtected: Boolean(APP_API_KEY)
    }
  });
  const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
  console.log(`[OmniDrop Health] ${req.method} ${req.path} -> ${res.statusCode} (${elapsedMs.toFixed(1)}ms)`);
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
    child.on("error", (err) => {
      console.error(`[OmniDrop Extractor] /info spawn failed (code=${err?.code || "UNKNOWN"})`);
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
    child.on("error", (err) => {
      console.error(`[OmniDrop Extractor] /download spawn failed (code=${err?.code || "UNKNOWN"})`);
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
  httpServer.on("error", (err) => {
    console.error(
      `[OmniDrop Startup] HTTP bind failed on 0.0.0.0:${PORT} (code=${err.code || "UNKNOWN"}): ${err.message}`
    );
    process.exit(1);
  });
  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(
      `[OmniDrop] Express server listening on 0.0.0.0:${PORT} | routes=/health,/api/health,/info,/download,/speedtest,/api/dev/status | apiKeyProtected=${Boolean(APP_API_KEY)}`
    );
  });
}
startServer().catch((err) => {
  console.error("[OmniDrop Startup] Failed to start server:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
