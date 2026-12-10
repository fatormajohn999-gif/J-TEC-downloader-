import express, { Request, Response, Router, RequestHandler } from 'express';
import type { GatewayStore } from './store';
import type { GatewayHealthManager } from './health';
import { isValidWorkerId } from './types';

export interface GatewayAdminRouterOptions {
  store: GatewayStore;
  health: GatewayHealthManager;
  corsMiddleware: RequestHandler;
  requireGatewayAccess: RequestHandler;
  rateLimiter?: RequestHandler;
  onSettingsUpdated?: () => void;
}

export function createGatewayAdminRouter(options: GatewayAdminRouterOptions): Router {
  const { store, health, corsMiddleware, requireGatewayAccess, rateLimiter, onSettingsUpdated } =
    options;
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

  router.use(requireGatewayAccess);

  router.get('/overview', (_req: Request, res: Response) => {
    return res.json({
      summary: store.getGatewaySummary(),
      servers: store.getPublicServers(),
      settings: store.getPublicSettings(),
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
