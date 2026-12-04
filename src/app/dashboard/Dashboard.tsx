import React from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/core/database';
import { RefreshCw, Users, CalendarClock } from 'lucide-react';
import { SummaryCards } from './SummaryCards';
import { LowStockBanner } from './LowStockBanner';
import { SalesTrendChart } from './SalesTrendChart';
import { VisualAnalyticsSection } from './VisualAnalyticsSection';
import { OutstandingDebtWidget } from './OutstandingDebtWidget';
import { useToastStore } from '@/core/toast-store';
import { IntegrityService } from '@/core/services/integrity-service';
import { getMovementDelta } from '@/core/services/stock-service';
import { useFirestoreCollection } from '@/core/firestore-realtime';
import type { Transaction, Product, Customer, FinanceEvent } from '@/core/types';

export default function Dashboard({ onTabChange }: { onTabChange: (tab: string) => void }) {
  const { addToast } = useToastStore();
  const [isRebuilding, setIsRebuilding] = React.useState(false);

  const { data: cloudTransactions } = useFirestoreCollection<Transaction>('transactions');
  const localTransactions = useLiveQuery(() => db.transactions.toArray());
  const transactions =
    cloudTransactions && cloudTransactions.length > 0
      ? cloudTransactions
      : localTransactions || [];

  const { data: cloudProducts } = useFirestoreCollection<Product>('products');
  const localProducts = useLiveQuery(() => db.products.toArray());
  const products =
    cloudProducts && cloudProducts.length > 0 ? cloudProducts : localProducts || [];

  const { data: cloudCustomers } = useFirestoreCollection<Customer>('customers');
  const localCustomers = useLiveQuery(() => db.customers.toArray());
  const customers =
    cloudCustomers && cloudCustomers.length > 0 ? cloudCustomers : localCustomers || [];

  const stockMovements = useLiveQuery(() => db.stockMovements.toArray()) || [];

  const derivedStockMap = React.useMemo(() => {
    const seen = new Set<string>();
    const map = new Map<string, number>();
    for (const m of stockMovements) {
      const key =
        m.stockMovementId ||
        `${m.referenceId}_${m.movementType}_${m.clientTimestamp || m.timestamp || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const prev = map.get(m.productId) || 0;
      map.set(
        m.productId,
        prev + (m.movementType ? getMovementDelta(m) : Number(m.quantity || 0))
      );
    }
    return map;
  }, [stockMovements]);

  const lowStockProducts = React.useMemo(() => {
    return products.filter((p) => {
      if (p.status !== 'ACTIVE' || p.productType === 'BUNDLE') return false;
      const derived = derivedStockMap.has(p.productId)
        ? Number((derivedStockMap.get(p.productId) || 0).toFixed(4))
        : Number(p.stock ?? 0);
      return derived <= (p.minimumStock ?? 0);
    });
  }, [products, derivedStockMap]);

  const { data: cloudFinanceEvents } = useFirestoreCollection<FinanceEvent>('financeEvents');
  const localFinanceEvents = useLiveQuery(() => db.financeEvents.toArray());
  const financeEvents =
    cloudFinanceEvents && cloudFinanceEvents.length > 0
      ? cloudFinanceEvents
      : localFinanceEvents || [];

  const balances = React.useMemo(() => {
    const store: Record<string, number> = { WARUNG: 0, IKAN: 0, BUAH: 0, UANG_DIGITAL: 0 };
    financeEvents.forEach((e) => {
      if (e.isNonCash) return;
      const amt = Number(e.amount) || 0;
      const sid = e.storageId || 'WARUNG';
      if (store[sid] === undefined) store[sid] = 0;
      if (e.direction === 'IN') store[sid] += amt;
      else store[sid] -= amt;
    });
    return store;
  }, [financeEvents]);

  const totalLiquidAssets =
    (balances?.WARUNG || 0) +
    (balances?.IKAN || 0) +
    (balances?.BUAH || 0) +
    (balances?.UANG_DIGITAL || 0);

  const storageRows = [
    { key: 'WARUNG', label: 'KAS WARUNG', textClass: 'text-blue-400', barClass: 'bg-blue-500' },
    { key: 'IKAN', label: 'KAS IKAN', textClass: 'text-emerald-400', barClass: 'bg-emerald-500' },
    { key: 'BUAH', label: 'KAS BUAH', textClass: 'text-amber-400', barClass: 'bg-amber-500' },
    {
      key: 'UANG_DIGITAL',
      label: 'KAS DIGITAL',
      textClass: 'text-purple-400',
      barClass: 'bg-purple-500',
    },
  ];

  const positiveTotalForBars = storageRows.reduce(
    (sum, row) => sum + Math.max(0, balances[row.key] || 0),
    0
  );

  const activeTopCustomers = React.useMemo(() => {
    return (customers || [])
      .filter(
        (c) =>
          c.status === 'ACTIVE' &&
          !c.notes?.includes('Akun Piutang Karyawan') &&
          !c.name?.toLowerCase().startsWith('kasir - ')
      )
      .sort((a, b) => (b.loyaltyPoints || 0) - (a.loyaltyPoints || 0))
      .slice(0, 5);
  }, [customers]);

  const handleRebuildMetrics = async () => {
    setIsRebuilding(true);
    try {
      await IntegrityService.reconcileDerivedBalances();
      addToast('Metrik & saldo inventaris berhasil dihitung ulang!', 'success');
    } catch (e: any) {
      addToast('Gagal menghitung ulang metrik: ' + (e?.message || ''), 'error');
    } finally {
      setIsRebuilding(false);
    }
  };

  return (
    <div className="space-y-8 pb-10">
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
        <div>
          <h2 className="text-2xl font-black text-slate-900 uppercase tracking-tight">
            Dasbor Pemilik
          </h2>
          <p className="text-slate-600 text-sm font-medium">
            Ringkasan performa bisnis Toko Sembako Riama secara langsung.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onTabChange('order-schedule')}
            className="flex items-center gap-2 px-4 py-2.5 bg-blue-50 border border-blue-200 text-blue-700 rounded-xl font-bold text-xs uppercase tracking-wider hover:bg-blue-100 transition-all shadow-xs cursor-pointer"
          >
            <CalendarClock size={16} /> Jadwal &amp; Pesanan
          </button>
          <button
            type="button"
            onClick={() => onTabChange('shift-history')}
            className="flex items-center gap-2 px-4 py-2.5 bg-indigo-50 border border-indigo-200 text-indigo-700 rounded-xl font-bold text-xs uppercase tracking-wider hover:bg-indigo-100 transition-all shadow-xs cursor-pointer"
          >
            <CalendarClock size={16} /> Riwayat Shift
          </button>
          <button
            type="button"
            onClick={handleRebuildMetrics}
            disabled={isRebuilding}
            className="flex items-center gap-2 px-4 py-2.5 bg-white border border-slate-200 text-slate-700 rounded-xl font-bold text-xs uppercase tracking-wider hover:bg-slate-50 transition-all disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw size={16} className={isRebuilding ? 'animate-spin' : ''} />
            {isRebuilding ? 'Menghitung...' : 'Hitung Ulang Metrik'}
          </button>
        </div>
      </div>

      <LowStockBanner products={lowStockProducts || []} onAction={() => onTabChange('inventory')} />

      <SummaryCards onTabChange={onTabChange} />

      <VisualAnalyticsSection transactions={transactions || []} />

      <SalesTrendChart transactions={transactions || []} />

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
        <div className="bg-slate-900 p-6 sm:p-8 rounded-3xl text-white relative overflow-hidden flex flex-col min-h-[380px]">
          <h3 className="font-black uppercase tracking-widest text-sm mb-8">Saldo Laci Kas</h3>
          <div className="space-y-6 flex-1">
            {storageRows.map((row) => {
              const val = balances?.[row.key] ?? 0;
              const pct =
                positiveTotalForBars > 0
                  ? Math.min(
                      100,
                      Math.max(val > 0 ? 4 : 0, Math.round((Math.max(0, val) / positiveTotalForBars) * 100))
                    )
                  : 0;
              return (
                <div key={row.key} className="space-y-2">
                  <div className="flex justify-between text-[11px] font-black text-slate-300 uppercase tracking-widest">
                    <span>{row.label}</span>
                    <span className={`${row.textClass} tabular-nums`}>
                      Rp {val.toLocaleString('id-ID')}
                    </span>
                  </div>
                  <div className="h-2 bg-slate-800 rounded-full overflow-hidden">
                    <div
                      className={`h-full ${row.barClass} transition-all duration-500`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
          <div className="mt-8 pt-8 border-t border-slate-800">
            <p className="text-[11px] font-black text-slate-400 uppercase tracking-widest mb-1">
              Total Aset Kas
            </p>
            <p className="text-2xl font-black tabular-nums">
              Rp {totalLiquidAssets.toLocaleString('id-ID')}
            </p>
          </div>
        </div>

        <div className="bg-white p-6 sm:p-8 rounded-3xl border border-slate-200 shadow-sm">
          <h3 className="font-black text-slate-900 uppercase tracking-tight mb-6 flex items-center gap-2">
            <Users size={20} className="text-emerald-600" /> Pelanggan Aktif
          </h3>
          <div className="space-y-3">
            {activeTopCustomers.length === 0 ? (
              <p className="text-xs font-bold text-slate-600 text-center py-8">
                Belum ada pelanggan aktif
              </p>
            ) : (
              activeTopCustomers.map((c) => (
                <div
                  key={c.customerId}
                  className="flex items-center justify-between p-3 bg-slate-50 rounded-2xl"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-8 h-8 bg-white rounded-full flex items-center justify-center text-[11px] font-black text-emerald-700 shadow-sm shrink-0">
                      {c.name?.[0]?.toUpperCase() || '?'}
                    </div>
                    <span className="text-xs font-bold text-slate-900 uppercase truncate">
                      {c.name}
                    </span>
                  </div>
                  <span className="text-[11px] font-black text-slate-600 uppercase tracking-wider shrink-0">
                    {(c.loyaltyPoints || 0).toLocaleString('id-ID')} Poin
                  </span>
                </div>
              ))
            )}
          </div>
        </div>

        <OutstandingDebtWidget onNavigate={onTabChange} role="OWNER" />
      </div>
    </div>
  );
}
