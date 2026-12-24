export type PlatformType = 'tiktok' | 'youtube' | 'instagram' | 'facebook' | 'other' | string;

export interface VideoInfo {
  type?: 'video' | 'photo';
  title: string;
  thumbnail: string;
  duration: number;
  uploader: string;
  qualities: string[];
  platform: PlatformType;
  id?: string;
  url: string;
  imageCount?: number;
  filesize?: number;
  filesize_approx?: number;
}

export interface VideoLibraryItem {
  id: string;
  uri: string;
  title: string;
  platform: PlatformType;
  size: number;
  durationMs: number;
  dateAdded: number;
  thumbnail: string;
  sourceUrl?: string;
  fileName?: string;
}

export interface PhotoLibraryItem {
  id: string;
  uri: string;
  fileName: string;
  size: number;
  dateAdded: number;
  width: number;
  height: number;
  postTitle: string;
  thumbnail: string;
  platform?: PlatformType;
  sourceUrl?: string;
}

export interface DownloadHistoryItem {
  id: string;
  url: string;
  title: string;
  thumbnail: string;
  uploader: string;
  duration: number;
  quality: string;
  platform: PlatformType;
  downloadedAt: number;
  fileName?: string;
  savedAt?: number;
  fileUri?: string;
  workerId?: WorkerId;
  workerName?: string;
  gatewayId?: string;
  requestId?: string;
  durationMs?: number;
  status?: 'success' | 'failed';
  mediaType?: 'video' | 'audio';
  errorMessage?: string;
}

export type AccentTheme = 'orange' | 'purple' | 'green' | 'amber' | 'red';
export type FileNameStyle = 'title_platform' | 'platform_title_date' | 'title_only';
export type FloatingSize = 'small' | 'medium' | 'large';
export type FloatingOpacity = 30 | 45 | 70 | 100;
export type MobileDataPromptMb = 'off' | 50 | 100 | 200;

export interface AppSettings {
  gatewayUrl?: string;
  backendUrl: string;
  lastConnectedAt?: number;
  apiKey: string;
  gatewayAName?: string;
  backupBackendUrl?: string;
  backupApiKey?: string;
  gatewayBName?: string;
  autoSwitchToBackup?: boolean;
  keepBackupAwake?: boolean;
  defaultQuality: string;
  floatingBubbleEnabled: boolean;
  persistentNotificationEnabled: boolean;
  autoDetectClipboard: boolean;
  autoDownloadOnPaste?: boolean;
  autoPlayNext?: boolean;
  repeatMode?: 'off' | 'one' | 'all';
  floatingSide?: 'left' | 'right';
  floatingShowMs?: boolean;
  floatingAutoClear?: boolean;
  floatingVibrate?: boolean;
  floatingHideInsideApp?: boolean;
  autoCheckUpdates?: boolean;
  skippedUpdateVersion?: number;
  accentColor?: AccentTheme;
  reduceAnimations?: boolean;

  // 1. Downloads
  dataSaver?: boolean;
  mobileDataPromptMb?: MobileDataPromptMb;
  fallbackToBestQuality?: boolean;
  fileNameStyle?: FileNameStyle;
  notifyDownloadFinish?: boolean;
  notifyDownloadFail?: boolean;

  // 2. Player
  playerDefaultSpeed?: 0.5 | 1 | 1.5 | 2;
  playerDefaultFitMode?: 'fit' | 'fill';
  playerResumePlayback?: boolean;
  playerKeepScreenOn?: boolean;
  playerAutoPip?: boolean;
  playerGesturesEnabled?: boolean;

  // 3. Floating Tab appearance
  floatingSize?: FloatingSize;
  floatingOpacity?: FloatingOpacity;

  // 4. Privacy
  hideInRecents?: boolean;
}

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

export interface WorkerHealthHistoryEntry {
  timestamp: number;
  ok: boolean;
  latencyMs: number;
  statusCode?: number | null;
  errorCode?: string | null;
}

export type BackendType = 'node_express' | 'python_fastapi' | 'unknown';

export interface GatewayWorkerView {
  slot: 1 | 2 | 3 | 4;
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
  circuitState?: CircuitBreakerState;
  activeRequests?: number;
  workerActiveDownloads?: number | null;
  workerMaxDownloads?: number | null;
  workerActiveInfo?: number | null;
  workerMaxInfo?: number | null;
  lastSuccessfulHealthCheck: number | null;
  lastFailureAt?: number | null;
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
  healthHistory?: WorkerHealthHistoryEntry[];
}

export interface GatewayConfigSettings {
  healthCheckIntervalMs: number;
  connectTimeoutMs: number;
  responseTimeoutMs: number;
  failoverEnabled: boolean;
  maxRetryAttempts: number;
  routingStrategy: GatewayRoutingStrategy;
  circuitBreakerThreshold: number;
  circuitCooldownMs: number;
  halfOpenMaxProbes?: number;
  halfOpenSuccessThreshold?: number;
  requestDeadlineMs?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  perWorkerMaxConcurrent?: number;
}

export interface TestingModeInfo {
  active: boolean;
  targetWorkerId: WorkerId | null;
  targetWorkerName?: string | null;
  startedAt?: number | null;
  previousStrategy?: GatewayRoutingStrategy | null;
}

export interface ServerLogItem {
  id: string;
  timestamp: number;
  serverId: string;
  serverName: string;
  eventType:
    | 'health_check'
    | 'download_started'
    | 'download_completed'
    | 'download_failed'
    | 'info_request'
    | 'routing_event'
    | 'circuit_breaker'
    | 'admin_action';
  level: 'info' | 'warn' | 'error';
  message: string;
  requestId?: string;
  mediaTitle?: string;
  mediaType?: 'video' | 'audio';
  durationMs?: number;
  statusCode?: number;
  errorCode?: string;
  details?: Record<string, unknown>;
  isLocalEvent?: boolean;
}

export interface DownloadAttributionItem {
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

export interface GatewaySummaryData {
  instanceId?: string;
  overallStatus: 'healthy' | 'degraded' | 'offline' | 'unconfigured';
  strategy?: GatewayRoutingStrategy;
  onlineCount: number;
  recoveringCount: number;
  unhealthyCount: number;
  disabledCount: number;
  configuredCount: number;
  openCircuitsCount?: number;
  halfOpenCircuitsCount?: number;
  activeRequests?: number;
  activeServerId: WorkerId | null;
  activeServerName: string | null;
  totalRequests: number;
  totalSuccesses: number;
  totalErrors: number;
  avgLatencyMs: number | null;
  lastUpdatedAt: number;
  testingMode?: TestingModeInfo;
}

export interface GatewayAdminKeyStatus {
  configured: boolean;
  envConfigured: boolean;
  verifierConfigured: boolean;
  envMatchesPrimary: boolean;
  envNeedsUpdate: boolean;
  activeKeyId: string | null;
  createdAt: number | null;
  rotatedAt: number | null;
  previousKeyGraceActive: boolean;
  previousKeyExpiresAt: number | null;
  authMethodUsed?: 'env' | 'primary_verifier' | 'previous_verifier' | 'superseded_env' | 'owner_session';
}

export interface GatewayAdminKeyGeneratedResult {
  adminKey: string;
  oneTimeReveal: boolean;
  keyId: string;
  createdAt: number;
  rotatedAt?: number | null;
  previousKeyGraceUntil?: number | null;
  envVarName: string;
  status: GatewayAdminKeyStatus;
  activeGatewayRole: 'primary' | 'backup';
}

export interface DevSessionSummary {
  id: string;
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number;
  userAgent: string;
  ipHint: string;
  isCurrent: boolean;
}

export interface GatewayHealthClusterMeta {
  instanceId?: string;
  strategy?: GatewayRoutingStrategy;
  overallStatus?: 'healthy' | 'degraded' | 'offline' | 'unconfigured';
  onlineCount?: number;
  recoveringCount?: number;
  unhealthyCount?: number;
  configuredCount?: number;
  openCircuitsCount?: number;
  halfOpenCircuitsCount?: number;
  activeRequests?: number;
  activeServerId?: WorkerId | null;
  adminKeyConfigured?: boolean;
  gatewayAdminMounted?: boolean;
}

export interface ServerHealthProbe {
  configured: boolean;
  ok: boolean;
  latencyMs: number;
  error?: string;
  adminKeyConfigured?: boolean;
  gatewayAdminMounted?: boolean;
  gateway?: GatewayHealthClusterMeta | null;
}

export interface SpeedTestResult {
  supported: boolean;
  serverRole: 'primary' | 'backup';
  serverUrl: string;
  avgLatencyMs: number;
  minLatencyMs: number;
  maxLatencyMs: number;
  mbps: number;
  bytesDownloaded: number;
  downloadElapsedMs: number;
  verdict: 'GOOD' | 'SLOW' | 'VERY SLOW';
  testedAt: number;
  error?: string;
}

export interface AppUpdateInfo {
  versionName: string;
  versionCode: number;
  tagName: string;
  releaseNotes: string;
  publishedAt: string;
  downloadUrl: string;
  sizeBytes: number;
}

export interface UpdateProgressEvent {
  percent: number;
  bytesDownloaded: number;
  totalBytes: number;
  formattedMb: string;
}

export interface FailedDownloadItem {
  id: string;
  url: string;
  platform: PlatformType;
  title: string;
  reason: string;
  failedAt: number;
  attempts: number;
}

export interface CollectionItem {
  id: string;
  name: string;
  videoKeys: string[];
  createdAt: number;
}

export interface FavoritesAndCollectionsData {
  favorites: string[];
  collections: CollectionItem[];
}

export interface DownloadStatRecord {
  date: string; // YYYY-MM-DD
  platform: string;
  type: 'video' | 'photo' | 'audio';
  bytes: number;
}

export interface DownloadStatsData {
  totalDownloads: number;
  totalBytes: number;
  videoCount: number;
  photoCount: number;
  failedCount: number;
  successRate: number;
  platformCounts: Record<string, number>;
  dailyStats: Array<{
    date: string;
    downloads: number;
    bytes: number;
  }>;
  busiestDay: string;
  averageBytes: number;
}
