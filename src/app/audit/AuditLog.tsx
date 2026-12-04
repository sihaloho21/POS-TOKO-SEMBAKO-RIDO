import React, { useState, useMemo } from 'react';
import { db } from '@/core/database';
import { useLiveQuery } from 'dexie-react-hooks';
import type { AuditLog as AuditLogType } from '@/core/types';
import {
  Search,
  User,
  Smartphone,
  Clock,
  Eye,
  RotateCcw,
  AlertTriangle,
  X,
  ChevronLeft,
  ChevronRight,
  ShieldCheck,
  Download,
  Lock,
} from 'lucide-react';
import { format } from 'date-fns';
import { DataResetService } from '@/core/services/data-reset-service';
import { BackupService } from '@/core/services/backup-service';
import { useAuthStore } from '@/core/auth-store';
import { useDeviceId } from '@/core/device-store';
import { useToastStore } from '@/core/toast-store';

const PAGE_SIZE = 50;

export default function AuditLog() {
  const { currentUser, verifyRolePin } = useAuthStore();
  const deviceId = useDeviceId();
  const { addToast } = useToastStore();
  const isOwner = currentUser?.role === 'OWNER';

  const [isResetModalOpen, setIsResetModalOpen] = useState(false);
  const [resetConfirmText, setResetConfirmText] = useState('');
  const [ownerPin, setOwnerPin] = useState('');
  const [backupConfirmed, setBackupConfirmed] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [selectedLog, setSelectedLog] = useState<AuditLogType | null>(null);

  const allLogs = useLiveQuery(
    () => db.auditLogs.orderBy('timestamp').reverse().toArray(),
    [],
    []
  );

  const filteredLogs = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return allLogs || [];
    return (allLogs || []).filter(
      (log) =>
        (log.module || '').toLowerCase().includes(q) ||
        (log.action || '').toLowerCase().includes(q) ||
        (log.userId || '').toLowerCase().includes(q) ||
        (log.referenceId || '').toLowerCase().includes(q) ||
        (log.reason || '').toLowerCase().includes(q)
    );
  }, [allLogs, search]);

  const totalPages = Math.max(1, Math.ceil(filteredLogs.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const paginatedLogs = filteredLogs.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const handleDownloadBackupBeforeReset = async () => {
    try {
      await BackupService.createBackup();
      setBackupConfirmed(true);
      addToast('Backup ZIP berhasil diunduh. Anda dapat melanjutkan konfirmasi.', 'success');
    } catch (err: any) {
      addToast(err?.message || 'Gagal membuat backup sebelum reset.', 'error');
    }
  };

  const handleReset = async () => {
    if (!currentUser || !isOwner) return;
    if (!backupConfirmed) {
      addToast('Wajib unduh backup terlebih dahulu sebelum reset audit log.', 'warning');
      return;
    }
    if (resetConfirmText.trim().toUpperCase() !== 'RESET') {
      addToast('Ketik kata "RESET" untuk mengonfirmasi.', 'warning');
      return;
    }
    if (!ownerPin.trim()) {
      addToast('Masukkan PIN Owner untuk otorisasi.', 'warning');
      return;
    }

    setIsSubmitting(true);
    try {
      await verifyRolePin(['OWNER'], ownerPin, 'reset_audit_logs');
      const res = await DataResetService.resetAuditLogs(currentUser.userId, currentUser.role, deviceId);
      if (res.success) {
        addToast(res.message, 'success');
        setIsResetModalOpen(false);
        setResetConfirmText('');
        setOwnerPin('');
        setBackupConfirmed(false);
      }
    } catch (err) {
      addToast(err instanceof Error ? err.message : 'Gagal reset audit log', 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex justify-between items-center">
        <div>
          <h2 className="text-2xl font-black text-slate-900 uppercase tracking-tight">Audit Log</h2>
          <p className="text-slate-500 text-sm font-medium">
            Histori aktivitas sistem berantai hash (tamper-evident) untuk transparansi operasional.
          </p>
        </div>
        {isOwner && (
          <button
            onClick={() => {
              setResetConfirmText('');
              setOwnerPin('');
              setBackupConfirmed(false);
              setIsResetModalOpen(true);
            }}
            className="flex items-center gap-2 px-4 py-2 bg-red-50 text-red-700 border border-red-200 rounded-xl text-xs font-black uppercase tracking-wider hover:bg-red-100 transition-all cursor-pointer"
          >
            <RotateCcw size={16} />
            Reset Audit Log
          </button>
        )}
      </div>

      {/* Reset Modal with Mandatory Backup + RESET + Owner PIN */}
      {isResetModalOpen && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm">
          <div className="bg-white rounded-3xl shadow-2xl w-full max-w-md overflow-hidden border border-slate-100">
            <div className="p-6 space-y-4">
              <div className="text-center">
                <div className="w-14 h-14 bg-red-50 text-red-600 rounded-full flex items-center justify-center mx-auto mb-3">
                  <AlertTriangle size={28} />
                </div>
                <h3 className="text-lg font-black text-slate-900 uppercase tracking-tight">
                  Hapus Semua Log Audit?
                </h3>
                <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                  Untuk mencegah hilangnya bukti operasional, Anda wajib mengunduh backup terlebih
                  dahulu, mengetik <strong>RESET</strong>, dan memasukkan PIN Owner.
                </p>
              </div>

              <button
                type="button"
                onClick={handleDownloadBackupBeforeReset}
                className={`w-full py-2.5 px-4 rounded-xl text-xs font-black uppercase tracking-wider flex items-center justify-center gap-2 border transition-all cursor-pointer ${
                  backupConfirmed
                    ? 'bg-emerald-50 border-emerald-300 text-emerald-700'
                    : 'bg-blue-50 border-blue-200 text-blue-700 hover:bg-blue-100'
                }`}
              >
                <Download size={15} />
                <span>
                  {backupConfirmed ? '✓ Backup Terunduh' : '1. Unduh Backup Wajib (.zip)'}
                </span>
              </button>

              <div className="space-y-2">
                <label className="text-[10px] font-black text-slate-500 uppercase tracking-widest block">
                  2. Ketik RESET untuk konfirmasi
                </label>
                <input
                  type="text"
                  value={resetConfirmText}
                  onChange={(e) => setResetConfirmText(e.target.value)}
                  placeholder="Ketik RESET"
                  className="w-full px-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl font-black text-sm uppercase tracking-widest outline-none focus:ring-2 focus:ring-red-500"
                />
              </div>

              <div className="space-y-2">
                <label className="text-[10px] font-black text-slate-500 uppercase tracking-widest flex items-center gap-1">
                  <Lock size={11} /> 3. PIN Owner
                </label>
                <input
                  type="password"
                  inputMode="numeric"
                  value={ownerPin}
                  onChange={(e) => setOwnerPin(e.target.value)}
                  placeholder="Masukkan PIN Owner"
                  className="w-full px-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl font-bold text-sm tracking-widest outline-none focus:ring-2 focus:ring-red-500"
                />
              </div>

              <div className="grid grid-cols-2 gap-3 pt-2">
                <button
                  onClick={() => setIsResetModalOpen(false)}
                  disabled={isSubmitting}
                  className="px-4 py-3 bg-slate-100 text-slate-600 rounded-2xl font-bold text-sm hover:bg-slate-200 transition-all uppercase tracking-wider disabled:opacity-50"
                >
                  Batal
                </button>
                <button
                  onClick={handleReset}
                  disabled={
                    isSubmitting ||
                    !backupConfirmed ||
                    resetConfirmText.trim().toUpperCase() !== 'RESET' ||
                    !ownerPin.trim()
                  }
                  className="px-4 py-3 bg-red-600 text-white rounded-2xl font-bold text-sm hover:bg-red-700 shadow-lg shadow-red-200 transition-all uppercase tracking-wider disabled:opacity-50 flex items-center justify-center gap-2"
                >
                  {isSubmitting ? 'Memproses...' : 'Ya, Hapus Semua'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Detail Modal */}
      {selectedLog && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm">
          <div className="bg-white rounded-3xl shadow-2xl w-full max-w-2xl max-h-[85vh] flex flex-col overflow-hidden border border-slate-200">
            <div className="px-6 py-4 bg-slate-900 text-white flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ShieldCheck size={18} className="text-emerald-400" />
                <div>
                  <h3 className="text-sm font-black uppercase tracking-wider">Detail Log Audit</h3>
                  <p className="text-[10px] font-mono text-slate-400">{selectedLog.auditId}</p>
                </div>
              </div>
              <button
                onClick={() => setSelectedLog(null)}
                className="p-1.5 hover:bg-white/10 rounded-lg text-slate-300 hover:text-white cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>
            <div className="p-6 overflow-y-auto space-y-4 text-xs">
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 bg-slate-50 p-4 rounded-2xl border border-slate-200">
                <div>
                  <p className="text-[10px] font-black text-slate-400 uppercase">Waktu</p>
                  <p className="font-bold text-slate-800">
                    {format(new Date(selectedLog.timestamp), 'dd/MM/yyyy HH:mm:ss')}
                  </p>
                </div>
                <div>
                  <p className="text-[10px] font-black text-slate-400 uppercase">Aktor</p>
                  <p className="font-bold text-slate-800">
                    {selectedLog.userId} ({selectedLog.role})
                  </p>
                </div>
                <div>
                  <p className="text-[10px] font-black text-slate-400 uppercase">Modul / Aksi</p>
                  <p className="font-bold text-blue-700">
                    {selectedLog.module} • {selectedLog.action}
                  </p>
                </div>
                <div>
                  <p className="text-[10px] font-black text-slate-400 uppercase">Reference ID</p>
                  <p className="font-mono font-bold text-slate-700 break-all">
                    {selectedLog.referenceId || '-'}
                  </p>
                </div>
                <div>
                  <p className="text-[10px] font-black text-slate-400 uppercase">Device</p>
                  <p className="font-mono text-slate-700">{selectedLog.deviceId}</p>
                </div>
                <div>
                  <p className="text-[10px] font-black text-slate-400 uppercase">Hash Integritas</p>
                  <p className="font-mono text-[10px] text-emerald-700 truncate" title={selectedLog.hash}>
                    {selectedLog.hash ? `${selectedLog.hash.slice(0, 16)}...` : 'Legacy'}
                  </p>
                </div>
              </div>

              {selectedLog.reason && (
                <div className="p-3.5 bg-amber-50 border border-amber-200 rounded-xl">
                  <p className="text-[10px] font-black text-amber-700 uppercase mb-1">Alasan / Catatan</p>
                  <p className="font-medium text-amber-950">{selectedLog.reason}</p>
                </div>
              )}

              {selectedLog.before !== undefined && (
                <div>
                  <p className="text-[10px] font-black text-slate-400 uppercase mb-1">Kondisi Sebelum (Before)</p>
                  <pre className="p-3.5 bg-slate-950 text-rose-300 font-mono text-[11px] rounded-xl overflow-x-auto max-h-48">
                    {JSON.stringify(selectedLog.before, null, 2)}
                  </pre>
                </div>
              )}

              {selectedLog.after !== undefined && (
                <div>
                  <p className="text-[10px] font-black text-slate-400 uppercase mb-1">Kondisi Sesudah (After)</p>
                  <pre className="p-3.5 bg-slate-950 text-emerald-300 font-mono text-[11px] rounded-xl overflow-x-auto max-h-48">
                    {JSON.stringify(selectedLog.after, null, 2)}
                  </pre>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      <div className="bg-white rounded-3xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="p-4 border-b border-slate-100 bg-slate-50/50 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="relative max-w-md w-full">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" size={18} />
            <input
              type="text"
              placeholder="Cari user, modul, aksi, atau ID referensi..."
              className="w-full pl-10 pr-4 py-2.5 bg-white border border-slate-200 rounded-xl focus:ring-2 focus:ring-blue-500 outline-none text-sm font-bold shadow-sm"
              value={search ?? ''}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
            />
          </div>
          <span className="text-xs font-bold text-slate-500">
            Total: {filteredLogs.length} catatan
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-slate-50/50 text-slate-400 text-[10px] uppercase tracking-widest font-black">
                <th className="px-6 py-4">Timestamp</th>
                <th className="px-6 py-4">User</th>
                <th className="px-6 py-4">Modul</th>
                <th className="px-6 py-4">Aksi</th>
                <th className="px-6 py-4">Device</th>
                <th className="px-6 py-4 text-right">Detail</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {paginatedLogs.length === 0 ? (
                <tr>
                  <td
                    colSpan={6}
                    className="px-6 py-20 text-center text-slate-300 font-bold uppercase tracking-widest opacity-50"
                  >
                    Belum ada data audit
                  </td>
                </tr>
              ) : (
                paginatedLogs.map((log) => (
                  <tr key={log.auditId} className="hover:bg-slate-50/50 transition-colors">
                    <td className="px-6 py-4 whitespace-nowrap">
                      <div className="flex items-center gap-2 text-slate-500">
                        <Clock size={14} />
                        <span className="text-xs font-bold tabular-nums">
                          {format(new Date(log.timestamp), 'dd/MM HH:mm:ss')}
                        </span>
                      </div>
                    </td>
                    <td className="px-6 py-4">
                      <div className="flex items-center gap-2">
                        <User size={14} className="text-blue-500" />
                        <span className="text-xs font-bold text-slate-900">{log.userId}</span>
                        <span className="text-[10px] font-black px-1.5 py-0.5 bg-slate-100 text-slate-500 rounded uppercase">
                          {log.role}
                        </span>
                      </div>
                    </td>
                    <td className="px-6 py-4">
                      <span className="text-[10px] font-black px-2 py-1 bg-blue-50 text-blue-600 rounded-md uppercase tracking-widest">
                        {log.module}
                      </span>
                    </td>
                    <td className="px-6 py-4">
                      <span className="text-xs font-bold text-slate-700">
                        {log.action.replace(/_/g, ' ')}
                      </span>
                    </td>
                    <td className="px-6 py-4">
                      <div className="flex items-center gap-2 text-slate-400">
                        <Smartphone size={14} />
                        <span className="text-[10px] font-bold">{log.deviceId}</span>
                      </div>
                    </td>
                    <td className="px-6 py-4 text-right">
                      <button
                        type="button"
                        onClick={() => setSelectedLog(log)}
                        className="p-2 text-slate-400 hover:text-blue-600 transition-colors cursor-pointer"
                        title="Lihat detail before/after/reason"
                      >
                        <Eye size={18} />
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {totalPages > 1 && (
          <div className="px-6 py-4 bg-slate-50/70 border-t border-slate-100 flex items-center justify-between text-xs font-bold text-slate-600">
            <span>
              Halaman {safePage} dari {totalPages}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={safePage <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="px-3 py-1.5 bg-white border border-slate-200 rounded-lg hover:bg-slate-100 disabled:opacity-40 flex items-center gap-1 cursor-pointer"
              >
                <ChevronLeft size={14} /> Sebelumnya
              </button>
              <button
                type="button"
                disabled={safePage >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="px-3 py-1.5 bg-white border border-slate-200 rounded-lg hover:bg-slate-100 disabled:opacity-40 flex items-center gap-1 cursor-pointer"
              >
                Berikutnya <ChevronRight size={14} />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
