import React from 'react';
import { DownloadCloud, Smartphone, Share2, Search, SlidersHorizontal } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';

interface HeaderProps {
  serverStatus: 'connected' | 'checking' | 'offline';
  serverLatency: number | null;
  onRefreshHealth: () => void;
  onOpenSettings: () => void;
}

export const Header: React.FC<HeaderProps> = ({
  serverStatus,
  serverLatency,
  onRefreshHealth,
  onOpenSettings,
}) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showIOSModal, setShowIOSModal] = React.useState(false);

  let ledClass = 'led-rose';
  let label = 'OFFLINE';

  if (serverStatus === 'checking') {
    ledClass = 'led-amber';
    label = 'PING...';
  } else if (serverStatus === 'connected' && serverLatency !== null) {
    if (serverLatency > 3000) {
      ledClass = 'led-amber';
      label = 'SLEEPING';
    } else if (serverLatency < 400) {
      ledClass = 'led-emerald';
      label = `${serverLatency}ms`;
    } else if (serverLatency < 1500) {
      ledClass = 'led-amber';
      label = `${serverLatency}ms`;
    } else {
      ledClass = 'led-rose';
      label = `${serverLatency}ms`;
    }
  }

  return (
    <header className="sticky top-0 z-40 bg-black/95 backdrop-blur-md border-b border-neutral-800 px-4 py-3">
      <div className="max-w-md mx-auto flex items-center justify-between gap-3">
        {/* VISHO style Brand */}
        <div className="flex items-center gap-2">
          <span className="text-xl font-black tracking-wider text-white">
            J-TEC<span className="text-accent ml-0.5">▶</span>
          </span>
          <span className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-neutral-900 text-neutral-400 border border-neutral-800">
            Downloader
          </span>
        </div>

        {/* Server status & Actions */}
        <div className="flex items-center gap-2.5">
          {isInstallable && !isInstalled && (
            <button
              onClick={install}
              className="p-2 rounded-full bg-neutral-900 border border-neutral-800 text-neutral-300 hover:text-white"
              title="Install app"
            >
              <Smartphone className="w-4 h-4 text-accent" />
            </button>
          )}

          {isIOS && !isInstalled && (
            <button
              onClick={() => setShowIOSModal(true)}
              className="p-2 rounded-full bg-neutral-900 border border-neutral-800 text-neutral-300 hover:text-white"
              title="Add to Home Screen"
            >
              <Share2 className="w-4 h-4 text-accent" />
            </button>
          )}

          {/* Server Latency Pill */}
          <button
            onClick={onRefreshHealth}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-neutral-900 border border-neutral-800 text-xs font-medium text-neutral-200 tabular-nums hover:border-neutral-700 transition"
            title="Tap to ping server"
          >
            <span className={`w-2 h-2 rounded-full shrink-0 ${ledClass}`} />
            <span>{label}</span>
          </button>

          <button
            onClick={onOpenSettings}
            className="p-2 rounded-full bg-neutral-900 border border-neutral-800 text-neutral-300 hover:text-white"
            title="Settings"
          >
            <SlidersHorizontal className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* iOS Modal */}
      {showIOSModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm animate-fade-in">
          <div className="vis-surface w-full max-w-sm rounded-2xl p-6 shadow-2xl space-y-4">
            <h3 className="text-base font-bold text-white">Install J-TEC Downloader</h3>
            <ol className="text-xs text-neutral-300 space-y-2 list-decimal list-inside bg-neutral-900 p-4 rounded-xl border border-neutral-800">
              <li>Tap the <strong className="text-white">Share</strong> button in Safari.</li>
              <li>Select <strong className="text-accent">Add to Home Screen</strong>.</li>
              <li>Tap <strong className="text-white">Add</strong> in top right.</li>
            </ol>
            <button
              onClick={() => setShowIOSModal(false)}
              className="vis-btn w-full py-2.5 rounded-xl text-xs uppercase"
            >
              Close
            </button>
          </div>
        </div>
      )}
    </header>
  );
};
