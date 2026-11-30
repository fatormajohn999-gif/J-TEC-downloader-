import React from 'react';
import { LucideIcon } from 'lucide-react';

interface EmptyStateProps {
  icon: LucideIcon;
  title: string;
  message: string;
  compact?: boolean;
  tone?: 'accent' | 'emerald' | 'amber' | 'muted';
}

export const EmptyState: React.FC<EmptyStateProps> = ({
  icon: Icon,
  title,
  message,
  compact = false,
  tone = 'accent',
}) => {
  const iconBoxStyle =
    tone === 'emerald'
      ? 'text-emerald-400 bg-emerald-500/10'
      : tone === 'amber'
      ? 'text-amber-400 bg-amber-500/10'
      : tone === 'muted'
      ? 'text-neutral-400 bg-neutral-800'
      : 'text-accent bg-accent-soft';

  return (
    <div
      className={`vis-surface rounded-2xl text-center flex flex-col items-center justify-center ${
        compact ? 'px-4 py-6 space-y-2.5' : 'px-6 py-10 space-y-3'
      }`}
    >
      <div
        className={`rounded-2xl flex items-center justify-center shrink-0 ${
          compact ? 'w-11 h-11' : 'w-14 h-14'
        } ${iconBoxStyle}`}
      >
        <Icon className={compact ? 'w-5 h-5' : 'w-6 h-6'} />
      </div>
      <div className="space-y-1 max-w-xs mx-auto">
        <h4 className="text-sm font-semibold text-white">
          {title}
        </h4>
        <p className="text-xs text-neutral-400 leading-relaxed">
          {message}
        </p>
      </div>
    </div>
  );
};
