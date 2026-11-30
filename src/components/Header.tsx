import React from 'react';
import { Smartphone, Share2, Search, Settings } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';

interface HeaderProps {
  onOpenSettings: () => void;
  onOpenSearch?: () => void;
}

export const Header: React.FC<HeaderProps> = ({
  onOpenSettings,
  onOpenSearch,
}) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showIOSModal, setShowIOSModal] = React.useState(false);

  return (
    <header className="sticky top-0 z-40 bg-black/95 backdrop-blur-md border-b border-white/[0.06] px-4 py-2.5">
      <div className="max-w-md mx-auto flex items-center justify-between gap-3">
        {/* Clean VISHO-inspired Wordmark */}
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-display text-xl font-extrabold tracking-tight text-white flex items-center whitespace-nowrap">
            J-TEC
            <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-accent text-white text-[10px] ml-1.5">
              ▶
            </span>
          </span>
          <span className="text-xs font-medium text-neutral-400 truncate">
            Downloader
          </span>
        </div>

        {/* Simple monochrome icon actions */}
        <div className="flex items-center gap-1 shrink-0">
          {isInstallable && !isInstalled && (
            <button
              type="button"
              onClick={install}
              className="w-11 h-11 rounded-full flex items-center justify-center text-neutral-300 hover:text-white hover:bg-white/[0.06] transition"
              title="Install app"
              aria-label="Install app"
            >
              <Smartphone className="w-5 h-5 text-accent" />
            </button>
          )}

          {isIOS && !isInstalled && (
            <button
              type="button"
              onClick={() => setShowIOSModal(true)}
              className="w-11 h-11 rounded-full flex items-center justify-center text-neutral-300 hover:text-white hover:bg-white/[0.06] transition"
              title="Add to Home Screen"
              aria-label="Add to Home Screen"
            >
              <Share2 className="w-5 h-5 text-accent" />
            </button>
          )}

          {onOpenSearch && (
            <button
              type="button"
              onClick={onOpenSearch}
              className="w-11 h-11 rounded-full flex items-center justify-center text-neutral-200 hover:text-white hover:bg-white/[0.06] transition"
              title="Search saved media"
              aria-label="Search saved media"
            >
              <Search className="w-5 h-5" />
            </button>
          )}

          <button
            type="button"
            onClick={onOpenSettings}
            className="w-11 h-11 rounded-full flex items-center justify-center text-neutral-200 hover:text-white hover:bg-white/[0.06] transition"
            title="Settings"
            aria-label="Settings"
          >
            <Settings className="w-5 h-5" />
          </button>
        </div>
      </div>

      {/* iOS Add to Home Screen Modal */}
      {showIOSModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-4 backdrop-blur-sm animate-fade-in">
          <div className="vis-surface w-full max-w-sm rounded-2xl p-6 shadow-2xl space-y-4">
            <h3 className="text-base font-bold text-white">Install J-TEC Downloader</h3>
            <ol className="text-xs text-neutral-300 space-y-2 list-decimal list-inside bg-neutral-900 p-4 rounded-xl border border-white/[0.08]">
              <li>Tap the <strong className="text-white">Share</strong> button in Safari.</li>
              <li>Select <strong className="text-accent">Add to Home Screen</strong>.</li>
              <li>Tap <strong className="text-white">Add</strong> in the top right.</li>
            </ol>
            <button
              type="button"
              onClick={() => setShowIOSModal(false)}
              className="vis-btn w-full py-3 rounded-xl text-sm"
            >
              Close
            </button>
          </div>
        </div>
      )}
    </header>
  );
};
