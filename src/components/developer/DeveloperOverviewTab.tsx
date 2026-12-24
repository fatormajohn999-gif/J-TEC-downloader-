import React from 'react';
import {
  Activity,
  Server,
  Network,
  Cpu,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  AlertCircle,
  Play,
  RotateCcw,
  Sliders,
  ShieldCheck,
  History,
  Terminal,
} from 'lucide-react';
import {
  GatewaySummaryData,
  GatewayWorkerView,
  ServerHealthProbe,
  WorkerId,
} from '../../types';

interface DeveloperOverviewTabProps {
  summary: GatewaySummaryData | null;
  workers: GatewayWorkerView[];
  gatewayAProbe?: ServerHealthProbe | null;
  gatewayBProbe?: ServerHealthProbe | null;
  gatewayAUrl: string;
  gatewayBUrl: string;
  gatewayAName?: string;
  gatewayBName?: string;
  activeGatewayLabel: string;
  onRefreshAll: () => void;
  onNavigateTab: (tab: 'gateways' | 'workers' | 'history' | 'logs' | 'diagnostics' | 'settings') => void;
  onSelectWorkerDetail: (id: WorkerId) => void;
  onSelectGatewayDetail: (role: 'gateway-a' | 'gateway-b') => void;
  onExitTestingMode?: () => void;
  refreshing: boolean;
}

export function DeveloperOverviewTab({
  summary,
  workers,
  gatewayAProbe,
  gatewayBProbe,
  gatewayAUrl,
  gatewayBUrl,
  gatewayAName = 'Gateway A (Primary)',
  gatewayBName = 'Gateway B (Backup)',
  activeGatewayLabel,
  onRefreshAll,
  onNavigateTab,
  onSelectWorkerDetail,
  onSelectGatewayDetail,
  onExitTestingMode,
  refreshing,
}: DeveloperOverviewTabProps) {
  const isTestingModeActive = Boolean(summary?.testingMode?.active);
  const targetWorkerId = summary?.testingMode?.targetWorkerId;
  const targetWorkerName = summary?.testingMode?.targetWorkerName || targetWorkerId;

  const overallStatus = summary?.overallStatus || 'unconfigured';
  const overallBadgeColor =
    overallStatus === 'healthy'
      ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
      : overallStatus === 'degraded'
      ? 'bg-amber-500/15 text-amber-400 border-amber-500/30'
      : overallStatus === 'offline'
      ? 'bg-red-500/15 text-red-400 border-red-500/30'
      : 'bg-neutral-800 text-neutral-400 border-neutral-700';

  return (
    <div className="space-y-6">
      {/* Testing Mode Alert Banner */}
      {isTestingModeActive && (
        <div className="bg-amber-500/10 border-2 border-amber-500/40 rounded-2xl p-4 sm:p-5 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 shadow-lg shadow-amber-950/20">
          <div className="flex items-start gap-3">
            <div className="p-2 rounded-xl bg-amber-500/20 text-amber-400 shrink-0 mt-0.5">
              <AlertTriangle className="w-5 h-5 animate-pulse" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-xs font-black uppercase tracking-wider px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/30">
                  Testing Mode Active
                </span>
                <span className="text-sm font-semibold text-neutral-200">
                  Targeting {targetWorkerName} ({targetWorkerId})
                </span>
              </div>
              <p className="text-xs text-neutral-400 mt-1">
                Normal worker distribution is paused for developer test traffic. Public production downloads are isolated from this worker.
              </p>
            </div>
          </div>
          <button
            onClick={onExitTestingMode}
            className="w-full sm:w-auto px-4 py-2 text-xs font-bold rounded-xl bg-amber-500 text-neutral-950 hover:bg-amber-400 transition-all shadow shrink-0 flex items-center justify-center gap-2 cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Exit Testing Mode
          </button>
        </div>
      )}

      {/* Cluster Overview Header Card */}
      <div className="bg-neutral-900/90 border border-white/[0.08] rounded-2xl p-5 sm:p-6 backdrop-blur-md">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-5 border-b border-white/[0.06]">
          <div>
            <div className="flex items-center gap-2.5">
              <h2 className="text-xl font-bold text-neutral-100 tracking-tight">Cluster Overview</h2>
              <span className={`text-xs font-bold uppercase tracking-wider px-2.5 py-0.5 rounded-full border ${overallBadgeColor}`}>
                {overallStatus}
              </span>
            </div>
            <p className="text-xs text-neutral-400 mt-1">
              Active Routing Strategy: <span className="font-semibold text-neutral-200 capitalize">{summary?.strategy || 'adaptive'}</span> • Live Gateway: <span className="font-semibold text-neutral-200">{activeGatewayLabel}</span>
            </p>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <button
              onClick={onRefreshAll}
              disabled={refreshing}
              className="px-3.5 py-2 text-xs font-medium rounded-xl bg-white/[0.06] hover:bg-white/[0.1] text-neutral-200 border border-white/[0.1] transition-all flex items-center gap-2 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              Refresh
            </button>
            <button
              onClick={() => onNavigateTab('gateways')}
              className="px-3.5 py-2 text-xs font-medium rounded-xl bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-300 border border-cyan-500/30 transition-all flex items-center gap-2 cursor-pointer"
            >
              <Network className="w-3.5 h-3.5" />
              Manage Gateways
            </button>
            <button
              onClick={() => onNavigateTab('workers')}
              className="px-3.5 py-2 text-xs font-medium rounded-xl bg-purple-500/10 hover:bg-purple-500/20 text-purple-300 border border-purple-500/30 transition-all flex items-center gap-2 cursor-pointer"
            >
              <Cpu className="w-3.5 h-3.5" />
              Manage Workers
            </button>
          </div>
        </div>

        {/* Cluster Metric Counters */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-5">
          <div className="p-3.5 rounded-xl bg-neutral-950/60 border border-white/[0.04]">
            <span className="text-[11px] font-medium text-neutral-400 uppercase tracking-wider">Workers Online</span>
            <div className="text-lg sm:text-xl font-bold text-neutral-100 mt-1">
              {summary ? `${summary.onlineCount} / ${summary.configuredCount || 4}` : '—'}
            </div>
            <span className="text-[10px] text-neutral-500">
              {summary?.recoveringCount ? `${summary.recoveringCount} recovering` : 'All slots accounted for'}
            </span>
          </div>

          <div className="p-3.5 rounded-xl bg-neutral-950/60 border border-white/[0.04]">
            <span className="text-[11px] font-medium text-neutral-400 uppercase tracking-wider">Total Requests</span>
            <div className="text-lg sm:text-xl font-bold text-neutral-100 mt-1">
              {summary ? summary.totalRequests.toLocaleString() : '0'}
            </div>
            <span className="text-[10px] text-emerald-400">
              {summary ? `${summary.totalSuccesses.toLocaleString()} successful` : '0 success'}
            </span>
          </div>

          <div className="p-3.5 rounded-xl bg-neutral-950/60 border border-white/[0.04]">
            <span className="text-[11px] font-medium text-neutral-400 uppercase tracking-wider">Average Latency</span>
            <div className="text-lg sm:text-xl font-bold text-neutral-100 mt-1">
              {summary?.avgLatencyMs ? `${summary.avgLatencyMs} ms` : '—'}
            </div>
            <span className="text-[10px] text-neutral-500">Cluster EMA response</span>
          </div>

          <div className="p-3.5 rounded-xl bg-neutral-950/60 border border-white/[0.04]">
            <span className="text-[11px] font-medium text-neutral-400 uppercase tracking-wider">Failed / Trips</span>
            <div className="text-lg sm:text-xl font-bold text-red-400 mt-1">
              {summary ? summary.totalErrors.toLocaleString() : '0'}
            </div>
            <span className="text-[10px] text-neutral-500">
              {summary?.openCircuitsCount ? `${summary.openCircuitsCount} open circuits` : 'Zero open circuits'}
            </span>
          </div>
        </div>
      </div>

      {/* Two Gateways Section */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Network className="w-4 h-4 text-cyan-400" />
            <h3 className="text-sm font-bold text-neutral-200 uppercase tracking-wider">Gateways (2 Slots)</h3>
          </div>
          <button
            onClick={() => onNavigateTab('gateways')}
            className="text-xs text-cyan-400 hover:text-cyan-300 font-medium cursor-pointer"
          >
            Configure Both →
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Gateway A Card */}
          <div
            onClick={() => onSelectGatewayDetail('gateway-a')}
            className="group p-4 sm:p-5 rounded-2xl bg-neutral-900/80 border border-white/[0.07] hover:border-cyan-500/40 transition-all cursor-pointer flex flex-col justify-between"
          >
            <div>
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="px-2 py-0.5 rounded-md bg-cyan-500/15 text-cyan-300 font-mono text-xs font-bold border border-cyan-500/30">
                    gateway-a
                  </span>
                  <span className="text-sm font-bold text-neutral-100">{gatewayAName}</span>
                </div>
                <span
                  className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full border ${
                    gatewayAProbe?.ok
                      ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
                      : gatewayAUrl
                      ? 'bg-red-500/15 text-red-400 border-red-500/30'
                      : 'bg-neutral-800 text-neutral-400 border-neutral-700'
                  }`}
                >
                  {gatewayAProbe?.ok ? 'Online' : gatewayAUrl ? 'Offline / Error' : 'Unconfigured'}
                </span>
              </div>
              <p className="text-xs font-mono text-neutral-400 mt-2 truncate">
                {gatewayAUrl || 'No URL configured'}
              </p>
            </div>
            <div className="mt-4 pt-3 border-t border-white/[0.06] flex items-center justify-between text-xs text-neutral-400">
              <span>Latency: <strong className="text-neutral-200">{gatewayAProbe?.latencyMs ? `${gatewayAProbe.latencyMs} ms` : '—'}</strong></span>
              <span className="text-cyan-400 group-hover:translate-x-0.5 transition-transform">Manage Gateway →</span>
            </div>
          </div>

          {/* Gateway B Card */}
          <div
            onClick={() => onSelectGatewayDetail('gateway-b')}
            className="group p-4 sm:p-5 rounded-2xl bg-neutral-900/80 border border-white/[0.07] hover:border-cyan-500/40 transition-all cursor-pointer flex flex-col justify-between"
          >
            <div>
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="px-2 py-0.5 rounded-md bg-cyan-500/15 text-cyan-300 font-mono text-xs font-bold border border-cyan-500/30">
                    gateway-b
                  </span>
                  <span className="text-sm font-bold text-neutral-100">{gatewayBName}</span>
                </div>
                <span
                  className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full border ${
                    gatewayBProbe?.ok
                      ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
                      : gatewayBUrl
                      ? 'bg-red-500/15 text-red-400 border-red-500/30'
                      : 'bg-neutral-800 text-neutral-400 border-neutral-700'
                  }`}
                >
                  {gatewayBProbe?.ok ? 'Online' : gatewayBUrl ? 'Offline / Error' : 'Unconfigured'}
                </span>
              </div>
              <p className="text-xs font-mono text-neutral-400 mt-2 truncate">
                {gatewayBUrl || 'No URL configured'}
              </p>
            </div>
            <div className="mt-4 pt-3 border-t border-white/[0.06] flex items-center justify-between text-xs text-neutral-400">
              <span>Latency: <strong className="text-neutral-200">{gatewayBProbe?.latencyMs ? `${gatewayBProbe.latencyMs} ms` : '—'}</strong></span>
              <span className="text-cyan-400 group-hover:translate-x-0.5 transition-transform">Manage Gateway →</span>
            </div>
          </div>
        </div>
      </div>

      {/* Four Workers Section */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Cpu className="w-4 h-4 text-purple-400" />
            <h3 className="text-sm font-bold text-neutral-200 uppercase tracking-wider">Download Workers (4 Slots)</h3>
          </div>
          <button
            onClick={() => onNavigateTab('workers')}
            className="text-xs text-purple-400 hover:text-purple-300 font-medium cursor-pointer"
          >
            Configure All 4 →
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
          {workers.map((w) => {
            const isTarget = isTestingModeActive && targetWorkerId === w.id;
            const statusColor =
              w.healthStatus === 'healthy'
                ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
                : w.healthStatus === 'recovering'
                ? 'bg-amber-500/15 text-amber-400 border-amber-500/30'
                : w.healthStatus === 'unhealthy'
                ? 'bg-red-500/15 text-red-400 border-red-500/30'
                : 'bg-neutral-800 text-neutral-400 border-neutral-700';

            return (
              <div
                key={w.id}
                onClick={() => onSelectWorkerDetail(w.id)}
                className={`group p-4 rounded-xl bg-neutral-900/80 border transition-all cursor-pointer flex flex-col justify-between ${
                  isTarget
                    ? 'border-amber-500/60 shadow-lg shadow-amber-950/20'
                    : 'border-white/[0.07] hover:border-purple-500/40'
                }`}
              >
                <div>
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-xs font-bold text-purple-300 bg-purple-500/15 px-2 py-0.5 rounded border border-purple-500/30">
                      {w.id}
                    </span>
                    <span className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full border ${statusColor}`}>
                      {w.healthStatus}
                    </span>
                  </div>
                  <h4 className="text-sm font-bold text-neutral-100 mt-2 truncate">{w.name}</h4>
                  <p className="text-[11px] font-mono text-neutral-400 truncate mt-0.5">
                    {w.url || 'No URL configured'}
                  </p>
                </div>

                <div className="mt-3 pt-3 border-t border-white/[0.06] space-y-1.5 text-xs text-neutral-400">
                  <div className="flex justify-between">
                    <span>Circuit:</span>
                    <span className="font-mono capitalize text-neutral-300">{w.circuitState || 'closed'}</span>
                  </div>
                  <div className="flex justify-between">
                    <span>Active Jobs:</span>
                    <span className="font-mono text-neutral-300">{w.activeRequests || 0}</span>
                  </div>
                  <div className="flex justify-between">
                    <span>Latency:</span>
                    <span className="font-mono text-neutral-300">
                      {w.lastLatencyMs ? `${w.lastLatencyMs} ms` : '—'}
                    </span>
                  </div>
                  <div className="pt-1 text-right">
                    <span className="text-[11px] font-medium text-purple-400 group-hover:translate-x-0.5 transition-transform inline-block">
                      Manage →
                    </span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
