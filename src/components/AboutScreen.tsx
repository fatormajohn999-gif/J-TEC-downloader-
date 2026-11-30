import React, { useState, useCallback, useEffect } from 'react';
import {
  BookOpen,
  ShieldCheck,
  User,
  ChevronRight,
  ArrowLeft,
  Sparkles,
  ExternalLink,
  Mail,
  Music,
  Bot,
  BarChart3,
  TrendingUp,
  HardDrive,
  Film,
  Camera,
  CheckCircle2,
  RefreshCw,
} from 'lucide-react';
import { VideoDownloader } from '../plugins/videoDownloader';
import { AppUpdateInfo, DownloadStatsData } from '../types';
import { EmptyState } from './EmptyState';
import { GITHUB_REPO } from '../services/updateService';

type SubScreen = 'whatsnew' | 'guide' | 'privacy' | 'developer' | 'stats' | null;

interface AboutScreenProps {
  latestRelease?: AppUpdateInfo | null;
  hasUnreadWhatsNew?: boolean;
  onMarkWhatsNewSeen?: (tagName: string) => void;
  onRefreshRelease?: () => Promise<any>;
  onOpenDeveloperOptions?: () => void;
}

export const AboutScreen: React.FC<AboutScreenProps> = ({
  latestRelease = null,
  hasUnreadWhatsNew = false,
  onMarkWhatsNewSeen,
  onRefreshRelease,
  onOpenDeveloperOptions,
}) => {
  const [activeSubScreen, setActiveSubScreen] = useState<SubScreen>(null);
  const [isRefreshingRelease, setIsRefreshingRelease] = useState(false);
  const [appVersion, setAppVersion] = useState<{ versionName: string; versionCode: number }>({
    versionName: '1.0.0',
    versionCode: 1,
  });
  const [stats, setStats] = useState<DownloadStatsData | null>(null);
  const [isLoadingStats, setIsLoadingStats] = useState(false);

  // 7-tap developer trigger state
  const [versionTapCount, setVersionTapCount] = useState(0);
  const [tapHint, setTapHint] = useState<string | null>(null);

  useEffect(() => {
    VideoDownloader.getAppVersion()
      .then((ver) => {
        if (ver?.versionCode) setAppVersion(ver);
      })
      .catch(() => {});
  }, []);

  // Reset tap counter after 3 seconds of inactivity
  useEffect(() => {
    if (versionTapCount === 0) return;
    const t = setTimeout(() => {
      setVersionTapCount(0);
      setTapHint(null);
    }, 3000);
    return () => clearTimeout(t);
  }, [versionTapCount]);

  const handleVersionTap = () => {
    const nextCount = versionTapCount + 1;
    if (nextCount >= 7) {
      setVersionTapCount(0);
      setTapHint(null);
      if (onOpenDeveloperOptions) onOpenDeveloperOptions();
      return;
    }
    setVersionTapCount(nextCount);
    if (nextCount >= 3) {
      const remaining = 7 - nextCount;
      setTapHint(`Tap ${remaining} more time${remaining === 1 ? '' : 's'} for developer options`);
    }
  };

  const loadStats = useCallback(async () => {
    setIsLoadingStats(true);
    try {
      const res = await VideoDownloader.getDownloadStats();
      if (res && res.totalDownloads > 0) {
        setStats(res);
      } else {
        const [vRes, pRes] = await Promise.all([
          VideoDownloader.getVideoLibrary().catch(() => ({ videos: [] })),
          VideoDownloader.getPhotoLibrary().catch(() => ({ photos: [] })),
        ]);
        const videos = vRes?.videos || [];
        const photos = pRes?.photos || [];
        const total = videos.length + photos.length;
        const totalBytes =
          videos.reduce((acc: number, v: any) => acc + (v.size || 0), 0) +
          photos.reduce((acc: number, p: any) => acc + (p.size || 0), 0);

        const split: Record<string, number> = {};
        for (const v of videos) {
          const p = v.platform || 'Other';
          split[p] = (split[p] || 0) + 1;
        }
        for (const p of photos) {
          const plat = p.platform || 'TikTok';
          split[plat] = (split[plat] || 0) + 1;
        }

        const historyMap = new Map<string, { count: number; bytes: number }>();
        const today = new Date();
        for (let i = 13; i >= 0; i--) {
          const d = new Date(today);
          d.setDate(today.getDate() - i);
          const ds = d.toISOString().split('T')[0];
          historyMap.set(ds, { count: 0, bytes: 0 });
        }
        for (const v of videos) {
          if (v.dateAdded) {
            const ds = new Date(v.dateAdded).toISOString().split('T')[0];
            if (historyMap.has(ds)) {
              const cur = historyMap.get(ds)!;
              cur.count += 1;
              cur.bytes += v.size || 0;
            }
          }
        }
        for (const p of photos) {
          if (p.dateAdded) {
            const ds = new Date(p.dateAdded).toISOString().split('T')[0];
            if (historyMap.has(ds)) {
              const cur = historyMap.get(ds)!;
              cur.count += 1;
              cur.bytes += p.size || 0;
            }
          }
        }

        const dailyStats: Array<{ date: string; downloads: number; bytes: number }> = [];
        for (const [date, val] of historyMap.entries()) {
          dailyStats.push({ date, downloads: val.count, bytes: val.bytes });
        }

        setStats({
          totalDownloads: total,
          totalBytes,
          videoCount: videos.length,
          photoCount: photos.length,
          failedCount: 0,
          platformCounts: split,
          dailyStats,
          busiestDay: 'Today',
          averageBytes: total > 0 ? Math.round(totalBytes / total) : 0,
          successRate: total > 0 ? 100 : 0,
        });
      }
    } finally {
      setIsLoadingStats(false);
    }
  }, []);

  useEffect(() => {
    if (activeSubScreen === 'stats') {
      loadStats();
    } else if (activeSubScreen === 'whatsnew' && latestRelease?.tagName && onMarkWhatsNewSeen) {
      onMarkWhatsNewSeen(latestRelease.tagName);
    }
  }, [activeSubScreen, loadStats, latestRelease?.tagName, onMarkWhatsNewSeen]);

  const formatStatsBytes = (bytes: number) => {
    if (!bytes || bytes === 0) return '0 B';
    const mb = bytes / (1024 * 1024);
    if (mb < 1) return `${(bytes / 1024).toFixed(1)} KB`;
    if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
    return `${mb.toFixed(1)} MB`;
  };

  const menuItems = [
    {
      id: 'whatsnew' as SubScreen,
      title: "What's New",
      subtitle: latestRelease?.tagName
        ? `Release notes for ${latestRelease.tagName}`
        : 'Latest release notes and updates',
      icon: Sparkles,
      unread: hasUnreadWhatsNew,
    },
    {
      id: 'guide' as SubScreen,
      title: 'How to Use',
      subtitle: 'Quick guide for downloading, playing, and organizing media',
      icon: BookOpen,
    },
    {
      id: 'stats' as SubScreen,
      title: 'Download Summary',
      subtitle: 'Saved clips, storage volume, and recent download activity',
      icon: BarChart3,
    },
    {
      id: 'privacy' as SubScreen,
      title: 'Privacy Policy',
      subtitle: 'Zero ads, local device storage, and permissions overview',
      icon: ShieldCheck,
    },
    {
      id: 'developer' as SubScreen,
      title: 'About the Creator',
      subtitle: 'JTech • Independent software developer',
      icon: User,
    },
  ];

  // WHAT'S NEW
  if (activeSubScreen === 'whatsnew') {
    const publishedDate = latestRelease?.publishedAt
      ? new Date(latestRelease.publishedAt).toLocaleDateString(undefined, {
          year: 'numeric',
          month: 'short',
          day: 'numeric',
        })
      : '';

    const handleFetchLatest = async () => {
      if (!onRefreshRelease) return;
      setIsRefreshingRelease(true);
      try {
        const res = await onRefreshRelease();
        if (res?.updateInfo?.tagName && onMarkWhatsNewSeen) {
          onMarkWhatsNewSeen(res.updateInfo.tagName);
        }
      } finally {
        setIsRefreshingRelease(false);
      }
    };

    return (
      <div className="space-y-4 pb-28 animate-fade-in">
        <div className="flex items-center justify-between pb-2 border-b border-white/[0.08]">
          <button
            type="button"
            onClick={() => setActiveSubScreen(null)}
            className="flex items-center gap-1.5 text-sm font-semibold text-accent"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back</span>
          </button>
          <span className="text-sm font-semibold text-white">What&apos;s New</span>
          <div className="w-10" />
        </div>

        {!latestRelease ? (
          <div className="space-y-3">
            <EmptyState
              icon={Sparkles}
              title="No release notes loaded"
              message="Check for the latest J-TEC Downloader release notes."
            />
            {onRefreshRelease && (
              <button
                type="button"
                onClick={handleFetchLatest}
                disabled={isRefreshingRelease}
                className="vis-btn w-full py-3 rounded-xl text-xs flex items-center justify-center gap-2"
              >
                <RefreshCw className={`w-4 h-4 ${isRefreshingRelease ? 'animate-spin' : ''}`} />
                <span>{isRefreshingRelease ? 'Checking...' : 'Check Release Notes'}</span>
              </button>
            )}
          </div>
        ) : (
          <div className="vis-surface rounded-2xl p-4 space-y-3">
            <div className="flex items-center justify-between gap-2 pb-2 border-b border-white/[0.06]">
              <div>
                <h3 className="text-base font-bold text-white">{latestRelease.tagName || 'Latest Release'}</h3>
                {publishedDate && <p className="text-xs text-neutral-400">{publishedDate}</p>}
              </div>
              {onRefreshRelease && (
                <button
                  type="button"
                  onClick={handleFetchLatest}
                  disabled={isRefreshingRelease}
                  className="vis-btn-secondary px-3 py-1.5 rounded-xl text-xs flex items-center gap-1.5"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isRefreshingRelease ? 'animate-spin' : ''}`} />
                  <span>Refresh</span>
                </button>
              )}
            </div>

            <div className="p-3.5 rounded-xl bg-[#1a1a1a] text-xs text-neutral-200 whitespace-pre-wrap leading-relaxed max-h-[55vh] overflow-y-auto">
              {latestRelease.releaseNotes || 'Bug fixes and performance improvements.'}
            </div>

            <div className="flex items-center justify-between pt-1 text-xs">
              <span className="text-neutral-400 tabular-nums">Installed: v1.0.{appVersion.versionCode}</span>
              <a
                href={`https://github.com/${GITHUB_REPO}/releases/latest`}
                target="_blank"
                rel="noopener noreferrer"
                className="text-accent font-semibold flex items-center gap-1"
              >
                <span>View Release</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </a>
            </div>
          </div>
        )}
      </div>
    );
  }

  // HOW TO USE
  if (activeSubScreen === 'guide') {
    return (
      <div className="space-y-4 pb-28 animate-fade-in">
        <div className="flex items-center justify-between pb-2 border-b border-white/[0.08]">
          <button
            type="button"
            onClick={() => setActiveSubScreen(null)}
            className="flex items-center gap-1.5 text-sm font-semibold text-accent"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back</span>
          </button>
          <span className="text-sm font-semibold text-white">How to Use</span>
          <div className="w-10" />
        </div>

        <div className="space-y-3">
          {[
            {
              title: '1. Paste a link',
              body: 'Copy any public video or photo post link from TikTok, YouTube, Instagram, or Facebook. Open the Download tab and tap Paste.',
            },
            {
              title: '2. Share directly from other apps',
              body: 'Tap Share inside any supported social app and pick J-TEC Downloader to load and save the media right away.',
            },
            {
              title: '3. Floating quick-download button',
              body: 'Turn on the floating quick-download button in Settings → Downloads to grab videos in the background without switching apps.',
            },
            {
              title: '4. Built-in player & organizer',
              body: 'Browse all downloaded videos and photos by date, organize playlists in Collections, rename files, or extract MP3 audio.',
            },
          ].map((step) => (
            <div key={step.title} className="vis-surface rounded-2xl p-4 space-y-1.5">
              <h3 className="text-sm font-bold text-white">{step.title}</h3>
              <p className="text-xs text-neutral-300 leading-relaxed">{step.body}</p>
            </div>
          ))}
        </div>
      </div>
    );
  }

  // DOWNLOAD SUMMARY
  if (activeSubScreen === 'stats') {
    const maxDailyDownloads = stats
      ? Math.max(...(stats.dailyStats || []).map((d) => d.downloads), 1)
      : 1;

    return (
      <div className="space-y-4 pb-28 animate-fade-in">
        <div className="flex items-center justify-between pb-2 border-b border-white/[0.08]">
          <button
            type="button"
            onClick={() => setActiveSubScreen(null)}
            className="flex items-center gap-1.5 text-sm font-semibold text-accent"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back</span>
          </button>
          <span className="text-sm font-semibold text-white">Download Summary</span>
          <div className="w-10" />
        </div>

        {isLoadingStats && !stats ? (
          <div className="vis-surface p-8 text-center rounded-2xl text-xs text-neutral-400">
            Loading summary...
          </div>
        ) : !stats || stats.totalDownloads === 0 ? (
          <EmptyState
            icon={BarChart3}
            title="No downloads yet"
            message="Your saved videos, photos, and recent activity will appear here."
          />
        ) : (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-2.5">
              <div className="vis-surface p-3.5 rounded-2xl space-y-1">
                <div className="flex items-center justify-between text-xs text-neutral-400">
                  <span>Total saved</span>
                  <HardDrive className="w-4 h-4 text-accent" />
                </div>
                <div className="text-xl font-bold text-white tabular-nums">{stats.totalDownloads}</div>
              </div>
              <div className="vis-surface p-3.5 rounded-2xl space-y-1">
                <div className="flex items-center justify-between text-xs text-neutral-400">
                  <span>Storage used</span>
                  <TrendingUp className="w-4 h-4 text-emerald-400" />
                </div>
                <div className="text-xl font-bold text-accent tabular-nums">{formatStatsBytes(stats.totalBytes)}</div>
              </div>
              <div className="vis-surface p-3.5 rounded-2xl space-y-1">
                <div className="flex items-center justify-between text-xs text-neutral-400">
                  <span>Videos / Photos</span>
                  <div className="flex items-center gap-1">
                    <Film className="w-3.5 h-3.5 text-accent" />
                    <Camera className="w-3.5 h-3.5 text-neutral-300" />
                  </div>
                </div>
                <div className="text-base font-bold text-white tabular-nums">
                  {stats.videoCount} videos · {stats.photoCount} photos
                </div>
              </div>
              <div className="vis-surface p-3.5 rounded-2xl space-y-1">
                <div className="flex items-center justify-between text-xs text-neutral-400">
                  <span>Success rate</span>
                  <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                </div>
                <div className="text-xl font-bold text-emerald-400 tabular-nums">{stats.successRate.toFixed(0)}%</div>
              </div>
            </div>

            <div className="vis-surface rounded-2xl p-4 space-y-3">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-white">Last 14 days</span>
                <span className="text-neutral-400 tabular-nums">Peak: {maxDailyDownloads}</span>
              </div>
              <div className="h-24 flex items-end justify-between gap-1 border-b border-white/[0.06] pb-1">
                {stats.dailyStats.map((d, idx) => {
                  const pct = maxDailyDownloads > 0 ? (d.downloads / maxDailyDownloads) * 100 : 0;
                  return (
                    <div key={idx} className="flex-1 flex flex-col items-center h-full justify-end">
                      <div
                        style={{ height: `${Math.max(pct, d.downloads > 0 ? 10 : 3)}%` }}
                        className={`w-full rounded-t ${d.downloads > 0 ? 'bg-accent' : 'bg-neutral-800'}`}
                      />
                    </div>
                  );
                })}
              </div>
              <div className="flex justify-between text-[10px] text-neutral-500">
                <span>{stats.dailyStats[0]?.date.slice(5) || '14d ago'}</span>
                <span>Today</span>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  // PRIVACY POLICY
  if (activeSubScreen === 'privacy') {
    return (
      <div className="space-y-4 pb-28 animate-fade-in">
        <div className="flex items-center justify-between pb-2 border-b border-white/[0.08]">
          <button
            type="button"
            onClick={() => setActiveSubScreen(null)}
            className="flex items-center gap-1.5 text-sm font-semibold text-accent"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back</span>
          </button>
          <span className="text-sm font-semibold text-white">Privacy Policy</span>
          <div className="w-10" />
        </div>

        <div className="vis-surface rounded-2xl p-4 space-y-4 text-xs text-neutral-300 leading-relaxed">
          <div>
            <h4 className="font-bold text-white mb-1 text-sm">No Ads &amp; No Tracking</h4>
            <p>
              J-TEC Downloader has no user accounts, no advertising networks, and no analytics trackers.
            </p>
          </div>
          <div>
            <h4 className="font-bold text-white mb-1 text-sm">Local Storage Only</h4>
            <p>
              Downloaded videos, photos, and audio are saved directly to your device folders (<code className="text-accent">Movies/OmniDrop</code>, <code className="text-accent">Pictures/OmniDrop</code>, and <code className="text-accent">Music/OmniDrop</code>). Nothing is uploaded to cloud storage.
            </p>
          </div>
          <div>
            <h4 className="font-bold text-white mb-1 text-sm">Clipboard Privacy</h4>
            <p>
              Clipboard content is only checked when you open the app with clipboard detection enabled or tap Paste.
            </p>
          </div>
          <div className="pt-2 border-t border-white/[0.06] flex items-center justify-between">
            <span className="text-neutral-400">Questions?</span>
            <a href="mailto:fatormajohn64@gmail.com" className="text-accent font-medium flex items-center gap-1">
              <Mail className="w-3.5 h-3.5" />
              <span>fatormajohn64@gmail.com</span>
            </a>
          </div>
        </div>
      </div>
    );
  }

  // ABOUT THE CREATOR
  if (activeSubScreen === 'developer') {
    return (
      <div className="space-y-4 pb-28 animate-fade-in">
        <div className="flex items-center justify-between pb-2 border-b border-white/[0.08]">
          <button
            type="button"
            onClick={() => setActiveSubScreen(null)}
            className="flex items-center gap-1.5 text-sm font-semibold text-accent"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back</span>
          </button>
          <span className="text-sm font-semibold text-white">About the Creator</span>
          <div className="w-10" />
        </div>

        <div className="vis-surface rounded-2xl p-5 text-center space-y-3">
          <div className="w-16 h-16 mx-auto rounded-2xl bg-[#1d1d1d] border border-white/[0.08] flex items-center justify-center">
            <span className="font-display font-extrabold text-2xl text-accent">JT</span>
          </div>
          <div>
            <h3 className="font-bold text-base text-white">JTech</h3>
            <p className="text-xs text-neutral-400 mt-0.5">Independent Software Creator · Sierra Leone</p>
          </div>
          <p className="text-xs text-neutral-300 leading-relaxed text-left bg-[#181818] p-3.5 rounded-xl">
            &ldquo;JTech builds fast, practical tools for everyday mobile use without ads or clutter.&rdquo;
          </p>
        </div>

        <div className="space-y-2">
          <div className="vis-surface rounded-2xl p-3.5 flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-pink-500/15 text-pink-400 flex items-center justify-center shrink-0">
              <Music className="w-5 h-5" />
            </div>
            <div>
              <h4 className="font-semibold text-sm text-white">JTEC Music</h4>
              <p className="text-xs text-neutral-400">Lightweight offline music player for Android.</p>
            </div>
          </div>

          <div className="vis-surface rounded-2xl p-3.5 flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-purple-500/15 text-purple-400 flex items-center justify-center shrink-0">
              <Bot className="w-5 h-5" />
            </div>
            <div>
              <h4 className="font-semibold text-sm text-white">Jexa AI</h4>
              <p className="text-xs text-neutral-400">Personal productivity and workflow assistant.</p>
            </div>
          </div>
        </div>

        <div className="vis-surface rounded-2xl p-4 flex items-center justify-between">
          <div>
            <div className="text-sm font-semibold text-white">Contact</div>
            <div className="text-xs text-neutral-400">Feedback &amp; bug reports</div>
          </div>
          <a
            href="mailto:fatormajohn64@gmail.com"
            className="vis-btn-secondary px-3.5 py-2 rounded-xl text-xs text-accent flex items-center gap-1.5"
          >
            <Mail className="w-3.5 h-3.5" />
            <span>Email</span>
          </a>
        </div>
      </div>
    );
  }

  // MAIN ABOUT SCREEN
  return (
    <div className="space-y-4 pb-28">
      <div className="pt-1 px-0.5">
        <h2 className="text-lg font-bold text-white">About</h2>
      </div>

      <div className="space-y-2">
        {menuItems.map((item) => {
          const Icon = item.icon;
          const isUnread = Boolean(item.unread);
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveSubScreen(item.id)}
              className="vis-card w-full p-4 rounded-2xl text-left flex items-center justify-between gap-3"
            >
              <div className="flex items-center gap-3.5 min-w-0">
                <div className="relative w-10 h-10 rounded-xl bg-[#222222] text-accent flex items-center justify-center shrink-0">
                  <Icon className="w-5 h-5" />
                  {isUnread && <span className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-accent" />}
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h3 className="font-semibold text-sm text-white truncate">{item.title}</h3>
                    {isUnread && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-accent text-white font-semibold">
                        New
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-neutral-400 mt-0.5 truncate">{item.subtitle}</p>
                </div>
              </div>
              <ChevronRight className="w-4 h-4 text-neutral-500 shrink-0" />
            </button>
          );
        })}
      </div>

      {/* App Version Row (Tap 7 times to unlock Developer Options) */}
      <button
        type="button"
        onClick={handleVersionTap}
        className="vis-surface w-full rounded-2xl p-4 flex items-center justify-between text-left active:scale-[0.99] transition"
      >
        <div>
          <div className="text-sm font-medium text-white">App Version</div>
          <div className="text-xs text-neutral-400 mt-0.5">J-TEC Downloader for Android</div>
        </div>
        <span className="text-xs font-semibold text-neutral-300 tabular-nums">
          v1.0.{appVersion.versionCode} ({appVersion.versionName})
        </span>
      </button>

      {tapHint && (
        <div className="text-center text-xs text-neutral-400 animate-fade-in">
          {tapHint}
        </div>
      )}
    </div>
  );
};
