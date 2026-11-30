import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  Play,
  Share2,
  Trash2,
  Search,
  Film,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  CopyCheck,
  Edit3,
  CheckSquare,
  Square,
  Star,
  FolderPlus,
  Folder,
  LayoutGrid,
  List,
  MoreVertical,
} from 'lucide-react';
import { VideoLibraryItem, PlatformType, CollectionItem } from '../types';
import { VideoDownloader } from '../plugins/videoDownloader';
import { Capacitor } from '@capacitor/core';
import { EmptyState } from './EmptyState';

interface VideosScreenProps {
  onRefreshTrigger?: number;
}

const STORAGE_VIDEOS_VIEW_MODE = 'omnidrop_videos_view_mode';

export const VideosScreen: React.FC<VideosScreenProps> = ({ onRefreshTrigger }) => {
  const isNative = Capacitor.isNativePlatform();
  const [videos, setVideos] = useState<VideoLibraryItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [hasPermission, setHasPermission] = useState<boolean | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedPlatform, setSelectedPlatform] = useState<string>('all');
  const [viewMode, setViewMode] = useState<'list' | 'grid'>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_VIDEOS_VIEW_MODE);
      return saved === 'list' ? 'list' : 'grid';
    } catch {
      return 'grid';
    }
  });
  const [activeMenuId, setActiveMenuId] = useState<string | null>(null);

  const [favorites, setFavorites] = useState<string[]>([]);
  const [collections, setCollections] = useState<CollectionItem[]>([]);
  const [collectionMenuId, setCollectionMenuId] = useState<string | null>(null);

  const [createCollectionModalOpen, setCreateCollectionModalOpen] = useState(false);
  const [newCollectionName, setNewCollectionName] = useState('');
  const [renameCollectionTarget, setRenameCollectionTarget] = useState<CollectionItem | null>(null);

  const [selectedUris, setSelectedUris] = useState<Set<string>>(new Set());
  const [isMultiSelectMode, setIsMultiSelectMode] = useState(false);
  const pressTimerRef = useRef<NodeJS.Timeout | null>(null);

  const [renameModalVideo, setRenameModalVideo] = useState<VideoLibraryItem | null>(null);
  const [newTitle, setNewTitle] = useState('');
  const [newPlatform, setNewPlatform] = useState<string>('Other');
  const [isRenaming, setIsRenaming] = useState(false);

  const [roboticNotice, setRoboticNotice] = useState<{
    title: string;
    message: string;
    isError?: boolean;
  } | null>(null);
  const [permissionNotice, setPermissionNotice] = useState<string | null>(null);

  const handleSetViewMode = (mode: 'list' | 'grid') => {
    setViewMode(mode);
    try {
      localStorage.setItem(STORAGE_VIDEOS_VIEW_MODE, mode);
    } catch {}
  };

  const getVideoKey = useCallback((v: VideoLibraryItem) => {
    const name = v.fileName || v.title || 'video';
    return `${name}_${v.size || 0}`;
  }, []);

  const loadFavoritesAndCollections = useCallback(async () => {
    try {
      const res = await VideoDownloader.getFavoritesAndCollections();
      if (res) {
        if (Array.isArray(res.favorites)) setFavorites(res.favorites);
        if (Array.isArray(res.collections)) setCollections(res.collections);
      }
    } catch (e) {
      console.warn('Failed to load favorites and collections', e);
    }
  }, []);

  useEffect(() => {
    loadFavoritesAndCollections();
  }, [loadFavoritesAndCollections]);

  const loadLibrary = useCallback(async () => {
    setIsLoading(true);
    try {
      if (isNative) {
        const perm = await VideoDownloader.hasVideoPermission();
        setHasPermission(perm.granted);
        if (!perm.granted) {
          setIsLoading(false);
          return;
        }
      } else {
        setHasPermission(true);
      }

      const res = await VideoDownloader.getVideoLibrary();
      if (res && Array.isArray(res.videos)) {
        setVideos(res.videos);
      }
    } catch (e) {
      console.warn('Failed to load video library', e);
    } finally {
      setIsLoading(false);
    }
  }, [isNative]);

  const handleRequestPermission = async () => {
    try {
      await VideoDownloader.requestVideoPermission();
      setTimeout(loadLibrary, 500);
    } catch (e) {
      console.error(e);
    }
  };

  useEffect(() => {
    loadLibrary();
  }, [loadLibrary, onRefreshTrigger]);

  const handlePlay = async (video: VideoLibraryItem) => {
    try {
      const seen = new Set<string>();
      const dedupedPlaylist: VideoLibraryItem[] = [];
      for (const v of filteredVideos) {
        if (v.uri && !seen.has(v.uri)) {
          seen.add(v.uri);
          dedupedPlaylist.push(v);
        }
      }
      const initialIndex = dedupedPlaylist.findIndex((v) => v.uri === video.uri);
      const playlist = dedupedPlaylist.map((v) => ({
        uri: v.uri,
        title: v.title,
        platform: v.platform,
        fileName: v.fileName,
        size: v.size,
      }));
      await VideoDownloader.playVideo({
        uri: video.uri,
        title: video.title,
        playlist,
        initialIndex: initialIndex >= 0 ? initialIndex : 0,
      });
    } catch (e) {
      console.error('Play error', e);
    }
  };

  const handleShare = async (video: VideoLibraryItem) => {
    try {
      await VideoDownloader.shareVideo({
        uri: video.uri,
        title: video.title,
      });
    } catch (e) {
      console.error('Share error', e);
    }
  };

  const handleDelete = async (video: VideoLibraryItem) => {
    try {
      const res = await VideoDownloader.deleteVideo({ uri: video.uri });
      if (res && (res.deleted || (res.count && res.count > 0))) {
        setVideos((prev) => prev.filter((v) => v.uri !== video.uri));
        await loadLibrary();
      }
    } catch (e) {
      console.error(e);
    }
  };

  const filteredVideos = useMemo(() => {
    return videos.filter((v) => {
      const matchSearch =
        searchQuery.trim() === '' ||
        v.title.toLowerCase().includes(searchQuery.toLowerCase()) ||
        (v.platform && v.platform.toLowerCase().includes(searchQuery.toLowerCase()));

      if (!matchSearch) return false;

      if (selectedPlatform === 'all') return true;
      if (selectedPlatform === 'favorites') {
        return favorites.includes(getVideoKey(v));
      }
      const p = (v.platform || 'other').toLowerCase();
      if (selectedPlatform === 'other') {
        return !['tiktok', 'youtube', 'instagram', 'facebook'].includes(p);
      }
      return p === selectedPlatform.toLowerCase();
    });
  }, [videos, searchQuery, selectedPlatform, favorites, getVideoKey]);

  // Group videos by date (Today, Yesterday, or formatted date like Nov 25, 2026)
  const groupedVideos = useMemo(() => {
    const map = new Map<string, VideoLibraryItem[]>();
    const todayStr = new Date().toDateString();
    const yesterdayStr = new Date(Date.now() - 86400000).toDateString();

    for (const v of filteredVideos) {
      const timestamp = v.dateAdded || Date.now();
      const d = new Date(timestamp);
      const dStr = d.toDateString();
      let groupKey = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
      if (dStr === todayStr) groupKey = 'Today';
      else if (dStr === yesterdayStr) groupKey = 'Yesterday';

      const list = map.get(groupKey) || [];
      list.push(v);
      map.set(groupKey, list);
    }
    return Array.from(map.entries());
  }, [filteredVideos]);

  const handleToggleFavorite = async (video: VideoLibraryItem, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    const key = getVideoKey(video);
    try {
      const res = await VideoDownloader.toggleFavorite({ mediaKey: key });
      setFavorites((prev) =>
        res.isFavorite ? [...prev.filter((k) => k !== key), key] : prev.filter((k) => k !== key)
      );
    } catch (err) {
      console.warn('Failed to toggle favorite', err);
    }
  };

  const formatSize = (bytes: number) => {
    if (!bytes) return '0 B';
    const mb = bytes / (1024 * 1024);
    if (mb < 1) return `${(bytes / 1024).toFixed(1)} KB`;
    if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
    return `${mb.toFixed(1)} MB`;
  };

  const formatDuration = (ms: number) => {
    if (!ms) return '0:00';
    const totalSecs = Math.floor(ms / 1000);
    const mins = Math.floor(totalSecs / 60);
    const secs = totalSecs % 60;
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  };

  const totalSizeBytes = useMemo(() => {
    return videos.reduce((acc, v) => acc + (v.size || 0), 0);
  }, [videos]);

  const platforms = [
    { id: 'all', label: 'All' },
    { id: 'tiktok', label: 'TikTok' },
    { id: 'youtube', label: 'YouTube' },
    { id: 'instagram', label: 'Instagram' },
    { id: 'facebook', label: 'Facebook' },
  ];

  return (
    <div className="space-y-4 pb-28">
      {!isNative && (
        <div className="vis-surface p-3 rounded-xl flex items-center gap-2.5 text-xs text-neutral-300">
          <Sparkles className="w-4 h-4 text-accent shrink-0" />
          <span>Your video library is synced directly with Movies/OmniDrop.</span>
        </div>
      )}

      {isNative && hasPermission === false && (
        <div className="vis-surface p-6 rounded-2xl text-center space-y-4">
          <div className="w-14 h-14 mx-auto rounded-2xl bg-amber-950/60 border border-amber-500/50 flex items-center justify-center text-amber-400">
            <ShieldAlert className="w-7 h-7" />
          </div>
          <div className="space-y-1">
            <h3 className="text-sm font-bold text-white">Permission Required</h3>
            <p className="text-xs text-neutral-400">OmniDrop requires media access to play your saved videos.</p>
          </div>
          <button onClick={handleRequestPermission} className="vis-btn w-full py-2.5 rounded-xl text-xs uppercase">
            Allow Access
          </button>
        </div>
      )}

      {/* Header & Controls */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-sm font-bold text-white">Videos Library</h2>
            <p className="text-xs text-neutral-400">
              {videos.length} clips • {formatSize(totalSizeBytes)}
            </p>
          </div>

          <div className="flex items-center gap-2">
            <div className="flex items-center bg-neutral-900 border border-neutral-800 rounded-lg p-0.5">
              <button
                onClick={() => handleSetViewMode('list')}
                className={`p-1.5 rounded transition ${viewMode === 'list' ? 'bg-accent text-black font-bold' : 'text-neutral-400'}`}
              >
                <List className="w-4 h-4" />
              </button>
              <button
                onClick={() => handleSetViewMode('grid')}
                className={`p-1.5 rounded transition ${viewMode === 'grid' ? 'bg-accent text-black font-bold' : 'text-neutral-400'}`}
              >
                <LayoutGrid className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>

        {/* Search */}
        <div className="relative">
          <Search className="w-4 h-4 text-neutral-500 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search videos..."
            className="vis-input w-full pl-9 pr-8 py-2 rounded-xl text-xs"
          />
          {searchQuery && (
            <button onClick={() => setSearchQuery('')} className="absolute right-3 top-1/2 -translate-y-1/2 text-neutral-400">
              ✕
            </button>
          )}
        </div>

        {/* Filter chips */}
        <div className="flex items-center gap-2 overflow-x-auto pb-1 no-scrollbar text-xs">
          <button
            onClick={() => setSelectedPlatform('all')}
            className={`px-3 py-1.5 rounded-full font-medium whitespace-nowrap transition ${
              selectedPlatform === 'all' ? 'bg-accent text-black' : 'bg-neutral-900 text-neutral-300 border border-neutral-800'
            }`}
          >
            All ({videos.length})
          </button>
          <button
            onClick={() => setSelectedPlatform('favorites')}
            className={`px-3 py-1.5 rounded-full font-medium whitespace-nowrap transition flex items-center gap-1 ${
              selectedPlatform === 'favorites' ? 'bg-amber-500 text-black' : 'bg-neutral-900 text-amber-400 border border-neutral-800'
            }`}
          >
            <Star className="w-3 h-3 fill-current" />
            <span>Favorites ({favorites.length})</span>
          </button>
          {platforms.filter(p => p.id !== 'all').map((p) => (
            <button
              key={p.id}
              onClick={() => setSelectedPlatform(p.id)}
              className={`px-3 py-1.5 rounded-full font-medium whitespace-nowrap transition ${
                selectedPlatform === p.id ? 'bg-accent text-black' : 'bg-neutral-900 text-neutral-300 border border-neutral-800'
              }`}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>

      {isLoading && videos.length === 0 && (
        <div className="grid grid-cols-3 gap-2 animate-pulse">
          {[1, 2, 3, 4, 5, 6].map((i) => (
            <div key={i} className="aspect-[9/16] bg-neutral-900 rounded-xl" />
          ))}
        </div>
      )}

      {!isLoading && filteredVideos.length === 0 && (
        <EmptyState icon={Film} title="No Videos Found" message="Downloaded videos will appear here." />
      )}

      {/* 3-COLUMN GRID VIEW (VISHO style grouped by date) */}
      {viewMode === 'grid' && groupedVideos.length > 0 && (
        <div className="space-y-6">
          {groupedVideos.map(([dateGroup, dateVideos]) => (
            <div key={dateGroup} className="space-y-2.5">
              <h3 className="text-xs font-bold text-neutral-400 uppercase tracking-wider">{dateGroup}</h3>
              <div className="grid grid-cols-3 gap-2">
                {dateVideos.map((video) => {
                  const mediaKey = getVideoKey(video);
                  const isFav = favorites.includes(mediaKey);

                  return (
                    <div
                      key={video.id || video.uri}
                      onClick={() => handlePlay(video)}
                      className="vis-card relative aspect-[9/16] rounded-xl overflow-hidden bg-neutral-950 flex flex-col cursor-pointer group"
                    >
                      {video.thumbnail ? (
                        <img
                          src={video.thumbnail}
                          alt={video.title}
                          className="w-full h-full object-cover group-hover:scale-105 transition duration-300"
                          loading="lazy"
                        />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center text-neutral-700">
                          <Film className="w-8 h-8" />
                        </div>
                      )}

                      <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-transparent to-black/30 pointer-events-none" />

                      {/* Duration badge bottom-left */}
                      {video.durationMs > 0 && (
                        <span className="absolute bottom-2 left-2 px-1.5 py-0.5 rounded bg-black/70 font-mono text-[10px] text-white tabular-nums">
                          {formatDuration(video.durationMs)}
                        </span>
                      )}

                      {/* Minimal 3-dot menu button top-right */}
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveMenuId(activeMenuId === video.uri ? null : video.uri);
                        }}
                        className="absolute top-2 right-2 p-1.5 rounded-full bg-black/60 text-neutral-200 hover:text-white"
                      >
                        <MoreVertical className="w-3.5 h-3.5" />
                      </button>

                      {/* Dropdown Menu */}
                      {activeMenuId === video.uri && (
                        <div
                          onClick={(e) => e.stopPropagation()}
                          className="absolute top-9 right-2 w-32 rounded-xl bg-neutral-950 border border-neutral-800 shadow-xl p-1 z-30 text-xs space-y-1"
                        >
                          <button
                            onClick={() => {
                              setActiveMenuId(null);
                              handleToggleFavorite(video);
                            }}
                            className="w-full px-2.5 py-1.5 rounded text-left flex items-center gap-2 text-neutral-200 hover:bg-neutral-900"
                          >
                            <Star className={`w-3.5 h-3.5 ${isFav ? 'fill-amber-400 text-amber-400' : ''}`} />
                            <span>{isFav ? 'Unfavorite' : 'Favorite'}</span>
                          </button>
                          <button
                            onClick={() => {
                              setActiveMenuId(null);
                              handleShare(video);
                            }}
                            className="w-full px-2.5 py-1.5 rounded text-left flex items-center gap-2 text-neutral-200 hover:bg-neutral-900"
                          >
                            <Share2 className="w-3.5 h-3.5 text-accent" />
                            <span>Share</span>
                          </button>
                          <button
                            onClick={() => {
                              setActiveMenuId(null);
                              handleDelete(video);
                            }}
                            className="w-full px-2.5 py-1.5 rounded text-left flex items-center gap-2 text-red-400 hover:bg-neutral-900"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>Delete</span>
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* LIST VIEW */}
      {viewMode === 'list' && filteredVideos.length > 0 && (
        <div className="space-y-3">
          {filteredVideos.map((video) => (
            <div
              key={video.id || video.uri}
              onClick={() => handlePlay(video)}
              className="vis-card p-3 rounded-2xl flex items-center gap-3 cursor-pointer group"
            >
              <div className="relative w-20 h-24 rounded-xl overflow-hidden bg-neutral-950 shrink-0">
                {video.thumbnail ? (
                  <img src={video.thumbnail} alt={video.title} className="w-full h-full object-cover" loading="lazy" />
                ) : (
                  <div className="w-full h-full flex items-center justify-center text-neutral-700">
                    <Film className="w-6 h-6" />
                  </div>
                )}
                {video.durationMs > 0 && (
                  <span className="absolute bottom-1 right-1 px-1 py-0.5 rounded bg-black/8opath font-mono text-[9px] text-white">
                    {formatDuration(video.durationMs)}
                  </span>
                )}
              </div>

              <div className="flex-1 min-w-0 space-y-1">
                <h4 className="text-sm font-bold text-white truncate group-hover:text-accent transition">{video.title}</h4>
                <p className="text-xs text-neutral-400 uppercase font-mono">{video.platform || 'Video'}</p>
                <p className="text-xs text-neutral-500 font-mono">{formatSize(video.size)}</p>
              </div>

              <div className="flex items-center gap-1">
                <button
                  onClick={(e) => handleToggleFavorite(video, e)}
                  className={`p-2 rounded-xl bg-neutral-900 border border-neutral-800 ${
                    favorites.includes(getVideoKey(video)) ? 'text-amber-400' : 'text-neutral-400'
                  }`}
                >
                  <Star className="w-4 h-4 fill-current" />
                </button>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    handleShare(video);
                  }}
                  className="p-2 rounded-xl bg-neutral-900 border border-neutral-800 text-neutral-400 hover:text-white"
                >
                  <Share2 className="w-4 h-4" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
