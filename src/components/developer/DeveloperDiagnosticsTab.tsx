import React, { useState } from 'react';
import {
  Activity,
  Gauge,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  RefreshCw,
  Server,
  Zap,
  Cpu,
  Layers,
  Clock,
  ShieldCheck,
  Smartphone,
  Play,
  RotateCcw,
} from 'lucide-react';
import {
  GatewaySummaryData,
  GatewayWorkerView,
  ServerHealthProbe,
  SpeedTestResult,
  CircuitBreakerState,
} from '../../types';
import { SystemChecksResult } from '../../plugins/videoDownloader';

interface DevServerDiagnostics {
  nodeVersion: string;
  platform: string;
  uptimeSeconds: number;
  environment: string;
  memoryRssMb?: number;
  ytdlpReady: boolean;
  apiKeyProtectionEnabled: boolean;
  gatewayEnabled?: boolean;
  activeDownloadJobs?: number;
  maxConcurrentDownloads?: number;
}

interface DeveloperDiagnosticsTabProps {
  summary: GatewaySummaryData | null;
  workers: GatewayWorkerView[];
  gatewayAProbe: ServerHealthProbe | null;
  gatewayBProbe: ServerHealthProbe | null;
  activeGatewayLabel: string;
  serverDiagnostics: DevServerDiagnostics | null;
  systemChecks: SystemChecksResult;
  isRunningChecks: boolean;
  keepAliveStatus: {
    isRunning: boolean;
    lastPingTime: number;
    lastPingMs: number;
    lastPingStatus: string;
    nextPingTime: number;
    pingsToday: number;
    estimatedHoursThisMonth: number;
  };
  speedTestRunning: boolean;
  speedTestHistory: SpeedTestResult[];
  latestSpeedTest: SpeedTestResult | null;
  speedTestError: string | null;
  speedTestUnsupportedMsg: string | null;
  onRunSpeedTest: () => Promise<void>;
  onRefreshDiagnostics: () => Promise<void>;
  isNative: boolean;
}

function getCircuitBadge(circuit?: CircuitBreakerState) {
  switch (circuit) {
    case 'open':
      return {
        label: 'OPEN (Tripped)',
        classes: 'bg-red-500/20 text-red-300 border-red-500/40',
      };
    case 'half_open':
      return {
        label: 'HALF-OPEN (Testing)',
        classes: 'bg-amber-500/20 text-amber-300 border-amber-500/40',
      };
    case 'closed':
    default:
      return {
        label: 'CLOSED (Healthy)',
        classes: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
      };
  }
}

export function DeveloperDiagnosticsTab({
  summary,
  workers,
  gatewayAProbe,
  gatewayBProbe,
  activeGatewayLabel,
  serverDiagnostics,
  systemChecks,
  isRunningChecks,
  keepAliveStatus,
  speedTestRunning,
  speedTestHistory,
  latestSpeedTest,
  speedTestError,
  speedTestUnsupportedMsg,
  onRunSpeedTest,
  onRefreshDiagnostics,
  isNative,
}: DeveloperDiagnosticsTabProps) {
  const [activeDiagSection, setActiveDiagSection] = useState<'matrix' | 'benchmark' | 'system'>(
    'matrix'
  );

  return (
    <div className="space-y-6">
      {/* Top Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 p-4 rounded-2xl bg-neutral-900/60 border border-neutral-800">
        <div>
          <div className="flex items-center gap-2">
            <Activity className="w-5 h-5 text-indigo-400" />
            <h2 className="text-base font-bold text-neutral-100">Diagnostics & Performance</h2>
          </div>
          <p className="text-xs text-neutral-400 mt-1">
            Real-time cluster health matrix, latency benchmarking, and deep environment diagnostics.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <div className="flex bg-neutral-950 p-1 rounded-xl border border-neutral-800">
            <button
              onClick={() => setActiveDiagSection('matrix')}
              className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition cursor-pointer ${
                activeDiagSection === 'matrix'
                  ? 'bg-neutral-800 text-neutral-100'
                  : 'text-neutral-400 hover:text-neutral-200'
              }`}
            >
              Cluster Matrix
            </button>
            <button
              onClick={() => setActiveDiagSection('benchmark')}
              className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition cursor-pointer ${
                activeDiagSection === 'benchmark'
                  ? 'bg-neutral-800 text-neutral-100'
                  : 'text-neutral-400 hover:text-neutral-200'
              }`}
            >
              Speed Benchmark
            </button>
            <button
              onClick={() => setActiveDiagSection('system')}
              className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition cursor-pointer ${
                activeDiagSection === 'system'
                  ? 'bg-neutral-800 text-neutral-100'
                  : 'text-neutral-400 hover:text-neutral-200'
              }`}
            >
              Host & Device
            </button>
          </div>

          <button
            onClick={() => onRefreshDiagnostics()}
            disabled={isRunningChecks}
            className="p-2 rounded-xl bg-neutral-800 hover:bg-neutral-700 text-neutral-200 border border-neutral-700 transition cursor-pointer disabled:opacity-50"
            title="Refresh All Diagnostics"
          >
            <RefreshCw className={`w-4 h-4 ${isRunningChecks ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {activeDiagSection === 'matrix' && (
        <div className="space-y-6">
          {/* Gateway Probes */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Gateway A Probe */}
            <div className="p-4 rounded-2xl bg-neutral-900/80 border border-neutral-800 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <div className="w-2.5 h-2.5 rounded-full bg-indigo-500" />
                  <span className="text-xs font-bold text-neutral-200">Gateway A (Primary)</span>
                  {activeGatewayLabel === 'Gateway A' && (
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 font-semibold">
                      ACTIVE ROUTER
                    </span>
                  )}
                </div>
                <span
                  className={`text-xs px-2.5 py-0.5 rounded-full font-bold uppercase border ${
                    gatewayAProbe?.ok
                      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                      : 'bg-red-500/15 text-red-300 border-red-500/30'
                  }`}
                >
                  {gatewayAProbe?.ok ? 'REACHABLE' : 'UNREACHABLE'}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2 text-xs font-mono pt-2 border-t border-neutral-800">
                <div>
                  <span className="text-neutral-500">Latency: </span>
                  <span className="text-neutral-200">
                    {gatewayAProbe?.ok ? `${gatewayAProbe.latencyMs} ms` : '-'}
                  </span>
                </div>
                <div>
                  <span className="text-neutral-500">Status: </span>
                  <span className="text-neutral-200">
                    {gatewayAProbe?.ok ? 'Online (OK)' : gatewayAProbe?.error || 'No response'}
                  </span>
                </div>
              </div>
            </div>

            {/* Gateway B Probe */}
            <div className="p-4 rounded-2xl bg-neutral-900/80 border border-neutral-800 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <div className="w-2.5 h-2.5 rounded-full bg-purple-500" />
                  <span className="text-xs font-bold text-neutral-200">Gateway B (Backup)</span>
                  {activeGatewayLabel === 'Gateway B' && (
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-purple-500/20 text-purple-300 border border-purple-500/30 font-semibold">
                      ACTIVE ROUTER
                    </span>
                  )}
                </div>
                <span
                  className={`text-xs px-2.5 py-0.5 rounded-full font-bold uppercase border ${
                    gatewayBProbe?.ok
                      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                      : 'bg-red-500/15 text-red-300 border-red-500/30'
                  }`}
                >
                  {gatewayBProbe?.ok ? 'REACHABLE' : 'UNREACHABLE'}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2 text-xs font-mono pt-2 border-t border-neutral-800">
                <div>
                  <span className="text-neutral-500">Latency: </span>
                  <span className="text-neutral-200">
                    {gatewayBProbe?.ok ? `${gatewayBProbe.latencyMs} ms` : '-'}
                  </span>
                </div>
                <div>
                  <span className="text-neutral-500">Status: </span>
                  <span className="text-neutral-200">
                    {gatewayBProbe?.ok ? 'Online (OK)' : gatewayBProbe?.error || 'No response'}
                  </span>
                </div>
              </div>
            </div>
          </div>

          {/* 4-Worker Health Check & Circuit Breaker Matrix */}
          <div className="p-5 rounded-2xl bg-neutral-900/80 border border-neutral-800 space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Layers className="w-4 h-4 text-neutral-400" />
                <h3 className="text-sm font-bold text-neutral-200">
                  Four-Worker Health & Circuit Breaker Matrix
                </h3>
              </div>
              <span className="text-xs text-neutral-500">Equal peer worker distribution</span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {workers.map((w) => {
                const circuit = getCircuitBadge(w.circuitState);
                const healthColor =
                  w.healthStatus === 'healthy'
                    ? 'text-emerald-400 bg-emerald-500/10 border-emerald-500/30'
                    : w.healthStatus === 'recovering'
                    ? 'text-amber-400 bg-amber-500/10 border-amber-500/30'
                    : w.healthStatus === 'unhealthy'
                    ? 'text-red-400 bg-red-500/10 border-red-500/30'
                    : 'text-neutral-400 bg-neutral-800 border-neutral-700';

                return (
                  <div
                    key={w.id}
                    className="p-4 rounded-xl bg-neutral-950 border border-neutral-800 space-y-3"
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <Server className="w-4 h-4 text-indigo-400" />
                        <span className="text-xs font-bold text-neutral-200">{w.name}</span>
                        <span className="text-[10px] font-mono text-neutral-500 font-normal">
                          ({w.id})
                        </span>
                      </div>
                      <span className={`text-[11px] font-bold uppercase px-2 py-0.5 rounded-full border ${healthColor}`}>
                        {w.healthStatus}
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-2 text-xs font-mono pt-2 border-t border-neutral-800/80">
                      <div>
                        <span className="text-neutral-500 text-[11px]">Latency:</span>{' '}
                        <span className="text-neutral-200 font-semibold">
                          {typeof w.lastLatencyMs === 'number' && w.lastLatencyMs >= 0
                            ? `${w.lastLatencyMs} ms`
                            : 'N/A'}
                        </span>
                      </div>
                      <div>
                        <span className="text-neutral-500 text-[11px]">Load:</span>{' '}
                        <span className="text-neutral-200 font-semibold">
                          {w.activeRequests ?? 0} active req
                        </span>
                      </div>
                      <div className="col-span-2 flex items-center justify-between pt-1">
                        <span className="text-neutral-500 text-[11px]">Circuit:</span>
                        <span className={`text-[10px] font-bold px-2 py-0.5 rounded border ${circuit.classes}`}>
                          {circuit.label}
                        </span>
                      </div>
                      <div className="col-span-2 flex items-center justify-between pt-1">
                        <span className="text-neutral-500 text-[11px]">Last Check:</span>
                        <span className="text-neutral-400 text-[11px]">
                          {w.lastCheckedAt
                            ? new Date(w.lastCheckedAt).toLocaleTimeString()
                            : 'Never'}
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {activeDiagSection === 'benchmark' && (
        <div className="space-y-6">
          <div className="p-6 rounded-2xl bg-neutral-900/80 border border-neutral-800 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div>
                <h3 className="text-sm font-bold text-neutral-100 flex items-center gap-2">
                  <Gauge className="w-4 h-4 text-indigo-400" />
                  Cluster Speed & Latency Benchmark
                </h3>
                <p className="text-xs text-neutral-400 mt-1">
                  Tests upstream payload throughput, time-to-first-byte (TTFB), and round-trip ping.
                </p>
              </div>

              <button
                onClick={onRunSpeedTest}
                disabled={speedTestRunning}
                className="px-4 py-2 text-xs font-bold rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white transition flex items-center justify-center gap-2 cursor-pointer shadow-lg shadow-indigo-950/40 disabled:opacity-50"
              >
                {speedTestRunning ? (
                  <>
                    <RefreshCw className="w-4 h-4 animate-spin" />
                    <span>Benchmarking...</span>
                  </>
                ) : (
                  <>
                    <Play className="w-4 h-4" />
                    <span>Run Speed Test</span>
                  </>
                )}
              </button>
            </div>

            {speedTestError && (
              <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-300">
                {speedTestError}
              </div>
            )}

            {speedTestUnsupportedMsg && (
              <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-300">
                {speedTestUnsupportedMsg}
              </div>
            )}

            {latestSpeedTest && (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 p-4 rounded-xl bg-neutral-950 border border-neutral-800">
                <div className="text-center p-3 rounded-lg bg-neutral-900/60">
                  <div className="text-neutral-500 text-[11px] uppercase font-semibold">Ping / RTT</div>
                  <div className="text-xl font-black text-indigo-400 mt-1 font-mono">
                    {latestSpeedTest.avgLatencyMs} <span className="text-xs font-normal text-neutral-400">ms</span>
                  </div>
                </div>
                <div className="text-center p-3 rounded-lg bg-neutral-900/60">
                  <div className="text-neutral-500 text-[11px] uppercase font-semibold">Download Speed</div>
                  <div className="text-xl font-black text-emerald-400 mt-1 font-mono">
                    {latestSpeedTest.mbps.toFixed(2)}{' '}
                    <span className="text-xs font-normal text-neutral-400">Mbps</span>
                  </div>
                </div>
                <div className="text-center p-3 rounded-lg bg-neutral-950/60 bg-neutral-900/60">
                  <div className="text-neutral-500 text-[11px] uppercase font-semibold">Target Server</div>
                  <div className="text-sm font-bold text-neutral-200 mt-1 truncate">
                    {latestSpeedTest.serverUrl || 'Primary Gateway'}
                  </div>
                </div>
              </div>
            )}

            {speedTestHistory.length > 0 && (
              <div className="space-y-2">
                <span className="text-xs font-bold text-neutral-400">Recent Benchmark History</span>
                <div className="divide-y divide-neutral-800/80 rounded-xl bg-neutral-950 border border-neutral-800 overflow-hidden text-xs font-mono">
                  {speedTestHistory.slice(0, 5).map((h, i) => (
                    <div key={i} className="p-3 flex items-center justify-between text-neutral-300">
                      <span>{new Date(h.testedAt).toLocaleTimeString()}</span>
                      <span className="text-indigo-400 font-semibold">{h.avgLatencyMs} ms</span>
                      <span className="text-emerald-400 font-bold">{h.mbps.toFixed(2)} Mbps</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {activeDiagSection === 'system' && (
        <div className="space-y-6">
          {/* Host Server Diagnostics */}
          <div className="p-5 rounded-2xl bg-neutral-900/80 border border-neutral-800 space-y-4">
            <h3 className="text-sm font-bold text-neutral-100 flex items-center gap-2">
              <Cpu className="w-4 h-4 text-indigo-400" />
              Node.js Server Host Environment
            </h3>

            {serverDiagnostics ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs font-mono">
                <div className="p-3 rounded-xl bg-neutral-950 border border-neutral-800">
                  <div className="text-neutral-500 text-[11px]">Node.js Version</div>
                  <div className="text-neutral-200 font-bold mt-1">{serverDiagnostics.nodeVersion}</div>
                </div>
                <div className="p-3 rounded-xl bg-neutral-950 border border-neutral-800">
                  <div className="text-neutral-500 text-[11px]">Platform / OS</div>
                  <div className="text-neutral-200 font-bold mt-1">{serverDiagnostics.platform}</div>
                </div>
                <div className="p-3 rounded-xl bg-neutral-950 border border-neutral-800">
                  <div className="text-neutral-500 text-[11px]">Process Uptime</div>
                  <div className="text-neutral-200 font-bold mt-1">
                    {Math.floor(serverDiagnostics.uptimeSeconds / 60)}m {serverDiagnostics.uptimeSeconds % 60}s
                  </div>
                </div>
                <div className="p-3 rounded-xl bg-neutral-950 border border-neutral-800">
                  <div className="text-neutral-500 text-[11px]">yt-dlp Engine</div>
                  <div className={`font-bold mt-1 ${serverDiagnostics.ytdlpReady ? 'text-emerald-400' : 'text-red-400'}`}>
                    {serverDiagnostics.ytdlpReady ? 'READY / INSTALLED' : 'UNAVAILABLE'}
                  </div>
                </div>
              </div>
            ) : (
              <div className="p-4 rounded-xl bg-neutral-950 border border-neutral-800 text-xs text-neutral-400 text-center">
                Detailed server diagnostics will appear when connected to an authenticated backend.
              </div>
            )}
          </div>

          {/* Android / Device System Checks */}
          <div className="p-5 rounded-2xl bg-neutral-900/80 border border-neutral-800 space-y-4">
            <h3 className="text-sm font-bold text-neutral-100 flex items-center gap-2">
              <Smartphone className="w-4 h-4 text-indigo-400" />
              Mobile App & Foreground Service Checks
            </h3>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
              <div className="p-3 rounded-xl bg-neutral-950 border border-neutral-800 flex items-center justify-between">
                <span className="text-neutral-300">Display Over Other Apps</span>
                <span className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase ${
                  systemChecks.overlayGranted
                    ? 'bg-emerald-500/20 text-emerald-400'
                    : 'bg-neutral-800 text-neutral-500'
                }`}>
                  {systemChecks.overlayGranted ? 'GRANTED' : 'NOT GRANTED'}
                </span>
              </div>
              <div className="p-3 rounded-xl bg-neutral-950 border border-neutral-800 flex items-center justify-between">
                <span className="text-neutral-300">Battery Optimization</span>
                <span className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase ${
                  systemChecks.batteryUnrestricted
                    ? 'bg-emerald-500/20 text-emerald-400'
                    : 'bg-neutral-800 text-neutral-500'
                }`}>
                  {systemChecks.batteryUnrestricted ? 'UNRESTRICTED' : 'STANDARD'}
                </span>
              </div>
              <div className="p-3 rounded-xl bg-neutral-950 border border-neutral-800 flex items-center justify-between">
                <span className="text-neutral-300">Notifications Permission</span>
                <span className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase ${
                  systemChecks.notificationsGranted
                    ? 'bg-emerald-500/20 text-emerald-400'
                    : 'bg-neutral-800 text-neutral-500'
                }`}>
                  {systemChecks.notificationsGranted ? 'GRANTED' : 'NOT GRANTED'}
                </span>
              </div>
            </div>

            {/* Background Keep-Alive Service */}
            <div className="p-4 rounded-xl bg-neutral-950 border border-neutral-800 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-neutral-200">Render Free-Tier Keep-Alive Worker</span>
                <span className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase ${
                  keepAliveStatus.isRunning
                    ? 'bg-emerald-500/20 text-emerald-400'
                    : 'bg-neutral-800 text-neutral-500'
                }`}>
                  {keepAliveStatus.isRunning ? 'RUNNING' : 'STANDBY'}
                </span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-mono text-neutral-400 pt-2 border-t border-neutral-800/80">
                <div>
                  <span className="text-neutral-500 text-[11px]">Pings Today:</span>{' '}
                  <span className="text-neutral-200">{keepAliveStatus.pingsToday}</span>
                </div>
                <div>
                  <span className="text-neutral-500 text-[11px]">Last Ping:</span>{' '}
                  <span className="text-neutral-200">{keepAliveStatus.lastPingMs >= 0 ? `${keepAliveStatus.lastPingMs}ms` : 'Idle'}</span>
                </div>
                <div>
                  <span className="text-neutral-500 text-[11px]">Last Status:</span>{' '}
                  <span className="text-neutral-200">{keepAliveStatus.lastPingStatus || 'N/A'}</span>
                </div>
                <div>
                  <span className="text-neutral-500 text-[11px]">Active Hours:</span>{' '}
                  <span className="text-neutral-200">~{keepAliveStatus.estimatedHoursThisMonth}h</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
