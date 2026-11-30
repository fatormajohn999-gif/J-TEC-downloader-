import React from 'react';
import { Clipboard, Download, X, Link as LinkIcon } from 'lucide-react';
import { detectPlatform } from '../services/api';

interface ClipboardPromptModalProps {
  detectedUrl: string;
  onConfirm: (url: string) => void;
  onDismiss: () => void;
}

export const ClipboardPromptModal: React.FC<ClipboardPromptModalProps> = ({
  detectedUrl,
  onConfirm,
  onDismiss,
}) => {
  if (!detectedUrl) return null;

  const platform = detectPlatform(detectedUrl);
  const platformName =
    platform === 'tiktok'
      ? 'TikTok'
      : platform === 'youtube'
      ? 'YouTube'
      : platform === 'instagram'
      ? 'Instagram'
      : platform === 'facebook'
      ? 'Facebook'
      : 'Video';

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-fade-in">
      <div className="vis-surface w-full max-w-sm rounded-2xl p-5 shadow-2xl space-y-4">
        <div className="flex items-center justify-between pb-3 border-b border-white/[0.08]">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-accent-soft text-accent flex items-center justify-center shrink-0">
              <Clipboard className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-white truncate">
                Link detected in clipboard
              </h3>
              <p className="text-xs text-neutral-400 truncate">
                {platformName} link ready to download
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onDismiss}
            className="w-9 h-9 rounded-full flex items-center justify-center text-neutral-400 hover:text-white hover:bg-white/[0.06] transition shrink-0"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-3 rounded-xl bg-[#1b1b1b] border border-white/[0.06] flex items-center gap-2.5 overflow-hidden">
          <LinkIcon className="w-4 h-4 text-accent shrink-0" />
          <span className="text-xs text-neutral-300 truncate">
            {detectedUrl}
          </span>
        </div>

        <div className="flex gap-2.5 pt-1">
          <button
            type="button"
            onClick={onDismiss}
            className="vis-btn-secondary flex-1 py-3 px-4 rounded-xl text-xs whitespace-nowrap"
          >
            Ignore
          </button>
          <button
            type="button"
            onClick={() => onConfirm(detectedUrl)}
            className="vis-btn flex-1 py-3 px-4 rounded-xl text-xs flex items-center justify-center gap-1.5 whitespace-nowrap"
          >
            <Download className="w-4 h-4" />
            <span>Load Link</span>
          </button>
        </div>
      </div>
    </div>
  );
};
