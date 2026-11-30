import React, { useState, useEffect, useCallback } from 'react';
import {
  X,
  Layers,
  HardDrive,
  BatteryCharging,
  ChevronRight,
  ChevronLeft,
  CheckCircle2,
} from 'lucide-react';
import { VideoDownloader, SystemChecksResult } from '../plugins/videoDownloader';

interface FirstRunSetupModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const SETUP_COMPLETED_STORAGE_KEY = 'omnidrop_setup_completed_v1';

export const FirstRunSetupModal: React.FC<FirstRunSetupModalProps> = ({
  isOpen,
  onClose,
}) => {
  const [step, setStep] = useState<number>(1);
  const [checks, setChecks] = useState<SystemChecksResult>({
    overlayGranted: false,
    notificationsGranted: false,
    mediaGranted: false,
    installUpdatesGranted: false,
    batteryUnrestricted: false,
    floatingServiceRunning: false,
  });

  useEffect(() => {
    if (isOpen) {
      setStep(1);
    }
  }, [isOpen]);

  const refreshChecks = useCallback(async () => {
    try {
      const res = await VideoDownloader.getSystemChecks();
      if (res) {
        setChecks(res);
      }
    } catch {}
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    refreshChecks();

    const onFocus = () => refreshChecks();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refreshChecks();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    const poll = setInterval(refreshChecks, 2000);

    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      clearInterval(poll);
    };
  }, [isOpen, refreshChecks]);

  if (!isOpen) return null;

  const markCompletedAndClose = () => {
    try {
      localStorage.setItem(SETUP_COMPLETED_STORAGE_KEY, 'true');
    } catch {}
    onClose();
  };

  const handleNext = () => {
    if (step < 3) {
      setStep(step + 1);
      refreshChecks();
    } else {
      markCompletedAndClose();
    }
  };

  const handleFixOverlay = async () => {
    try {
      await VideoDownloader.requestOverlayPermission();
    } catch {}
    setTimeout(refreshChecks, 800);
  };

  const handleFixNotifications = async () => {
    try {
      await VideoDownloader.requestNotificationPermission();
    } catch {}
    setTimeout(refreshChecks, 800);
  };

  const handleFixMedia = async () => {
    try {
      await VideoDownloader.requestVideoPermission();
    } catch {}
    setTimeout(refreshChecks, 800);
  };

  const handleFixBattery = async () => {
    try {
      await VideoDownloader.requestBatteryUnrestricted();
    } catch {}
    setTimeout(refreshChecks, 800);
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/85 backdrop-blur-md flex items-center justify-center p-4 animate-fade-in">
      <div className="w-full max-w-md rounded-2xl bg-[#141414] border border-white/[0.1] p-5 space-y-4 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between pb-3 border-b border-white/[0.08]">
          <div className="min-w-0">
            <h3 className="text-base font-bold text-white truncate">
              Welcome to J-TEC Downloader
            </h3>
            <p className="text-xs text-neutral-400 tabular-nums">
              Step {step} of 3
            </p>
          </div>

          <button
            type="button"
            onClick={markCompletedAndClose}
            className="vis-btn-secondary px-3 py-1.5 rounded-xl text-xs flex items-center gap-1 shrink-0"
          >
            <span>Skip</span>
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Stepper indicator */}
        <div className="grid grid-cols-3 gap-1.5">
          {[1, 2, 3].map((idx) => (
            <div
              key={idx}
              className={`h-1 rounded-full transition-all ${
                idx <= step ? 'bg-accent' : 'bg-neutral-800'
              }`}
            />
          ))}
        </div>

        {/* Step 1: Overlay & Notifications */}
        {step === 1 && (
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <Layers className="w-4 h-4 text-accent shrink-0" />
              <h4 className="text-sm font-semibold text-white">
                Quick-Download &amp; Alerts
              </h4>
            </div>
            <p className="text-xs text-neutral-400 leading-relaxed">
              Allow overlay access for the floating quick-download button and notifications so you can track download progress.
            </p>

            <div className="space-y-2">
              <div className="p-3.5 rounded-xl bg-[#1d1d1d] border border-white/[0.06] flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-white truncate">
                    Display over other apps
                  </div>
                  <div className="text-[11px] text-neutral-400 mt-0.5">
                    {checks.overlayGranted ? 'Allowed' : 'Needed for floating quick-download button'}
                  </div>
                </div>
                {checks.overlayGranted ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                ) : (
                  <button
                    type="button"
                    onClick={handleFixOverlay}
                    className="vis-btn-secondary px-3 py-1.5 rounded-lg text-xs text-accent shrink-0"
                  >
                    Allow
                  </button>
                )}
              </div>

              <div className="p-3.5 rounded-xl bg-[#1d1d1d] border border-white/[0.06] flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-white truncate">
                    Notifications
                  </div>
                  <div className="text-[11px] text-neutral-400 mt-0.5">
                    {checks.notificationsGranted ? 'Allowed' : 'Download progress and completion alerts'}
                  </div>
                </div>
                {checks.notificationsGranted ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                ) : (
                  <button
                    type="button"
                    onClick={handleFixNotifications}
                    className="vis-btn-secondary px-3 py-1.5 rounded-lg text-xs text-accent shrink-0"
                  >
                    Allow
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Step 2: Media Access */}
        {step === 2 && (
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <HardDrive className="w-4 h-4 text-accent shrink-0" />
              <h4 className="text-sm font-semibold text-white">
                Media Library Access
              </h4>
            </div>
            <p className="text-xs text-neutral-400 leading-relaxed">
              Lets J-TEC Downloader organize, play, and manage videos and photos saved to your device gallery.
            </p>

            <div className="p-3.5 rounded-xl bg-[#1d1d1d] border border-white/[0.06] flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-xs font-semibold text-white truncate">
                  Videos &amp; Photos Access
                </div>
                <div className="text-[11px] text-neutral-400 mt-0.5">
                  {checks.mediaGranted ? 'Allowed' : 'Required to browse saved videos and photos'}
                </div>
              </div>
              {checks.mediaGranted ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
              ) : (
                <button
                  type="button"
                  onClick={handleFixMedia}
                  className="vis-btn-secondary px-3 py-1.5 rounded-lg text-xs text-accent shrink-0"
                >
                  Allow
                </button>
              )}
            </div>
          </div>
        )}

        {/* Step 3: Battery Unrestricted */}
        {step === 3 && (
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <BatteryCharging className="w-4 h-4 text-accent shrink-0" />
              <h4 className="text-sm font-semibold text-white">
                Reliable Background Downloads
              </h4>
            </div>
            <p className="text-xs text-neutral-400 leading-relaxed">
              Prevents your phone from pausing active downloads when you switch apps or lock your screen.
            </p>

            <div className="p-3.5 rounded-xl bg-[#1d1d1d] border border-white/[0.06] flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-xs font-semibold text-white truncate">
                  Battery optimization
                </div>
                <div className="text-[11px] text-neutral-400 mt-0.5">
                  {checks.batteryUnrestricted ? 'Unrestricted' : 'Tap to set J-TEC Downloader to Unrestricted'}
                </div>
              </div>
              {checks.batteryUnrestricted ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
              ) : (
                <button
                  type="button"
                  onClick={handleFixBattery}
                  className="vis-btn-secondary px-3 py-1.5 rounded-lg text-xs text-accent shrink-0"
                >
                  Configure
                </button>
              )}
            </div>
          </div>
        )}

        {/* Footer navigation */}
        <div className="flex items-center justify-between gap-2 pt-3 border-t border-white/[0.08]">
          {step > 1 ? (
            <button
              type="button"
              onClick={() => setStep(step - 1)}
              className="vis-btn-secondary px-4 py-2.5 rounded-xl text-xs flex items-center gap-1 whitespace-nowrap"
            >
              <ChevronLeft className="w-4 h-4" />
              <span>Back</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={markCompletedAndClose}
              className="px-3 py-2.5 rounded-xl text-xs text-neutral-400 hover:text-white whitespace-nowrap"
            >
              Skip setup
            </button>
          )}

          <button
            type="button"
            onClick={handleNext}
            className="vis-btn px-5 py-2.5 rounded-xl text-xs flex items-center gap-1.5 whitespace-nowrap"
          >
            <span>{step < 3 ? 'Next' : 'Done'}</span>
            {step < 3 && <ChevronRight className="w-4 h-4" />}
          </button>
        </div>
      </div>
    </div>
  );
};
