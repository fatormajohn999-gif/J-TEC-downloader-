import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  Share2,
  Trash2,
  Search,
  Film,
  RefreshCw,
  ShieldAlert,
  CopyCheck,
  Edit3,
  CheckSquare,
  Star,
  FolderPlus,
  Folder,
  LayoutGrid,
  List,
  MoreVertical,
  Music,
  Check,
  X,
  ArrowLeft,
  Play,
  Loader2,
  FolderMinus,
  Download,
} from 'lucide-react';
import { VideoLibraryItem, CollectionItem } from '../types';
import { VideoDownloader } from '../plugins/videoDownloader';
import { Capacitor } from '@capacitor/core';
import { EmptyState } from './EmptyState';

interface VideosScreenProps {
  onRefreshTrigger?: number;
  externalSearchSignal?: number;
}

const STORAGE_VIDEOS_VIEW_MODE = 'omnidrop_videos_view_mode';

export const VideosScreen: React.FC<VideosScreenProps> = ({
  onRefreshTrigger,
  externalSearchSignal = 0,
}) => {
  const isNative = Capacitor.isNativePlatform();
  const [videos, setVideos] = useState<VideoLibraryItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [hasPermission, setHasPermission] = useState<boolean | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeTab, setActiveTab] = useState<'all' | 'favorites' | 'collections'>('all');
  const [platformFilter, setPlatformFilter] = useState<string>('all');
  const [selectedCollectionId, setSelectedCollectionId] = useState<string | null>(null);
  const [sortOrder, setSortOrder] = useState<'newest' | 'largest' | 'name'>('newest');

  const [viewMode, setViewMode] = useState<'list' | 'grid'>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_VIDEOS_VIEW_MODE);
      return saved === 'list' ? 'list' : 'grid';
    } catch {
      return 'grid';
    }
  });

  const [activeMenuVideo, setActiveMenuVideo] = useState<VideoLibraryItem | null>(null);

  // Favorites & Collections
  const [favorites, setFavorites] = useState<string[]>([]);
  const [collections, setCollections] = useState<CollectionItem[]>([]);
  const [createCollectionModalOpen, setCreateCollectionModalOpen] = useState(false);
  const [newCollectionName, setNewCollectionName] = useState('');
  const [renameCollectionTarget, setRenameCollectionTarget] = useState<CollectionItem | null>(null);
  const [collectionAssignTargetKeys, setCollectionAssignTargetKeys] = useState<string[] | null>(null);

  // Multi-select
  const [selectedUris, setSelectedUris] = useState<Set<string>>(new Set());
  const [isMultiSelectMode, setIsMultiSelectMode] = useState(false);
  const pressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Rename video modal
  const [renameModalVideo, setRenameModalVideo] = useState<VideoLibraryItem | null>(null);
  const [newTitle, setNewTitle] = useState('');
  const [newPlatform, setNewPlatform] = useState<string>('Other');
  const [isRenaming, setIsRenaming] = useState(false);

  // Delete confirmation modal
  const [deleteConfirm, setDeleteConfirm] = useState<{
    uris: string[];
    label: string;
  } | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  // Duplicates finder modal
  const [duplicatesOpen, setDuplicatesOpen] = useState(false);

  // Audio extraction modal
  const [extractState, setExtractState] = useState<{
    open: boolean;
    title: string;
    percent: number;
    done: boolean;
    error?: string;
    uri?: string;
    fileName?: string;
  } | null>(null);

  // Save to phone & consumer notice banner
  const [savingToPhoneUri, setSavingToPhoneUri] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ message: string; isError?: boolean } | null>(null);

  const renderPortal = (node: React.ReactNode) =>
    typeof document !== 'undefined' && document.body ? createPortal(node, document.body) : node;

  useEffect(() => {
    if (externalSearchSignal > 0) {
      setSearchOpen(true);
    }
  }, [externalSearchSignal]);

  const showNotice = (message: string, isError = false) => {
    setNotice({ message, isError });
    setTimeout(() => setNotice(null), 3200);
  };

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
    } catch {}
  }, []);

  const loadLibrary = useCallback(async () => {
    setIsLoading(true);
    try {
      // Downloaded videos live in OmniDrop's private app storage, which requires no MediaStore read permission.
      setHasPermission(true);

      const res = await VideoDownloader.getVideoLibrary();
      if (res && Array.isArray(res.videos)) {
        setVideos(res.videos);
      }
    } catch {
      // Ignore load error
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    loadFavoritesAndCollections();
    loadLibrary();
  }, [loadFavoritesAndCollections, loadLibrary, onRefreshTrigger]);

  useEffect(() => {
    let hProg: any = null;
    let hLib: any = null;
    (async () => {
      try {
        hProg = await VideoDownloader.addListener('audioExtractProgress', (data) => {
          setExtractState((prev) =>
            prev
              ? { ...prev, percent: data.percent, title: data.title || prev.title }
              : null
          );
        });
        hLib = await VideoDownloader.addListener('onLibraryChanged', () => {
          loadLibrary();
          loadFavoritesAndCollections();
        });
      } catch {}
    })();
    return () => {
      if (hProg && typeof hProg.remove === 'function') hProg.remove();
      if (hLib && typeof hLib.remove === 'function') hLib.remove();
    };
  }, [loadLibrary, loadFavoritesAndCollections]);

  const handleRequestPermission = async () => {
    try {
      await VideoDownloader.requestVideoPermission();
      setTimeout(loadLibrary, 500);
    } catch {}
  };

  const activeCollection = useMemo(() => {
    if (!selectedCollectionId) return null;
    return collections.find((c) => c.id === selectedCollectionId) || null;
  }, [collections, selectedCollectionId]);

  const filteredVideos = useMemo(() => {
    const list = videos.filter((v) => {
      const matchSearch =
        searchQuery.trim() === '' ||
        v.title.toLowerCase().includes(searchQuery.toLowerCase()) ||
        (v.platform && v.platform.toLowerCase().includes(searchQuery.toLowerCase()));
      if (!matchSearch) return false;

      if (activeTab === 'favorites') {
        if (!favorites.includes(getVideoKey(v))) return false;
      } else if (activeTab === 'collections') {
        if (!activeCollection) return false;
        if (!activeCollection.videoKeys.includes(getVideoKey(v))) return false;
      } else if (platformFilter !== 'all') {
        const p = (v.platform || 'other').toLowerCase();
        if (platformFilter === 'other') {
          if (['tiktok', 'youtube', 'instagram', 'facebook'].includes(p)) return false;
        } else if (p !== platformFilter) {
          return false;
        }
      }
      return true;
    });

    if (sortOrder === 'largest') {
      return [...list].sort((a, b) => (b.size || 0) - (a.size || 0));
    }
    if (sortOrder === 'name') {
      return [...list].sort((a, b) => a.title.localeCompare(b.title));
    }
    return [...list].sort((a, b) => (b.dateAdded || 0) - (a.dateAdded || 0));
  }, [videos, searchQuery, activeTab, activeCollection, platformFilter, favorites, getVideoKey, sortOrder]);

  // VISHO Date Grouping ("Today", "Yesterday", "MMM d, yyyy")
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

  // Duplicates grouping
  const duplicateGroups = useMemo(() => {
    const byFingerprint = new Map<string, VideoLibraryItem[]>();
    for (const v of videos) {
      const normTitle = v.title
        .toLowerCase()
        .replace(/\[.*?\]/g, '')
        .replace(/[^a-z0-9]/g, '')
        .slice(0, 40);
      const key = normTitle ? `t:${normTitle}` : `s:${v.size}`;
      const arr = byFingerprint.get(key) || [];
      arr.push(v);
      byFingerprint.set(key, arr);
    }
    return Array.from(byFingerprint.values()).filter((g) => g.length > 1);
  }, [videos]);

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
    } catch {
      showNotice('Could not open video player.', true);
    }
  };

  const handleShare = async (video: VideoLibraryItem) => {
    try {
      await VideoDownloader.shareVideo({
        uri: video.uri,
        title: video.title,
      });
    } catch {
      showNotice('Could not share this video.', true);
    }
  };

  const handleSaveToPhone = async (video: VideoLibraryItem) => {
    if (savingToPhoneUri) return;
    setSavingToPhoneUri(video.uri);
    try {
      const res = await VideoDownloader.saveVideoToPhone({
        uri: video.uri,
        title: video.title,
        fileName: video.fileName,
      });
      if (res && res.saved) {
        const folder = res.relativePath || 'Movies/OmniDrop';
        showNotice(`Saved copy to phone (${folder})`);
      } else {
        showNotice('Could not save video to phone storage.', true);
      }
    } catch {
      showNotice('Could not save video to phone storage.', true);
    } finally {
      setSavingToPhoneUri(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteConfirm || deleteConfirm.uris.length === 0) return;
    setIsDeleting(true);
    try {
      const uris = deleteConfirm.uris;
      const res = await VideoDownloader.deleteVideo(
        uris.length === 1 ? { uri: uris[0] } : { uris }
      );
      if (res && !res.cancelled) {
        const deletedSet = new Set(uris);
        setVideos((prev) => prev.filter((v) => !deletedSet.has(v.uri)));
        setSelectedUris(new Set());
        setIsMultiSelectMode(false);
        setDeleteConfirm(null);
        showNotice(`Deleted ${uris.length} video${uris.length > 1 ? 's' : ''}`);
        await loadLibrary();
      } else {
        setDeleteConfirm(null);
      }
    } catch {
      showNotice('Could not delete selected video(s).', true);
    } finally {
      setIsDeleting(false);
    }
  };

  const handleToggleFavorite = async (video: VideoLibraryItem) => {
    const key = getVideoKey(video);
    try {
      const res = await VideoDownloader.toggleFavorite({ mediaKey: key });
      setFavorites((prev) =>
        res.isFavorite ? [...prev.filter((k) => k !== key), key] : prev.filter((k) => k !== key)
      );
      showNotice(res.isFavorite ? 'Added to Favorites' : 'Removed from Favorites');
    } catch {}
  };

  const handleBatchFavorite = async () => {
    const selected = videos.filter((v) => selectedUris.has(v.uri));
    for (const v of selected) {
      const key = getVideoKey(v);
      if (!favorites.includes(key)) {
        try {
          await VideoDownloader.toggleFavorite({ mediaKey: key });
        } catch {}
      }
    }
    await loadFavoritesAndCollections();
    showNotice(`Added ${selected.length} video${selected.length > 1 ? 's' : ''} to Favorites`);
    setIsMultiSelectMode(false);
    setSelectedUris(new Set());
  };

  const handleCreateOrRenameCollection = async () => {
    const trimmed = newCollectionName.trim();
    if (!trimmed) return;
    try {
      if (renameCollectionTarget) {
        await VideoDownloader.renameCollection({ id: renameCollectionTarget.id, name: trimmed });
        showNotice('Collection renamed');
      } else {
        await VideoDownloader.createCollection({ name: trimmed });
        showNotice('Collection created');
      }
      setNewCollectionName('');
      setRenameCollectionTarget(null);
      setCreateCollectionModalOpen(false);
      await loadFavoritesAndCollections();
    } catch {
      showNotice('Could not save collection.', true);
    }
  };

  const handleDeleteCollection = async (col: CollectionItem) => {
    try {
      await VideoDownloader.deleteCollection({ id: col.id });
      if (selectedCollectionId === col.id) setSelectedCollectionId(null);
      await loadFavoritesAndCollections();
      showNotice(`Deleted "${col.name}"`);
    } catch {}
  };

  const handleAddKeysToCollection = async (collectionId: string) => {
    if (!collectionAssignTargetKeys || collectionAssignTargetKeys.length === 0) return;
    try {
      await VideoDownloader.addToCollection({
        collectionId,
        mediaKeys: collectionAssignTargetKeys,
      });
      await loadFavoritesAndCollections();
      setCollectionAssignTargetKeys(null);
      setIsMultiSelectMode(false);
      setSelectedUris(new Set());
      showNotice('Added to collection');
    } catch {
      showNotice('Could not add to collection.', true);
    }
  };

  const handleRemoveFromActiveCollection = async (video: VideoLibraryItem) => {
    if (!activeCollection) return;
    try {
      await VideoDownloader.removeFromCollection({
        collectionId: activeCollection.id,
        mediaKeys: [getVideoKey(video)],
      });
      await loadFavoritesAndCollections();
      showNotice(`Removed from "${activeCollection.name}"`);
    } catch {}
  };

  const handleOpenRenameVideo = (video: VideoLibraryItem) => {
    setRenameModalVideo(video);
    setNewTitle(video.title || '');
    setNewPlatform(video.platform || 'Other');
  };

  const handleSaveRenameVideo = async () => {
    if (!renameModalVideo || !newTitle.trim()) return;
    setIsRenaming(true);
    try {
      const res = await VideoDownloader.renameVideo({
        uri: renameModalVideo.uri,
        newTitle: newTitle.trim(),
        newPlatform,
      });
      if (res && res.success) {
        setVideos((prev) =>
          prev.map((v) =>
            v.uri === renameModalVideo.uri
              ? { ...v, title: res.title || newTitle.trim(), platform: res.platform || newPlatform }
              : v
          )
        );
        setRenameModalVideo(null);
        showNotice('Video renamed');
      } else if (!res?.cancelled) {
        showNotice('Could not rename this video.', true);
      }
    } catch {
      showNotice('Failed to rename video.', true);
    } finally {
      setIsRenaming(false);
    }
  };

  const handleExtractAudio = async (video: VideoLibraryItem) => {
    setExtractState({
      open: true,
      title: video.title,
      percent: 5,
      done: false,
    });
    try {
      const res = await VideoDownloader.extractAudio({
        uri: video.uri,
        title: video.title,
      });
      if (res && res.success) {
        setExtractState({
          open: true,
          title: res.title || video.title,
          percent: 100,
          done: true,
          uri: res.uri,
          fileName: res.fileName,
        });
      } else {
        setExtractState((prev) =>
          prev ? { ...prev, done: true, error: res?.error || 'Could not extract audio.' } : null
        );
      }
    } catch (e: any) {
      setExtractState((prev) =>
        prev ? { ...prev, done: true, error: e?.message || 'Audio extraction failed.' } : null
      );
    }
  };

  const toggleSelectUri = (uri: string) => {
    setSelectedUris((prev) => {
      const next = new Set(prev);
      if (next.has(uri)) next.delete(uri);
      else next.add(uri);
      return next;
    });
  };

  const handleCardPointerDown = (uri: string) => {
    if (isMultiSelectMode) return;
    pressTimerRef.current = setTimeout(() => {
      setIsMultiSelectMode(true);
      setSelectedUris(new Set([uri]));
    }, 450);
  };

  const handleCardPointerUp = () => {
    if (pressTimerRef.current) {
      clearTimeout(pressTimerRef.current);
      pressTimerRef.current = null;
    }
  };

  const formatSize = (bytes: number) => {
    if (!bytes) return '0 MB';
    const mb = bytes / (1024 * 1024);
    if (mb < 1) return `${(bytes / 1024).toFixed(0)} KB`;
    if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
    return `${mb.toFixed(1)} MB`;
  };

  const formatDuration = (ms: number) => {
    if (!ms) return '00:00';
    const totalSecs = Math.floor(ms / 1000);
    const hrs = Math.floor(totalSecs / 3600);
    const mins = Math.floor((totalSecs % 3600) / 60);
    const secs = totalSecs % 60;
    if (hrs > 0) {
      return `${hrs}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
    }
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };

  const platforms = [
    { id: 'all', label: 'All' },
    { id: 'tiktok', label: 'TikTok' },
    { id: 'youtube', label: 'YouTube' },
    { id: 'instagram', label: 'Instagram' },
    { id: 'facebook', label: 'Facebook' },
  ];

  const showingCollectionFolders = activeTab === 'collections' && !activeCollection;

  return (
    <div className="space-y-3.5 pb-28">
      {/* Permission Prompt */}
      {isNative && hasPermission === false && (
        <div className="vis-surface p-6 rounded-2xl text-center space-y-4">
          <div className="w-12 h-12 mx-auto rounded-2xl bg-amber-500/15 flex items-center justify-center text-amber-400">
            <ShieldAlert className="w-6 h-6" />
          </div>
          <div className="space-y-1">
            <h3 className="text-base font-bold text-white">Media permission required</h3>
            <p className="text-xs text-neutral-400">
              Allow media access so OmniDrop can display and play your saved videos.
            </p>
          </div>
          <button type="button" onClick={handleRequestPermission} className="vis-btn w-full py-3 rounded-xl text-sm">
            Allow Access
          </button>
        </div>
      )}

      {/* Toast Notice */}
      {notice && (
        <div
          className={`px-3.5 py-2.5 rounded-xl text-xs font-medium animate-fade-in ${
            notice.isError
              ? 'bg-red-500/15 text-red-200 border border-red-500/30'
              : 'bg-[#1c1c1c] text-white border border-white/[0.08]'
          }`}
        >
          {notice.message}
        </div>
      )}

      {/* VISHO-style Top Filter Tabs & Compact Action Icons */}
      <div className="flex items-center justify-between gap-2 border-b border-white/[0.06] pb-2">
        <div className="flex items-center gap-5 overflow-x-auto no-scrollbar">
          {[
            { id: 'all' as const, label: 'All' },
            { id: 'favorites' as const, label: 'Favorites' },
            { id: 'collections' as const, label: 'Collections' },
          ].map((tab) => {
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setActiveTab(tab.id);
                  if (tab.id !== 'collections') setSelectedCollectionId(null);
                  setIsMultiSelectMode(false);
                  setSelectedUris(new Set());
                }}
                className={`relative py-1.5 text-sm font-semibold whitespace-nowrap transition-colors ${
                  isActive ? 'text-accent' : 'text-neutral-400 hover:text-neutral-200'
                }`}
              >
                {tab.label}
                {isActive && (
                  <span className="absolute left-0 right-0 -bottom-2 h-0.5 rounded-full bg-accent" />
                )}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            onClick={() => setSearchOpen((v) => !v)}
            className={`w-9 h-9 rounded-full flex items-center justify-center transition ${
              searchOpen ? 'text-accent bg-accent-soft' : 'text-neutral-300 hover:text-white'
            }`}
            title="Search videos"
            aria-label="Search videos"
          >
            <Search className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => {
              const next = !isMultiSelectMode;
              setIsMultiSelectMode(next);
              if (!next) setSelectedUris(new Set());
            }}
            className={`w-9 h-9 rounded-full flex items-center justify-center transition ${
              isMultiSelectMode ? 'text-accent bg-accent-soft' : 'text-neutral-300 hover:text-white'
            }`}
            title="Select videos"
            aria-label="Select videos"
          >
            <CheckSquare className="w-4 h-4" />
          </button>

          {duplicateGroups.length > 0 && (
            <button
              type="button"
              onClick={() => setDuplicatesOpen(true)}
              className="w-9 h-9 rounded-full flex items-center justify-center text-amber-400 hover:bg-white/[0.06] transition"
              title="Find duplicate videos"
              aria-label="Find duplicate videos"
            >
              <CopyCheck className="w-4 h-4" />
            </button>
          )}

          <button
            type="button"
            onClick={() => handleSetViewMode(viewMode === 'grid' ? 'list' : 'grid')}
            className="w-9 h-9 rounded-full flex items-center justify-center text-neutral-300 hover:text-white transition"
            title={viewMode === 'grid' ? 'Switch to list view' : 'Switch to grid view'}
            aria-label="Toggle view layout"
          >
            {viewMode === 'grid' ? <List className="w-4 h-4" /> : <LayoutGrid className="w-4 h-4" />}
          </button>

          <button
            type="button"
            onClick={loadLibrary}
            className="w-9 h-9 rounded-full flex items-center justify-center text-neutral-300 hover:text-white transition"
            title="Refresh"
            aria-label="Refresh"
          >
            <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Collapsible Search & Sort Row */}
      {searchOpen && (
        <div className="flex items-center gap-2 animate-fade-in">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-neutral-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search videos by title or platform..."
              className="vis-input w-full pl-9 pr-8 py-2.5 rounded-xl text-xs"
              autoFocus
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-neutral-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
          <select
            value={sortOrder}
            onChange={(e) => setSortOrder(e.target.value as 'newest' | 'largest' | 'name')}
            className="vis-input px-2.5 py-2.5 rounded-xl text-xs"
            aria-label="Sort videos"
          >
            <option value="newest">Newest</option>
            <option value="largest">Largest</option>
            <option value="name">Name</option>
          </select>
        </div>
      )}

      {/* Optional Platform Text Filter Strip under "All" */}
      {activeTab === 'all' && videos.length > 0 && (
        <div className="flex items-center gap-2 overflow-x-auto no-scrollbar">
          {platforms.map((p) => {
            const active = platformFilter === p.id;
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => setPlatformFilter(p.id)}
                className={`px-3 py-1 rounded-full text-xs font-medium whitespace-nowrap transition ${
                  active
                    ? 'bg-accent text-white font-semibold'
                    : 'bg-[#171717] text-neutral-400 hover:text-white'
                }`}
              >
                {p.label}
              </button>
            );
          })}
        </div>
      )}

      {/* Multi-Select Toolbar */}
      {isMultiSelectMode && (
        <div className="vis-surface p-2.5 rounded-2xl flex items-center justify-between gap-2 animate-fade-in">
          <div className="flex items-center gap-2">
            <span className="text-xs font-semibold text-white pl-1 tabular-nums">
              {selectedUris.size} selected
            </span>
            <button
              type="button"
              onClick={() => {
                if (selectedUris.size === filteredVideos.length) {
                  setSelectedUris(new Set());
                } else {
                  setSelectedUris(new Set(filteredVideos.map((v) => v.uri)));
                }
              }}
              className="text-xs font-medium text-accent px-2 py-1"
            >
              {selectedUris.size === filteredVideos.length ? 'Clear' : 'Select All'}
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={selectedUris.size === 0}
              onClick={handleBatchFavorite}
              className="vis-btn-secondary p-2 rounded-xl text-amber-400 disabled:opacity-40"
              title="Favorite selected"
            >
              <Star className="w-4 h-4" />
            </button>
            <button
              type="button"
              disabled={selectedUris.size === 0}
              onClick={() => {
                const keys = videos.filter((v) => selectedUris.has(v.uri)).map(getVideoKey);
                setCollectionAssignTargetKeys(keys);
              }}
              className="vis-btn-secondary p-2 rounded-xl text-white disabled:opacity-40"
              title="Add to collection"
            >
              <FolderPlus className="w-4 h-4" />
            </button>
            <button
              type="button"
              disabled={selectedUris.size === 0}
              onClick={() =>
                setDeleteConfirm({
                  uris: Array.from(selectedUris),
                  label: `${selectedUris.size} selected video${selectedUris.size > 1 ? 's' : ''}`,
                })
              }
              className="vis-btn-secondary p-2 rounded-xl text-red-400 disabled:opacity-40"
              title="Delete selected"
            >
              <Trash2 className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => {
                setIsMultiSelectMode(false);
                setSelectedUris(new Set());
              }}
              className="px-2.5 py-1.5 text-xs text-neutral-400 hover:text-white"
            >
              Done
            </button>
          </div>
        </div>
      )}

      {/* Active Collection Header */}
      {activeTab === 'collections' && activeCollection && (
        <div className="vis-surface px-3.5 py-2.5 rounded-2xl flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setSelectedCollectionId(null)}
            className="flex items-center gap-1.5 text-xs font-semibold text-accent"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Collections</span>
          </button>
          <span className="text-xs font-semibold text-white truncate">{activeCollection.name}</span>
          <span className="text-xs text-neutral-400 tabular-nums shrink-0">
            {filteredVideos.length} videos
          </span>
        </div>
      )}

      {/* Collections Folder View */}
      {showingCollectionFolders ? (
        <div className="space-y-3">
          <div className="flex items-center justify-between px-1">
            <span className="text-xs text-neutral-400">Organize saved videos into playlists</span>
            <button
              type="button"
              onClick={() => {
                setRenameCollectionTarget(null);
                setNewCollectionName('');
                setCreateCollectionModalOpen(true);
              }}
              className="vis-btn px-3 py-1.5 rounded-xl text-xs flex items-center gap-1.5"
            >
              <FolderPlus className="w-3.5 h-3.5" />
              <span>New Collection</span>
            </button>
          </div>

          {collections.length === 0 ? (
            <EmptyState
              icon={Folder}
              title="No collections yet"
              message="Create collections to group your favorite videos together."
            />
          ) : (
            <div className="space-y-2">
              {collections.map((col) => {
                const count = col.videoKeys.length;
                return (
                  <div
                    key={col.id}
                    onClick={() => setSelectedCollectionId(col.id)}
                    className="vis-card p-3.5 rounded-2xl flex items-center justify-between gap-3 cursor-pointer"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="w-11 h-11 rounded-xl bg-accent-soft text-accent flex items-center justify-center shrink-0">
                        <Folder className="w-5 h-5" />
                      </div>
                      <div className="min-w-0">
                        <h4 className="text-sm font-semibold text-white truncate">{col.name}</h4>
                        <p className="text-xs text-neutral-400 tabular-nums">
                          {count} video{count === 1 ? '' : 's'}
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        onClick={() => {
                          setRenameCollectionTarget(col);
                          setNewCollectionName(col.name);
                          setCreateCollectionModalOpen(true);
                        }}
                        className="w-9 h-9 rounded-full flex items-center justify-center text-neutral-400 hover:text-white"
                        title="Rename collection"
                      >
                        <Edit3 className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteCollection(col)}
                        className="w-9 h-9 rounded-full flex items-center justify-center text-neutral-400 hover:text-red-400"
                        title="Delete collection"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <>
          {/* Loading Skeleton */}
          {isLoading && videos.length === 0 && (
            <div className="grid grid-cols-3 gap-1.5 animate-pulse">
              {[1, 2, 3, 4, 5, 6].map((i) => (
                <div key={i} className="aspect-[3/4] bg-[#161616] rounded-lg" />
              ))}
            </div>
          )}

          {/* Empty State */}
          {!isLoading && filteredVideos.length === 0 && (
            <EmptyState
              icon={Film}
              title={
                activeTab === 'favorites'
                  ? 'No favorite videos'
                  : activeCollection
                  ? 'Collection is empty'
                  : 'No videos found'
              }
              message={
                activeTab === 'favorites'
                  ? 'Tap the three-dot menu on any video to mark it as a favorite.'
                  : activeCollection
                  ? 'Use the three-dot menu or Select mode to add videos to this collection.'
                  : 'Downloaded videos will appear here.'
              }
            />
          )}

          {/* 3-COLUMN VISHO THUMBNAIL GRID GROUPED BY DATE */}
          {viewMode === 'grid' && groupedVideos.length > 0 && (
            <div className="space-y-5">
              {groupedVideos.map(([dateGroup, dateVideos]) => (
                <div key={dateGroup} className="space-y-2">
                  <h3 className="text-sm font-medium text-neutral-300 px-0.5">{dateGroup}</h3>
                  <div className="grid grid-cols-3 gap-1.5">
                    {dateVideos.map((video) => {
                      const isSelected = selectedUris.has(video.uri);

                      return (
                        <div
                          key={video.id || video.uri}
                          onPointerDown={() => handleCardPointerDown(video.uri)}
                          onPointerUp={handleCardPointerUp}
                          onPointerCancel={handleCardPointerUp}
                          onClick={() => {
                            if (isMultiSelectMode) toggleSelectUri(video.uri);
                            else handlePlay(video);
                          }}
                          className={`relative aspect-[3/4] rounded-lg overflow-hidden bg-[#141414] cursor-pointer group ${
                            isSelected ? 'ring-2 ring-accent' : ''
                          }`}
                        >
                          {video.thumbnail ? (
                            <img
                              src={video.thumbnail}
                              alt={video.title}
                              className="w-full h-full object-cover"
                              loading="lazy"
                            />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center text-neutral-700">
                              <Film className="w-7 h-7" />
                            </div>
                          )}

                          {/* Bottom readability gradient matching VISHO */}
                          <div className="absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-black/80 via-black/30 to-transparent pointer-events-none" />

                          {/* Multi-select checkbox */}
                          {isMultiSelectMode && (
                            <div
                              className={`absolute top-2 right-2 w-5 h-5 rounded-full flex items-center justify-center border ${
                                isSelected
                                  ? 'bg-accent border-accent text-white'
                                  : 'bg-black/60 border-white/70'
                              }`}
                            >
                              {isSelected && <Check className="w-3 h-3 stroke-[3]" />}
                            </div>
                          )}

                          {/* Bottom-left duration matching VISHO screenshot */}
                          {video.durationMs > 0 && (
                            <span className="absolute bottom-2 left-2 text-[11px] font-medium text-white tabular-nums drop-shadow">
                              {formatDuration(video.durationMs)}
                            </span>
                          )}

                          {/* Minimal 3-dot overflow button bottom-right matching VISHO screenshot */}
                          {!isMultiSelectMode && (
                            <button
                              type="button"
                              onPointerDown={(e) => e.stopPropagation()}
                              onClick={(e) => {
                                e.stopPropagation();
                                setActiveMenuVideo(video);
                              }}
                              className="absolute bottom-0.5 right-0.5 w-8 h-8 flex items-center justify-center text-white/90 hover:text-white"
                              aria-label="Video options"
                            >
                              <MoreVertical className="w-4 h-4 drop-shadow" />
                            </button>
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
          {viewMode === 'list' && groupedVideos.length > 0 && (
            <div className="space-y-4">
              {groupedVideos.map(([dateGroup, dateVideos]) => (
                <div key={dateGroup} className="space-y-2">
                  <h3 className="text-sm font-medium text-neutral-300 px-0.5">{dateGroup}</h3>
                  <div className="space-y-2">
                    {dateVideos.map((video) => {
                      const isSelected = selectedUris.has(video.uri);
                      return (
                        <div
                          key={video.id || video.uri}
                          onPointerDown={() => handleCardPointerDown(video.uri)}
                          onPointerUp={handleCardPointerUp}
                          onPointerCancel={handleCardPointerUp}
                          onClick={() => {
                            if (isMultiSelectMode) toggleSelectUri(video.uri);
                            else handlePlay(video);
                          }}
                          className={`vis-card p-2.5 rounded-2xl flex items-center gap-3 cursor-pointer ${
                            isSelected ? 'ring-1 ring-accent' : ''
                          }`}
                        >
                          <div className="relative w-16 h-20 rounded-xl overflow-hidden bg-neutral-900 shrink-0">
                            {video.thumbnail ? (
                              <img
                                src={video.thumbnail}
                                alt={video.title}
                                className="w-full h-full object-cover"
                                loading="lazy"
                              />
                            ) : (
                              <div className="w-full h-full flex items-center justify-center text-neutral-600">
                                <Film className="w-5 h-5" />
                              </div>
                            )}
                            {video.durationMs > 0 && (
                              <span className="absolute bottom-1 left-1 px-1 py-0.5 rounded bg-black/80 text-[10px] text-white tabular-nums">
                                {formatDuration(video.durationMs)}
                              </span>
                            )}
                          </div>

                          <div className="flex-1 min-w-0 space-y-1">
                            <h4 className="text-sm font-semibold text-white truncate">{video.title}</h4>
                            <p className="text-xs text-neutral-400 capitalize">
                              {video.platform || 'Video'} • <span className="tabular-nums">{formatSize(video.size)}</span>
                            </p>
                          </div>

                          {!isMultiSelectMode ? (
                            <button
                              type="button"
                              onPointerDown={(e) => e.stopPropagation()}
                              onClick={(e) => {
                                e.stopPropagation();
                                setActiveMenuVideo(video);
                              }}
                              className="w-10 h-10 rounded-full flex items-center justify-center text-neutral-400 hover:text-white shrink-0"
                              aria-label="More options"
                            >
                              <MoreVertical className="w-4 h-4" />
                            </button>
                          ) : (
                            <div
                              className={`w-5 h-5 rounded-full flex items-center justify-center border mr-2 shrink-0 ${
                                isSelected
                                  ? 'bg-accent border-accent text-white'
                                  : 'border-neutral-600'
                              }`}
                            >
                              {isSelected && <Check className="w-3 h-3 stroke-[3]" />}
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
        </>
      )}

      {/* 3-Dot Bottom Action Sheet (rendered in document.body portal to escape tab-transition containing block) */}
      {activeMenuVideo &&
        renderPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Video actions"
            className="fixed inset-0 z-[100] bg-black/75 flex items-end sm:items-center justify-center p-0 sm:p-4 animate-fade-in"
            onClick={() => setActiveMenuVideo(null)}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-md bg-[#161616] border-t sm:border border-white/[0.12] rounded-t-2xl sm:rounded-2xl p-4 pb-6 space-y-2 shadow-2xl max-h-[85vh] overflow-y-auto"
            >
              <div className="w-10 h-1 rounded-full bg-white/20 mx-auto mb-1 sm:hidden" />
              <div className="flex items-center justify-between pb-2.5 border-b border-white/[0.08]">
                <h4 className="text-sm font-semibold text-white truncate pr-4">
                  {activeMenuVideo.title}
                </h4>
                <button
                  type="button"
                  onClick={() => setActiveMenuVideo(null)}
                  className="w-8 h-8 rounded-full flex items-center justify-center text-neutral-400 hover:text-white shrink-0"
                  aria-label="Close menu"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="grid grid-cols-1 gap-0.5 text-sm">
                <button
                  type="button"
                  onClick={() => {
                    const v = activeMenuVideo;
                    setActiveMenuVideo(null);
                    handlePlay(v);
                  }}
                  className="w-full px-3 py-3 rounded-xl flex items-center gap-3 text-white hover:bg-white/[0.06] text-left"
                >
                  <Play className="w-4 h-4 text-accent shrink-0" />
                  <span>Play video</span>
                </button>

                <button
                  type="button"
                  disabled={savingToPhoneUri === activeMenuVideo.uri}
                  onClick={() => {
                    const v = activeMenuVideo;
                    setActiveMenuVideo(null);
                    handleSaveToPhone(v);
                  }}
                  className="w-full px-3 py-3 rounded-xl flex items-center gap-3 text-white hover:bg-white/[0.06] text-left disabled:opacity-50"
                >
                  <Download className="w-4 h-4 text-accent shrink-0" />
                  <span>
                    {savingToPhoneUri === activeMenuVideo.uri ? 'Saving to phone...' : 'Save to phone'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    const v = activeMenuVideo;
                    setActiveMenuVideo(null);
                    handleExtractAudio(v);
                  }}
                  className="w-full px-3 py-3 rounded-xl flex items-center gap-3 text-white hover:bg-white/[0.06] text-left"
                >
                  <Music className="w-4 h-4 text-neutral-300 shrink-0" />
                  <span>Convert to audio</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    const v = activeMenuVideo;
                    setActiveMenuVideo(null);
                    handleToggleFavorite(v);
                  }}
                  className="w-full px-3 py-3 rounded-xl flex items-center gap-3 text-white hover:bg-white/[0.06] text-left"
                >
                  <Star
                    className={`w-4 h-4 shrink-0 ${
                      favorites.includes(getVideoKey(activeMenuVideo))
                        ? 'fill-amber-400 text-amber-400'
                        : 'text-neutral-300'
                    }`}
                  />
                  <span>
                    {favorites.includes(getVideoKey(activeMenuVideo))
                      ? 'Remove from Favorites'
                      : 'Add to Favorites'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    const v = activeMenuVideo;
                    setActiveMenuVideo(null);
                    setCollectionAssignTargetKeys([getVideoKey(v)]);
                  }}
                  className="w-full px-3 py-3 rounded-xl flex items-center gap-3 text-white hover:bg-white/[0.06] text-left"
                >
                  <FolderPlus className="w-4 h-4 text-neutral-300 shrink-0" />
                  <span>Add to collection</span>
                </button>

                {activeCollection && (
                  <button
                    type="button"
                    onClick={() => {
                      const v = activeMenuVideo;
                      setActiveMenuVideo(null);
                      handleRemoveFromActiveCollection(v);
                    }}
                    className="w-full px-3 py-3 rounded-xl flex items-center gap-3 text-amber-300 hover:bg-white/[0.06] text-left"
                  >
                    <FolderMinus className="w-4 h-4 shrink-0" />
                    <span>Remove from "{activeCollection.name}"</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => {
                    const v = activeMenuVideo;
                    setActiveMenuVideo(null);
                    handleOpenRenameVideo(v);
                  }}
                  className="w-full px-3 py-3 rounded-xl flex items-center gap-3 text-white hover:bg-white/[0.06] text-left"
                >
                  <Edit3 className="w-4 h-4 text-neutral-300 shrink-0" />
                  <span>Rename</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    const v = activeMenuVideo;
                    setActiveMenuVideo(null);
                    handleShare(v);
                  }}
                  className="w-full px-3 py-3 rounded-xl flex items-center gap-3 text-white hover:bg-white/[0.06] text-left"
                >
                  <Share2 className="w-4 h-4 text-neutral-300 shrink-0" />
                  <span>Share</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    const v = activeMenuVideo;
                    setActiveMenuVideo(null);
                    setDeleteConfirm({ uris: [v.uri], label: v.title });
                  }}
                  className="w-full px-3 py-3 rounded-xl flex items-center gap-3 text-red-400 hover:bg-red-500/10 text-left"
                >
                  <Trash2 className="w-4 h-4 shrink-0" />
                  <span>Delete</span>
                </button>
              </div>
            </div>
          </div>
        )}

      {/* Create / Rename Collection Modal */}
      {createCollectionModalOpen &&
        renderPortal(
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/80 animate-fade-in">
            <div className="w-full max-w-sm rounded-2xl bg-[#161616] border border-white/[0.1] p-5 space-y-4 shadow-2xl">
              <h3 className="text-base font-bold text-white">
                {renameCollectionTarget ? 'Rename Collection' : 'New Collection'}
              </h3>
              <input
                type="text"
                value={newCollectionName}
                onChange={(e) => setNewCollectionName(e.target.value)}
                placeholder="Collection name"
                className="vis-input w-full px-3.5 py-2.5 rounded-xl text-sm"
                autoFocus
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setCreateCollectionModalOpen(false)}
                  className="vis-btn-secondary px-4 py-2.5 rounded-xl text-xs"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleCreateOrRenameCollection}
                  disabled={!newCollectionName.trim()}
                  className="vis-btn px-4 py-2.5 rounded-xl text-xs disabled:opacity-40"
                >
                  Save
                </button>
              </div>
            </div>
          </div>
        )}

      {/* Assign Video(s) to Collection Modal */}
      {collectionAssignTargetKeys &&
        renderPortal(
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/80 animate-fade-in">
            <div className="w-full max-w-sm rounded-2xl bg-[#161616] border border-white/[0.1] p-5 space-y-4 shadow-2xl">
              <div className="flex items-center justify-between">
                <h3 className="text-base font-bold text-white">Add to Collection</h3>
                <button
                  type="button"
                  onClick={() => setCollectionAssignTargetKeys(null)}
                  className="text-neutral-400 hover:text-white"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {collections.length === 0 ? (
                <p className="text-xs text-neutral-400">
                  No collections yet. Create a new collection below first.
                </p>
              ) : (
                <div className="space-y-1.5 max-h-60 overflow-y-auto">
                  {collections.map((col) => (
                    <button
                      key={col.id}
                      type="button"
                      onClick={() => handleAddKeysToCollection(col.id)}
                      className="w-full p-3 rounded-xl bg-[#202020] hover:bg-[#2a2a2a] flex items-center justify-between text-left"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <Folder className="w-4 h-4 text-accent shrink-0" />
                        <span className="text-sm font-medium text-white truncate">{col.name}</span>
                      </div>
                      <span className="text-xs text-neutral-400 tabular-nums">{col.videoKeys.length}</span>
                    </button>
                  ))}
                </div>
              )}

              <button
                type="button"
                onClick={() => {
                  setCollectionAssignTargetKeys(null);
                  setRenameCollectionTarget(null);
                  setNewCollectionName('');
                  setCreateCollectionModalOpen(true);
                }}
                className="vis-btn-secondary w-full py-2.5 rounded-xl text-xs flex items-center justify-center gap-1.5"
              >
                <FolderPlus className="w-3.5 h-3.5 text-accent" />
                <span>Create New Collection</span>
              </button>
            </div>
          </div>
        )}

      {/* Rename Video Modal */}
      {renameModalVideo &&
        renderPortal(
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/80 animate-fade-in">
            <div className="w-full max-w-sm rounded-2xl bg-[#161616] border border-white/[0.1] p-5 space-y-4 shadow-2xl">
              <h3 className="text-base font-bold text-white">Rename Video</h3>
              <div className="space-y-3">
                <div>
                  <label className="block text-xs text-neutral-400 mb-1">Title</label>
                  <input
                    type="text"
                    value={newTitle}
                    onChange={(e) => setNewTitle(e.target.value)}
                    className="vis-input w-full px-3.5 py-2.5 rounded-xl text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs text-neutral-400 mb-1">Platform label</label>
                  <select
                    value={newPlatform}
                    onChange={(e) => setNewPlatform(e.target.value)}
                    className="vis-input w-full px-3.5 py-2.5 rounded-xl text-sm"
                  >
                    <option value="TikTok">TikTok</option>
                    <option value="YouTube">YouTube</option>
                    <option value="Instagram">Instagram</option>
                    <option value="Facebook">Facebook</option>
                    <option value="Other">Other</option>
                  </select>
                </div>
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setRenameModalVideo(null)}
                  className="vis-btn-secondary px-4 py-2.5 rounded-xl text-xs"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleSaveRenameVideo}
                  disabled={isRenaming || !newTitle.trim()}
                  className="vis-btn px-4 py-2.5 rounded-xl text-xs disabled:opacity-40"
                >
                  {isRenaming ? 'Saving...' : 'Save'}
                </button>
              </div>
            </div>
          </div>
        )}

      {/* Delete Confirmation Modal (Single & Bulk Deletion) */}
      {deleteConfirm &&
        renderPortal(
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/80 animate-fade-in">
            <div className="w-full max-w-sm rounded-2xl bg-[#161616] border border-white/[0.1] p-5 space-y-4 shadow-2xl">
              <h3 className="text-base font-bold text-white">
                {deleteConfirm.uris.length > 1
                  ? `Delete ${deleteConfirm.uris.length} videos?`
                  : 'Delete video?'}
              </h3>
              <p className="text-xs text-neutral-300 leading-relaxed">
                {deleteConfirm.uris.length > 1 ? (
                  <>
                    This will permanently remove all{' '}
                    <strong className="text-white">{deleteConfirm.uris.length} selected videos</strong>{' '}
                    from OmniDrop. Any copies separately saved to your phone will remain untouched.
                  </>
                ) : (
                  <>
                    This will permanently remove <strong className="text-white">{deleteConfirm.label}</strong>{' '}
                    from OmniDrop. Any copy separately saved to your phone will remain untouched.
                  </>
                )}
              </p>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setDeleteConfirm(null)}
                  className="vis-btn-secondary px-4 py-2.5 rounded-xl text-xs"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={isDeleting}
                  onClick={handleConfirmDelete}
                  className="px-4 py-2.5 rounded-xl text-xs font-semibold bg-red-600 text-white hover:bg-red-500 disabled:opacity-50"
                >
                  {isDeleting
                    ? 'Deleting...'
                    : deleteConfirm.uris.length > 1
                    ? `Delete ${deleteConfirm.uris.length} videos`
                    : 'Delete'}
                </button>
              </div>
            </div>
          </div>
        )}

      {/* Duplicate Finder Modal */}
      {duplicatesOpen &&
        renderPortal(
          <div className="fixed inset-0 z-[100] bg-black/80 flex items-end sm:items-center justify-center p-0 sm:p-4 animate-fade-in">
            <div className="w-full max-w-lg max-h-[82vh] bg-[#141414] border border-white/[0.1] rounded-t-2xl sm:rounded-2xl flex flex-col overflow-hidden shadow-2xl">
              <div className="p-4 border-b border-white/[0.08] flex items-center justify-between">
                <div>
                  <h3 className="text-base font-bold text-white">Duplicate Videos</h3>
                  <p className="text-xs text-neutral-400">
                    {duplicateGroups.length} group{duplicateGroups.length === 1 ? '' : 's'} with matching copies
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setDuplicatesOpen(false)}
                  className="w-8 h-8 rounded-full flex items-center justify-center text-neutral-400 hover:text-white"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="p-3 overflow-y-auto space-y-3">
                {duplicateGroups.map((group, idx) => (
                  <div key={idx} className="p-3 rounded-2xl bg-[#1b1b1b] space-y-2">
                    <div className="text-xs font-semibold text-white truncate">
                      {group[0].title}
                    </div>
                    <div className="space-y-1.5">
                      {group.map((copy, cIdx) => (
                        <div
                          key={copy.uri}
                          className="flex items-center justify-between gap-2 p-2 rounded-xl bg-[#242424]"
                        >
                          <div className="min-w-0">
                            <div className="text-xs text-neutral-200 truncate">
                              {cIdx === 0 ? 'Original copy' : `Copy #${cIdx + 1}`} · {formatSize(copy.size)}
                            </div>
                            <div className="text-[11px] text-neutral-500 truncate">{copy.fileName || copy.uri}</div>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              setDuplicatesOpen(false);
                              setDeleteConfirm({ uris: [copy.uri], label: copy.title });
                            }}
                            className="p-2 rounded-lg text-red-400 hover:bg-red-500/15 shrink-0"
                            title="Delete this copy"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

      {/* Extract Audio Progress Modal */}
      {extractState &&
        extractState.open &&
        renderPortal(
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/80 animate-fade-in">
            <div className="w-full max-w-sm rounded-2xl bg-[#161616] border border-white/[0.1] p-5 space-y-4 shadow-2xl">
              <div className="flex items-center justify-between">
                <h3 className="text-base font-bold text-white">Convert to Audio</h3>
                {extractState.done && (
                  <button
                    type="button"
                    onClick={() => setExtractState(null)}
                    className="text-neutral-400 hover:text-white"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>

              <p className="text-xs text-neutral-300 truncate">{extractState.title}</p>

              {!extractState.done ? (
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-neutral-400 flex items-center gap-1.5">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-accent" />
                      <span>Converting audio...</span>
                    </span>
                    <span className="text-accent font-semibold tabular-nums">{extractState.percent}%</span>
                  </div>
                  <div className="w-full h-1.5 rounded-full bg-neutral-800 overflow-hidden">
                    <div
                      className="h-full rounded-full bg-accent transition-all duration-150"
                      style={{ width: `${extractState.percent}%` }}
                    />
                  </div>
                </div>
              ) : extractState.error ? (
                <div className="p-3 rounded-xl bg-red-500/10 text-xs text-red-300">
                  {extractState.error}
                </div>
              ) : (
                <div className="space-y-3">
                  <p className="text-xs text-emerald-300">
                    Saved to Music/OmniDrop ({extractState.fileName || 'audio'})
                  </p>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        if (extractState.uri) VideoDownloader.openAudio({ uri: extractState.uri }).catch(() => {});
                        setExtractState(null);
                      }}
                      className="vis-btn flex-1 py-2.5 rounded-xl text-xs"
                    >
                      Play Audio
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        if (extractState.uri) {
                          VideoDownloader.shareAudio({ uri: extractState.uri, title: extractState.title }).catch(() => {});
                        }
                        setExtractState(null);
                      }}
                      className="vis-btn-secondary flex-1 py-2.5 rounded-xl text-xs"
                    >
                      Share
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
    </div>
  );
};
