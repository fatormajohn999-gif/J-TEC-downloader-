import React, { useEffect, useState } from 'react';
import { Film, Images, Music } from 'lucide-react';
import { sanitizeMediaThumbnailSrc } from '../utils/thumbnail';

interface MediaThumbnailProps {
  src?: string | null;
  alt: string;
  mediaType?: 'video' | 'photo' | 'audio';
  className?: string;
  iconClassName?: string;
  eager?: boolean;
}

export const MediaThumbnail: React.FC<MediaThumbnailProps> = ({
  src,
  alt,
  mediaType = 'video',
  className = 'w-full h-full object-cover',
  iconClassName = 'w-6 h-6',
  eager = false,
}) => {
  const safeSrc = sanitizeMediaThumbnailSrc(src);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  useEffect(() => {
    if (safeSrc && failedSrc && safeSrc !== failedSrc) {
      setFailedSrc(null);
    }
  }, [safeSrc, failedSrc]);

  const showFallback = !safeSrc || failedSrc === safeSrc;

  if (showFallback) {
    const FallbackIcon =
      mediaType === 'photo' ? Images : mediaType === 'audio' ? Music : Film;
    return (
      <div
        className="w-full h-full flex flex-col items-center justify-center bg-[#141416] text-neutral-500 select-none"
        aria-label={alt || 'OmniDrop media'}
      >
        <div className="w-9 h-9 rounded-xl bg-accent-soft flex items-center justify-center text-accent/90">
          <FallbackIcon className={iconClassName} />
        </div>
      </div>
    );
  }

  return (
    <img
      src={safeSrc}
      alt={alt}
      className={className}
      loading={eager ? 'eager' : 'lazy'}
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailedSrc(safeSrc)}
      onLoad={(e) => {
        if (e.currentTarget.naturalWidth === 0) {
          setFailedSrc(safeSrc);
        }
      }}
    />
  );
};
