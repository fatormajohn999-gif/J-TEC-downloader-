import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Clipboard,
  Download,
  Loader2,
  AlertCircle,
  CheckCircle2,
  Trash2,
  Play,
  RotateCcw,
  Check,
  Film,
  Images,
  Copy,
  X,
} from 'lucide-react';
import { Capacitor } from '@capacitor/core';
import { VideoInfo, AppSettings, PlatformType, DownloadHistoryItem, FailedDownloadItem } from '../types';
import {
  isSupportedUrl,
  fetchVideoInfo,
  downloadVideoFile,
  wakeUpServerUntilReady,
  normalizeUrl,
  resolveEffectiveQuality,
  shouldTriggerServerWake,
  isCancelledError,
  OmniDropNetworkError,
  WakeUpStatus,
} from '../services/api';
import { VideoDownloader } from '../plugins/videoDownloader';
import { EmptyState } from './EmptyState';
import { MediaThumbnail } from './MediaThumbnail';

interface HomeScreenProps {
  settings: AppSettings;
  onDownloadCompleted: (item: {
    url: string;
    title: string;
    thumbnail: string;
    uploader: string;
    duration: number;
    quality: string;
    platform: PlatformType;
    fileName: string;
  }) => void;
  pendingUrl?: string;
  onClearPendingUrl?: () => void;
  onWakeServerStart: () => void;
  onWakeServerStatus?: (status: WakeUpStatus) => void;
  onWakeServerEnd: () => void;
  recentDownloads?: DownloadHistoryItem[];
}

const QUALITY_OPTIONS = [
  { id: 'best', label: 'Best' },
  { id: '1080p', label: '1080p' },
  { id: '720p', label: '720p' },
  { id: 'audio', label: 'Audio (MP3)' },
];

export const HomeScreen: React.FC<HomeScreenProps> = ({
  settings,
  onDownloadCompleted,
  pendingUrl,
  onClearPendingUrl,
  onWakeServerStart,
  onWakeServerStatus,
  onWakeServerEnd,
  recentDownloads = [],
}) => {
  const isNative = Capacitor.isNativePlatform();
  const isServiceMissingOnNative =
    isNative && (!settings.backendUrl || !settings.backendUrl.trim()) && (!settings.backupBackendUrl || !settings.backupBackendUrl.trim());

  const [inputUrl, setInputUrl] = useState<string>('');
  const [isLoadingInfo, setIsLoadingInfo] = useState<boolean>(false);
  const [videoInfo, setVideoInfo] = useState<VideoInfo | null>(null);
  const [selectedQuality, setSelectedQuality] = useState<string>(settings.defaultQuality || 'best');
  const [isDownloading, setIsDownloading] = useState<boolean>(false);
  const [downloadProgress, setDownloadProgress] = useState<number>(0);
  const [downloadStatusText, setDownloadStatusText] = useState<string>('');
  const [downloadSpeedMb, setDownloadSpeedMb] = useState<number>(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [inlineStatus, setInlineStatus] = useState<string | null>(null);
  const activeAbortRef = useRef<AbortController | null>(null);
  const activeDownloadUrlRef = useRef<string>('');

  const [duplicateDialog, setDuplicateDialog] = useState<{
    open: boolean;
    uri: string;
    title: string;
    fileName: string;
  } | null>(null);

  const [isMobileData, setIsMobileData] = useState<boolean>(false);
  const [mobileDataConfirm, setMobileDataConfirm] = useState<{
    open: boolean;
    sizeMb: number;
    url: string;
    force: boolean;
  } | null>(null);

  const [failedLinks, setFailedLinks] = useState<FailedDownloadItem[]>([]);
  const [failedModalOpen, setFailedModalOpen] = useState<boolean>(false);
  const [copiedFailedId, setCopiedFailedId] = useState<string | null>(null);

  const refreshNetworkStatus = useCallback(async () => {
    try {
      const net = await VideoDownloader.getNetworkStatus();
      setIsMobileData(Boolean(net?.isMobileData));
      return Boolean(net?.isMobileData);
    } catch {
      return false;
    }
  }, []);

  const loadFailedLinks = useCallback(async () => {
    try {
      const res = await VideoDownloader.getFailedLinks();
      if (res && Array.isArray(res.failedLinks)) {
        setFailedLinks(res.failedLinks);
      }
    } catch {}
  }, []);

  useEffect(() => {
    loadFailedLinks();
    refreshNetworkStatus();

    let hFailed: any = null;
    (async () => {
      try {
        hFailed = await VideoDownloader.addListener('onFailedLinksChanged', () => {
          loadFailedLinks();
        });
      } catch {}
    })();

    const onFocus = () => {
      refreshNetworkStatus();
    };
    window.addEventListener('focus', onFocus);

    return () => {
      window.removeEventListener('focus', onFocus);
      if (hFailed && typeof hFailed.remove === 'function') hFailed.remove();
      activeAbortRef.current?.abort();
    };
  }, [loadFailedLinks, refreshNetworkStatus]);

  useEffect(() => {
    if (pendingUrl) {
      setInputUrl(pendingUrl);
      inspectUrl(pendingUrl);
      if (onClearPendingUrl) onClearPendingUrl();
    }
  }, [pendingUrl]);

  const formatDuration = (seconds: number) => {
    if (!seconds) return '0:00';
    const hrs = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);
    if (hrs > 0) {
      return `${hrs}:${mins < 10 ? '0' : ''}${mins}:${secs < 10 ? '0' : ''}${secs}`;
    }
    return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
  };

  const formatPlatformLabel = (platform?: string) => {
    const p = (platform || '').toLowerCase();
    if (p === 'tiktok') return 'TikTok';
    if (p === 'youtube') return 'YouTube';
    if (p === 'instagram') return 'Instagram';
    if (p === 'facebook') return 'Facebook';
    return 'Video';
  };

  const handlePaste = async () => {
    setErrorMessage(null);
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        const cleaned = normalizeUrl(text.trim());
        setInputUrl(cleaned);
        if (isSupportedUrl(cleaned)) {
          inspectUrl(cleaned);
        }
      }
    } catch {
      setErrorMessage('Could not access clipboard. Please paste your link manually.');
    }
  };

  const handleCancelActive = useCallback(() => {
    if (activeAbortRef.current) {
      activeAbortRef.current.abort();
      activeAbortRef.current = null;
    }
    if (isNative && activeDownloadUrlRef.current) {
      VideoDownloader.cancelDownload({ url: activeDownloadUrlRef.current }).catch(() => {});
    }
    setInlineStatus(null);
  }, [isNative]);

  const handleClear = () => {
    handleCancelActive();
    setInputUrl('');
    setVideoInfo(null);
    setErrorMessage(null);
    setSuccessMessage(null);
    setInlineStatus(null);
    setDuplicateDialog(null);
  };

  const inspectUrl = async (targetUrl?: string) => {
    const raw = (targetUrl || inputUrl).trim();
    const url = normalizeUrl(raw);
    if (!url) {
      setErrorMessage('Please paste or enter a video link.');
      return;
    }
    setInputUrl(url);

    if (!isSupportedUrl(url)) {
      setErrorMessage('Please paste a supported link from TikTok, YouTube, Instagram, or Facebook.');
      return;
    }

    if (isServiceMissingOnNative) {
      setErrorMessage('Download service is not set up yet. Please try again later.');
      return;
    }

    handleCancelActive();
    const controller = new AbortController();
    activeAbortRef.current = controller;

    setErrorMessage(null);
    setSuccessMessage(null);
    setInlineStatus('Connecting to server.');
    setDuplicateDialog(null);
    setIsLoadingInfo(true);

    try {
      const info = await fetchVideoInfo(url, settings, {
        signal: controller.signal,
        onStatus: (statusMsg) => setInlineStatus(statusMsg),
      });
      setVideoInfo(info);
      setInlineStatus(null);
    } catch (err: any) {
      if (isCancelledError(err) || controller.signal.aborted) {
        setInlineStatus(null);
        return;
      }
      if (shouldTriggerServerWake(err)) {
        onWakeServerStart();
        setInlineStatus('Server is waking up.');
        const wokeUp = await wakeUpServerUntilReady(
          settings,
          (attempt) => {
            onWakeServerStatus?.({
              phase: attempt <= 1 ? 'connecting' : 'waking',
              attempt,
              maxAttempts: 24,
              elapsedMs: 0,
              message: attempt <= 1 ? 'Connecting to server.' : 'Server is waking up.',
            });
          },
          {
            signal: controller.signal,
            onStatus: (status) => {
              setInlineStatus(status.message);
              onWakeServerStatus?.(status);
            },
          }
        );
        onWakeServerEnd();
        if (controller.signal.aborted) {
          setInlineStatus(null);
          return;
        }
        if (wokeUp) {
          try {
            setInlineStatus('Connection established.');
            const retryInfo = await fetchVideoInfo(url, settings, {
              signal: controller.signal,
              onStatus: (statusMsg) => setInlineStatus(statusMsg),
            });
            setVideoInfo(retryInfo);
            setInlineStatus(null);
            return;
          } catch (retryErr: any) {
            setInlineStatus(null);
            if (!isCancelledError(retryErr)) {
              setErrorMessage(retryErr?.message || 'Could not load video details right now.');
            }
          }
        } else {
          setInlineStatus(null);
          setErrorMessage('Could not reach the download service. Please check your connection and try again.');
        }
      } else {
        setInlineStatus(null);
        setErrorMessage(err?.message || 'Could not load video info');
      }
    } finally {
      if (activeAbortRef.current === controller) {
        activeAbortRef.current = null;
      }
      setIsLoadingInfo(false);
    }
  };

  const handleStartDownload = async (force: boolean = false, skipMobilePrompt: boolean = false) => {
    const targetUrl = videoInfo ? videoInfo.url : normalizeUrl(inputUrl.trim());
    if (!targetUrl) {
      setErrorMessage('Please paste or enter a link first.');
      return;
    }

    const onCellular = await refreshNetworkStatus();

    if (!force && isNative && !skipMobilePrompt) {
      try {
        const dup = await VideoDownloader.checkDuplicate({ url: targetUrl });
        if (dup && dup.exists) {
          setDuplicateDialog({
            open: true,
            uri: dup.uri || '',
            title: dup.title || (videoInfo ? videoInfo.title : 'Downloaded Video'),
            fileName: dup.fileName || '',
          });
          return;
        }
      } catch {}
    }

    const limitSetting = settings.mobileDataPromptMb ?? 'off';
    if (!skipMobilePrompt && onCellular && limitSetting !== 'off') {
      const rawBytes = videoInfo?.filesize || videoInfo?.filesize_approx || 0;
      const limitMb = typeof limitSetting === 'number' ? limitSetting : Number(limitSetting);
      if (rawBytes > 0 && limitMb > 0) {
        const fileSizeMb = rawBytes / (1024 * 1024);
        if (fileSizeMb > limitMb) {
          setMobileDataConfirm({
            open: true,
            sizeMb: fileSizeMb,
            url: targetUrl,
            force,
          });
          return;
        }
      }
    }

    handleCancelActive();
    const downloadController = new AbortController();
    activeAbortRef.current = downloadController;
    activeDownloadUrlRef.current = targetUrl;

    setIsDownloading(true);
    setDownloadProgress(10);
    setDownloadStatusText('Connecting to server.');
    setDownloadSpeedMb(0);
    setErrorMessage(null);
    setSuccessMessage(null);
    setInlineStatus(null);
    setDuplicateDialog(null);
    setMobileDataConfirm(null);

    const titleToUse = videoInfo?.title || 'video';
    const uploaderToUse = videoInfo?.uploader || 'Creator';
    const thumbToUse = videoInfo?.thumbnail || '';
    const durationToUse = videoInfo?.duration || 0;
    const platformToUse = videoInfo?.platform || 'other';

    let { effectiveQuality } = resolveEffectiveQuality(selectedQuality, Boolean(settings.dataSaver), onCellular);
    const fallbackAllowed = settings.fallbackToBestQuality !== false;
    if (
      fallbackAllowed &&
      videoInfo?.qualities &&
      videoInfo.qualities.length > 0 &&
      effectiveQuality !== 'best' &&
      effectiveQuality !== 'audio' &&
      !videoInfo.qualities.map((q) => q.toLowerCase()).includes(effectiveQuality.toLowerCase())
    ) {
      effectiveQuality = 'best';
    }

    const runDownload = async (qualityArg: string) =>
      downloadVideoFile(
        targetUrl,
        qualityArg,
        titleToUse,
        settings,
        (pct, text, speedMb) => {
          setDownloadProgress(pct);
          setDownloadStatusText(text);
          if (typeof speedMb === 'number' && speedMb >= 0) {
            setDownloadSpeedMb(speedMb);
          }
        },
        {
          cachedVideoInfo: videoInfo,
          signal: downloadController.signal,
        }
      );

    try {
      let fileName: string;
      let usedQuality = effectiveQuality;
      try {
        fileName = await runDownload(effectiveQuality);
      } catch (firstErr: any) {
        const isFormatClientError =
          firstErr instanceof OmniDropNetworkError &&
          firstErr.code === 'HTTP_CLIENT_ERROR' &&
          (firstErr.status === 400 || firstErr.status === 404 || firstErr.status === 422);
        if (isFormatClientError && fallbackAllowed && effectiveQuality !== 'best' && effectiveQuality !== 'audio') {
          usedQuality = 'best';
          setDownloadStatusText('Using best available quality...');
          fileName = await runDownload('best');
        } else {
          throw firstErr;
        }
      }

      if (settings.notifyDownloadFinish !== false) {
        try {
          await VideoDownloader.showDownloadNotification({
            title: 'Download complete',
            message: `${titleToUse.substring(0, 40)} saved to gallery`,
          });
        } catch {}
      }

      onDownloadCompleted({
        url: targetUrl,
        title: titleToUse,
        thumbnail: thumbToUse,
        uploader: uploaderToUse,
        duration: durationToUse,
        quality: usedQuality,
        platform: platformToUse,
        fileName,
      });

      setSuccessMessage(`Saved ${fileName}`);
    } catch (err: any) {
      if (isCancelledError(err) || downloadController.signal.aborted) {
        setErrorMessage(null);
        setDownloadStatusText('Cancelled');
      } else {
        const msg = err?.message || 'Download failed. Please check your internet connection.';
        setErrorMessage(msg);
        if (settings.notifyDownloadFail !== false) {
          try {
            await VideoDownloader.showDownloadFailedNotification({
              title: 'Download failed',
              message: msg.substring(0, 120),
            });
          } catch {}
        }
      }
    } finally {
      if (activeAbortRef.current === downloadController) {
        activeAbortRef.current = null;
      }
      activeDownloadUrlRef.current = '';
      setIsDownloading(false);
      setDownloadSpeedMb(0);
    }
  };

  const handlePlayExisting = async (uri: string, title: string) => {
    try {
      const res = await VideoDownloader.playVideo({ uri, title });
      if (!res?.started) {
        setErrorMessage('Video playback opens in the native Android player.');
      }
    } catch (e: any) {
      setErrorMessage(e?.message || 'Unable to open video player.');
    }
  };

  const handleRetryFailedItem = async (item: FailedDownloadItem) => {
    setFailedModalOpen(false);
    setInputUrl(item.url);
    if (isNative) {
      try {
        await VideoDownloader.retryFailedLink({ id: item.id });
      } catch {
        inspectUrl(item.url);
      }
    } else {
      inspectUrl(item.url);
    }
  };

  const handleCopyFailed = async (item: FailedDownloadItem) => {
    try {
      await navigator.clipboard.writeText(item.url);
      setCopiedFailedId(item.id);
      setTimeout(() => setCopiedFailedId(null), 2000);
    } catch {}
  };

  const handleDeleteFailed = async (id: string) => {
    try {
      await VideoDownloader.removeFailedLink({ id });
      loadFailedLinks();
    } catch {}
  };

  const handleClearAllFailed = async () => {
    try {
      await VideoDownloader.clearFailedLinks();
      setFailedLinks([]);
      setFailedModalOpen(false);
    } catch {}
  };

  const handleRetryAllFailed = async () => {
    if (failedLinks.length === 0) return;
    setFailedModalOpen(false);
    for (const item of failedLinks) {
      try {
        await VideoDownloader.retryFailedLink({ id: item.id });
      } catch {}
    }
    setTimeout(loadFailedLinks, 1000);
  };

  const formatFailedTime = (timestamp: number) => {
    if (!timestamp) return '';
    const diff = Date.now() - timestamp;
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'Just now';
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    return `${days}d ago`;
  };

  return (
    <div className="space-y-4 pb-28">
      {/* Duplicate Alert Dialog */}
      {duplicateDialog && duplicateDialog.open && (
        <div className="vis-surface p-4 rounded-2xl space-y-3 animate-fade-in">
          <div className="space-y-1">
            <h3 className="text-sm font-bold text-white">Already downloaded</h3>
            <p className="text-xs text-neutral-400">
              This video is already saved in your library:
            </p>
          </div>
          <div className="text-xs text-neutral-200 p-2.5 rounded-xl bg-[#1c1c1c] truncate">
            {duplicateDialog.fileName || duplicateDialog.title}
          </div>
          <div className="flex items-center gap-2.5 pt-1">
            <button
              type="button"
              onClick={() => handlePlayExisting(duplicateDialog.uri, duplicateDialog.title)}
              className="vis-btn flex-1 py-2.5 rounded-xl text-xs flex items-center justify-center gap-1.5"
            >
              <Play className="w-3.5 h-3.5 fill-current" />
              <span>Play Now</span>
            </button>
            <button
              type="button"
              onClick={() => handleStartDownload(true)}
              className="vis-btn-secondary flex-1 py-2.5 rounded-xl text-xs flex items-center justify-center gap-1.5"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Download Again</span>
            </button>
          </div>
        </div>
      )}

      {/* Main Paste Link Card */}
      <div className="vis-surface rounded-2xl p-4 space-y-4">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="text-base font-bold text-white">Download Media</h2>
            <p className="text-xs text-neutral-400 mt-0.5">
              TikTok, YouTube, Instagram &amp; Facebook
            </p>
          </div>

          {failedLinks.length > 0 && (
            <button
              type="button"
              onClick={() => setFailedModalOpen(true)}
              className="px-3 py-1.5 rounded-full text-xs font-medium bg-red-500/15 text-red-300 border border-red-500/30 flex items-center gap-1.5 shrink-0 tabular-nums"
            >
              <AlertCircle className="w-3.5 h-3.5" />
              <span>{failedLinks.length} failed</span>
            </button>
          )}
        </div>

        {/* Link Input & Paste Button */}
        <div className="flex items-center gap-2">
          <div className="relative flex-1 min-w-0">
            <input
              type="text"
              value={inputUrl}
              onChange={(e) => setInputUrl(e.target.value)}
              placeholder="Paste link here..."
              className="vis-input w-full rounded-xl px-3.5 py-3 pr-14 text-sm placeholder:text-neutral-500"
            />
            {inputUrl && (
              <button
                type="button"
                onClick={handleClear}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-neutral-400 hover:text-white px-1 py-1"
              >
                Clear
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={handlePaste}
            className="vis-btn-secondary px-4 py-3 rounded-xl flex items-center gap-1.5 text-sm shrink-0"
            title="Paste link from clipboard"
          >
            <Clipboard className="w-4 h-4 text-accent" />
            <span>Paste</span>
          </button>
        </div>

        {/* Quality Selector */}
        {(!videoInfo || videoInfo.type !== 'photo') && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-neutral-400">
                Quality
              </span>
              {settings.dataSaver && isMobileData && (selectedQuality === 'best' || selectedQuality === '1080p') && (
                <span className="text-[11px] text-amber-300">
                  Data Saver: limited to 720p on mobile data
                </span>
              )}
            </div>
            <div className="grid grid-cols-4 gap-1.5 p-1 bg-[#1b1b1b] rounded-xl border border-white/[0.06]">
              {QUALITY_OPTIONS.map((q) => {
                const isSelected = selectedQuality === q.id;
                return (
                  <button
                    key={q.id}
                    type="button"
                    onClick={() => setSelectedQuality(q.id)}
                    className={`py-2 px-1 rounded-lg text-center text-xs font-medium transition whitespace-nowrap ${
                      isSelected
                        ? 'bg-accent text-white font-semibold'
                        : 'text-neutral-400 hover:text-neutral-200'
                    }`}
                  >
                    {q.label}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Primary Download CTA */}
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              if (!videoInfo && inputUrl.trim()) {
                inspectUrl();
              } else {
                handleStartDownload();
              }
            }}
            disabled={isLoadingInfo || isDownloading}
            className="vis-btn flex-1 py-3.5 rounded-xl flex items-center justify-center gap-2 text-sm disabled:opacity-50"
          >
            {isLoadingInfo ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span className="truncate">{inlineStatus || 'Checking link...'}</span>
              </>
            ) : isDownloading ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>{videoInfo?.type === 'photo' ? 'Saving photos...' : 'Downloading...'}</span>
              </>
            ) : (
              <>
                {videoInfo?.type === 'photo' ? <Images className="w-4 h-4" /> : <Download className="w-4 h-4" />}
                <span>
                  {videoInfo
                    ? videoInfo.type === 'photo'
                      ? 'Save Photos'
                      : 'Download Video'
                    : 'Download'}
                </span>
              </>
            )}
          </button>
          {(isLoadingInfo || isDownloading) && (
            <button
              type="button"
              onClick={handleCancelActive}
              className="vis-btn-secondary px-3.5 py-3.5 rounded-xl text-xs font-medium text-neutral-300 hover:text-white shrink-0"
              aria-label="Cancel"
            >
              Cancel
            </button>
          )}
        </div>

        {/* Feedback banners */}
        {errorMessage && (
          <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/30 flex items-start gap-2.5 text-xs text-red-200 animate-fade-in">
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
            <span className="leading-snug">{errorMessage}</span>
          </div>
        )}

        {successMessage && (
          <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex items-start gap-2.5 text-xs text-emerald-200 animate-fade-in">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
            <span className="leading-snug">{successMessage}</span>
          </div>
        )}
      </div>

      {/* Preview & Progress Card */}
      {(videoInfo || isDownloading) && (
        <div className="vis-surface rounded-2xl p-4 space-y-3.5 animate-fade-in">
          <div className="flex gap-3.5 items-center">
            <div className="relative w-20 h-24 rounded-xl overflow-hidden bg-neutral-900 shrink-0">
              <MediaThumbnail
                src={videoInfo?.thumbnail}
                alt={videoInfo?.title || 'Media preview'}
                mediaType={videoInfo?.type === 'photo' ? 'photo' : selectedQuality === 'audio' ? 'audio' : 'video'}
                iconClassName="w-6 h-6"
              />

              {videoInfo && videoInfo.duration > 0 && (
                <span className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded bg-black/75 text-[10px] font-medium text-white tabular-nums">
                  {formatDuration(videoInfo.duration)}
                </span>
              )}
              {videoInfo?.type === 'photo' && videoInfo.imageCount && (
                <span className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded bg-black/75 text-[10px] font-medium text-white tabular-nums">
                  {videoInfo.imageCount} photos
                </span>
              )}
            </div>

            <div className="flex-1 min-w-0 space-y-1">
              <h4 className="font-semibold text-sm text-white line-clamp-2 leading-snug">
                {videoInfo?.title || 'Preparing download...'}
              </h4>
              <p className="text-xs text-neutral-400 truncate">
                {videoInfo?.uploader || 'Creator'}
              </p>
              <div className="flex items-center gap-2 pt-1 text-xs text-neutral-400">
                <span>{formatPlatformLabel(videoInfo?.platform)}</span>
                <span>•</span>
                <span>
                  {videoInfo?.type === 'photo'
                    ? 'Photo post'
                    : selectedQuality === 'audio'
                    ? 'Audio (MP3)'
                    : selectedQuality === 'best'
                    ? 'Best quality'
                    : selectedQuality}
                </span>
              </div>
            </div>
          </div>

          {isDownloading && (
            <div className="space-y-2 pt-1">
              <div className="flex items-center justify-between text-xs">
                <span className="text-neutral-300 truncate pr-2">{downloadStatusText}</span>
                <span className="text-accent font-semibold tabular-nums whitespace-nowrap">
                  {downloadProgress}%{downloadSpeedMb > 0 ? ` · ${downloadSpeedMb.toFixed(1)} MB/s` : ''}
                </span>
              </div>
              <div className="w-full h-1.5 rounded-full bg-neutral-800 overflow-hidden">
                <div
                  className="h-full rounded-full bg-accent transition-all duration-200"
                  style={{ width: `${Math.min(100, Math.max(4, downloadProgress))}%` }}
                />
              </div>
            </div>
          )}
        </div>
      )}

      {/* Recent Downloads */}
      <div className="space-y-2.5 pt-1">
        <div className="flex items-center justify-between px-1">
          <h3 className="text-sm font-semibold text-white">Recent Downloads</h3>
          {recentDownloads.length > 0 && (
            <span className="text-xs text-neutral-500 tabular-nums">
              {Math.min(3, recentDownloads.length)} recent
            </span>
          )}
        </div>

        {recentDownloads.length === 0 ? (
          <EmptyState
            compact
            icon={Film}
            title="No downloads yet"
            message="Paste a link from TikTok, YouTube, Instagram, or Facebook above to download."
          />
        ) : (
          <div className="space-y-2">
            {recentDownloads.slice(0, 3).map((item) => (
              <div
                key={item.id}
                onClick={() => handlePlayExisting(item.fileUri || item.url, item.title)}
                className="vis-card p-2.5 rounded-2xl flex items-center justify-between gap-3 cursor-pointer"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-12 h-12 rounded-xl bg-neutral-900 overflow-hidden shrink-0">
                    <MediaThumbnail
                      src={item.thumbnail}
                      alt={item.title}
                      mediaType={item.quality === 'photo' ? 'photo' : item.quality === 'audio' ? 'audio' : 'video'}
                      iconClassName="w-5 h-5"
                    />
                  </div>
                  <div className="min-w-0">
                    <h5 className="text-sm font-medium text-white truncate">
                      {item.title}
                    </h5>
                    <div className="text-xs text-neutral-400 flex items-center gap-1.5 mt-0.5">
                      <span>{formatPlatformLabel(item.platform)}</span>
                      <span>•</span>
                      <span>{item.quality === 'audio' ? 'Audio' : item.quality.toUpperCase()}</span>
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handlePlayExisting(item.fileUri || item.url, item.title);
                  }}
                  className="w-10 h-10 rounded-full bg-[#242424] flex items-center justify-center text-accent shrink-0"
                  aria-label="Play"
                >
                  <Play className="w-4 h-4 fill-current ml-0.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Failed Downloads Recovery Modal */}
      {failedModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4 animate-fade-in">
          <div className="w-full max-w-lg max-h-[85vh] bg-[#141414] border border-white/[0.1] rounded-t-2xl sm:rounded-2xl flex flex-col overflow-hidden shadow-2xl">
            <div className="p-4 border-b border-white/[0.08] flex items-center justify-between">
              <div className="min-w-0">
                <h3 className="text-base font-bold text-white">Failed Downloads</h3>
                <p className="text-xs text-neutral-400 tabular-nums">
                  {failedLinks.length} failed download{failedLinks.length === 1 ? '' : 's'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setFailedModalOpen(false)}
                className="w-9 h-9 rounded-full flex items-center justify-center text-neutral-400 hover:text-white hover:bg-white/[0.06]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {failedLinks.length > 0 && (
              <div className="p-3 border-b border-white/[0.08] flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleRetryAllFailed}
                  className="vis-btn flex-1 py-2.5 rounded-xl text-xs flex items-center justify-center gap-1.5"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Retry All ({failedLinks.length})</span>
                </button>
                <button
                  type="button"
                  onClick={handleClearAllFailed}
                  className="vis-btn-secondary px-3.5 py-2.5 rounded-xl text-xs text-red-400 flex items-center gap-1.5"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Clear All</span>
                </button>
              </div>
            )}

            <div className="p-3 overflow-y-auto space-y-2.5 flex-1 max-h-[55vh]">
              {failedLinks.length === 0 ? (
                <EmptyState
                  compact
                  tone="emerald"
                  icon={CheckCircle2}
                  title="No failed downloads"
                  message="All downloads finished without errors."
                />
              ) : (
                failedLinks.map((item) => (
                  <div
                    key={item.id}
                    className="p-3.5 rounded-2xl bg-[#1b1b1b] border border-white/[0.06] space-y-2.5"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 text-xs text-neutral-400 mb-1">
                        <span className="font-medium text-neutral-300">{formatPlatformLabel(item.platform)}</span>
                        <span>•</span>
                        <span>{formatFailedTime(item.failedAt)}</span>
                      </div>
                      <h4 className="text-sm font-semibold text-white truncate">
                        {item.title && item.title !== 'video' ? item.title : item.url}
                      </h4>
                      <div className="text-xs text-neutral-500 truncate mt-0.5">
                        {item.url}
                      </div>
                    </div>

                    <div className="px-3 py-2 rounded-xl bg-red-500/10 text-red-300 text-xs flex items-center gap-2">
                      <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">{item.reason || 'Download failed'}</span>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleRetryFailedItem(item)}
                        className="vis-btn flex-1 py-2 rounded-xl text-xs flex items-center justify-center gap-1.5"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>Retry</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleCopyFailed(item)}
                        className="vis-btn-secondary px-3 py-2 rounded-xl text-xs flex items-center gap-1.5"
                      >
                        {copiedFailedId === item.id ? (
                          <>
                            <Check className="w-3.5 h-3.5 text-accent" />
                            <span className="text-accent">Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteFailed(item.id)}
                        className="vis-btn-secondary p-2 rounded-xl text-neutral-400 hover:text-red-400 shrink-0"
                        title="Delete"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* Mobile Data Warning Modal */}
      {mobileDataConfirm && mobileDataConfirm.open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-fade-in">
          <div className="w-full max-w-sm rounded-2xl bg-[#161616] border border-white/[0.1] p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-white">Large Mobile Data Download</h3>
              <button
                type="button"
                onClick={() => setMobileDataConfirm(null)}
                className="w-8 h-8 rounded-full flex items-center justify-center text-neutral-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-xs text-neutral-300 leading-relaxed">
              You are on mobile data. This file is{' '}
              <strong className="text-white tabular-nums">{mobileDataConfirm.sizeMb.toFixed(1)} MB</strong>, which is above your{' '}
              <strong className="text-white tabular-nums">{settings.mobileDataPromptMb} MB</strong> alert threshold. Download anyway?
            </p>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setMobileDataConfirm(null)}
                className="vis-btn-secondary px-4 py-2.5 rounded-xl text-xs"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  const wasForce = mobileDataConfirm.force;
                  setMobileDataConfirm(null);
                  handleStartDownload(wasForce, true);
                }}
                className="vis-btn px-4 py-2.5 rounded-xl text-xs"
              >
                Download Anyway
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
