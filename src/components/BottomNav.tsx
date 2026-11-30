import React from 'react';
import { ArrowDownToLine, PlaySquare, Image, Settings, Info } from 'lucide-react';

export type NavTab = 'home' | 'videos' | 'photos' | 'settings' | 'about';

interface BottomNavProps {
  currentTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  hasUpdate?: boolean;
  hasUnreadWhatsNew?: boolean;
}

export const BottomNav: React.FC<BottomNavProps> = ({
  currentTab,
  onSelectTab,
  hasUpdate,
  hasUnreadWhatsNew,
}) => {
  const tabs: Array<{
    id: NavTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
  }> = [
    { id: 'home', label: 'Download', icon: ArrowDownToLine },
    { id: 'videos', label: 'Videos', icon: PlaySquare },
    { id: 'photos', label: 'Photos', icon: Image },
    { id: 'settings', label: 'Settings', icon: Settings },
    { id: 'about', label: 'About', icon: Info },
  ];

  return (
    <nav className="fixed bottom-0 left-0 right-0 z-40 bg-black/95 backdrop-blur-md border-t border-white/[0.08] px-2 pt-1.5 pb-safe">
      <div className="max-w-md mx-auto grid grid-cols-5 items-center">
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const isActive = currentTab === tab.id;

          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => onSelectTab(tab.id)}
              className={`relative flex flex-col items-center justify-center min-h-[52px] py-1 px-1 transition-colors ${
                isActive ? 'text-accent' : 'text-neutral-500 hover:text-neutral-300'
              }`}
            >
              <div className="relative flex items-center justify-center">
                <Icon className={`w-5 h-5 ${isActive ? 'text-accent stroke-[2.25]' : 'stroke-[1.75]'}`} />
                {tab.id === 'settings' && hasUpdate && (
                  <span className="absolute -top-0.5 -right-1 w-2 h-2 rounded-full bg-amber-500" />
                )}
                {tab.id === 'about' && hasUnreadWhatsNew && (
                  <span className="absolute -top-0.5 -right-1 w-2 h-2 rounded-full bg-accent" />
                )}
              </div>
              <span
                className={`text-[11px] mt-1 tracking-tight whitespace-nowrap ${
                  isActive ? 'text-accent font-semibold' : 'text-neutral-500 font-medium'
                }`}
              >
                {tab.label}
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
};
