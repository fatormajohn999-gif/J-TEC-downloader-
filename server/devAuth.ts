import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { Request, Response, NextFunction, Router } from 'express';

export interface DevAuthEnvValidation {
  ready: boolean;
  errors: string[];
  apiKeyProtected: boolean;
  stateDir: string;
  hasCustomStateDir: boolean;
}

export interface DevAuthOptions {
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  nowFn?: () => number;
  extraAllowedOrigins?: string[];
  ytdlpBinPath?: string;
}

export function validateDevAuthConfig(
  env: NodeJS.ProcessEnv = process.env,
  explicitStateDir?: string
): DevAuthEnvValidation {
  const rawStateDir = (
    explicitStateDir ||
    env.DEV_AUTH_STATE_DIR ||
    env.DEV_STATE_DIR ||
    ''
  ).trim();
  const hasCustomStateDir = Boolean(rawStateDir);
  const stateDir = rawStateDir
    ? path.resolve(rawStateDir)
    : path.resolve(process.cwd(), '.omnidrop-dev-state');

  return {
    ready: true,
    errors: [],
    apiKeyProtected: Boolean((env.APP_API_KEY || '').trim()),
    stateDir,
    hasCustomStateDir,
  };
}

function timingSafeKeyMatch(provided: string, expected: string): boolean {
  const providedBuf = Buffer.from(provided, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

export function createDevAuthController(options: DevAuthOptions = {}) {
  const env = options.env || process.env;
  const validation = validateDevAuthConfig(env, options.stateDir);

  function getConfiguredApiKey(): string {
    return (env.APP_API_KEY || '').trim();
  }

  function getPersistenceMode(): 'persistent_disk' | 'ephemeral' {
    return validation.hasCustomStateDir ? 'persistent_disk' : 'ephemeral';
  }

  function isTrustedOrigin(originHeader: string, req: Request): boolean {
    if (!originHeader) return true;
    if (
      originHeader === 'capacitor://localhost' ||
      originHeader === 'ionic://localhost' ||
      /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(originHeader)
    ) {
      return true;
    }
    const host = (req.headers['x-forwarded-host'] || req.headers.host || '').toString().split(',')[0].trim();
    const candidates = new Set<string>();
    if (host) {
      candidates.add(`https://${host}`);
      candidates.add(`http://${host}`);
    }
    if (env.APP_URL) {
      try {
        candidates.add(new URL(env.APP_URL).origin);
      } catch {}
    }
    if (env.ALLOWED_ORIGIN) {
      for (const item of env.ALLOWED_ORIGIN.split(',')) {
        const trimmed = item.trim();
        if (!trimmed) continue;
        try {
          candidates.add(new URL(trimmed).origin);
        } catch {
          candidates.add(trimmed.replace(/\/+$/, ''));
        }
      }
    }
    if (options.extraAllowedOrigins) {
      for (const o of options.extraAllowedOrigins) {
        try {
          candidates.add(new URL(o).origin);
        } catch {
          candidates.add(o.replace(/\/+$/, ''));
        }
      }
    }
    return candidates.has(originHeader);
  }

  function devCorsMiddleware(req: Request, res: Response, next: NextFunction) {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    if (origin) {
      if (!isTrustedOrigin(origin, req)) {
        return res.status(403).json({ error: 'Untrusted origin rejected.' });
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, X-Requested-With, x-api-key'
      );
      res.setHeader('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }
    next();
  }

  function requireApiKey(req: Request, res: Response, next: NextFunction) {
    const configuredKey = getConfiguredApiKey();
    if (configuredKey) {
      const providedRaw = req.headers['x-api-key'];
      const providedKey = typeof providedRaw === 'string' ? providedRaw.trim() : '';
      if (!providedKey || !timingSafeKeyMatch(providedKey, configuredKey)) {
        return res.status(401).json({
          error: 'Invalid or missing API key (x-api-key header required)',
        });
      }
    }
    next();
  }

  const router: Router = express.Router();
  router.use(devCorsMiddleware);
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    next();
  });
  router.use(requireApiKey);

  // Developer API status endpoint (never exposes secrets, env values, or private config)
  router.get('/status', (_req: Request, res: Response) => {
    return res.json({
      ready: true,
      authRequired: false,
      apiKeyProtectionEnabled: Boolean(getConfiguredApiKey()),
      persistenceMode: getPersistenceMode(),
    });
  });

  // Safe server runtime diagnostics (never exposes secrets, env values, or private config)
  router.get('/diagnostics', (_req: Request, res: Response) => {
    const ytdlpConfigured = options.ytdlpBinPath
      ? options.ytdlpBinPath === 'yt-dlp' || fs.existsSync(options.ytdlpBinPath)
      : false;

    return res.json({
      ok: true,
      authRequired: false,
      server: {
        nodeVersion: process.version,
        platform: process.platform,
        uptimeSeconds: Math.floor(process.uptime()),
        environment: env.NODE_ENV || 'development',
        ytdlpReady: ytdlpConfigured,
        apiKeyProtectionEnabled: Boolean(getConfiguredApiKey()),
      },
    });
  });

  router.use((_req: Request, res: Response) => {
    return res.status(404).json({ error: 'Not found' });
  });

  return {
    router,
    validation,
  };
}
