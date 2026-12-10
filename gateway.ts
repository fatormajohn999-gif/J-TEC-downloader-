import 'dotenv/config';
import express, { Request, Response, NextFunction } from 'express';
import http from 'node:http';
import crypto from 'node:crypto';
import cors from 'cors';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createDevAuthController } from './server/devAuth';
import { createGatewayStore } from './server/gateway/store';
import { createGatewayHealthManager } from './server/gateway/health';
import { createGatewayProxy } from './server/gateway/proxy';
import { createGatewayAdminRouter } from './server/gateway/adminRouter';
import { timingSafeMatch } from './server/gateway/crypto';
import { createSlidingRateLimiter } from './server/rateLimit';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.basename(__dirname) === 'dist-server' ? path.resolve(__dirname, '..') : __dirname;

export function createGatewayApp(options?: {
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  allowPrivateWorkers?: boolean;
  startHealthScheduler?: boolean;
  requireConfigKeyInProduction?: boolean;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
}) {
  const env = options?.env || process.env;
  const app = express();
  app.set('trust proxy', 1);

  const APP_API_KEY = (env.APP_API_KEY || '').trim();
  const store = createGatewayStore({
    env,
    stateDir: options?.stateDir,
    allowPrivateWorkers: options?.allowPrivateWorkers,
    requireConfigKeyInProduction: options?.requireConfigKeyInProduction ?? true,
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
      },
    },
  });

  const envRateMax = env.RATE_LIMIT_MAX ? parseInt(env.RATE_LIMIT_MAX, 10) : NaN;
  const rateLimitEnabled =
    options?.rateLimitMax !== undefined ||
    Number.isFinite(envRateMax) ||
    env.NODE_ENV !== 'test';
  const resolvedRateMax =
    options?.rateLimitMax ?? (Number.isFinite(envRateMax) && envRateMax > 0 ? envRateMax : 120);
  const resolvedRateWindow = options?.rateLimitWindowMs ?? 60_000;

  const proxyRateLimiter = createSlidingRateLimiter({
    enabled: rateLimitEnabled,
    maxRequests: resolvedRateMax,
    windowMs: resolvedRateWindow,
    bucket: 'gw-proxy',
  });
  const adminRateLimiter = createSlidingRateLimiter({
    enabled: rateLimitEnabled,
    maxRequests: Math.min(resolvedRateMax, 120),
    windowMs: resolvedRateWindow,
    bucket: 'gw-admin',
  });

  function verifyClientApiKey(req: Request, res: Response, next: NextFunction) {
    if (APP_API_KEY) {
      const key = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';
      if (!key || !timingSafeMatch(key, APP_API_KEY)) {
        return res.status(401).json({
          error: 'Invalid or missing API key (x-api-key header required)',
        });
      }
    }
    next();
  }

  // Mount owner-authenticated Developer + Gateway Control Center endpoints BEFORE general CORS
  app.use('/api/dev', express.json({ limit: '64kb' }), devAuth.router);
  app.use('/dev', express.json({ limit: '64kb' }), devAuth.router);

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
    },
  });
  app.use('/gateway-admin', express.json({ limit: '64kb' }), gatewayAdminRouter);
  app.use('/api/gateway-admin', express.json({ limit: '64kb' }), gatewayAdminRouter);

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

  // Fast non-blocking Gateway health endpoint (never leaks worker URLs or API keys)
  const handleHealth = (req: Request, res: Response) => {
    const startNs = process.hrtime.bigint();
    const summary = store.getGatewaySummary();
    res.json({
      status: 'ok',
      service: 'omnidrop-gateway',
      role: 'gateway',
      instanceId: summary.instanceId,
      version: '2.1.0',
      buildId: 'omnidrop-gateway-4node-enterprise',
      timestamp: new Date().toISOString(),
      routes: {
        health: true,
        info: true,
        download: true,
        speedtest: true,
        devStatus: true,
        gateway: true,
        gatewayAdmin: true,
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
        activeServerId: summary.activeServerId,
      },
      devAuth: {
        mounted: true,
        routes: ['/api/dev', '/dev', '/gateway-admin', '/api/gateway-admin'],
        configured: devAuth.validation.ready,
        authRequired: true,
        apiKeyProtected: Boolean(APP_API_KEY),
        adminKeyConfigured: store.isAdminKeyConfigured(),
      },
    });
    const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
    if (env.NODE_ENV !== 'test') {
      console.log(
        `[OmniDrop Gateway Health] ${req.method} ${req.path} -> ${res.statusCode} (${elapsedMs.toFixed(1)}ms, online=${summary.onlineCount}/${summary.configuredCount})`
      );
    }
  };
  app.get('/health', handleHealth);
  app.get('/api/health', handleHealth);

  // Streaming proxy routes (Workers 1..4 receive worker-specific decrypted x-api-key server-side)
  app.post('/info', verifyClientApiKey, proxyRateLimiter, express.json({ limit: '64kb' }), (req, res) =>
    proxy.handleProxyRequest(req, res, { upstreamPath: '/info', isLongDownload: false })
  );
  app.post('/api/info', verifyClientApiKey, proxyRateLimiter, express.json({ limit: '64kb' }), (req, res) =>
    proxy.handleProxyRequest(req, res, { upstreamPath: '/info', isLongDownload: false })
  );

  app.post('/download', verifyClientApiKey, proxyRateLimiter, express.json({ limit: '64kb' }), (req, res) =>
    proxy.handleProxyRequest(req, res, { upstreamPath: '/download', isLongDownload: true })
  );
  app.post('/api/download', verifyClientApiKey, proxyRateLimiter, express.json({ limit: '64kb' }), (req, res) =>
    proxy.handleProxyRequest(req, res, { upstreamPath: '/download', isLongDownload: true })
  );

  const handleSpeedtestProxy = (req: Request, res: Response) => {
    const queryIdx = req.originalUrl.indexOf('?');
    const query = queryIdx >= 0 ? req.originalUrl.slice(queryIdx) : '';
    const candidates = store.getInternalRankedCandidates();
    if (candidates.length === 0) {
      // Fall back to direct gateway throughput check when no workers are bound yet
      const rawSize = parseInt(String(req.query?.size || '2000000'), 10);
      const size = Number.isFinite(rawSize) && rawSize > 0 ? Math.min(rawSize, 5_000_000) : 2_000_000;
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Length', String(size));
      res.setHeader('Content-Encoding', 'identity');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      return res.send(crypto.randomBytes(size));
    }
    return proxy.handleProxyRequest(req, res, {
      upstreamPath: `/speedtest${query}`,
      isLongDownload: false,
    });
  };
  app.get('/speedtest', verifyClientApiKey, proxyRateLimiter, handleSpeedtestProxy);
  app.get('/api/speedtest', verifyClientApiKey, proxyRateLimiter, handleSpeedtestProxy);

  return { app, store, health, proxy, devAuth };
}

async function startGatewayServer() {
  const PORT = parseInt(process.env.PORT || '3000', 10);
  const { app, store, health } = createGatewayApp({ requireConfigKeyInProduction: true });
  const httpServer = http.createServer(app);
  httpServer.requestTimeout = 300_000;
  httpServer.headersTimeout = 30_000;
  httpServer.keepAliveTimeout = 65_000;

  if (process.env.NODE_ENV === 'production') {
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
    console.error(`[OmniDrop Gateway] Bind failed on 0.0.0.0:${PORT} (code=${err.code || 'UNKNOWN'}): ${err.message}`);
    health.stopScheduler();
    process.exit(1);
  });

  const shutdown = (signal: string) => {
    console.log(`[OmniDrop Gateway] Received ${signal}, shutting down cleanly...`);
    health.stopScheduler();
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  const summary = store.getGatewaySummary();
  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(
      `[OmniDrop Gateway] (${summary.instanceId}) listening on 0.0.0.0:${PORT} | configuredWorkers=${summary.configuredCount}/4 | persistenceWritable=${store.meta.persistenceWritable}`
    );
  });
}

const isEntrypoint =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  (process.argv[1].endsWith('gateway.ts') || process.argv[1].endsWith('gateway.mjs'));

if (isEntrypoint) {
  startGatewayServer().catch((err) => {
    console.error('[OmniDrop Gateway] Fatal startup error:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
