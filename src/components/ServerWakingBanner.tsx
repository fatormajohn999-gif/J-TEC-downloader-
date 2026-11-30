import React from 'react';
import { Loader2 } from 'lucide-react';

interface ServerWakingBannerProps {
  isWaking: boolean;
  attempt?: number;
}

export const ServerWakingBanner: React.FC<ServerWakingBannerProps> = ({ isWaking }) => {
  if (!isWaking) return null;

  return (
    <div className="mb-4 p-3.5 rounded-2xl vis-surface flex items-center gap-3 animate-fade-in">
      <div className="w-9 h-9 rounded-xl bg-accent-soft text-accent flex items-center justify-center shrink-0">
        <Loader2 className="w-4 h-4 animate-spin" />
      </div>
      <div className="flex-1 min-w-0">
        <h4 className="text-sm font-semibold text-white truncate">
          Starting download service...
        </h4>
        <p className="text-xs text-neutral-400 mt-0.5">
          Connecting to server, please wait a moment.
        </p>
      </div>
    </div>
  );
};
