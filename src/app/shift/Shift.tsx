import React, { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/core/database';
import { ShiftService } from '@/core/services/shift-service';
import { StoreStatusService } from '@/core/services/store-status-service';
import { useAuthStore } from '@/core/auth-store';
import { useToastStore } from '@/core/toast-store';
import { useDeviceId } from '@/core/device-store';
import ClockOutModal from '@/app/shift/ClockOutModal';
import { 
  Clock, 
  Unlock, 
  Lock, 
  Banknote, 
  History, 
  ArrowRight,
  CheckCircle, 
  AlertTriangle, 
  CalendarClock,
  Store,
  Smartphone,
  Receipt,
  TrendingUp,
  FileText,
  Wallet
} from 'lucide-react';
import { format } from 'date-fns';

export default function Shift({ onNavigate }: { onNavigate?: (tab: string) => void } = {}) {
  const { currentUser } = useAuthStore();
  const { addToast } = useToastStore();
  const deviceId = useDeviceId();
  
  const storeConfig = useLiveQuery(() => StoreStatusService.getStoreStatus(), []);
  const currentShift = useLiveQuery(
    () => ShiftService.getCurrentShift(deviceId, currentUser?.userId),
    [deviceId, currentUser?.userId]
  );
  
  // Resolve cashier name if different from current user
  const shiftCashier = useLiveQuery(async () => {
    if (!currentShift) return null;
    if (currentShift.userId === currentUser?.userId) return currentUser;
    return db.users.get(currentShift.userId);
  }, [currentShift, currentUser]);

  const activeShifts = useLiveQuery(() => ShiftService.getActiveShifts(), []);
  const otherDeviceShift = activeShifts?.find(s => s.userId === currentUser?.userId && s.deviceId !== deviceId);

  const users = useLiveQuery(() => db.users.toArray(), [], []);
  const userMap = React.useMemo(
    () => Object.fromEntries((users || []).map(u => [u.userId, u.name])),
    [users]
  );

  const shiftHistory = useLiveQuery(async () => {
    try {
      const all = await db.shifts.toArray();
      return all.sort((a, b) => (b.startTime || '').localeCompare(a.startTime || '')).slice(0, 10);
    } catch {
      return [];
    }
  }, []);

  const liveMetrics = useLiveQuery(async () => {
    if (!currentShift) return null;
    const txs = await db.transactions
      .where('shiftId')
      .equals(currentShift.shiftId)
      .filter(tx => tx.status === 'COMPLETED')
      .toArray();

    const breakdown: Record<string, number> = {
      WARUNG: 0,
      IKAN: 0,
      BUAH: 0,
      UANG_DIGITAL: 0
    };

    for (const tx of txs) {
      const storage = tx.moneyStorageId || 'WARUNG';
      if (tx.type === 'RETURN') {
        breakdown[storage] = (breakdown[storage] || 0) - (tx.total || 0);
      } else {
        breakdown[storage] = (breakdown[storage] || 0) + (tx.total || 0);
      }
    }
    return { storageBreakdown: breakdown };
  }, [currentShift]);

  const [startingCashBills, setStartingCashBills] = useState('50000');
  const [startingCashCoins, setStartingCashCoins] = useState('0');
  const [openShiftNotes, setOpenShiftNotes] = useState('');
  const [isClockOutModalOpen, setIsClockOutModalOpen] = useState(false);
  const [isLoading, setIsLoading] = useState(false);

  const handleOpenShift = async () => {
    if (!currentUser) return;
    const bills = Number(startingCashBills) || 0;
    const coins = Number(startingCashCoins) || 0;
    if (!Number.isFinite(bills) || bills < 0 || !Number.isFinite(coins) || coins < 0) {
      addToast('Modal uang lembaran dan koin tidak boleh bernilai negatif.', 'error');
      return;
    }

    setIsLoading(true);
    try {
      const totalStartingCash = bills + coins;
      await ShiftService.openShift({
        userId: currentUser.userId,
        deviceId,
        startingCash: totalStartingCash,
        startingCashBills: bills,
        startingCashCoins: coins,
        notes: openShiftNotes.trim()
      });
      if (openShiftNotes.trim()) {
        addToast('Catatan pembukaan shift berhasil disimpan.', 'success');
      }
      addToast('Shift berhasil dibuka!', 'success');
      setOpenShiftNotes('');
    } catch (error: any) {
      addToast(error.message || 'Gagal membuka shift.', 'error');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="space-y-8 pb-20">
      {/* Top Header & Store Status */}
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <div className="flex items-center gap-3">
            <h2 className="text-2xl font-black text-slate-900 uppercase tracking-tight">Manajemen Shift Kasir</h2>
            <span className={`flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-black uppercase tracking-wider ${
              storeConfig?.status === 'BUKA' ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800 animate-pulse'
            }`}>
              <Store size={14} />
              <span>TOKO {storeConfig?.status || 'BUKA'}</span>
            </span>
          </div>
          <p className="text-slate-500 text-sm font-medium mt-1">
            Buka sesi kasir (Clock In) dan tutup sesi dengan rekonsiliasi kas laci (Clock Out).
          </p>
        </div>

        {onNavigate && (
          <button
            onClick={() => onNavigate('shift-history')}
            className="flex items-center gap-2 px-4 py-2.5 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 text-indigo-700 rounded-2xl font-black text-xs uppercase tracking-wider transition-all shadow-xs"
          >
            <CalendarClock size={16} />
            <span>Menu Shift History</span>
            <ArrowRight size={14} />
          </button>
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
        {/* Active Shift Card */}
        <div className="bg-white p-8 rounded-3xl border border-slate-200 shadow-sm relative overflow-hidden">
          <div className="flex items-center justify-between mb-8">
            <div className="flex items-center gap-4">
              <div className={`w-12 h-12 rounded-2xl flex items-center justify-center shadow-lg ${
                currentShift ? 'bg-emerald-600 text-white shadow-emerald-200' : 'bg-slate-100 text-slate-400'
              }`}>
                {currentShift ? <Unlock size={24} /> : <Lock size={24} />}
              </div>
              <div>
                <h3 className="font-black text-slate-900 uppercase tracking-tight">Status Sesi Kasir</h3>
                <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest flex items-center gap-2">
                  <span>{currentShift ? `AKTIF SEJAK ${format(new Date(currentShift.startTime), 'HH:mm')}` : 'Sesi Tertutup (Closed)'}</span>
                  <span>•</span>
                  <span className="flex items-center gap-1"><Smartphone size={10} /> {deviceId}</span>
                </p>
              </div>
            </div>

            {currentShift && (
              <span className="px-3 py-1 bg-emerald-50 text-emerald-700 border border-emerald-200 rounded-full text-[10px] font-black uppercase tracking-wider">
                ID: {currentShift.shiftId.slice(-6).toUpperCase()}
              </span>
            )}
          </div>

          {!currentShift ? (
            <div className="space-y-6">
              {otherDeviceShift && (
                <div className="p-4 bg-amber-50 border-2 border-amber-200 rounded-2xl flex items-start gap-3 text-amber-800">
                  <AlertTriangle size={20} className="shrink-0 mt-0.5" />
                  <div className="text-xs">
                    <p className="font-black uppercase">Shift Aktif Terdeteksi di Perangkat Lain</p>
                    <p className="font-medium mt-1">
                      Anda memiliki sesi shift di perangkat <strong>{otherDeviceShift.deviceId}</strong>. 
                      Satu shift dapat digunakan di beberapa terminal atau Anda dapat melanjutkan sesi kasir di terminal ini.
                    </p>
                  </div>
                </div>
              )}

              <div className="p-6 bg-slate-50 rounded-2xl border border-slate-100">
                <div className="grid grid-cols-2 gap-4 mb-4">
                  <div>
                    <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest block mb-2">
                      Modal UANG LEMBARAN
                    </label>
                    <div className="relative">
                      <div className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 font-bold text-xs">Rp</div>
                      <input 
                        type="number"
                        min="0"
                        className="w-full pl-9 pr-3 py-3 bg-white border border-slate-200 rounded-xl focus:ring-2 focus:ring-emerald-500 outline-none font-black text-lg tabular-nums"
                        value={startingCashBills ?? ''}
                        onChange={(e) => setStartingCashBills(e.target.value)}
                      />
                    </div>
                  </div>
                  <div>
                    <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest block mb-2">
                      Modal UANG KOIN
                    </label>
                    <div className="relative">
                      <div className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 font-bold text-xs">Rp</div>
                      <input 
                        type="number"
                        min="0"
                        className="w-full pl-9 pr-3 py-3 bg-white border border-slate-200 rounded-xl focus:ring-2 focus:ring-emerald-500 outline-none font-black text-lg tabular-nums"
                        value={startingCashCoins ?? ''}
                        onChange={(e) => setStartingCashCoins(e.target.value)}
                      />
                    </div>
                  </div>
                </div>

                <div className="p-4 bg-emerald-50 border border-emerald-100 rounded-2xl flex justify-between items-center mb-4">
                  <span className="text-[10px] font-black uppercase tracking-wider text-emerald-700">Total Modal Awal</span>
                  <span className="text-xl font-black text-emerald-900 tabular-nums">
                    Rp {((Number(startingCashBills) || 0) + (Number(startingCashCoins) || 0)).toLocaleString()}
                  </span>
                </div>

                <div>
                  <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest block mb-2">
                    Catatan Pembukaan Shift (Opsional)
                  </label>
                  <input
                    type="text"
                    placeholder="Contoh: Shift pagi kasir 1, uang kembalian lengkap..."
                    className="w-full px-4 py-2.5 bg-white border border-slate-200 rounded-xl focus:ring-2 focus:ring-emerald-500 outline-none text-xs font-medium text-slate-800"
                    value={openShiftNotes}
                    onChange={(e) => setOpenShiftNotes(e.target.value)}
                  />
                </div>
              </div>

              <button 
                onClick={handleOpenShift}
                disabled={isLoading}
                className="w-full py-5 bg-emerald-600 text-white font-black uppercase tracking-widest rounded-2xl hover:bg-emerald-500 shadow-xl shadow-emerald-200 transition-all flex items-center justify-center gap-3 cursor-pointer"
              >
                <Clock size={20} />
                {isLoading ? 'Processing...' : 'Clock In (Mulai Shift Kasir)'}
                <ArrowRight size={20} />
              </button>
            </div>
          ) : (
            <div className="space-y-6">
              <div className="grid grid-cols-2 gap-4">
                <div className="p-4 bg-slate-50 rounded-2xl border border-slate-100">
                  <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1">Modal Awal</p>
                  <p className="text-lg font-black text-slate-900 tabular-nums">
                    Rp {currentShift.startingCash.toLocaleString()}
                  </p>
                  <div className="text-[9px] font-bold text-slate-500 mt-1">
                    L: Rp {(currentShift.startingCashBills || 0).toLocaleString()} • K: Rp {(currentShift.startingCashCoins || 0).toLocaleString()}
                  </div>
                </div>
                <div className="p-4 bg-blue-50 rounded-2xl border border-blue-100">
                  <p className="text-[10px] font-black text-blue-400 uppercase tracking-widest mb-1">Kasir Bertugas</p>
                  <p className="text-lg font-black text-blue-600 uppercase truncate">
                    {shiftCashier?.name || 'Loading...'}
                  </p>
                </div>
              </div>

              {/* Live Storage Summary during Shift */}
              <div className="p-5 bg-slate-900 rounded-2xl border border-slate-800 shadow-lg">
                <div className="flex items-center gap-2 mb-4">
                  <Wallet size={16} className="text-slate-400" />
                  <span className="text-[10px] font-black uppercase tracking-widest text-slate-400">Live Omzet per Storage</span>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <div className="space-y-1">
                    <span className="text-[9px] font-black text-slate-500 uppercase block">Warung</span>
                    <span className="text-sm font-black text-slate-200 tabular-nums">
                      Rp {(liveMetrics?.storageBreakdown?.['WARUNG'] || 0).toLocaleString()} 
                    </span>
                  </div>
                  <div className="space-y-1 sm:border-l border-slate-800 sm:pl-3">
                    <span className="text-[9px] font-black text-slate-500 uppercase block">Ikan</span>
                    <span className="text-sm font-black text-blue-400 tabular-nums">
                      Rp {(liveMetrics?.storageBreakdown?.['IKAN'] || 0).toLocaleString()}
                    </span>
                  </div>
                  <div className="space-y-1 border-t sm:border-t-0 sm:border-l border-slate-800 pt-2 sm:pt-0 sm:pl-3">
                    <span className="text-[9px] font-black text-slate-500 uppercase block">Buah</span>
                    <span className="text-sm font-black text-amber-400 tabular-nums">
                      Rp {(liveMetrics?.storageBreakdown?.['BUAH'] || 0).toLocaleString()}
                    </span>
                  </div>
                  <div className="space-y-1 border-t sm:border-t-0 sm:border-l border-slate-800 pt-2 sm:pt-0 sm:pl-3">
                    <span className="text-[9px] font-black text-slate-500 uppercase block">Digital</span>
                    <span className="text-sm font-black text-emerald-400 tabular-nums">
                      Rp {(liveMetrics?.storageBreakdown?.['UANG_DIGITAL'] || 0).toLocaleString()}
                    </span>
                  </div>
                </div>
                <p className="text-[9px] text-slate-500 mt-4 italic">* Data real-time dari transaksi berjalan terpisah 4 kas (Warung, Ikan, Buah, Digital)</p>
              </div>

              <div className="p-6 bg-gradient-to-br from-rose-50 to-amber-50 rounded-2xl border border-rose-100 space-y-4">
                <div className="flex items-center gap-2 text-rose-800">
                  <Lock size={18} className="text-rose-600" />
                  <span className="text-xs font-black uppercase tracking-wider">Penutupan Sesi & Rekonsiliasi Kas</span>
                </div>
                <p className="text-xs text-slate-600 leading-relaxed font-medium">
                  Saat menutup shift, sistem akan menghitung seluruh transaksi kasir:
                  <strong> Omzet, Cash In, Cash Out, Breakdown Pembayaran, Expected Cash, Actual Cash</strong>, dan <strong>Selisih (Discrepancy)</strong> secara otomatis.
                </p>

                <button 
                  onClick={() => setIsClockOutModalOpen(true)}
                  className="w-full py-4 bg-rose-600 text-white font-black uppercase tracking-widest rounded-2xl hover:bg-rose-500 shadow-xl shadow-rose-200 transition-all flex items-center justify-center gap-3 cursor-pointer"
                >
                  <Lock size={20} />
                  <span>Clock Out / Tutup Shift</span>
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Shift History Card */}
        <div className="bg-white p-8 rounded-3xl border border-slate-200 shadow-sm">
          <div className="flex items-center justify-between mb-8">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 bg-slate-900 text-white rounded-xl flex items-center justify-center">
                <History size={20} />
              </div>
              <div>
                <h3 className="font-black text-slate-900 uppercase tracking-tight">Riwayat Sesi Shift</h3>
                <p className="text-[10px] text-slate-400 font-bold uppercase tracking-wider">10 Sesi Terakhir</p>
              </div>
            </div>
            {onNavigate && (
              <button
                onClick={() => onNavigate('shift-history')}
                className="text-xs font-black text-blue-600 hover:text-blue-700 uppercase tracking-wider flex items-center gap-1"
              >
                <span>Lihat Semua</span>
                <ArrowRight size={14} />
              </button>
            )}
          </div>

          <div className="space-y-4">
            {shiftHistory?.map((s) => (
              <div key={s.shiftId} className="p-4 bg-slate-50 hover:bg-slate-100/80 rounded-2xl border border-slate-100 transition-colors flex items-center justify-between">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="font-black text-xs text-slate-900 uppercase">
                      {format(new Date(s.startTime), 'dd MMM yyyy, HH:mm')}
                    </span>
                    <span className={`text-[9px] font-black px-1.5 py-0.5 rounded uppercase tracking-wider ${
                      s.status === 'OPEN' ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-200 text-slate-600'
                    }`}>
                      {s.status}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-400 font-medium">
                    Kasir: <strong>{userMap[s.userId] || s.userId}</strong> • Terminal: <strong>{s.deviceId}</strong>
                  </p>
                  {s.discrepancy !== undefined && s.discrepancy !== 0 && (
                    <span className={`text-[10px] font-black px-1.5 py-0.5 rounded ${
                      s.discrepancy > 0 ? 'bg-blue-100 text-blue-700' : 'bg-rose-100 text-rose-700'
                    }`}>
                      Selisih: {s.discrepancy > 0 ? '+' : ''}Rp {s.discrepancy.toLocaleString()}
                    </span>
                  )}
                </div>

                <div className="text-right">
                  <p className="text-xs font-black text-slate-900 tabular-nums">
                    Modal: Rp {s.startingCash.toLocaleString()}
                  </p>
                  {(s.startingCashBills || s.startingCashCoins) && (
                    <p className="text-[9px] font-bold text-slate-400 tabular-nums">
                      L: {(s.startingCashBills || 0).toLocaleString()} • K: {(s.startingCashCoins || 0).toLocaleString()}
                    </p>
                  )}
                  {s.totalSales !== undefined && (
                    <p className="text-[11px] font-bold text-emerald-600 tabular-nums">
                      Omzet: Rp {s.totalSales.toLocaleString()}
                    </p>
                  )}
                </div>
              </div>
            ))}

            {shiftHistory?.length === 0 && (
              <div className="py-12 text-center text-slate-400 font-bold uppercase tracking-wider text-xs">
                Belum ada riwayat shift
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Comprehensive Clock Out Modal */}
      <ClockOutModal
        isOpen={isClockOutModalOpen}
        shiftId={currentShift?.shiftId}
        onClose={() => setIsClockOutModalOpen(false)}
      />
    </div>
  );
}
