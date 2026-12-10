import fs from 'node:fs';
import path from 'node:path';
import {
  decryptGatewaySecret,
  deriveGatewayKey,
  encryptGatewaySecret,
  maskApiKeyHint,
  normalizeAndValidateWorkerUrl,
} from './crypto';
import {
  GatewaySettings,
  GatewaySummary,
  isValidWorkerId,
  PersistedGatewayConfig,
  slotToWorkerId,
  WORKER_SLOTS,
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
  routingStrategy: 'latency',
  circuitBreakerThreshold: 3,
  circuitCooldownMs: 30_000,
};

export interface GatewayStoreOptions {
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  nowFn?: () => number;
  allowPrivateWorkers?: boolean;
}

function createInitialRuntime(): WorkerNodeRuntime {
  return {
    healthStatus: 'disabled',
    lastSuccessfulHealthCheck: null,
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
  };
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
    healthCheckIntervalMs: clamp(raw?.healthCheckIntervalMs, base.healthCheckIntervalMs, 5_000, 300_000),
    connectTimeoutMs: clamp(raw?.connectTimeoutMs, base.connectTimeoutMs, 1_000, 60_000),
    responseTimeoutMs: clamp(raw?.responseTimeoutMs, base.responseTimeoutMs, 3_000, 300_000),
    failoverEnabled:
      typeof raw?.failoverEnabled === 'boolean' ? raw.failoverEnabled : base.failoverEnabled,
    maxRetryAttempts: clamp(raw?.maxRetryAttempts, base.maxRetryAttempts, 1, 4),
    routingStrategy:
      raw?.routingStrategy === 'priority' || raw?.routingStrategy === 'latency'
        ? raw.routingStrategy
        : base.routingStrategy,
    circuitBreakerThreshold: clamp(raw?.circuitBreakerThreshold, base.circuitBreakerThreshold, 1, 10),
    circuitCooldownMs: clamp(raw?.circuitCooldownMs, base.circuitCooldownMs, 5_000, 600_000),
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

  const keyInfo = deriveGatewayKey(env);
  let settings: GatewaySettings = { ...DEFAULT_GATEWAY_SETTINGS };
  const serversMap = new Map<WorkerId, WorkerNodeConfig>();
  const runtimeMap = new Map<WorkerId, WorkerNodeRuntime>();
  const keyCache = new Map<WorkerId, string>();
  let persistenceWritable = false;
  let lastPersistenceError: string | null = null;

  function makeDefaultNode(slot: WorkerSlot): WorkerNodeConfig {
    return {
      slot,
      id: slotToWorkerId(slot),
      name: `Server ${slot}`,
      url: '',
      encryptedApiKey: '',
      enabled: true,
      priority: slot,
    };
  }

  function syncRuntimeStatusOnConfigChange(cfg: WorkerNodeConfig) {
    const rt = runtimeMap.get(cfg.id) || createInitialRuntime();
    if (!cfg.enabled || !cfg.url) {
      rt.healthStatus = 'disabled';
      rt.circuitOpenUntil = null;
      rt.consecutiveFailures = 0;
    } else if (rt.healthStatus === 'disabled') {
      rt.healthStatus = 'recovering';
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
    // Initialize default 4 slots first
    for (const slot of WORKER_SLOTS) {
      const def = makeDefaultNode(slot);
      serversMap.set(def.id, def);
      runtimeMap.set(def.id, createInitialRuntime());
    }

    // Apply env overrides to base settings if provided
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
      routingStrategy:
        env.GATEWAY_ROUTING_STRATEGY === 'priority' || env.GATEWAY_ROUTING_STRATEGY === 'latency'
          ? env.GATEWAY_ROUTING_STRATEGY
          : undefined,
    });

    // Load persisted config from disk if it exists
    let loadedFromDisk = false;
    if (fs.existsSync(configFilePath)) {
      try {
        const raw = fs.readFileSync(configFilePath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<PersistedGatewayConfig>;
        if (parsed.settings) {
          settings = sanitizeGatewaySettings(parsed.settings, settings);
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
                  : `Server ${slotNum}`,
              url: safeUrl,
              encryptedApiKey: decryptedKey ? encKey : '',
              enabled: typeof item.enabled === 'boolean' ? item.enabled : true,
              priority:
                typeof item.priority === 'number' && Number.isFinite(item.priority)
                  ? Math.min(10, Math.max(1, Math.round(item.priority)))
                  : slotNum,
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

    // Bootstrap missing slots or explicit env URLs from environment variables (without inventing any URLs)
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
          console.warn(`[OmniDrop Gateway] Ignored invalid GATEWAY_SERVER_${slot}_URL: ${err instanceof Error ? err.message : 'invalid'}`);
        }
      }

      if (!keyCache.get(id) && envKeyRaw) {
        current.encryptedApiKey = encryptGatewaySecret(envKeyRaw, keyInfo.key);
        keyCache.set(id, envKeyRaw);
        envApplied = true;
      }

      if (envNameRaw && current.name === `Server ${slot}`) {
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

  function toPublicView(id: WorkerId): WorkerNodePublicView {
    const cfg = serversMap.get(id)!;
    const rt = runtimeMap.get(id) || createInitialRuntime();
    const plainKey = keyCache.get(id) || '';
    const effectiveStatus: WorkerHealthStatus =
      !cfg.enabled || !cfg.url ? 'disabled' : rt.healthStatus;
    return {
      slot: cfg.slot,
      id: cfg.id,
      name: cfg.name,
      url: cfg.url,
      hasApiKey: Boolean(plainKey),
      apiKeyHint: maskApiKeyHint(plainKey),
      enabled: cfg.enabled,
      priority: cfg.priority,
      healthStatus: effectiveStatus,
      lastSuccessfulHealthCheck: rt.lastSuccessfulHealthCheck,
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
    };
  }

  function getPublicServers(): WorkerNodePublicView[] {
    return WORKER_SLOTS.map((slot) => toPublicView(slotToWorkerId(slot)));
  }

  function getPublicSettings(): GatewaySettings {
    return { ...settings };
  }

  function getInternalServer(id: WorkerId): WorkerNodeInternal | null {
    const cfg = serversMap.get(id);
    if (!cfg) return null;
    const rt = runtimeMap.get(id) || createInitialRuntime();
    return {
      ...cfg,
      ...rt,
      apiKey: keyCache.get(id) || '',
    };
  }

  function scoreNode(node: WorkerNodeInternal): number {
    if (settings.routingStrategy === 'priority') {
      return node.priority * 10_000 + (node.avgResponseTimeMs ?? node.lastLatencyMs ?? 1_000);
    }
    const latency = node.avgResponseTimeMs ?? node.lastLatencyMs ?? 500;
    return latency * 100 + node.priority;
  }

  function getInternalRankedCandidates(): WorkerNodeInternal[] {
    const now = nowFn();
    const healthy: WorkerNodeInternal[] = [];
    const recovering: WorkerNodeInternal[] = [];
    const cooledDown: WorkerNodeInternal[] = [];

    for (const slot of WORKER_SLOTS) {
      const node = getInternalServer(slotToWorkerId(slot));
      if (!node || !node.enabled || !node.url) continue;

      if (node.healthStatus === 'healthy') {
        healthy.push(node);
      } else if (node.healthStatus === 'recovering') {
        recovering.push(node);
      } else if (node.healthStatus === 'unhealthy') {
        if (node.circuitOpenUntil === null || now >= node.circuitOpenUntil) {
          // Half-open recovery probe candidate
          cooledDown.push(node);
        }
      }
    }

    healthy.sort((a, b) => scoreNode(a) - scoreNode(b));
    recovering.sort((a, b) => scoreNode(a) - scoreNode(b));
    cooledDown.sort((a, b) => a.priority - b.priority);

    return [...healthy, ...recovering, ...cooledDown];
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
      overallStatus,
      onlineCount,
      recoveringCount,
      unhealthyCount,
      disabledCount,
      configuredCount: configured.length,
      activeServerId: active ? active.id : null,
      activeServerName: active ? active.name : null,
      totalRequests,
      totalSuccesses,
      totalErrors,
      avgLatencyMs,
      lastUpdatedAt: nowFn(),
    };
  }

  function updateServer(id: WorkerId, input: WorkerNodeUpdateInput): WorkerNodePublicView {
    const existing = serversMap.get(id);
    if (!existing) {
      throw new Error(`Unknown worker slot: ${id}`);
    }

    const next: WorkerNodeConfig = { ...existing };

    if (typeof input.name === 'string') {
      const cleanName = input.name.trim().slice(0, 48);
      if (!cleanName) throw new Error('Server name cannot be empty');
      next.name = cleanName;
    }

    if (typeof input.url === 'string') {
      const normalized = input.url.trim()
        ? normalizeAndValidateWorkerUrl(input.url, { allowPrivateWorkers })
        : '';
      if (normalized !== next.url) {
        const rt = createInitialRuntime();
        runtimeMap.set(id, rt);
      }
      next.url = normalized;
    }

    if (input.clearApiKey) {
      next.encryptedApiKey = '';
      keyCache.set(id, '');
    } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
      const cleanKey = input.apiKey.trim();
      next.encryptedApiKey = encryptGatewaySecret(cleanKey, keyInfo.key);
      keyCache.set(id, cleanKey);
    }

    if (typeof input.enabled === 'boolean') {
      next.enabled = input.enabled;
    }

    if (typeof input.priority === 'number' && Number.isFinite(input.priority)) {
      next.priority = Math.min(10, Math.max(1, Math.round(input.priority)));
    }

    serversMap.set(id, next);
    syncRuntimeStatusOnConfigChange(next);
    persistConfig();
    return toPublicView(id);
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

  function recordHealthProbeResult(
    id: WorkerId,
    result: { ok: boolean; latencyMs: number; errorCode?: string | null; errorReason?: string | null }
  ): WorkerNodePublicView {
    const cfg = serversMap.get(id);
    const rt = runtimeMap.get(id) || createInitialRuntime();
    const now = nowFn();

    if (!cfg || !cfg.enabled || !cfg.url) {
      rt.healthStatus = 'disabled';
      runtimeMap.set(id, rt);
      return toPublicView(id);
    }

    rt.lastCheckedAt = now;
    if (result.ok) {
      updateEmaLatency(rt, result.latencyMs);
      rt.lastSuccessfulHealthCheck = now;
      rt.consecutiveFailures = 0;
      rt.consecutiveSuccesses += 1;
      rt.circuitOpenUntil = null;
      rt.lastErrorCode = null;
      rt.lastErrorReason = null;
      if (rt.healthStatus === 'unhealthy') {
        // Transitions through recovering -> healthy on subsequent passing checks or successful requests
        rt.healthStatus = rt.consecutiveSuccesses >= 2 ? 'healthy' : 'recovering';
      } else {
        rt.healthStatus = 'healthy';
      }
    } else {
      rt.consecutiveSuccesses = 0;
      rt.consecutiveFailures += 1;
      rt.lastLatencyMs = Math.max(0, Math.round(result.latencyMs));
      rt.lastErrorCode = result.errorCode || 'HEALTH_FAILED';
      rt.lastErrorReason = result.errorReason || 'Health check failed';
      rt.healthStatus = 'unhealthy';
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
      rt.healthStatus = 'healthy';
    }
    runtimeMap.set(id, rt);
  }

  function recordProxyFailure(
    id: WorkerId,
    errorCode: string,
    errorReason: string,
    openCircuitImmediately = false
  ) {
    const cfg = serversMap.get(id);
    const rt = runtimeMap.get(id) || createInitialRuntime();
    const now = nowFn();
    rt.requestCount += 1;
    rt.errorCount += 1;
    rt.consecutiveSuccesses = 0;
    rt.consecutiveFailures += 1;
    rt.lastErrorCode = errorCode;
    rt.lastErrorReason = errorReason;

    if (cfg && cfg.enabled && cfg.url) {
      if (openCircuitImmediately || rt.consecutiveFailures >= settings.circuitBreakerThreshold) {
        rt.healthStatus = 'unhealthy';
        rt.circuitOpenUntil = now + settings.circuitCooldownMs;
      } else if (rt.healthStatus === 'healthy') {
        rt.healthStatus = 'recovering';
      }
    }
    runtimeMap.set(id, rt);
  }

  return {
    getPublicServers,
    getPublicServer: (id: WorkerId) => toPublicView(id),
    getPublicSettings,
    getInternalServer,
    getInternalRankedCandidates,
    getGatewaySummary,
    updateServer,
    updateSettings,
    recordHealthProbeResult,
    recordProxySuccess,
    recordProxyFailure,
    meta: {
      hasPersistentDisk,
      persistenceWritable,
      lastPersistenceError,
      keySource: keyInfo.source,
    },
  };
}

export type GatewayStore = ReturnType<typeof createGatewayStore>;
