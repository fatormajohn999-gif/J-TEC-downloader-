import React from 'react';
import { DownloadCloud, Play, Image, Settings, Info } from 'lucide-react';

export type NavTab = 'home' | 'videos' | 'photos' | 'settings' | 'about';

interface BottomNavProps {
  currentTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  videoCount?: number;
  photoCount?: number;
  hasUpdate?: boolean;
  hasUnreadWhatsNew?: boolean;
}

export const BottomNav: React.FC<BottomNavProps> = ({
  currentTab,
  onSelectTab,
  videoCount,
  photoCount,
  hasUpdate,
  hasUnreadWhatsNew,
}) => {
  const tabs = [
    {
      id: 'home' as NavTab,
      label: 'Download',
      icon: DownloadCloud,
    },
    {
      id: 'videos' as NavTab,
      label: 'Videos',
      icon: Play,
      badge: videoCount && videoCount > 0 ? videoCount : undefined,
    },
    {
      id: 'photos' as NavTab,
      label: 'Photos',
      icon: Image,
      badge: photoCount && photoCount > 0 ? photoCount : undefined,
    },
    {
      id: 'settings' as NavTab,
      label: 'Settings',
      icon: Settings,
    },
    {
      id: 'about' as NavTab,
      label: 'About',
      icon: Info,
    },
  ];

  return (
    <nav className="fixed bottom-0 left-0 right-0 z-40 bg-black border-t border-neutral-900 px-4 py-2 pb-safe">
      <div className="max-w-md mx-auto grid grid-cols-5 items-center">
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const isActive = currentTab === tab.id;

          return (
            <button
              key={tab.id}
              onClick={() => onSelectTab(tab.id)}
              className={`relative flex flex-col items-center justify-center py-1.5 px-1 transition-colors ${
                isActive ? 'text-accent' : 'text-neutral-400 hover:text-neutral-200'
              }`}
            >
              <div className="relative flex items-center justify-center">
                <Icon className={`w-5 h-5 ${isActive ? 'text-accent' : ''}`} />
                {tab.badge !== undefined && (
                  <span className="absolute -top-1.5 -right-3 px-1.5 py-0.2 text-[9px] font-bold rounded-full bg-accent text-black min-w-4 text-center tabular-nums">
                    {tab.badge > 99 ? '99+' : tab.badge}
                  </span>
                )}
                {tab.id === 'settings' && hasUpdate && (
                  <span className="absolute -top-1 -right-1.5 w-2 h-2 rounded-full bg-amber-500 animate-pulse" />
                )}
                {tab.id === 'about' && hasUnreadWhatsNew && (
                  <span className="absolute -top-1 -right-1.5 w-2 h-2 rounded-full bg-accent animate-pulse" />
                )}
              </div>
              <span className={`text-[11px] mt-1 font-medium tracking-tight whitespace-nowrap ${isActive ? 'text-accent font-semibold' : 'text-neutral-400'}`}>
                {tab.label}
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
};
