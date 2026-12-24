import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';
import type { Request, Response } from 'express';
import { GatewayStore } from './store';
import { WorkerNodeInternal } from './types';

const RETRYABLE_UPSTREAM_STATUSES = new Set([502, 503, 504]);

const SAFE_RESPONSE_HEADERS = [
  'content-type',
  'content-length',
  'content-disposition',
  'content-encoding',
  'cache-control',
  'accept-ranges',
  'content-range',
];

function serializeRequestBody(req: Request): Buffer | null {
  if (req.method === 'GET' || req.method === 'HEAD') {
    return null;
  }
  if (req.body === undefined || req.body === null) {
    return null;
  }
  if (Buffer.isBuffer(req.body)) {
    return req.body;
  }
  if (typeof req.body === 'string') {
    return Buffer.from(req.body, 'utf8');
  }
  return Buffer.from(JSON.stringify(req.body), 'utf8');
}

function computeBackoffWithJitterMs(attemptIndex: number, baseMs: number, maxMs: number): number {
  if (baseMs <= 0 || maxMs <= 0) return 0;
  const exp = Math.min(maxMs, baseMs * Math.pow(2, attemptIndex));
  const jitter = Math.floor(Math.random() * Math.max(1, Math.round(exp * 0.35)));
  return Math.min(maxMs, Math.round(exp * 0.75) + jitter);
}

function sleepAbortable(
  ms: number,
  signal: { aborted: boolean; onAbort: (fn: () => void) => void; offAbort: (fn: () => void) => void }
): Promise<void> {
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

interface WorkerAttemptPreHeaderResult {
  kind: 'headers_ready' | 'retryable_failure' | 'direct_http_response';
  statusCode?: number;
  upstreamRes?: http.IncomingMessage;
  workerReq?: http.ClientRequest;
  errorCode?: string;
  errorReason?: string;
  openCircuit?: boolean;
}

function dispatchWorkerPreHeader(options: {
  worker: WorkerNodeInternal;
  upstreamPath: string;
  method: string;
  bodyBuffer: Buffer | null;
  connectTimeoutMs: number;
  responseTimeoutMs: number;
  idempotencyKey?: string;
  clientSignal: { aborted: boolean; onAbort: (fn: () => void) => void; offAbort: (fn: () => void) => void };
}): Promise<WorkerAttemptPreHeaderResult> {
  const {
    worker,
    upstreamPath,
    method,
    bodyBuffer,
    connectTimeoutMs,
    responseTimeoutMs,
    idempotencyKey,
    clientSignal,
  } = options;

  return new Promise((resolve) => {
    let target: URL;
    try {
      target = new URL(`${worker.url}${upstreamPath}`);
    } catch {
      resolve({
        kind: 'retryable_failure',
        errorCode: 'INVALID_WORKER_URL',
        errorReason: 'Malformed worker URL',
        openCircuit: true,
      });
      return;
    }

    const transport = target.protocol === 'https:' ? https : http;
    const headers: Record<string, string | number> = {
      Accept: '*/*',
      'User-Agent': 'OmniDrop-Gateway/2.0',
    };
    if (worker.apiKey) {
      headers['x-api-key'] = worker.apiKey;
    }
    if (idempotencyKey) {
      headers['x-request-id'] = idempotencyKey;
    }
    if (bodyBuffer !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = bodyBuffer.length;
    }

    let settled = false;
    let connectTimer: NodeJS.Timeout | null = null;
    let responseTimer: NodeJS.Timeout | null = null;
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
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method,
      headers,
    });

    const onClientAbort = () => {
      clearTimers();
      if (!settled) {
        settled = true;
        workerReq.destroy(new Error('CLIENT_ABORTED'));
        resolve({
          kind: 'retryable_failure',
          errorCode: 'CLIENT_ABORTED',
          errorReason: 'Client disconnected before response',
          openCircuit: false,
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
        workerReq.destroy(new Error('ETIMEDOUT'));
        resolve({
          kind: 'retryable_failure',
          errorCode: 'CONNECT_TIMEOUT',
          errorReason: `Worker connect timed out after ${connectTimeoutMs}ms`,
          openCircuit: true,
        });
      }
    }, connectTimeoutMs);

    responseTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        clearTimers();
        clientSignal.offAbort(onClientAbort);
        workerReq.destroy(new Error('ETIMEDOUT'));
        resolve({
          kind: 'retryable_failure',
          errorCode: 'RESPONSE_TIMEOUT',
          errorReason: `Worker response headers timed out after ${responseTimeoutMs}ms`,
          openCircuit: false,
        });
      }
    }, responseTimeoutMs);

    workerReq.on('socket', (sock) => {
      sock.once('connect', () => {
        socketConnected = true;
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
      });
    });

    workerReq.on('response', (upstreamRes) => {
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
          kind: 'retryable_failure',
          statusCode: 502,
          errorCode: 'WORKER_AUTH_401',
          errorReason: 'Worker rejected gateway credentials',
          openCircuit: true,
        });
        return;
      }

      if (RETRYABLE_UPSTREAM_STATUSES.has(status)) {
        upstreamRes.resume();
        resolve({
          kind: 'retryable_failure',
          statusCode: status,
          errorCode: `HTTP_${status}`,
          errorReason: `Worker returned HTTP ${status}`,
          openCircuit: status === 502 || status === 503,
        });
        return;
      }

      if (status >= 200 && status < 300) {
        resolve({
          kind: 'headers_ready',
          statusCode: status,
          upstreamRes,
          workerReq,
        });
        return;
      }

      resolve({
        kind: 'direct_http_response',
        statusCode: status,
        upstreamRes,
        workerReq,
      });
    });

    workerReq.on('error', (err: NodeJS.ErrnoException) => {
      clearTimers();
      clientSignal.offAbort(onClientAbort);
      if (settled) return;
      settled = true;
      resolve({
        kind: 'retryable_failure',
        errorCode: err.code || 'UPSTREAM_ERROR',
        errorReason: 'Worker connection failed',
        openCircuit: true,
      });
    });

    if (bodyBuffer !== null) {
      workerReq.write(bodyBuffer);
    }
    workerReq.end();
  });
}

export function createGatewayProxy(store: GatewayStore) {
  const activeIdempotencyKeys = new Set<string>();

  async function handleProxyRequest(
    req: Request,
    res: Response,
    options: { upstreamPath: string; isLongDownload?: boolean }
  ) {
    const isLongDownload = Boolean(options.isLongDownload);
    const isTestTraffic =
      req.headers['x-omnidrop-test-mode'] === 'true' ||
      Boolean(req.headers['x-omnidrop-force-worker']);
    const forceWorkerRaw = req.headers['x-omnidrop-force-worker'];
    const forceWorkerId =
      typeof forceWorkerRaw === 'string' && forceWorkerRaw.trim()
        ? (forceWorkerRaw.trim() as any)
        : undefined;

    const idempotencyHeader = String(
      req.headers['x-idempotency-key'] || req.headers['x-request-id'] || ''
    ).trim();

    const uniqueRequestId =
      idempotencyHeader ||
      `req_${store.nowFn().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

    const reqBodyObj = req.body && typeof req.body === 'object' ? req.body : {};
    const quality = String((reqBodyObj as any).quality || 'best');
    const isAudio = quality === 'audio';
    const mediaType: 'video' | 'audio' = isAudio ? 'audio' : 'video';
    const mediaTitle = String(
      (reqBodyObj as any).title || (reqBodyObj as any).url || (isLongDownload ? 'Media Download' : 'Media Info')
    ).slice(0, 100);

    if (isLongDownload && idempotencyHeader) {
      if (activeIdempotencyKeys.has(idempotencyHeader)) {
        return res.status(409).json({
          error: 'A download job with this request identifier is already in progress.',
          code: 'DUPLICATE_JOB_IN_PROGRESS',
        });
      }
      activeIdempotencyKeys.add(idempotencyHeader);
    }

    const abortListeners = new Set<() => void>();
    const clientSignal = {
      aborted: res.destroyed || res.writableEnded,
      onAbort: (fn: () => void) => abortListeners.add(fn),
      offAbort: (fn: () => void) => abortListeners.delete(fn),
    };
    const handlePreHeaderClose = () => {
      if (!res.headersSent && !res.writableFinished) {
        clientSignal.aborted = true;
        for (const fn of abortListeners) {
          try {
            fn();
          } catch {}
        }
      }
    };
    res.on('close', handlePreHeaderClose);

    try {
      const gatewaySettings = store.getPublicSettings();
      const candidates = store.getInternalRankedCandidates({
        isLongDownload,
        advanceCursor: true,
        isTestTraffic,
        forceWorkerId,
      });

      if (candidates.length === 0) {
        // Check if any configured enabled worker exists that is simply at capacity vs all offline/open
        const allServers = store.getPublicServers().filter((s) => s.enabled && Boolean(s.url));
        const anyClosedHealthy = allServers.some((s) => s.circuitState === 'closed' && s.healthStatus !== 'unhealthy');
        if (anyClosedHealthy) {
          res.setHeader('Retry-After', '3');
          return res.status(503).json({
            error: 'All healthy workers are currently at maximum concurrent capacity. Please retry shortly.',
            code: 'WORKERS_AT_CAPACITY',
          });
        }
        return res.status(503).json({
          error: 'No healthy backend workers are currently available. Please try again shortly.',
          code: 'NO_AVAILABLE_WORKERS',
        });
      }

      const bodyBuffer = serializeRequestBody(req);
      const maxAttempts = gatewaySettings.failoverEnabled
        ? Math.min(candidates.length, gatewaySettings.maxRetryAttempts)
        : 1;

      const baseResponseTimeoutMs = isLongDownload
        ? Math.max(gatewaySettings.responseTimeoutMs, 150_000)
        : gatewaySettings.responseTimeoutMs;
      const totalDeadlineMs = isLongDownload
        ? Math.max(gatewaySettings.requestDeadlineMs, 180_000)
        : gatewaySettings.requestDeadlineMs;
      const deadlineAt = store.nowFn() + totalDeadlineMs;

      let lastFailureMessage = 'Backend workers failed to respond.';
      let lastStatus = 502;
      let attemptsMade = 0;

      for (let i = 0; i < candidates.length && attemptsMade < maxAttempts; i++) {
        if (clientSignal.aborted || res.headersSent) return;

        const remainingBudgetMs = deadlineAt - store.nowFn();
        if (remainingBudgetMs <= 100 && attemptsMade > 0) {
          lastFailureMessage = 'Request failover budget exceeded';
          lastStatus = 504;
          break;
        }

        const worker = candidates[i];
        const slot = store.tryAcquireWorkerSlot(worker.id, { isLongDownload, isTestTraffic });
        if (!slot.acquired) {
          if (slot.reason === 'WORKER_AT_CAPACITY') {
            lastFailureMessage = 'Workers are currently busy';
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
            idempotencyKey: idempotencyHeader || undefined,
            clientSignal,
          });

          if (clientSignal.aborted) {
            attempt.upstreamRes?.destroy();
            attempt.workerReq?.destroy();
            releaseSlotOnce();
            return;
          }

          if (attempt.kind === 'retryable_failure') {
            releaseSlotOnce();
            store.recordProxyFailure(
              worker.id,
              attempt.errorCode || 'UPSTREAM_ERROR',
              attempt.errorReason || 'Worker failed before headers',
              Boolean(attempt.openCircuit)
            );
            lastFailureMessage = attempt.errorReason || lastFailureMessage;
            if (attempt.statusCode) {
              lastStatus = attempt.statusCode;
            } else if (attempt.errorCode === 'RESPONSE_TIMEOUT' || attempt.errorCode === 'CONNECT_TIMEOUT') {
              lastStatus = 504;
            }
            continue;
          }

          const upstreamRes = attempt.upstreamRes!;
          const workerReq = attempt.workerReq!;
          const statusCode = attempt.statusCode || 200;

          // Forward non-retryable HTTP errors (e.g., 400, 403, 404, 429, 500) directly once headers arrive
          if (attempt.kind === 'direct_http_response') {
            const elapsedMs = Number(process.hrtime.bigint() - attemptStartNs) / 1_000_000;
            if (statusCode >= 500) {
              store.recordProxyFailure(worker.id, `HTTP_${statusCode}`, `Worker returned HTTP ${statusCode}`, false);
            } else {
              store.recordProxySuccess(worker.id, elapsedMs);
            }
            res.status(statusCode);
            for (const hdr of SAFE_RESPONSE_HEADERS) {
              const val = upstreamRes.headers[hdr];
              if (val !== undefined) res.setHeader(hdr, val);
            }
            res.setHeader('X-OmniDrop-Request-Id', uniqueRequestId);
            res.setHeader('X-OmniDrop-Worker', worker.id);
            res.setHeader('X-OmniDrop-Worker-Name', worker.name);
            res.setHeader('X-OmniDrop-Gateway', store.meta.instanceId);
            res.setHeader('X-OmniDrop-Duration-Ms', String(Math.round(elapsedMs)));
            upstreamRes.on('end', releaseSlotOnce);
            upstreamRes.on('close', releaseSlotOnce);
            upstreamRes.on('error', () => {
              releaseSlotOnce();
              if (!res.writableEnded) res.destroy();
            });
            res.once('close', releaseSlotOnce);
            upstreamRes.pipe(res);
            res.off('close', handlePreHeaderClose);
            return;
          }

          // Headers committed (2xx): NEVER fail over or retry after streaming starts!
          res.off('close', handlePreHeaderClose);
          res.status(statusCode);
          for (const hdr of SAFE_RESPONSE_HEADERS) {
            const val = upstreamRes.headers[hdr];
            if (val !== undefined) res.setHeader(hdr, val);
          }
          res.setHeader('X-OmniDrop-Request-Id', uniqueRequestId);
          res.setHeader('X-OmniDrop-Worker', worker.id);
          res.setHeader('X-OmniDrop-Worker-Name', worker.name);
          res.setHeader('X-OmniDrop-Gateway', store.meta.instanceId);

          let streamFinishedCleanly = false;
          let streamFailed = false;

          await new Promise<void>((resolveStream) => {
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

            res.once('close', onClientCloseDuringStream);

            upstreamRes.on('end', () => {
              if (!upstreamRes.complete) {
                streamFailed = true;
                store.recordProxyFailure(
                  worker.id,
                  'MID_STREAM_TRUNCATED',
                  'Upstream stream ended before completion',
                  false
                );
                if (isLongDownload) {
                  store.appendAttribution({
                    requestId: uniqueRequestId,
                    timestamp: store.nowFn(),
                    durationMs: Math.round(Number(process.hrtime.bigint() - attemptStartNs) / 1_000_000),
                    mediaTitle,
                    mediaType,
                    quality,
                    platform: String((reqBodyObj as any).platform || 'video'),
                    gatewayId: store.meta.instanceId,
                    gatewayName: `Gateway (${store.meta.instanceId})`,
                    workerId: worker.id,
                    workerName: worker.name,
                    status: 'failed',
                    statusCode: 500,
                    errorCode: 'MID_STREAM_TRUNCATED',
                    errorMessage: 'Upstream stream ended before completion',
                  });
                }
                if (!res.writableEnded) {
                  res.destroy(new Error('Upstream stream terminated early'));
                }
                res.off('close', onClientCloseDuringStream);
                finalize();
                return;
              }
              streamFinishedCleanly = true;
              const elapsedMs = Number(process.hrtime.bigint() - attemptStartNs) / 1_000_000;
              store.recordProxySuccess(worker.id, elapsedMs);
              if (isLongDownload) {
                store.appendAttribution({
                  requestId: uniqueRequestId,
                  timestamp: store.nowFn(),
                  durationMs: Math.round(elapsedMs),
                  mediaTitle,
                  mediaType,
                  quality,
                  platform: String((reqBodyObj as any).platform || 'video'),
                  gatewayId: store.meta.instanceId,
                  gatewayName: `Gateway (${store.meta.instanceId})`,
                  workerId: worker.id,
                  workerName: worker.name,
                  status: 'success',
                  statusCode,
                });
              }
              res.off('close', onClientCloseDuringStream);
              finalize();
            });

            const abortMidStream = (err: Error) => {
              if (streamFinishedCleanly || streamFailed) return;
              streamFailed = true;
              store.recordProxyFailure(
                worker.id,
                (err as NodeJS.ErrnoException)?.code || 'MID_STREAM_ERROR',
                'Stream error after response headers were sent',
                false
              );
              if (isLongDownload) {
                store.appendAttribution({
                  requestId: uniqueRequestId,
                  timestamp: store.nowFn(),
                  durationMs: Math.round(Number(process.hrtime.bigint() - attemptStartNs) / 1_000_000),
                  mediaTitle,
                  mediaType,
                  quality,
                  platform: String((reqBodyObj as any).platform || 'video'),
                  gatewayId: store.meta.instanceId,
                  gatewayName: `Gateway (${store.meta.instanceId})`,
                  workerId: worker.id,
                  workerName: worker.name,
                  status: 'failed',
                  statusCode: 500,
                  errorCode: (err as NodeJS.ErrnoException)?.code || 'MID_STREAM_ERROR',
                  errorMessage: 'Stream error after response headers were sent',
                });
              }
              workerReq.destroy();
              upstreamRes.destroy();
              if (!res.writableEnded) {
                res.destroy(err);
              }
              res.off('close', onClientCloseDuringStream);
              finalize();
            };

            upstreamRes.on('error', abortMidStream);
            upstreamRes.once('aborted', () => abortMidStream(new Error('Upstream aborted mid-stream')));
            upstreamRes.once('close', () => {
              if (!streamFinishedCleanly && !streamFailed) {
                abortMidStream(new Error('Upstream connection closed before completion'));
              }
            });
            workerReq.on('error', abortMidStream);
            res.on('error', () => {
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
            platform: String((reqBodyObj as any).platform || 'video'),
            gatewayId: store.meta.instanceId,
            gatewayName: `Gateway (${store.meta.instanceId})`,
            workerId: (candidates[0]?.id || 'worker-01') as any,
            workerName: candidates[0]?.name || 'All Workers',
            status: 'failed',
            statusCode: lastStatus,
            errorCode: attemptsMade === 0 ? 'WORKERS_AT_CAPACITY' : 'ALL_WORKERS_UNAVAILABLE',
            errorMessage: lastFailureMessage,
          });
        }
        if (lastStatus === 503) {
          res.setHeader('Retry-After', '3');
        }
        res.status(lastStatus).json({
          error: `Backend workers unavailable (${lastFailureMessage}).`,
          code: attemptsMade === 0 ? 'WORKERS_AT_CAPACITY' : 'ALL_WORKERS_UNAVAILABLE',
        });
      }
    } finally {
      if (isLongDownload && idempotencyHeader) {
        activeIdempotencyKeys.delete(idempotencyHeader);
      }
      res.off('close', handlePreHeaderClose);
    }
  }

  return {
    handleProxyRequest,
  };
}
