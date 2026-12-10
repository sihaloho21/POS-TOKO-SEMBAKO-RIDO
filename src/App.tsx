import { useEffect, useState } from 'react';
import { useAuthStore } from './core/auth-store';
import Login from './app/auth/Login';
import DashboardLayout from './app/layout/DashboardLayout';
import Dashboard from './app/dashboard/Dashboard';
import POS from './app/pos/POS';
import Inventory from './app/inventory/Inventory';
import Finance from './app/finance/Finance';
import Customers from './app/customers/Customers';
import AuditLog from './app/audit/AuditLog';
import DigitalServices from './app/digital/DigitalServices';
import BundleManagement from './app/inventory/BundleManagement';
import FishManagement from './app/inventory/FishManagement';
import FruitManagement from './app/inventory/FruitManagement';
import ConflictCenter from './app/conflicts/ConflictCenter';
import Shift from './app/shift/Shift';
import ShiftHistory from './app/shift/ShiftHistory';
import StockOpname from './app/inventory/StockOpname';
import SupplierReturn from './app/purchases/SupplierReturn';
import Purchases from './app/purchases/Purchases';
import Suppliers from './app/suppliers/Suppliers';
import Receivables from './app/receivables/Receivables';
import Settings from './app/settings/Settings';
import PayrollManagement from './app/payroll/PayrollManagement';
import TransactionHistory from './app/transactions/TransactionHistory';
import ConsignmentPage from './app/consignment/ConsignmentPage';
import KasirDashboard from './app/dashboard/KasirDashboard';
import { OrderScheduleManagement } from './app/schedule/OrderScheduleManagement';
import ToastContainer from './app/components/ToastContainer';
import { ErrorBoundary } from './app/components/ErrorBoundary';
import { SyncEngine } from './core/sync-engine';
import { ProductService } from './core/services/product-service';
import { CloudMigrationService } from './core/services/cloud-migration-service';
import { StockService } from './core/services/stock-service';
import { useFirestoreCollection } from './core/firestore-realtime';
import { useCloudAuthStore } from './core/services/cloud-auth-service';

function OwnerProductCostsSync() {
  useFirestoreCollection('productCosts');
  return null;
}

// `isOwner` di sini berarti Owner Google terverifikasi — BUKAN sekadar PIN
// lokal. HPP cloud (productCosts) hanya disinkronkan untuk Owner yang
// terverifikasi; PIN lokal saja tidak boleh menarik data HPP dari cloud.
function RealtimeCloudBridge({ isOwner }: { isOwner: boolean }) {
  useFirestoreCollection('stockMovements');
  useFirestoreCollection('bundles');
  return isOwner ? <OwnerProductCostsSync /> : null;
}

export default function App() {
  const { currentUser, isAuthenticated, initializeAuth } = useAuthStore();
  const [currentTab, setCurrentTab] = useState('dashboard');
  const cloudRole = useCloudAuthStore((s) => s.cloudRole);
  const firebaseUser = useCloudAuthStore((s) => s.firebaseUser);
  const isAuthInitialized = useCloudAuthStore((s) => s.isAuthInitialized);

  const hasVerifiedGoogleSession = Boolean(
    isAuthenticated &&
      currentUser &&
      firebaseUser &&
      !firebaseUser.isAnonymous &&
      firebaseUser.emailVerified &&
      (cloudRole === 'OWNER' || cloudRole === 'KASIR')
  );

  const isVerifiedCloudOwner =
    currentUser?.role === 'OWNER' &&
    !!firebaseUser &&
    !firebaseUser.isAnonymous &&
    firebaseUser.emailVerified &&
    cloudRole === 'OWNER';

  useEffect(() => {
    initializeAuth().catch((err) => console.warn('Auth init failed:', err));
  }, [initializeAuth]);

  useEffect(() => {
    if (!hasVerifiedGoogleSession) return;

    // Direct Cloud Realtime Architecture: Two-way sync with Firestore cloud immediately
    SyncEngine.start();

    const runCloudAndStockSync = () => {
      if (navigator.onLine) {
        CloudMigrationService.syncAllBiDirectional()
          .then((res) => {
            if (
              !res.success &&
              res.error &&
              res.error !== 'ALREADY_RUNNING' &&
              res.error !== 'OFFLINE' &&
              res.error !== 'AUTH_REQUIRED'
            ) {
              console.warn('Cloud bi-directional sync issue:', res.error);
            }
            return StockService.syncDerivedStocksToProducts();
          })
          .catch((err) => {
            console.warn('Cloud/stock sync error:', err);
          });
      }
    };

    runCloudAndStockSync();

    window.addEventListener('focus', runCloudAndStockSync);
    window.addEventListener('online', runCloudAndStockSync);

    // Check low stock
    ProductService.checkLowStock().catch((err) => console.warn('checkLowStock failed:', err));
    const stockInterval = setInterval(() => {
      ProductService.checkLowStock().catch((err) => console.warn('checkLowStock failed:', err));
    }, 5 * 60 * 1000);

    return () => {
      window.removeEventListener('focus', runCloudAndStockSync);
      window.removeEventListener('online', runCloudAndStockSync);
      SyncEngine.stop();
      clearInterval(stockInterval);
    };
  }, [hasVerifiedGoogleSession]);

  if (!isAuthInitialized) {
    return (
      <div className="min-h-screen bg-slate-50 flex flex-col items-center justify-center p-6 text-center">
        <div className="w-10 h-10 border-4 border-blue-600 border-t-transparent rounded-full animate-spin mb-3" />
        <p className="text-xs font-bold text-slate-600 uppercase tracking-wider">
          Memverifikasi sesi Google...
        </p>
      </div>
    );
  }

  if (!hasVerifiedGoogleSession) {
    return <Login />;
  }

  // Owner-only modules restricted from Non-Owner roles
  const OWNER_ONLY_MODULES = [
    'inventory',
    'fish',
    'fruit',
    'suppliers',
    'purchases',
    'supplier-return',
    'receivables',
    'finance',
    'payroll',
    'audit',
    'conflicts',
    'consignment',
    'settings'
  ];

  const renderContent = () => {
    const isOwnerRole = currentUser?.role === 'OWNER';
    // Role boundary enforcement
    if (!isOwnerRole && OWNER_ONLY_MODULES.includes(currentTab)) {
      return (
        <div className="flex flex-col items-center justify-center h-full min-h-[400px] text-center p-8 bg-white rounded-3xl border border-slate-200">
          <div className="w-16 h-16 bg-red-50 text-red-600 rounded-2xl flex items-center justify-center mb-4">
            <span className="text-2xl font-black">🔒</span>
          </div>
          <h3 className="text-xl font-black text-slate-900 uppercase tracking-tight mb-2">
            Akses Ditolak (Owner Only)
          </h3>
          <p className="text-sm text-slate-500 font-medium max-w-md mb-6">
            Role Anda adalah <span className="font-bold text-emerald-600">{currentUser?.role || 'STAF'}</span>. Sesuai regulasi sistem bisnis, modul finansial, HPP, penggajian, pengaturan, dan manajemen owner hanya dapat diakses oleh <span className="font-bold text-blue-600">OWNER</span>.
          </p>
          <button
            onClick={() => setCurrentTab('pos')}
            className="px-6 py-3 bg-blue-600 text-white rounded-xl font-black text-xs uppercase tracking-widest hover:bg-blue-500 shadow-lg shadow-blue-200 transition-all"
          >
            Buka Kasir POS
          </button>
        </div>
      );
    }

    switch (currentTab) {
      case 'dashboard':
        return isOwnerRole 
          ? <Dashboard onTabChange={setCurrentTab} /> 
          : <KasirDashboard onNavigate={setCurrentTab} />;
      case 'pos':
        return <POS />;
      case 'order-schedule':
        return <OrderScheduleManagement />;
      case 'transactions':
        return <TransactionHistory />;
      case 'inventory':
        return <Inventory />;
      case 'fish':
        return <FishManagement />;
      case 'fruit':
        return <FruitManagement />;
      case 'bundles':
        return <BundleManagement />;
      case 'finance':
        return <Finance />;
      case 'payroll':
        return <PayrollManagement onNavigate={setCurrentTab} />;
      case 'customers':
        return <Customers />;
      case 'digital':
        return <DigitalServices />;
      case 'shift':
        return <Shift onNavigate={setCurrentTab} />;
      case 'shift-history':
        return <ShiftHistory onNavigate={setCurrentTab} />;
      case 'stock-opname':
        return <StockOpname />;
      case 'suppliers':
        return <Suppliers onNavigate={setCurrentTab} />;
      case 'purchases':
        return <Purchases />;
      case 'supplier-return':
        return <SupplierReturn />;
      case 'receivables':
        return <Receivables />;
      case 'conflicts':
        return <ConflictCenter />;
      case 'audit':
        return <AuditLog />;
      case 'consignment':
        return <ConsignmentPage />;
      case 'settings':
        return <Settings />;
      default:
        return (
          <div className="flex flex-col items-center justify-center h-full text-slate-400">
            <h2 className="text-xl font-bold mb-2">{currentTab} Module</h2>
            <p>Coming soon...</p>
          </div>
        );
    }
  };

  return (
    <>
      <RealtimeCloudBridge isOwner={isVerifiedCloudOwner} />
      <DashboardLayout currentTab={currentTab} onTabChange={setCurrentTab}>
        <ErrorBoundary>
          {renderContent()}
        </ErrorBoundary>
      </DashboardLayout>
      <ToastContainer />
    </>
  );
}
