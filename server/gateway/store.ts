import fs from 'node:fs';
import path from 'node:path';
import {
  decryptGatewayBundle,
  decryptGatewaySecret,
  deriveGatewayKey,
  encryptGatewayBundle,
  encryptGatewaySecret,
  maskApiKeyHint,
  normalizeAndValidateWorkerUrl,
} from './crypto';
import {
  AdminKeyAuthMethod,
  bootstrapAdminKeyInState,
  computeGatewayAdminKeyStatus,
  createEmptyAdminKeyState,
  GatewayAdminKeyPublicStatus,
  GatewayAdminKeyVerifyResult,
  PersistedGatewayAdminKeyState,
  revokePreviousAdminKeyInState,
  rotateAdminKeyInState,
  sanitizeAdminKeyState,
  verifyAdminKeyAgainstState,
  isAdminKeyConfiguredInState,
} from './adminKey';
import {
  BackendType,
  CircuitBreakerState,
  DownloadAttributionRecord,
  GatewayRoutingStrategy,
  GatewaySettings,
  GatewaySummary,
  HealthHistoryEntry,
  isValidWorkerId,
  MAX_HEALTH_HISTORY,
  normalizeWorkerId,
  PersistedGatewayConfig,
  ServerLogEntry,
  slotToWorkerId,
  TestingModeState,
  WORKER_SLOTS,
  WorkerCapacityTelemetry,
  WorkerHealthStatus,
  WorkerId,
  WorkerNodeConfig,
  WorkerNodeInternal,
  WorkerNodePublicView,
  WorkerNodeRuntime,
  WorkerNodeUpdateInput,
  WorkerSlot,
} from './types';

export const DEFAULT_GATEWAY_SETTINGS: GatewaySettings = {
  healthCheckIntervalMs: 30_000,
  connectTimeoutMs: 10_000,
  responseTimeoutMs: 45_000,
  failoverEnabled: true,
  maxRetryAttempts: 4,
  routingStrategy: 'adaptive',
  circuitBreakerThreshold: 3,
  circuitCooldownMs: 30_000,
  halfOpenMaxProbes: 1,
  halfOpenSuccessThreshold: 2,
  requestDeadlineMs: 120_000,
  retryBaseDelayMs: 60,
  retryMaxDelayMs: 800,
  perWorkerMaxConcurrent: 0,
};

export interface GatewayStoreOptions {
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  nowFn?: () => number;
  allowPrivateWorkers?: boolean;
  requireConfigKeyInProduction?: boolean;
}

export interface AcquireWorkerSlotResult {
  acquired: boolean;
  isHalfOpenProbe: boolean;
  reason?: 'NOT_CONFIGURED' | 'CIRCUIT_OPEN' | 'HALF_OPEN_PROBE_LIMIT' | 'WORKER_AT_CAPACITY';
}

function createInitialRuntime(): WorkerNodeRuntime {
  return {
    healthStatus: 'disabled',
    circuitState: 'closed',
    activeRequests: 0,
    halfOpenInFlight: 0,
    workerActiveDownloads: null,
    workerMaxDownloads: null,
    workerActiveInfo: null,
    workerMaxInfo: null,
    lastSuccessfulHealthCheck: null,
    lastFailureAt: null,
    lastCheckedAt: null,
    lastLatencyMs: null,
    avgResponseTimeMs: null,
    requestCount: 0,
    successCount: 0,
    errorCount: 0,
    consecutiveFailures: 0,
    consecutiveSuccesses: 0,
    circuitOpenUntil: null,
    lastErrorCode: null,
    lastErrorReason: null,
    healthHistory: [],
  };
}

function sanitizeStrategy(
  raw: unknown,
  fallback: GatewayRoutingStrategy
): GatewayRoutingStrategy {
  if (
    raw === 'adaptive' ||
    raw === 'latency' ||
    raw === 'least_loaded' ||
    raw === 'round_robin' ||
    raw === 'priority'
  ) {
    return raw;
  }
  return fallback;
}

function sanitizeGatewaySettings(
  raw: Partial<GatewaySettings> | undefined,
  base: GatewaySettings = DEFAULT_GATEWAY_SETTINGS
): GatewaySettings {
  const clamp = (val: unknown, fallback: number, min: number, max: number) => {
    const num = typeof val === 'number' ? val : Number(val);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.round(num)));
  };

  return {
    healthCheckIntervalMs: clamp(raw?.healthCheckIntervalMs, base.healthCheckIntervalMs, 1_000, 300_000),
    connectTimeoutMs: clamp(raw?.connectTimeoutMs, base.connectTimeoutMs, 200, 60_000),
    responseTimeoutMs: clamp(raw?.responseTimeoutMs, base.responseTimeoutMs, 500, 300_000),
    failoverEnabled:
      typeof raw?.failoverEnabled === 'boolean' ? raw.failoverEnabled : base.failoverEnabled,
    maxRetryAttempts: clamp(raw?.maxRetryAttempts, base.maxRetryAttempts, 1, 4),
    routingStrategy: sanitizeStrategy(raw?.routingStrategy, base.routingStrategy),
    circuitBreakerThreshold: clamp(raw?.circuitBreakerThreshold, base.circuitBreakerThreshold, 1, 10),
    circuitCooldownMs: clamp(raw?.circuitCooldownMs, base.circuitCooldownMs, 500, 600_000),
    halfOpenMaxProbes: clamp(raw?.halfOpenMaxProbes, base.halfOpenMaxProbes, 1, 5),
    halfOpenSuccessThreshold: clamp(raw?.halfOpenSuccessThreshold, base.halfOpenSuccessThreshold, 1, 5),
    requestDeadlineMs: clamp(raw?.requestDeadlineMs, base.requestDeadlineMs, 1_000, 300_000),
    retryBaseDelayMs: clamp(raw?.retryBaseDelayMs, base.retryBaseDelayMs, 0, 5_000),
    retryMaxDelayMs: clamp(raw?.retryMaxDelayMs, base.retryMaxDelayMs, 0, 10_000),
    perWorkerMaxConcurrent: clamp(raw?.perWorkerMaxConcurrent, base.perWorkerMaxConcurrent, 0, 100),
  };
}

function parseBoolEnv(val: string | undefined, fallback: boolean): boolean {
  if (!val) return fallback;
  const low = val.trim().toLowerCase();
  if (low === 'false' || low === '0' || low === 'no' || low === 'off') return false;
  if (low === 'true' || low === '1' || low === 'yes' || low === 'on') return true;
  return fallback;
}

export function createGatewayStore(options: GatewayStoreOptions = {}) {
  const env = options.env || process.env;
  const nowFn = options.nowFn || (() => Date.now());
  const allowPrivateWorkers =
    options.allowPrivateWorkers ??
    (env.GATEWAY_ALLOW_PRIVATE_WORKERS === 'true' || env.NODE_ENV === 'test');
  const instanceId = (env.GATEWAY_INSTANCE_ID || 'gateway').trim().slice(0, 32) || 'gateway';

  const rawStateDir = (
    options.stateDir ||
    env.GATEWAY_STATE_DIR ||
    env.DEV_AUTH_STATE_DIR ||
    env.DEV_STATE_DIR ||
    ''
  ).trim();
  const hasPersistentDisk = Boolean(rawStateDir);
  const stateDir = rawStateDir
    ? path.resolve(rawStateDir)
    : path.resolve(process.cwd(), '.omnidrop-dev-state');
  const configFilePath = path.resolve(stateDir, 'gateway-config.json');

  const keyInfo = deriveGatewayKey(env, {
    requireConfigKeyInProduction: options.requireConfigKeyInProduction,
  });
  let settings: GatewaySettings = { ...DEFAULT_GATEWAY_SETTINGS };
  let adminKeyState: PersistedGatewayAdminKeyState = createEmptyAdminKeyState();
  const serversMap = new Map<WorkerId, WorkerNodeConfig>();
  const runtimeMap = new Map<WorkerId, WorkerNodeRuntime>();
  const keyCache = new Map<WorkerId, string>();
  let persistenceWritable = false;
  let lastPersistenceError: string | null = null;
  let roundRobinCursor = 0;
  const normId = (id: string | WorkerId) => normalizeWorkerId(String(id));

  const MAX_SERVER_LOGS = 1000;
  const serverLogs: ServerLogEntry[] = [];

  const MAX_ATTRIBUTION_RECORDS = 500;
  const attributionRecords: DownloadAttributionRecord[] = [];

  let testingMode: TestingModeState = {
    active: false,
    targetWorkerId: null,
    targetWorkerName: null,
    startedAt: null,
    previousStrategy: null,
  };

  function makeDefaultNode(slot: WorkerSlot): WorkerNodeConfig {
    return {
      slot,
      id: slotToWorkerId(slot),
      name: `Worker 0${slot}`,
      url: '',
      encryptedApiKey: '',
      enabled: true,
      priority: slot,
      backendType: 'node_express',
    };
  }

  function syncRuntimeStatusOnConfigChange(cfg: WorkerNodeConfig) {
    const rt = runtimeMap.get(cfg.id) || createInitialRuntime();
    if (!cfg.enabled || !cfg.url) {
      rt.healthStatus = 'disabled';
      rt.circuitState = 'closed';
      rt.circuitOpenUntil = null;
      rt.consecutiveFailures = 0;
      rt.halfOpenInFlight = 0;
    } else if (rt.healthStatus === 'disabled') {
      rt.healthStatus = 'recovering';
      rt.circuitState = 'closed';
      rt.circuitOpenUntil = null;
      rt.consecutiveFailures = 0;
      rt.consecutiveSuccesses = 0;
    }
    runtimeMap.set(cfg.id, rt);
  }

  function persistConfig() {
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      const payload: PersistedGatewayConfig = {
        version: 1,
        updatedAt: nowFn(),
        settings,
        servers: WORKER_SLOTS.map((slot) => serversMap.get(slotToWorkerId(slot)) || makeDefaultNode(slot)),
        adminKey: adminKeyState,
        testingMode: { ...testingMode },
        attributions: attributionRecords.slice(0, 100),
        logs: serverLogs.slice(0, 200),
      };
      const tmpPath = `${configFilePath}.${process.pid}.${nowFn()}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
      fs.renameSync(tmpPath, configFilePath);
      persistenceWritable = true;
      lastPersistenceError = null;
    } catch (err) {
      persistenceWritable = false;
      lastPersistenceError = err instanceof Error ? err.message : 'Failed to persist gateway config';
      console.warn(`[OmniDrop Gateway] Warning: could not persist gateway config (${lastPersistenceError}).`);
    }
  }

  function loadAndBootstrap() {
    for (const slot of WORKER_SLOTS) {
      const def = makeDefaultNode(slot);
      serversMap.set(def.id, def);
      runtimeMap.set(def.id, createInitialRuntime());
    }

    settings = sanitizeGatewaySettings({
      healthCheckIntervalMs: env.GATEWAY_HEALTH_INTERVAL_MS
        ? Number(env.GATEWAY_HEALTH_INTERVAL_MS)
        : undefined,
      connectTimeoutMs: env.GATEWAY_CONNECT_TIMEOUT_MS
        ? Number(env.GATEWAY_CONNECT_TIMEOUT_MS)
        : undefined,
      responseTimeoutMs: env.GATEWAY_RESPONSE_TIMEOUT_MS
        ? Number(env.GATEWAY_RESPONSE_TIMEOUT_MS)
        : undefined,
      failoverEnabled: env.GATEWAY_FAILOVER_ENABLED
        ? parseBoolEnv(env.GATEWAY_FAILOVER_ENABLED, true)
        : undefined,
      maxRetryAttempts: env.GATEWAY_MAX_RETRY_ATTEMPTS
        ? Number(env.GATEWAY_MAX_RETRY_ATTEMPTS)
        : undefined,
      routingStrategy: env.GATEWAY_ROUTING_STRATEGY
        ? sanitizeStrategy(env.GATEWAY_ROUTING_STRATEGY, DEFAULT_GATEWAY_SETTINGS.routingStrategy)
        : undefined,
      circuitBreakerThreshold: env.GATEWAY_CIRCUIT_THRESHOLD
        ? Number(env.GATEWAY_CIRCUIT_THRESHOLD)
        : undefined,
      circuitCooldownMs: env.GATEWAY_CIRCUIT_COOLDOWN_MS
        ? Number(env.GATEWAY_CIRCUIT_COOLDOWN_MS)
        : undefined,
      perWorkerMaxConcurrent: env.GATEWAY_PER_WORKER_MAX_CONCURRENT
        ? Number(env.GATEWAY_PER_WORKER_MAX_CONCURRENT)
        : undefined,
    });

    let loadedFromDisk = false;
    if (fs.existsSync(configFilePath)) {
      try {
        const raw = fs.readFileSync(configFilePath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<PersistedGatewayConfig>;
        if (parsed.settings) {
          settings = sanitizeGatewaySettings(parsed.settings, settings);
        }
        if (parsed.adminKey) {
          adminKeyState = sanitizeAdminKeyState(parsed.adminKey, nowFn());
        }
        if (parsed.testingMode && typeof parsed.testingMode.active === 'boolean') {
          testingMode = {
            active: parsed.testingMode.active,
            targetWorkerId: parsed.testingMode.targetWorkerId ? normId(parsed.testingMode.targetWorkerId) : null,
            targetWorkerName: parsed.testingMode.targetWorkerName || null,
            startedAt: parsed.testingMode.startedAt || null,
            previousStrategy: parsed.testingMode.previousStrategy || null,
          };
        }
        if (Array.isArray(parsed.attributions)) {
          attributionRecords.push(...parsed.attributions.slice(0, 100));
        }
        if (Array.isArray(parsed.logs)) {
          serverLogs.push(...parsed.logs.slice(0, 200));
        }
        if (Array.isArray(parsed.servers)) {
          for (const item of parsed.servers) {
            if (!item || !isValidWorkerId(String(item.id || ''))) continue;
            const slotNum = Number(item.slot) as WorkerSlot;
            if (![1, 2, 3, 4].includes(slotNum)) continue;
            let safeUrl = '';
            try {
              safeUrl = item.url ? normalizeAndValidateWorkerUrl(String(item.url), { allowPrivateWorkers }) : '';
            } catch {
              safeUrl = '';
            }
            const encKey = typeof item.encryptedApiKey === 'string' ? item.encryptedApiKey : '';
            const decryptedKey = decryptGatewaySecret(encKey, keyInfo.key);
            const nodeCfg: WorkerNodeConfig = {
              slot: slotNum,
              id: slotToWorkerId(slotNum),
              name:
                typeof item.name === 'string' && item.name.trim()
                  ? item.name.trim().slice(0, 48)
                  : `Worker 0${slotNum}`,
              url: safeUrl,
              encryptedApiKey: decryptedKey ? encKey : '',
              enabled: typeof item.enabled === 'boolean' ? item.enabled : true,
              priority:
                typeof item.priority === 'number' && Number.isFinite(item.priority)
                  ? Math.min(10, Math.max(1, Math.round(item.priority)))
                  : slotNum,
              maxConcurrentRequests:
                typeof item.maxConcurrentRequests === 'number' &&
                Number.isFinite(item.maxConcurrentRequests) &&
                item.maxConcurrentRequests > 0
                  ? Math.min(100, Math.max(1, Math.round(item.maxConcurrentRequests)))
                  : undefined,
              backendType:
                item.backendType === 'python_fastapi' || item.backendType === 'unknown'
                  ? item.backendType
                  : 'node_express',
            };
            serversMap.set(nodeCfg.id, nodeCfg);
            keyCache.set(nodeCfg.id, decryptedKey);
          }
          loadedFromDisk = true;
        }
      } catch (err) {
        console.warn(
          `[OmniDrop Gateway] Warning: ignored corrupt gateway-config.json (${err instanceof Error ? err.message : 'parse error'}).`
        );
      }
    }

    let envApplied = false;
    for (const slot of WORKER_SLOTS) {
      const id = slotToWorkerId(slot);
      const current = serversMap.get(id) || makeDefaultNode(slot);
      const envUrlRaw = (env[`GATEWAY_SERVER_${slot}_URL`] || '').trim();
      const envKeyRaw = (env[`GATEWAY_SERVER_${slot}_KEY`] || env[`GATEWAY_SERVER_${slot}_API_KEY`] || '').trim();
      const envNameRaw = (env[`GATEWAY_SERVER_${slot}_NAME`] || '').trim();
      const envEnabledRaw = env[`GATEWAY_SERVER_${slot}_ENABLED`];

      if (!current.url && envUrlRaw) {
        try {
          const validUrl = normalizeAndValidateWorkerUrl(envUrlRaw, { allowPrivateWorkers });
          if (validUrl) {
            current.url = validUrl;
            envApplied = true;
          }
        } catch (err) {
          console.warn(
            `[OmniDrop Gateway] Ignored invalid GATEWAY_SERVER_${slot}_URL: ${err instanceof Error ? err.message : 'invalid'}`
          );
        }
      }

      if (!keyCache.get(id) && envKeyRaw) {
        current.encryptedApiKey = encryptGatewaySecret(envKeyRaw, keyInfo.key);
        keyCache.set(id, envKeyRaw);
        envApplied = true;
      }

      if (envNameRaw && (current.name === `Worker ${slot}` || current.name === `Server ${slot}`)) {
        current.name = envNameRaw.slice(0, 48);
        envApplied = true;
      }

      if (!loadedFromDisk && envEnabledRaw !== undefined) {
        current.enabled = parseBoolEnv(envEnabledRaw, true);
        envApplied = true;
      }

      serversMap.set(id, current);
      syncRuntimeStatusOnConfigChange(current);
    }

    if (envApplied || (!loadedFromDisk && hasPersistentDisk)) {
      persistConfig();
    } else {
      persistenceWritable = fs.existsSync(configFilePath);
    }
  }

  loadAndBootstrap();

  function effectiveCircuitState(cfg: WorkerNodeConfig, rt: WorkerNodeRuntime, now: number): CircuitBreakerState {
    if (!cfg.enabled || !cfg.url) return 'closed';
    if (rt.circuitState === 'open' && rt.circuitOpenUntil !== null && now >= rt.circuitOpenUntil) {
      return 'half_open';
    }
    return rt.circuitState;
  }

  function toPublicView(id: WorkerId): WorkerNodePublicView {
    const realId = normId(id);
    const cfg = serversMap.get(realId)!;
    const rt = runtimeMap.get(realId) || createInitialRuntime();
    const plainKey = keyCache.get(realId) || '';
    const now = nowFn();
    const effectiveStatus: WorkerHealthStatus =
      !cfg.enabled || !cfg.url ? 'disabled' : rt.healthStatus;
    const effCircuit = effectiveCircuitState(cfg, rt, now);

    return {
      slot: cfg.slot,
      id: cfg.id,
      name: cfg.name,
      url: cfg.url,
      hasApiKey: Boolean(plainKey),
      apiKeyHint: maskApiKeyHint(plainKey),
      enabled: cfg.enabled,
      priority: cfg.priority,
      maxConcurrentRequests: cfg.maxConcurrentRequests,
      backendType: cfg.backendType || 'node_express',
      healthStatus: effectiveStatus,
      circuitState: effCircuit,
      activeRequests: rt.activeRequests,
      workerActiveDownloads: rt.workerActiveDownloads,
      workerMaxDownloads: rt.workerMaxDownloads,
      workerActiveInfo: rt.workerActiveInfo,
      workerMaxInfo: rt.workerMaxInfo,
      lastSuccessfulHealthCheck: rt.lastSuccessfulHealthCheck,
      lastFailureAt: rt.lastFailureAt,
      lastCheckedAt: rt.lastCheckedAt,
      lastLatencyMs: rt.lastLatencyMs,
      avgResponseTimeMs: rt.avgResponseTimeMs,
      requestCount: rt.requestCount,
      successCount: rt.successCount,
      errorCount: rt.errorCount,
      consecutiveFailures: rt.consecutiveFailures,
      circuitOpenUntil: rt.circuitOpenUntil,
      lastErrorCode: rt.lastErrorCode,
      lastErrorReason: rt.lastErrorReason,
      healthHistory: [...rt.healthHistory],
    };
  }

  function getPublicServers(): WorkerNodePublicView[] {
    return WORKER_SLOTS.map((slot) => toPublicView(slotToWorkerId(slot)));
  }

  function getPublicSettings(): GatewaySettings {
    return { ...settings };
  }

  function getInternalServer(id: WorkerId): WorkerNodeInternal | null {
    const realId = normId(id);
    const cfg = serversMap.get(realId);
    if (!cfg) return null;
    const rt = runtimeMap.get(realId) || createInitialRuntime();
    return {
      ...cfg,
      ...rt,
      apiKey: keyCache.get(realId) || '',
    };
  }

  function getEffectiveConcurrencyLimit(
    node: WorkerNodeInternal,
    isLongDownload: boolean
  ): number {
    if (typeof node.maxConcurrentRequests === 'number' && node.maxConcurrentRequests > 0) {
      return node.maxConcurrentRequests;
    }
    if (settings.perWorkerMaxConcurrent > 0) {
      return settings.perWorkerMaxConcurrent;
    }
    if (isLongDownload && typeof node.workerMaxDownloads === 'number' && node.workerMaxDownloads > 0) {
      return node.workerMaxDownloads;
    }
    if (!isLongDownload && typeof node.workerMaxInfo === 'number' && node.workerMaxInfo > 0) {
      return node.workerMaxInfo;
    }
    return Number.POSITIVE_INFINITY;
  }

  function getNodeCurrentLoad(node: WorkerNodeInternal, isLongDownload: boolean): number {
    const workerReported = isLongDownload
      ? (node.workerActiveDownloads ?? 0)
      : (node.workerActiveInfo ?? 0);
    return Math.max(node.activeRequests, workerReported);
  }

  function scoreNode(
    node: WorkerNodeInternal,
    cursor: number,
    isLongDownload: boolean
  ): number {
    const rrRank = ((node.slot - 1 - (cursor % 4) + 4) % 4);
    const activeLoad = getNodeCurrentLoad(node, isLongDownload);
    const latency = node.avgResponseTimeMs ?? node.lastLatencyMs ?? 120;

    switch (settings.routingStrategy) {
      case 'priority':
        return node.priority * 100_000 + activeLoad * 1_000 + latency;
      case 'round_robin':
        return rrRank * 10_000 + activeLoad * 1_000 + latency;
      case 'least_loaded':
        return activeLoad * 100_000 + latency * 10 + rrRank;
      case 'latency':
        return activeLoad * 10_000 + latency * 50 + rrRank * 5;
      case 'adaptive':
      default: {
        // Balance latency, active concurrency, and fair round-robin rotation
        // Quantize latency into 25ms buckets so equally fast peers rotate fairly instead of pinning to slot 1
        const latencyBucket = Math.floor(latency / 25) * 25;
        const cap = getEffectiveConcurrencyLimit(node, isLongDownload);
        const utilizationPenalty = Number.isFinite(cap) && cap > 0 ? Math.round((activeLoad / cap) * 1_000) : activeLoad * 400;
        return utilizationPenalty * 10 + latencyBucket + rrRank * 40;
      }
    }
  }

  function getInternalRankedCandidates(options?: {
    isLongDownload?: boolean;
    advanceCursor?: boolean;
    isTestTraffic?: boolean;
    forceWorkerId?: WorkerId;
  }): WorkerNodeInternal[] {
    const now = nowFn();
    const isLongDownload = Boolean(options?.isLongDownload);
    const cursor = options?.advanceCursor ? roundRobinCursor++ : roundRobinCursor;

    // Dedicated single-worker testing mode:
    // Route explicitly initiated developer test downloads only to that worker!
    const testTarget = options?.forceWorkerId
      ? normId(options.forceWorkerId)
      : (options?.isTestTraffic && testingMode.active && testingMode.targetWorkerId)
        ? testingMode.targetWorkerId
        : null;

    if (testTarget) {
      const node = getInternalServer(testTarget);
      if (node && node.url) {
        return [node];
      }
    }

    const healthy: WorkerNodeInternal[] = [];
    const recovering: WorkerNodeInternal[] = [];
    const halfOpenOrCooledDown: WorkerNodeInternal[] = [];

    for (const slot of WORKER_SLOTS) {
      const id = slotToWorkerId(slot);

      // Never silently send ordinary public downloads to a test-only worker!
      if (testingMode.active && testingMode.targetWorkerId === id) {
        continue;
      }

      const node = getInternalServer(id);
      if (!node || !node.enabled || !node.url) continue;

      const cap = getEffectiveConcurrencyLimit(node, isLongDownload);
      const currentLoad = getNodeCurrentLoad(node, isLongDownload);
      const isAtCap = Number.isFinite(cap) && currentLoad >= cap;

      if (node.circuitState === 'open') {
        if (node.circuitOpenUntil === null || now >= node.circuitOpenUntil) {
          if (node.halfOpenInFlight < settings.halfOpenMaxProbes && !isAtCap) {
            halfOpenOrCooledDown.push(node);
          }
        }
        continue;
      }

      if (node.circuitState === 'half_open') {
        if (node.halfOpenInFlight < settings.halfOpenMaxProbes && !isAtCap) {
          halfOpenOrCooledDown.push(node);
        }
        continue;
      }

      // If closed circuit & at capacity, skip candidate when other capacity exists (proxy also double-checks atomically)
      if (isAtCap) continue;

      if (node.healthStatus === 'healthy') {
        healthy.push(node);
      } else if (node.healthStatus === 'recovering') {
        recovering.push(node);
      } else if (node.healthStatus === 'unhealthy') {
        if (node.circuitOpenUntil === null || now >= node.circuitOpenUntil) {
          if (node.halfOpenInFlight < settings.halfOpenMaxProbes) {
            halfOpenOrCooledDown.push(node);
          }
        }
      }
    }

    healthy.sort((a, b) => scoreNode(a, cursor, isLongDownload) - scoreNode(b, cursor, isLongDownload));
    recovering.sort((a, b) => scoreNode(a, cursor, isLongDownload) - scoreNode(b, cursor, isLongDownload));
    halfOpenOrCooledDown.sort((a, b) => a.priority - b.priority || (a.lastFailureAt ?? 0) - (b.lastFailureAt ?? 0));

    return [...healthy, ...recovering, ...halfOpenOrCooledDown];
  }

  function tryAcquireWorkerSlot(
    id: WorkerId,
    options?: { isLongDownload?: boolean; isTestTraffic?: boolean }
  ): AcquireWorkerSlotResult {
    const realId = normId(id);
    const cfg = serversMap.get(realId);
    const rt = runtimeMap.get(realId);
    if (!cfg || !rt || !cfg.url) {
      return { acquired: false, isHalfOpenProbe: false, reason: 'NOT_CONFIGURED' };
    }

    const isTestProbe = Boolean(
      options?.isTestTraffic && testingMode.active && testingMode.targetWorkerId === realId
    );
    if (!cfg.enabled && !isTestProbe) {
      return { acquired: false, isHalfOpenProbe: false, reason: 'NOT_CONFIGURED' };
    }

    const now = nowFn();
    const isLongDownload = Boolean(options?.isLongDownload);

    let isHalfOpenProbe = false;

    if (rt.circuitState === 'open') {
      if (rt.circuitOpenUntil !== null && now < rt.circuitOpenUntil) {
        return { acquired: false, isHalfOpenProbe: false, reason: 'CIRCUIT_OPEN' };
      }
      // Cooldown expired -> transition to half_open if probe capacity allows
      if (rt.halfOpenInFlight >= settings.halfOpenMaxProbes) {
        return { acquired: false, isHalfOpenProbe: false, reason: 'HALF_OPEN_PROBE_LIMIT' };
      }
      rt.circuitState = 'half_open';
      rt.healthStatus = 'recovering';
      rt.circuitOpenUntil = null;
      rt.halfOpenInFlight += 1;
      isHalfOpenProbe = true;
    } else if (rt.circuitState === 'half_open') {
      if (rt.halfOpenInFlight >= settings.halfOpenMaxProbes) {
        return { acquired: false, isHalfOpenProbe: false, reason: 'HALF_OPEN_PROBE_LIMIT' };
      }
      rt.halfOpenInFlight += 1;
      isHalfOpenProbe = true;
    }

    const node: WorkerNodeInternal = { ...cfg, ...rt, apiKey: keyCache.get(realId) || '' };
    const cap = getEffectiveConcurrencyLimit(node, isLongDownload);
    const load = getNodeCurrentLoad(node, isLongDownload);
    if (Number.isFinite(cap) && load >= cap) {
      if (isHalfOpenProbe) {
        rt.halfOpenInFlight = Math.max(0, rt.halfOpenInFlight - 1);
      }
      return { acquired: false, isHalfOpenProbe: false, reason: 'WORKER_AT_CAPACITY' };
    }

    rt.activeRequests += 1;
    runtimeMap.set(realId, rt);
    return { acquired: true, isHalfOpenProbe };
  }

  function releaseWorkerSlot(id: WorkerId, isHalfOpenProbe = false) {
    const realId = normId(id);
    const rt = runtimeMap.get(realId);
    if (!rt) return;
    rt.activeRequests = Math.max(0, rt.activeRequests - 1);
    if (isHalfOpenProbe) {
      rt.halfOpenInFlight = Math.max(0, rt.halfOpenInFlight - 1);
    }
    runtimeMap.set(realId, rt);
  }

  function getGatewaySummary(): GatewaySummary {
    const views = getPublicServers();
    const ranked = getInternalRankedCandidates();
    const configured = views.filter((v) => Boolean(v.url));
    const enabled = configured.filter((v) => v.enabled);

    const onlineCount = enabled.filter((v) => v.healthStatus === 'healthy').length;
    const recoveringCount = enabled.filter((v) => v.healthStatus === 'recovering').length;
    const unhealthyCount = enabled.filter((v) => v.healthStatus === 'unhealthy').length;
    const disabledCount = views.filter((v) => !v.enabled || !v.url).length;
    const openCircuitsCount = enabled.filter((v) => v.circuitState === 'open').length;
    const halfOpenCircuitsCount = enabled.filter((v) => v.circuitState === 'half_open').length;
    const activeRequests = views.reduce((s, v) => s + v.activeRequests, 0);

    let overallStatus: GatewaySummary['overallStatus'] = 'unconfigured';
    if (configured.length === 0 || enabled.length === 0) {
      overallStatus = 'unconfigured';
    } else if (onlineCount > 0 && unhealthyCount === 0 && recoveringCount === 0) {
      overallStatus = 'healthy';
    } else if (onlineCount > 0 || recoveringCount > 0) {
      overallStatus = 'degraded';
    } else {
      overallStatus = 'offline';
    }

    const active = ranked[0] || null;
    const totalRequests = views.reduce((s, v) => s + v.requestCount, 0);
    const totalSuccesses = views.reduce((s, v) => s + v.successCount, 0);
    const totalErrors = views.reduce((s, v) => s + v.errorCount, 0);
    const latencies = enabled
      .map((v) => v.avgResponseTimeMs ?? v.lastLatencyMs)
      .filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
    const avgLatencyMs =
      latencies.length > 0
        ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
        : null;

    return {
      instanceId,
      overallStatus,
      strategy: settings.routingStrategy,
      onlineCount,
      recoveringCount,
      unhealthyCount,
      disabledCount,
      configuredCount: configured.length,
      openCircuitsCount,
      halfOpenCircuitsCount,
      activeRequests,
      activeServerId: active ? active.id : null,
      activeServerName: active ? active.name : null,
      totalRequests,
      totalSuccesses,
      totalErrors,
      avgLatencyMs,
      lastUpdatedAt: nowFn(),
      testingMode: { ...testingMode },
    };
  }

  function updateServer(id: WorkerId, input: WorkerNodeUpdateInput): WorkerNodePublicView {
    const realId = normId(id);
    const existing = serversMap.get(realId);
    if (!existing) {
      throw new Error(`Unknown worker slot: ${id}`);
    }

    const next: WorkerNodeConfig = { ...existing };

    if (typeof input.name === 'string') {
      const cleanName = input.name.trim().slice(0, 48);
      if (!cleanName) throw new Error('Worker name cannot be empty');
      next.name = cleanName;
    }

    if (typeof input.url === 'string') {
      const normalized = input.url.trim()
        ? normalizeAndValidateWorkerUrl(input.url, { allowPrivateWorkers })
        : '';
      if (normalized !== next.url) {
        runtimeMap.set(realId, createInitialRuntime());
      }
      next.url = normalized;
    }

    if (input.clearApiKey) {
      next.encryptedApiKey = '';
      keyCache.set(realId, '');
    } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
      const cleanKey = input.apiKey.trim();
      next.encryptedApiKey = encryptGatewaySecret(cleanKey, keyInfo.key);
      keyCache.set(realId, cleanKey);
    }

    if (typeof input.enabled === 'boolean') {
      next.enabled = input.enabled;
    }

    if (typeof input.priority === 'number' && Number.isFinite(input.priority)) {
      next.priority = Math.min(10, Math.max(1, Math.round(input.priority)));
    }

    if (typeof input.maxConcurrentRequests === 'number') {
      next.maxConcurrentRequests =
        Number.isFinite(input.maxConcurrentRequests) && input.maxConcurrentRequests > 0
          ? Math.min(100, Math.max(1, Math.round(input.maxConcurrentRequests)))
          : undefined;
    }

    if (input.backendType) {
      next.backendType = input.backendType;
    }

    serversMap.set(realId, next);
    syncRuntimeStatusOnConfigChange(next);
    appendServerLog({
      serverId: realId,
      serverName: next.name,
      eventType: 'admin_action',
      level: 'info',
      message: `Worker ${next.name} (${realId}) configuration updated.`,
    });
    persistConfig();
    return toPublicView(realId);
  }

  function updateSettings(input: Partial<GatewaySettings>): GatewaySettings {
    settings = sanitizeGatewaySettings(input, settings);
    persistConfig();
    return getPublicSettings();
  }

  function updateEmaLatency(rt: WorkerNodeRuntime, latencyMs: number) {
    const clean = Math.max(1, Math.round(latencyMs));
    rt.lastLatencyMs = clean;
    rt.avgResponseTimeMs =
      rt.avgResponseTimeMs === null
        ? clean
        : Math.round(rt.avgResponseTimeMs * 0.7 + clean * 0.3);
  }

  function appendHealthHistory(rt: WorkerNodeRuntime, entry: HealthHistoryEntry) {
    rt.healthHistory.push(entry);
    if (rt.healthHistory.length > MAX_HEALTH_HISTORY) {
      rt.healthHistory.splice(0, rt.healthHistory.length - MAX_HEALTH_HISTORY);
    }
  }

  function recordHealthProbeResult(
    id: WorkerId,
    result: {
      ok: boolean;
      latencyMs: number;
      statusCode?: number | null;
      errorCode?: string | null;
      errorReason?: string | null;
      capacity?: WorkerCapacityTelemetry | null;
    }
  ): WorkerNodePublicView {
    const realId = normId(id);
    const cfg = serversMap.get(realId);
    const rt = runtimeMap.get(realId) || createInitialRuntime();
    const now = nowFn();

    if (!cfg || !cfg.enabled || !cfg.url) {
      rt.healthStatus = 'disabled';
      rt.circuitState = 'closed';
      runtimeMap.set(realId, rt);
      return toPublicView(realId);
    }

    rt.lastCheckedAt = now;
    if (result.capacity) {
      rt.workerActiveDownloads = result.capacity.activeDownloadJobs;
      rt.workerMaxDownloads = result.capacity.maxConcurrentDownloads;
      rt.workerActiveInfo = result.capacity.activeInfoJobs;
      rt.workerMaxInfo = result.capacity.maxConcurrentInfo;
    }

    appendHealthHistory(rt, {
      timestamp: now,
      ok: result.ok,
      latencyMs: Math.max(0, Math.round(result.latencyMs)),
      statusCode: result.statusCode ?? null,
      errorCode: result.ok ? null : (result.errorCode || 'HEALTH_FAILED'),
    });

    if (result.ok) {
      updateEmaLatency(rt, result.latencyMs);
      rt.lastSuccessfulHealthCheck = now;
      rt.consecutiveFailures = 0;
      rt.consecutiveSuccesses += 1;
      rt.circuitOpenUntil = null;
      rt.lastErrorCode = null;
      rt.lastErrorReason = null;

      if (rt.circuitState === 'open' || rt.circuitState === 'half_open' || rt.healthStatus === 'unhealthy') {
        if (rt.consecutiveSuccesses >= settings.halfOpenSuccessThreshold) {
          rt.circuitState = 'closed';
          rt.healthStatus = 'healthy';
        } else {
          rt.circuitState = 'half_open';
          rt.healthStatus = 'recovering';
        }
      } else {
        rt.circuitState = 'closed';
        rt.healthStatus = 'healthy';
      }
    } else {
      rt.consecutiveSuccesses = 0;
      rt.consecutiveFailures += 1;
      rt.lastFailureAt = now;
      rt.lastLatencyMs = Math.max(0, Math.round(result.latencyMs));
      rt.lastErrorCode = result.errorCode || 'HEALTH_FAILED';
      rt.lastErrorReason = result.errorReason || 'Health check failed';
      rt.healthStatus = 'unhealthy';
      rt.circuitState = 'open';
      rt.circuitOpenUntil = now + settings.circuitCooldownMs;
    }

    runtimeMap.set(id, rt);
    return toPublicView(id);
  }

  function recordProxySuccess(id: WorkerId, latencyMs: number) {
    const cfg = serversMap.get(id);
    const rt = runtimeMap.get(id) || createInitialRuntime();
    const now = nowFn();
    rt.requestCount += 1;
    rt.successCount += 1;
    rt.consecutiveFailures = 0;
    rt.consecutiveSuccesses += 1;
    rt.circuitOpenUntil = null;
    rt.lastErrorCode = null;
    rt.lastErrorReason = null;
    rt.lastSuccessfulHealthCheck = now;
    updateEmaLatency(rt, latencyMs);
    if (cfg && cfg.enabled && cfg.url) {
      if (rt.circuitState === 'half_open' && rt.consecutiveSuccesses < settings.halfOpenSuccessThreshold) {
        rt.healthStatus = 'recovering';
      } else {
        rt.circuitState = 'closed';
        rt.healthStatus = 'healthy';
      }
    }
    runtimeMap.set(id, rt);
  }

  function recordProxyFailure(
    id: WorkerId,
    errorCode: string,
    errorReason: string,
    openCircuitImmediately = false
  ) {
    const realId = normId(id);
    const cfg = serversMap.get(realId);
    const rt = runtimeMap.get(realId) || createInitialRuntime();
    const now = nowFn();
    const currentCircuit = effectiveCircuitState(cfg!, rt, now);

    rt.requestCount += 1;
    rt.errorCount += 1;
    rt.consecutiveSuccesses = 0;
    rt.consecutiveFailures += 1;
    rt.lastFailureAt = now;
    rt.lastErrorCode = errorCode;
    rt.lastErrorReason = errorReason;

    if (cfg && cfg.enabled && cfg.url) {
      if (
        currentCircuit === 'half_open' ||
        currentCircuit === 'open' ||
        openCircuitImmediately ||
        rt.consecutiveFailures >= settings.circuitBreakerThreshold
      ) {
        rt.circuitState = 'open';
        rt.healthStatus = 'unhealthy';
        rt.circuitOpenUntil = now + settings.circuitCooldownMs;
      } else if (rt.healthStatus === 'healthy') {
        rt.healthStatus = 'recovering';
      }
    }
    runtimeMap.set(realId, rt);
  }

  function exportEncryptedSyncBundle(): string {
    const payload = {
      version: 1,
      exportedAt: nowFn(),
      settings,
      adminKey: sanitizeAdminKeyState(adminKeyState, nowFn()),
      servers: WORKER_SLOTS.map((slot) => {
        const id = slotToWorkerId(slot);
        const cfg = serversMap.get(id) || makeDefaultNode(slot);
        return {
          slot: cfg.slot,
          id: cfg.id,
          name: cfg.name,
          url: cfg.url,
          apiKey: keyCache.get(id) || '',
          enabled: cfg.enabled,
          priority: cfg.priority,
          maxConcurrentRequests: cfg.maxConcurrentRequests,
        };
      }),
    };
    return encryptGatewayBundle(payload, keyInfo.key);
  }

  function importEncryptedSyncBundle(bundle: string): {
    servers: WorkerNodePublicView[];
    settings: GatewaySettings;
  } {
    const parsed = decryptGatewayBundle<{
      version?: number;
      settings?: Partial<GatewaySettings>;
      adminKey?: PersistedGatewayAdminKeyState;
      servers?: Array<{
        slot?: number;
        id?: string;
        name?: string;
        url?: string;
        apiKey?: string;
        enabled?: boolean;
        priority?: number;
        maxConcurrentRequests?: number;
      }>;
    }>(bundle, keyInfo.key);

    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.servers)) {
      throw new Error('Invalid or mismatched encrypted gateway config bundle (check GATEWAY_CONFIG_KEY parity).');
    }

    if (parsed.settings) {
      settings = sanitizeGatewaySettings(parsed.settings, settings);
    }

    if (parsed.adminKey) {
      adminKeyState = sanitizeAdminKeyState(parsed.adminKey, nowFn());
    }

    for (const item of parsed.servers) {
      if (!item || !isValidWorkerId(String(item.id || ''))) continue;
      const id = item.id as WorkerId;
      const existing = serversMap.get(id);
      if (!existing) continue;

      const cleanUrl = item.url ? normalizeAndValidateWorkerUrl(String(item.url), { allowPrivateWorkers }) : '';
      if (cleanUrl !== existing.url) {
        runtimeMap.set(id, createInitialRuntime());
      }
      const cleanKey = typeof item.apiKey === 'string' ? item.apiKey.trim() : '';
      const updatedCfg: WorkerNodeConfig = {
        slot: existing.slot,
        id,
        name:
          typeof item.name === 'string' && item.name.trim()
            ? item.name.trim().slice(0, 48)
            : existing.name,
        url: cleanUrl,
        encryptedApiKey: cleanKey ? encryptGatewaySecret(cleanKey, keyInfo.key) : '',
        enabled: typeof item.enabled === 'boolean' ? item.enabled : existing.enabled,
        priority:
          typeof item.priority === 'number' && Number.isFinite(item.priority)
            ? Math.min(10, Math.max(1, Math.round(item.priority)))
            : existing.priority,
        maxConcurrentRequests:
          typeof item.maxConcurrentRequests === 'number' &&
          Number.isFinite(item.maxConcurrentRequests) &&
          item.maxConcurrentRequests > 0
            ? Math.min(100, Math.max(1, Math.round(item.maxConcurrentRequests)))
            : undefined,
      };
      serversMap.set(id, updatedCfg);
      keyCache.set(id, cleanKey);
      syncRuntimeStatusOnConfigChange(updatedCfg);
    }

    persistConfig();
    return {
      servers: getPublicServers(),
      settings: getPublicSettings(),
    };
  }

  function getEnvAdminKey(): string {
    return (env.GATEWAY_ADMIN_KEY || '').trim();
  }

  function isAdminKeyConfigured(): boolean {
    return isAdminKeyConfiguredInState({
      state: adminKeyState,
      envAdminKey: getEnvAdminKey(),
      now: nowFn(),
    });
  }

  function verifyAdminKey(provided: string): GatewayAdminKeyVerifyResult {
    return verifyAdminKeyAgainstState({
      provided,
      envAdminKey: getEnvAdminKey(),
      state: adminKeyState,
      now: nowFn(),
    });
  }

  function getAdminKeyStatus(authMethodUsed?: AdminKeyAuthMethod): GatewayAdminKeyPublicStatus {
    return computeGatewayAdminKeyStatus({
      state: adminKeyState,
      envAdminKey: getEnvAdminKey(),
      now: nowFn(),
      authMethodUsed,
    });
  }

  function bootstrapAdminKey() {
    const res = bootstrapAdminKeyInState({
      state: adminKeyState,
      envAdminKey: getEnvAdminKey(),
      now: nowFn(),
    });
    adminKeyState = res.nextState;
    persistConfig();
    return {
      plaintextKey: res.plaintextKey,
      keyId: res.keyId,
      createdAt: res.createdAt,
      status: getAdminKeyStatus('primary_verifier'),
    };
  }

  function rotateAdminKey(graceWindowMs?: number) {
    const res = rotateAdminKeyInState({
      state: adminKeyState,
      envAdminKey: getEnvAdminKey(),
      now: nowFn(),
      graceWindowMs,
    });
    adminKeyState = res.nextState;
    persistConfig();
    return {
      plaintextKey: res.plaintextKey,
      keyId: res.keyId,
      createdAt: res.createdAt,
      rotatedAt: res.rotatedAt,
      previousKeyGraceUntil: res.previousKeyGraceUntil,
      status: getAdminKeyStatus('primary_verifier'),
    };
  }

  function revokePreviousAdminKey(authMethodUsed?: AdminKeyAuthMethod) {
    adminKeyState = revokePreviousAdminKeyInState({
      state: adminKeyState,
      envAdminKey: getEnvAdminKey(),
      authMethodUsed,
    });
    persistConfig();
    return getAdminKeyStatus(authMethodUsed);
  }

  function appendServerLog(
    entry: Omit<ServerLogEntry, 'id' | 'timestamp'> & { timestamp?: number; id?: string }
  ): ServerLogEntry {
    const cleanLog: ServerLogEntry = {
      id: entry.id || `log_${nowFn().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      timestamp: entry.timestamp || nowFn(),
      serverId: entry.serverId,
      serverName: entry.serverName,
      eventType: entry.eventType,
      level: entry.level,
      message: entry.message.slice(0, 300),
      requestId: entry.requestId,
      mediaTitle: entry.mediaTitle,
      mediaType: entry.mediaType,
      durationMs: entry.durationMs,
      statusCode: entry.statusCode,
      errorCode: entry.errorCode,
      details: entry.details,
    };
    serverLogs.unshift(cleanLog);
    if (serverLogs.length > MAX_SERVER_LOGS) {
      serverLogs.length = MAX_SERVER_LOGS;
    }
    return cleanLog;
  }

  function getServerLogs(query: {
    serverId?: string;
    eventType?: string;
    level?: string;
    search?: string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const serverFilter = (query.serverId || '').trim();
    const eventFilter = (query.eventType || '').trim();
    const levelFilter = (query.level || '').trim();
    const searchFilter = (query.search || '').trim().toLowerCase();

    let filtered = serverLogs;

    if (serverFilter && serverFilter !== 'all') {
      const norm = normId(serverFilter);
      filtered = filtered.filter((l) => l.serverId === serverFilter || l.serverId === norm);
    }
    if (eventFilter && eventFilter !== 'all') {
      filtered = filtered.filter((l) => l.eventType === eventFilter);
    }
    if (levelFilter && levelFilter !== 'all') {
      filtered = filtered.filter((l) => l.level === levelFilter);
    }
    if (searchFilter) {
      filtered = filtered.filter(
        (l) =>
          l.message.toLowerCase().includes(searchFilter) ||
          (l.requestId && l.requestId.toLowerCase().includes(searchFilter)) ||
          (l.mediaTitle && l.mediaTitle.toLowerCase().includes(searchFilter)) ||
          (l.serverName && l.serverName.toLowerCase().includes(searchFilter)) ||
          (l.errorCode && l.errorCode.toLowerCase().includes(searchFilter))
      );
    }

    const total = filtered.length;
    const startIndex = (page - 1) * limit;
    const logs = filtered.slice(startIndex, startIndex + limit);

    return {
      logs,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
    };
  }

  function appendAttribution(record: DownloadAttributionRecord) {
    attributionRecords.unshift(record);
    if (attributionRecords.length > MAX_ATTRIBUTION_RECORDS) {
      attributionRecords.length = MAX_ATTRIBUTION_RECORDS;
    }
    appendServerLog({
      serverId: record.workerId,
      serverName: record.workerName,
      eventType: record.status === 'success' ? 'download_completed' : 'download_failed',
      level: record.status === 'success' ? 'info' : 'error',
      message:
        record.status === 'success'
          ? `Download completed in ${record.durationMs}ms: ${record.mediaTitle}`
          : `Download failed: ${record.errorMessage || record.errorCode || 'Unknown error'}`,
      requestId: record.requestId,
      mediaTitle: record.mediaTitle,
      mediaType: record.mediaType,
      durationMs: record.durationMs,
      statusCode: record.statusCode,
      errorCode: record.errorCode,
    });
    persistConfig();
  }

  function getAttributionRecords(query: {
    workerId?: string;
    gatewayId?: string;
    mediaType?: string;
    status?: string;
    search?: string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const workerFilter = (query.workerId || '').trim();
    const gatewayFilter = (query.gatewayId || '').trim();
    const mediaTypeFilter = (query.mediaType || '').trim();
    const statusFilter = (query.status || '').trim();
    const searchFilter = (query.search || '').trim().toLowerCase();

    let filtered = attributionRecords;

    if (workerFilter && workerFilter !== 'all') {
      const norm = normId(workerFilter);
      filtered = filtered.filter((r) => r.workerId === workerFilter || r.workerId === norm);
    }
    if (gatewayFilter && gatewayFilter !== 'all') {
      filtered = filtered.filter((r) => r.gatewayId === gatewayFilter);
    }
    if (mediaTypeFilter && mediaTypeFilter !== 'all') {
      filtered = filtered.filter((r) => r.mediaType === mediaTypeFilter);
    }
    if (statusFilter && statusFilter !== 'all') {
      filtered = filtered.filter((r) => r.status === statusFilter);
    }
    if (searchFilter) {
      filtered = filtered.filter(
        (r) =>
          r.mediaTitle.toLowerCase().includes(searchFilter) ||
          r.requestId.toLowerCase().includes(searchFilter) ||
          r.workerName.toLowerCase().includes(searchFilter) ||
          (r.errorMessage && r.errorMessage.toLowerCase().includes(searchFilter))
      );
    }

    const total = filtered.length;
    const startIndex = (page - 1) * limit;
    const records = filtered.slice(startIndex, startIndex + limit);

    return {
      records,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
    };
  }

  function setTestingMode(active: boolean, targetWorkerId?: WorkerId | null): TestingModeState {
    if (active) {
      if (!targetWorkerId || !isValidWorkerId(targetWorkerId)) {
        throw new Error('A valid worker ID is required to start single-worker testing mode.');
      }
      const realId = normId(targetWorkerId);
      const targetNode = serversMap.get(realId);
      if (!targetNode || !targetNode.url) {
        throw new Error(`Worker ${targetWorkerId} is not configured with a server URL.`);
      }
      testingMode = {
        active: true,
        targetWorkerId: realId,
        targetWorkerName: targetNode.name,
        startedAt: nowFn(),
        previousStrategy: settings.routingStrategy,
      };
      appendServerLog({
        serverId: instanceId,
        serverName: `Gateway (${instanceId})`,
        eventType: 'admin_action',
        level: 'warn',
        message: `Single-worker testing mode activated for ${targetNode.name} (${realId}). Normal worker selection paused for test traffic.`,
      });
    } else {
      const prevTarget = testingMode.targetWorkerName || testingMode.targetWorkerId;
      testingMode = {
        active: false,
        targetWorkerId: null,
        targetWorkerName: null,
        startedAt: null,
        previousStrategy: null,
      };
      appendServerLog({
        serverId: instanceId,
        serverName: `Gateway (${instanceId})`,
        eventType: 'admin_action',
        level: 'info',
        message: `Single-worker testing mode exited (previously targeting ${prevTarget || 'none'}). Normal routing restored.`,
      });
    }
    persistConfig();
    return { ...testingMode };
  }

  function getTestingMode(): TestingModeState {
    return { ...testingMode };
  }

  function bulkSetWorkersEnabled(enabled: boolean): WorkerNodePublicView[] {
    for (const slot of WORKER_SLOTS) {
      const id = slotToWorkerId(slot);
      const cfg = serversMap.get(id);
      if (cfg) {
        cfg.enabled = enabled;
        serversMap.set(id, cfg);
        syncRuntimeStatusOnConfigChange(cfg);
      }
    }
    appendServerLog({
      serverId: instanceId,
      serverName: `Gateway (${instanceId})`,
      eventType: 'admin_action',
      level: enabled ? 'info' : 'warn',
      message: enabled
        ? 'All workers enabled by administrator.'
        : 'All workers disabled by administrator.',
    });
    persistConfig();
    return getPublicServers();
  }

  return {
    getPublicServers,
    getPublicServer: (id: WorkerId) => toPublicView(id),
    getPublicSettings,
    getInternalServer,
    getInternalRankedCandidates,
    tryAcquireWorkerSlot,
    releaseWorkerSlot,
    getGatewaySummary,
    updateServer,
    updateSettings,
    recordHealthProbeResult,
    recordProxySuccess,
    recordProxyFailure,
    exportEncryptedSyncBundle,
    importEncryptedSyncBundle,
    isAdminKeyConfigured,
    verifyAdminKey,
    getAdminKeyStatus,
    bootstrapAdminKey,
    rotateAdminKey,
    revokePreviousAdminKey,
    appendServerLog,
    getServerLogs,
    appendAttribution,
    getAttributionRecords,
    setTestingMode,
    getTestingMode,
    bulkSetWorkersEnabled,
    nowFn,
    meta: {
      instanceId,
      hasPersistentDisk,
      persistenceWritable,
      lastPersistenceError,
      keySource: keyInfo.source,
    },
  };
}

export type GatewayStore = ReturnType<typeof createGatewayStore>;
