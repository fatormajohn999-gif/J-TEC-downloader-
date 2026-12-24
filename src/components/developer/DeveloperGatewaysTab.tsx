import React, { useState } from 'react';
import {
  Network,
  Server,
  Eye,
  EyeOff,
  Copy,
  Check,
  RefreshCw,
  AlertTriangle,
  AlertCircle,
  CheckCircle2,
  Lock,
  KeyRound,
  RotateCcw,
  Sliders,
  ArrowRightLeft,
  DownloadCloud,
} from 'lucide-react';
import {
  AppSettings,
  GatewayAdminKeyStatus,
  GatewaySummaryData,
  ServerHealthProbe,
} from '../../types';

interface DeveloperGatewaysTabProps {
  settings: AppSettings;
  gatewayAUrl: string;
  gatewayBUrl: string;
  gatewayAName: string;
  gatewayBName: string;
  gatewayApiKey: string;
  gatewayBackupApiKey: string;
  gatewayAdminKey: string;
  adminKeyStatus: GatewayAdminKeyStatus | null;
  gatewayAProbe: ServerHealthProbe | null;
  gatewayBProbe: ServerHealthProbe | null;
  activeGatewayLabel: string;
  autoSwitchToBackup: boolean;
  keepBackupAwake: boolean;
  onChangeGatewayAUrl: (val: string) => void;
  onChangeGatewayBUrl: (val: string) => void;
  onChangeGatewayAName: (val: string) => void;
  onChangeGatewayBName: (val: string) => void;
  onChangeGatewayApiKey: (val: string) => void;
  onChangeGatewayBackupApiKey: (val: string) => void;
  onChangeGatewayAdminKey: (val: string) => void;
  onChangeAutoSwitch: (val: boolean) => void;
  onChangeKeepAwake: (val: boolean) => void;
  onSaveGateways: () => Promise<void>;
  onTestConnection: () => Promise<void>;
  onSyncCluster: (source: 'primary' | 'backup') => Promise<void>;
  onBootstrapAdminKey: () => Promise<void>;
  onRotateAdminKey: () => Promise<void>;
  onRevokePreviousKey: () => Promise<void>;
  onExportBundle: () => Promise<string>;
  onImportBundle: (bundle: string) => Promise<void>;
  testing: boolean;
  saving: boolean;
  syncing: boolean;
  selectedGatewayRole?: 'gateway-a' | 'gateway-b' | null;
  onSelectGatewayRole: (role: 'gateway-a' | 'gateway-b' | null) => void;
}

export function DeveloperGatewaysTab({
  settings,
  gatewayAUrl,
  gatewayBUrl,
  gatewayAName,
  gatewayBName,
  gatewayApiKey,
  gatewayBackupApiKey,
  gatewayAdminKey,
  adminKeyStatus,
  gatewayAProbe,
  gatewayBProbe,
  activeGatewayLabel,
  autoSwitchToBackup,
  keepBackupAwake,
  onChangeGatewayAUrl,
  onChangeGatewayBUrl,
  onChangeGatewayAName,
  onChangeGatewayBName,
  onChangeGatewayApiKey,
  onChangeGatewayBackupApiKey,
  onChangeGatewayAdminKey,
  onChangeAutoSwitch,
  onChangeKeepAwake,
  onSaveGateways,
  onTestConnection,
  onSyncCluster,
  onBootstrapAdminKey,
  onRotateAdminKey,
  onRevokePreviousKey,
  onExportBundle,
  onImportBundle,
  testing,
  saving,
  syncing,
  selectedGatewayRole,
  onSelectGatewayRole,
}: DeveloperGatewaysTabProps) {
  const [showKeyA, setShowKeyA] = useState(false);
  const [showKeyB, setShowKeyB] = useState(false);
  const [showAdminKey, setShowAdminKey] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [syncFeedback, setSyncFeedback] = useState<{ ok: boolean; msg: string } | null>(null);
  const [bundleInput, setBundleInput] = useState('');
  const [exportedBundle, setExportedBundle] = useState('');
  const [showBundleModal, setShowBundleModal] = useState(false);

  const copyToClipboard = (text: string, id: string) => {
    navigator.clipboard.writeText(text);
    setCopiedKey(id);
    setTimeout(() => setCopiedKey(null), 2000);
  };

  const handleSync = async (source: 'primary' | 'backup') => {
    setSyncFeedback(null);
    try {
      await onSyncCluster(source);
      setSyncFeedback({
        ok: true,
        msg: `Cluster synchronized successfully from ${source === 'primary' ? 'Gateway A' : 'Gateway B'}.`,
      });
    } catch (err) {
      setSyncFeedback({
        ok: false,
        msg: err instanceof Error ? err.message : 'Sync failed. Check that both gateways share the same GATEWAY_CONFIG_KEY.',
      });
    }
  };

  const handleExport = async () => {
    try {
      const bundle = await onExportBundle();
      setExportedBundle(bundle);
      copyToClipboard(bundle, 'bundle');
    } catch (err) {
      setSyncFeedback({
        ok: false,
        msg: err instanceof Error ? err.message : 'Export failed.',
      });
    }
  };

  const handleImport = async () => {
    if (!bundleInput.trim()) return;
    try {
      await onImportBundle(bundleInput.trim());
      setSyncFeedback({ ok: true, msg: 'Configuration imported into this gateway.' });
      setBundleInput('');
      setShowBundleModal(false);
    } catch (err) {
      setSyncFeedback({
        ok: false,
        msg: err instanceof Error ? err.message : 'Import failed.',
      });
    }
  };

  return (
    <div className="space-y-6">
      {/* Sub-navigation tabs */}
      <div className="flex items-center gap-2 border-b border-white/[0.08] pb-3 flex-wrap">
        <button
          onClick={() => onSelectGatewayRole(null)}
          className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition-all cursor-pointer ${
            selectedGatewayRole === null
              ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40 shadow-sm'
              : 'text-neutral-400 hover:text-neutral-200'
          }`}
        >
          Both Gateways (Overview)
        </button>
        <button
          onClick={() => onSelectGatewayRole('gateway-a')}
          className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition-all cursor-pointer ${
            selectedGatewayRole === 'gateway-a'
              ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40 shadow-sm'
              : 'text-neutral-400 hover:text-neutral-200'
          }`}
        >
          Gateway A (Primary)
        </button>
        <button
          onClick={() => onSelectGatewayRole('gateway-b')}
          className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition-all cursor-pointer ${
            selectedGatewayRole === 'gateway-b'
              ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40 shadow-sm'
              : 'text-neutral-400 hover:text-neutral-200'
          }`}
        >
          Gateway B (Backup)
        </button>
      </div>

      {syncFeedback && (
        <div
          className={`p-4 rounded-xl text-xs font-medium border flex items-center justify-between gap-3 ${
            syncFeedback.ok
              ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30'
              : 'bg-red-500/10 text-red-300 border-red-500/30'
          }`}
        >
          <div className="flex items-center gap-2">
            {syncFeedback.ok ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <AlertCircle className="w-4 h-4 shrink-0" />}
            <span>{syncFeedback.msg}</span>
          </div>
          <button
            onClick={() => setSyncFeedback(null)}
            className="text-neutral-400 hover:text-neutral-200 cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {/* Gateway A Detail Section */}
      {(selectedGatewayRole === null || selectedGatewayRole === 'gateway-a') && (
        <div className="bg-neutral-900/90 border border-white/[0.08] rounded-2xl p-5 sm:p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-white/[0.06]">
            <div>
              <div className="flex items-center gap-2">
                <span className="font-mono text-xs font-black uppercase tracking-wider px-2 py-0.5 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
                  gateway-a
                </span>
                <h3 className="text-base font-bold text-neutral-100">{gatewayAName}</h3>
              </div>
              <p className="text-xs text-neutral-400 mt-1">
                Primary API Gateway for all media downloads and worker routing.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <span
                className={`text-[11px] font-bold uppercase tracking-wider px-2.5 py-1 rounded-full border ${
                  gatewayAProbe?.ok
                    ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
                    : gatewayAUrl
                    ? 'bg-red-500/15 text-red-400 border-red-500/30'
                    : 'bg-neutral-800 text-neutral-400 border-neutral-700'
                }`}
              >
                {gatewayAProbe?.ok ? 'Online' : gatewayAUrl ? 'Offline / Unreachable' : 'Unconfigured'}
              </span>
              {activeGatewayLabel === 'Gateway A' && (
                <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded bg-cyan-500/20 text-cyan-300 border border-cyan-500/30">
                  Active
                </span>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="text-xs font-bold text-neutral-300 block mb-1">Friendly Display Name</label>
              <input
                type="text"
                value={gatewayAName}
                onChange={(e) => onChangeGatewayAName(e.target.value)}
                placeholder="Gateway A (Primary)"
                className="w-full px-3.5 py-2.5 rounded-xl bg-neutral-950 border border-white/[0.1] text-xs text-neutral-200 focus:outline-none focus:border-cyan-500 transition-colors"
              />
            </div>

            <div>
              <label className="text-xs font-bold text-neutral-300 block mb-1">Server URL</label>
              <input
                type="url"
                value={gatewayAUrl}
                onChange={(e) => onChangeGatewayAUrl(e.target.value)}
                placeholder="https://omnidrop-gateway.onrender.com"
                className="w-full px-3.5 py-2.5 rounded-xl bg-neutral-950 border border-white/[0.1] text-xs font-mono text-neutral-200 focus:outline-none focus:border-cyan-500 transition-colors"
              />
            </div>

            <div>
              <label className="text-xs font-bold text-neutral-300 block mb-1">Client API Key (APP_API_KEY)</label>
              <div className="relative">
                <input
                  type={showKeyA ? 'text' : 'password'}
                  value={gatewayApiKey}
                  onChange={(e) => onChangeGatewayApiKey(e.target.value)}
                  placeholder="Optional client API key"
                  className="w-full px-3.5 py-2.5 pr-20 rounded-xl bg-neutral-950 border border-white/[0.1] text-xs font-mono text-neutral-200 focus:outline-none focus:border-cyan-500 transition-colors"
                />
                <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setShowKeyA(!showKeyA)}
                    className="p-1 rounded text-neutral-400 hover:text-neutral-200 cursor-pointer"
                  >
                    {showKeyA ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                  {gatewayApiKey && (
                    <button
                      type="button"
                      onClick={() => copyToClipboard(gatewayApiKey, 'keyA')}
                      className="p-1 rounded text-neutral-400 hover:text-neutral-200 cursor-pointer"
                    >
                      {copiedKey === 'keyA' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                    </button>
                  )}
                </div>
              </div>
            </div>

            <div>
              <label className="text-xs font-bold text-neutral-300 block mb-1">Gateway Admin Key (GATEWAY_ADMIN_KEY)</label>
              <div className="relative">
                <input
                  type={showAdminKey ? 'text' : 'password'}
                  value={gatewayAdminKey}
                  onChange={(e) => onChangeGatewayAdminKey(e.target.value)}
                  placeholder="256-bit gateway administration key"
                  className="w-full px-3.5 py-2.5 pr-20 rounded-xl bg-neutral-950 border border-white/[0.1] text-xs font-mono text-neutral-200 focus:outline-none focus:border-cyan-500 transition-colors"
                />
                <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setShowAdminKey(!showAdminKey)}
                    className="p-1 rounded text-neutral-400 hover:text-neutral-200 cursor-pointer"
                  >
                    {showAdminKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                  {gatewayAdminKey && (
                    <button
                      type="button"
                      onClick={() => copyToClipboard(gatewayAdminKey, 'adminKey')}
                      className="p-1 rounded text-neutral-400 hover:text-neutral-200 cursor-pointer"
                    >
                      {copiedKey === 'adminKey' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between pt-2 flex-wrap gap-2">
            <span className="text-xs text-neutral-400">
              Latency: <strong className="text-neutral-200">{gatewayAProbe?.latencyMs ? `${gatewayAProbe.latencyMs} ms` : '—'}</strong>
            </span>
            <div className="flex items-center gap-2">
              <button
                onClick={onTestConnection}
                disabled={testing}
                className="px-3.5 py-2 text-xs font-semibold rounded-xl bg-white/[0.06] hover:bg-white/[0.1] text-neutral-200 border border-white/[0.1] transition-all cursor-pointer disabled:opacity-50"
              >
                {testing ? 'Probing...' : 'Test Gateway A'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Gateway B Detail Section */}
      {(selectedGatewayRole === null || selectedGatewayRole === 'gateway-b') && (
        <div className="bg-neutral-900/90 border border-white/[0.08] rounded-2xl p-5 sm:p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-white/[0.06]">
            <div>
              <div className="flex items-center gap-2">
                <span className="font-mono text-xs font-black uppercase tracking-wider px-2 py-0.5 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
                  gateway-b
                </span>
                <h3 className="text-base font-bold text-neutral-100">{gatewayBName}</h3>
              </div>
              <p className="text-xs text-neutral-400 mt-1">
                Secondary/Backup API Gateway for zero-downtime cluster failover.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <span
                className={`text-[11px] font-bold uppercase tracking-wider px-2.5 py-1 rounded-full border ${
                  gatewayBProbe?.ok
                    ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
                    : gatewayBUrl
                    ? 'bg-red-500/15 text-red-400 border-red-500/30'
                    : 'bg-neutral-800 text-neutral-400 border-neutral-700'
                }`}
              >
                {gatewayBProbe?.ok ? 'Online' : gatewayBUrl ? 'Offline / Unreachable' : 'Unconfigured'}
              </span>
              {activeGatewayLabel === 'Gateway B' && (
                <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded bg-cyan-500/20 text-cyan-300 border border-cyan-500/30">
                  Active
                </span>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="text-xs font-bold text-neutral-300 block mb-1">Friendly Display Name</label>
              <input
                type="text"
                value={gatewayBName}
                onChange={(e) => onChangeGatewayBName(e.target.value)}
                placeholder="Gateway B (Backup)"
                className="w-full px-3.5 py-2.5 rounded-xl bg-neutral-950 border border-white/[0.1] text-xs text-neutral-200 focus:outline-none focus:border-cyan-500 transition-colors"
              />
            </div>

            <div>
              <label className="text-xs font-bold text-neutral-300 block mb-1">Server URL</label>
              <input
                type="url"
                value={gatewayBUrl}
                onChange={(e) => onChangeGatewayBUrl(e.target.value)}
                placeholder="https://omnidrop-gateway-backup.up.railway.app"
                className="w-full px-3.5 py-2.5 rounded-xl bg-neutral-950 border border-white/[0.1] text-xs font-mono text-neutral-200 focus:outline-none focus:border-cyan-500 transition-colors"
              />
            </div>

            <div>
              <label className="text-xs font-bold text-neutral-300 block mb-1">Client API Key (APP_API_KEY)</label>
              <div className="relative">
                <input
                  type={showKeyB ? 'text' : 'password'}
                  value={gatewayBackupApiKey}
                  onChange={(e) => onChangeGatewayBackupApiKey(e.target.value)}
                  placeholder="Optional backup API key"
                  className="w-full px-3.5 py-2.5 pr-20 rounded-xl bg-neutral-950 border border-white/[0.1] text-xs font-mono text-neutral-200 focus:outline-none focus:border-cyan-500 transition-colors"
                />
                <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setShowKeyB(!showKeyB)}
                    className="p-1 rounded text-neutral-400 hover:text-neutral-200 cursor-pointer"
                  >
                    {showKeyB ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                  {gatewayBackupApiKey && (
                    <button
                      type="button"
                      onClick={() => copyToClipboard(gatewayBackupApiKey, 'keyB')}
                      className="p-1 rounded text-neutral-400 hover:text-neutral-200 cursor-pointer"
                    >
                      {copiedKey === 'keyB' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                    </button>
                  )}
                </div>
              </div>
            </div>

            <div className="space-y-3 pt-2">
              <label className="flex items-center gap-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoSwitchToBackup}
                  onChange={(e) => onChangeAutoSwitch(e.target.checked)}
                  className="w-4 h-4 rounded text-cyan-500 bg-neutral-950 border-white/[0.2] focus:ring-0 cursor-pointer"
                />
                <div>
                  <span className="text-xs font-bold text-neutral-200 block">Automatic Failover to Gateway B</span>
                  <span className="text-[11px] text-neutral-400 block">Switch automatically if Gateway A is unreachable</span>
                </div>
              </label>

              <label className="flex items-center gap-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={keepBackupAwake}
                  onChange={(e) => onChangeKeepAwake(e.target.checked)}
                  className="w-4 h-4 rounded text-cyan-500 bg-neutral-950 border-white/[0.2] focus:ring-0 cursor-pointer"
                />
                <div>
                  <span className="text-xs font-bold text-neutral-200 block">Keep Gateway B Awake</span>
                  <span className="text-[11px] text-neutral-400 block">Prevent free-tier instance cold start sleep</span>
                </div>
              </label>
            </div>
          </div>

          <div className="flex items-center justify-between pt-2 flex-wrap gap-2">
            <span className="text-xs text-neutral-400">
              Latency: <strong className="text-neutral-200">{gatewayBProbe?.latencyMs ? `${gatewayBProbe.latencyMs} ms` : '—'}</strong>
            </span>
            <div className="flex items-center gap-2">
              <button
                onClick={onTestConnection}
                disabled={testing}
                className="px-3.5 py-2 text-xs font-semibold rounded-xl bg-white/[0.06] hover:bg-white/[0.1] text-neutral-200 border border-white/[0.1] transition-all cursor-pointer disabled:opacity-50"
              >
                {testing ? 'Probing...' : 'Test Gateway B'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Cluster Synchronization & Config Bundle Section */}
      <div className="bg-neutral-900/90 border border-white/[0.08] rounded-2xl p-5 sm:p-6 space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ArrowRightLeft className="w-4 h-4 text-cyan-400" />
            <h3 className="text-sm font-bold text-neutral-200 uppercase tracking-wider">Gateway A ↔ Gateway B Sync</h3>
          </div>
          <span className="text-[11px] text-neutral-400">Encrypted with GATEWAY_CONFIG_KEY</span>
        </div>

        <p className="text-xs text-neutral-400 leading-relaxed">
          Both gateways operate independently with their own local persistent storage. Use one-click encrypted sync to mirror all 4 worker definitions, routing weights, circuit breaker thresholds, and admin key verifiers across both deployments.
        </p>

        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3 pt-2">
          <button
            onClick={() => handleSync('primary')}
            disabled={syncing || !gatewayAUrl || !gatewayBUrl}
            className="px-3.5 py-2.5 rounded-xl bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-300 border border-cyan-500/30 text-xs font-bold transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-40"
          >
            <ArrowRightLeft className="w-3.5 h-3.5" />
            Sync A → B
          </button>

          <button
            onClick={() => handleSync('backup')}
            disabled={syncing || !gatewayAUrl || !gatewayBUrl}
            className="px-3.5 py-2.5 rounded-xl bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-300 border border-cyan-500/30 text-xs font-bold transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-40"
          >
            <ArrowRightLeft className="w-3.5 h-3.5" />
            Sync B → A
          </button>

          <button
            onClick={handleExport}
            className="px-3.5 py-2.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.1] text-neutral-200 border border-white/[0.1] text-xs font-bold transition-all flex items-center justify-center gap-2 cursor-pointer"
          >
            <Copy className="w-3.5 h-3.5" />
            Export Bundle
          </button>

          <button
            onClick={() => setShowBundleModal(true)}
            className="px-3.5 py-2.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.1] text-neutral-200 border border-white/[0.1] text-xs font-bold transition-all flex items-center justify-center gap-2 cursor-pointer"
          >
            <DownloadCloud className="w-3.5 h-3.5" />
            Import Bundle
          </button>
        </div>
      </div>

      {/* Manual Import Modal */}
      {showBundleModal && (
        <div className="p-4 sm:p-5 rounded-2xl bg-neutral-950 border border-white/[0.1] space-y-3">
          <h4 className="text-xs font-bold text-neutral-200 uppercase tracking-wider">Import Encrypted Gateway Bundle</h4>
          <p className="text-xs text-neutral-400">
            Paste an encrypted config bundle string exported from another OmniDrop Gateway node.
          </p>
          <textarea
            value={bundleInput}
            onChange={(e) => setBundleInput(e.target.value)}
            placeholder="v1:iv:...encrypted-bundle..."
            rows={3}
            className="w-full p-3 rounded-xl bg-neutral-900 border border-white/[0.1] text-xs font-mono text-neutral-200 focus:outline-none focus:border-cyan-500"
          />
          <div className="flex justify-end gap-2">
            <button
              onClick={() => setShowBundleModal(false)}
              className="px-3 py-1.5 rounded-lg text-xs font-medium text-neutral-400 hover:text-neutral-200 cursor-pointer"
            >
              Cancel
            </button>
            <button
              onClick={handleImport}
              disabled={!bundleInput.trim()}
              className="px-4 py-1.5 rounded-lg text-xs font-bold bg-cyan-500 text-neutral-950 hover:bg-cyan-400 cursor-pointer disabled:opacity-40"
            >
              Import & Apply
            </button>
          </div>
        </div>
      )}

      {/* Save Button Bar */}
      <div className="flex items-center justify-between pt-4 border-t border-white/[0.08]">
        <span className="text-xs text-neutral-400">
          Settings are saved to device encrypted storage and synced with gateway.
        </span>
        <button
          onClick={onSaveGateways}
          disabled={saving}
          className="px-5 py-2.5 text-xs font-bold rounded-xl bg-cyan-500 hover:bg-cyan-400 text-neutral-950 transition-all shadow-md cursor-pointer disabled:opacity-50 flex items-center gap-2"
        >
          {saving ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
          Save & Apply
        </button>
      </div>
    </div>
  );
}
