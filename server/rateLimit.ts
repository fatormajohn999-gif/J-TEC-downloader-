import type { Request, Response, NextFunction } from 'express';

export interface SlidingRateLimiterOptions {
  windowMs?: number;
  maxRequests?: number;
  enabled?: boolean;
  bucket?: string;
}

export function createSlidingRateLimiter(options: SlidingRateLimiterOptions = {}) {
  const windowMs = Math.max(1_000, options.windowMs ?? 60_000);
  const maxRequests = Math.max(1, options.maxRequests ?? 120);
  const enabled = options.enabled ?? true;
  const bucket = options.bucket || 'default';
  const hits = new Map<string, number[]>();

  return function rateLimitMiddleware(req: Request, res: Response, next: NextFunction) {
    if (!enabled) return next();

    const ip = (req.ip || req.socket?.remoteAddress || 'unknown').trim();
    const key = `${bucket}:${ip}`;
    const now = Date.now();
    const cutoff = now - windowMs;

    const existing = hits.get(key) || [];
    const recent = existing.filter((ts) => ts > cutoff);

    if (recent.length >= maxRequests) {
      const oldest = recent[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: `Rate limit exceeded. Retry in ${retryAfterSec}s.`,
        code: 'RATE_LIMITED',
      });
    }

    recent.push(now);
    hits.set(key, recent);

    if (hits.size > 5_000) {
      for (const [k, list] of hits.entries()) {
        if (list.length === 0 || list[list.length - 1] <= cutoff) {
          hits.delete(k);
        }
      }
    }

    next();
  };
}
