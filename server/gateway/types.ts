export type WorkerSlot = 1 | 2 | 3 | 4;
export type WorkerId = 'server-1' | 'server-2' | 'server-3' | 'server-4';
export type WorkerHealthStatus = 'healthy' | 'unhealthy' | 'recovering' | 'disabled';
export type GatewayRoutingStrategy = 'latency' | 'priority';

export const WORKER_SLOTS: readonly WorkerSlot[] = [1, 2, 3, 4] as const;

export function slotToWorkerId(slot: WorkerSlot): WorkerId {
  return `server-${slot}` as WorkerId;
}

export function isValidWorkerId(id: string): id is WorkerId {
  return id === 'server-1' || id === 'server-2' || id === 'server-3' || id === 'server-4';
}

export interface GatewaySettings {
  healthCheckIntervalMs: number;
  connectTimeoutMs: number;
  responseTimeoutMs: number;
  failoverEnabled: boolean;
  maxRetryAttempts: number;
  routingStrategy: GatewayRoutingStrategy;
  circuitBreakerThreshold: number;
  circuitCooldownMs: number;
}

export interface WorkerNodeConfig {
  slot: WorkerSlot;
  id: WorkerId;
  name: string;
  url: string;
  encryptedApiKey: string;
  enabled: boolean;
  priority: number;
}

export interface WorkerNodeRuntime {
  healthStatus: WorkerHealthStatus;
  lastSuccessfulHealthCheck: number | null;
  lastCheckedAt: number | null;
  lastLatencyMs: number | null;
  avgResponseTimeMs: number | null;
  requestCount: number;
  successCount: number;
  errorCount: number;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  circuitOpenUntil: number | null;
  lastErrorCode: string | null;
  lastErrorReason: string | null;
}

export interface WorkerNodeInternal extends WorkerNodeConfig, WorkerNodeRuntime {
  apiKey: string;
}

export interface WorkerNodePublicView {
  slot: WorkerSlot;
  id: WorkerId;
  name: string;
  url: string;
  hasApiKey: boolean;
  apiKeyHint: string;
  enabled: boolean;
  priority: number;
  healthStatus: WorkerHealthStatus;
  lastSuccessfulHealthCheck: number | null;
  lastCheckedAt: number | null;
  lastLatencyMs: number | null;
  avgResponseTimeMs: number | null;
  requestCount: number;
  successCount: number;
  errorCount: number;
  consecutiveFailures: number;
  circuitOpenUntil: number | null;
  lastErrorCode: string | null;
  lastErrorReason: string | null;
}

export interface WorkerNodeUpdateInput {
  name?: string;
  url?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  enabled?: boolean;
  priority?: number;
}

export interface GatewaySummary {
  overallStatus: 'healthy' | 'degraded' | 'offline' | 'unconfigured';
  onlineCount: number;
  recoveringCount: number;
  unhealthyCount: number;
  disabledCount: number;
  configuredCount: number;
  activeServerId: WorkerId | null;
  activeServerName: string | null;
  totalRequests: number;
  totalSuccesses: number;
  totalErrors: number;
  avgLatencyMs: number | null;
  lastUpdatedAt: number;
}

export interface PersistedGatewayConfig {
  version: 1;
  updatedAt: number;
  settings: GatewaySettings;
  servers: WorkerNodeConfig[];
}
