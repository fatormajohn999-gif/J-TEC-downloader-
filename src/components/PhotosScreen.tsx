import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  Image as ImageIcon,
  Share2,
  Trash2,
  Search,
  RefreshCw,
  ShieldAlert,
  ChevronLeft,
  CheckSquare,
  Check,
  X,
} from 'lucide-react';
import { PhotoLibraryItem } from '../types';
import { VideoDownloader } from '../plugins/videoDownloader';
import { Capacitor } from '@capacitor/core';
import { EmptyState } from './EmptyState';
import { MediaThumbnail } from './MediaThumbnail';

interface PhotosScreenProps {
  onRefreshTrigger?: number;
  externalSearchSignal?: number;
}

export const PhotosScreen: React.FC<PhotosScreenProps> = ({
  onRefreshTrigger,
  externalSearchSignal = 0,
}) => {
  const isNative = Capacitor.isNativePlatform();
  const [photos, setPhotos] = useState<PhotoLibraryItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [hasPermission, setHasPermission] = useState<boolean | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [viewMode, setViewMode] = useState<'byPost' | 'all'>('all');
  const [activePostTitle, setActivePostTitle] = useState<string | null>(null);

  const [isMultiSelectMode, setIsMultiSelectMode] = useState(false);
  const [selectedUris, setSelectedUris] = useState<Set<string>>(new Set());
  const pressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [deleteConfirm, setDeleteConfirm] = useState<string[] | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (externalSearchSignal > 0) setSearchOpen(true);
  }, [externalSearchSignal]);

  const showNotice = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice(null), 3000);
  };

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
    } catch {
      // Ignore error
    } finally {
      setIsLoading(false);
    }
  }, [isNative]);

  const handleRequestPermission = async () => {
    try {
      await VideoDownloader.requestVideoPermission();
      setTimeout(loadLibrary, 500);
    } catch {}
  };

  useEffect(() => {
    loadLibrary();
  }, [loadLibrary, onRefreshTrigger]);

  const formatSize = (bytes: number) => {
    if (!bytes) return '0 MB';
    const mb = bytes / (1024 * 1024);
    if (mb < 1) return `${(bytes / 1024).toFixed(0)} KB`;
    if (mb >= 1000) return `${(mb / 1024).toFixed(2)} GB`;
    return `${mb.toFixed(1)} MB`;
  };

  const formatDate = (timestamp: number) => {
    if (!timestamp) return '';
    return new Date(timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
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

  const groupedPhotos = useMemo(() => {
    const map = new Map<string, PhotoLibraryItem[]>();
    const todayStr = new Date().toDateString();
    const yesterdayStr = new Date(Date.now() - 86400000).toDateString();

    for (const p of filteredPhotos) {
      const timestamp = p.dateAdded || Date.now();
      const d = new Date(timestamp);
      const dStr = d.toDateString();
      let groupKey = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
      if (dStr === todayStr) groupKey = 'Today';
      else if (dStr === yesterdayStr) groupKey = 'Yesterday';

      const list = map.get(groupKey) || [];
      list.push(p);
      map.set(groupKey, list);
    }
    return Array.from(map.entries());
  }, [filteredPhotos]);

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
      });
    }

    return result.sort((a, b) => b.dateAdded - a.dateAdded);
  }, [filteredPhotos]);

  const currentPost = useMemo(() => {
    if (!activePostTitle) return null;
    return posts.find((p) => p.postTitle === activePostTitle) || null;
  }, [posts, activePostTitle]);

  const visiblePhotoList = currentPost ? currentPost.photos : filteredPhotos;

  const toggleSelectUri = (uri: string) => {
    setSelectedUris((prev) => {
      const next = new Set(prev);
      if (next.has(uri)) next.delete(uri);
      else next.add(uri);
      return next;
    });
  };

  const handlePointerDown = (uri: string) => {
    if (isMultiSelectMode) return;
    pressTimerRef.current = setTimeout(() => {
      setIsMultiSelectMode(true);
      setSelectedUris(new Set([uri]));
    }, 450);
  };

  const handlePointerUp = () => {
    if (pressTimerRef.current) {
      clearTimeout(pressTimerRef.current);
      pressTimerRef.current = null;
    }
  };

  const handlePhotoClick = (photo: PhotoLibraryItem, index: number, sourceList: PhotoLibraryItem[]) => {
    if (isMultiSelectMode) {
      toggleSelectUri(photo.uri);
      return;
    }
    const uris = sourceList.map((p) => p.uri);
    VideoDownloader.openPhotoViewer({
      uris,
      index,
      postTitle: photo.postTitle || 'Photos',
    }).catch(() => {});
  };

  const handleShareSelected = async () => {
    const first = photos.find((p) => selectedUris.has(p.uri));
    if (!first) return;
    try {
      await VideoDownloader.shareVideo({
        uri: first.uri,
        title: first.postTitle || first.fileName,
      });
    } catch {
      showNotice('Could not share selected photo.');
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteConfirm || deleteConfirm.length === 0) return;
    setIsDeleting(true);
    try {
      const res = await VideoDownloader.deletePhotos(
        deleteConfirm.length === 1 ? { uri: deleteConfirm[0] } : { uris: deleteConfirm }
      );
      if (res && !res.cancelled) {
        const deletedSet = new Set(deleteConfirm);
        setPhotos((prev) => prev.filter((p) => !deletedSet.has(p.uri)));
        setSelectedUris(new Set());
        setIsMultiSelectMode(false);
        setDeleteConfirm(null);
        showNotice(`Deleted ${deleteConfirm.length} photo${deleteConfirm.length > 1 ? 's' : ''}`);
        await loadLibrary();
      } else {
        setDeleteConfirm(null);
      }
    } catch {
      showNotice('Could not delete selected photos.');
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <div className="space-y-3.5 pb-28">
      {isNative && hasPermission === false && (
        <div className="vis-surface p-6 rounded-2xl text-center space-y-4">
          <div className="w-12 h-12 mx-auto rounded-2xl bg-amber-500/15 flex items-center justify-center text-amber-400">
            <ShieldAlert className="w-6 h-6" />
          </div>
          <div className="space-y-1">
            <h3 className="text-base font-bold text-white">Media permission required</h3>
            <p className="text-xs text-neutral-400">
              Allow media access to view and organize downloaded photos.
            </p>
          </div>
          <button type="button" onClick={handleRequestPermission} className="vis-btn w-full py-3 rounded-xl text-sm">
            Allow Access
          </button>
        </div>
      )}

      {notice && (
        <div className="px-3.5 py-2.5 rounded-xl text-xs font-medium bg-[#1c1c1c] text-white border border-white/[0.08] animate-fade-in">
          {notice}
        </div>
      )}

      {/* VISHO-style top tab strip */}
      <div className="flex items-center justify-between gap-2 border-b border-white/[0.06] pb-2">
        <div className="flex items-center gap-5">
          {[
            { id: 'all' as const, label: 'All Photos' },
            { id: 'byPost' as const, label: 'Posts' },
          ].map((tab) => {
            const isActive = viewMode === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setViewMode(tab.id);
                  setActivePostTitle(null);
                  setIsMultiSelectMode(false);
                  setSelectedUris(new Set());
                }}
                className={`relative py-1.5 text-sm font-semibold whitespace-nowrap transition-colors ${
                  isActive ? 'text-accent' : 'text-neutral-400 hover:text-neutral-200'
                }`}
              >
                {tab.label}
                {isActive && <span className="absolute left-0 right-0 -bottom-2 h-0.5 rounded-full bg-accent" />}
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
            title="Search photos"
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
            title="Select photos"
          >
            <CheckSquare className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={loadLibrary}
            className="w-9 h-9 rounded-full flex items-center justify-center text-neutral-300 hover:text-white transition"
            title="Refresh"
          >
            <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Collapsible search */}
      {searchOpen && (
        <div className="relative animate-fade-in">
          <Search className="w-4 h-4 text-neutral-500 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search photos..."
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
      )}

      {/* Multi-select batch bar */}
      {isMultiSelectMode && (
        <div className="vis-surface p-2.5 rounded-2xl flex items-center justify-between gap-2 animate-fade-in">
          <div className="flex items-center gap-2">
            <span className="text-xs font-semibold text-white pl-1 tabular-nums">
              {selectedUris.size} selected
            </span>
            <button
              type="button"
              onClick={() => {
                if (selectedUris.size === visiblePhotoList.length) {
                  setSelectedUris(new Set());
                } else {
                  setSelectedUris(new Set(visiblePhotoList.map((p) => p.uri)));
                }
              }}
              className="text-xs font-medium text-accent px-2 py-1"
            >
              {selectedUris.size === visiblePhotoList.length ? 'Clear' : 'Select All'}
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={selectedUris.size === 0}
              onClick={handleShareSelected}
              className="vis-btn-secondary p-2 rounded-xl text-white disabled:opacity-40"
              title="Share"
            >
              <Share2 className="w-4 h-4" />
            </button>
            <button
              type="button"
              disabled={selectedUris.size === 0}
              onClick={() => setDeleteConfirm(Array.from(selectedUris))}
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

      {viewMode === 'byPost' && currentPost ? (
        <div className="space-y-3">
          <div className="vis-surface px-3.5 py-2.5 rounded-2xl flex items-center justify-between">
            <button
              type="button"
              onClick={() => {
                setActivePostTitle(null);
                setIsMultiSelectMode(false);
                setSelectedUris(new Set());
              }}
              className="flex items-center gap-1.5 text-accent font-semibold text-xs"
            >
              <ChevronLeft className="w-4 h-4" />
              <span>All Posts</span>
            </button>
            <span className="text-xs text-neutral-400 tabular-nums">
              {currentPost.photos.length} photos
            </span>
          </div>

          <h3 className="text-sm font-semibold text-white px-0.5">{currentPost.postTitle}</h3>

          <div className="grid grid-cols-3 gap-1.5">
            {currentPost.photos.map((photo, idx) => {
              const isSelected = selectedUris.has(photo.uri);
              return (
                <div
                  key={photo.id || photo.uri}
                  onPointerDown={() => handlePointerDown(photo.uri)}
                  onPointerUp={handlePointerUp}
                  onPointerCancel={handlePointerUp}
                  onClick={() => handlePhotoClick(photo, idx, currentPost.photos)}
                  className={`relative aspect-square rounded-lg overflow-hidden bg-[#141414] cursor-pointer ${
                    isSelected ? 'ring-2 ring-accent' : ''
                  }`}
                >
                  <MediaThumbnail
                    src={photo.thumbnail || photo.uri}
                    alt={photo.fileName}
                    mediaType="photo"
                    iconClassName="w-5 h-5"
                  />
                  {isMultiSelectMode && (
                    <div
                      className={`absolute top-2 right-2 w-5 h-5 rounded-full flex items-center justify-center border ${
                        isSelected ? 'bg-accent border-accent text-white' : 'bg-black/60 border-white/70'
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
      ) : viewMode === 'byPost' ? (
        <div className="space-y-2.5">
          {posts.length === 0 ? (
            <EmptyState
              icon={ImageIcon}
              title="No photo posts yet"
              message="Saved photo slideshows will appear grouped by post here."
            />
          ) : (
            posts.map((post) => (
              <div
                key={post.postTitle}
                onClick={() => setActivePostTitle(post.postTitle)}
                className="vis-card p-3 rounded-2xl flex gap-3 items-center cursor-pointer"
              >
                <div className="relative w-18 h-18 rounded-xl overflow-hidden bg-neutral-900 shrink-0">
                  <MediaThumbnail
                    src={post.coverPhoto.thumbnail || post.coverPhoto.uri}
                    alt={post.postTitle}
                    mediaType="photo"
                    iconClassName="w-5 h-5"
                  />
                  <span className="absolute bottom-1 left-1 px-1.5 py-0.5 rounded bg-black/75 text-[10px] font-medium text-white tabular-nums">
                    {post.photos.length}P
                  </span>
                </div>
                <div className="flex-1 min-w-0 space-y-1">
                  <span className="text-xs text-neutral-400">{formatDate(post.dateAdded)}</span>
                  <h3 className="font-semibold text-sm text-white line-clamp-2">{post.postTitle}</h3>
                  <p className="text-xs text-neutral-500 tabular-nums">{formatSize(post.totalSize)}</p>
                </div>
              </div>
            ))
          )}
        </div>
      ) : (
        <div>
          {isLoading && photos.length === 0 ? (
            <div className="grid grid-cols-3 gap-1.5 animate-pulse">
              {[1, 2, 3, 4, 5, 6].map((i) => (
                <div key={i} className="aspect-square bg-[#161616] rounded-lg" />
              ))}
            </div>
          ) : groupedPhotos.length === 0 ? (
            <EmptyState
              icon={ImageIcon}
              title="No photos found"
              message="Downloaded photos will appear here."
            />
          ) : (
            <div className="space-y-5">
              {groupedPhotos.map(([dateGroup, groupItems]) => (
                <div key={dateGroup} className="space-y-2">
                  <h3 className="text-sm font-medium text-neutral-300 px-0.5">{dateGroup}</h3>
                  <div className="grid grid-cols-3 gap-1.5">
                    {groupItems.map((photo) => {
                      const flatIndex = filteredPhotos.findIndex((p) => p.uri === photo.uri);
                      const isSelected = selectedUris.has(photo.uri);
                      return (
                        <div
                          key={photo.id || photo.uri}
                          onPointerDown={() => handlePointerDown(photo.uri)}
                          onPointerUp={handlePointerUp}
                          onPointerCancel={handlePointerUp}
                          onClick={() => handlePhotoClick(photo, flatIndex >= 0 ? flatIndex : 0, filteredPhotos)}
                          className={`relative aspect-square rounded-lg overflow-hidden bg-[#141414] cursor-pointer ${
                            isSelected ? 'ring-2 ring-accent' : ''
                          }`}
                        >
                          <MediaThumbnail
                            src={photo.thumbnail || photo.uri}
                            alt={photo.fileName}
                            mediaType="photo"
                            iconClassName="w-5 h-5"
                          />
                          {isMultiSelectMode && (
                            <div
                              className={`absolute top-2 right-2 w-5 h-5 rounded-full flex items-center justify-center border ${
                                isSelected ? 'bg-accent border-accent text-white' : 'bg-black/60 border-white/70'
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
        </div>
      )}

      {/* Batch Delete Confirmation Modal */}
      {deleteConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-fade-in">
          <div className="w-full max-w-sm rounded-2xl bg-[#161616] border border-white/[0.1] p-5 space-y-4 shadow-2xl">
            <h3 className="text-base font-bold text-white">Delete photos?</h3>
            <p className="text-xs text-neutral-300 leading-relaxed">
              This will permanently remove <strong className="text-white tabular-nums">{deleteConfirm.length}</strong> selected photo{deleteConfirm.length === 1 ? '' : 's'} from your device.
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
                {isDeleting ? 'Deleting...' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
