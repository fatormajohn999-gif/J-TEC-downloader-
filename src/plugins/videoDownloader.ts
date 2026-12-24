import { registerPlugin, PluginListenerHandle } from '@capacitor/core';
import {
  DownloadHistoryItem,
  VideoLibraryItem,
  PhotoLibraryItem,
  FailedDownloadItem,
  CollectionItem,
  DownloadStatsData,
  SpeedTestResult,
} from '../types';

export interface SystemChecksResult {
  overlayGranted: boolean;
  notificationsGranted: boolean;
  mediaGranted: boolean;
  installUpdatesGranted: boolean;
  batteryUnrestricted: boolean;
  floatingServiceRunning: boolean;
}

export interface NetworkStatusResult {
  isMobileData: boolean;
  isMetered: boolean;
  transport: 'wifi' | 'cellular' | 'ethernet' | 'unknown';
  isConnected?: boolean;
  isValidated?: boolean;
  isRoaming?: boolean;
}

export interface StorageUsageResult {
  videoBytes: number;
  videoCount: number;
  photoBytes: number;
  photoCount: number;
  audioBytes: number;
  audioCount: number;
  totalBytes: number;
}

export interface VideoDownloaderPlugin {
  hasOverlayPermission(): Promise<{ granted: boolean }>;
  requestOverlayPermission(): Promise<{ requested: boolean }>;
  hasVideoPermission(): Promise<{ granted: boolean }>;
  requestVideoPermission(): Promise<{ requested: boolean }>;
  getVideoLibrary(): Promise<{ videos: VideoLibraryItem[] }>;
  deleteVideo(options: { uri?: string; uris?: string[] }): Promise<{ deleted: number | boolean; count?: number; failed?: number; cancelled?: boolean }>;
  getPhotoLibrary(): Promise<{ photos: PhotoLibraryItem[] }>;
  deletePhotos(options: { uris?: string[]; uri?: string }): Promise<{ deleted: number | boolean; count?: number; failed?: number; cancelled?: boolean }>;
  openPhotoViewer(options: { uris: string[]; index?: number; postTitle?: string }): Promise<{ started: boolean }>;
  renameVideo(options: { uri: string; newTitle: string; newPlatform: string }): Promise<{ success: boolean; title?: string; platform?: string; cancelled?: boolean }>;
  checkDuplicate(options: { url: string }): Promise<{ exists: boolean; uri?: string; title?: string; fileName?: string }>;
  playVideo(options: {
    uri: string;
    title: string;
    playlist?: Array<{
      uri: string;
      title: string;
      platform?: string;
    }>;
    initialIndex?: number;
  }): Promise<{ started: boolean }>;
  shareVideo(options: { uri: string; title?: string }): Promise<{ shared: boolean }>;
  saveVideoToPhone(options: {
    uri: string;
    title?: string;
    fileName?: string;
  }): Promise<{ saved: boolean; uri?: string; fileName?: string; relativePath?: string }>;
  startBubble(): Promise<{ status: string; needPermission?: boolean }>;
  stopBubble(): Promise<{ status: string }>;
  isBubbleRunning(): Promise<{ running: boolean }>;
  testBubbleNow(): Promise<{ success: boolean }>;
  showPersistentNotification(options?: { title?: string; message?: string }): Promise<void>;
  dismissPersistentNotification(): Promise<void>;
  showDownloadNotification(options: { title: string; message: string; filePath?: string }): Promise<void>;
  showDownloadFailedNotification(options: { title: string; message: string }): Promise<void>;
  getLastSharedUrl(): Promise<{ url: string }>;
  saveNativeSettings(options: {
    gatewayUrl?: string;
    backendUrl: string;
    apiKey?: string;
    backupBackendUrl?: string;
    backupApiKey?: string;
    autoSwitchToBackup?: boolean;
    keepBackupAwake?: boolean;
    defaultQuality?: string;
    autoDownload?: boolean;
    autoDownloadOnPaste?: boolean;
    autoPlayNext?: boolean;
    repeatMode?: 'off' | 'one' | 'all';
    floatingSide?: 'left' | 'right';
    floatingShowMs?: boolean;
    floatingAutoClear?: boolean;
    floatingVibrate?: boolean;
    floatingHideInsideApp?: boolean;
    autoCheckUpdates?: boolean;
    dataSaver?: boolean;
    mobileDataPromptMb?: string;
    fallbackToBestQuality?: boolean;
    fileNameStyle?: string;
    notifyDownloadFinish?: boolean;
    notifyDownloadFail?: boolean;
    playerDefaultSpeed?: number;
    playerDefaultFitMode?: 'fit' | 'fill';
    playerResumePlayback?: boolean;
    playerKeepScreenOn?: boolean;
    playerAutoPip?: boolean;
    playerGesturesEnabled?: boolean;
    floatingSize?: 'small' | 'medium' | 'large';
    floatingOpacity?: number;
    hideInRecents?: boolean;
  }): Promise<{ saved: boolean }>;
  getActiveServerStatus(): Promise<{
    activeServer: 'primary' | 'backup';
    switchedAt: number;
    remainingSeconds: number;
  }>;
  setActiveServerStatus(options: { activeServer: 'primary' | 'backup' }): Promise<{ saved: boolean }>;
  runServerSpeedTest(options?: {
    url?: string;
    apiKey?: string;
    serverRole?: 'primary' | 'backup';
  }): Promise<SpeedTestResult>;
  getSystemChecks(): Promise<SystemChecksResult>;
  requestNotificationPermission(): Promise<{ requested: boolean; granted?: boolean; openedSettings?: boolean }>;
  requestInstallPermission(): Promise<{ requested: boolean }>;
  requestBatteryUnrestricted(): Promise<{ requested: boolean }>;
  getNetworkStatus(): Promise<NetworkStatusResult>;
  getStorageUsage(): Promise<StorageUsageResult>;
  clearMetadataCache(): Promise<{ cleared: boolean }>;
  getLastCrash(): Promise<{ crash: string }>;
  clearLastCrash(): Promise<{ cleared: boolean }>;
  getNetworkLog(): Promise<{ log: string }>;
  clearNetworkLog(): Promise<{ cleared: boolean }>;
  getAppVersion(): Promise<{ versionName: string; versionCode: number }>;
  downloadAndInstallUpdate(options: {
    url: string;
    size?: number;
  }): Promise<{ started: boolean; needPermission?: boolean; message?: string }>;
  downloadAndSave(options: {
    url: string;
    quality: string;
    title: string;
    gatewayUrl?: string;
    backendUrl: string;
    apiKey?: string;
    backupBackendUrl?: string;
    backupApiKey?: string;
    autoSwitchToBackup?: boolean;
    skipInfoPrefetch?: boolean;
    cachedPlatform?: string;
    cachedUploader?: string;
    cachedThumbnail?: string;
    cachedQualities?: string[];
    cachedDuration?: number;
  }): Promise<{
    fileName: string;
    usedServer?: 'primary' | 'backup';
    requestId?: string;
    bytesDownloaded?: number;
    durationMs?: number;
    failoverUsed?: boolean;
  }>;
  cancelDownload(options?: { url?: string }): Promise<{ cancelled: boolean }>;
  getNativeHistory(): Promise<{ history: DownloadHistoryItem[] }>;
  clearNativeHistory(): Promise<{ cleared: boolean }>;
  getFailedLinks(): Promise<{ failedLinks: FailedDownloadItem[] }>;
  removeFailedLink(options: { id: string }): Promise<{ removed: boolean }>;
  clearFailedLinks(): Promise<{ cleared: boolean }>;
  retryFailedLink(options: { id: string }): Promise<{ started: boolean }>;
  getFavoritesAndCollections(): Promise<{ favorites: string[]; collections: CollectionItem[] }>;
  toggleFavorite(options: { mediaKey: string }): Promise<{ mediaKey: string; isFavorite: boolean }>;
  createCollection(options: { name: string }): Promise<{ collection: CollectionItem }>;
  renameCollection(options: { id: string; name: string }): Promise<{ renamed: boolean }>;
  deleteCollection(options: { id: string }): Promise<{ deleted: boolean }>;
  addToCollection(options: { collectionId: string; mediaKeys: string[] }): Promise<{ success: boolean }>;
  removeFromCollection(options: { collectionId: string; mediaKeys: string[] }): Promise<{ success: boolean }>;
  getDownloadStats(): Promise<DownloadStatsData>;
  resetDownloadStats(): Promise<{ reset: boolean }>;
  extractAudio(options: { uri: string; title?: string }): Promise<{
    success: boolean;
    uri?: string;
    fileName?: string;
    mimeType?: string;
    title?: string;
    relativePath?: string;
    error?: string;
  }>;
  openAudio(options: { uri: string }): Promise<{ success: boolean }>;
  shareAudio(options: { uri: string; title?: string }): Promise<{ shared: boolean }>;
  requestAddQuickTile(): Promise<{
    supported: boolean;
    result: 'added' | 'already_added' | 'declined' | 'manual';
    error?: string;
  }>;
  getKeepAliveStatus(): Promise<{
    isRunning: boolean;
    lastPingTime: number;
    lastPingMs: number;
    lastPingStatus: string;
    nextPingTime: number;
    pingsToday: number;
    estimatedHoursThisMonth: number;
  }>;
  saveDevSessionToken(options: { token: string }): Promise<{ saved: boolean }>;
  getDevSessionToken(): Promise<{ token: string | null }>;
  clearDevSessionToken(): Promise<{ cleared: boolean }>;
  saveLocalDevAuthVault(options: { vault: string }): Promise<{ saved: boolean }>;
  getLocalDevAuthVault(): Promise<{ vault: string | null; corrupted?: boolean; error?: string }>;
  clearLocalDevAuthVault(): Promise<{ cleared: boolean }>;
  getNativeServerConfig(): Promise<{
    gatewayUrl?: string;
    backendUrl: string;
    backupBackendUrl: string;
    autoSwitchToBackup: boolean;
    activeServer: 'primary' | 'backup';
    candidates?: Array<{ role: 'primary' | 'backup'; baseUrl: string }>;
  }>;
  nativeDevRequest(options: {
    endpoint: string;
    method?: 'GET' | 'POST' | 'HEAD';
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
    allowFailover?: boolean;
    preferredRole?: 'primary' | 'backup';
    preferredBaseUrl?: string;
    targetRole?: 'primary' | 'backup';
    failoverStatuses?: number[];
  }): Promise<{
    ok: boolean;
    missingConfig?: boolean;
    unsupportedWeb?: boolean;
    status: number | null;
    contentType: string | null;
    body: string;
    elapsedMs: number;
    isTimeout: boolean;
    isOffline: boolean;
    serverRole: 'primary' | 'backup';
    baseUrl: string;
    connectDurationMs?: number;
    ttfbMs?: number;
    errorCategory?: string;
    isConnectTimeout?: boolean;
    isDnsFailure?: boolean;
    isConnectionError?: boolean;
    transport?: string;
    serverState?: string;
  }>;
  nativeApiRequest(options: {
    endpoint: '/health' | '/api/health' | '/info' | '/api/info';
    method?: 'GET' | 'POST';
    headers?: Record<string, string>;
    body?: string;
    connectTimeoutMs?: number;
    readTimeoutMs?: number;
    allowFailover?: boolean;
    targetRole?: 'primary' | 'backup';
    overrideBaseUrl?: string;
  }): Promise<{
    ok: boolean;
    missingConfig?: boolean;
    unsupportedWeb?: boolean;
    status: number | null;
    contentType: string | null;
    body: string;
    elapsedMs: number;
    connectDurationMs?: number;
    ttfbMs?: number;
    isTimeout: boolean;
    isConnectTimeout?: boolean;
    isDnsFailure?: boolean;
    isConnectionError?: boolean;
    isOffline: boolean;
    errorCategory?: string;
    serverState?: string;
    transport?: string;
    serverRole: 'primary' | 'backup';
    baseUrl: string;
    failoverUsed?: boolean;
    friendlyError?: string;
  }>;
  addListener(
    eventName: 'onUrlReceived',
    listenerFunc: (data: { url: string }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'onDownloadProgress',
    listenerFunc: (data: { percent: number; statusText: string; speedMb?: number }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'nativeDownloadFinished',
    listenerFunc: (entry: DownloadHistoryItem) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'updateProgress',
    listenerFunc: (data: { percent: number; bytesDownloaded: number; totalBytes: number; formattedMb: string }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'openSettingsTab',
    listenerFunc: (data: { tab: string }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'openTab',
    listenerFunc: (data: { tab: string; message?: string }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'onLibraryChanged',
    listenerFunc: () => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'onFailedLinksChanged',
    listenerFunc: () => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'onFavoritesChanged',
    listenerFunc: (data: { mediaKey: string; isFavorite: boolean }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'onCollectionsChanged',
    listenerFunc: () => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'audioExtractProgress',
    listenerFunc: (data: { percent: number; title: string }) => void
  ): Promise<PluginListenerHandle>;
}

// Graceful web fallback implementation when running in browser or PWA
const VideoDownloaderWeb: VideoDownloaderPlugin = {
  async hasOverlayPermission() {
    return { granted: false };
  },
  async requestOverlayPermission() {
    return { requested: false };
  },
  async hasVideoPermission() {
    return { granted: true };
  },
  async requestVideoPermission() {
    return { requested: true };
  },
  async getVideoLibrary() {
    return { videos: [] };
  },
  async deleteVideo() {
    return { deleted: true };
  },
  async getPhotoLibrary() {
    return { photos: [] };
  },
  async deletePhotos(options) {
    return { deleted: true, count: options?.uris?.length || 0 };
  },
  async openPhotoViewer() {
    return { started: false };
  },
  async renameVideo(options) {
    return { success: true, title: options.newTitle, platform: options.newPlatform };
  },
  async checkDuplicate() {
    return { exists: false };
  },
  async playVideo() {
    return { started: false };
  },
  async shareVideo(options) {
    if (navigator.share) {
      try {
        await navigator.share({
          title: options.title || 'OmniDrop Video',
          url: options.uri,
        });
        return { shared: true };
      } catch {
        return { shared: false };
      }
    }
    return { shared: false };
  },
  async saveVideoToPhone(options) {
    if (typeof document !== 'undefined' && options.uri) {
      try {
        const a = document.createElement('a');
        a.href = options.uri;
        a.download = options.fileName || `${options.title || 'omnidrop_video'}.mp4`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        return { saved: true, uri: options.uri, fileName: a.download, relativePath: 'Downloads' };
      } catch {
        return { saved: false };
      }
    }
    return { saved: false };
  },
  async startBubble() {
    return { status: 'unsupported_web' };
  },
  async stopBubble() {
    return { status: 'stopped' };
  },
  async isBubbleRunning() {
    return { running: false };
  },
  async testBubbleNow() {
    return { success: true };
  },
  async showPersistentNotification() {
    // Web persistent notifications not supported without web worker push
  },
  async dismissPersistentNotification() {
    // No-op on web
  },
  async showDownloadNotification(options) {
    if ('Notification' in window && Notification.permission === 'granted') {
      try {
        new Notification(options.title, {
          body: options.message,
          icon: '/icon.svg',
        });
      } catch {
        // Ignored
      }
    }
  },
  async showDownloadFailedNotification(options) {
    if ('Notification' in window && Notification.permission === 'granted') {
      try {
        new Notification(options.title, {
          body: options.message,
          icon: '/icon.svg',
        });
      } catch {
        // Ignored
      }
    }
  },
  async getLastSharedUrl() {
    return { url: '' };
  },
  async saveNativeSettings() {
    return { saved: true };
  },
  async getActiveServerStatus() {
    try {
      const raw = localStorage.getItem('omnidrop_active_server_v1');
      if (raw) {
        const parsed = JSON.parse(raw);
        const now = Date.now();
        if (parsed.activeServer === 'backup' && parsed.setAt && now - parsed.setAt < 600000) {
          return {
            activeServer: 'backup' as const,
            switchedAt: parsed.setAt,
            remainingSeconds: Math.max(0, Math.round((600000 - (now - parsed.setAt)) / 1000)),
          };
        }
      }
    } catch {}
    return { activeServer: 'primary' as const, switchedAt: 0, remainingSeconds: 0 };
  },
  async setActiveServerStatus(options) {
    try {
      localStorage.setItem(
        'omnidrop_active_server_v1',
        JSON.stringify({
          activeServer: options.activeServer,
          setAt: options.activeServer === 'backup' ? Date.now() : 0,
        })
      );
    } catch {}
    return { saved: true };
  },
  async runServerSpeedTest() {
    throw new Error('Use performServerSpeedTest on web.');
  },
  async getSystemChecks() {
    const notificationsGranted =
      typeof window !== 'undefined' && 'Notification' in window
        ? Notification.permission === 'granted'
        : false;
    return {
      overlayGranted: false,
      notificationsGranted,
      mediaGranted: true,
      installUpdatesGranted: false,
      batteryUnrestricted: false,
      floatingServiceRunning: false,
    };
  },
  async requestNotificationPermission() {
    if (typeof window !== 'undefined' && 'Notification' in window && Notification.requestPermission) {
      try {
        const perm = await Notification.requestPermission();
        return { requested: true, granted: perm === 'granted' };
      } catch {}
    }
    return { requested: false, granted: false };
  },
  async requestInstallPermission() {
    return { requested: false };
  },
  async requestBatteryUnrestricted() {
    return { requested: false };
  },
  async getNetworkStatus() {
    const isConnected = typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
    try {
      const nav = navigator as any;
      const conn = nav?.connection || nav?.mozConnection || nav?.webkitConnection;
      if (conn) {
        const connType = String(conn.type || '').toLowerCase();
        const isCellular = connType === 'cellular' || Boolean(conn.saveData);
        return {
          isMobileData: isCellular,
          isMetered: isCellular || Boolean(conn.saveData),
          transport: connType === 'wifi' ? 'wifi' : connType === 'cellular' ? 'cellular' : connType === 'ethernet' ? 'ethernet' : 'unknown',
          isConnected,
          isValidated: isConnected,
          isRoaming: false,
        };
      }
    } catch {}
    return {
      isMobileData: false,
      isMetered: false,
      transport: 'unknown',
      isConnected,
      isValidated: isConnected,
      isRoaming: false,
    };
  },
  async getStorageUsage() {
    return {
      videoBytes: 0,
      videoCount: 0,
      photoBytes: 0,
      photoCount: 0,
      audioBytes: 0,
      audioCount: 0,
      totalBytes: 0,
    };
  },
  async clearMetadataCache() {
    try {
      localStorage.removeItem('omnidrop_metadata_cache');
    } catch {}
    return { cleared: true };
  },
  async getLastCrash() {
    return { crash: '' };
  },
  async clearLastCrash() {
    return { cleared: true };
  },
  async getNetworkLog() {
    try {
      return { log: localStorage.getItem('omnidrop_network_log') || '' };
    } catch {
      return { log: '' };
    }
  },
  async clearNetworkLog() {
    try {
      localStorage.removeItem('omnidrop_network_log');
    } catch {}
    return { cleared: true };
  },
  async getAppVersion() {
    return { versionName: '1.0.1', versionCode: 1 };
  },
  async downloadAndInstallUpdate() {
    return { started: false, needPermission: false, message: 'In-app update installation is only supported on Android native devices.' };
  },
  async downloadAndSave() {
    throw new Error('downloadAndSave native method is only available on Android platform.');
  },
  async cancelDownload() {
    return { cancelled: false };
  },
  async getNativeHistory() {
    return { history: [] };
  },
  async clearNativeHistory() {
    return { cleared: true };
  },
  async getFailedLinks() {
    try {
      const raw = localStorage.getItem('omnidrop_failed_links');
      return { failedLinks: raw ? JSON.parse(raw) : [] };
    } catch {
      return { failedLinks: [] };
    }
  },
  async removeFailedLink(options: { id: string }) {
    try {
      const raw = localStorage.getItem('omnidrop_failed_links');
      const list: FailedDownloadItem[] = raw ? JSON.parse(raw) : [];
      const filtered = list.filter((item) => item.id !== options.id);
      localStorage.setItem('omnidrop_failed_links', JSON.stringify(filtered));
      return { removed: true };
    } catch {
      return { removed: false };
    }
  },
  async clearFailedLinks() {
    try {
      localStorage.removeItem('omnidrop_failed_links');
    } catch {}
    return { cleared: true };
  },
  async retryFailedLink() {
    return { started: true };
  },
  async getFavoritesAndCollections() {
    try {
      const favsRaw = localStorage.getItem('omnidrop_favorites');
      const colsRaw = localStorage.getItem('omnidrop_collections');
      return {
        favorites: favsRaw ? JSON.parse(favsRaw) : [],
        collections: colsRaw ? JSON.parse(colsRaw) : [],
      };
    } catch {
      return { favorites: [], collections: [] };
    }
  },
  async toggleFavorite(options: { mediaKey: string }) {
    try {
      const favsRaw = localStorage.getItem('omnidrop_favorites');
      const favs: string[] = favsRaw ? JSON.parse(favsRaw) : [];
      const exists = favs.includes(options.mediaKey);
      const updated = exists ? favs.filter((k) => k !== options.mediaKey) : [...favs, options.mediaKey];
      localStorage.setItem('omnidrop_favorites', JSON.stringify(updated));
      return { mediaKey: options.mediaKey, isFavorite: !exists };
    } catch {
      return { mediaKey: options.mediaKey, isFavorite: false };
    }
  },
  async createCollection(options: { name: string }) {
    const newCol: CollectionItem = {
      id: 'col_' + Date.now(),
      name: options.name,
      videoKeys: [],
      createdAt: Date.now(),
    };
    try {
      const colsRaw = localStorage.getItem('omnidrop_collections');
      const cols: CollectionItem[] = colsRaw ? JSON.parse(colsRaw) : [];
      cols.push(newCol);
      localStorage.setItem('omnidrop_collections', JSON.stringify(cols));
    } catch {}
    return { collection: newCol };
  },
  async renameCollection(options: { id: string; name: string }) {
    try {
      const colsRaw = localStorage.getItem('omnidrop_collections');
      const cols: CollectionItem[] = colsRaw ? JSON.parse(colsRaw) : [];
      const item = cols.find((c) => c.id === options.id);
      if (item) {
        item.name = options.name;
        localStorage.setItem('omnidrop_collections', JSON.stringify(cols));
        return { renamed: true };
      }
    } catch {}
    return { renamed: false };
  },
  async deleteCollection(options: { id: string }) {
    try {
      const colsRaw = localStorage.getItem('omnidrop_collections');
      const cols: CollectionItem[] = colsRaw ? JSON.parse(colsRaw) : [];
      const filtered = cols.filter((c) => c.id !== options.id);
      localStorage.setItem('omnidrop_collections', JSON.stringify(filtered));
      return { deleted: true };
    } catch {
      return { deleted: false };
    }
  },
  async addToCollection(options: { collectionId: string; mediaKeys: string[] }) {
    try {
      const colsRaw = localStorage.getItem('omnidrop_collections');
      const cols: CollectionItem[] = colsRaw ? JSON.parse(colsRaw) : [];
      const col = cols.find((c) => c.id === options.collectionId);
      if (col) {
        const set = new Set([...col.videoKeys, ...options.mediaKeys]);
        col.videoKeys = Array.from(set);
        localStorage.setItem('omnidrop_collections', JSON.stringify(cols));
        return { success: true };
      }
    } catch {}
    return { success: false };
  },
  async removeFromCollection(options: { collectionId: string; mediaKeys: string[] }) {
    try {
      const colsRaw = localStorage.getItem('omnidrop_collections');
      const cols: CollectionItem[] = colsRaw ? JSON.parse(colsRaw) : [];
      const col = cols.find((c) => c.id === options.collectionId);
      if (col) {
        const removeSet = new Set(options.mediaKeys);
        col.videoKeys = col.videoKeys.filter((k) => !removeSet.has(k));
        localStorage.setItem('omnidrop_collections', JSON.stringify(cols));
        return { success: true };
      }
    } catch {}
    return { success: false };
  },
  async getDownloadStats() {
    try {
      const raw = localStorage.getItem('omnidrop_stats');
      if (raw) return JSON.parse(raw);
    } catch {}
    return {
      totalDownloads: 0,
      totalBytes: 0,
      videoCount: 0,
      photoCount: 0,
      failedCount: 0,
      successRate: 100,
      platformCounts: {},
      dailyStats: [],
      busiestDay: 'None',
      averageBytes: 0,
    };
  },
  async resetDownloadStats() {
    try {
      localStorage.removeItem('omnidrop_stats');
    } catch {}
    return { reset: true };
  },
  async extractAudio(options: { uri: string; title?: string }) {
    const clean = (options.title || 'extracted_audio').replace(/[^a-zA-Z0-9_-]/g, '_');
    return {
      success: true,
      uri: options.uri,
      fileName: `${clean}.m4a`,
      mimeType: 'audio/mp4',
      title: clean,
      relativePath: 'Music/OmniDrop',
    };
  },
  async openAudio() {
    return { success: true };
  },
  async shareAudio() {
    return { shared: true };
  },
  async requestAddQuickTile() {
    return { supported: false, result: 'manual' as const };
  },
  async getKeepAliveStatus() {
    try {
      const raw = localStorage.getItem('omnidrop_keep_alive_state');
      const parsed = raw ? JSON.parse(raw) : {};
      return {
        isRunning: !!parsed.isRunning,
        lastPingTime: parsed.lastPingTime || 0,
        lastPingMs: parsed.lastPingMs ?? -1,
        lastPingStatus: parsed.lastPingStatus || 'IDLE',
        nextPingTime: parsed.nextPingTime || 0,
        pingsToday: parsed.pingsToday || 0,
        estimatedHoursThisMonth: parsed.estimatedHoursThisMonth || 0,
      };
    } catch {
      return {
        isRunning: false,
        lastPingTime: 0,
        lastPingMs: -1,
        lastPingStatus: 'IDLE',
        nextPingTime: 0,
        pingsToday: 0,
        estimatedHoursThisMonth: 0,
      };
    }
  },
  async saveDevSessionToken() {
    return { saved: false };
  },
  async getDevSessionToken() {
    return { token: null };
  },
  async clearDevSessionToken() {
    return { cleared: true };
  },
  async saveLocalDevAuthVault() {
    return { saved: false };
  },
  async getLocalDevAuthVault() {
    return { vault: null, corrupted: false };
  },
  async clearLocalDevAuthVault() {
    return { cleared: true };
  },
  async getNativeServerConfig() {
    try {
      const raw = localStorage.getItem('omnidrop_settings_v1');
      const parsed = raw ? JSON.parse(raw) : {};
      const activeRaw = localStorage.getItem('omnidrop_active_server_v1');
      const activeParsed = activeRaw ? JSON.parse(activeRaw) : {};
      const isValidStickyBackup =
        activeParsed?.activeServer === 'backup' &&
        typeof activeParsed?.setAt === 'number' &&
        Date.now() - activeParsed.setAt < 10 * 60 * 1000;
      return {
        gatewayUrl: typeof parsed?.gatewayUrl === 'string' ? parsed.gatewayUrl : (typeof parsed?.backendUrl === 'string' ? parsed.backendUrl : ''),
        backendUrl: typeof parsed?.backendUrl === 'string' ? parsed.backendUrl : '',
        backupBackendUrl: typeof parsed?.backupBackendUrl === 'string' ? parsed.backupBackendUrl : '',
        autoSwitchToBackup: parsed?.autoSwitchToBackup ?? true,
        activeServer: isValidStickyBackup ? 'backup' : 'primary',
      };
    } catch {
      return {
        gatewayUrl: '',
        backendUrl: '',
        backupBackendUrl: '',
        autoSwitchToBackup: true,
        activeServer: 'primary',
      };
    }
  },
  async nativeDevRequest() {
    return {
      ok: false,
      missingConfig: false,
      unsupportedWeb: true,
      status: null,
      contentType: null,
      body: '',
      elapsedMs: 0,
      isTimeout: false,
      isOffline: false,
      serverRole: 'primary' as const,
      baseUrl: '',
    };
  },
  async nativeApiRequest() {
    return {
      ok: false,
      missingConfig: false,
      unsupportedWeb: true,
      status: null,
      contentType: null,
      body: '',
      elapsedMs: 0,
      isTimeout: false,
      isOffline: false,
      serverRole: 'primary' as const,
      baseUrl: '',
    };
  },
  async addListener() {
    return {
      remove: async () => {},
    };
  },
};

export const VideoDownloader = registerPlugin<VideoDownloaderPlugin>('VideoDownloader', {
  web: () => VideoDownloaderWeb,
});

