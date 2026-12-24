import React, { useState } from 'react';
import {
  SlidersHorizontal,
  KeyRound,
  ShieldCheck,
  RotateCcw,
  Copy,
  Check,
  AlertTriangle,
  AlertCircle,
  Save,
  Lock,
  DownloadCloud,
  ArrowRightLeft,
  RefreshCw,
  LogOut,
  Info,
  Server,
  Layers,
} from 'lucide-react';
import {
  AppSettings,
  DevSessionSummary,
  GatewayAdminKeyGeneratedResult,
  GatewayAdminKeyStatus,
  GatewayConfigSettings,
  GatewayRoutingStrategy,
} from '../../types';
import { LocalActiveSessionMeta, LocalStorageBackend } from '../../services/localDevAuth';

interface DeveloperSettingsTabProps {
  gatewaySettings: GatewayConfigSettings;
  onChangeGatewaySettings: (settings: GatewayConfigSettings) => void;
  onSaveGatewaySettings: () => Promise<void>;
  savingSettings: boolean;
  settingsToast: string;

  // Admin Key Management
  gatewayAdminKey: string;
  adminKeyStatus: GatewayAdminKeyStatus | null;
  onChangeGatewayAdminKey: (val: string) => void;
  onBootstrapAdminKey: () => Promise<void>;
  onRotateAdminKey: () => Promise<void>;
  onRevokePreviousKey: () => Promise<void>;
  adminKeyBusy: boolean;
  adminKeyError: string;
  adminKeyFeedback: string;
  generatedKeyReveal: GatewayAdminKeyGeneratedResult | null;

  // Cluster Sync
  onSyncCluster: (source: 'primary' | 'backup') => Promise<void>;
  onExportBundle: () => Promise<string>;
  onImportBundle: (bundle: string) => Promise<void>;
  syncingGateways: boolean;

  // Local Security & Session
  sessionMeta: LocalActiveSessionMeta | null;
  storageBackend: LocalStorageBackend;
  activeSessions: DevSessionSummary[];
  onRegenerateTotp: (code: string) => Promise<void>;
  onSignOut: () => void;
}

export function DeveloperSettingsTab({
  gatewaySettings,
  onChangeGatewaySettings,
  onSaveGatewaySettings,
  savingSettings,
  settingsToast,
  gatewayAdminKey,
  adminKeyStatus,
  onChangeGatewayAdminKey,
  onBootstrapAdminKey,
  onRotateAdminKey,
  onRevokePreviousKey,
  adminKeyBusy,
  adminKeyError,
  adminKeyFeedback,
  generatedKeyReveal,
  onSyncCluster,
  onExportBundle,
  onImportBundle,
  syncingGateways,
  sessionMeta,
  storageBackend,
  activeSessions,
  onRegenerateTotp,
  onSignOut,
}: DeveloperSettingsTabProps) {
  const [copiedKey, setCopiedKey] = useState<boolean>(false);
  const [copiedSyncBundle, setCopiedSyncBundle] = useState<boolean>(false);
  const [syncBundleText, setSyncBundleText] = useState<string>('');
  const [importBundleText, setImportBundleText] = useState<string>('');
  const [bundleActionMsg, setBundleActionMsg] = useState<string>('');
  const [totpRegenCode, setTotpRegenCode] = useState<string>('');
  const [regenBusy, setRegenBusy] = useState<boolean>(false);

  const handleCopyGeneratedKey = (text: string) => {
    navigator.clipboard.writeText(text).then(() => {
      setCopiedKey(true);
      setTimeout(() => setCopiedKey(false), 2500);
    });
  };

  const handleExport = async () => {
    try {
      const bundle = await onExportBundle();
      setSyncBundleText(bundle);
      setBundleActionMsg('Cluster bundle exported successfully.');
    } catch (err: unknown) {
      setBundleActionMsg(err instanceof Error ? err.message : 'Export failed');
    }
  };

  const handleImport = async () => {
    if (!importBundleText.trim()) return;
    try {
      await onImportBundle(importBundleText.trim());
      setBundleActionMsg('Cluster bundle imported and applied.');
      setImportBundleText('');
    } catch (err: unknown) {
      setBundleActionMsg(err instanceof Error ? err.message : 'Import failed');
    }
  };

  return (
    <div className="space-y-8">
      {/* Cluster Routing & Resilience Settings */}
      <div className="p-6 rounded-2xl bg-neutral-900/80 border border-neutral-800 space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-neutral-800/80 pb-4">
          <div>
            <h3 className="text-sm font-bold text-neutral-100 flex items-center gap-2">
              <SlidersHorizontal className="w-4 h-4 text-indigo-400" />
              Cluster Routing & Circuit Breaker Engine
            </h3>
            <p className="text-xs text-neutral-400 mt-1">
              Dynamic worker selection algorithms, failover boundaries, and failure isolation policies.
            </p>
          </div>

          <button
            onClick={onSaveGatewaySettings}
            disabled={savingSettings}
            className="px-4 py-2 text-xs font-bold rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white transition flex items-center justify-center gap-2 cursor-pointer shadow disabled:opacity-50"
          >
            {savingSettings ? (
              <RefreshCw className="w-4 h-4 animate-spin" />
            ) : (
              <Save className="w-4 h-4" />
            )}
            <span>Save & Apply</span>
          </button>
        </div>

        {settingsToast && (
          <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-xs text-emerald-300 flex items-center gap-2">
            <Check className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{settingsToast}</span>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
          {/* Routing Strategy */}
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-neutral-300">Routing Strategy</label>
            <select
              value={gatewaySettings.routingStrategy}
              onChange={(e) =>
                onChangeGatewaySettings({
                  ...gatewaySettings,
                  routingStrategy: e.target.value as GatewayRoutingStrategy,
                })
              }
              className="w-full px-3 py-2 text-xs bg-neutral-950 border border-neutral-800 rounded-xl text-neutral-200 focus:outline-none focus:border-indigo-500 transition"
            >
              <option value="adaptive">Adaptive (Healthy + Latency + Load)</option>
              <option value="latency">Least Latency (Fastest Ping)</option>
              <option value="least_loaded">Least Loaded (Fewest Active)</option>
              <option value="round_robin">Round Robin</option>
              <option value="priority">Priority Order</option>
            </select>
            <p className="text-[11px] text-neutral-500">
              Adapts dynamically across all 4 equal peer download workers.
            </p>
          </div>

          {/* Max Retry Attempts */}
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-neutral-300">Max Retry Attempts</label>
            <input
              type="number"
              min={1}
              max={4}
              value={gatewaySettings.maxRetryAttempts}
              onChange={(e) =>
                onChangeGatewaySettings({
                  ...gatewaySettings,
                  maxRetryAttempts: Math.max(1, Math.min(4, parseInt(e.target.value) || 1)),
                })
              }
              className="w-full px-3 py-2 text-xs bg-neutral-950 border border-neutral-800 rounded-xl text-neutral-200 focus:outline-none focus:border-indigo-500 transition"
            />
            <p className="text-[11px] text-neutral-500">
              Attempts other workers before headers arrive (1 to 4).
            </p>
          </div>

          {/* Circuit Breaker Threshold */}
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-neutral-300">
              Circuit Breaker Threshold
            </label>
            <input
              type="number"
              min={1}
              max={10}
              value={gatewaySettings.circuitBreakerThreshold}
              onChange={(e) =>
                onChangeGatewaySettings({
                  ...gatewaySettings,
                  circuitBreakerThreshold: Math.max(1, parseInt(e.target.value) || 1),
                })
              }
              className="w-full px-3 py-2 text-xs bg-neutral-950 border border-neutral-800 rounded-xl text-neutral-200 focus:outline-none focus:border-indigo-500 transition"
            />
            <p className="text-[11px] text-neutral-500">
              Consecutive failures before tripping worker to OPEN.
            </p>
          </div>

          {/* Circuit Cooldown Ms */}
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-neutral-300">Circuit Cooldown (ms)</label>
            <input
              type="number"
              min={5000}
              step={1000}
              value={gatewaySettings.circuitCooldownMs}
              onChange={(e) =>
                onChangeGatewaySettings({
                  ...gatewaySettings,
                  circuitCooldownMs: Math.max(1000, parseInt(e.target.value) || 5000),
                })
              }
              className="w-full px-3 py-2 text-xs bg-neutral-950 border border-neutral-800 rounded-xl text-neutral-200 focus:outline-none focus:border-indigo-500 transition"
            />
            <p className="text-[11px] text-neutral-500">
              Time an open worker waits before testing recovery probes.
            </p>
          </div>

          {/* Connect Timeout Ms */}
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-neutral-300">Connect Timeout (ms)</label>
            <input
              type="number"
              min={1000}
              step={500}
              value={gatewaySettings.connectTimeoutMs}
              onChange={(e) =>
                onChangeGatewaySettings({
                  ...gatewaySettings,
                  connectTimeoutMs: Math.max(1000, parseInt(e.target.value) || 5000),
                })
              }
              className="w-full px-3 py-2 text-xs bg-neutral-950 border border-neutral-800 rounded-xl text-neutral-200 focus:outline-none focus:border-indigo-500 transition"
            />
            <p className="text-[11px] text-neutral-500">
              Maximum socket connection time before failing over.
            </p>
          </div>

          {/* Automatic Failover Toggle */}
          <div className="space-y-1.5 flex flex-col justify-center">
            <label className="text-xs font-semibold text-neutral-300">Failover Mode</label>
            <label className="flex items-center gap-2 cursor-pointer mt-2">
              <input
                type="checkbox"
                checked={gatewaySettings.failoverEnabled}
                onChange={(e) =>
                  onChangeGatewaySettings({
                    ...gatewaySettings,
                    failoverEnabled: e.target.checked,
                  })
                }
                className="w-4 h-4 accent-indigo-500 rounded"
              />
              <span className="text-xs text-neutral-300">
                Enable automatic peer failover on worker errors
              </span>
            </label>
          </div>
        </div>
      </div>

      {/* Gateway Admin Key Management */}
      <div className="p-6 rounded-2xl bg-neutral-900/80 border border-neutral-800 space-y-6">
        <div className="border-b border-neutral-800/80 pb-4">
          <div className="flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-amber-400" />
            <h3 className="text-sm font-bold text-neutral-100">Gateway Admin Key Security</h3>
            <span
              className={`text-[10px] px-2 py-0.5 rounded-full font-bold uppercase border ${
                adminKeyStatus?.configured
                  ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
                  : 'bg-amber-500/15 text-amber-400 border-amber-500/30'
              }`}
            >
              {adminKeyStatus?.configured ? 'KEY CONFIGURED' : 'BOOTSTRAP REQUIRED'}
            </span>
          </div>
          <p className="text-xs text-neutral-400 mt-1">
            256-bit cryptographically secure token required for cluster configuration changes.
          </p>
        </div>

        {/* Generated Key Reveal Banner */}
        {generatedKeyReveal && (
          <div className="p-4 rounded-xl bg-amber-500/15 border-2 border-amber-500/50 space-y-3">
            <div className="flex items-center gap-2 text-amber-400 font-bold text-xs uppercase">
              <AlertTriangle className="w-4 h-4" />
              <span>Generated 256-bit Admin Key (Shown Once)</span>
            </div>
            <p className="text-xs text-neutral-300">
              Copy this key immediately. For complete zero-downtime persistence on Render, also configure it as the <code className="bg-neutral-900 px-1.5 py-0.5 rounded text-amber-300 font-mono">GATEWAY_ADMIN_KEY</code> environment variable on your Render Gateway service.
            </p>
            <div className="flex items-center gap-2 bg-neutral-950 p-3 rounded-lg border border-amber-500/30">
              <span className="font-mono text-xs text-amber-300 select-all break-all flex-1">
                {generatedKeyReveal.adminKey}
              </span>
              <button
                onClick={() => handleCopyGeneratedKey(generatedKeyReveal.adminKey)}
                className="px-3 py-1.5 text-xs font-bold rounded-lg bg-amber-500 text-neutral-950 hover:bg-amber-400 transition flex items-center gap-1.5 shrink-0 cursor-pointer"
              >
                {copiedKey ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copiedKey ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
          </div>
        )}

        {adminKeyFeedback && (
          <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-xs text-emerald-300 flex items-center gap-2">
            <Check className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{adminKeyFeedback}</span>
          </div>
        )}

        {adminKeyError && (
          <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-300 flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
            <span>{adminKeyError}</span>
          </div>
        )}

        <div className="space-y-4">
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-neutral-300">Active Admin Key (in Memory)</label>
            <input
              type="password"
              value={gatewayAdminKey}
              onChange={(e) => onChangeGatewayAdminKey(e.target.value)}
              placeholder="Paste GATEWAY_ADMIN_KEY..."
              className="w-full px-3 py-2 text-xs font-mono bg-neutral-950 border border-neutral-800 rounded-xl text-neutral-200 placeholder-neutral-600 focus:outline-none focus:border-indigo-500 transition"
            />
            <p className="text-[11px] text-neutral-500">
              Never stored in local disk/storage. Kept exclusively in transient memory during your session.
            </p>
          </div>

          <div className="flex flex-wrap gap-3 pt-2">
            {!adminKeyStatus?.configured ? (
              <button
                onClick={onBootstrapAdminKey}
                disabled={adminKeyBusy}
                className="px-4 py-2 text-xs font-bold rounded-xl bg-amber-500 text-neutral-950 hover:bg-amber-400 transition flex items-center gap-2 cursor-pointer disabled:opacity-50"
              >
                <KeyRound className="w-3.5 h-3.5" />
                <span>Bootstrap Initial Admin Key</span>
              </button>
            ) : (
              <>
                <button
                  onClick={onRotateAdminKey}
                  disabled={adminKeyBusy}
                  className="px-4 py-2 text-xs font-bold rounded-xl bg-neutral-800 hover:bg-neutral-700 text-neutral-200 border border-neutral-700 transition flex items-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Rotate Key (Zero-Lockout)</span>
                </button>
                {adminKeyStatus?.previousKeyGraceActive && (
                  <button
                    onClick={onRevokePreviousKey}
                    disabled={adminKeyBusy}
                    className="px-4 py-2 text-xs font-bold rounded-xl bg-red-500/20 text-red-300 border border-red-500/40 hover:bg-red-500/30 transition flex items-center gap-2 cursor-pointer disabled:opacity-50"
                  >
                    <Lock className="w-3.5 h-3.5" />
                    <span>Revoke Previous Grace Key</span>
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      {/* Encrypted Cluster Sync & Backup */}
      <div className="p-6 rounded-2xl bg-neutral-900/80 border border-neutral-800 space-y-6">
        <div className="border-b border-neutral-800/80 pb-4">
          <div className="flex items-center gap-2">
            <ArrowRightLeft className="w-4 h-4 text-indigo-400" />
            <h3 className="text-sm font-bold text-neutral-100">
              Encrypted Gateway Cluster Synchronization
            </h3>
          </div>
          <p className="text-xs text-neutral-400 mt-1">
            Safely mirror worker configurations and routing policies between Gateway A and Gateway B using AES-256 encrypted sync payloads.
          </p>
        </div>

        {bundleActionMsg && (
          <div className="p-3 rounded-xl bg-neutral-950 border border-neutral-800 text-xs text-neutral-300">
            {bundleActionMsg}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Automatic Cluster Sync */}
          <div className="p-4 rounded-xl bg-neutral-950 border border-neutral-800 space-y-3">
            <h4 className="text-xs font-bold text-neutral-200">Live Gateway A &lt;-&gt; Gateway B Sync</h4>
            <p className="text-xs text-neutral-400">
              Pushes encrypted configuration directly from Primary Gateway A to Backup Gateway B.
            </p>
            <button
              onClick={() => onSyncCluster('primary')}
              disabled={syncingGateways}
              className="w-full py-2 px-3 text-xs font-bold rounded-xl bg-neutral-800 hover:bg-neutral-700 text-neutral-200 border border-neutral-700 transition flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${syncingGateways ? 'animate-spin' : ''}`} />
              <span>Synchronize Gateway A to B</span>
            </button>
          </div>

          {/* Manual Encrypted Bundle Export / Import */}
          <div className="p-4 rounded-xl bg-neutral-950 border border-neutral-800 space-y-3">
            <h4 className="text-xs font-bold text-neutral-200">Manual Encrypted Bundle Migration</h4>
            <div className="flex gap-2">
              <button
                onClick={handleExport}
                className="flex-1 py-1.5 px-3 text-xs font-semibold rounded-lg bg-neutral-800 hover:bg-neutral-700 text-neutral-300 transition"
              >
                Export Bundle
              </button>
              <button
                onClick={handleImport}
                disabled={!importBundleText.trim()}
                className="flex-1 py-1.5 px-3 text-xs font-semibold rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white transition disabled:opacity-50"
              >
                Import Bundle
              </button>
            </div>
            {syncBundleText && (
              <textarea
                readOnly
                value={syncBundleText}
                className="w-full h-20 p-2 text-[10px] font-mono bg-neutral-900 border border-neutral-800 rounded-lg text-neutral-300"
              />
            )}
            <input
              type="text"
              value={importBundleText}
              onChange={(e) => setImportBundleText(e.target.value)}
              placeholder="Paste encrypted bundle string..."
              className="w-full px-3 py-1.5 text-xs font-mono bg-neutral-900 border border-neutral-800 rounded-lg text-neutral-200 placeholder-neutral-600 focus:outline-none"
            />
          </div>
        </div>
      </div>

      {/* Local Owner Vault & Sessions */}
      <div className="p-6 rounded-2xl bg-neutral-900/80 border border-neutral-800 space-y-6">
        <div className="border-b border-neutral-800/80 pb-4">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-emerald-400" />
            <h3 className="text-sm font-bold text-neutral-100">Local Security Vault & Session</h3>
          </div>
          <p className="text-xs text-neutral-400 mt-1">
            Local owner credentials and TOTP authenticator are stored strictly offline via encrypted storage.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs font-mono">
          <div className="p-3 rounded-xl bg-neutral-950 border border-neutral-800">
            <div className="text-neutral-500 text-[11px]">Storage Backend</div>
            <div className="text-neutral-200 font-bold mt-1">
              {storageBackend === 'android_keystore'
                ? 'Android Keystore AES-256'
                : 'WebCrypto IndexedDB AES-256'}
            </div>
          </div>
          <div className="p-3 rounded-xl bg-neutral-950 border border-neutral-800">
            <div className="text-neutral-500 text-[11px]">Session Expiration</div>
            <div className="text-neutral-200 font-bold mt-1">
              {sessionMeta ? new Date(sessionMeta.expiresAt).toLocaleTimeString() : 'Active'}
            </div>
          </div>
        </div>

        <div className="pt-2 flex justify-between items-center">
          <span className="text-xs text-neutral-400">
            {activeSessions.length} active developer session{activeSessions.length === 1 ? '' : 's'} registered.
          </span>
          <button
            onClick={onSignOut}
            className="px-4 py-2 text-xs font-bold rounded-xl bg-red-500/15 text-red-300 border border-red-500/30 hover:bg-red-500/25 transition flex items-center gap-2 cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Sign Out of Developer Options</span>
          </button>
        </div>
      </div>
    </div>
  );
}
