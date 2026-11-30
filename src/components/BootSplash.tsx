import React, { useEffect, useState } from 'react';

interface BootSplashProps {
  reduceAnimations?: boolean;
  onFinish: () => void;
}

export const BootSplash: React.FC<BootSplashProps> = ({
  reduceAnimations = false,
  onFinish,
}) => {
  const [progress, setProgress] = useState(reduceAnimations ? 100 : 15);
  const [fadingOut, setFadingOut] = useState(false);

  useEffect(() => {
    if (reduceAnimations) {
      onFinish();
      return;
    }

    const interval = setInterval(() => {
      setProgress((prev) => (prev >= 100 ? 100 : Math.min(100, prev + 8)));
    }, 80);

    const fadeTimer = setTimeout(() => {
      setFadingOut(true);
    }, 950);

    const doneTimer = setTimeout(() => {
      onFinish();
    }, 1200);

    return () => {
      clearInterval(interval);
      clearTimeout(fadeTimer);
      clearTimeout(doneTimer);
    };
  }, [reduceAnimations, onFinish]);

  if (reduceAnimations) return null;

  return (
    <div
      className={`fixed inset-0 z-[100] bg-black flex flex-col items-center justify-center px-6 transition-opacity duration-250 ${
        fadingOut ? 'opacity-0 pointer-events-none' : 'opacity-100'
      }`}
    >
      <div className="w-full max-w-xs flex flex-col items-center space-y-6">
        <div className="w-16 h-16 rounded-2xl bg-[#161616] border border-white/[0.08] flex items-center justify-center">
          <span className="text-2xl text-accent font-extrabold">▶</span>
        </div>

        <div className="text-center space-y-1">
          <div className="font-display text-xl font-extrabold tracking-tight text-white">
            J-TEC Downloader
          </div>
          <div className="text-xs text-neutral-400">
            Preparing your media library
          </div>
        </div>

        <div className="w-48 h-1 rounded-full bg-neutral-900 overflow-hidden">
          <div
            className="h-full rounded-full bg-accent transition-all duration-100"
            style={{ width: `${progress}%` }}
          />
        </div>
      </div>
    </div>
  );
};
