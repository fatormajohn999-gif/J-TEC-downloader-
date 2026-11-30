import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Image as ImageIcon,
  Share2,
  Trash2,
  Search,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Layers,
  Grid,
  ChevronLeft,
} from 'lucide-react';
import { PhotoLibraryItem } from '../types';
import { VideoDownloader } from '../plugins/videoDownloader';
import { Capacitor } from '@capacitor/core';
import { EmptyState } from './EmptyState';

interface PhotosScreenProps {
  onRefreshTrigger?: number;
}

export const PhotosScreen: React.FC<PhotosScreenProps> = ({ onRefreshTrigger }) => {
  const isNative = Capacitor.isNativePlatform();
  const [photos, setPhotos] = useState<PhotoLibraryItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [hasPermission, setHasPermission] = useState<boolean | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [viewMode, setViewMode] = useState<'byPost' | 'all'>('byPost');
  const [activePostTitle, setActivePostTitle] = useState<string | null>(null);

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

      const res = await VideoDownloader.getPhotoLibrary();
      if (res && Array.isArray(res.photos)) {
        setPhotos(res.photos);
      }
    } catch (e) {
      console.warn('Failed to load photo library', e);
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

  const formatSize = (bytes: number) => {
    if (!bytes) return '0 MB';
    const mb = bytes / (1024 * 1024);
    if (mb >= 1000) return `${(mb / 1024).toFixed(2)} GB`;
    return `${mb.toFixed(1)} MB`;
  };

  const formatDate = (timestamp: number) => {
    if (!timestamp) return '';
    const d = new Date(timestamp);
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  };

  const filteredPhotos = useMemo(() => {
    if (!searchQuery.trim()) return photos;
    const q = searchQuery.toLowerCase().trim();
    return photos.filter(
      (p) =>
        (p.postTitle && p.postTitle.toLowerCase().includes(q)) ||
        (p.fileName && p.fileName.toLowerCase().includes(q)) ||
        (p.platform && p.platform.toLowerCase().includes(q))
    );
  }, [photos, searchQuery]);

  const posts = useMemo(() => {
    const map = new Map<string, PhotoLibraryItem[]>();
    for (const p of filteredPhotos) {
      const key = p.postTitle || p.fileName || 'Untitled Post';
      const list = map.get(key) || [];
      list.push(p);
      map.set(key, list);
    }

    const result: {
      postTitle: string;
      coverPhoto: PhotoLibraryItem;
      photos: PhotoLibraryItem[];
      totalSize: number;
      dateAdded: number;
      platform?: string;
    }[] = [];

    for (const [title, list] of map.entries()) {
      const sorted = [...list].sort((a, b) => (b.dateAdded || 0) - (a.dateAdded || 0));
      const totalSize = sorted.reduce((acc, curr) => acc + (curr.size || 0), 0);
      result.push({
        postTitle: title,
        coverPhoto: sorted[0],
        photos: sorted,
        totalSize,
        dateAdded: sorted[0]?.dateAdded || 0,
        platform: sorted[0]?.platform || 'tiktok',
      });
    }

    return result.sort((a, b) => b.dateAdded - a.dateAdded);
  }, [filteredPhotos]);

  const totalSizeBytes = useMemo(() => {
    return filteredPhotos.reduce((acc, p) => acc + (p.size || 0), 0);
  }, [filteredPhotos]);

  const currentPost = useMemo(() => {
    if (!activePostTitle) return null;
    return posts.find((p) => p.postTitle === activePostTitle) || null;
  }, [posts, activePostTitle]);

  const handlePhotoClick = (photo: PhotoLibraryItem, index: number, sourceList: PhotoLibraryItem[]) => {
    const uris = sourceList.map((p) => p.uri);
    VideoDownloader.openPhotoViewer({
      uris,
      index,
      postTitle: photo.postTitle || 'OmniDrop Photos',
    }).catch((err) => {
      console.warn('Failed to open photo viewer', err);
    });
  };

  return (
    <div className="space-y-4 pb-28">
      {!isNative && (
        <div className="vis-surface p-3 rounded-xl flex items-center gap-2.5 text-xs text-neutral-300">
          <Sparkles className="w-4 h-4 text-accent shrink-0" />
          <span>Your photo library is synced directly with Pictures/OmniDrop.</span>
        </div>
      )}

      {isNative && hasPermission === false && (
        <div className="vis-surface p-6 rounded-2xl text-center space-y-4">
          <div className="w-14 h-14 mx-auto rounded-2xl bg-amber-950/60 border border-amber-500/50 flex items-center justify-center text-amber-400">
            <ShieldAlert className="w-7 h-7" />
          </div>
          <div className="space-y-1">
            <h3 className="text-sm font-bold text-white">Permission Required</h3>
            <p className="text-xs text-neutral-400">OmniDrop requires media access to view downloaded photos.</p>
          </div>
          <button onClick={handleRequestPermission} className="vis-btn w-full py-2.5 rounded-xl text-xs uppercase">
            Allow Access
          </button>
        </div>
      )}

      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-sm font-bold text-white">Photos Library</h2>
          <p className="text-xs text-neutral-400">
            {filteredPhotos.length} photos • {formatSize(totalSizeBytes)}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <div className="flex items-center bg-neutral-900 border border-neutral-800 rounded-lg p-0.5">
            <button
              onClick={() => {
                setViewMode('byPost');
                setActivePostTitle(null);
              }}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition flex items-center gap-1.5 ${
                viewMode === 'byPost' ? 'bg-accent text-black' : 'text-neutral-400'
              }`}
            >
              <Layers className="w-3.5 h-3.5" />
              <span>Posts</span>
            </button>
            <button
              onClick={() => {
                setViewMode('all');
                setActivePostTitle(null);
              }}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition flex items-center gap-1.5 ${
                viewMode === 'all' ? 'bg-accent text-black' : 'text-neutral-400'
              }`}
            >
              <Grid className="w-3.5 h-3.5" />
              <span>All</span>
            </button>
          </div>
        </div>
      </div>

      <div className="relative">
        <Search className="w-4 h-4 text-neutral-500 absolute left-3 top-1/2 -translate-y-1/2" />
        <input
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="Search photos..."
          className="vis-input w-full pl-9 pr-8 py-2 rounded-xl text-xs"
        />
        {searchQuery && (
          <button onClick={() => setSearchQuery('')} className="absolute right-3 top-1/2 -translate-y-1/2 text-neutral-400">
            ✕
          </button>
        )}
      </div>

      {viewMode === 'byPost' && currentPost ? (
        <div className="space-y-3">
          <div className="flex items-center justify-between bg-neutral-900 p-3 rounded-xl border border-neutral-800">
            <button
              onClick={() => setActivePostTitle(null)}
              className="flex items-center gap-1 text-accent font-medium text-xs"
            >
              <ChevronLeft className="w-4 h-4" />
              <span>Back to Posts</span>
            </button>
            <span className="text-xs text-neutral-400">{currentPost.photos.length} photos</span>
          </div>

          <h3 className="text-sm font-bold text-white px-1">{currentPost.postTitle}</h3>

          <div className="grid grid-cols-3 gap-2">
            {currentPost.photos.map((photo, idx) => (
              <div
                key={photo.id || photo.uri}
                onClick={() => handlePhotoClick(photo, idx, currentPost.photos)}
                className="vis-card relative aspect-square rounded-xl overflow-hidden bg-neutral-950 cursor-pointer"
              >
                <img src={photo.thumbnail || photo.uri} alt={photo.fileName} className="w-full h-full object-cover" loading="lazy" />
              </div>
            ))}
          </div>
        </div>
      ) : viewMode === 'byPost' ? (
        <div className="space-y-3">
          {posts.length === 0 ? (
            <EmptyState icon={ImageIcon} title="No Photo Posts" message="Downloaded photo slideshows will appear here." />
          ) : (
            posts.map((post) => (
              <div
                key={post.postTitle}
                onClick={() => setActivePostTitle(post.postTitle)}
                className="vis-card p-3 rounded-2xl flex gap-3 items-center cursor-pointer group"
              >
                <div className="relative w-20 h-20 rounded-xl overflow-hidden bg-neutral-950 shrink-0">
                  <img src={post.coverPhoto.thumbnail || post.coverPhoto.uri} alt={post.postTitle} className="w-full h-full object-cover" loading="lazy" />
                  <span className="absolute bottom-1 right-1 px-1.5 py-0.5 rounded bg-black/8opath text-[9px] font-bold text-accent">
                    {post.photos.length}P
                  </span>
                </div>
                <div className="flex-1 min-w-0 space-y-1">
                  <span className="text-[10px] text-neutral-500 font-mono">{formatDate(post.dateAdded)}</span>
                  <h3 className="font-bold text-xs text-white line-clamp-2 group-hover:text-accent transition">{post.postTitle}</h3>
                  <p className="text-[11px] text-neutral-400 font-mono">{formatSize(post.totalSize)}</p>
                </div>
              </div>
            ))
          )}
        </div>
      ) : (
        <div>
          {filteredPhotos.length === 0 ? (
            <EmptyState icon={ImageIcon} title="No Photos" message="Saved photos will appear here." />
          ) : (
            <div className="grid grid-cols-3 gap-2">
              {filteredPhotos.map((photo, idx) => (
                <div
                  key={photo.id || photo.uri}
                  onClick={() => handlePhotoClick(photo, idx, filteredPhotos)}
                  className="vis-card relative aspect-square rounded-xl overflow-hidden bg-neutral-950 cursor-pointer"
                >
                  <img src={photo.thumbnail || photo.uri} alt={photo.fileName} className="w-full h-full object-cover" loading="lazy" />
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
