import 'dotenv/config';
import express, { Request, Response, NextFunction } from 'express';
import http from 'node:http';
import crypto from 'node:crypto';
import cors from 'cors';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { createDevAuthController } from './server/devAuth';
import { timingSafeMatch } from './server/gateway/crypto';
import { createGatewayStore } from './server/gateway/store';
import { createGatewayHealthManager } from './server/gateway/health';
import { createGatewayAdminRouter } from './server/gateway/adminRouter';
import { createSlidingRateLimiter } from './server/rateLimit';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.basename(__dirname) === 'dist-server' ? path.resolve(__dirname, '..') : __dirname;

const ALLOWED_DOMAINS = [
  'tiktok.com',
  'vt.tiktok.com',
  'youtube.com',
  'youtu.be',
  'instagram.com',
  'facebook.com',
  'fb.watch',
];

function isExecutableFile(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveYtdlpBin(candidates: string[]): string {
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    if (isExecutableFile(candidate)) return candidate;
    try {
      fs.chmodSync(candidate, 0o755);
      if (isExecutableFile(candidate)) return candidate;
    } catch {
      // Ignore chmod failure and continue to next candidate
    }
  }
  return 'yt-dlp';
}

function checkBinaryAvailable(bin: string): boolean {
  if (bin.includes(path.sep)) {
    return isExecutableFile(bin);
  }
  try {
    const res = spawnSync(bin, ['--version'], { timeout: 3000, stdio: 'ignore' });
    return res.status === 0 || res.error === undefined;
  } catch {
    return false;
  }
}

function cleanupTempFilesWithPrefix(tempDir: string, prefixName: string) {
  try {
    const files = fs.readdirSync(tempDir);
    for (const f of files) {
      if (f.startsWith(prefixName)) {
        try {
          fs.unlinkSync(path.join(tempDir, f));
        } catch {}
      }
    }
  } catch {}
}

export function sweepOrphanedTempFiles(tempDir = os.tmpdir(), maxAgeMs = 30 * 60 * 1000): number {
  let removed = 0;
  try {
    const now = Date.now();
    const files = fs.readdirSync(tempDir);
    for (const f of files) {
      if (!f.startsWith('omnidrop_')) continue;
      const fullPath = path.join(tempDir, f);
      try {
        const st = fs.statSync(fullPath);
        if (st.isFile() && now - st.mtimeMs > maxAgeMs) {
          fs.unlinkSync(fullPath);
          removed += 1;
        }
      } catch {}
    }
  } catch {}
  return removed;
}

function validateUrl(rawUrl: unknown): string {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw { status: 400, message: 'Missing or empty URL' };
  }
  const cleanUrl = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(cleanUrl);
  } catch {
    throw { status: 400, message: 'Invalid URL format provided' };
  }

  const hostname = parsed.hostname.toLowerCase();
  const isAllowed = ALLOWED_DOMAINS.some(
    (d) => hostname === d || hostname.endsWith('.' + d)
  );

  if (!isAllowed) {
    throw {
      status: 400,
      message: `Unsupported domain '${hostname}'. Only TikTok, YouTube, Instagram, and Facebook links are supported.`,
    };
  }

  return cleanUrl;
}

function terminateChildProcess(child: ChildProcess) {
  try {
    if (!child.killed) {
      child.kill('SIGTERM');
    }
    const forceTimer = setTimeout(() => {
      try {
        if (child.exitCode === null && !child.killed) {
          child.kill('SIGKILL');
        }
      } catch {}
    }, 1500);
    forceTimer.unref?.();
  } catch {}
}

export interface WorkerAppOptions {
  env?: NodeJS.ProcessEnv;
  ytdlpBinPath?: string;
  maxConcurrentInfo?: number;
  maxConcurrentDownloads?: number;
  enableEmbeddedGatewayRoutes?: boolean;
  allowPrivateWorkers?: boolean;
  stateDir?: string;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
}

export function createWorkerApp(options: WorkerAppOptions = {}) {
  const env = options.env || process.env;
  const app = express();
  app.set('trust proxy', 1);

  const APP_API_KEY = (env.APP_API_KEY || '').trim();
  const LOCAL_YTDLP = path.resolve(ROOT_DIR, 'bin/yt-dlp');
  const YTDLP_BIN = options.ytdlpBinPath || resolveYtdlpBin([LOCAL_YTDLP, '/tmp/yt-dlp']);
  const maxConcurrentInfo =
    options.maxConcurrentInfo ??
    Math.max(1, parseInt(env.MAX_CONCURRENT_INFO || '4', 10) || 4);
  const maxConcurrentDownloads =
    options.maxConcurrentDownloads ??
    Math.max(1, parseInt(env.MAX_CONCURRENT_DOWNLOADS || '2', 10) || 2);

  let activeInfoJobs = 0;
  let activeDownloadJobs = 0;
  const activeChildren = new Set<ChildProcess>();
  const activeDownloadIds = new Set<string>();

  const ytdlpReady = YTDLP_BIN === 'yt-dlp' ? true : isExecutableFile(YTDLP_BIN);
  const ffmpegReady = env.NODE_ENV === 'test' ? true : checkBinaryAvailable('ffmpeg');

  // Optional embedded Gateway management routes in dev preview mode (never starts scheduler during tests unless requested)
  const useEmbeddedGateway =
    options.enableEmbeddedGatewayRoutes ?? env.GATEWAY_EMBEDDED !== 'false';
  const gwStore = useEmbeddedGateway
    ? createGatewayStore({
        env,
        stateDir: options.stateDir,
        allowPrivateWorkers: options.allowPrivateWorkers,
      })
    : null;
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
        ffmpegReady,
      }),
    },
    gateway:
      gwStore && gwHealth
        ? {
            store: gwStore,
            health: gwHealth,
          }
        : undefined,
  });

  const envRateMax = env.RATE_LIMIT_MAX ? parseInt(env.RATE_LIMIT_MAX, 10) : NaN;
  const rateLimitEnabled =
    options.rateLimitMax !== undefined ||
    Number.isFinite(envRateMax) ||
    env.NODE_ENV !== 'test';
  const resolvedRateMax =
    options.rateLimitMax ?? (Number.isFinite(envRateMax) && envRateMax > 0 ? envRateMax : 120);
  const resolvedRateWindow = options.rateLimitWindowMs ?? 60_000;

  const workerRateLimiter = createSlidingRateLimiter({
    enabled: rateLimitEnabled,
    maxRequests: resolvedRateMax,
    windowMs: resolvedRateWindow,
    bucket: 'worker-api',
  });
  const adminRateLimiter = createSlidingRateLimiter({
    enabled: rateLimitEnabled,
    maxRequests: Math.min(resolvedRateMax, 120),
    windowMs: resolvedRateWindow,
    bucket: 'worker-gw-admin',
  });

  function verifyApiKey(req: Request, res: Response, next: NextFunction) {
    if (APP_API_KEY) {
      const providedRaw = req.headers['x-api-key'];
      const key = typeof providedRaw === 'string' ? providedRaw.trim() : '';
      if (!key || !timingSafeMatch(key, APP_API_KEY)) {
        return res.status(401).json({ error: 'Invalid or missing API key (x-api-key header required)' });
      }
    }
    next();
  }

  // Mount Developer routes BEFORE general CORS so trusted-origin & x-api-key checks run cleanly
  app.use('/api/dev', express.json({ limit: '64kb' }), devAuth.router);
  app.use('/dev', express.json({ limit: '64kb' }), devAuth.router);

  if (gwStore && gwHealth) {
    const gwAdminRouter = createGatewayAdminRouter({
      store: gwStore,
      health: gwHealth,
      corsMiddleware: devAuth.devCorsMiddleware,
      requireGatewayAccess: devAuth.requireGatewayAccess,
      verifyClientApiKey: verifyApiKey,
      rateLimiter: adminRateLimiter,
    });
    app.use('/gateway-admin', express.json({ limit: '64kb' }), gwAdminRouter);
    app.use('/api/gateway-admin', express.json({ limit: '64kb' }), gwAdminRouter);
  }

  app.use(
    cors({
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'X-Requested-With',
        'x-api-key',
        'x-gateway-admin-key',
        'x-idempotency-key',
        'x-request-id',
      ],
    })
  );
  app.use(express.json({ limit: '64kb' }));

  // Fast /health endpoint (never blocked on subprocesses or disk I/O)
  const handleHealth = (req: Request, res: Response) => {
    const startNs = process.hrtime.bigint();
    res.json({
      status: 'ok',
      service: 'omnidrop-worker',
      role: 'worker',
      version: '2.0.0',
      buildId: 'omnidrop-worker-hardened',
      timestamp: new Date().toISOString(),
      capacity: {
        activeInfoJobs,
        maxConcurrentInfo,
        availableInfoSlots: Math.max(0, maxConcurrentInfo - activeInfoJobs),
        activeDownloadJobs,
        maxConcurrentDownloads,
        availableDownloadSlots: Math.max(0, maxConcurrentDownloads - activeDownloadJobs),
      },
      routes: {
        health: true,
        info: true,
        download: true,
        speedtest: true,
        devStatus: true,
        gateway: Boolean(gwStore),
        gatewayAdmin: Boolean(gwStore),
      },
      gateway: gwStore
        ? (() => {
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
              activeServerId: summary.activeServerId,
            };
          })()
        : undefined,
      devAuth: {
        mounted: true,
        routes: gwStore
          ? ['/api/dev', '/dev', '/gateway-admin', '/api/gateway-admin']
          : ['/api/dev', '/dev'],
        configured: devAuth.validation.ready,
        authRequired: true,
        apiKeyProtected: Boolean(APP_API_KEY),
        adminKeyConfigured: gwStore
          ? gwStore.isAdminKeyConfigured()
          : Boolean((env.GATEWAY_ADMIN_KEY || '').trim()),
      },
    });
    const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
    if (env.NODE_ENV !== 'test') {
      console.log(`[OmniDrop Health] ${req.method} ${req.path} -> ${res.statusCode} (${elapsedMs.toFixed(1)}ms)`);
    }
  };
  app.get('/health', handleHealth);
  app.get('/api/health', handleHealth);

  // Speed test endpoint
  const handleSpeedtest = async (req: Request, res: Response) => {
    const rawSize = parseInt(String(req.query?.size || '2000000'), 10);
    const size = Number.isFinite(rawSize) && rawSize > 0 ? Math.min(rawSize, 5_000_000) : 2_000_000;
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', String(size));
    res.setHeader('Content-Encoding', 'identity');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.send(crypto.randomBytes(size));
  };
  app.get('/speedtest', verifyApiKey, workerRateLimiter, handleSpeedtest);
  app.get('/api/speedtest', verifyApiKey, workerRateLimiter, handleSpeedtest);

  // Video Information endpoint with concurrency guard & disconnect cleanup
  const handleInfo = async (req: Request, res: Response) => {
    let url: string;
    try {
      url = validateUrl(req.body?.url);
    } catch (err: any) {
      return res.status(err.status || 400).json({ error: err.message || 'Invalid video URL.' });
    }

    if (activeInfoJobs >= maxConcurrentInfo) {
      res.setHeader('Retry-After', '3');
      return res.status(503).json({
        error: 'Worker metadata queue is busy. Retrying shortly...',
        code: 'WORKER_BUSY',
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
      '--dump-single-json',
      '--skip-download',
      '--no-warnings',
      '--socket-timeout', '15',
      url,
    ];

    const child = spawn(YTDLP_BIN, args, { timeout: 30_000 });
    activeChildren.add(child);

    let stdout = '';
    let stderr = '';
    let settled = false;

    const onClientClose = () => {
      if (!settled && !res.writableFinished) {
        settled = true;
        terminateChildProcess(child);
        releaseSlot();
      }
    };
    res.once('close', onClientClose);

    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });

    child.on('close', (code) => {
      activeChildren.delete(child);
      res.off('close', onClientClose);
      releaseSlot();
      if (settled || res.headersSent) return;
      settled = true;

      if (code !== 0) {
        const lowerErr = stderr.toLowerCase();
        if (lowerErr.includes('private') || lowerErr.includes('login required')) {
          return res.status(403).json({ error: 'This video is private or requires authentication to view.' });
        }
        if (lowerErr.includes('404') || lowerErr.includes('not found') || lowerErr.includes('does not exist')) {
          return res.status(404).json({ error: 'The requested video was not found or has been deleted.' });
        }
        return res.status(400).json({ error: 'Could not extract video details. Please ensure the link is public and accessible.' });
      }

      try {
        const info = JSON.parse(stdout);
        const formats: Array<{ height?: number; vcodec?: string; filesize?: number; filesize_approx?: number }> = info.formats || [];
        const detectedHeights = new Set<number>();
        let estFilesize = info.filesize || info.filesize_approx || 0;
        for (const f of formats) {
          if (typeof f.height === 'number') detectedHeights.add(f.height);
          const fsVal = f.filesize || f.filesize_approx || 0;
          if (fsVal > estFilesize) estFilesize = fsVal;
        }

        const qualities: string[] = [];
        for (const h of [1080, 720, 480, 360]) {
          if (Array.from(detectedHeights).some((dh) => dh >= h)) {
            qualities.push(`${h}p`);
          }
        }
        if (qualities.length === 0) {
          qualities.push('best');
        } else if (!qualities.includes('best')) {
          qualities.unshift('best');
        }
        qualities.push('audio');

        let platform = 'video';
        const extractor = (info.extractor_key || info.extractor || '').toLowerCase();
        if (extractor.includes('tiktok') || url.includes('tiktok')) platform = 'tiktok';
        else if (extractor.includes('youtube') || url.includes('youtu')) platform = 'youtube';
        else if (extractor.includes('instagram') || url.includes('instagr')) platform = 'instagram';
        else if (extractor.includes('facebook') || url.includes('fb')) platform = 'facebook';

        return res.json({
          title: info.title || 'Video Download',
          thumbnail: info.thumbnail || '',
          duration: info.duration || 0,
          uploader: info.uploader || info.channel || info.creator || 'Creator',
          qualities,
          platform,
          id: info.id || '',
          filesize: estFilesize > 0 ? estFilesize : undefined,
        });
      } catch {
        return res.status(500).json({ error: 'Failed to parse video metadata response.' });
      }
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      activeChildren.delete(child);
      res.off('close', onClientClose);
      releaseSlot();
      if (settled || res.headersSent) return;
      settled = true;
      console.error(`[OmniDrop Extractor] /info spawn failed (code=${err?.code || 'UNKNOWN'})`);
      return res.status(500).json({ error: 'Failed to spawn video extractor service.' });
    });
  };
  app.post('/info', verifyApiKey, workerRateLimiter, handleInfo);
  app.post('/api/info', verifyApiKey, workerRateLimiter, handleInfo);

  // Video Download endpoint with concurrency cap, streaming output & full temp cleanup
  const handleDownload = async (req: Request, res: Response) => {
    let url: string;
    try {
      url = validateUrl(req.body?.url);
    } catch (err: any) {
      return res.status(err.status || 400).json({ error: err.message || 'Invalid video URL.' });
    }

    const idempotencyKeyRaw =
      (typeof req.headers['x-idempotency-key'] === 'string' && req.headers['x-idempotency-key'].trim()) ||
      (typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].trim()) ||
      '';
    if (idempotencyKeyRaw) {
      if (activeDownloadIds.has(idempotencyKeyRaw)) {
        return res.status(409).json({
          error: 'Duplicate download job already in progress.',
          code: 'DUPLICATE_JOB_IN_PROGRESS',
        });
      }
      activeDownloadIds.add(idempotencyKeyRaw);
    }

    if (activeDownloadJobs >= maxConcurrentDownloads) {
      if (idempotencyKeyRaw) activeDownloadIds.delete(idempotencyKeyRaw);
      res.setHeader('Retry-After', '5');
      return res.status(503).json({
        error: 'Worker download capacity is full. Please retry shortly.',
        code: 'WORKER_BUSY',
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

    const quality = (req.body?.quality || 'best').toString().toLowerCase().trim();
    const uniqueId = `${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const tempDir = os.tmpdir();
    const prefixName = `omnidrop_${uniqueId}`;
    const tempPrefix = path.join(tempDir, prefixName);

    let formatSpec = 'bv*+ba/b';
    let isAudio = false;
    if (quality === 'audio') {
      formatSpec = 'ba/b';
      isAudio = true;
    } else if (quality === '1080p') {
      formatSpec = 'bv*[height<=1080]+ba/b[height<=1080]/b';
    } else if (quality === '720p') {
      formatSpec = 'bv*[height<=720]+ba/b[height<=720]/b';
    } else if (quality === '480p') {
      formatSpec = 'bv*[height<=480]+ba/b[height<=480]/b';
    } else if (quality === '360p') {
      formatSpec = 'bv*[height<=360]+ba/b[height<=360]/b';
    }

    const args = [
      '--format', formatSpec,
      '--no-warnings',
      '--socket-timeout', '30',
      '--output', `${tempPrefix}.%(ext)s`,
    ];
    if (isAudio) {
      args.push('--extract-audio', '--audio-format', 'mp3', '--audio-quality', '192K');
    } else {
      args.push('--merge-output-format', 'mp4');
    }
    args.push(url);

    const child = spawn(YTDLP_BIN, args, { timeout: 150_000 });
    activeChildren.add(child);
    let settled = false;
    let stderr = '';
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
    res.once('close', onClientCloseBeforeStream);
    req.once('aborted', onClientCloseBeforeStream);

    child.stderr.on('data', (d) => { stderr += d.toString(); });

    child.on('close', (code) => {
      activeChildren.delete(child);
      res.off('close', onClientCloseBeforeStream);
      req.off('aborted', onClientCloseBeforeStream);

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
        const statusCode = lower.includes('404') || lower.includes('not found') ? 404 : 400;
        return res.status(statusCode).json({
          error: 'Download failed. The media may be protected, restricted, or unavailable.',
        });
      }

      const expectedExts = isAudio ? ['.mp3', '.m4a'] : ['.mp4', '.mkv', '.webm'];
      let foundPath = '';
      for (const ext of expectedExts) {
        const candidate = `${tempPrefix}${ext}`;
        if (fs.existsSync(candidate)) {
          foundPath = candidate;
          break;
        }
      }
      if (!foundPath) {
        try {
          const files = fs.readdirSync(tempDir);
          const match = files.find((f) => f.startsWith(prefixName));
          if (match) foundPath = path.join(tempDir, match);
        } catch {}
      }

      if (!foundPath || !fs.existsSync(foundPath)) {
        cleanupAll();
        releaseSlot();
        return res.status(500).json({ error: 'Downloaded file could not be finalized.' });
      }

      const stat = fs.statSync(foundPath);
      const ext = path.extname(foundPath) || (isAudio ? '.mp3' : '.mp4');
      const filename = `OmniDrop_${uniqueId}${ext}`;
      const contentType = isAudio ? 'audio/mpeg' : 'video/mp4';

      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Length', stat.size);
      res.setHeader('X-OmniDrop-Request-Id', uniqueId);
      res.setHeader('X-OmniDrop-Worker', (env.WORKER_ID || 'worker-01').trim());
      res.setHeader('X-OmniDrop-Worker-Name', (env.WORKER_NAME || 'Worker 01').trim());
      res.setHeader('X-OmniDrop-Gateway', 'direct-worker');

      const fileStream = fs.createReadStream(foundPath);
      const finishStreamCleanup = () => {
        cleanupAll();
        releaseSlot();
      };

      fileStream.on('error', () => {
        finishStreamCleanup();
        if (!res.writableEnded) res.destroy();
      });
      res.once('close', () => {
        fileStream.destroy();
        finishStreamCleanup();
      });
      res.once('finish', finishStreamCleanup);
      fileStream.pipe(res);
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      activeChildren.delete(child);
      res.off('close', onClientCloseBeforeStream);
      req.off('aborted', onClientCloseBeforeStream);
      cleanupAll();
      releaseSlot();
      if (settled || res.headersSent) return;
      settled = true;
      console.error(`[OmniDrop Extractor] /download spawn failed (code=${err?.code || 'UNKNOWN'})`);
      return res.status(500).json({ error: 'Failed to execute video download processor.' });
    });
  };
  app.post('/download', verifyApiKey, workerRateLimiter, handleDownload);
  app.post('/api/download', verifyApiKey, workerRateLimiter, handleDownload);

  return {
    app,
    devAuth,
    ytdlpReady,
    ffmpegReady,
    shutdownChildren: () => {
      for (const c of activeChildren) terminateChildProcess(c);
      gwHealth?.stopScheduler();
    },
    getStats: () => ({ activeInfoJobs, activeDownloadJobs, maxConcurrentInfo, maxConcurrentDownloads }),
  };
}

async function startServer() {
  const PORT = parseInt(process.env.PORT || '3000', 10);
  const removedOrphans = sweepOrphanedTempFiles();
  const orphanInterval = setInterval(() => sweepOrphanedTempFiles(), 10 * 60 * 1000);
  orphanInterval.unref?.();

  const worker = createWorkerApp();
  const { app } = worker;
  const httpServer = http.createServer(app);
  httpServer.requestTimeout = 300_000;
  httpServer.headersTimeout = 30_000;
  httpServer.keepAliveTimeout = 65_000;

  console.log(
    `[OmniDrop Startup] Initializing server (pid=${process.pid}, env=${process.env.NODE_ENV || 'development'}, port=${PORT}, ytdlpReady=${worker.ytdlpReady}, ffmpegReady=${worker.ffmpegReady}, sweptOrphans=${removedOrphans})`
  );

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(ROOT_DIR, 'dist');
    const indexPath = path.resolve(distPath, 'index.html');
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath));
    }
    app.get('*', (req, res) => {
      if (
        req.path.startsWith('/api/') ||
        req.path.startsWith('/dev/') ||
        req.path.startsWith('/gateway-admin')
      ) {
        return res.status(404).json({ error: 'Not found' });
      }
      if (fs.existsSync(indexPath)) {
        return res.sendFile(indexPath);
      }
      return res.status(404).json({ error: 'Frontend bundle not built' });
    });
  }

  httpServer.on('error', (err: NodeJS.ErrnoException) => {
    console.error(
      `[OmniDrop Startup] HTTP bind failed on 0.0.0.0:${PORT} (code=${err.code || 'UNKNOWN'}): ${err.message}`
    );
    clearInterval(orphanInterval);
    worker.shutdownChildren();
    process.exit(1);
  });

  const handleSignal = (signal: string) => {
    console.log(`[OmniDrop Shutdown] Received ${signal}, closing server...`);
    clearInterval(orphanInterval);
    worker.shutdownChildren();
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on('SIGTERM', () => handleSignal('SIGTERM'));
  process.on('SIGINT', () => handleSignal('SIGINT'));

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(
      `[OmniDrop] Express worker listening on 0.0.0.0:${PORT} | routes=/health,/api/health,/info,/download,/speedtest,/api/dev/status`
    );
  });
}

const isEntrypoint =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  (process.argv[1].endsWith('server.ts') || process.argv[1].endsWith('server.mjs'));

if (isEntrypoint) {
  startServer().catch((err) => {
    console.error('[OmniDrop Startup] Failed to start server:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
