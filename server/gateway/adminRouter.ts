import express, { Request, Response, Router, RequestHandler } from 'express';
import type { GatewayStore } from './store';
import type { GatewayHealthManager } from './health';
import type { AdminKeyAuthMethod } from './adminKey';
import { isValidWorkerId } from './types';

export interface GatewayAdminRouterOptions {
  store: GatewayStore;
  health: GatewayHealthManager;
  corsMiddleware: RequestHandler;
  requireGatewayAccess: RequestHandler;
  verifyClientApiKey?: RequestHandler;
  rateLimiter?: RequestHandler;
  onSettingsUpdated?: () => void;
}

export function createGatewayAdminRouter(options: GatewayAdminRouterOptions): Router {
  const {
    store,
    health,
    corsMiddleware,
    requireGatewayAccess,
    verifyClientApiKey,
    rateLimiter,
    onSettingsUpdated,
  } = options;
  const router = express.Router();

  router.use(corsMiddleware);
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    next();
  });

  if (rateLimiter) {
    router.use(rateLimiter);
  }

  // Safe non-privileged readiness check confirming /gateway-admin routes are mounted
  router.get('/health', (_req: Request, res: Response) => {
    const summary = store.getGatewaySummary();
    return res.json({
      ok: true,
      mounted: true,
      role: 'gateway-admin',
      instanceId: summary.instanceId,
      adminKeyConfigured: store.isAdminKeyConfigured(),
    });
  });

  // One-time initial generation when NO GATEWAY_ADMIN_KEY env or stored verifier exists yet.
  // Protected by APP_API_KEY (if configured), CSRF header check, and rate limit; permanently locks with 409 once set.
  const bootstrapHandlers: RequestHandler[] = [];
  if (verifyClientApiKey) {
    bootstrapHandlers.push(verifyClientApiKey);
  }
  router.post('/admin-key/bootstrap', ...bootstrapHandlers, (req: Request, res: Response) => {
    const hasOrigin = typeof req.headers.origin === 'string' && req.headers.origin.trim().length > 0;
    const hasCustomHdr =
      typeof req.headers['x-requested-with'] === 'string' &&
      req.headers['x-requested-with'].trim().length > 0;
    if (!hasOrigin && !hasCustomHdr) {
      return res.status(403).json({ error: 'CSRF protection header required for bootstrap.' });
    }

    if (store.isAdminKeyConfigured()) {
      return res.status(409).json({
        error: 'Gateway Admin Key is already configured. Authenticate with your current key to rotate.',
        code: 'ADMIN_KEY_ALREADY_CONFIGURED',
      });
    }

    try {
      const generated = store.bootstrapAdminKey();
      return res.json({
        adminKey: generated.plaintextKey,
        oneTimeReveal: true,
        keyId: generated.keyId,
        createdAt: generated.createdAt,
        envVarName: 'GATEWAY_ADMIN_KEY',
        status: generated.status,
      });
    } catch (err) {
      return res.status(409).json({
        error: err instanceof Error ? err.message : 'Unable to bootstrap Gateway Admin Key.',
      });
    }
  });

  router.use(requireGatewayAccess);

  const getAuthMethod = (req: Request): AdminKeyAuthMethod | undefined =>
    (req as Request & { gatewayAuthMethod?: AdminKeyAuthMethod }).gatewayAuthMethod;

  router.get('/admin-key/status', (req: Request, res: Response) => {
    return res.json({
      status: store.getAdminKeyStatus(getAuthMethod(req)),
    });
  });

  router.post('/admin-key/rotate', (_req: Request, res: Response) => {
    const rotated = store.rotateAdminKey();
    return res.json({
      adminKey: rotated.plaintextKey,
      oneTimeReveal: true,
      keyId: rotated.keyId,
      createdAt: rotated.createdAt,
      rotatedAt: rotated.rotatedAt,
      previousKeyGraceUntil: rotated.previousKeyGraceUntil,
      envVarName: 'GATEWAY_ADMIN_KEY',
      status: rotated.status,
    });
  });

  router.post('/admin-key/revoke-previous', (req: Request, res: Response) => {
    try {
      const status = store.revokePreviousAdminKey(getAuthMethod(req));
      return res.json({
        revoked: true,
        status,
      });
    } catch (err) {
      return res.status(409).json({
        error:
          err instanceof Error
            ? err.message
            : 'Switch to your new Gateway Admin Key before revoking the previous key.',
        code: 'ROTATION_SWITCH_REQUIRED',
      });
    }
  });

  router.get('/overview', (req: Request, res: Response) => {
    return res.json({
      summary: store.getGatewaySummary(),
      servers: store.getPublicServers(),
      settings: store.getPublicSettings(),
      adminKeyStatus: store.getAdminKeyStatus(getAuthMethod(req)),
      persistence: {
        mode: store.meta.hasPersistentDisk ? 'persistent_disk' : 'ephemeral',
        writable: store.meta.persistenceWritable,
      },
    });
  });

  router.get('/servers', (_req: Request, res: Response) => {
    return res.json({
      summary: store.getGatewaySummary(),
      servers: store.getPublicServers(),
    });
  });

  router.post('/servers/check-all', async (_req: Request, res: Response) => {
    const servers = await health.checkAllServers({ force: true });
    return res.json({
      servers,
      summary: store.getGatewaySummary(),
    });
  });

  router.post('/servers/:id/check', async (req: Request, res: Response) => {
    const id = String(req.params.id || '').trim();
    if (!isValidWorkerId(id)) {
      return res.status(404).json({ error: 'Unknown worker node id' });
    }
    const server = await health.checkServer(id, { force: true });
    return res.json({
      server,
      summary: store.getGatewaySummary(),
    });
  });

  router.post('/servers/:id', (req: Request, res: Response) => {
    const id = String(req.params.id || '').trim();
    if (!isValidWorkerId(id)) {
      return res.status(404).json({ error: 'Unknown worker node id' });
    }
    try {
      const updated = store.updateServer(id, {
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
        backendType: typeof req.body?.backendType === 'string' ? req.body.backendType : undefined,
      });
      return res.json({
        server: updated,
        summary: store.getGatewaySummary(),
      });
    } catch (err) {
      return res.status(400).json({
        error: err instanceof Error ? err.message : 'Invalid server configuration',
      });
    }
  });

  router.post('/workers/bulk-enable', (_req: Request, res: Response) => {
    const servers = store.bulkSetWorkersEnabled(true);
    return res.json({
      servers,
      summary: store.getGatewaySummary(),
    });
  });

  router.post('/workers/bulk-disable', (_req: Request, res: Response) => {
    const servers = store.bulkSetWorkersEnabled(false);
    return res.json({
      servers,
      summary: store.getGatewaySummary(),
    });
  });

  router.get('/testing-mode', (_req: Request, res: Response) => {
    return res.json({
      testingMode: store.getTestingMode(),
    });
  });

  router.post('/testing-mode/start', (req: Request, res: Response) => {
    const workerId = String(req.body?.workerId || '').trim();
    try {
      const state = store.setTestingMode(true, workerId as any);
      return res.json({
        ok: true,
        testingMode: state,
        summary: store.getGatewaySummary(),
      });
    } catch (err) {
      return res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to start testing mode',
      });
    }
  });

  router.post('/testing-mode/stop', (_req: Request, res: Response) => {
    const state = store.setTestingMode(false);
    return res.json({
      ok: true,
      testingMode: state,
      summary: store.getGatewaySummary(),
    });
  });

  router.get('/logs', (req: Request, res: Response) => {
    const query = {
      serverId: typeof req.query.serverId === 'string' ? req.query.serverId : undefined,
      eventType: typeof req.query.eventType === 'string' ? req.query.eventType : undefined,
      level: typeof req.query.level === 'string' ? req.query.level : undefined,
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
      page: Number(req.query.page) || 1,
      limit: Number(req.query.limit) || 25,
    };
    return res.json(store.getServerLogs(query));
  });

  router.get('/attribution', (req: Request, res: Response) => {
    const query = {
      workerId: typeof req.query.workerId === 'string' ? req.query.workerId : undefined,
      gatewayId: typeof req.query.gatewayId === 'string' ? req.query.gatewayId : undefined,
      mediaType: typeof req.query.mediaType === 'string' ? req.query.mediaType : undefined,
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
      page: Number(req.query.page) || 1,
      limit: Number(req.query.limit) || 25,
    };
    return res.json(store.getAttributionRecords(query));
  });

  router.post('/settings', (req: Request, res: Response) => {
    const nextSettings = store.updateSettings(req.body || {});
    onSettingsUpdated?.();
    return res.json({
      settings: nextSettings,
      summary: store.getGatewaySummary(),
    });
  });

  router.get('/config-bundle', (_req: Request, res: Response) => {
    return res.json({
      instanceId: store.meta.instanceId,
      bundle: store.exportEncryptedSyncBundle(),
      exportedAt: store.nowFn(),
    });
  });

  router.post('/config-bundle', async (req: Request, res: Response) => {
    const bundle = typeof req.body?.bundle === 'string' ? req.body.bundle.trim() : '';
    if (!bundle) {
      return res.status(400).json({ error: 'Encrypted config bundle is required.' });
    }
    try {
      const imported = store.importEncryptedSyncBundle(bundle);
      onSettingsUpdated?.();
      const servers = req.body?.checkNow
        ? await health.checkAllServers({ force: true })
        : imported.servers;
      return res.json({
        synced: true,
        instanceId: store.meta.instanceId,
        servers,
        settings: imported.settings,
        summary: store.getGatewaySummary(),
        adminKeyStatus: store.getAdminKeyStatus(getAuthMethod(req)),
      });
    } catch (err) {
      return res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to import encrypted config bundle',
      });
    }
  });

  router.use((_req: Request, res: Response) => {
    return res.status(404).json({ error: 'Not found' });
  });

  return router;
}
