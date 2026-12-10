import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';
import { GatewayStore } from './store';
import {
  WORKER_SLOTS,
  WorkerCapacityTelemetry,
  WorkerId,
  WorkerNodePublicView,
  slotToWorkerId,
} from './types';

function probeHttpHealth(
  baseUrl: string,
  apiKey: string,
  timeoutMs: number
): Promise<{
  ok: boolean;
  latencyMs: number;
  statusCode?: number | null;
  errorCode?: string;
  errorReason?: string;
  capacity?: WorkerCapacityTelemetry | null;
}> {
  return new Promise((resolve) => {
    const startNs = process.hrtime.bigint();
    let settled = false;
    const finish = (res: {
      ok: boolean;
      statusCode?: number | null;
      errorCode?: string;
      errorReason?: string;
      capacity?: WorkerCapacityTelemetry | null;
    }) => {
      if (settled) return;
      settled = true;
      const elapsedMs = Math.max(1, Math.round(Number(process.hrtime.bigint() - startNs) / 1_000_000));
      resolve({ ...res, latencyMs: elapsedMs });
    };

    let target: URL;
    try {
      target = new URL(`${baseUrl}/health`);
    } catch {
      finish({ ok: false, errorCode: 'INVALID_URL', errorReason: 'Invalid worker URL' });
      return;
    }

    const transport = target.protocol === 'https:' ? https : http;
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': 'OmniDrop-Gateway-Health/2.0',
    };
    if (apiKey) {
      headers['x-api-key'] = apiKey;
    }

    const req = transport.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on('data', (chunk: Buffer) => {
          if (bytes < 16_384) {
            chunks.push(chunk);
            bytes += chunk.length;
          }
        });
        res.on('end', () => {
          const status = res.statusCode || 0;
          if (status < 200 || status >= 300) {
            finish({
              ok: false,
              statusCode: status,
              errorCode: `HTTP_${status}`,
              errorReason: `Health endpoint returned HTTP ${status}`,
            });
            return;
          }

          const rawText = Buffer.concat(chunks).toString('utf8').trim();
          const cType = String(res.headers['content-type'] || '').toLowerCase();
          if (cType && !cType.includes('json')) {
            finish({
              ok: false,
              statusCode: status,
              errorCode: 'INVALID_HEALTH_CONTENT_TYPE',
              errorReason: 'Health endpoint did not return JSON',
            });
            return;
          }

          let parsed: Record<string, any>;
          try {
            parsed = JSON.parse(rawText);
          } catch {
            finish({
              ok: false,
              statusCode: status,
              errorCode: 'INVALID_HEALTH_JSON',
              errorReason: 'Health endpoint returned malformed JSON',
            });
            return;
          }

          if (!parsed || typeof parsed !== 'object' || parsed.status !== 'ok') {
            finish({
              ok: false,
              statusCode: status,
              errorCode: 'UNHEALTHY_PAYLOAD',
              errorReason: 'Worker health JSON status was not ok',
            });
            return;
          }

          let capacity: WorkerCapacityTelemetry | null = null;
          if (parsed.capacity && typeof parsed.capacity === 'object') {
            const cap = parsed.capacity as Record<string, unknown>;
            const numOrNull = (v: unknown) =>
              typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
            capacity = {
              activeInfoJobs: numOrNull(cap.activeInfoJobs),
              maxConcurrentInfo: numOrNull(cap.maxConcurrentInfo),
              activeDownloadJobs: numOrNull(cap.activeDownloadJobs),
              maxConcurrentDownloads: numOrNull(cap.maxConcurrentDownloads),
            };
          }

          finish({ ok: true, statusCode: status, capacity });
        });
        res.on('error', (err) => {
          finish({
            ok: false,
            errorCode: (err as NodeJS.ErrnoException)?.code || 'STREAM_ERROR',
            errorReason: err.message || 'Response stream failed',
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('ETIMEDOUT'));
      finish({ ok: false, errorCode: 'ETIMEDOUT', errorReason: 'Health check timed out' });
    });

    req.on('error', (err: NodeJS.ErrnoException) => {
      finish({
        ok: false,
        errorCode: err.code || 'CONNECT_ERROR',
        errorReason: err.message || 'Connection failed',
      });
    });

    req.end();
  });
}

export function createGatewayHealthManager(store: GatewayStore) {
  let timer: NodeJS.Timeout | null = null;
  let runningCheckAll = false;

  async function checkServer(
    id: WorkerId,
    options?: { force?: boolean }
  ): Promise<WorkerNodePublicView> {
    const node = store.getInternalServer(id);
    if (!node || !node.enabled || !node.url) {
      return store.getPublicServer(id);
    }

    const now = store.nowFn();
    if (
      !options?.force &&
      node.circuitState === 'open' &&
      node.circuitOpenUntil !== null &&
      now < node.circuitOpenUntil
    ) {
      // Skip scheduled probing during active circuit cooldown
      return store.getPublicServer(id);
    }

    const cfg = store.getPublicSettings();
    const probe = await probeHttpHealth(node.url, node.apiKey, cfg.connectTimeoutMs);
    return store.recordHealthProbeResult(id, probe);
  }

  async function checkAllServers(options?: { force?: boolean }): Promise<WorkerNodePublicView[]> {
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
        // Keep scheduler alive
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
      void checkAllServers({ force: true }).catch(() => {});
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
    stopScheduler,
  };
}

export type GatewayHealthManager = ReturnType<typeof createGatewayHealthManager>;
