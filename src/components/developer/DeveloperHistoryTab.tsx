import React, { useState, useMemo } from 'react';
import {
  History,
  DownloadCloud,
  CheckCircle2,
  AlertCircle,
  Clock,
  Server,
  Filter,
  Search,
  RefreshCw,
  Video,
  Music,
  ExternalLink,
  Info,
  Calendar,
  Layers,
  FileQuestion,
  ChevronRight,
  ChevronDown,
} from 'lucide-react';
import {
  DownloadAttributionItem,
  DownloadHistoryItem,
  WorkerId,
} from '../../types';

interface DeveloperHistoryTabProps {
  localHistory: DownloadHistoryItem[];
  gatewayAttributions: DownloadAttributionItem[];
  onRefreshGatewayAttributions: () => Promise<void>;
  loadingGatewayHistory: boolean;
}

export function DeveloperHistoryTab({
  localHistory,
  gatewayAttributions,
  onRefreshGatewayAttributions,
  loadingGatewayHistory,
}: DeveloperHistoryTabProps) {
  const [serverFilter, setServerFilter] = useState<string>('all');
  const [dateFilter, setDateFilter] = useState<'all' | 'today' | '7d' | '30d'>('all');
  const [typeFilter, setTypeFilter] = useState<'all' | 'video' | 'audio'>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'success' | 'failed'>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [selectedRecordId, setSelectedRecordId] = useState<string | null>(null);

  // Normalize records from both local history and gateway attributions into a unified view
  const unifiedRecords = useMemo(() => {
    const list: Array<{
      id: string;
      requestId?: string;
      title: string;
      mediaType: 'video' | 'audio';
      workerId?: string;
      workerName?: string;
      gatewayId?: string;
      timestamp: number;
      durationMs?: number;
      status: 'success' | 'failed' | 'in_progress';
      errorMessage?: string;
      source: 'local' | 'gateway';
    }> = [];

    // Add local items
    for (const item of localHistory) {
      list.push({
        id: `local-${item.id}`,
        requestId: item.requestId,
        title: item.title || 'Untitled Download',
        mediaType: item.mediaType === 'audio' ? 'audio' : 'video',
        workerId: item.workerId,
        workerName: item.workerName,
        gatewayId: item.gatewayId,
        timestamp: item.downloadedAt,
        durationMs: item.durationMs,
        status: item.status === 'failed' ? 'failed' : 'success',
        errorMessage: item.errorMessage,
        source: 'local',
      });
    }

    // Add gateway items that are not duplicates by requestId
    const seenRequestIds = new Set(list.filter((x) => x.requestId).map((x) => x.requestId));
    for (const g of gatewayAttributions) {
      if (!seenRequestIds.has(g.requestId)) {
        list.push({
          id: `gateway-${g.requestId}`,
          requestId: g.requestId,
          title: g.mediaTitle || 'Download Request',
          mediaType: g.mediaType === 'audio' ? 'audio' : 'video',
          workerId: g.workerId,
          workerName: g.workerName,
          gatewayId: g.gatewayId,
          timestamp: g.timestamp,
          durationMs: g.durationMs,
          status: g.status,
          errorMessage: g.errorMessage,
          source: 'gateway',
        });
      }
    }

    // Sort descending by timestamp
    return list.sort((a, b) => b.timestamp - a.timestamp);
  }, [localHistory, gatewayAttributions]);

  // Apply filters
  const filteredRecords = useMemo(() => {
    const now = Date.now();
    const oneDay = 24 * 60 * 60 * 1000;

    return unifiedRecords.filter((rec) => {
      // Server filter
      if (serverFilter !== 'all') {
        if (serverFilter.startsWith('worker-')) {
          if (rec.workerId !== serverFilter) return false;
        } else if (serverFilter.startsWith('gateway-')) {
          if (rec.gatewayId !== serverFilter) return false;
        }
      }

      // Date filter
      if (dateFilter === 'today') {
        if (now - rec.timestamp > oneDay) return false;
      } else if (dateFilter === '7d') {
        if (now - rec.timestamp > 7 * oneDay) return false;
      } else if (dateFilter === '30d') {
        if (now - rec.timestamp > 30 * oneDay) return false;
      }

      // Media type filter
      if (typeFilter !== 'all') {
        if (rec.mediaType !== typeFilter) return false;
      }

      // Status filter
      if (statusFilter !== 'all') {
        if (rec.status !== statusFilter) return false;
      }

      // Search query
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        const matchesTitle = rec.title.toLowerCase().includes(q);
        const matchesReq = rec.requestId ? rec.requestId.toLowerCase().includes(q) : false;
        const matchesWorker = rec.workerName
          ? rec.workerName.toLowerCase().includes(q)
          : rec.workerId
          ? rec.workerId.toLowerCase().includes(q)
          : false;
        if (!matchesTitle && !matchesReq && !matchesWorker) return false;
      }

      return true;
    });
  }, [unifiedRecords, serverFilter, dateFilter, typeFilter, statusFilter, searchQuery]);

  const selectedRecord = useMemo(
    () => unifiedRecords.find((r) => r.id === selectedRecordId) || null,
    [unifiedRecords, selectedRecordId]
  );

  return (
    <div className="space-y-6">
      {/* Header & Refresh */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 p-4 rounded-2xl bg-neutral-900/60 border border-neutral-800">
        <div>
          <div className="flex items-center gap-2">
            <History className="w-5 h-5 text-indigo-400" />
            <h2 className="text-base font-bold text-neutral-100">Download Attribution & History</h2>
            <span className="text-xs px-2 py-0.5 rounded-full bg-neutral-800 text-neutral-400 font-mono">
              {filteredRecords.length} records
            </span>
          </div>
          <p className="text-xs text-neutral-400 mt-1">
            Real worker attribution recorded on each download request. No guessed assignments.
          </p>
        </div>
        <button
          onClick={() => onRefreshGatewayAttributions()}
          disabled={loadingGatewayHistory}
          className="px-3.5 py-2 text-xs font-semibold rounded-xl bg-neutral-800 hover:bg-neutral-700 text-neutral-200 border border-neutral-700 transition flex items-center gap-2 cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loadingGatewayHistory ? 'animate-spin' : ''}`} />
          <span>Sync Gateway History</span>
        </button>
      </div>

      {/* Filter Toolbar */}
      <div className="p-4 rounded-2xl bg-neutral-900/80 border border-neutral-800 space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
          {/* Search */}
          <div className="relative lg:col-span-2">
            <Search className="w-4 h-4 text-neutral-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search by title, request ID, or worker..."
              className="w-full pl-9 pr-3 py-2 text-xs bg-neutral-950 border border-neutral-800 rounded-xl text-neutral-200 placeholder-neutral-500 focus:outline-none focus:border-indigo-500 transition"
            />
          </div>

          {/* Server Filter */}
          <div>
            <select
              value={serverFilter}
              onChange={(e) => setServerFilter(e.target.value)}
              className="w-full px-3 py-2 text-xs bg-neutral-950 border border-neutral-800 rounded-xl text-neutral-200 focus:outline-none focus:border-indigo-500 transition"
            >
              <option value="all">All Servers</option>
              <option value="gateway-a">Gateway A</option>
              <option value="gateway-b">Gateway B</option>
              <option value="worker-01">Worker 01</option>
              <option value="worker-02">Worker 02</option>
              <option value="worker-03">Worker 03</option>
              <option value="worker-04">Worker 04</option>
            </select>
          </div>

          {/* Media Type Filter */}
          <div>
            <select
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value as any)}
              className="w-full px-3 py-2 text-xs bg-neutral-950 border border-neutral-800 rounded-xl text-neutral-200 focus:outline-none focus:border-indigo-500 transition"
            >
              <option value="all">All Media Types</option>
              <option value="video">Videos</option>
              <option value="audio">Audio / Songs</option>
            </select>
          </div>

          {/* Status Filter */}
          <div>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as any)}
              className="w-full px-3 py-2 text-xs bg-neutral-950 border border-neutral-800 rounded-xl text-neutral-200 focus:outline-none focus:border-indigo-500 transition"
            >
              <option value="all">All Statuses</option>
              <option value="success">Success</option>
              <option value="failed">Failed / Aborted</option>
            </select>
          </div>
        </div>

        {/* Date Filter Badges */}
        <div className="flex items-center gap-2 pt-1 border-t border-neutral-800/60 text-xs">
          <Calendar className="w-3.5 h-3.5 text-neutral-500 shrink-0" />
          <span className="text-neutral-500 text-[11px]">Timeframe:</span>
          {(['all', 'today', '7d', '30d'] as const).map((period) => (
            <button
              key={period}
              onClick={() => setDateFilter(period)}
              className={`px-2.5 py-0.5 rounded-lg text-[11px] font-medium transition cursor-pointer ${
                dateFilter === period
                  ? 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/30'
                  : 'bg-neutral-800/60 text-neutral-400 hover:text-neutral-200'
              }`}
            >
              {period === 'all'
                ? 'All time'
                : period === 'today'
                ? 'Past 24 hours'
                : period === '7d'
                ? 'Past 7 days'
                : 'Past 30 days'}
            </button>
          ))}
        </div>
      </div>

      {/* Main Attribution Table / List */}
      {filteredRecords.length === 0 ? (
        <div className="p-12 text-center rounded-2xl bg-neutral-900/40 border border-dashed border-neutral-800 text-neutral-500">
          <FileQuestion className="w-10 h-10 mx-auto mb-3 opacity-40 text-neutral-400" />
          <h3 className="text-sm font-semibold text-neutral-300">No download records found</h3>
          <p className="text-xs text-neutral-500 mt-1 max-w-sm mx-auto">
            {unifiedRecords.length === 0
              ? 'Completed downloads and real worker attribution data will appear here automatically.'
              : 'Try clearing or relaxing your active search and filter criteria.'}
          </p>
        </div>
      ) : (
        <div className="bg-neutral-900/80 border border-neutral-800 rounded-2xl overflow-hidden shadow-xl">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-neutral-950/70 text-neutral-400 border-b border-neutral-800 font-medium">
                <tr>
                  <th className="py-3 px-4">Status & Type</th>
                  <th className="py-3 px-4">Title / Request</th>
                  <th className="py-3 px-4">Worker Attribution</th>
                  <th className="py-3 px-4">Gateway</th>
                  <th className="py-3 px-4">Duration</th>
                  <th className="py-3 px-4">Timestamp</th>
                  <th className="py-3 px-4 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-800/60">
                {filteredRecords.map((rec) => {
                  const isSuccess = rec.status === 'success';
                  const dateStr = new Date(rec.timestamp).toLocaleString(undefined, {
                    month: 'short',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                  });

                  return (
                    <tr
                      key={rec.id}
                      onClick={() => setSelectedRecordId(rec.id)}
                      className="hover:bg-neutral-800/40 transition cursor-pointer group"
                    >
                      {/* Status & Type */}
                      <td className="py-3 px-4 whitespace-nowrap">
                        <div className="flex items-center gap-2">
                          {isSuccess ? (
                            <span className="p-1 rounded-full bg-emerald-500/20 text-emerald-400">
                              <CheckCircle2 className="w-3.5 h-3.5" />
                            </span>
                          ) : (
                            <span className="p-1 rounded-full bg-red-500/20 text-red-400">
                              <AlertCircle className="w-3.5 h-3.5" />
                            </span>
                          )}
                          <span
                            className={`px-2 py-0.5 rounded-md font-mono text-[10px] font-bold uppercase ${
                              rec.mediaType === 'audio'
                                ? 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                                : 'bg-cyan-500/15 text-cyan-300 border border-cyan-500/30'
                            }`}
                          >
                            {rec.mediaType}
                          </span>
                        </div>
                      </td>

                      {/* Title & Request ID */}
                      <td className="py-3 px-4 max-w-[280px]">
                        <div className="font-semibold text-neutral-200 truncate group-hover:text-indigo-300 transition">
                          {rec.title}
                        </div>
                        {rec.requestId && (
                          <div className="text-[10px] font-mono text-neutral-500 truncate mt-0.5">
                            req: {rec.requestId}
                          </div>
                        )}
                        {rec.errorMessage && (
                          <div className="text-[10px] text-red-400 truncate mt-0.5">
                            {rec.errorMessage}
                          </div>
                        )}
                      </td>

                      {/* Worker Attribution */}
                      <td className="py-3 px-4 whitespace-nowrap">
                        {rec.workerId ? (
                          <div className="flex items-center gap-1.5">
                            <Server className="w-3.5 h-3.5 text-indigo-400" />
                            <span className="font-medium text-neutral-200">
                              {rec.workerName || rec.workerId}
                            </span>
                            <span className="text-[10px] font-mono text-neutral-500">
                              ({rec.workerId})
                            </span>
                          </div>
                        ) : (
                          <span className="text-neutral-500 italic">Unattributed</span>
                        )}
                      </td>

                      {/* Gateway */}
                      <td className="py-3 px-4 whitespace-nowrap">
                        {rec.gatewayId ? (
                          <span className="px-2 py-0.5 rounded bg-neutral-800 text-neutral-300 text-[11px] font-mono">
                            {rec.gatewayId}
                          </span>
                        ) : (
                          <span className="text-neutral-500 text-[11px]">-</span>
                        )}
                      </td>

                      {/* Duration */}
                      <td className="py-3 px-4 whitespace-nowrap font-mono text-neutral-300 text-[11px]">
                        {typeof rec.durationMs === 'number' ? (
                          `${rec.durationMs.toLocaleString()} ms`
                        ) : (
                          <span className="text-neutral-500">-</span>
                        )}
                      </td>

                      {/* Timestamp */}
                      <td className="py-3 px-4 whitespace-nowrap text-neutral-400 text-[11px]">
                        {dateStr}
                      </td>

                      {/* Action */}
                      <td className="py-3 px-4 whitespace-nowrap text-right">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedRecordId(rec.id);
                          }}
                          className="px-2.5 py-1 text-[11px] font-medium rounded-lg bg-neutral-800 text-neutral-300 hover:bg-neutral-700 transition"
                        >
                          Details
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Record Details Modal */}
      {selectedRecord && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="bg-neutral-900 border border-neutral-700 rounded-2xl max-w-lg w-full p-6 shadow-2xl space-y-4">
            <div className="flex items-start justify-between">
              <div>
                <div className="flex items-center gap-2">
                  <span
                    className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase ${
                      selectedRecord.status === 'success'
                        ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30'
                        : 'bg-red-500/20 text-red-400 border border-red-500/30'
                    }`}
                  >
                    {selectedRecord.status}
                  </span>
                  <span className="text-xs font-mono uppercase text-neutral-400">
                    {selectedRecord.mediaType}
                  </span>
                </div>
                <h3 className="text-sm font-bold text-neutral-100 mt-2">
                  {selectedRecord.title}
                </h3>
              </div>
              <button
                onClick={() => setSelectedRecordId(null)}
                className="text-neutral-400 hover:text-neutral-200 p-1 rounded-lg bg-neutral-800"
              >
                ✕
              </button>
            </div>

            <div className="bg-neutral-950 p-4 rounded-xl border border-neutral-800 space-y-2.5 text-xs font-mono">
              <div className="flex justify-between items-center pb-2 border-b border-neutral-800/80">
                <span className="text-neutral-500">Request ID:</span>
                <span className="text-neutral-200 select-all">
                  {selectedRecord.requestId || 'None'}
                </span>
              </div>
              <div className="flex justify-between items-center pb-2 border-b border-neutral-800/80">
                <span className="text-neutral-500">Worker ID:</span>
                <span className="text-indigo-300">{selectedRecord.workerId || 'None'}</span>
              </div>
              <div className="flex justify-between items-center pb-2 border-b border-neutral-800/80">
                <span className="text-neutral-500">Worker Name:</span>
                <span className="text-neutral-200">{selectedRecord.workerName || 'None'}</span>
              </div>
              <div className="flex justify-between items-center pb-2 border-b border-neutral-800/80">
                <span className="text-neutral-500">Gateway:</span>
                <span className="text-neutral-200">{selectedRecord.gatewayId || 'Direct'}</span>
              </div>
              <div className="flex justify-between items-center pb-2 border-b border-neutral-800/80">
                <span className="text-neutral-500">Duration:</span>
                <span className="text-neutral-200">
                  {typeof selectedRecord.durationMs === 'number'
                    ? `${selectedRecord.durationMs.toLocaleString()} ms`
                    : 'N/A'}
                </span>
              </div>
              <div className="flex justify-between items-center pb-2 border-b border-neutral-800/80">
                <span className="text-neutral-500">Timestamp:</span>
                <span className="text-neutral-200">
                  {new Date(selectedRecord.timestamp).toISOString()}
                </span>
              </div>
              <div className="flex justify-between items-center">
                <span className="text-neutral-500">Source:</span>
                <span className="text-neutral-400 capitalize">{selectedRecord.source}</span>
              </div>
            </div>

            {selectedRecord.errorMessage && (
              <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-300">
                <span className="font-bold">Error: </span>
                {selectedRecord.errorMessage}
              </div>
            )}

            <div className="pt-2 flex justify-end">
              <button
                onClick={() => setSelectedRecordId(null)}
                className="px-4 py-2 text-xs font-semibold rounded-xl bg-neutral-800 hover:bg-neutral-700 text-neutral-200 transition"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
