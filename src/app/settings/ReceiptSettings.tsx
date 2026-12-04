import React, { useState, useEffect, useRef } from 'react';
import { db } from '@/core/database';
import { useLiveQuery } from 'dexie-react-hooks';
import type { ReceiptSettings as ReceiptSettingsType } from '@/core/types';
import { BackupService } from '@/core/services/backup-service';
import { useToastStore } from '@/core/toast-store';
import { 
  Printer, 
  Store, 
  MapPin, 
  Phone, 
  Save, 
  CheckCircle,
  FileText,
  AlignLeft,
  Layout,
  Database,
  Download,
  RefreshCw,
  CloudDownload,
  CloudUpload,
  Sparkles,
  LogIn,
  LogOut,
  ShieldAlert,
  Copy,
  ExternalLink,
  AlertCircle,
  Check,
  HelpCircle,
  Trash2,
  AlertTriangle,
  ShieldCheck,
  RotateCcw,
  Calculator
} from 'lucide-react';
import FirebaseAuthGuideModal from './FirebaseAuthGuideModal';
import { CloudSyncService } from '@/core/services/cloud-sync-service';
import { CloudAuthService, useCloudAuthStore } from '@/core/services/cloud-auth-service';
import { DataResetService } from '@/core/services/data-reset-service';
import { IntegrityService } from '@/core/services/integrity-service';
import { auth } from '@/firebase/config';
import { useAuthStore } from '@/core/auth-store';
import { useDeviceId } from '@/core/device-store';
import { cloudSetDoc } from '@/core/firestore-realtime';
import { AuditEngine } from '@/core/audit-engine';
import { assertOwnerSession } from '@/core/utils/security-guard';
import ConfirmModal from '@/app/components/ConfirmModal';
import firebaseConfig from '../../../firebase-applet-config.json';

const DEFAULT_SETTINGS: ReceiptSettingsType = {
  id: 'current',
  storeName: 'PAKET SEMBAKO',
  address: 'Jl. Raya Cikande No. 123',
  phone: '0812-3456-7890',
  footerMessage: 'Terima kasih telah berbelanja!',
  showPoints: true,
  showSavings: true,
  paperWidth: '58mm'
};

export default function ReceiptSettings() {
  const { addToast } = useToastStore();
  const { currentUser, verifyRolePin } = useAuthStore();
  const { firebaseUser, isCloudConnected } = useCloudAuthStore();
  const deviceId = useDeviceId();
  const [formData, setFormData] = useState<ReceiptSettingsType>(DEFAULT_SETTINGS);
  const [isSaving, setIsSaving] = useState(false);
  const [showSuccess, setShowSuccess] = useState(false);
  const [isPullingCloud, setIsPullingCloud] = useState(false);
  const [isPushingCloud, setIsPushingCloud] = useState(false);
  const [isConnectingGoogle, setIsConnectingGoogle] = useState(false);
  const [unauthorizedDomain, setUnauthorizedDomain] = useState<string | null>(null);
  const [copiedDomain, setCopiedDomain] = useState(false);
  const [isGuideOpen, setIsGuideOpen] = useState(false);
  const [guideInitialStep, setGuideInitialStep] = useState(1);
  const [isGlobalResetModalOpen, setIsGlobalResetModalOpen] = useState(false);
  const [resetConfirmWord, setResetConfirmWord] = useState('');
  const [globalResetOwnerPin, setGlobalResetOwnerPin] = useState('');
  const [globalResetBackupDone, setGlobalResetBackupDone] = useState(false);
  const [isGlobalResetting, setIsGlobalResetting] = useState(false);
  const [resetProgressText, setResetProgressText] = useState('');
  const [pendingRestoreFile, setPendingRestoreFile] = useState<File | null>(null);
  const [restorePreview, setRestorePreview] = useState<{ exportedAt?: string; totalRows: number } | null>(null);
  const [isRestoring, setIsRestoring] = useState(false);
  const restoreInputRef = useRef<HTMLInputElement>(null);

  // Moved from Finance: HPP Recalculation & Ledger Reset (Owner-only with multi-layer confirmation)
  const [isHppConfirmOpen, setIsHppConfirmOpen] = useState(false);
  const [isRecalculatingHpp, setIsRecalculatingHpp] = useState(false);
  const [isLedgerResetModalOpen, setIsLedgerResetModalOpen] = useState(false);
  const [ledgerResetBackupDone, setLedgerResetBackupDone] = useState(false);
  const [ledgerResetConfirmWord, setLedgerResetConfirmWord] = useState('');
  const [ledgerResetOwnerPin, setLedgerResetOwnerPin] = useState('');
  const [isResettingLedger, setIsResettingLedger] = useState(false);

  const isOwner = currentUser?.role === 'OWNER';
  const pendingQueueCount = useLiveQuery(() => db.syncQueue.where('status').anyOf(['PENDING', 'FAILED', 'SYNCING']).count());
  const financeEventCount = useLiveQuery(() => db.financeEvents.count(), [], 0);

  const handleRestoreFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!isOwner) {
      addToast('Hanya OWNER yang dapat merestorasi data backup.', 'error');
      return;
    }
    if (!file.name.toLowerCase().endsWith('.zip')) {
      addToast('Format file backup harus berupa .zip.', 'error');
      return;
    }
    try {
      const info = await BackupService.inspectBackupFile(file);
      setPendingRestoreFile(file);
      setRestorePreview({ exportedAt: info.exportedAt, totalRows: info.totalRows });
    } catch (err: any) {
      console.error(err);
      addToast(err?.message || 'File backup tidak valid.', 'error');
    }
  };

  const handleConfirmRestore = async () => {
    if (!pendingRestoreFile || !isOwner) return;
    setIsRestoring(true);
    try {
      await BackupService.restoreBackup(pendingRestoreFile);
      addToast('Data berhasil direstorasi! Memuat ulang aplikasi...', 'success');
      setPendingRestoreFile(null);
      setRestorePreview(null);
      setTimeout(() => window.location.reload(), 1200);
    } catch (err: any) {
      console.error(err);
      addToast('Gagal merestorasi data: ' + (err?.message || 'Kesalahan sistem'), 'error');
    } finally {
      setIsRestoring(false);
    }
  };

  const handleCloudLogout = async () => {
    try {
      await CloudAuthService.logout();
      addToast('Koneksi akun Google Cloud berhasil diputuskan.', 'info');
    } catch (err: any) {
      addToast(err?.message || 'Gagal memutuskan koneksi Google Cloud.', 'error');
    }
  };

  const handleDownloadBackupBeforeGlobalReset = async () => {
    try {
      await BackupService.createBackup();
      setGlobalResetBackupDone(true);
      addToast('Backup ZIP lengkap berhasil diunduh. Anda dapat melanjutkan konfirmasi reset.', 'success');
    } catch (err: any) {
      addToast(err?.message || 'Gagal mengunduh backup wajib sebelum reset.', 'error');
    }
  };

  const handleGlobalSelectiveReset = async () => {
    if (!currentUser || !isOwner) {
      addToast('Hanya akun OWNER yang dapat menjalankan reset sistem.', 'error');
      return;
    }
    if (!globalResetBackupDone) {
      addToast('Wajib mengunduh backup ZIP terlebih dahulu sebelum reset sistem.', 'warning');
      return;
    }
    if (resetConfirmWord.trim().toUpperCase() !== 'RESET') {
      addToast('Ketik kata "RESET" dengan tepat untuk konfirmasi.', 'warning');
      return;
    }
    if (!/^\d{6}$/.test(globalResetOwnerPin.trim())) {
      addToast('Masukkan PIN Owner 6 digit untuk otorisasi reset sistem.', 'warning');
      return;
    }
    setIsGlobalResetting(true);
    setResetProgressText('Memverifikasi PIN Owner...');
    try {
      await verifyRolePin(['OWNER'], globalResetOwnerPin.trim(), 'factory_reset');
      setResetProgressText('Memulai pembersihan data sistem & database...');
      const result = await DataResetService.resetAllExceptInventoryAndPayroll(
        currentUser.userId,
        currentUser.role,
        deviceId,
        (step) => setResetProgressText(step)
      );
      addToast(result.message, 'success');
      setIsGlobalResetModalOpen(false);
      setResetConfirmWord('');
      setGlobalResetOwnerPin('');
      setGlobalResetBackupDone(false);
      setTimeout(() => window.location.reload(), 1500);
    } catch (err: any) {
      console.error('Global reset failed:', err);
      addToast(err?.message || 'Gagal mereset data sistem & database.', 'error');
    } finally {
      setIsGlobalResetting(false);
      setResetProgressText('');
    }
  };

  const handleRecalculateHistoricalHpp = async () => {
    if (!currentUser || !isOwner) return;
    setIsRecalculatingHpp(true);
    try {
      const res = await IntegrityService.recalculateHistoricalTransactionHpp({
        userId: currentUser.userId,
        role: currentUser.role,
        deviceId,
      });
      setIsHppConfirmOpen(false);
      if (res.updatedTransactions > 0) {
        addToast(
          `Berhasil memperbarui modal (HPP) pada ${res.updatedItems} item di ${res.updatedTransactions} transaksi lama.`,
          'success'
        );
      } else {
        addToast(
          `Semua ${res.totalChecked} transaksi sudah memakai perhitungan modal (HPP) yang akurat.`,
          'info'
        );
      }
    } catch (err: any) {
      addToast(err?.message || 'Gagal menghitung ulang modal (HPP) transaksi.', 'error');
    } finally {
      setIsRecalculatingHpp(false);
    }
  };

  const handleDownloadBackupBeforeLedgerReset = async () => {
    try {
      await BackupService.createBackup();
      setLedgerResetBackupDone(true);
      addToast('Backup ZIP lengkap berhasil diunduh. Anda dapat melanjutkan konfirmasi reset buku kas.', 'success');
    } catch (err: any) {
      addToast(err?.message || 'Gagal mengunduh backup wajib sebelum reset buku kas.', 'error');
    }
  };

  const handleResetFinanceLedger = async () => {
    if (!currentUser || !isOwner) return;
    if (!ledgerResetBackupDone) {
      addToast('Unduh backup ZIP terlebih dahulu sebelum mengosongkan buku kas.', 'warning');
      return;
    }
    if (ledgerResetConfirmWord.trim().toUpperCase() !== 'RESET KAS') {
      addToast('Ketik "RESET KAS" dengan tepat untuk konfirmasi.', 'warning');
      return;
    }
    if (!/^\d{6}$/.test(ledgerResetOwnerPin.trim())) {
      addToast('Masukkan PIN Pemilik 6 digit untuk otorisasi.', 'warning');
      return;
    }
    setIsResettingLedger(true);
    try {
      await verifyRolePin(['OWNER'], ledgerResetOwnerPin.trim(), 'reset_finance_ledger');
      const res = await DataResetService.resetFinanceLedger(
        currentUser.userId,
        currentUser.role,
        deviceId
      );
      addToast(res.message, 'success');
      setIsLedgerResetModalOpen(false);
      setLedgerResetBackupDone(false);
      setLedgerResetConfirmWord('');
      setLedgerResetOwnerPin('');
    } catch (err: any) {
      addToast(err?.message || 'Gagal mengosongkan buku kas.', 'error');
    } finally {
      setIsResettingLedger(false);
    }
  };

  const handleConnectGoogle = async () => {
    setIsConnectingGoogle(true);
    setUnauthorizedDomain(null);
    try {
      await CloudAuthService.loginWithGoogle();
      addToast('Akun Google berhasil terhubung! Izin Cloud Firestore aktif.', 'success');
    } catch (err: any) {
      if (err?.message?.includes('popup-closed-by-user') || err?.message?.includes('Login dibatalkan')) {
        addToast('Login Google dibatalkan.', 'info');
      } else if (err?.message?.includes('Authorized Domains') || err?.message?.includes('unauthorized-domain')) {
        setUnauthorizedDomain(window.location.hostname);
        addToast('Domain belum terdaftar di Authorized Domains Firebase Console.', 'warning');
      } else {
        addToast(err?.message || 'Gagal menghubungkan Google Cloud.', 'error');
      }
    } finally {
      setIsConnectingGoogle(false);
    }
  };

  const handleCopyDomain = () => {
    const domain = window.location.hostname;
    navigator.clipboard.writeText(domain);
    setCopiedDomain(true);
    addToast(`Domain ${domain} berhasil disalin!`, 'success');
    setTimeout(() => setCopiedDomain(false), 3000);
  };

  const handlePullCloud = async () => {
    setIsPullingCloud(true);
    try {
      if (!auth.currentUser) {
        addToast('Menghubungkan ke Cloud Firestore...', 'info');
        const user = await CloudAuthService.ensureAuthenticated();
        if (!user) {
          await CloudAuthService.loginWithGoogle();
        }
      }
      const stats = await CloudSyncService.pullAllFromCloud(currentUser?.userId, deviceId);
      addToast(`Sinkronisasi Sukses! ${stats.totalDocs} data telah diselaraskan dari Cloud.`, 'success');
      setTimeout(() => window.location.reload(), 1500);
    } catch (err: any) {
      console.error(err);
      if (err?.message?.includes('popup-closed-by-user') || err?.message?.includes('Login dibatalkan')) {
        addToast('Login Google dibatalkan.', 'error');
      } else if (err?.message?.includes('Authorized Domains')) {
        setUnauthorizedDomain(window.location.hostname);
        addToast('Daftarkan domain di Firebase Console untuk melanjutkan.', 'warning');
      } else {
        addToast(err?.message || 'Gagal menarik data dari Cloud.', 'error');
      }
    } finally {
      setIsPullingCloud(false);
    }
  };

  const handlePushQueue = async () => {
    setIsPushingCloud(true);
    try {
      if (!auth.currentUser) {
        addToast('Menghubungkan ke Cloud Firestore...', 'info');
        const user = await CloudAuthService.ensureAuthenticated();
        if (!user) {
          await CloudAuthService.loginWithGoogle();
        }
      }
      const res = await CloudSyncService.pushAllPendingQueue();
      if (res.remainingCount === 0) {
        addToast(`Seluruh ${res.processedCount} antrian berhasil diunggah ke Cloud!`, 'success');
      } else {
        addToast(`${res.processedCount} terunggah. Tersisa ${res.remainingCount} antrian.`, 'info');
      }
    } catch (err: any) {
      console.error(err);
      if (err?.message?.includes('popup-closed-by-user') || err?.message?.includes('Login dibatalkan')) {
        addToast('Login Google dibatalkan.', 'error');
      } else if (err?.message?.includes('Authorized Domains')) {
        setUnauthorizedDomain(window.location.hostname);
        addToast('Daftarkan domain di Firebase Console untuk melanjutkan.', 'warning');
      } else {
        addToast(err?.message || 'Gagal mengunggah antrian ke Cloud.', 'error');
      }
    } finally {
      setIsPushingCloud(false);
    }
  };

  const existingSettings = useLiveQuery(() => db.settings.get('current'));

  useEffect(() => {
    if (existingSettings) {
      const normalizedStoreName =
        !existingSettings.storeName || existingSettings.storeName === 'TOKO HARAPAN JAYA'
          ? DEFAULT_SETTINGS.storeName
          : existingSettings.storeName;
      setFormData({
        ...DEFAULT_SETTINGS,
        ...existingSettings,
        storeName: normalizedStoreName,
        address: existingSettings.address || DEFAULT_SETTINGS.address,
        phone: existingSettings.phone || DEFAULT_SETTINGS.phone,
        footerMessage: existingSettings.footerMessage || DEFAULT_SETTINGS.footerMessage,
        paperWidth: existingSettings.paperWidth || DEFAULT_SETTINGS.paperWidth
      });
    }
  }, [existingSettings]);

  const handleSave = async () => {
    setIsSaving(true);
    try {
      const actor = await assertOwnerSession(
        currentUser?.userId,
        'Hanya OWNER yang dapat mengubah pengaturan struk toko.'
      );
      const payload: ReceiptSettingsType = {
        ...formData,
        id: 'current',
        storeName: formData.storeName.trim() || DEFAULT_SETTINGS.storeName,
        address: formData.address.trim() || DEFAULT_SETTINGS.address,
        phone: formData.phone.trim() || DEFAULT_SETTINGS.phone,
        footerMessage: formData.footerMessage.trim() || DEFAULT_SETTINGS.footerMessage,
      };
      await cloudSetDoc('settings', 'current', payload);
      await AuditEngine.log({
        userId: actor.userId,
        role: actor.role,
        deviceId,
        action: 'UPDATE_RECEIPT_SETTINGS',
        module: 'SETTINGS',
        referenceId: 'current',
        before: existingSettings,
        after: payload,
      });
      setShowSuccess(true);
      addToast('Pengaturan struk berhasil disimpan & disinkronkan!', 'success');
      setTimeout(() => setShowSuccess(false), 3000);
    } catch (error: any) {
      console.error('Failed to save settings:', error);
      addToast(error?.message || 'Gagal menyimpan pengaturan.', 'error');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="max-w-4xl space-y-8">
      <div className="flex justify-between items-center">
        <div>
          <h2 className="text-2xl font-black text-slate-900 uppercase tracking-tight">Pengaturan Toko &amp; Data</h2>
          <p className="text-slate-600 text-sm font-medium">Atur tampilan struk, cadangan data, sinkronisasi cloud, dan pemeliharaan sistem.</p>
        </div>
        {isOwner && (
          <button 
            type="button"
            onClick={handleSave}
            disabled={isSaving}
            className="flex items-center gap-2 px-8 py-3 bg-blue-600 text-white rounded-2xl font-black text-xs uppercase tracking-widest hover:bg-blue-500 transition-all shadow-lg shadow-blue-200 disabled:bg-slate-200"
          >
            {isSaving ? 'Menyimpan...' : (
              <>
                <Save size={18} />
                Simpan Pengaturan
              </>
            )}
          </button>
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
        <div className="space-y-6">
          <div className="bg-white p-8 rounded-3xl border border-slate-200 shadow-sm space-y-6">
            <h3 className="font-black text-slate-900 uppercase tracking-tight flex items-center gap-2">
              <Store size={20} className="text-blue-600" />
              Informasi Toko
            </h3>
            
            <div className="space-y-4">
              <div className="space-y-2">
                <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Nama Toko</label>
                <input 
                  disabled={!isOwner}
                  className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl font-bold text-slate-900 outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-60"
                  value={formData.storeName ?? ''}
                  onChange={e => setFormData({ ...formData, storeName: e.target.value })}
                />
              </div>

              <div className="space-y-2">
                <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Alamat</label>
                <textarea 
                  disabled={!isOwner}
                  className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl font-bold text-slate-900 outline-none focus:ring-2 focus:ring-blue-500 min-h-[80px] disabled:opacity-60"
                  value={formData.address ?? ''}
                  onChange={e => setFormData({ ...formData, address: e.target.value })}
                />
              </div>

              <div className="space-y-2">
                <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Nomor Telepon</label>
                <input 
                  disabled={!isOwner}
                  className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl font-bold text-slate-900 outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-60"
                  value={formData.phone ?? ''}
                  onChange={e => setFormData({ ...formData, phone: e.target.value })}
                />
              </div>
            </div>
          </div>

          <div className="bg-white p-8 rounded-3xl border border-slate-200 shadow-sm space-y-6">
            <h3 className="font-black text-slate-900 uppercase tracking-tight flex items-center gap-2">
              <Printer size={20} className="text-blue-600" />
              Thermal Printer
            </h3>
            
            <div className="space-y-4">
              <div className="space-y-2">
                <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Lebar Kertas</label>
                <div className="grid grid-cols-2 gap-3">
                  {(['58mm', '80mm'] as const).map(w => (
                    <button
                      key={w}
                      type="button"
                      disabled={!isOwner}
                      onClick={() => setFormData({ ...formData, paperWidth: w })}
                      className={`py-3 rounded-xl font-black text-xs uppercase tracking-widest border transition-all disabled:opacity-60 ${
                        formData.paperWidth === w ? 'bg-slate-900 text-white border-slate-900 shadow-lg' : 'bg-white text-slate-400 border-slate-200 hover:border-slate-300'
                      }`}
                    >
                      {w}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-2 pt-4">
                <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Pesan Penutup (Footer)</label>
                <textarea 
                  disabled={!isOwner}
                  className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl font-bold text-slate-900 outline-none focus:ring-2 focus:ring-blue-500 min-h-[80px] disabled:opacity-60"
                  value={formData.footerMessage ?? ''}
                  onChange={e => setFormData({ ...formData, footerMessage: e.target.value })}
                />
              </div>
            </div>
          </div>
          <div className="bg-white p-8 rounded-3xl border border-slate-200 shadow-sm space-y-6">
            <h3 className="font-black text-slate-900 uppercase tracking-tight flex items-center gap-2">
              <Database size={20} className="text-blue-600" />
              Cadangan, Sinkronisasi &amp; Pemeliharaan
            </h3>
            
            <div className="space-y-4">
              <div className="p-6 bg-slate-50 rounded-2xl border border-slate-100">
                <h4 className="text-xs font-black text-slate-900 uppercase tracking-tight mb-2">Cadangan Lokal (.zip)</h4>
                <p className="text-[11px] text-slate-600 font-medium mb-6 leading-relaxed">
                  Ekspor seluruh basis data lokal (IndexedDB) ke dalam file ZIP. Simpan file ini sebagai cadangan manual di perangkat Anda.
                </p>
                <button 
                  type="button"
                  onClick={() => BackupService.createBackup()}
                  className="w-full flex items-center justify-center gap-2 px-6 py-4 bg-white border border-slate-200 text-slate-900 rounded-xl font-black text-xs uppercase tracking-widest hover:bg-slate-50 hover:border-slate-300 transition-all shadow-sm mb-3 cursor-pointer"
                >
                  <Download size={18} className="text-blue-600" />
                  Unduh Backup (.zip)
                </button>

                {isOwner && (
                  <div className="relative">
                    <input 
                      ref={restoreInputRef}
                      type="file" 
                      accept=".zip"
                      onChange={handleRestoreFileSelected}
                      className="hidden"
                    />
                    <button
                      type="button"
                      onClick={() => restoreInputRef.current?.click()}
                      className="w-full flex items-center justify-center gap-2 px-6 py-4 bg-slate-100 border border-slate-200 text-slate-700 rounded-xl font-black text-xs uppercase tracking-widest hover:bg-slate-200 transition-all cursor-pointer"
                    >
                      <RefreshCw size={18} />
                      Pulihkan dari Backup
                    </button>
                  </div>
                )}
              </div>

              {/* Cloud Sync Multi-Perangkat */}
              <div className="p-6 bg-gradient-to-br from-indigo-900 via-slate-900 to-indigo-950 rounded-2xl border border-indigo-500/30 text-white space-y-4">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <CloudDownload size={18} className="text-indigo-400" />
                    <h4 className="text-xs font-black uppercase tracking-tight text-white">Cloud Sync (PC & Laptop)</h4>
                  </div>
                  <span className="text-[9px] font-black tracking-widest text-emerald-300 bg-emerald-500/20 border border-emerald-400/30 px-2 py-0.5 rounded-md flex items-center gap-1 uppercase">
                    <Sparkles size={9} /> Firestore
                  </span>
                </div>
                
                <p className="text-[10px] text-slate-300 font-medium leading-relaxed">
                  Sinkronkan data secara langsung tanpa perlu kirim file ZIP. Gunakan tombol di bawah pada laptop untuk menarik data terbaru dari PC kasir.
                </p>

                {/* Cloud Auth Status */}
                {isCloudConnected ? (
                  <div className="p-3 bg-emerald-500/15 border border-emerald-400/30 rounded-xl flex items-center justify-between text-xs">
                    <span className="text-emerald-300 font-bold truncate max-w-[200px]">
                      ✓ {firebaseUser?.email || 'Cloud Terhubung'}
                    </span>
                    <button 
                      type="button"
                      onClick={handleCloudLogout}
                      className="text-[10px] text-slate-400 hover:text-rose-300 font-bold uppercase tracking-wider transition-colors"
                    >
                      Putuskan
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={handleConnectGoogle}
                    disabled={isConnectingGoogle}
                    className="w-full flex items-center justify-center gap-2 px-4 py-2.5 bg-amber-500 hover:bg-amber-400 text-slate-950 rounded-xl font-black text-xs uppercase tracking-wider transition-all shadow-md cursor-pointer disabled:opacity-50"
                  >
                    <LogIn size={14} />
                    <span>{isConnectingGoogle ? 'Menghubungkan...' : 'Hubungkan Akun Google'}</span>
                  </button>
                )}

                {/* Unauthorized Domain Helper Box */}
                {unauthorizedDomain && (
                  <div className="p-4 bg-amber-500/15 border border-amber-400/40 rounded-xl space-y-3 text-left">
                    <div className="flex items-start gap-2 text-amber-300">
                      <AlertCircle size={16} className="shrink-0 mt-0.5" />
                      <div>
                        <h5 className="font-bold text-xs uppercase tracking-wide">Domain Belum Diizinkan di Firebase</h5>
                        <p className="text-[11px] text-amber-200/90 leading-relaxed mt-0.5">
                          Firebase Auth memerlukan domain aplikasi ini didaftarkan di Authorized Domains agar login Google dapat berjalan.
                        </p>
                      </div>
                    </div>

                    <div className="bg-slate-950/70 p-2.5 rounded-lg border border-white/10 flex items-center justify-between gap-2">
                      <code className="text-[11px] font-mono text-emerald-300 truncate select-all">
                        {unauthorizedDomain}
                      </code>
                      <button
                        type="button"
                        onClick={handleCopyDomain}
                        className="shrink-0 flex items-center gap-1 px-2.5 py-1 bg-white/15 hover:bg-white/25 text-white rounded text-[10px] font-bold uppercase transition-all cursor-pointer"
                        title="Salin nama domain"
                      >
                        {copiedDomain ? <Check size={12} className="text-emerald-400" /> : <Copy size={12} />}
                        <span>{copiedDomain ? 'Tersalin' : 'Salin'}</span>
                      </button>
                    </div>

                    <div className="space-y-1.5 text-[10px] text-slate-300">
                      <p className="font-bold text-white uppercase text-[9px] tracking-wider">Langkah Pendaftaran (1 Menit):</p>
                      <ol className="list-decimal pl-4 space-y-1 text-slate-300">
                        <li>Buka Firebase Console Authentication Settings.</li>
                        <li>Gulir ke bawah ke bagian <strong>Authorized domains</strong> lalu klik <strong>Add domain</strong>.</li>
                        <li>Tempel domain di atas lalu klik <strong>Save</strong>.</li>
                      </ol>
                    </div>

                    <a
                      href={`https://console.firebase.google.com/project/${firebaseConfig.projectId || 'solid-sprite-dq6d2'}/authentication/settings`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="w-full flex items-center justify-center gap-1.5 py-2 px-3 bg-white/20 hover:bg-white/30 text-white font-bold text-[10px] uppercase tracking-wider rounded-lg transition-all shadow cursor-pointer text-center"
                    >
                      <span>Buka Firebase Console Settings</span>
                      <ExternalLink size={12} />
                    </a>

                    <button
                      type="button"
                      onClick={() => { setGuideInitialStep(2); setIsGuideOpen(true); }}
                      className="w-full flex items-center justify-center gap-1.5 py-2 px-3 bg-amber-400 hover:bg-amber-300 text-slate-950 font-black text-[10px] uppercase tracking-wider rounded-lg transition-all shadow cursor-pointer text-center"
                    >
                      <Sparkles size={12} />
                      <span>Buka Wizard Panduan Lengkap</span>
                    </button>
                  </div>
                )}

                <div className="pt-1">
                  <button
                    type="button"
                    onClick={() => { setGuideInitialStep(1); setIsGuideOpen(true); }}
                    className="w-full flex items-center justify-center gap-1.5 py-2 px-3 bg-white/10 hover:bg-white/15 text-amber-300 hover:text-amber-200 border border-amber-400/30 rounded-xl font-bold text-[10px] uppercase tracking-wider transition-all cursor-pointer"
                  >
                    <HelpCircle size={13} />
                    <span>Panduan Setup Firebase &amp; OAuth Client</span>
                  </button>
                </div>

                <div className="space-y-2">
                  <button 
                    type="button"
                    onClick={handlePullCloud}
                    disabled={isPullingCloud}
                    className="w-full flex items-center justify-center gap-2 px-6 py-3.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl font-black text-xs uppercase tracking-widest transition-all shadow-md shadow-indigo-600/30 disabled:opacity-50 cursor-pointer"
                  >
                    <CloudDownload size={16} className={isPullingCloud ? 'animate-bounce' : ''} />
                    <span>{isPullingCloud ? 'Menarik Data...' : 'Tarik Data dari Cloud'}</span>
                  </button>

                  <button 
                    type="button"
                    onClick={handlePushQueue}
                    disabled={isPushingCloud || (pendingQueueCount === 0)}
                    className="w-full flex items-center justify-center gap-2 px-6 py-3 bg-white/10 hover:bg-white/15 text-slate-200 border border-white/10 rounded-xl font-black text-xs uppercase tracking-widest transition-all disabled:opacity-40 cursor-pointer"
                  >
                    <CloudUpload size={16} className={isPushingCloud ? 'animate-spin' : ''} />
                    <span>{isPushingCloud ? 'Mengunggah...' : `Unggah Antrian (${pendingQueueCount || 0})`}</span>
                  </button>
                </div>
              </div>

              {/* Owner-Only: Maintenance & Danger Zone */}
              {isOwner && (
                <div className="space-y-4">
                  {/* Perbaikan Modal / HPP Transaksi Lama */}
                  <div className="p-6 bg-blue-50/60 rounded-2xl border border-blue-200 space-y-3">
                    <div className="flex items-center gap-2">
                      <Calculator size={18} className="text-blue-700 shrink-0" />
                      <h4 className="text-xs font-black text-slate-900 uppercase tracking-tight">
                        Hitung Ulang Modal (HPP) Transaksi Lama
                      </h4>
                    </div>
                    <p className="text-[11px] text-slate-700 font-medium leading-relaxed">
                      Memperbarui catatan harga modal (HPP) pada transaksi penjualan terdahulu agar laporan Laba Rugi sesuai konversi satuan &amp; harga modal rata-rata terbaru. Tidak mengubah nominal penjualan maupun saldo kas.
                    </p>
                    <button
                      type="button"
                      disabled={isRecalculatingHpp}
                      onClick={() => setIsHppConfirmOpen(true)}
                      className="w-full flex items-center justify-center gap-2 px-5 py-3 bg-white hover:bg-blue-50 border border-blue-300 text-blue-800 rounded-xl font-black text-xs uppercase tracking-wider transition-all shadow-xs cursor-pointer disabled:opacity-50"
                    >
                      <RefreshCw size={15} className={isRecalculatingHpp ? 'animate-spin' : ''} />
                      <span>{isRecalculatingHpp ? 'Sedang Menghitung Ulang...' : 'Perbaiki Modal (HPP) Transaksi Lama'}</span>
                    </button>
                  </div>

                  {/* Kosongkan Buku Kas (Ledger) - dengan konfirmasi berlapis */}
                  <div className="p-6 bg-amber-50/70 rounded-2xl border border-amber-300 space-y-3">
                    <div className="flex items-center gap-2">
                      <RotateCcw size={18} className="text-amber-700 shrink-0" />
                      <h4 className="text-xs font-black text-amber-950 uppercase tracking-tight">
                        Kosongkan Buku Kas (Saldo Jadi Rp 0)
                      </h4>
                    </div>
                    <p className="text-[11px] text-amber-950/90 font-medium leading-relaxed">
                      <strong>Dampak:</strong> Menghapus permanen seluruh catatan uang masuk &amp; keluar ({financeEventCount} entri) sehingga saldo Kas Warung, Buah, Ikan, dan Uang Digital kembali ke Rp 0. Data produk dan transaksi penjualan tidak dihapus.
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        setLedgerResetBackupDone(false);
                        setLedgerResetConfirmWord('');
                        setLedgerResetOwnerPin('');
                        setIsLedgerResetModalOpen(true);
                      }}
                      className="w-full flex items-center justify-center gap-2 px-5 py-3 bg-amber-600 hover:bg-amber-700 text-white rounded-xl font-black text-xs uppercase tracking-wider transition-all shadow-sm cursor-pointer"
                    >
                      <RotateCcw size={15} />
                      <span>Kosongkan Buku Kas ke Rp 0 (Wajib Backup &amp; PIN)</span>
                    </button>
                  </div>

                  {/* Global Selective Reset */}
                  <div className="p-6 bg-rose-50/70 rounded-2xl border border-rose-200 space-y-4">
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-center gap-2">
                        <AlertTriangle size={18} className="text-rose-600 shrink-0" />
                        <h4 className="text-xs font-black text-rose-950 uppercase tracking-tight">
                          Reset Data Percobaan (Sistem &amp; Database)
                        </h4>
                      </div>
                    </div>

                    <p className="text-[11px] text-rose-900/90 font-medium leading-relaxed">
                      Bersihkan seluruh data contoh dari perangkat lokal dan Cloud Firestore sebelum operasional resmi.
                    </p>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-[10px]">
                      <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl space-y-1">
                        <p className="font-black text-emerald-800 uppercase flex items-center gap-1">
                          <ShieldCheck size={12} /> Tetap Dipertahankan:
                        </p>
                        <ul className="list-disc pl-4 text-emerald-900 font-medium space-y-0.5">
                          <li>Inventori &amp; Produk (termasuk Stok &amp; HPP)</li>
                          <li>Penggajian Karyawan &amp; Kategori Bonus</li>
                          <li>Akun Login &amp; Pengaturan Toko</li>
                        </ul>
                      </div>
                      <div className="p-3 bg-white border border-rose-200 rounded-xl space-y-1">
                        <p className="font-black text-rose-700 uppercase flex items-center gap-1">
                          <Trash2 size={12} /> Dihapus Bersih:
                        </p>
                        <ul className="list-disc pl-4 text-rose-900 font-medium space-y-0.5">
                          <li>Transaksi, Shift, Buku Kas &amp; Layanan Digital</li>
                          <li>Pelanggan, Piutang/Kasbon, Pemasok &amp; Pembelian</li>
                          <li>Titipan Barang, Jadwal Pesanan, Opname &amp; Log Audit</li>
                        </ul>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        setResetConfirmWord('');
                        setGlobalResetOwnerPin('');
                        setGlobalResetBackupDone(false);
                        setIsGlobalResetModalOpen(true);
                      }}
                      className="w-full flex items-center justify-center gap-2 px-6 py-3.5 bg-rose-600 hover:bg-rose-700 text-white rounded-xl font-black text-xs uppercase tracking-widest transition-all shadow-md shadow-rose-200 cursor-pointer"
                    >
                      <Trash2 size={16} />
                      <span>Reset Semua Data (Kecuali Produk &amp; Penggajian)</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Receipt Preview */}
        <div className="space-y-6">
          <div className="bg-white p-8 rounded-3xl border border-slate-200 shadow-sm space-y-6 sticky top-8">
            <h3 className="font-black text-slate-900 uppercase tracking-tight flex items-center gap-2">
              <Layout size={20} className="text-blue-600" />
              Preview Struk
            </h3>
            
            <div className={`mx-auto bg-white border border-slate-100 shadow-2xl p-6 font-mono text-[11px] leading-tight text-slate-800 ${formData.paperWidth === '58mm' ? 'max-w-[220px]' : 'max-w-[300px]'}`}>
              <div className="text-center space-y-1 mb-4">
                <p className="font-bold text-sm uppercase">{formData.storeName}</p>
                <p className="whitespace-pre-line">{formData.address}</p>
                <p>Telp: {formData.phone}</p>
              </div>
              
              <div className="border-b border-dashed border-slate-200 my-2" />
              
              <div className="flex justify-between mb-1">
                <span>03/10/2026</span>
                <span>22:30</span>
              </div>
              <p className="mb-2">No: REC-172798...</p>
              
              <div className="border-b border-dashed border-slate-200 my-2" />
              
              <div className="space-y-2">
                <div>
                  <div className="flex justify-between">
                    <span className="uppercase">BERAS PANDAN 5KG</span>
                    <span>1.00</span>
                  </div>
                  <div className="flex justify-between pl-2">
                    <span>@ 75,000</span>
                    <span>75,000</span>
                  </div>
                </div>
                <div>
                  <div className="flex justify-between">
                    <span className="uppercase">TELUR AYAM</span>
                    <span>2.00</span>
                  </div>
                  <div className="flex justify-between pl-2">
                    <span>@ 30,000</span>
                    <span>60,000</span>
                  </div>
                </div>
              </div>

              <div className="border-b border-dashed border-slate-200 my-2" />

              <div className="space-y-1 font-bold">
                <div className="flex justify-between">
                  <span>TOTAL</span>
                  <span>135,000</span>
                </div>
                <div className="flex justify-between">
                  <span>CASH</span>
                  <span>150,000</span>
                </div>
                <div className="flex justify-between">
                  <span>CHANGE</span>
                  <span>15,000</span>
                </div>
              </div>

              <div className="border-b border-dashed border-slate-200 my-2" />
              
              <div className="text-center space-y-1 mt-4 italic">
                <p className="whitespace-pre-line">{formData.footerMessage}</p>
                <p className="mt-2 text-[8px] opacity-50">PAKET SEMBAKO</p>
              </div>
            </div>
          </div>
        </div>
      </div>

      {showSuccess && (
        <div className="fixed bottom-10 left-1/2 -translate-x-1/2 bg-emerald-600 text-white px-8 py-4 rounded-2xl shadow-2xl flex items-center gap-3 z-50 animate-in fade-in slide-in-from-bottom-4">
          <CheckCircle size={20} />
          <span className="font-bold text-sm uppercase tracking-widest">Pengaturan Berhasil Disimpan</span>
        </div>
      )}

      {/* Interactive Firebase & OAuth Setup Guide Modal */}
      <FirebaseAuthGuideModal 
        isOpen={isGuideOpen} 
        onClose={() => setIsGuideOpen(false)} 
        initialStep={guideInitialStep} 
      />

      {/* Modal: Global Selective Reset Confirmation */}
      {isGlobalResetModalOpen && (
        <div className="fixed inset-0 z-[600] flex items-center justify-center p-4 bg-slate-900/65 backdrop-blur-sm">
          <div className="bg-white w-full max-w-lg rounded-3xl shadow-2xl overflow-hidden p-6 space-y-5">
            <div className="flex items-start gap-4">
              <div className="w-12 h-12 rounded-2xl bg-rose-100 text-rose-600 flex items-center justify-center shrink-0">
                <AlertTriangle size={24} />
              </div>
              <div className="space-y-1">
                <h3 className="text-lg font-black text-slate-900 uppercase tracking-tight">
                  Reset Data Sistem &amp; Database?
                </h3>
                <p className="text-xs font-medium text-slate-600 leading-relaxed">
                  Tindakan ini akan menghapus permanen seluruh data percobaan di perangkat ini dan di database Cloud Firestore. Pastikan perangkat terhubung ke internet.
                </p>
              </div>
            </div>

            <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-2xl text-xs text-emerald-900 space-y-1">
              <p className="font-black uppercase text-[11px] text-emerald-800">Data yang AMAN (Tidak Direset):</p>
              <p className="font-medium">
                Seluruh daftar Produk &amp; stok terkini di <strong>Inventory Management</strong> serta seluruh riwayat <strong>Penggajian Karyawan</strong> tetap dipertahankan utuh.
              </p>
            </div>

            <div className="space-y-3 bg-slate-50 p-4 rounded-2xl border border-slate-200">
              <button
                type="button"
                onClick={handleDownloadBackupBeforeGlobalReset}
                disabled={isGlobalResetting}
                className={`w-full py-2.5 px-4 rounded-xl text-xs font-black uppercase tracking-wider flex items-center justify-center gap-2 border transition-all cursor-pointer ${
                  globalResetBackupDone
                    ? 'bg-emerald-50 border-emerald-300 text-emerald-700'
                    : 'bg-blue-50 border-blue-200 text-blue-700 hover:bg-blue-100'
                }`}
              >
                <Download size={15} />
                <span>{globalResetBackupDone ? 'Backup ZIP Sudah Diunduh ✓' : '1. Unduh Backup Wajib (.ZIP)'}</span>
              </button>

              <div>
                <label className="block text-[10px] font-black text-slate-500 uppercase tracking-widest mb-1">
                  2. Ketik <span className="text-rose-600 font-black">RESET</span> untuk mengonfirmasi:
                </label>
                <input
                  type="text"
                  value={resetConfirmWord}
                  onChange={(e) => setResetConfirmWord(e.target.value)}
                  disabled={isGlobalResetting}
                  placeholder="Ketik RESET"
                  className="w-full px-4 py-2.5 bg-white border border-slate-300 rounded-xl font-black text-sm text-slate-900 uppercase tracking-widest outline-none focus:ring-2 focus:ring-rose-500"
                />
              </div>

              <div>
                <label className="block text-[10px] font-black text-slate-500 uppercase tracking-widest mb-1">
                  3. PIN Owner (6 Digit):
                </label>
                <input
                  type="password"
                  inputMode="numeric"
                  maxLength={6}
                  value={globalResetOwnerPin}
                  onChange={(e) => setGlobalResetOwnerPin(e.target.value.replace(/\D/g, ''))}
                  disabled={isGlobalResetting}
                  placeholder="••••••"
                  className="w-full px-4 py-2.5 bg-white border border-slate-300 rounded-xl font-black text-sm text-slate-900 tracking-[0.4em] outline-none focus:ring-2 focus:ring-rose-500"
                />
              </div>

              {resetProgressText && (
                <p className="text-[11px] font-bold text-indigo-700 animate-pulse pt-1">
                  {resetProgressText}
                </p>
              )}
            </div>

            <div className="flex gap-3 pt-1">
              <button
                type="button"
                disabled={isGlobalResetting}
                onClick={() => {
                  setIsGlobalResetModalOpen(false);
                  setResetConfirmWord('');
                  setGlobalResetOwnerPin('');
                  setGlobalResetBackupDone(false);
                }}
                className="flex-1 py-3 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-black text-xs uppercase tracking-widest transition-all disabled:opacity-50"
              >
                Batal
              </button>
              <button
                type="button"
                disabled={
                  isGlobalResetting ||
                  !globalResetBackupDone ||
                  resetConfirmWord.trim().toUpperCase() !== 'RESET' ||
                  !/^\d{6}$/.test(globalResetOwnerPin.trim())
                }
                onClick={handleGlobalSelectiveReset}
                className="flex-1 py-3 bg-rose-600 hover:bg-rose-500 disabled:bg-slate-300 text-white rounded-xl font-black text-xs uppercase tracking-widest transition-all shadow-lg shadow-rose-200 flex items-center justify-center gap-2 cursor-pointer"
              >
                <Trash2 size={16} />
                <span>{isGlobalResetting ? 'Mereset...' : 'Ya, Reset Bersih Sekarang'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
      <ConfirmModal
        isOpen={Boolean(pendingRestoreFile)}
        onClose={() => {
          setPendingRestoreFile(null);
          setRestorePreview(null);
        }}
        onConfirm={handleConfirmRestore}
        isProcessing={isRestoring}
        variant="warning"
        title="Konfirmasi Pulihkan Data Backup?"
        message={`File "${pendingRestoreFile?.name || ''}" berisi ${restorePreview?.totalRows ?? 0} data${
          restorePreview?.exportedAt ? ` (diekspor: ${new Date(restorePreview.exportedAt).toLocaleString('id-ID')})` : ''
        }. Data lokal saat ini akan dicadangkan otomatis lalu digantikan dengan isi backup ini.`}
        confirmText="Ya, Pulihkan Sekarang"
      />

      {/* Modal: Konfirmasi Hitung Ulang Modal / HPP Transaksi */}
      <ConfirmModal
        isOpen={isHppConfirmOpen}
        onClose={() => setIsHppConfirmOpen(false)}
        onConfirm={handleRecalculateHistoricalHpp}
        isProcessing={isRecalculatingHpp}
        variant="info"
        title="Perbaiki Modal (HPP) Transaksi Lama?"
        message="Proses ini akan menghitung ulang nilai harga modal (HPP) pada transaksi penjualan terdahulu yang belum sesuai dengan konversi satuan dan HPP rata-rata terkini. Nominal uang masuk, struk pelanggan, dan saldo kas tidak berubah."
        confirmText="Ya, Hitung Ulang Sekarang"
      />

      {/* Modal: Konfirmasi Berlapis Kosongkan Buku Kas */}
      {isLedgerResetModalOpen && (
        <div className="fixed inset-0 z-[600] flex items-center justify-center p-4 bg-slate-900/65 backdrop-blur-sm">
          <div className="bg-white w-full max-w-lg rounded-3xl shadow-2xl overflow-hidden p-6 space-y-5">
            <div className="flex items-start gap-4">
              <div className="w-12 h-12 rounded-2xl bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
                <RotateCcw size={24} />
              </div>
              <div className="space-y-1">
                <h3 className="text-lg font-black text-slate-900 uppercase tracking-tight">
                  Kosongkan Seluruh Buku Kas?
                </h3>
                <p className="text-xs font-medium text-slate-600 leading-relaxed">
                  Tindakan ini akan menghapus permanen <strong>{financeEventCount}</strong> catatan uang masuk/keluar di semua laci kas (Warung, Buah, Ikan, Digital) sehingga semua saldo menjadi <strong>Rp 0</strong>. Data produk dan transaksi kasir tetap dipertahankan.
                </p>
              </div>
            </div>

            <div className="space-y-3 bg-slate-50 p-4 rounded-2xl border border-slate-200">
              <button
                type="button"
                onClick={handleDownloadBackupBeforeLedgerReset}
                disabled={isResettingLedger}
                className={`w-full py-2.5 px-4 rounded-xl text-xs font-black uppercase tracking-wider flex items-center justify-center gap-2 border transition-all cursor-pointer ${
                  ledgerResetBackupDone
                    ? 'bg-emerald-50 border-emerald-300 text-emerald-700'
                    : 'bg-blue-50 border-blue-200 text-blue-700 hover:bg-blue-100'
                }`}
              >
                <Download size={15} />
                <span>{ledgerResetBackupDone ? 'Backup ZIP Sudah Diunduh ✓' : '1. Unduh Backup Wajib (.ZIP)'}</span>
              </button>

              <div>
                <label className="block text-[10px] font-black text-slate-600 uppercase tracking-widest mb-1">
                  2. Ketik <span className="text-rose-700 font-black">RESET KAS</span> untuk konfirmasi:
                </label>
                <input
                  type="text"
                  value={ledgerResetConfirmWord}
                  onChange={(e) => setLedgerResetConfirmWord(e.target.value)}
                  disabled={isResettingLedger}
                  placeholder="Ketik RESET KAS"
                  className="w-full px-4 py-2.5 bg-white border border-slate-300 rounded-xl font-black text-sm text-slate-900 uppercase tracking-widest outline-none focus:ring-2 focus:ring-amber-500"
                />
              </div>

              <div>
                <label className="block text-[10px] font-black text-slate-600 uppercase tracking-widest mb-1">
                  3. PIN Pemilik (6 Digit):
                </label>
                <input
                  type="password"
                  inputMode="numeric"
                  maxLength={6}
                  value={ledgerResetOwnerPin}
                  onChange={(e) => setLedgerResetOwnerPin(e.target.value.replace(/\D/g, ''))}
                  disabled={isResettingLedger}
                  placeholder="••••••"
                  className="w-full px-4 py-2.5 bg-white border border-slate-300 rounded-xl font-black text-sm text-slate-900 tracking-[0.4em] outline-none focus:ring-2 focus:ring-amber-500"
                />
              </div>
            </div>

            <div className="flex gap-3 pt-1">
              <button
                type="button"
                disabled={isResettingLedger}
                onClick={() => {
                  setIsLedgerResetModalOpen(false);
                  setLedgerResetBackupDone(false);
                  setLedgerResetConfirmWord('');
                  setLedgerResetOwnerPin('');
                }}
                className="flex-1 py-3 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-black text-xs uppercase tracking-widest transition-all disabled:opacity-50 cursor-pointer"
              >
                Batal
              </button>
              <button
                type="button"
                disabled={
                  isResettingLedger ||
                  !ledgerResetBackupDone ||
                  ledgerResetConfirmWord.trim().toUpperCase() !== 'RESET KAS' ||
                  !/^\d{6}$/.test(ledgerResetOwnerPin.trim())
                }
                onClick={handleResetFinanceLedger}
                className="flex-1 py-3 bg-amber-600 hover:bg-amber-700 disabled:bg-slate-300 text-white rounded-xl font-black text-xs uppercase tracking-widest transition-all shadow-lg flex items-center justify-center gap-2 cursor-pointer"
              >
                <RotateCcw size={16} />
                <span>{isResettingLedger ? 'Mengosongkan...' : 'Ya, Kosongkan Buku Kas'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
