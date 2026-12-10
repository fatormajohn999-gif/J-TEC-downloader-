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
  clientSignal: { aborted: boolean; onAbort: (fn: () => void) => void; offAbort: (fn: () => void) => void };
}): Promise<WorkerAttemptPreHeaderResult> {
  const {
    worker,
    upstreamPath,
    method,
    bodyBuffer,
    connectTimeoutMs,
    responseTimeoutMs,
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
      'User-Agent': 'OmniDrop-Gateway/1.0',
    };
    if (worker.apiKey) {
      headers['x-api-key'] = worker.apiKey;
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
        errorReason: err.message || 'Worker connection failed',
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
  async function handleProxyRequest(
    req: Request,
    res: Response,
    options: { upstreamPath: string; isLongDownload?: boolean }
  ) {
    const gatewaySettings = store.getPublicSettings();
    const candidates = store.getInternalRankedCandidates();

    if (candidates.length === 0) {
      return res.status(503).json({
        error: 'No healthy backend workers are currently available. Please try again shortly.',
        code: 'NO_AVAILABLE_WORKERS',
      });
    }

    const bodyBuffer = serializeRequestBody(req);
    const maxAttempts = gatewaySettings.failoverEnabled
      ? Math.min(candidates.length, gatewaySettings.maxRetryAttempts)
      : 1;

    // Pre-header client disconnect tracking (must use `res` rather than `req`,
    // because Express body parsers drain and auto-destroy `req` before route handlers run).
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

    const responseWaitTimeoutMs = options.isLongDownload
      ? Math.max(gatewaySettings.responseTimeoutMs, 150_000)
      : gatewaySettings.responseTimeoutMs;

    let lastFailureMessage = 'Backend workers failed to respond.';
    let lastStatus = 502;

    try {
      for (let i = 0; i < maxAttempts; i++) {
        if (clientSignal.aborted || res.headersSent) return;

        const worker = candidates[i];
        const attemptStartNs = process.hrtime.bigint();
        const attempt = await dispatchWorkerPreHeader({
          worker,
          upstreamPath: options.upstreamPath,
          method: req.method,
          bodyBuffer,
          connectTimeoutMs: gatewaySettings.connectTimeoutMs,
          responseTimeoutMs: responseWaitTimeoutMs,
          clientSignal,
        });

        if (clientSignal.aborted) {
          attempt.upstreamRes?.destroy();
          attempt.workerReq?.destroy();
          return;
        }

        if (attempt.kind === 'retryable_failure') {
          store.recordProxyFailure(
            worker.id,
            attempt.errorCode || 'UPSTREAM_ERROR',
            attempt.errorReason || 'Worker failed before headers',
            Boolean(attempt.openCircuit)
          );
          lastFailureMessage = attempt.errorReason || lastFailureMessage;
          if (attempt.statusCode) {
            lastStatus = attempt.statusCode;
          }
          continue;
        }

        const upstreamRes = attempt.upstreamRes!;
        const workerReq = attempt.workerReq!;
        const statusCode = attempt.statusCode || 200;

        // Forward non-retryable HTTP errors (e.g., 400, 403, 404, 429, 500) directly once headers are received
        if (attempt.kind === 'direct_http_response') {
          if (statusCode >= 500) {
            store.recordProxyFailure(worker.id, `HTTP_${statusCode}`, `Worker returned HTTP ${statusCode}`, false);
          } else {
            const elapsedMs = Number(process.hrtime.bigint() - attemptStartNs) / 1_000_000;
            store.recordProxySuccess(worker.id, elapsedMs);
          }
          res.status(statusCode);
          for (const hdr of SAFE_RESPONSE_HEADERS) {
            const val = upstreamRes.headers[hdr];
            if (val !== undefined) res.setHeader(hdr, val);
          }
          res.setHeader('X-OmniDrop-Worker', worker.id);
          upstreamRes.pipe(res);
          upstreamRes.on('error', () => {
            if (!res.writableEnded) res.destroy();
          });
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
        res.setHeader('X-OmniDrop-Worker', worker.id);

        let streamFinishedCleanly = false;
        let streamFailed = false;

        await new Promise<void>((resolveStream) => {
          const onClientCloseDuringStream = () => {
            if (!streamFinishedCleanly) {
              workerReq.destroy();
              upstreamRes.destroy();
              resolveStream();
            }
          };

          res.once('close', onClientCloseDuringStream);

          upstreamRes.on('end', () => {
            if (!upstreamRes.complete) {
              // Premature upstream EOF mid-stream: fail cleanly, do NOT failover
              streamFailed = true;
              store.recordProxyFailure(worker.id, 'MID_STREAM_TRUNCATED', 'Upstream stream ended before completion', false);
              if (!res.writableEnded) {
                res.destroy(new Error('Upstream stream terminated early'));
              }
              res.off('close', onClientCloseDuringStream);
              resolveStream();
              return;
            }
            streamFinishedCleanly = true;
            const elapsedMs = Number(process.hrtime.bigint() - attemptStartNs) / 1_000_000;
            store.recordProxySuccess(worker.id, elapsedMs);
            res.off('close', onClientCloseDuringStream);
            resolveStream();
          });

          const abortMidStream = (err: Error) => {
            if (streamFinishedCleanly || streamFailed) return;
            streamFailed = true;
            store.recordProxyFailure(
              worker.id,
              (err as NodeJS.ErrnoException)?.code || 'MID_STREAM_ERROR',
              err.message || 'Stream error after response headers were sent',
              false
            );
            workerReq.destroy();
            upstreamRes.destroy();
            if (!res.writableEnded) {
              res.destroy(err);
            }
            res.off('close', onClientCloseDuringStream);
            resolveStream();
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
            resolveStream();
          });

          upstreamRes.pipe(res);
        });
        return;
      }

      if (!res.headersSent) {
        res.status(lastStatus).json({
          error: `All backend workers failed to respond (${lastFailureMessage}).`,
          code: 'ALL_WORKERS_UNAVAILABLE',
        });
      }
    } finally {
      res.off('close', handlePreHeaderClose);
    }
  }

  return {
    handleProxyRequest,
  };
}
