import React, { useState, useEffect } from 'react';
import { db } from '@/core/database';
import { useLiveQuery } from 'dexie-react-hooks';
import { 
  AlertTriangle, 
  Search, 
  CheckCircle, 
  XCircle,
  Smartphone,
  User,
  Clock,
  ArrowRight,
  Store,
  Receipt,
  AlertOctagon,
  ShieldCheck,
  RefreshCw,
  BellRing
} from 'lucide-react';
import { format } from 'date-fns';
import { AuditEngine } from '@/core/audit-engine';
import { useAuthStore } from '@/core/auth-store';
import { useToastStore } from '@/core/toast-store';
import { ShiftApprovalWorkflow } from './ShiftApprovalWorkflow';

export default function ConflictCenter() {
  const { currentUser } = useAuthStore();
  const { addToast } = useToastStore();
  const [activeSubTab, setActiveSubTab] = useState<'approvals' | 'sync_conflicts'>('approvals');
  const [search, setSearch] = useState('');
  const [highlightShiftId, setHighlightShiftId] = useState<string | undefined>();
  
  // Listen for browser notification clicks / quick navigate events
  useEffect(() => {
    const handleQuickNav = (e: any) => {
      if (e.detail?.subTab === 'approvals' || e.detail?.shiftId) {
        setActiveSubTab('approvals');
        if (e.detail?.shiftId) {
          setHighlightShiftId(e.detail.shiftId);
        }
      }
    };

    window.addEventListener('quick_navigate_approval', handleQuickNav);
    return () => {
      window.removeEventListener('quick_navigate_approval', handleQuickNav);
    };
  }, []);

  const [statusFilter, setStatusFilter] = useState<'PENDING' | 'ALL'>('PENDING');

  const conflicts = useLiveQuery(
    async () => {
      try {
        const all = await db.conflicts
          .filter(c => c.type !== 'SHIFT_DISCREPANCY')
          .toArray();
        const sorted = all.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
        return statusFilter === 'PENDING' ? sorted.filter(c => c.status === 'PENDING') : sorted;
      } catch (err) {
        console.warn('Conflicts query warning:', err);
        return [];
      }
    },
    [statusFilter],
    []
  );

  const pendingConflictsCount = useLiveQuery(
    async () => {
      try {
        return await db.conflicts
          .where('status')
          .equals('PENDING')
          .filter(c => c.type !== 'SHIFT_DISCREPANCY')
          .count();
      } catch {
        return 0;
      }
    },
    [],
    0
  );

  const pendingDiscrepanciesCount = useLiveQuery(
    async () => {
      try {
        const shifts = await db.shifts
          .where('status')
          .equals('CLOSED')
          .filter(s => {
            const isResolved = ['APPROVED', 'CHARGED_TO_CASHIER', 'STORE_EXPENSE'].includes(s.discrepancyApprovalStatus || '');
            return Boolean(s.discrepancy && s.discrepancy !== 0 && !isResolved);
          })
          .toArray();
        return shifts.length;
      } catch (err) {
        console.warn('Pending discrepancies count query warning:', err);
        return 0;
      }
    },
    [],
    0
  );

  const resolveConflict = async (conflictId: string, resolution: 'RESOLVE' | 'REJECT') => {
    try {
      if (currentUser?.role !== 'OWNER') {
        addToast('Akses ditolak: Hanya OWNER yang dapat menyelesaikan konflik.', 'error');
        return;
      }
      const { assertOwnerSession } = await import('@/core/utils/security-guard');
      const actor = await assertOwnerSession(
        currentUser.userId,
        'Hanya OWNER terverifikasi yang dapat menyelesaikan konflik.'
      );

      const conflict = await db.conflicts.get(conflictId);
      if (!conflict) {
        addToast('Konflik tidak ditemukan.', 'error');
        return;
      }
      if (conflict.status !== 'PENDING') {
        addToast('Konflik ini sudah pernah diselesaikan.', 'info');
        return;
      }

      const timestamp = new Date().toISOString();
      const deviceId = localStorage.getItem('harapan_jaya_device_id') || 'device-local';
      const nextStatus = resolution === 'RESOLVE' ? 'RESOLVED' : 'REJECTED';

      // Handle transaction void cleanly with stock + finance reversal when rejecting a closed-store offline tx
      if (
        resolution === 'REJECT' &&
        (conflict.type === 'STORE_STATUS_CONFLICT' || conflict.type === 'SYNC_CONFLICT') &&
        conflict.entityType === 'TRANSACTION'
      ) {
        const tx = await db.transactions.get(conflict.entityId);
        if (tx && tx.status !== 'VOIDED' && tx.status !== 'CANCELLED') {
          const { TransactionEngine } = await import('@/core/transaction-engine');
          await TransactionEngine.processReturnOrVoid({
            transactionId: tx.transactionId,
            userId: actor.userId,
            role: actor.role,
            actionType: 'VOID',
            reason: `Ditolak Owner (${conflict.type}): ${conflict.details?.message || 'Konflik sinkronisasi/toko tutup'}`,
          });
        }
      }

      // Handle SYNC_CONFLICT / STOCK_CONFLICT where serverDoc is rejected (force-push local copy)
      if (
        resolution === 'RESOLVE' &&
        (conflict.type === 'SYNC_CONFLICT' || conflict.type === 'STOCK_CONFLICT') &&
        conflict.entityType &&
        conflict.entityId
      ) {
        await db.syncQueue.add({
          entityType: conflict.entityType,
          entityId: conflict.entityId,
          action: 'UPDATE',
          payload: { resolvedFromConflict: conflictId, updatedAt: timestamp },
          status: 'PENDING',
          retryCount: 0,
          createdAt: timestamp,
        });
      }

      await db.transaction('rw', [db.conflicts, db.auditLogs, db.syncQueue], async () => {
        await db.conflicts.update(conflictId, {
          status: nextStatus,
          resolvedAt: timestamp,
          resolvedBy: actor.name,
        });

        await db.syncQueue.add({
          entityType: 'conflicts',
          entityId: conflictId,
          action: 'UPDATE',
          payload: { status: nextStatus, resolvedAt: timestamp, resolvedBy: actor.name },
          status: 'PENDING',
          retryCount: 0,
          createdAt: timestamp,
        });
      });

      await AuditEngine.log({
        userId: actor.userId,
        role: actor.role,
        deviceId,
        action: `CONFLICT_${resolution}`,
        module: 'CONFLICT',
        referenceId: conflictId,
        before: { status: conflict.status, type: conflict.type },
        after: { status: nextStatus, resolvedAt: timestamp, resolvedBy: actor.name, conflictType: conflict.type },
      });

      addToast(
        resolution === 'RESOLVE'
          ? 'Konflik berhasil diterima & diselesaikan!'
          : 'Konflik berhasil ditolak & dibatalkan!',
        resolution === 'RESOLVE' ? 'success' : 'info'
      );
    } catch (err: any) {
      addToast(err?.message || 'Gagal menyelesaikan konflik.', 'error');
    }
  };

  const filteredConflicts = conflicts?.filter(c => {
    if (!search.trim()) return true;
    const q = search.toLowerCase();
    return (
      c.conflictId.toLowerCase().includes(q) ||
      c.type.toLowerCase().includes(q) ||
      c.entityId.toLowerCase().includes(q) ||
      (c.details?.receiptNumber && c.details.receiptNumber.toLowerCase().includes(q))
    );
  });

  return (
    <div className="space-y-8 pb-16">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h2 className="text-2xl font-black text-slate-900 uppercase tracking-tight">Persetujuan Shift & Rekonsiliasi Kasir</h2>
          <p className="text-slate-500 text-sm font-medium">Verifikasi dan setujui laporan selisih kas fisik closing shift dari kasir toko.</p>
        </div>

        {activeSubTab === 'sync_conflicts' && (
          <div className="flex items-center gap-2 w-full sm:w-auto">
            <div className="flex bg-slate-100 p-1 rounded-xl text-[10px] font-black uppercase">
              <button
                type="button"
                onClick={() => setStatusFilter('PENDING')}
                className={`px-3 py-1.5 rounded-lg cursor-pointer ${statusFilter === 'PENDING' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500'}`}
              >
                Pending
              </button>
              <button
                type="button"
                onClick={() => setStatusFilter('ALL')}
                className={`px-3 py-1.5 rounded-lg cursor-pointer ${statusFilter === 'ALL' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500'}`}
              >
                Riwayat
              </button>
            </div>
            <div className="relative flex-1 sm:w-64">
              <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" size={16} />
              <input
                type="text"
                placeholder="Cari ID, Tipe, atau Struk..."
                value={search ?? ''}
                onChange={(e) => setSearch(e.target.value)}
                className="w-full pl-10 pr-4 py-2 bg-white border border-slate-200 rounded-xl text-xs font-semibold outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
          </div>
        )}
      </div>

      {/* Main Sub-Tabs */}
      <div className="flex bg-slate-100 p-1.5 rounded-2xl gap-2 w-full sm:w-max flex-wrap">
        <button
          type="button"
          onClick={() => setActiveSubTab('approvals')}
          className={`flex items-center gap-2 px-5 py-2.5 rounded-xl font-black text-xs uppercase tracking-wider transition-all cursor-pointer ${
            activeSubTab === 'approvals'
              ? 'bg-white text-blue-600 shadow-sm'
              : 'text-slate-500 hover:text-slate-800'
          }`}
        >
          <ShieldCheck size={16} />
          <span>Persetujuan Selisih Shift Kasir</span>
          {pendingDiscrepanciesCount !== undefined && pendingDiscrepanciesCount > 0 && (
            <span className="px-2 py-0.5 rounded-full text-[10px] font-black bg-amber-500 text-white animate-pulse">
              {pendingDiscrepanciesCount}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => setActiveSubTab('sync_conflicts')}
          className={`flex items-center gap-2 px-5 py-2.5 rounded-xl font-black text-xs uppercase tracking-wider transition-all cursor-pointer ${
            activeSubTab === 'sync_conflicts'
              ? 'bg-white text-slate-900 shadow-sm'
              : 'text-slate-500 hover:text-slate-800'
          }`}
        >
          <RefreshCw size={15} />
          <span>Arsip Konflik Offline</span>
          {(pendingConflictsCount || 0) > 0 && (
            <span className="px-2 py-0.5 rounded-full text-[10px] font-black bg-rose-500 text-white">
              {pendingConflictsCount}
            </span>
          )}
        </button>
      </div>

      {activeSubTab === 'approvals' ? (
        <ShiftApprovalWorkflow highlightShiftId={highlightShiftId} />
      ) : (
        <>
          <div className="bg-amber-50 border-2 border-amber-200 rounded-3xl p-6 flex gap-4 items-start shadow-xs">
            <div className="p-3 bg-amber-500 text-white rounded-2xl shadow-lg shadow-amber-200 shrink-0">
              <AlertTriangle size={24} />
            </div>
            <div>
              <h3 className="font-bold text-amber-900 uppercase tracking-tight">Peringatan Integritas Bisnis</h3>
              <p className="text-sm text-amber-800 leading-relaxed font-medium mt-1">
                Sistem mendeteksi <strong>{pendingConflictsCount || 0} konflik pending</strong>. Toko Sembako Rido tidak menggunakan 
                <em> "Last Write Wins"</em> secara membabi-buta — setiap bentrokan versi data atau transaksi offline saat toko TUTUP 
                dipertahankan agar Owner dapat memilih resolusi paling akurat.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4">
            {filteredConflicts?.length === 0 ? (
              <div className="py-20 bg-white rounded-3xl border border-slate-200 text-center text-slate-300">
                <CheckCircle size={48} className="mx-auto mb-4 opacity-20 text-emerald-500" />
                <p className="text-sm font-bold uppercase tracking-widest text-slate-400">Tidak ada konflik pending</p>
                <p className="text-xs text-slate-400 mt-1">Semua data sinkron dan tidak ada tabrakan operasional.</p>
              </div>
            ) : (
              filteredConflicts?.map((conflict) => {
            const isStoreConflict = conflict.type === 'STORE_STATUS_CONFLICT';
            const isResolved = conflict.status !== 'PENDING';

            return (
              <div 
                key={conflict.conflictId} 
                className={`bg-white rounded-3xl border p-6 shadow-sm hover:shadow-md transition-all flex flex-col md:flex-row gap-6 ${
                  isStoreConflict ? 'border-rose-200 bg-rose-50/20' : 'border-slate-200'
                }`}
              >
                <div className="flex-1 space-y-4">
                  <div className="flex flex-wrap items-center gap-3">
                    <span className={`text-[10px] font-black px-2.5 py-1 rounded uppercase tracking-wider flex items-center gap-1.5 ${
                      isStoreConflict ? 'bg-rose-600 text-white shadow-xs' : 'bg-amber-100 text-amber-800'
                    }`}>
                      {isStoreConflict ? <AlertOctagon size={12} /> : <AlertTriangle size={12} />}
                      {conflict.type.replace(/_/g, ' ')}
                    </span>
                    <span className="text-xs font-bold text-slate-400">ID: {conflict.conflictId.slice(-8).toUpperCase()}</span>
                  </div>
                  
                  <div>
                    <h4 className="font-bold text-slate-900 uppercase tracking-tight text-base">
                      {isStoreConflict 
                        ? `Transaksi Offline Saat Toko TUTUP: ${conflict.details?.receiptNumber || conflict.entityId}`
                        : `Tabrakan Data pada ${conflict.entityType} (${conflict.entityId})`}
                    </h4>
                    {isStoreConflict && conflict.details?.message && (
                      <p className="text-xs font-medium text-rose-700 mt-1">
                        {conflict.details.message}
                      </p>
                    )}
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 py-2">
                    <div className="space-y-1">
                      <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Perangkat</p>
                      <div className="flex items-center gap-1.5 text-xs font-bold text-slate-700">
                        <Smartphone size={14} className="text-slate-400" />
                        {conflict.deviceId}
                      </div>
                    </div>
                    <div className="space-y-1">
                      <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest">User Kasir</p>
                      <div className="flex items-center gap-1.5 text-xs font-bold text-slate-700">
                        <User size={14} className="text-slate-400" />
                        {conflict.userId}
                      </div>
                    </div>
                    <div className="space-y-1">
                      <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Waktu Transaksi</p>
                      <div className="flex items-center gap-1.5 text-xs font-bold text-slate-700">
                        <Clock size={14} className="text-slate-400" />
                        {format(new Date(conflict.timestamp), 'dd/MM HH:mm')}
                      </div>
                    </div>
                    {isStoreConflict && conflict.details?.total && (
                      <div className="space-y-1">
                        <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Nominal Struk</p>
                        <p className="text-xs font-black text-rose-600 tabular-nums">
                          Rp {Number(conflict.details.total).toLocaleString()}
                        </p>
                      </div>
                    )}
                  </div>

                  <div className="p-4 bg-slate-50 rounded-2xl border border-slate-100">
                    <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-2">Detail Payload Event:</p>
                    <pre className="text-[10px] font-mono text-slate-600 overflow-x-auto max-h-36">
                      {JSON.stringify(conflict.details, null, 2)}
                    </pre>
                  </div>
                </div>

                <div className="md:w-52 flex flex-col gap-2.5 justify-center shrink-0">
                  {isResolved ? (
                    <div className={`p-3 rounded-xl border text-center space-y-1 ${
                      conflict.status === 'RESOLVED'
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                        : 'bg-rose-50 border-rose-200 text-rose-700'
                    }`}>
                      <p className="text-[10px] font-black uppercase tracking-widest">{conflict.status}</p>
                      {conflict.resolvedBy && (
                        <p className="text-[11px] font-bold">Oleh: {conflict.resolvedBy}</p>
                      )}
                      {conflict.resolvedAt && (
                        <p className="text-[10px] opacity-80">{format(new Date(conflict.resolvedAt), 'dd/MM HH:mm')}</p>
                      )}
                    </div>
                  ) : (
                    <>
                      <button 
                        onClick={() => resolveConflict(conflict.conflictId, 'RESOLVE')}
                        className="w-full py-3 bg-emerald-600 text-white rounded-xl font-black text-[10px] uppercase tracking-widest hover:bg-emerald-500 shadow-md shadow-emerald-200 transition-all flex items-center justify-center gap-2 cursor-pointer"
                      >
                        <CheckCircle size={15} />
                        <span>Terima / Simpan</span>
                      </button>
                      <button 
                        onClick={() => resolveConflict(conflict.conflictId, 'REJECT')}
                        className="w-full py-3 bg-white text-rose-600 border border-rose-200 rounded-xl font-black text-[10px] uppercase tracking-widest hover:bg-rose-50 transition-all flex items-center justify-center gap-2 cursor-pointer"
                      >
                        <XCircle size={15} />
                        <span>Tolak & Batalkan</span>
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
    </>
    )}
  </div>
);
}
