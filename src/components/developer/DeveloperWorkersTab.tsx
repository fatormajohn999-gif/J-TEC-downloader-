import React, { useState } from 'react';
import {
  Cpu,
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
  RotateCcw,
  Sliders,
  Play,
  Pause,
  ArrowLeft,
  Activity,
  Zap,
} from 'lucide-react';
import {
  BackendType,
  GatewayWorkerView,
  WorkerId,
  TestingModeInfo,
} from '../../types';

export interface WorkerDraftState {
  name: string;
  url: string;
  apiKey: string;
  clearApiKey: boolean;
  enabled: boolean;
  priority: number;
  maxConcurrentRequests: number;
  backendType?: BackendType;
}

interface DeveloperWorkersTabProps {
  workers: GatewayWorkerView[];
  workerDrafts: Record<string, WorkerDraftState>;
  testingMode?: TestingModeInfo | null;
  selectedWorkerId: WorkerId | null;
  onSelectWorker: (id: WorkerId | null) => void;
  onUpdateDraft: (id: WorkerId, updates: Partial<WorkerDraftState>) => void;
  onSaveWorker: (id: WorkerId) => Promise<void>;
  onResetDraft: (id: WorkerId) => void;
  onCheckWorker: (id: WorkerId) => Promise<void>;
  onCheckAllWorkers: () => Promise<void>;
  onBulkEnableAll: () => Promise<void>;
  onBulkDisableAll: () => Promise<void>;
  onStartTestingMode: (workerId: WorkerId) => Promise<void>;
  onStopTestingMode: () => Promise<void>;
  savingWorkerId: string | null;
  checkingWorkerId: string | null;
  checkingAll: boolean;
  bulkUpdating: boolean;
}

export function DeveloperWorkersTab({
  workers,
  workerDrafts,
  testingMode,
  selectedWorkerId,
  onSelectWorker,
  onUpdateDraft,
  onSaveWorker,
  onResetDraft,
  onCheckWorker,
  onCheckAllWorkers,
  onBulkEnableAll,
  onBulkDisableAll,
  onStartTestingMode,
  onStopTestingMode,
  savingWorkerId,
  checkingWorkerId,
  checkingAll,
  bulkUpdating,
}: DeveloperWorkersTabProps) {
  const [showKeyForWorker, setShowKeyForWorker] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [showTestingModeModal, setShowTestingModeModal] = useState(false);
  const [selectedTestWorker, setSelectedTestWorker] = useState<WorkerId>('worker-01');
  const [actionFeedback, setActionFeedback] = useState<{ id: string; ok: boolean; msg: string } | null>(null);

  const isTestingModeActive = Boolean(testingMode?.active);
  const activeTestWorkerId = testingMode?.targetWorkerId;

  const copyToClipboard = (text: string, id: string) => {
    navigator.clipboard.writeText(text);
    setCopiedKey(id);
    setTimeout(() => setCopiedKey(null), 2000);
  };

  const handleSave = async (id: WorkerId) => {
    setActionFeedback(null);
    try {
      await onSaveWorker(id);
      setActionFeedback({ id, ok: true, msg: 'Worker configuration saved successfully.' });
    } catch (err) {
      setActionFeedback({
        id,
        ok: false,
        msg: err instanceof Error ? err.message : 'Failed to save worker.',
      });
    }
  };

  const handleCheck = async (id: WorkerId) => {
    setActionFeedback(null);
    try {
      await onCheckWorker(id);
      setActionFeedback({ id, ok: true, msg: 'Health probe completed.' });
    } catch (err) {
      setActionFeedback({
        id,
        ok: false,
        msg: err instanceof Error ? err.message : 'Health check failed.',
      });
    }
  };

  const selectedWorker = workers.find((w) => w.id === selectedWorkerId);
  const selectedDraft = selectedWorkerId ? workerDrafts[selectedWorkerId] : null;

  // Single Worker Detailed View
  if (selectedWorker && selectedDraft) {
    const isTarget = isTestingModeActive && activeTestWorkerId === selectedWorker.id;
    const statusColor =
      selectedWorker.healthStatus === 'healthy'
        ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
        : selectedWorker.healthStatus === 'recovering'
        ? 'bg-amber-500/15 text-amber-400 border-amber-500/30'
        : selectedWorker.healthStatus === 'unhealthy'
        ? 'bg-red-500/15 text-red-400 border-red-500/30'
        : 'bg-neutral-800 text-neutral-400 border-neutral-700';

    return (
      <div className="space-y-6">
        {/* Navigation Breadcrumb */}
        <div className="flex items-center justify-between">
          <button
            onClick={() => onSelectWorker(null)}
            className="flex items-center gap-2 text-xs font-bold text-neutral-400 hover:text-neutral-100 transition-colors cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4" />
            Back to All 4 Workers
          </button>
          <div className="flex items-center gap-2">
            <span className="font-mono text-xs font-black uppercase tracking-wider px-2.5 py-0.5 rounded bg-purple-500/20 text-purple-300 border border-purple-500/30">
              Slot {selectedWorker.slot} • {selectedWorker.id}
            </span>
          </div>
        </div>

        {/* Feedback message */}
        {actionFeedback && actionFeedback.id === selectedWorker.id && (
          <div
            className={`p-4 rounded-xl text-xs font-medium border flex items-center justify-between gap-3 ${
              actionFeedback.ok
                ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30'
                : 'bg-red-500/10 text-red-300 border-red-500/30'
            }`}
          >
            <div className="flex items-center gap-2">
              {actionFeedback.ok ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <AlertCircle className="w-4 h-4 shrink-0" />}
              <span>{actionFeedback.msg}</span>
            </div>
            <button
              onClick={() => setActionFeedback(null)}
              className="text-neutral-400 hover:text-neutral-200 cursor-pointer"
            >
              ✕
            </button>
          </div>
        )}

        {/* Worker Header Card */}
        <div className="bg-neutral-900/90 border border-white/[0.08] rounded-2xl p-5 sm:p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-white/[0.06]">
            <div>
              <div className="flex items-center gap-2.5 flex-wrap">
                <h3 className="text-lg font-bold text-neutral-100">{selectedDraft.name || selectedWorker.name}</h3>
                <span className={`text-[10px] font-bold uppercase tracking-wider px-2.5 py-0.5 rounded-full border ${statusColor}`}>
                  {selectedWorker.healthStatus}
                </span>
                {isTarget && (
                  <span className="text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40">
                    Testing Mode Target
                  </span>
                )}
              </div>
              <p className="text-xs text-neutral-400 mt-1">
                Permanent internal ID: <code className="font-mono text-neutral-300">{selectedWorker.id}</code> • Concurrency: <span className="text-neutral-200">{selectedDraft.maxConcurrentRequests || 'Cluster default'}</span>
              </p>
            </div>

            <div className="flex items-center gap-2">
              <button
                onClick={() => handleCheck(selectedWorker.id)}
                disabled={checkingWorkerId === selectedWorker.id}
                className="px-3.5 py-2 text-xs font-semibold rounded-xl bg-white/[0.06] hover:bg-white/[0.1] text-neutral-200 border border-white/[0.1] transition-all cursor-pointer disabled:opacity-50 flex items-center gap-2"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${checkingWorkerId === selectedWorker.id ? 'animate-spin' : ''}`} />
                Test Connection
              </button>
            </div>
          </div>

          {/* Real Metrics Grid */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="p-3.5 rounded-xl bg-neutral-950/60 border border-white/[0.04]">
              <span className="text-[11px] font-medium text-neutral-400 uppercase tracking-wider">Circuit State</span>
              <div className="text-base font-bold font-mono text-neutral-200 capitalize mt-1">
                {selectedWorker.circuitState || 'closed'}
              </div>
              <span className="text-[10px] text-neutral-500">
                {selectedWorker.consecutiveFailures > 0 ? `${selectedWorker.consecutiveFailures} consecutive fail` : 'Healthy closed'}
              </span>
            </div>

            <div className="p-3.5 rounded-xl bg-neutral-950/60 border border-white/[0.04]">
              <span className="text-[11px] font-medium text-neutral-400 uppercase tracking-wider">Latency</span>
              <div className="text-base font-bold font-mono text-neutral-200 mt-1">
                {selectedWorker.lastLatencyMs ? `${selectedWorker.lastLatencyMs} ms` : '—'}
              </div>
              <span className="text-[10px] text-neutral-500">
                EMA: {selectedWorker.avgResponseTimeMs ? `${selectedWorker.avgResponseTimeMs} ms` : '—'}
              </span>
            </div>

            <div className="p-3.5 rounded-xl bg-neutral-950/60 border border-white/[0.04]">
              <span className="text-[11px] font-medium text-neutral-400 uppercase tracking-wider">Downloads Handled</span>
              <div className="text-base font-bold text-neutral-200 mt-1">
                {selectedWorker.requestCount.toLocaleString()}
              </div>
              <span className="text-[10px] text-emerald-400">
                {selectedWorker.successCount.toLocaleString()} succeeded
              </span>
            </div>

            <div className="p-3.5 rounded-xl bg-neutral-950/60 border border-white/[0.04]">
              <span className="text-[11px] font-medium text-neutral-400 uppercase tracking-wider">Active Concurrency</span>
              <div className="text-base font-bold font-mono text-neutral-200 mt-1">
                {selectedWorker.activeRequests || 0}
              </div>
              <span className="text-[10px] text-neutral-500">
                Downloads: {selectedWorker.workerActiveDownloads ?? '0'} • Info: {selectedWorker.workerActiveInfo ?? '0'}
              </span>
            </div>
          </div>

          {/* Form Fields */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-3 border-t border-white/[0.06]">
            <div>
              <label className="text-xs font-bold text-neutral-300 block mb-1">Friendly Display Name</label>
              <input
                type="text"
                value={selectedDraft.name}
                onChange={(e) => onUpdateDraft(selectedWorker.id, { name: e.target.value })}
                placeholder={`Worker 0${selectedWorker.slot}`}
                className="w-full px-3.5 py-2.5 rounded-xl bg-neutral-950 border border-white/[0.1] text-xs text-neutral-200 focus:outline-none focus:border-purple-500 transition-colors"
              />
            </div>

            <div>
              <label className="text-xs font-bold text-neutral-300 block mb-1">Backend Type</label>
              <select
                value={selectedDraft.backendType || 'node_express'}
                onChange={(e) => onUpdateDraft(selectedWorker.id, { backendType: e.target.value as BackendType })}
                className="w-full px-3.5 py-2.5 rounded-xl bg-neutral-950 border border-white/[0.1] text-xs text-neutral-200 focus:outline-none focus:border-purple-500 transition-colors cursor-pointer"
              >
                <option value="node_express">Node.js Express Worker (yt-dlp)</option>
                <option value="python_fastapi">Python FastAPI Worker (Legacy)</option>
                <option value="unknown">Custom Backend Worker</option>
              </select>
            </div>

            <div>
              <label className="text-xs font-bold text-neutral-300 block mb-1">Server URL</label>
              <input
                type="url"
                value={selectedDraft.url}
                onChange={(e) => onUpdateDraft(selectedWorker.id, { url: e.target.value })}
                placeholder="https://omnidrop-worker-01.onrender.com"
                className="w-full px-3.5 py-2.5 rounded-xl bg-neutral-950 border border-white/[0.1] text-xs font-mono text-neutral-200 focus:outline-none focus:border-purple-500 transition-colors"
              />
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-xs font-bold text-neutral-300">API Key (x-api-key)</label>
                {selectedWorker.hasApiKey && (
                  <span className="text-[11px] font-mono text-neutral-400">
                    Hint: {selectedWorker.apiKeyHint}
                  </span>
                )}
              </div>
              <div className="relative">
                <input
                  type={showKeyForWorker[selectedWorker.id] ? 'text' : 'password'}
                  value={selectedDraft.apiKey}
                  onChange={(e) => onUpdateDraft(selectedWorker.id, { apiKey: e.target.value, clearApiKey: false })}
                  placeholder={selectedWorker.hasApiKey ? 'Leave blank to keep current key' : 'Enter worker API key'}
                  disabled={selectedDraft.clearApiKey}
                  className="w-full px-3.5 py-2.5 pr-20 rounded-xl bg-neutral-950 border border-white/[0.1] text-xs font-mono text-neutral-200 focus:outline-none focus:border-purple-500 transition-colors disabled:opacity-40"
                />
                <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() =>
                      setShowKeyForWorker((prev) => ({
                        ...prev,
                        [selectedWorker.id]: !prev[selectedWorker.id],
                      }))
                    }
                    className="p-1 rounded text-neutral-400 hover:text-neutral-200 cursor-pointer"
                  >
                    {showKeyForWorker[selectedWorker.id] ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                  {selectedDraft.apiKey && (
                    <button
                      type="button"
                      onClick={() => copyToClipboard(selectedDraft.apiKey, selectedWorker.id)}
                      className="p-1 rounded text-neutral-400 hover:text-neutral-200 cursor-pointer"
                    >
                      {copiedKey === selectedWorker.id ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                    </button>
                  )}
                </div>
              </div>
              {selectedWorker.hasApiKey && (
                <label className="flex items-center gap-2 mt-2 text-xs text-neutral-400 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={selectedDraft.clearApiKey}
                    onChange={(e) => onUpdateDraft(selectedWorker.id, { clearApiKey: e.target.checked })}
                    className="w-3.5 h-3.5 rounded text-red-500 bg-neutral-950 border-white/[0.2]"
                  />
                  <span>Remove API key from this worker</span>
                </label>
              )}
            </div>

            <div>
              <label className="text-xs font-bold text-neutral-300 block mb-1">Max Concurrent Requests (0 = Cluster Limit)</label>
              <input
                type="number"
                min="0"
                max="100"
                value={selectedDraft.maxConcurrentRequests}
                onChange={(e) => onUpdateDraft(selectedWorker.id, { maxConcurrentRequests: parseInt(e.target.value, 10) || 0 })}
                className="w-full px-3.5 py-2.5 rounded-xl bg-neutral-950 border border-white/[0.1] text-xs text-neutral-200 focus:outline-none focus:border-purple-500 transition-colors"
              />
            </div>

            <div>
              <label className="text-xs font-bold text-neutral-300 block mb-1">Routing Priority (1 = Highest)</label>
              <input
                type="number"
                min="1"
                max="10"
                value={selectedDraft.priority}
                onChange={(e) => onUpdateDraft(selectedWorker.id, { priority: parseInt(e.target.value, 10) || selectedWorker.slot })}
                className="w-full px-3.5 py-2.5 rounded-xl bg-neutral-950 border border-white/[0.1] text-xs text-neutral-200 focus:outline-none focus:border-purple-500 transition-colors"
              />
            </div>
          </div>

          {/* Enable / Disable Switch */}
          <div className="pt-3 border-t border-white/[0.06] flex items-center justify-between">
            <div>
              <span className="text-xs font-bold text-neutral-200 block">Worker Routing Enabled</span>
              <span className="text-[11px] text-neutral-400 block">
                When disabled, active in-flight downloads will finish safely without being interrupted.
              </span>
            </div>
            <button
              type="button"
              onClick={() => onUpdateDraft(selectedWorker.id, { enabled: !selectedDraft.enabled })}
              className={`w-12 h-6 rounded-full transition-colors relative cursor-pointer ${
                selectedDraft.enabled ? 'bg-purple-600' : 'bg-neutral-800'
              }`}
            >
              <span
                className={`w-4 h-4 rounded-full bg-white absolute top-1 transition-transform ${
                  selectedDraft.enabled ? 'left-7' : 'left-1'
                }`}
              />
            </button>
          </div>

          {/* Actions */}
          <div className="flex items-center justify-between pt-4 border-t border-white/[0.06] flex-wrap gap-2">
            <button
              type="button"
              onClick={() => onResetDraft(selectedWorker.id)}
              className="px-4 py-2 text-xs font-semibold rounded-xl bg-white/[0.06] hover:bg-white/[0.1] text-neutral-300 border border-white/[0.08] transition-all cursor-pointer"
            >
              Reset Draft
            </button>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => handleSave(selectedWorker.id)}
                disabled={savingWorkerId === selectedWorker.id}
                className="px-5 py-2 text-xs font-bold rounded-xl bg-purple-600 hover:bg-purple-500 text-white transition-all shadow-md cursor-pointer disabled:opacity-50 flex items-center gap-2"
              >
                {savingWorkerId === selectedWorker.id ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                Save Worker Settings
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // 4 Workers Grid View
  return (
    <div className="space-y-6">
      {/* Global Controls & Testing Mode Header */}
      <div className="bg-neutral-900/90 border border-white/[0.08] rounded-2xl p-5 sm:p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-white/[0.06]">
          <div>
            <div className="flex items-center gap-2">
              <Cpu className="w-4 h-4 text-purple-400" />
              <h3 className="text-base font-bold text-neutral-100">Global Worker Fleet (4 Slots)</h3>
            </div>
            <p className="text-xs text-neutral-400 mt-1">
              All four workers operate as equal peers in a dynamic failover ring. There are no fixed primary/backup pairings.
            </p>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <button
              onClick={onBulkEnableAll}
              disabled={bulkUpdating}
              className="px-3 py-1.5 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/30 text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <Play className="w-3 h-3" />
              Enable All
            </button>
            <button
              onClick={onBulkDisableAll}
              disabled={bulkUpdating}
              className="px-3 py-1.5 rounded-xl bg-red-500/15 hover:bg-red-500/25 text-red-300 border border-red-500/30 text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <Pause className="w-3 h-3" />
              Disable All
            </button>
            <button
              onClick={onCheckAllWorkers}
              disabled={checkingAll}
              className="px-3 py-1.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.1] text-neutral-200 border border-white/[0.1] text-xs font-semibold transition-all flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3 h-3 ${checkingAll ? 'animate-spin' : ''}`} />
              Check All
            </button>
          </div>
        </div>

        {/* Dedicated Single-Worker Testing Mode Bar */}
        <div className={`p-4 rounded-xl border transition-all ${
          isTestingModeActive
            ? 'bg-amber-500/10 border-amber-500/40'
            : 'bg-neutral-950/60 border-white/[0.05]'
        }`}>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start sm:items-center gap-3">
              <div className={`p-2 rounded-lg ${isTestingModeActive ? 'bg-amber-500/20 text-amber-300' : 'bg-neutral-800 text-neutral-400'}`}>
                <Zap className="w-4 h-4" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-xs font-bold text-neutral-200">Dedicated Single-Worker Testing Mode</span>
                  {isTestingModeActive && (
                    <span className="text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/30 animate-pulse">
                      Active
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-neutral-400 mt-0.5">
                  {isTestingModeActive
                    ? `Currently isolating test traffic to ${testingMode?.targetWorkerName || activeTestWorkerId} (${activeTestWorkerId}). Public traffic is safely excluded.`
                    : 'Pause normal worker selection and route developer test downloads exclusively to one worker.'}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2">
              {isTestingModeActive ? (
                <button
                  onClick={onStopTestingMode}
                  className="px-3.5 py-1.5 text-xs font-bold rounded-lg bg-amber-500 text-neutral-950 hover:bg-amber-400 transition-all cursor-pointer flex items-center gap-1.5"
                >
                  <RotateCcw className="w-3 h-3" />
                  Exit Testing Mode
                </button>
              ) : (
                <button
                  onClick={() => setShowTestingModeModal(true)}
                  className="px-3.5 py-1.5 text-xs font-bold rounded-lg bg-purple-600 hover:bg-purple-500 text-white transition-all cursor-pointer flex items-center gap-1.5"
                >
                  <Play className="w-3 h-3" />
                  Start Testing Mode
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Start Testing Mode Dialog */}
      {showTestingModeModal && (
        <div className="p-4 sm:p-5 rounded-2xl bg-neutral-950 border border-purple-500/30 space-y-3">
          <div className="flex items-center justify-between">
            <h4 className="text-xs font-bold text-neutral-100 uppercase tracking-wider">Select Worker for Isolated Testing</h4>
            <button
              onClick={() => setShowTestingModeModal(false)}
              className="text-neutral-400 hover:text-neutral-200 cursor-pointer"
            >
              ✕
            </button>
          </div>
          <p className="text-xs text-neutral-400">
            Choose an individual worker. Normal load balancing will pause for developer test downloads and target only this node. Public downloads will not be routed to this worker during testing.
          </p>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2">
            {workers.map((w) => (
              <button
                key={w.id}
                onClick={() => setSelectedTestWorker(w.id)}
                className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                  selectedTestWorker === w.id
                    ? 'bg-purple-600/20 border-purple-500 text-purple-200'
                    : 'bg-neutral-900 border-white/[0.08] text-neutral-400 hover:text-neutral-200'
                }`}
              >
                <span className="font-mono text-xs font-bold block">{w.id}</span>
                <span className="text-xs font-medium block truncate mt-1">{w.name}</span>
                <span className="text-[10px] block opacity-70 mt-0.5">{w.healthStatus}</span>
              </button>
            ))}
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              onClick={() => setShowTestingModeModal(false)}
              className="px-3 py-1.5 rounded-lg text-xs font-medium text-neutral-400 hover:text-neutral-200 cursor-pointer"
            >
              Cancel
            </button>
            <button
              onClick={async () => {
                await onStartTestingMode(selectedTestWorker);
                setShowTestingModeModal(false);
              }}
              className="px-4 py-1.5 rounded-lg text-xs font-bold bg-purple-600 hover:bg-purple-500 text-white cursor-pointer"
            >
              Engage Testing Mode
            </button>
          </div>
        </div>
      )}

      {/* 4 Worker Cards Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {workers.map((worker) => {
          const draft = workerDrafts[worker.id] || {
            name: worker.name,
            url: worker.url,
            apiKey: '',
            clearApiKey: false,
            enabled: worker.enabled,
            priority: worker.priority,
            maxConcurrentRequests: worker.maxConcurrentRequests || 0,
          };
          const isTarget = isTestingModeActive && activeTestWorkerId === worker.id;
          const statusColor =
            worker.healthStatus === 'healthy'
              ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
              : worker.healthStatus === 'recovering'
              ? 'bg-amber-500/15 text-amber-400 border-amber-500/30'
              : worker.healthStatus === 'unhealthy'
              ? 'bg-red-500/15 text-red-400 border-red-500/30'
              : 'bg-neutral-800 text-neutral-400 border-neutral-700';

          return (
            <div
              key={worker.id}
              className={`p-5 rounded-2xl bg-neutral-900/90 border transition-all flex flex-col justify-between space-y-4 ${
                isTarget
                  ? 'border-amber-500/50 shadow-lg shadow-amber-950/20'
                  : 'border-white/[0.08] hover:border-purple-500/40'
              }`}
            >
              <div>
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs font-black uppercase tracking-wider px-2 py-0.5 rounded bg-purple-500/15 text-purple-300 border border-purple-500/30">
                      {worker.id}
                    </span>
                    <h4 className="text-sm font-bold text-neutral-100">{worker.name}</h4>
                  </div>
                  <span className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full border ${statusColor}`}>
                    {worker.healthStatus}
                  </span>
                </div>

                <p className="text-xs font-mono text-neutral-400 mt-2 truncate">
                  {worker.url || 'Unconfigured (No server URL)'}
                </p>
              </div>

              <div className="grid grid-cols-3 gap-2 pt-3 border-t border-white/[0.06] text-xs text-neutral-400">
                <div>
                  <span className="text-[10px] text-neutral-500 block uppercase">Circuit</span>
                  <span className="font-mono text-neutral-200 capitalize">{worker.circuitState || 'closed'}</span>
                </div>
                <div>
                  <span className="text-[10px] text-neutral-500 block uppercase">Latency</span>
                  <span className="font-mono text-neutral-200">{worker.lastLatencyMs ? `${worker.lastLatencyMs} ms` : '—'}</span>
                </div>
                <div>
                  <span className="text-[10px] text-neutral-500 block uppercase">Downloads</span>
                  <span className="font-mono text-neutral-200">{worker.successCount.toLocaleString()}</span>
                </div>
              </div>

              <div className="flex items-center justify-between pt-2">
                <div className="flex items-center gap-2">
                  <span className="text-xs text-neutral-400">Status:</span>
                  <span className={`text-xs font-bold ${worker.enabled ? 'text-emerald-400' : 'text-neutral-500'}`}>
                    {worker.enabled ? 'Enabled' : 'Disabled'}
                  </span>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    onClick={() => handleCheck(worker.id)}
                    disabled={checkingWorkerId === worker.id}
                    className="px-2.5 py-1 text-xs font-semibold rounded-lg bg-white/[0.06] hover:bg-white/[0.1] text-neutral-200 border border-white/[0.08] transition-all cursor-pointer disabled:opacity-50"
                  >
                    {checkingWorkerId === worker.id ? 'Testing...' : 'Test'}
                  </button>
                  <button
                    onClick={() => onSelectWorker(worker.id)}
                    className="px-3.5 py-1 text-xs font-bold rounded-lg bg-purple-600/20 hover:bg-purple-600/30 text-purple-300 border border-purple-500/40 transition-all cursor-pointer"
                  >
                    Manage Server →
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
