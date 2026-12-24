import type { PersistedGatewayAdminKeyState } from './adminKey';

export type WorkerSlot = 1 | 2 | 3 | 4;
export type WorkerId =
  | 'worker-01'
  | 'worker-02'
  | 'worker-03'
  | 'worker-04'
  | 'server-1'
  | 'server-2'
  | 'server-3'
  | 'server-4';
export type WorkerHealthStatus = 'healthy' | 'unhealthy' | 'recovering' | 'disabled';
export type CircuitBreakerState = 'closed' | 'open' | 'half_open';
export type GatewayRoutingStrategy =
  | 'adaptive'
  | 'latency'
  | 'least_loaded'
  | 'round_robin'
  | 'priority';

export const WORKER_SLOTS: readonly WorkerSlot[] = [1, 2, 3, 4] as const;
export const MAX_HEALTH_HISTORY = 20;

export function slotToWorkerId(slot: WorkerSlot): WorkerId {
  return `worker-0${slot}` as WorkerId;
}

export function normalizeWorkerId(id: string): WorkerId {
  if (id === 'server-1') return 'worker-01';
  if (id === 'server-2') return 'worker-02';
  if (id === 'server-3') return 'worker-03';
  if (id === 'server-4') return 'worker-04';
  return id as WorkerId;
}

export function isValidWorkerId(id: string): id is WorkerId {
  return (
    id === 'worker-01' ||
    id === 'worker-02' ||
    id === 'worker-03' ||
    id === 'worker-04' ||
    id === 'server-1' ||
    id === 'server-2' ||
    id === 'server-3' ||
    id === 'server-4'
  );
}

export interface HealthHistoryEntry {
  timestamp: number;
  ok: boolean;
  latencyMs: number;
  statusCode?: number | null;
  errorCode?: string | null;
}

export interface WorkerCapacityTelemetry {
  activeInfoJobs: number | null;
  maxConcurrentInfo: number | null;
  activeDownloadJobs: number | null;
  maxConcurrentDownloads: number | null;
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
  halfOpenMaxProbes: number;
  halfOpenSuccessThreshold: number;
  requestDeadlineMs: number;
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;
  perWorkerMaxConcurrent: number;
}

export type BackendType = 'node_express' | 'python_fastapi' | 'unknown';

export interface WorkerNodeConfig {
  slot: WorkerSlot;
  id: WorkerId;
  name: string;
  url: string;
  encryptedApiKey: string;
  enabled: boolean;
  priority: number;
  maxConcurrentRequests?: number;
  backendType?: BackendType;
}

export interface WorkerNodeRuntime {
  healthStatus: WorkerHealthStatus;
  circuitState: CircuitBreakerState;
  activeRequests: number;
  halfOpenInFlight: number;
  workerActiveDownloads: number | null;
  workerMaxDownloads: number | null;
  workerActiveInfo: number | null;
  workerMaxInfo: number | null;
  lastSuccessfulHealthCheck: number | null;
  lastFailureAt: number | null;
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
  healthHistory: HealthHistoryEntry[];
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
  maxConcurrentRequests?: number;
  backendType?: BackendType;
  healthStatus: WorkerHealthStatus;
  circuitState: CircuitBreakerState;
  activeRequests: number;
  workerActiveDownloads: number | null;
  workerMaxDownloads: number | null;
  workerActiveInfo: number | null;
  workerMaxInfo: number | null;
  lastSuccessfulHealthCheck: number | null;
  lastFailureAt: number | null;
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
  healthHistory: HealthHistoryEntry[];
}

export interface WorkerNodeUpdateInput {
  name?: string;
  url?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  enabled?: boolean;
  priority?: number;
  maxConcurrentRequests?: number;
  backendType?: BackendType;
}

export type ServerLogEventType =
  | 'health_check'
  | 'download_started'
  | 'download_completed'
  | 'download_failed'
  | 'info_request'
  | 'routing_event'
  | 'circuit_breaker'
  | 'admin_action';

export type ServerLogLevel = 'info' | 'warn' | 'error';

export interface ServerLogEntry {
  id: string;
  timestamp: number;
  serverId: string; // e.g. 'worker-01', 'gateway-a'
  serverName: string;
  eventType: ServerLogEventType;
  level: ServerLogLevel;
  message: string;
  requestId?: string;
  mediaTitle?: string;
  mediaType?: 'video' | 'audio';
  durationMs?: number;
  statusCode?: number;
  errorCode?: string;
  details?: Record<string, unknown>;
}

export interface DownloadAttributionRecord {
  requestId: string;
  timestamp: number;
  durationMs: number;
  mediaTitle: string;
  mediaType: 'video' | 'audio';
  quality: string;
  platform: string;
  gatewayId: string;
  gatewayName: string;
  workerId: WorkerId;
  workerName: string;
  status: 'success' | 'failed' | 'in_progress';
  statusCode?: number;
  errorCode?: string;
  errorMessage?: string;
  bytesTransferred?: number;
}

export interface TestingModeState {
  active: boolean;
  targetWorkerId: WorkerId | null;
  targetWorkerName?: string | null;
  startedAt?: number | null;
  previousStrategy?: GatewayRoutingStrategy | null;
}

export interface GatewaySummary {
  instanceId: string;
  overallStatus: 'healthy' | 'degraded' | 'offline' | 'unconfigured';
  strategy: GatewayRoutingStrategy;
  onlineCount: number;
  recoveringCount: number;
  unhealthyCount: number;
  disabledCount: number;
  configuredCount: number;
  openCircuitsCount: number;
  halfOpenCircuitsCount: number;
  activeRequests: number;
  activeServerId: WorkerId | null;
  activeServerName: string | null;
  totalRequests: number;
  totalSuccesses: number;
  totalErrors: number;
  avgLatencyMs: number | null;
  lastUpdatedAt: number;
  testingMode?: TestingModeState;
}

export interface PersistedGatewayConfig {
  version: 1;
  updatedAt: number;
  settings: GatewaySettings;
  servers: WorkerNodeConfig[];
  adminKey?: PersistedGatewayAdminKeyState;
  testingMode?: TestingModeState;
  attributions?: DownloadAttributionRecord[];
  logs?: ServerLogEntry[];
}
