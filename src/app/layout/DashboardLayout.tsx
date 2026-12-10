import React, { useState, useEffect, useMemo } from 'react';
import { useAuthStore } from '@/core/auth-store';
import {
  LayoutDashboard,
  ShoppingCart,
  Package,
  Users,
  Settings,
  LogOut,
  RefreshCw,
  TrendingUp,
  CreditCard,
  Menu,
  X,
  Truck,
  ClipboardList,
  ShieldCheck,
  Bell,
  Archive,
  Layers,
  ShoppingBag,
  Fish,
  Smartphone,
  Lock,
  Clock,
  CalendarClock,
  Receipt,
  Store,
  Banknote,
  Apple,
  AlertCircle,
} from 'lucide-react';
import { useFirestoreConnection } from '@/hooks/useFirestoreConnection';
import { db } from '@/core/database';
import { useLiveQuery } from 'dexie-react-hooks';
import { motion, AnimatePresence } from 'motion/react';
import { ShiftService } from '@/core/services/shift-service';
import { StoreStatusService } from '@/core/services/store-status-service';
import { StaffDebtService } from '@/core/services/staff-debt-service';
import { isPast, parseISO, format } from 'date-fns';
import { useDeviceId } from '@/core/device-store';
import { useFirestoreCollection } from '@/core/firestore-realtime';
import ClockInModal from '@/app/shift/ClockInModal';
import ClockOutModal from '@/app/shift/ClockOutModal';
import StoreStatusModal from '@/app/settings/StoreStatusModal';
import { NotificationCenter } from './NotificationCenter';
import { ConnectionStatusIndicator } from './ConnectionStatusIndicator';
import { useToastStore } from '@/core/toast-store';

interface NavItemProps {
  icon: React.ReactNode;
  label: string;
  active: boolean;
  onClick: () => void;
  disabled?: boolean;
  disabledReason?: string;
  badge?: number;
}

function NavItem({ icon, label, active, onClick, disabled, disabledReason, badge }: NavItemProps) {
  if (disabled) {
    return (
      <div
        className="w-full cursor-not-allowed select-none"
        title={disabledReason || `${label} dikunci (Khusus Pemilik)`}
      >
        <button
          type="button"
          disabled
          tabIndex={-1}
          aria-disabled="true"
          className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl transition-all pointer-events-none opacity-45 grayscale text-slate-500 bg-slate-100/60 border border-slate-200/50 text-left"
        >
          <span className="shrink-0 text-slate-400">{icon}</span>
          <span className="font-medium text-sm leading-snug text-slate-500 flex-1">{label}</span>
          <span className="ml-auto flex items-center gap-1 text-[9px] font-black uppercase tracking-wider text-slate-500 bg-slate-200/80 px-1.5 py-0.5 rounded shrink-0">
            <Lock size={10} />
            Kunci
          </span>
        </button>
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={onClick}
      className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl transition-all text-left cursor-pointer ${
        active
          ? 'bg-blue-600 text-white shadow-md shadow-blue-200'
          : 'text-slate-700 hover:bg-slate-100'
      }`}
    >
      <span className="shrink-0">{icon}</span>
      <span className="font-semibold text-sm leading-snug flex-1">{label}</span>
      {badge ? (
        <span className="ml-auto min-w-[20px] h-5 px-1 bg-rose-600 text-white text-[10px] font-bold rounded-full flex items-center justify-center shrink-0">
          {badge}
        </span>
      ) : null}
    </button>
  );
}

export default function DashboardLayout({
  children,
  currentTab,
  onTabChange,
}: {
  children: React.ReactNode;
  currentTab: string;
  onTabChange: (tab: string) => void;
}) {
  const { currentUser, logout } = useAuthStore();
  const { addToast } = useToastStore();
  const { isBrowserOnline, isCloudAuthenticated, isRetrying, retryConnection } = useFirestoreConnection();
  const [isConnectingGoogle, setIsConnectingGoogle] = useState(false);
  // Mode Lokal yang jujur: internet bisa saja aktif, tapi tanpa login Google
  // terverifikasi tidak ada data cloud sama sekali. Ini BUKAN "internet
  // putus" — jangan tampilkan seolah-olah retry koneksi bisa memperbaikinya.
  const isLocalOnlyMode = isBrowserOnline && !isCloudAuthenticated;
  const deviceId = useDeviceId();
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [isClockInOpen, setIsClockInOpen] = useState(false);
  const [isClockOutOpen, setIsClockOutOpen] = useState(false);
  const [isStoreStatusOpen, setIsStoreStatusOpen] = useState(false);
  const [isNotificationOpen, setIsNotificationOpen] = useState(false);
  const [logoClicks, setLogoClicks] = useState(0);
  const [isDeveloperMode, setIsDeveloperMode] = useState(() => localStorage.getItem('riama_dev_mode') === 'true');

  const handleLogoClick = () => {
    const newCount = logoClicks + 1;
    if (newCount >= 7) {
      const newState = !isDeveloperMode;
      setIsDeveloperMode(newState);
      localStorage.setItem('riama_dev_mode', String(newState));
      setLogoClicks(0);
      addToast(newState ? 'Mode Pengembang: AKTIF' : 'Mode Pengembang: NONAKTIF', 'info');
    } else {
      setLogoClicks(newCount);
      setTimeout(() => setLogoClicks(0), 2000);
    }
  };

  const unreadNotificationCount = useLiveQuery(
    () => db.notifications.filter((n) => !n.isRead).count()
  );

  const failedSyncCount = useLiveQuery(
    async () => {
      try {
        return await db.syncQueue.where('status').equals('FAILED').count();
      } catch {
        return 0;
      }
    },
    [],
    0
  );

  const pendingSyncCount = useLiveQuery(
    async () => {
      try {
        return await db.syncQueue.where('status').anyOf(['PENDING', 'FAILED', 'SYNCING']).count();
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
        const list = await db.shifts
          .where('status')
          .equals('CLOSED')
          .filter((s) => {
            const isResolved = ['APPROVED', 'CHARGED_TO_CASHIER', 'STORE_EXPENSE'].includes(
              s.discrepancyApprovalStatus || ''
            );
            return Boolean(s.discrepancy && s.discrepancy !== 0 && !isResolved);
          })
          .toArray();
        return list.length;
      } catch {
        return 0;
      }
    },
    [],
    0
  );

  const overdueKasbonCount = useLiveQuery(
    async () => {
      try {
        const debts = await StaffDebtService.getStaffDebts();
        return debts.filter((d) => d.remainingAmount > 0 && isPast(parseISO(d.dueDate))).length;
      } catch {
        return 0;
      }
    },
    [],
    0
  );

  useEffect(() => {
    const handleQuickNav = () => {
      onTabChange('conflicts');
    };
    window.addEventListener('quick_navigate_approval', handleQuickNav);
    return () => {
      window.removeEventListener('quick_navigate_approval', handleQuickNav);
    };
  }, [onTabChange]);

  const storeConfig = useLiveQuery(() => StoreStatusService.getStoreStatus(), []);
  const currentShift = useLiveQuery(
    () => ShiftService.getCurrentShift(deviceId, currentUser?.userId),
    [deviceId, currentUser?.userId]
  );

  const { data: cloudPrepOrders } = useFirestoreCollection<any>('prepOrders');
  const todayStr = useMemo(() => format(new Date(), 'yyyy-MM-dd'), []);
  const pendingPrepCount = useMemo(() => {
    if (!cloudPrepOrders || cloudPrepOrders.length === 0) return 0;
    return cloudPrepOrders.filter(
      (o) => o.scheduledDate === todayStr && (o.status === 'PENDING' || o.status === 'IN_PROGRESS')
    ).length;
  }, [cloudPrepOrders, todayStr]);

  const isOwner = currentUser?.role === 'OWNER';

  const navItems = [
    { id: 'dashboard', label: 'Dasbor', icon: <LayoutDashboard size={18} /> },
    { id: 'pos', label: 'Kasir (POS)', icon: <ShoppingCart size={18} /> },
    {
      id: 'order-schedule',
      label: 'Jadwal & Pesanan',
      icon: <CalendarClock size={18} />,
      badge: pendingPrepCount && pendingPrepCount > 0 ? pendingPrepCount : undefined,
    },
    { id: 'shift', label: 'Shift Kasir', icon: <ClipboardList size={18} /> },
    { id: 'shift-history', label: 'Riwayat Shift', icon: <CalendarClock size={18} /> },
    { id: 'transactions', label: 'Riwayat Transaksi', icon: <Receipt size={18} /> },
    { id: 'customers', label: 'Pelanggan', icon: <Users size={18} /> },
    { id: 'digital', label: 'Layanan Digital', icon: <Smartphone size={18} /> },
    { id: 'inventory', label: 'Inventori & Produk', icon: <Package size={18} />, disabled: !isOwner },
    { id: 'fish', label: 'Kelola Ikan', icon: <Fish size={18} />, disabled: !isOwner },
    { id: 'fruit', label: 'Kelola Buah', icon: <Apple size={18} />, disabled: !isOwner },
    { id: 'bundles', label: 'Paket & Bundel', icon: <Layers size={18} /> },
    { id: 'stock-opname', label: 'Stok Opname', icon: <ClipboardList size={18} /> },
    { id: 'suppliers', label: 'Pemasok', icon: <Truck size={18} />, disabled: !isOwner },
    { id: 'purchases', label: 'Pembelian Stok', icon: <ShoppingBag size={18} />, disabled: !isOwner },
    { id: 'supplier-return', label: 'Retur Pemasok', icon: <Archive size={18} />, disabled: !isOwner },
    {
      id: 'receivables',
      label: 'Piutang & Kasbon',
      icon: <CreditCard size={18} />,
      badge: overdueKasbonCount > 0 ? overdueKasbonCount : undefined,
      disabled: !isOwner,
    },
    { id: 'finance', label: 'Keuangan & Kas', icon: <TrendingUp size={18} />, disabled: !isOwner },
    ...(isOwner ? [{ id: 'payroll', label: 'Penggajian', icon: <Banknote size={18} /> }] : []),
    ...(isOwner
      ? [
          {
            id: 'conflicts',
            label: 'Persetujuan Shift',
            icon: <ShieldCheck size={18} />,
            badge:
              pendingDiscrepanciesCount && pendingDiscrepanciesCount > 0
                ? pendingDiscrepanciesCount
                : undefined,
          },
          { id: 'audit', label: 'Log Audit', icon: <ShieldCheck size={18} /> },
        ]
      : []),
    { id: 'consignment', label: 'Titipan Barang', icon: <TrendingUp size={18} />, disabled: !isOwner },
    { id: 'settings', label: 'Pengaturan', icon: <Settings size={18} />, disabled: !isOwner },
  ];

  const currentTabTitle = useMemo(() => {
    const found = navItems.find((item) => item.id === currentTab);
    return found?.label || currentTab.replace(/-/g, ' ');
  }, [currentTab, isOwner, pendingPrepCount, overdueKasbonCount, pendingDiscrepanciesCount]);

  // Only show compact sync warning banner if there are actually unsaved/failed sync items
  const showUnsavedWarningBanner =
    failedSyncCount > 0 || (!isBrowserOnline && pendingSyncCount > 0);

  return (
    <div className="flex h-screen bg-slate-50 overflow-hidden">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex flex-col w-72 bg-white border-r border-slate-200 shrink-0">
        <div className="p-5 pb-3">
          <div className="flex items-center gap-3 mb-5 px-2 select-none">
            <div
              className="w-10 h-10 bg-white rounded-lg flex items-center justify-center shadow-md border border-slate-100 overflow-hidden p-1 cursor-pointer active:scale-95 transition-transform shrink-0"
              onClick={handleLogoClick}
            >
              <img
                src="/assets/aistudio/LOGO_PS_0fc4cc95.png"
                alt="Logo"
                className="w-full h-full object-contain"
              />
            </div>
            <div className="min-w-0">
              <h2 className="font-bold text-slate-900 leading-none tracking-tight">PAKET SEMBAKO</h2>
              <span className="text-[10px] font-bold text-slate-500 uppercase tracking-widest">
                Sistem Kasir &amp; Stok
              </span>
            </div>
          </div>

          <nav className="space-y-1 overflow-y-auto max-h-[calc(100vh-245px)] custom-scrollbar pr-1">
            {navItems.map((item) => (
              <div key={item.id} className="relative">
                <NavItem
                  {...item}
                  active={currentTab === item.id}
                  onClick={() => {
                    if (!item.disabled) {
                      onTabChange(item.id);
                    }
                  }}
                />
              </div>
            ))}
          </nav>
        </div>

        <div className="mt-auto p-5 border-t border-slate-100 bg-slate-50/50">
          <div className="flex items-center gap-3 mb-3">
            <div
              className={`w-10 h-10 rounded-xl border flex items-center justify-center font-black shadow-sm text-sm shrink-0 ${
                isOwner
                  ? 'bg-blue-600 text-white border-blue-600 shadow-blue-200'
                  : 'bg-emerald-600 text-white border-emerald-600 shadow-emerald-200'
              }`}
            >
              {currentUser?.name[0]}
            </div>
            <div className="flex-1 min-w-0">
              <p className="font-bold text-slate-900 truncate text-sm leading-tight">
                {currentUser?.name}
              </p>
              <div className="flex items-center gap-1 mt-1">
                <span
                  className={`text-[9px] font-black px-2 py-0.5 rounded-md uppercase tracking-wider ${
                    isOwner
                      ? 'bg-blue-100 text-blue-800 border border-blue-200'
                      : 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                  }`}
                >
                  {currentUser?.role === 'OWNER' ? 'PEMILIK' : currentUser?.role || 'KASIR'}
                </span>
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => logout().catch((err) => console.warn('Logout warning:', err))}
            className="w-full flex items-center gap-3 px-4 py-2.5 rounded-xl text-rose-700 hover:bg-rose-50 transition-all text-sm font-bold cursor-pointer"
          >
            <LogOut size={18} />
            Keluar
          </button>
        </div>
      </aside>

      {/* Main Area */}
      <div className="flex-1 flex flex-col min-w-0 h-screen overflow-hidden">
        {/* Top Header */}
        <header className="h-14 bg-white border-b border-slate-200 flex items-center justify-between gap-2 px-3 sm:px-6 shrink-0 z-10 shadow-sm">
          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            <button
              type="button"
              aria-label="Buka menu navigasi"
              className="lg:hidden p-2 min-w-[40px] min-h-[40px] flex items-center justify-center text-slate-700 hover:bg-slate-100 rounded-xl cursor-pointer shrink-0"
              onClick={() => setIsSidebarOpen(true)}
            >
              <Menu size={20} />
            </button>
            <h1 className="text-xs sm:text-sm font-black text-slate-900 uppercase tracking-wider truncate">
              {currentTabTitle}
            </h1>

            <button
              type="button"
              onClick={() => isOwner && setIsStoreStatusOpen(true)}
              className={`flex items-center gap-1 sm:gap-1.5 px-2.5 sm:px-3 py-1 rounded-xl text-[11px] sm:text-xs font-black uppercase tracking-wider transition-all border shrink-0 whitespace-nowrap ${
                storeConfig?.status === 'BUKA'
                  ? 'bg-emerald-50 text-emerald-800 border-emerald-300 hover:bg-emerald-100'
                  : 'bg-rose-50 text-rose-800 border-rose-300 hover:bg-rose-100'
              } ${isOwner ? 'cursor-pointer' : 'cursor-default'}`}
              title={
                isOwner
                  ? 'Klik untuk mengubah status toko (Buka / Tutup)'
                  : `Status Toko: ${storeConfig?.status || 'BUKA'}`
              }
            >
              <span
                className={`w-2 h-2 rounded-full ${
                  storeConfig?.status === 'BUKA' ? 'bg-emerald-500' : 'bg-rose-500'
                }`}
              />
              <Store size={13} className="hidden sm:inline" />
              <span>TOKO {storeConfig?.status || 'BUKA'}</span>
              {isOwner && (
                <span className="hidden md:inline text-[9px] bg-white px-1.5 py-0.5 rounded font-bold text-slate-600 border border-slate-200">
                  Ubah
                </span>
              )}
            </button>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
            <ConnectionStatusIndicator />

            <div className="hidden md:flex items-center gap-3 px-3 py-1 bg-slate-50 rounded-xl border border-slate-200">
              <div className="flex items-center gap-1.5 text-[11px] font-bold text-slate-600">
                <ClipboardList size={12} />
                {currentShift
                  ? `SHIFT: ${currentShift.shiftId.slice(-6).toUpperCase()}`
                  : 'BELUM BUKA SHIFT'}
              </div>

              {isDeveloperMode && (
                <div
                  className="flex items-center gap-1 border-l border-slate-200 pl-3 text-[10px] font-bold text-slate-500"
                  title={`Perangkat POS: ${deviceId}`}
                >
                  <Smartphone size={12} />
                  <span className="uppercase">{deviceId}</span>
                </div>
              )}
            </div>

            {!currentShift ? (
              <button
                type="button"
                onClick={() => setIsClockInOpen(true)}
                className="flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 min-h-[34px] bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl text-[11px] sm:text-xs font-black uppercase tracking-wider shadow-sm transition-all cursor-pointer whitespace-nowrap"
                title="Mulai Shift Kerja Kasir"
              >
                <Clock size={13} />
                <span>Buka Shift</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setIsClockOutOpen(true)}
                className="flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 min-h-[34px] bg-rose-50 hover:bg-rose-100 text-rose-800 border border-rose-200 rounded-xl text-[11px] sm:text-xs font-black uppercase tracking-wider transition-all cursor-pointer whitespace-nowrap"
                title="Tutup Shift Kerja Kasir"
              >
                <Lock size={13} />
                <span>Tutup Shift</span>
              </button>
            )}

            <div className="relative">
              <button
                type="button"
                onClick={() => setIsNotificationOpen(!isNotificationOpen)}
                className="p-2 min-w-[36px] min-h-[36px] flex items-center justify-center text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-xl relative transition-all cursor-pointer"
                title="Pusat Notifikasi"
              >
                <Bell size={19} />
                {unreadNotificationCount !== undefined && unreadNotificationCount > 0 && (
                  <span className="absolute top-1.5 right-1.5 w-2.5 h-2.5 bg-rose-500 rounded-full border-2 border-white" />
                )}
              </button>

              {isNotificationOpen && (
                <NotificationCenter
                  onClose={() => setIsNotificationOpen(false)}
                  onNavigate={onTabChange}
                />
              )}
            </div>
          </div>
        </header>

        {/* Banner status Cloud jika koneksi Google Cloud belum aktif */}
        {isLocalOnlyMode && (
          <div className="bg-slate-100 border-b border-slate-300 text-slate-800 px-3 sm:px-5 py-1.5 text-[11px] font-medium flex flex-wrap items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <AlertCircle size={14} className="text-slate-600 shrink-0" />
              <span className="truncate sm:whitespace-normal">
                <strong>Sesi Cloud perlu disambungkan ulang.</strong>{' '}
                Hubungkan ulang akun Google Anda untuk melanjutkan sinkronisasi database cloud.
              </span>
            </div>
            <button
              type="button"
              onClick={async () => {
                setIsConnectingGoogle(true);
                try {
                  const { CloudAuthService } = await import('@/core/services/cloud-auth-service');
                  await CloudAuthService.loginWithGoogle();
                } catch (err: any) {
                  addToast(err?.message || 'Gagal menghubungkan akun Google.', 'error');
                } finally {
                  setIsConnectingGoogle(false);
                }
              }}
              disabled={isConnectingGoogle}
              className="flex items-center gap-1 px-2.5 py-1 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-[11px] font-bold transition-all cursor-pointer disabled:opacity-50 shrink-0"
            >
              <span>{isConnectingGoogle ? 'Menghubungkan...' : 'Hubungkan Google'}</span>
            </button>
          </div>
        )}

        {/* Compact banner shown ONLY when there are unsaved/failed sync changes */}
        {showUnsavedWarningBanner && (
          <div className="bg-amber-50 border-b border-amber-200 text-amber-950 px-3 sm:px-5 py-1.5 text-[11px] font-medium flex flex-wrap items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <AlertCircle size={14} className="text-amber-700 shrink-0" />
              <span className="truncate sm:whitespace-normal">
                <strong>Data tetap aman tersimpan di perangkat.</strong>{' '}
                {failedSyncCount > 0
                  ? `${failedSyncCount} perubahan gagal tersinkron ke cloud.`
                  : `${pendingSyncCount} perubahan menunggu koneksi internet untuk sinkronisasi.`}
              </span>
            </div>
            <button
              type="button"
              onClick={() => retryConnection()}
              disabled={isRetrying}
              className="flex items-center gap-1 px-2.5 py-1 bg-amber-600 hover:bg-amber-700 text-white rounded-lg text-[11px] font-bold transition-all cursor-pointer disabled:opacity-50 shrink-0"
            >
              <RefreshCw size={11} className={isRetrying ? 'animate-spin' : ''} />
              <span>{isRetrying ? 'Menyambung...' : 'Coba Sinkron'}</span>
            </button>
          </div>
        )}

        {/* Content */}
        <div className="flex-1 overflow-hidden relative">
          <div className="absolute inset-0 overflow-y-auto p-3 sm:p-6 scroll-smooth">
            {children}
          </div>
        </div>
      </div>

      {/* Mobile Drawer */}
      <AnimatePresence>
        {isSidebarOpen && (
          <div className="fixed inset-0 z-[100] lg:hidden">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm"
              onClick={() => setIsSidebarOpen(false)}
            />
            <motion.aside
              initial={{ x: '-100%' }}
              animate={{ x: 0 }}
              exit={{ x: '-100%' }}
              transition={{ type: 'spring', damping: 25, stiffness: 220 }}
              className="absolute top-0 left-0 bottom-0 w-72 max-w-[85vw] bg-white shadow-2xl flex flex-col p-5"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex justify-between items-center mb-5">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-8 h-8 bg-white rounded-lg flex items-center justify-center border border-slate-100 overflow-hidden p-1 shrink-0">
                    <img
                      src="/assets/aistudio/LOGO_PS_0fc4cc95.png"
                      alt="Logo"
                      className="w-full h-full object-contain"
                    />
                  </div>
                  <h2 className="font-bold text-slate-900 uppercase text-sm truncate">PAKET SEMBAKO</h2>
                </div>
                <button
                  type="button"
                  aria-label="Tutup menu navigasi"
                  onClick={() => setIsSidebarOpen(false)}
                  className="p-2 min-w-[40px] min-h-[40px] flex items-center justify-center text-slate-600 hover:bg-slate-100 rounded-xl cursor-pointer"
                >
                  <X size={20} />
                </button>
              </div>
              <nav className="flex-1 space-y-1 overflow-y-auto pr-1">
                {navItems.map((item) => (
                  <NavItem
                    key={item.id}
                    {...item}
                    active={currentTab === item.id}
                    onClick={() => {
                      if (!item.disabled) {
                        onTabChange(item.id);
                        setIsSidebarOpen(false);
                      }
                    }}
                  />
                ))}
              </nav>
              <div className="pt-4 mt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => logout().catch((err) => console.warn('Logout warning:', err))}
                  className="w-full flex items-center gap-3 px-4 py-2.5 rounded-xl text-rose-700 hover:bg-rose-50 transition-all text-sm font-bold cursor-pointer"
                >
                  <LogOut size={18} />
                  Keluar ({currentUser?.name})
                </button>
              </div>
            </motion.aside>
          </div>
        )}
      </AnimatePresence>

      <ClockInModal isOpen={isClockInOpen} onClose={() => setIsClockInOpen(false)} />
      <ClockOutModal isOpen={isClockOutOpen} onClose={() => setIsClockOutOpen(false)} />
      <StoreStatusModal isOpen={isStoreStatusOpen} onClose={() => setIsStoreStatusOpen(false)} />
    </div>
  );
}
