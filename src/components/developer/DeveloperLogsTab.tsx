import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  Terminal,
  Server,
  Filter,
  Search,
  RefreshCw,
  AlertTriangle,
  AlertCircle,
  Info,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  Copy,
  Check,
  Smartphone,
  Cpu,
  Layers,
} from 'lucide-react';
import {
  AppSettings,
  ServerLogItem,
} from '../../types';
import { fetchGatewayLogs } from '../../services/api';

type ServerLogLevel = ServerLogItem['level'];

interface DeveloperLogsTabProps {
  settings: AppSettings;
  gatewayAdminKey: string;
  crashLog: string;
  networkLog: string;
}

const SERVER_OPTIONS: Array<{ id: string; label: string }> = [
  { id: 'all', label: 'All Servers' },
  { id: 'gateway-a', label: 'Gateway A' },
  { id: 'gateway-b', label: 'Gateway B' },
  { id: 'worker-01', label: 'Worker 01' },
  { id: 'worker-02', label: 'Worker 02' },
  { id: 'worker-03', label: 'Worker 03' },
  { id: 'worker-04', label: 'Worker 04' },
];

export function DeveloperLogsTab({
  settings,
  gatewayAdminKey,
  crashLog,
  networkLog,
}: DeveloperLogsTabProps) {
  const [activeServerTab, setActiveServerTab] = useState<string>('all');
  const [levelFilter, setLevelFilter] = useState<'all' | ServerLogLevel>('all');
  const [eventTypeFilter, setEventTypeFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [pageSize] = useState<number>(50);

  const [logs, setLogs] = useState<ServerLogItem[]>([]);
  const [totalCount, setTotalCount] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(false);
  const [fetchError, setFetchError] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<'backend' | 'device'>('backend');
  const [deviceSubTab, setDeviceSubTab] = useState<'crash' | 'network'>('crash');
  const [copiedLocal, setCopiedLocal] = useState<boolean>(false);

  // Fetch real logs from Gateway
  const loadLogs = useCallback(async () => {
    setLoading(true);
    setFetchError(null);
    try {
      const res = await fetchGatewayLogs(
        settings,
        {
          serverId: activeServerTab !== 'all' ? activeServerTab : undefined,
          level: levelFilter !== 'all' ? levelFilter : undefined,
          eventType: eventTypeFilter !== 'all' ? eventTypeFilter : undefined,
          search: searchQuery.trim() || undefined,
          page: currentPage,
          limit: pageSize,
        },
        {
          gatewayAdminKey: gatewayAdminKey.trim() || undefined,
        }
      );
      setLogs(res.logs || []);
      setTotalCount(res.total || 0);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to fetch cluster server logs';
      setFetchError(msg);
      setLogs([]);
      setTotalCount(0);
    } finally {
      setLoading(false);
    }
  }, [settings, gatewayAdminKey, activeServerTab, levelFilter, eventTypeFilter, searchQuery, currentPage, pageSize]);

  useEffect(() => {
    if (viewMode === 'backend') {
      loadLogs();
    }
  }, [loadLogs, viewMode]);

  // Reset to page 1 on filter changes
  const handleServerTabChange = (sId: string) => {
    setActiveServerTab(sId);
    setCurrentPage(1);
  };

  const handleLevelChange = (lvl: 'all' | ServerLogLevel) => {
    setLevelFilter(lvl);
    setCurrentPage(1);
  };

  const handleEventChange = (ev: string) => {
    setEventTypeFilter(ev);
    setCurrentPage(1);
  };

  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));

  const copyDeviceLog = (content: string) => {
    navigator.clipboard.writeText(content).then(() => {
      setCopiedLocal(true);
      setTimeout(() => setCopiedLocal(false), 2000);
    });
  };

  return (
    <div className="space-y-6">
      {/* View Switcher: Real Backend Cluster Logs vs Local Device/App Logs */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 p-4 rounded-2xl bg-neutral-900/60 border border-neutral-800">
        <div>
          <div className="flex items-center gap-2">
            <Terminal className="w-5 h-5 text-emerald-400" />
            <h2 className="text-base font-bold text-neutral-100">Live Logs & Telemetry</h2>
          </div>
          <p className="text-xs text-neutral-400 mt-1">
            Independent log auditing for all 2 gateways and 4 workers, plus local device diagnostics.
          </p>
        </div>

        <div className="flex items-center gap-2 bg-neutral-950 p-1 rounded-xl border border-neutral-800 shrink-0">
          <button
            onClick={() => setViewMode('backend')}
            className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition cursor-pointer flex items-center gap-1.5 ${
              viewMode === 'backend'
                ? 'bg-neutral-800 text-neutral-100 shadow'
                : 'text-neutral-400 hover:text-neutral-200'
            }`}
          >
            <Server className="w-3.5 h-3.5" />
            <span>Cluster Server Logs</span>
          </button>
          <button
            onClick={() => setViewMode('device')}
            className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition cursor-pointer flex items-center gap-1.5 ${
              viewMode === 'device'
                ? 'bg-neutral-800 text-neutral-100 shadow'
                : 'text-neutral-400 hover:text-neutral-200'
            }`}
          >
            <Smartphone className="w-3.5 h-3.5" />
            <span>Local Device Logs</span>
          </button>
        </div>
      </div>

      {viewMode === 'backend' ? (
        <div className="space-y-4">
          {/* Server Selector Tabs */}
          <div className="flex items-center gap-1.5 overflow-x-auto pb-2 scrollbar-none">
            {SERVER_OPTIONS.map((srv) => (
              <button
                key={srv.id}
                onClick={() => handleServerTabChange(srv.id)}
                className={`px-3 py-1.5 text-xs font-semibold rounded-xl border whitespace-nowrap transition cursor-pointer flex items-center gap-1.5 ${
                  activeServerTab === srv.id
                    ? 'bg-indigo-600/20 text-indigo-300 border-indigo-500/40 shadow-sm'
                    : 'bg-neutral-900/80 text-neutral-400 border-neutral-800 hover:text-neutral-200 hover:bg-neutral-800'
                }`}
              >
                <Server className="w-3 h-3" />
                <span>{srv.label}</span>
              </button>
            ))}
          </div>

          {/* Filters & Search */}
          <div className="p-4 rounded-2xl bg-neutral-900/80 border border-neutral-800 space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              {/* Search */}
              <div className="relative">
                <Search className="w-4 h-4 text-neutral-500 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      setCurrentPage(1);
                      loadLogs();
                    }
                  }}
                  placeholder="Search logs by keyword or req ID..."
                  className="w-full pl-9 pr-3 py-2 text-xs bg-neutral-950 border border-neutral-800 rounded-xl text-neutral-200 placeholder-neutral-500 focus:outline-none focus:border-indigo-500 transition"
                />
              </div>

              {/* Event Type Filter */}
              <div>
                <select
                  value={eventTypeFilter}
                  onChange={(e) => handleEventChange(e.target.value)}
                  className="w-full px-3 py-2 text-xs bg-neutral-950 border border-neutral-800 rounded-xl text-neutral-200 focus:outline-none focus:border-indigo-500 transition"
                >
                  <option value="all">All Event Types</option>
                  <option value="download_started">Download Started</option>
                  <option value="download_completed">Download Completed</option>
                  <option value="download_failed">Download Failed</option>
                  <option value="info_request">Info Request</option>
                  <option value="health_check">Health Checks</option>
                  <option value="routing_event">Routing &amp; Failover</option>
                  <option value="circuit_breaker">Circuit Breaker</option>
                  <option value="admin_action">Admin Action</option>
                </select>
              </div>

              {/* Level Filter */}
              <div>
                <select
                  value={levelFilter}
                  onChange={(e) => handleLevelChange(e.target.value as any)}
                  className="w-full px-3 py-2 text-xs bg-neutral-950 border border-neutral-800 rounded-xl text-neutral-200 focus:outline-none focus:border-indigo-500 transition"
                >
                  <option value="all">All Levels</option>
                  <option value="info">Info</option>
                  <option value="warn">Warnings</option>
                  <option value="error">Errors</option>
                </select>
              </div>

              {/* Refresh Button */}
              <div className="flex items-center gap-2">
                <button
                  onClick={loadLogs}
                  disabled={loading}
                  className="w-full py-2 px-3 text-xs font-semibold rounded-xl bg-neutral-800 hover:bg-neutral-700 text-neutral-200 border border-neutral-700 transition flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                  <span>Refresh Logs</span>
                </button>
              </div>
            </div>
          </div>

          {/* Error Banner if any */}
          {fetchError && (
            <div className="p-4 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-300 flex items-start gap-3">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-400" />
              <div>
                <div className="font-semibold">Unable to fetch cluster logs</div>
                <div className="text-red-400/80 mt-0.5">{fetchError}</div>
                <div className="text-[11px] text-neutral-400 mt-1">
                  Ensure the gateway is reachable and your Gateway Admin Key is configured.
                </div>
              </div>
            </div>
          )}

          {/* Logs Terminal View */}
          <div className="bg-neutral-950 border border-neutral-800 rounded-2xl overflow-hidden shadow-2xl font-mono text-xs">
            <div className="bg-neutral-900 px-4 py-2.5 border-b border-neutral-800 flex items-center justify-between text-neutral-400">
              <div className="flex items-center gap-2">
                <div className="flex gap-1.5">
                  <div className="w-2.5 h-2.5 rounded-full bg-red-500/60" />
                  <div className="w-2.5 h-2.5 rounded-full bg-amber-500/60" />
                  <div className="w-2.5 h-2.5 rounded-full bg-emerald-500/60" />
                </div>
                <span className="text-[11px] text-neutral-400 ml-2">
                  Target: {activeServerTab.toUpperCase()} ({totalCount} total entries)
                </span>
              </div>

              {/* Pagination */}
              <div className="flex items-center gap-2 text-[11px]">
                <span>
                  Page {currentPage} of {totalPages}
                </span>
                <button
                  onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                  disabled={currentPage <= 1 || loading}
                  className="p-1 rounded bg-neutral-800 text-neutral-300 hover:bg-neutral-700 disabled:opacity-30 cursor-pointer"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <button
                  onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                  disabled={currentPage >= totalPages || loading}
                  className="p-1 rounded bg-neutral-800 text-neutral-300 hover:bg-neutral-700 disabled:opacity-30 cursor-pointer"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            {/* Log Stream */}
            <div className="p-4 space-y-2 min-h-[360px] max-h-[560px] overflow-y-auto">
              {loading && logs.length === 0 ? (
                <div className="py-16 text-center text-neutral-500 flex flex-col items-center gap-2">
                  <RefreshCw className="w-6 h-6 animate-spin text-neutral-400" />
                  <span>Loading server logs...</span>
                </div>
              ) : logs.length === 0 ? (
                <div className="py-16 text-center text-neutral-500">
                  <span>No log entries match the current server and filter criteria.</span>
                </div>
              ) : (
                logs.map((item) => {
                  const levelColor =
                    item.level === 'error'
                      ? 'text-red-400 bg-red-500/10 border-red-500/30'
                      : item.level === 'warn'
                      ? 'text-amber-400 bg-amber-500/10 border-amber-500/30'
                      : 'text-neutral-400 bg-neutral-800/60 border-neutral-700';

                  const dateStr = new Date(item.timestamp).toISOString().substring(11, 23);

                  return (
                    <div
                      key={item.id}
                      className="p-2.5 rounded-lg bg-neutral-900/60 hover:bg-neutral-900 border border-neutral-800/80 transition flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 text-[11px]"
                    >
                      <div className="flex items-start sm:items-center gap-2 flex-wrap">
                        <span className="text-neutral-500">{dateStr}</span>
                        <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase border ${levelColor}`}>
                          {item.level}
                        </span>
                        <span className="px-1.5 py-0.5 rounded bg-neutral-800 text-indigo-300 border border-neutral-700 text-[10px]">
                          {item.serverId}
                        </span>
                        <span className="text-neutral-400 font-medium">{item.eventType}:</span>
                        <span className="text-neutral-200">{item.message}</span>
                      </div>

                      <div className="flex items-center gap-3 shrink-0 text-neutral-400 text-[10px] ml-auto sm:ml-0">
                        {typeof item.durationMs === 'number' && (
                          <span className="text-neutral-400">{item.durationMs}ms</span>
                        )}
                        {item.requestId && (
                          <span className="text-neutral-500 select-all">id:{item.requestId}</span>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      ) : (
        /* Local Device Logs View */
        <div className="space-y-4">
          <div className="flex items-center justify-between border-b border-neutral-800 pb-2">
            <div className="flex gap-2">
              <button
                onClick={() => setDeviceSubTab('crash')}
                className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition cursor-pointer ${
                  deviceSubTab === 'crash'
                    ? 'bg-red-500/20 text-red-300 border border-red-500/30'
                    : 'text-neutral-400 hover:text-neutral-200'
                }`}
              >
                Last Crash Log
              </button>
              <button
                onClick={() => setDeviceSubTab('network')}
                className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition cursor-pointer ${
                  deviceSubTab === 'network'
                    ? 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/30'
                    : 'text-neutral-400 hover:text-neutral-200'
                }`}
              >
                Local Network Log
              </button>
            </div>

            <button
              onClick={() => copyDeviceLog(deviceSubTab === 'crash' ? crashLog : networkLog)}
              className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-neutral-800 hover:bg-neutral-700 text-neutral-200 border border-neutral-700 transition flex items-center gap-1.5 cursor-pointer"
            >
              {copiedLocal ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedLocal ? 'Copied' : 'Copy Log'}</span>
            </button>
          </div>

          <div className="bg-neutral-950 border border-neutral-800 rounded-2xl p-4 font-mono text-xs text-neutral-300 min-h-[300px] max-h-[500px] overflow-y-auto whitespace-pre-wrap select-all">
            {deviceSubTab === 'crash'
              ? crashLog || 'No crash recorded. Clean run.'
              : networkLog || 'No local network log entries recorded.'}
          </div>
        </div>
      )}
    </div>
  );
}
