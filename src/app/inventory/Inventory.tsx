import React, { useState } from 'react';
import { db } from '@/core/database';
import { useLiveQuery } from 'dexie-react-hooks';
import { useFirestoreCollection } from '@/core/firestore-realtime';
import { InventoryPredictionService, type InventoryPrediction } from '@/core/services/inventory-prediction-service';
import { 
  Package, 
  Search, 
  Plus, 
  Edit, 
  Trash2,
  AlertCircle,
  Weight,
  Tags,
  Download,
  Upload,
  History,
  Filter,
  QrCode,
  Barcode,
  TrendingUp,
  Calendar,
  RefreshCw,
  Flame,
  Scale,
  Camera,
  X,
  Layers,
  RotateCcw
} from 'lucide-react';
import { CameraBarcodeScanner } from '@/components/CameraBarcodeScanner';
import { useToastStore } from '@/core/toast-store';
import type { Product, ProductCost } from '@/core/types';
import { ProductService } from '@/core/services/product-service';
import { formatMultiUnitBreakdown } from '@/core/utils/unit-helper';
import { VisualUnitConversionHelper } from './VisualUnitConversionHelper';
import { ProductModal } from './ProductModal';
import { StockHistory } from './StockHistory';
import { StockAdjustmentModal } from './StockAdjustmentModal';
import { InventoryHeatmap } from './InventoryHeatmap';
import { ShelfTalkerModule } from './ShelfTalkerModule';
import { useAuthStore } from '@/core/auth-store';
import { DataResetService } from '@/core/services/data-reset-service';

import { QRLabelModal } from './QRLabelModal';
import { BulkBarcodeModal } from './BulkBarcodeModal';
import { ImportModal } from './ImportModal';
import { format } from 'date-fns';

export default function Inventory() {
  const { currentUser } = useAuthStore();
  const { addToast } = useToastStore();
  const isOwner = currentUser?.role === 'OWNER';

  const [currentTab, setCurrentTab] = useState<'MASTER' | 'PREDICTIONS' | 'HEATMAP' | 'SHELF_TALKERS'>('MASTER');
  const [search, setSearch] = useState('');
  const [isCameraScannerOpen, setIsCameraScannerOpen] = useState(false);
  
  const predictions = useLiveQuery(() => InventoryPredictionService.getPredictions(), []);
  const costs = useLiveQuery(() => isOwner ? db.productCosts.toArray() : Promise.resolve([] as ProductCost[]), [isOwner]);

  const [filterType, setFilterType] = useState<string>('ALL');
  const [filterStatus, setFilterStatus] = useState<string>('ALL');
  const [filterTag, setFilterTag] = useState<string>('ALL');
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isBulkBarcodeOpen, setIsBulkBarcodeOpen] = useState(false);
  const [isImportModalOpen, setIsImportModalOpen] = useState(false);
  const [editingProduct, setEditingProduct] = useState<Product | undefined>(undefined);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [isBulkPriceOpen, setIsBulkPriceOpen] = useState(false);
  const [isBulkDeleteModalOpen, setIsBulkDeleteModalOpen] = useState(false);
  const [isDeletingBulk, setIsDeletingBulk] = useState(false);
  const [bulkAdjustment, setBulkAdjustment] = useState({ percentage: 5, type: 'INCREASE' as 'INCREASE' | 'DECREASE' });
  const [viewingHistoryId, setViewingHistoryId] = useState<string | null>(null);
  const [viewingQRProduct, setViewingQRProduct] = useState<Product | null>(null);
  const [viewingConversionProduct, setViewingConversionProduct] = useState<Product | null>(null);
  const [isAdjustmentOpen, setIsAdjustmentOpen] = useState(false);
  const [adjustmentProductId, setAdjustmentProductId] = useState<string | undefined>(undefined);

  // Tag Assignment Modal State (Single or Multi SKU)
  const [tagModalTargetIds, setTagModalTargetIds] = useState<string[] | null>(null);
  const [tagModalInput, setTagModalInput] = useState('');
  const [tagModalToAdd, setTagModalToAdd] = useState<string[]>([]);
  const [tagModalToRemove, setTagModalToRemove] = useState<string[]>([]);
  const [isSavingTags, setIsSavingTags] = useState(false);

  // Inventory Reset State (Owner Only)
  const [showResetAllModal, setShowResetAllModal] = useState(false);
  const [resetConfirmWord, setResetConfirmWord] = useState('');
  const [keepOpeningBalance, setKeepOpeningBalance] = useState(true);
  const [isResetting, setIsResetting] = useState(false);
  
  const { data: cloudProducts } = useFirestoreCollection<Product>('products');
  const localProducts = useLiveQuery(() => db.products.toArray(), []);

  const rawProducts = React.useMemo(() => {
    if (cloudProducts && cloudProducts.length > 0) return cloudProducts;
    return localProducts || [];
  }, [cloudProducts, localProducts]);

  const availableTags = React.useMemo(() => {
    const tagCounts = new Map<string, number>();
    for (const p of rawProducts) {
      const normalized = ProductService.normalizeTags(p.tags);
      for (const tag of normalized) {
        tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
      }
    }
    return Array.from(tagCounts.entries())
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => a.tag.localeCompare(b.tag));
  }, [rawProducts]);

  const untaggedCount = React.useMemo(() => {
    return rawProducts.filter(p => ProductService.normalizeTags(p.tags).length === 0).length;
  }, [rawProducts]);

  React.useEffect(() => {
    if (filterTag !== 'ALL' && filterTag !== 'UNTAGGED' && !availableTags.some(t => t.tag === filterTag)) {
      setFilterTag('ALL');
    }
  }, [availableTags, filterTag]);

  const products = React.useMemo(() => {
    return rawProducts.filter(p => {
      const q = search.toLowerCase();
      const normalizedTags = ProductService.normalizeTags(p.tags);
      const matchesSearch = !search ||
        (p.name || '').toLowerCase().includes(q) || 
        (p.barcode || '').includes(search) || 
        !!(p.sku && p.sku.toLowerCase().includes(q)) ||
        normalizedTags.some(t => t.toLowerCase().includes(q)) ||
        Boolean(p.conversionRules && p.conversionRules.some(r => r.barcode && r.barcode.includes(search)));

      const matchesType = filterType === 'ALL' || p.productType === filterType;
      const matchesStatus = filterStatus === 'ALL' || p.status === filterStatus;
      const matchesTag = filterTag === 'ALL'
        || (filterTag === 'UNTAGGED' ? normalizedTags.length === 0 : normalizedTags.includes(filterTag));

      return matchesSearch && matchesType && matchesStatus && matchesTag;
    });
  }, [rawProducts, search, filterType, filterStatus, filterTag]);

  const costMap = React.useMemo(() => {
    const map = new Map<string, number>();
    costs?.forEach(c => map.set(c.productId, c.hpp));
    return map;
  }, [costs]);

  const selectedIdSet = React.useMemo(() => new Set(selectedIds), [selectedIds]);

  const selectedMasterProducts = React.useMemo(() => {
    if (selectedIdSet.size === 0) return [];
    const seen = new Set<string>();
    const result: Product[] = [];
    for (const p of rawProducts) {
      if (selectedIdSet.has(p.productId) && !seen.has(p.productId)) {
        seen.add(p.productId);
        result.push(p);
      }
    }
    return result;
  }, [rawProducts, selectedIdSet]);

  // Real-time Inventory Summary Statistics (Owner Only)
  const stats = React.useMemo(() => {
    if (!products) return { totalModal: 0, totalSkus: 0, totalUnits: 0, lowStockPercent: 0 };
    
    const totalSkus = products.length;
    let totalModal = 0;
    let totalUnits = 0;
    let lowStockCount = 0;

    products.forEach(p => {
      totalUnits += (p.stock || 0);
      if ((p.stock || 0) < (p.minimumStock || 0)) {
        lowStockCount++;
      }
      
      if (isOwner) {
        const productCost = costMap.get(p.productId) ?? p.hpp ?? 0;
        totalModal += (p.stock || 0) * productCost;
      }
    });

    const lowStockPercent = totalSkus > 0 ? (lowStockCount / totalSkus) * 100 : 0;

    return { totalModal, totalSkus, totalUnits, lowStockPercent };
  }, [products, costMap, isOwner]);

  const selectedWacSummary = React.useMemo(() => {
    if (!isOwner || selectedMasterProducts.length === 0) {
      return { skuCount: 0, totalModal: 0, hiddenInFilterCount: 0 };
    }
    let totalModal = 0;
    for (const p of selectedMasterProducts) {
      const productCost = costMap.get(p.productId) ?? p.hpp ?? 0;
      totalModal += (p.stock || 0) * productCost;
    }
    const visibleIdSet = new Set(products.map(p => p.productId));
    const hiddenInFilterCount = selectedMasterProducts.filter(p => !visibleIdSet.has(p.productId)).length;
    return {
      skuCount: selectedMasterProducts.length,
      totalModal,
      hiddenInFilterCount
    };
  }, [isOwner, selectedMasterProducts, costMap, products]);

  const allVisibleSelected = React.useMemo(() => {
    return Boolean(products && products.length > 0 && products.every(p => selectedIdSet.has(p.productId)));
  }, [products, selectedIdSet]);

  const toggleSelect = (id: string) => {
    setSelectedIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
  };

  const handleCameraScan = (scannedCode: string) => {
    if (!products) return;
    const match = products.find(p => 
      p.barcode === scannedCode || 
      (p.sku && p.sku === scannedCode) ||
      (p.conversionRules && p.conversionRules.some(r => r.barcode === scannedCode))
    );
    if (match) {
      setSearch(match.barcode || match.name);
      addToast(`Produk "${match.name}" ditemukan!`, 'success');
      setEditingProduct(match);
      setIsModalOpen(true);
    } else {
      setSearch(scannedCode);
      addToast(`Barcode "${scannedCode}" tidak ditemukan di inventaris.`, 'warning');
    }
  };

  const toggleSelectAll = () => {
    if (!products) return;
    if (allVisibleSelected) {
      const visibleIdSet = new Set(products.map(p => p.productId));
      setSelectedIds(prev => prev.filter(id => !visibleIdSet.has(id)));
    } else {
      setSelectedIds(prev => Array.from(new Set([...prev, ...products.map(p => p.productId)])));
    }
  };

  const handleBulkPriceAdjust = async () => {
    if (selectedIds.length === 0) return;
    try {
      await ProductService.bulkAdjustPrice(selectedIds, bulkAdjustment.percentage, bulkAdjustment.type);
      setIsBulkPriceOpen(false);
      setSelectedIds([]);
      addToast(`Berhasil menyesuaikan harga untuk ${selectedIds.length} produk.`, 'success');
    } catch (error) {
      console.error('Bulk adjustment failed:', error);
      addToast('Gagal melakukan penyesuaian harga massal.', 'error');
    }
  };

  const tagModalTargets = React.useMemo(() => {
    if (!tagModalTargetIds || tagModalTargetIds.length === 0) return [];
    const targetSet = new Set(tagModalTargetIds);
    return rawProducts.filter(p => targetSet.has(p.productId));
  }, [tagModalTargetIds, rawProducts]);

  const existingTagsOnTargets = React.useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of tagModalTargets) {
      for (const tag of ProductService.normalizeTags(p.tags)) {
        counts.set(tag, (counts.get(tag) || 0) + 1);
      }
    }
    return Array.from(counts.entries())
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => a.tag.localeCompare(b.tag));
  }, [tagModalTargets]);

  const openTagManager = (productIds: string[]) => {
    if (productIds.length === 0) return;
    setTagModalTargetIds(productIds);
    setTagModalInput('');
    setTagModalToAdd([]);
    setTagModalToRemove([]);
  };

  const handleStageTagAdd = (raw?: string) => {
    const parsed = ProductService.normalizeTags(raw ?? tagModalInput);
    if (parsed.length === 0) return;
    setTagModalToAdd(prev => ProductService.normalizeTags([...prev, ...parsed]));
    setTagModalToRemove(prev => prev.filter(t => !parsed.includes(t)));
    if (raw === undefined) setTagModalInput('');
  };

  const handleSaveTagChanges = async () => {
    if (!tagModalTargetIds || tagModalTargetIds.length === 0) return;
    const pendingAdd = ProductService.normalizeTags([...tagModalToAdd, ...ProductService.normalizeTags(tagModalInput)]);
    if (pendingAdd.length === 0 && tagModalToRemove.length === 0) {
      setTagModalTargetIds(null);
      return;
    }

    setIsSavingTags(true);
    try {
      const res = await ProductService.bulkUpdateTags({
        productIds: tagModalTargetIds,
        tagsToAdd: pendingAdd,
        tagsToRemove: tagModalToRemove,
        userId: currentUser?.userId || 'SYSTEM',
        role: currentUser?.role || 'OWNER'
      });
      addToast(`Tag berhasil diperbarui untuk ${res.updatedCount} produk/SKU.`, 'success');
      setTagModalTargetIds(null);
      setTagModalInput('');
      setTagModalToAdd([]);
      setTagModalToRemove([]);
    } catch (err: any) {
      addToast('Gagal memperbarui tag: ' + (err?.message || 'Terjadi kesalahan'), 'error');
    } finally {
      setIsSavingTags(false);
    }
  };

  const handleExport = async () => {
    try {
      await ProductService.exportToCSV();
      addToast('Berhasil mengekspor data produk ke CSV.', 'success');
    } catch (error) {
      console.error('Export failed:', error);
      addToast('Gagal mengekspor data.', 'error');
    }
  };

  const handleEdit = (product: Product) => {
    setEditingProduct(product);
    setIsModalOpen(true);
  };

  const handleAdd = () => {
    setEditingProduct(undefined);
    setIsModalOpen(true);
  };

  const [deletingProductId, setDeletingProductId] = useState<string | null>(null);

  const handleDelete = async (productId: string) => {
    setDeletingProductId(productId);
  };

  const confirmDelete = async () => {
    if (!deletingProductId) return;
    try {
      const res = await ProductService.deleteProduct(deletingProductId, currentUser?.userId);
      setSelectedIds(prev => prev.filter(id => id !== deletingProductId));
      addToast(
        res.mode === 'DEACTIVATED'
          ? 'Produk memiliki saldo/riwayat transaksi sehingga dinonaktifkan (status INACTIVE) agar pembukuan tetap aman.'
          : 'Produk berhasil dihapus permanen.',
        'success'
      );
    } catch (err: any) {
      addToast('Gagal menghapus produk: ' + err.message, 'error');
    } finally {
      setDeletingProductId(null);
    }
  };

  const selectedProducts = selectedMasterProducts;

  const confirmBulkDelete = async () => {
    if (selectedIds.length < 2) return;
    setIsDeletingBulk(true);
    try {
      const result = await ProductService.bulkDeleteProducts(
        selectedIds,
        currentUser?.userId || 'OWNER',
        currentUser?.role || 'OWNER'
      );
      const parts: string[] = [];
      if (result.deletedIds.length > 0) parts.push(`${result.deletedIds.length} dihapus permanen`);
      if (result.deactivatedIds.length > 0) parts.push(`${result.deactivatedIds.length} dinonaktifkan (punya riwayat stok)`);
      addToast(`Berhasil memproses ${result.successCount} produk (${parts.join(', ')}).`, 'success');
      setSelectedIds([]);
      setIsBulkDeleteModalOpen(false);
    } catch (err: any) {
      console.error('Bulk delete failed:', err);
      addToast('Gagal menghapus produk massal: ' + (err.message || 'Terjadi kesalahan'), 'error');
    } finally {
      setIsDeletingBulk(false);
    }
  };

  const handleToggleStatus = async (productId: string) => {
    try {
      await ProductService.toggleStatus(productId, currentUser?.userId);
    } catch (err: any) {
      addToast(err?.message || 'Gagal mengubah status produk.', 'error');
    }
  };

  const handleResetAll = async () => {
    if (!currentUser || !isOwner) return;
    if (resetConfirmWord !== 'RESET STOK') {
      addToast('Ketik "RESET STOK" persis untuk konfirmasi.', 'error');
      return;
    }

    setIsResetting(true);
    try {
      const res = await DataResetService.resetInventoryStock(
        keepOpeningBalance,
        currentUser.userId,
        currentUser.role,
        'LOCAL'
      );
      addToast(res.message, 'success');
      setShowResetAllModal(false);
      setResetConfirmWord('');
    } catch (err: any) {
      addToast(err.message || 'Gagal me-reset stok inventaris.', 'error');
    } finally {
      setIsResetting(false);
    }
  };

  return (
    <div className={`space-y-6 ${isOwner && currentTab === 'MASTER' && selectedWacSummary.skuCount > 0 ? 'pb-24' : ''}`}>
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h2 className="text-2xl font-black text-slate-900 uppercase tracking-tight">Manajemen Inventori</h2>
          <p className="text-slate-600 text-sm font-medium">Kelola master produk, stok, harga, dan konversi satuan.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {selectedIds.length > 0 && (
            <button
              type="button"
              onClick={() => openTagManager(selectedIds)}
              className="flex items-center gap-2 px-4 py-2 bg-blue-50 border border-blue-200 text-blue-700 rounded-xl font-bold text-xs uppercase tracking-widest hover:bg-blue-100 transition-all whitespace-nowrap cursor-pointer"
            >
              <Tags size={16} />
              Atur Tag ({selectedIds.length})
            </button>
          )}
          {selectedIds.length > 0 && (
            <button 
              onClick={() => setIsBulkPriceOpen(true)}
              className="flex items-center gap-2 px-4 py-2 bg-amber-500 text-white rounded-xl font-bold text-xs uppercase tracking-widest hover:bg-amber-600 transition-all shadow-lg shadow-amber-200 cursor-pointer"
            >
              <Filter size={18} />
              Penyesuaian Harga ({selectedIds.length})
            </button>
          )}
          {isOwner && selectedIds.length >= 2 && (
            <button 
              onClick={() => setIsBulkDeleteModalOpen(true)}
              className="flex items-center gap-2 px-4 py-2 bg-rose-600 hover:bg-rose-500 text-white rounded-xl font-bold text-xs uppercase tracking-widest transition-all shadow-lg shadow-rose-200 cursor-pointer"
              title="Hapus produk yang dipilih (minimal 2 produk)"
            >
              <Trash2 size={16} />
              Hapus Massal ({selectedIds.length})
            </button>
          )}
          <button 
            onClick={() => {
              setAdjustmentProductId(undefined);
              setIsAdjustmentOpen(true);
            }}
            className="flex items-center gap-2 px-4 py-2 bg-indigo-50 border border-indigo-200 text-indigo-700 rounded-xl font-bold text-xs uppercase tracking-widest hover:bg-indigo-100 transition-all shadow-xs cursor-pointer"
            title="Catat pergerakan stok manual (Rusak, Hilang, Kadaluarsa, dll)"
          >
            <Scale size={16} />
            Penyesuaian Stok
          </button>
          <button 
            onClick={handleExport}
            className="flex items-center gap-2 px-4 py-2 bg-white border border-slate-200 text-slate-700 rounded-xl font-bold text-xs uppercase tracking-widest hover:bg-slate-50 transition-all cursor-pointer"
          >
            <Download size={18} />
            Ekspor CSV
          </button>
          <button 
            onClick={() => setIsImportModalOpen(true)}
            className="flex items-center gap-2 px-4 py-2 bg-white border border-slate-200 text-slate-700 rounded-xl font-bold text-xs uppercase tracking-widest hover:bg-slate-50 transition-all cursor-pointer"
          >
            <Upload size={18} />
            Impor CSV
          </button>
          <button 
            onClick={() => setIsBulkBarcodeOpen(true)}
            className="flex items-center gap-2 px-4 py-2 bg-white border border-slate-200 text-slate-700 rounded-xl font-bold text-xs uppercase tracking-widest hover:bg-slate-50 transition-all cursor-pointer"
          >
            <Barcode size={18} />
            Cetak Barcode
          </button>
          {isOwner && (
            <button 
              onClick={() => {
                setResetConfirmWord('');
                setShowResetAllModal(true);
              }}
              className="flex items-center gap-2 px-4 py-2 bg-rose-50 border border-rose-200 text-rose-600 rounded-xl font-bold text-xs uppercase tracking-widest hover:bg-rose-100 transition-all shadow-xs cursor-pointer"
              title="Reset seluruh riwayat mutasi stok (Persiapan Rilis Resmi)"
            >
              <RotateCcw size={18} />
              Reset Stok
            </button>
          )}
          <button 
            onClick={handleAdd}
            className="flex items-center gap-2 px-6 py-2 bg-blue-600 text-white rounded-xl font-black text-xs uppercase tracking-widest hover:bg-blue-500 transition-all shadow-lg shadow-blue-200"
          >
            <Plus size={18} />
            Tambah Produk
          </button>
        </div>
      </div>

      {/* Inventory Summary Cards (Owner Only) */}
      {isOwner && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div className={`bg-white p-5 rounded-3xl border shadow-sm flex flex-col justify-between transition-all group ${
            selectedWacSummary.skuCount > 0
              ? 'border-blue-500 ring-1 ring-blue-500/20'
              : 'border-slate-200 hover:border-blue-500'
          }`}>
            <div className="flex items-center justify-between gap-2 mb-2">
              <span className="text-[10px] font-black text-slate-500 uppercase tracking-widest flex items-center gap-1.5">
                <Scale size={14} className="text-blue-600 shrink-0" />
                {selectedWacSummary.skuCount > 0 ? (
                  <span>Total Modal (WAC) · {selectedWacSummary.skuCount} SKU Dipilih</span>
                ) : (
                  <span>Total Modal (WAC)</span>
                )}
              </span>
              {selectedWacSummary.skuCount > 0 && (
                <button
                  type="button"
                  onClick={() => setSelectedIds([])}
                  className="text-[11px] font-bold text-blue-600 hover:text-blue-700 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Reset Pilihan
                </button>
              )}
            </div>
            <div>
              <span className="text-2xl font-black text-slate-900 tabular-nums">
                Rp {Math.round(selectedWacSummary.skuCount > 0 ? selectedWacSummary.totalModal : stats.totalModal).toLocaleString('id-ID')}
              </span>
              {selectedWacSummary.skuCount > 0 ? (
                <p className="text-[11px] text-slate-500 font-medium mt-1 tabular-nums">
                  Dari total tampil: Rp {Math.round(stats.totalModal).toLocaleString('id-ID')}
                  {selectedWacSummary.hiddenInFilterCount > 0 ? ` · ${selectedWacSummary.hiddenInFilterCount} di luar filter` : ''}
                </p>
              ) : (
                <p className="text-[10px] text-slate-400 font-medium mt-1 italic">* Stok Terkini × Harga Beli</p>
              )}
            </div>
          </div>

          <div className="bg-white p-5 rounded-3xl border border-slate-200 shadow-sm flex flex-col justify-between hover:border-indigo-500 transition-all">
            <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-2 flex items-center gap-1.5">
              <Package size={14} className="text-indigo-500" /> 
              Varian Produk
            </span>
            <div>
              <span className="text-2xl font-black text-slate-900 tabular-nums">
                {stats.totalSkus.toLocaleString()}
              </span>
              <p className="text-[10px] text-slate-400 font-medium mt-1 uppercase tracking-tight">Total SKU Terdaftar</p>
            </div>
          </div>

          <div className="bg-white p-5 rounded-3xl border border-slate-200 shadow-sm flex flex-col justify-between hover:border-emerald-500 transition-all">
            <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-2 flex items-center gap-1.5">
              <Layers size={14} className="text-emerald-500" /> 
              Volume Unit Fisik
            </span>
            <div>
              <span className="text-2xl font-black text-slate-900 tabular-nums">
                {stats.totalUnits.toLocaleString()}
              </span>
              <p className="text-[10px] text-slate-400 font-medium mt-1 uppercase tracking-tight">Akumulasi Seluruh Stok</p>
            </div>
          </div>

          <div className={`p-5 rounded-3xl border shadow-sm flex flex-col justify-between transition-all ${
            stats.lowStockPercent > 20 
              ? 'bg-rose-50 border-rose-200' 
              : stats.lowStockPercent > 0 
                ? 'bg-amber-50 border-amber-200' 
                : 'bg-white border-slate-200'
          }`}>
            <span className={`text-[10px] font-black uppercase tracking-widest mb-2 flex items-center gap-1.5 ${
              stats.lowStockPercent > 0 ? 'text-rose-600' : 'text-slate-400'
            }`}>
              <AlertCircle size={14} className={stats.lowStockPercent > 0 ? 'animate-pulse' : ''} /> 
              Alert Restock
            </span>
            <div>
              <span className={`text-2xl font-black tabular-nums ${
                stats.lowStockPercent > 20 
                  ? 'text-rose-700' 
                  : stats.lowStockPercent > 0 
                    ? 'text-amber-700' 
                    : 'text-slate-900'
              }`}>
                {stats.lowStockPercent.toFixed(1)}%
              </span>
              <p className={`text-[10px] font-medium mt-1 ${
                stats.lowStockPercent > 0 ? 'text-rose-600' : 'text-slate-400'
              }`}>
                Di bawah limit minimal
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Tab Navigation */}
      <div className="flex flex-wrap gap-3 sm:gap-4 border-b border-slate-200">
        <button 
          type="button"
          onClick={() => setCurrentTab('MASTER')}
          className={`pb-3.5 px-2 font-black text-xs uppercase tracking-widest transition-all relative cursor-pointer ${
            currentTab === 'MASTER' ? 'text-blue-600' : 'text-slate-500 hover:text-slate-800'
          }`}
        >
          Daftar Produk
          {currentTab === 'MASTER' && <div className="absolute bottom-0 left-0 right-0 h-1 bg-blue-600 rounded-t-full" />}
        </button>
        <button 
          type="button"
          onClick={() => setCurrentTab('PREDICTIONS')}
          className={`pb-3.5 px-2 font-black text-xs uppercase tracking-widest transition-all relative cursor-pointer ${
            currentTab === 'PREDICTIONS' ? 'text-blue-600' : 'text-slate-500 hover:text-slate-800'
          }`}
        >
          Prediksi Stok
          {currentTab === 'PREDICTIONS' && <div className="absolute bottom-0 left-0 right-0 h-1 bg-blue-600 rounded-t-full" />}
        </button>
        <button 
          type="button"
          onClick={() => setCurrentTab('HEATMAP')}
          className={`pb-3.5 px-2 font-black text-xs uppercase tracking-widest transition-all relative cursor-pointer ${
            currentTab === 'HEATMAP' ? 'text-blue-600' : 'text-slate-500 hover:text-slate-800'
          }`}
        >
          Pergerakan Stok
          {currentTab === 'HEATMAP' && <div className="absolute bottom-0 left-0 right-0 h-1 bg-blue-600 rounded-t-full" />}
        </button>
        <button 
          type="button"
          onClick={() => setCurrentTab('SHELF_TALKERS')}
          className={`pb-3.5 px-2 font-black text-xs uppercase tracking-widest transition-all relative cursor-pointer ${
            currentTab === 'SHELF_TALKERS' ? 'text-blue-600' : 'text-slate-500 hover:text-slate-800'
          }`}
        >
          Label Harga Rak
          {currentTab === 'SHELF_TALKERS' && <div className="absolute bottom-0 left-0 right-0 h-1 bg-blue-600 rounded-t-full" />}
        </button>
      </div>

      {currentTab === 'MASTER' ? (
        <div className="bg-white rounded-3xl border border-slate-200 shadow-sm overflow-hidden">
          <div className="p-4 border-b border-slate-100 bg-slate-50/50 space-y-3">
            {/* Row 1: Spacious Search Input + Camera Scan */}
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
              <div className="relative flex-1 min-w-0">
                <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-500" size={18} />
                <input 
                  type="text" 
                  placeholder="Cari SKU, barcode, nama produk, atau tag..."
                  className="w-full pl-10 pr-4 py-2.5 bg-white border border-slate-300 rounded-xl focus:ring-2 focus:ring-blue-500 outline-none text-sm font-semibold text-slate-900 placeholder:text-slate-500 shadow-sm"
                  value={search ?? ''}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
              <button
                type="button"
                onClick={() => setIsCameraScannerOpen(true)}
                className="min-h-[42px] px-4 py-2.5 bg-blue-600 hover:bg-blue-500 text-white rounded-xl text-xs font-black uppercase tracking-wider flex items-center justify-center gap-1.5 shadow-md shadow-blue-200 transition-all shrink-0 cursor-pointer whitespace-nowrap"
                title="Scan Barcode Kamera untuk Cari Produk"
              >
                <Camera size={16} />
                <span>Scan Kamera</span>
              </button>
            </div>

            {/* Row 2: Status & Category Filter Pills */}
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="flex flex-wrap bg-white border border-slate-200 rounded-xl p-1 shadow-sm">
                {[
                  { id: 'ALL', label: 'Semua' },
                  { id: 'ACTIVE', label: 'Aktif' },
                  { id: 'INACTIVE', label: 'Nonaktif' },
                ].map(status => (
                  <button
                    key={status.id}
                    type="button"
                    onClick={() => setFilterStatus(status.id)}
                    className={`px-3 py-1.5 text-[11px] font-black uppercase tracking-wider rounded-lg transition-all cursor-pointer ${
                      filterStatus === status.id ? 'bg-slate-900 text-white shadow-sm' : 'bg-transparent text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {status.label}
                  </button>
                ))}
              </div>
              <div className="flex flex-wrap bg-white border border-slate-200 rounded-xl p-1 shadow-sm">
                {[
                  { id: 'ALL', label: 'Semua' },
                  { id: 'SEMBAKO', label: 'Sembako' },
                  { id: 'FRUIT', label: 'Buah 🍎' },
                  { id: 'FISH', label: 'Ikan' },
                  { id: 'BUNDLE', label: 'Paket' },
                ].map(type => (
                  <button
                    key={type.id}
                    type="button"
                    onClick={() => setFilterType(type.id)}
                    className={`px-3 py-1.5 text-[11px] font-black uppercase tracking-wider rounded-lg transition-all cursor-pointer ${
                      filterType === type.id ? 'bg-blue-600 text-white shadow-sm' : 'bg-transparent text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {type.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Tag Filter Bar */}
          <div className="px-4 py-2.5 border-b border-slate-100 bg-white flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <span className="inline-flex items-center gap-1.5 text-[10px] font-black uppercase tracking-widest text-slate-500 shrink-0">
                <Tags size={13} className="text-blue-600" />
                Filter Tag:
              </span>

              <select
                aria-label="Filter produk berdasarkan tag"
                value={filterTag}
                onChange={(e) => setFilterTag(e.target.value)}
                className="px-3 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs font-bold text-slate-800 outline-none focus:ring-2 focus:ring-blue-500 cursor-pointer"
              >
                <option value="ALL">Semua Tag ({rawProducts.length})</option>
                {availableTags.map(({ tag, count }) => (
                  <option key={tag} value={tag}>
                    #{tag} ({count})
                  </option>
                ))}
                {untaggedCount > 0 && (
                  <option value="UNTAGGED">Tanpa Tag ({untaggedCount})</option>
                )}
              </select>

              {availableTags.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setFilterTag('ALL')}
                    className={`px-2.5 py-1 rounded-lg text-[10px] font-black uppercase tracking-wider border transition-colors whitespace-nowrap cursor-pointer ${
                      filterTag === 'ALL'
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    Semua
                  </button>
                  {availableTags.map(({ tag, count }) => {
                    const isActive = filterTag === tag;
                    return (
                      <button
                        key={tag}
                        type="button"
                        onClick={() => setFilterTag(isActive ? 'ALL' : tag)}
                        className={`px-2.5 py-1 rounded-lg text-[10px] font-black uppercase tracking-wider border transition-colors whitespace-nowrap cursor-pointer ${
                          isActive
                            ? 'bg-blue-600 text-white border-blue-600 shadow-xs'
                            : 'bg-blue-50/70 text-blue-700 border-blue-100 hover:bg-blue-100'
                        }`}
                      >
                        #{tag} <span className={isActive ? 'text-blue-100' : 'text-blue-400'}>({count})</span>
                      </button>
                    );
                  })}
                  {untaggedCount > 0 && (
                    <button
                      type="button"
                      onClick={() => setFilterTag(filterTag === 'UNTAGGED' ? 'ALL' : 'UNTAGGED')}
                      className={`px-2.5 py-1 rounded-lg text-[10px] font-bold uppercase tracking-wider border transition-colors whitespace-nowrap cursor-pointer ${
                        filterTag === 'UNTAGGED'
                          ? 'bg-slate-800 text-white border-slate-800'
                          : 'bg-slate-50 text-slate-500 border-slate-200 hover:bg-slate-100'
                      }`}
                    >
                      Tanpa Tag ({untaggedCount})
                    </button>
                  )}
                </div>
              )}

              {availableTags.length === 0 && rawProducts.length > 0 && (
                <span className="text-[11px] text-slate-400 font-medium">
                  Belum ada tag pada produk. Klik <strong className="text-slate-600">+ Tag</strong> di baris produk atau centang SKU lalu klik <strong className="text-slate-600">Atur Tag</strong>.
                </span>
              )}
            </div>

            {filterTag !== 'ALL' && (
              <button
                type="button"
                onClick={() => setFilterTag('ALL')}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold text-rose-600 hover:bg-rose-50 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <X size={13} />
                Reset Filter Tag
              </button>
            )}
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-slate-50/50 text-slate-400 text-[10px] uppercase tracking-widest font-black">
                  <th className="px-6 py-4">
                    <input 
                      type="checkbox" 
                      className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                      checked={allVisibleSelected}
                      onChange={toggleSelectAll}
                      aria-label="Pilih semua produk yang tampil"
                    />
                  </th>
                  <th className="px-2 py-4">Produk / SKU</th>
                  <th className="px-6 py-4">Tipe</th>
                  <th className="px-6 py-4">Harga Jual</th>
                  <th className="px-6 py-4">Stok (Base)</th>
                  <th className="px-6 py-4">Status</th>
                  <th className="px-6 py-4 text-right">Aksi</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {products && products.length > 0 ? products.map((product) => (
                  <React.Fragment key={product.productId}>
                    <tr className={`hover:bg-slate-50/50 transition-colors group ${selectedIds.includes(product.productId) ? 'bg-blue-50/30' : ''} ${viewingHistoryId === product.productId ? 'bg-slate-50' : ''}`}>
                      <td className="px-6 py-4">
                        <input 
                          type="checkbox" 
                          className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                          checked={selectedIds.includes(product.productId)}
                          onChange={() => toggleSelect(product.productId)}
                        />
                      </td>
                      <td className="px-2 py-4">
                        <div className="flex items-center gap-3">
                          <div className="w-10 h-10 bg-white border border-slate-100 rounded-xl flex items-center justify-center text-slate-400 shadow-sm">
                            {product.productType === 'FISH' ? <Weight size={20} /> : <Package size={20} />}
                          </div>
                          <div>
                            <p className="text-sm font-bold text-slate-900 uppercase tracking-tight">{product.name}</p>
                            <div className="flex flex-wrap items-center gap-1.5 mt-0.5">
                              <p className="text-[10px] text-slate-400 font-black tracking-widest uppercase">{product.sku || product.barcode}</p>
                              {ProductService.normalizeTags(product.tags).map(tag => (
                                <button
                                  key={tag}
                                  type="button"
                                  onClick={() => setFilterTag(prev => prev === tag ? 'ALL' : tag)}
                                  title={filterTag === tag ? `Hapus filter tag #${tag}` : `Filter inventori dengan tag #${tag}`}
                                  className={`text-[9px] font-black px-1.5 py-0.5 rounded border uppercase tracking-wider transition-colors cursor-pointer ${
                                    filterTag === tag
                                      ? 'bg-blue-600 text-white border-blue-600'
                                      : 'text-blue-700 bg-blue-50 border-blue-100 hover:bg-blue-100'
                                  }`}
                                >
                                  #{tag}
                                </button>
                              ))}
                              <button
                                type="button"
                                onClick={() => openTagManager([product.productId])}
                                title="Tambah / Ubah Tag untuk SKU ini"
                                className="text-[9px] font-bold text-slate-400 hover:text-blue-600 hover:bg-blue-50 px-1.5 py-0.5 rounded border border-dashed border-slate-200 hover:border-blue-300 transition-colors cursor-pointer"
                              >
                                + Tag
                              </button>
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="px-6 py-4">
                        <span className="text-[10px] font-black px-2 py-1 bg-blue-50 text-blue-600 rounded-md uppercase tracking-widest">
                          {product.productType}
                        </span>
                      </td>
                      <td className="px-6 py-4">
                        <p className="text-sm font-black text-slate-900 tabular-nums">
                          Rp {(product.normalPrice ?? 0).toLocaleString()}
                        </p>
                        <div className="flex items-center gap-2">
                          {isOwner && (
                            <p className="text-[10px] text-emerald-600 font-black uppercase tracking-widest">
                              WAC: Rp {(costs?.find(c => c.productId === product.productId)?.hpp ?? product.hpp ?? 0).toLocaleString()}
                            </p>
                          )}
                          {isOwner && product.priceAlertThreshold && (
                            <div className="flex items-center gap-1 text-[8px] font-black text-rose-500 bg-rose-50 px-1 py-0.5 rounded border border-rose-100" title={`Threshold: ${product.priceAlertThreshold}%`}>
                              <AlertCircle size={10} />
                              {product.priceAlertThreshold}% ALERT
                            </div>
                          )}
                        </div>
                      </td>
                      <td className="px-6 py-4">
                        <div className="flex flex-col">
                          <div className="flex items-center gap-2">
                            <span className={`text-sm font-black tabular-nums ${(product.stock ?? 0) < (product.minimumStock ?? 0) ? 'text-red-500' : 'text-slate-900'}`}>
                              {(product.stock ?? 0).toLocaleString()}
                            </span>
                            <span className="text-[10px] text-slate-400 uppercase font-black tracking-widest">{product.baseUnit}</span>
                            {(product.stock ?? 0) < (product.minimumStock ?? 0) && <AlertCircle size={14} className="text-red-500 animate-pulse" />}
                          </div>
                          {product.conversionRules && product.conversionRules.length > 0 && (
                            <button
                              type="button"
                              onClick={() => setViewingConversionProduct(product)}
                              className="text-[9px] font-bold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 hover:border-indigo-300 border border-indigo-100 px-2 py-0.5 rounded-md mt-1 w-fit shadow-2xs flex items-center gap-1.5 transition-all cursor-pointer text-left group/pill"
                              title="Klik untuk melihat visual rantai konversi satuan (misal: 1 Slop = 10 Bungkus = 200 Batang)"
                            >
                              <span>📦 {formatMultiUnitBreakdown(product.stock ?? 0, product.baseUnit, product.conversionRules)}</span>
                              <Layers size={10} className="text-indigo-400 group-hover/pill:text-indigo-700 shrink-0" />
                            </button>
                          )}
                        </div>
                      </td>
                      <td className="px-6 py-4">
                        <button 
                          onClick={() => handleToggleStatus(product.productId)}
                          className={`text-[10px] font-black px-2 py-0.5 rounded-full uppercase tracking-widest border transition-all hover:scale-105 active:scale-95 ${
                            product.status === 'ACTIVE' 
                              ? 'bg-emerald-50 text-emerald-600 border-emerald-100' 
                              : 'bg-red-50 text-red-600 border-red-100'
                          }`}
                        >
                          {product.status}
                        </button>
                      </td>
                      <td className="px-6 py-4 text-right">
                        <div className="flex items-center justify-end gap-1 sm:opacity-60 group-hover:opacity-100 transition-all">
                          {product.conversionRules && product.conversionRules.length > 0 && (
                            <button 
                              onClick={() => setViewingConversionProduct(product)}
                              className="p-2 text-slate-400 hover:text-indigo-600 transition-colors"
                              title="Lihat Visual Rantai Konversi Satuan"
                            >
                              <Layers size={18} />
                            </button>
                          )}
                          <button 
                            onClick={() => {
                              setAdjustmentProductId(product.productId);
                              setIsAdjustmentOpen(true);
                            }}
                            className="p-2 text-slate-400 hover:text-indigo-600 transition-colors"
                            title="Penyesuaian Stok (Stock Movement)"
                          >
                            <Scale size={18} />
                          </button>
                          <button 
                            onClick={() => setViewingHistoryId(viewingHistoryId === product.productId ? null : product.productId)}
                            className={`p-2 transition-colors ${viewingHistoryId === product.productId ? 'text-blue-600' : 'text-slate-400 hover:text-blue-600'}`}
                            title="Lihat Riwayat Stok"
                          >
                            <History size={18} />
                          </button>
                          <button 
                            onClick={() => setViewingQRProduct(product)}
                            className="p-2 text-slate-400 hover:text-blue-600 transition-colors"
                            title="Print QR Label"
                          >
                            <QrCode size={18} />
                          </button>
                          <button 
                            onClick={() => handleEdit(product)}
                            className="p-2 text-slate-400 hover:text-blue-600 transition-colors"
                          >
                            <Edit size={18} />
                          </button>
                          <button 
                            onClick={() => handleDelete(product.productId)}
                            className="p-2 text-slate-400 hover:text-red-600 transition-colors"
                          >
                            <Trash2 size={18} />
                          </button>
                        </div>
                      </td>
                    </tr>
                    {viewingHistoryId === product.productId && (
                      <tr>
                        <td colSpan={7} className="px-6 py-6 bg-slate-50/30">
                          <div className="max-w-4xl mx-auto">
                            <StockHistory productId={product.productId} />
                          </div>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                )) : (
                  <tr>
                    <td colSpan={7} className="px-6 py-16 text-center text-slate-400">
                      <Package size={40} className="mx-auto mb-3 text-slate-300" />
                      {rawProducts.length > 0 ? (
                        <>
                          <p className="text-sm font-black text-slate-600 uppercase tracking-tight">
                            Tidak Ada Produk Sesuai Filter
                          </p>
                          <p className="text-xs text-slate-400 mt-1 max-w-md mx-auto">
                            Tidak ada produk/SKU yang cocok dengan pencarian atau filter tag/status yang aktif.
                          </p>
                          <button
                            type="button"
                            onClick={() => {
                              setSearch('');
                              setFilterStatus('ALL');
                              setFilterType('ALL');
                              setFilterTag('ALL');
                            }}
                            className="mt-4 px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-bold cursor-pointer"
                          >
                            Reset Semua Filter
                          </button>
                        </>
                      ) : (
                        <>
                          <p className="text-sm font-black text-slate-600 uppercase tracking-tight">
                            Belum Ada Produk di Inventori
                          </p>
                          <p className="text-xs text-slate-400 mt-1 max-w-md mx-auto">
                            Daftar produk kosong. Tambahkan produk secara manual melalui tombol &quot;+ Tambah Produk&quot; atau gunakan fitur Import CSV.
                          </p>
                        </>
                      )}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      ) : currentTab === 'PREDICTIONS' ? (
        <div className="space-y-6">
          <div className="bg-white p-8 rounded-3xl border border-slate-200 shadow-sm relative overflow-hidden">
            <h3 className="font-black text-slate-900 uppercase tracking-tight mb-8 flex items-center gap-2">
              <TrendingUp size={20} className="text-blue-600" />
              Depletion & Reorder Suggestions
            </h3>
            
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-slate-50 text-slate-400 text-[10px] uppercase tracking-widest font-black">
                    <th className="px-6 py-4">Product</th>
                    <th className="px-6 py-4">Daily Burn Rate</th>
                    <th className="px-6 py-4">Estimated Outage</th>
                    <th className="px-6 py-4">Suggested Reorder</th>
                    <th className="px-6 py-4 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {predictions?.map(p => (
                    <tr key={p.productId} className="hover:bg-slate-50/50 transition-colors group">
                      <td className="px-6 py-4">
                        <p className="text-sm font-black text-slate-900 uppercase">{p.name}</p>
                      </td>
                      <td className="px-6 py-4">
                        <p className="text-xs font-bold text-slate-700 tabular-nums">
                          {p.dailyBurnRate} <span className="text-[10px] text-slate-400">units / day</span>
                        </p>
                      </td>
                      <td className="px-6 py-4">
                        <div className="flex flex-col">
                          <div className="flex items-center gap-2">
                            <span className={`text-xs font-black uppercase tracking-widest ${p.daysRemaining < 3 ? 'text-rose-600 animate-pulse' : p.daysRemaining < 7 ? 'text-amber-600' : 'text-emerald-600'}`}>
                              {p.daysRemaining > 365 ? '> 1 Year' : `${p.daysRemaining} Days Left`}
                            </span>
                            {p.daysRemaining < 3 && <AlertCircle size={14} className="text-rose-500" />}
                          </div>
                          <p className="text-[10px] text-slate-400 font-bold uppercase mt-0.5">
                            Approx {format(new Date(p.nextOutageDate), 'dd MMM yyyy')}
                          </p>
                        </div>
                      </td>
                      <td className="px-6 py-4">
                        <div className="inline-flex items-center gap-2 px-3 py-1 bg-blue-50 text-blue-600 rounded-lg border border-blue-100">
                          <Plus size={12} className="stroke-[3]" />
                          <span className="text-xs font-black tabular-nums">{p.suggestedReorderQty.toLocaleString()} Units</span>
                        </div>
                      </td>
                      <td className="px-6 py-4 text-right">
                        <button className="p-2 text-slate-400 hover:text-blue-600 transition-colors">
                          <RefreshCw size={18} />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : currentTab === 'HEATMAP' ? (
        <InventoryHeatmap />
      ) : (
        <ShelfTalkerModule />
      )}

      {isModalOpen && (
        <ProductModal 
          product={editingProduct} 
          onClose={() => setIsModalOpen(false)} 
        />
      )}

      {deletingProductId && (
        <div className="fixed inset-0 z-[150] flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm">
          <div className="bg-white w-full max-w-md rounded-3xl shadow-2xl p-6 space-y-4">
            <h3 className="text-lg font-black text-slate-900 uppercase tracking-tight">Hapus Produk?</h3>
            <p className="text-slate-600 text-xs font-medium">
              Apakah Anda yakin ingin menghapus produk ini? Riwayat stok dan transaksi tetap tersimpan untuk keperluan audit.
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setDeletingProductId(null)}
                className="px-4 py-2.5 text-slate-600 font-bold text-xs uppercase rounded-xl hover:bg-slate-100"
              >
                Batal
              </button>
              <button
                type="button"
                onClick={confirmDelete}
                className="px-5 py-2.5 bg-rose-600 hover:bg-rose-500 text-white font-black text-xs uppercase rounded-xl shadow-md shadow-rose-200"
              >
                Hapus Produk
              </button>
            </div>
          </div>
        </div>
      )}

      {isBulkPriceOpen && (
        <div className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm">
          <div className="bg-white w-full max-w-md rounded-3xl shadow-2xl overflow-hidden flex flex-col p-8">
            <h3 className="text-xl font-black text-slate-900 uppercase tracking-tight mb-4">Penyesuaian Harga Massal</h3>
            <p className="text-slate-500 text-sm mb-6 font-medium">Anda akan menyesuaikan harga untuk {selectedIds.length} produk yang dipilih.</p>
            
            <div className="space-y-4">
              <div className="flex gap-2 p-1 bg-slate-100 rounded-xl">
                <button 
                  onClick={() => setBulkAdjustment({ ...bulkAdjustment, type: 'INCREASE' })}
                  className={`flex-1 py-3 rounded-lg font-black text-[10px] uppercase tracking-widest transition-all ${
                    bulkAdjustment.type === 'INCREASE' ? 'bg-white text-emerald-600 shadow-sm' : 'text-slate-400'
                  }`}
                >
                  Naikkan (+)
                </button>
                <button 
                  onClick={() => setBulkAdjustment({ ...bulkAdjustment, type: 'DECREASE' })}
                  className={`flex-1 py-3 rounded-lg font-black text-[10px] uppercase tracking-widest transition-all ${
                    bulkAdjustment.type === 'DECREASE' ? 'bg-white text-rose-600 shadow-sm' : 'text-slate-400'
                  }`}
                >
                  Turunkan (-)
                </button>
              </div>

              <div className="space-y-2">
                <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Persentase (%)</label>
                <input 
                  type="number"
                  className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl focus:ring-2 focus:ring-blue-500 outline-none font-bold text-slate-900 tabular-nums shadow-sm"
                  value={bulkAdjustment.percentage ?? 0}
                  onChange={(e) => setBulkAdjustment({ ...bulkAdjustment, percentage: Number(e.target.value) })}
                />
              </div>
            </div>

            <div className="flex justify-end gap-3 mt-8">
              <button 
                onClick={() => setIsBulkPriceOpen(false)}
                className="px-6 py-3 text-slate-500 font-bold text-xs uppercase tracking-widest hover:bg-slate-50 rounded-xl transition-all"
              >
                Batal
              </button>
              <button 
                onClick={handleBulkPriceAdjust}
                className="px-8 py-3 bg-blue-600 text-white font-black text-xs uppercase tracking-widest rounded-xl hover:bg-blue-500 shadow-lg shadow-blue-200 transition-all"
              >
                Terapkan
              </button>
            </div>
          </div>
        </div>
      )}
      {viewingQRProduct && (
        <QRLabelModal 
          product={viewingQRProduct} 
          onClose={() => setViewingQRProduct(null)} 
        />
      )}
      {isBulkBarcodeOpen && (
        <BulkBarcodeModal 
          onClose={() => setIsBulkBarcodeOpen(false)} 
        />
      )}
      {isImportModalOpen && (
        <ImportModal 
          onClose={() => setIsImportModalOpen(false)} 
          onSuccess={() => {
            // No action needed, live query handles it
          }}
        />
      )}
      {isAdjustmentOpen && (
        <StockAdjustmentModal 
          initialProductId={adjustmentProductId}
          onClose={() => {
            setIsAdjustmentOpen(false);
            setAdjustmentProductId(undefined);
          }}
          onSuccess={() => {
            // Live queries handle updates
          }}
        />
      )}

      {/* Visual Unit Conversion Helper Modal */}
      {viewingConversionProduct && (
        <div className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm animate-fade-in">
          <div className="bg-white w-full max-w-xl rounded-3xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
            <div className="px-6 py-5 border-b border-slate-100 flex items-center justify-between bg-slate-50/70">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 bg-indigo-600 rounded-xl flex items-center justify-center text-white shadow-lg shadow-indigo-200">
                  <Layers size={20} />
                </div>
                <div>
                  <h3 className="text-base font-black text-slate-900 uppercase tracking-tight">
                    {viewingConversionProduct.name}
                  </h3>
                  <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">
                    Rantai Konversi Satuan & Kalkulator Multi-Unit
                  </p>
                </div>
              </div>
              <button 
                onClick={() => setViewingConversionProduct(null)} 
                className="p-2 text-slate-400 hover:text-slate-600 rounded-xl hover:bg-slate-100 transition-colors cursor-pointer"
              >
                <X size={20} />
              </button>
            </div>
            <div className="p-6 overflow-y-auto custom-scrollbar space-y-4">
              <VisualUnitConversionHelper
                baseUnit={viewingConversionProduct.baseUnit}
                basePrice={viewingConversionProduct.normalPrice}
                conversionRules={viewingConversionProduct.conversionRules}
              />
            </div>
          </div>
        </div>
      )}

      {/* Floating WAC & Selection Summary Bar (Owner Only, Active when >= 1 SKU selected) */}
      {isOwner && currentTab === 'MASTER' && selectedWacSummary.skuCount >= 1 && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-[100] w-[calc(100%-2rem)] max-w-3xl bg-slate-900 text-white px-4 py-2.5 rounded-2xl shadow-xl border border-slate-700/80 flex flex-wrap items-center justify-between gap-3 transition-all duration-200">
          <div className="flex items-center gap-4 min-w-0">
            <div className="min-w-0">
              <p className="text-[11px] font-medium text-slate-300 tabular-nums truncate">
                {selectedWacSummary.skuCount} SKU Dipilih
                {selectedWacSummary.hiddenInFilterCount > 0 ? ` · ${selectedWacSummary.hiddenInFilterCount} di luar filter` : ''}
              </p>
              <p className="text-base sm:text-lg font-black text-white font-mono tabular-nums tracking-tight whitespace-nowrap">
                Total Modal (WAC): Rp {Math.round(selectedWacSummary.totalModal).toLocaleString('id-ID')}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0 ml-auto">
            <button
              type="button"
              onClick={() => setSelectedIds([])}
              className="px-3 py-1.5 text-xs font-bold text-slate-300 hover:text-white rounded-lg hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Batal Pilih
            </button>
            <button
              type="button"
              onClick={() => openTagManager(selectedIds)}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-xs font-bold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Tags size={14} />
              <span>Atur Tag</span>
            </button>
            <button
              type="button"
              onClick={() => setIsBulkPriceOpen(true)}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-amber-500 hover:bg-amber-600 text-white rounded-lg text-xs font-bold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Filter size={14} />
              <span>Harga</span>
            </button>
            {selectedWacSummary.skuCount >= 2 && (
              <button
                type="button"
                onClick={() => setIsBulkDeleteModalOpen(true)}
                className="flex items-center gap-1.5 px-3.5 py-1.5 bg-rose-600 hover:bg-rose-500 text-white rounded-lg text-xs font-bold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Trash2 size={14} />
                <span>Hapus ({selectedWacSummary.skuCount})</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Single / Bulk Tag Manager Modal */}
      {tagModalTargetIds && tagModalTargetIds.length > 0 && (
        <div className="fixed inset-0 z-[150] flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm">
          <div className="bg-white w-full max-w-lg rounded-3xl shadow-2xl p-6 space-y-5 border border-slate-100">
            <div className="flex items-start justify-between gap-3 border-b border-slate-100 pb-4">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 bg-blue-50 border border-blue-100 rounded-xl flex items-center justify-center text-blue-600 shrink-0">
                  <Tags size={20} />
                </div>
                <div>
                  <h3 className="text-base font-black text-slate-900 uppercase tracking-tight">
                    Atur Tag Produk / SKU
                  </h3>
                  <p className="text-xs text-slate-500 font-medium">
                    {tagModalTargets.length === 1
                      ? `${tagModalTargets[0].name} (${tagModalTargets[0].sku || tagModalTargets[0].barcode})`
                      : `${tagModalTargets.length} produk/SKU dipilih sekaligus`}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setTagModalTargetIds(null)}
                className="p-1.5 text-slate-400 hover:text-slate-600 rounded-lg hover:bg-slate-100 cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            {/* Tambah Tag */}
            <div className="space-y-2.5">
              <label className="text-[10px] font-black text-slate-500 uppercase tracking-widest block">
                Tambahkan Tag Baru / Pilih Tag Tersedia
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  placeholder="Ketik tag (misal: PROMO, ROKOK, MINUMAN)..."
                  value={tagModalInput}
                  onChange={(e) => setTagModalInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ',') {
                      e.preventDefault();
                      handleStageTagAdd();
                    }
                  }}
                  className="flex-1 px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold uppercase outline-none focus:bg-white focus:ring-2 focus:ring-blue-500"
                />
                <button
                  type="button"
                  onClick={() => handleStageTagAdd()}
                  disabled={!tagModalInput.trim()}
                  className="px-4 py-2.5 bg-blue-600 hover:bg-blue-500 disabled:bg-slate-200 disabled:text-slate-400 text-white rounded-xl text-xs font-black uppercase whitespace-nowrap shrink-0 cursor-pointer"
                >
                  + Tambah
                </button>
              </div>

              {tagModalToAdd.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  <span className="text-[10px] font-bold text-emerald-700">Akan ditambahkan:</span>
                  {tagModalToAdd.map(tag => (
                    <span key={tag} className="inline-flex items-center gap-1 px-2.5 py-1 bg-emerald-50 text-emerald-700 border border-emerald-200 rounded-lg text-[10px] font-black uppercase">
                      + #{tag}
                      <button
                        type="button"
                        onClick={() => setTagModalToAdd(prev => prev.filter(t => t !== tag))}
                        className="hover:text-rose-600 cursor-pointer"
                      >
                        <X size={12} />
                      </button>
                    </span>
                  ))}
                </div>
              )}

              {availableTags.length > 0 && (
                <div className="pt-2 space-y-1.5">
                  <p className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">
                    Tag yang Sudah Ada di Inventori:
                  </p>
                  <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto">
                    {availableTags.map(({ tag }) => {
                      const alreadyStaged = tagModalToAdd.includes(tag);
                      return (
                        <button
                          key={tag}
                          type="button"
                          onClick={() => handleStageTagAdd(tag)}
                          disabled={alreadyStaged}
                          className={`px-2.5 py-1 rounded-lg text-[10px] font-bold uppercase border transition-colors whitespace-nowrap cursor-pointer ${
                            alreadyStaged
                              ? 'bg-emerald-50 text-emerald-600 border-emerald-200 opacity-60'
                              : 'bg-slate-50 hover:bg-blue-50 text-slate-600 hover:text-blue-700 border-slate-200 hover:border-blue-300'
                          }`}
                        >
                          + #{tag}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {/* Tag Saat Ini Pada Target (Untuk Dihapus Jika Perlu) */}
            {existingTagsOnTargets.length > 0 && (
              <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-2xl space-y-2">
                <p className="text-[10px] font-black text-slate-500 uppercase tracking-wider">
                  Tag Saat Ini (Klik × untuk Hapus dari {tagModalTargets.length === 1 ? 'Produk Ini' : 'SKU Terpilih'}):
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {existingTagsOnTargets.map(({ tag, count }) => {
                    const markedRemove = tagModalToRemove.includes(tag);
                    return (
                      <button
                        key={tag}
                        type="button"
                        onClick={() => {
                          setTagModalToRemove(prev =>
                            prev.includes(tag) ? prev.filter(t => t !== tag) : [...prev, tag]
                          );
                        }}
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[10px] font-black uppercase border transition-colors cursor-pointer ${
                          markedRemove
                            ? 'bg-rose-50 text-rose-600 border-rose-200 line-through'
                            : 'bg-white text-slate-700 border-slate-200 hover:border-rose-300 hover:text-rose-600'
                        }`}
                      >
                        <span>#{tag}{tagModalTargets.length > 1 ? ` (${count})` : ''}</span>
                        <X size={12} />
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                disabled={isSavingTags}
                onClick={() => setTagModalTargetIds(null)}
                className="px-4 py-2.5 text-slate-600 font-bold text-xs uppercase rounded-xl hover:bg-slate-100 cursor-pointer"
              >
                Batal
              </button>
              <button
                type="button"
                disabled={isSavingTags}
                onClick={handleSaveTagChanges}
                className="px-5 py-2.5 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white font-black text-xs uppercase rounded-xl shadow-md shadow-blue-200 cursor-pointer"
              >
                {isSavingTags ? 'Menyimpan...' : 'Simpan Tag'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bulk Delete Confirmation Modal (Active when >= 2 items selected) */}
      {isBulkDeleteModalOpen && selectedIds.length >= 2 && (
        <div className="fixed inset-0 z-[150] flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm animate-fade-in">
          <div className="bg-white w-full max-w-lg rounded-3xl shadow-2xl p-6 sm:p-8 space-y-5 border border-slate-100">
            <div className="flex items-start gap-4">
              <div className="w-12 h-12 bg-rose-50 border border-rose-100 rounded-2xl flex items-center justify-center text-rose-600 shrink-0">
                <Trash2 size={24} />
              </div>
              <div>
                <h3 className="text-lg font-black text-slate-900 uppercase tracking-tight">
                  Hapus {selectedIds.length} Produk Sekaligus?
                </h3>
                <p className="text-slate-500 text-xs font-medium mt-1 leading-relaxed">
                  Tindakan ini akan menghapus produk terpilih dari master inventaris dan sinkronisasi cloud. Riwayat transaksi kasir dan mutasi terdahulu tetap aman untuk kebutuhan pembukuan.
                </p>
              </div>
            </div>

            {/* List of products to be deleted */}
            <div className="bg-slate-50 border border-slate-200 rounded-2xl p-3 max-h-56 overflow-y-auto divide-y divide-slate-200/70">
              <div className="text-[10px] font-black uppercase tracking-wider text-slate-400 pb-2 px-1">
                Daftar Produk ({selectedIds.length} item):
              </div>
              {selectedProducts.map((p) => (
                <div key={p.productId} className="py-2 px-1 flex items-center justify-between text-xs">
                  <div className="min-w-0 pr-3">
                    <p className="font-bold text-slate-800 truncate uppercase">{p.name}</p>
                    <p className="text-[10px] text-slate-400 font-semibold">{p.sku || p.barcode} • {p.productType}</p>
                  </div>
                  <div className="text-right shrink-0">
                    <span className="font-bold text-slate-700 tabular-nums">Stok: {p.stock ?? 0}</span>
                    <span className="text-[10px] text-slate-400 ml-1">{p.baseUnit}</span>
                  </div>
                </div>
              ))}
            </div>

            <div className="flex justify-end gap-3 pt-2">
              <button
                type="button"
                disabled={isDeletingBulk}
                onClick={() => setIsBulkDeleteModalOpen(false)}
                className="px-5 py-2.5 text-slate-600 font-bold text-xs uppercase tracking-wider rounded-xl hover:bg-slate-100 transition-colors cursor-pointer"
              >
                Batal
              </button>
              <button
                type="button"
                disabled={isDeletingBulk}
                onClick={confirmBulkDelete}
                className="px-6 py-2.5 bg-rose-600 hover:bg-rose-500 disabled:bg-rose-300 text-white font-black text-xs uppercase tracking-wider rounded-xl shadow-lg shadow-rose-200 transition-all flex items-center gap-2 cursor-pointer"
              >
                {isDeletingBulk ? (
                  <>
                    <RefreshCw size={14} className="animate-spin" />
                    <span>Menghapus...</span>
                  </>
                ) : (
                  <>
                    <Trash2 size={14} />
                    <span>Ya, Hapus {selectedIds.length} Produk</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Camera Barcode Scanner for Inventory Lookup */}
      <CameraBarcodeScanner 
        isOpen={isCameraScannerOpen}
        onClose={() => setIsCameraScannerOpen(false)}
        onScan={handleCameraScan}
        title="Inventory Barcode Lookup"
        subtitle="Arahkan kamera ke barcode untuk membuka data produk"
        continuous={false}
        sampleBarcodes={products?.slice(0, 6).map(p => ({
          barcode: p.barcode,
          label: p.name.length > 16 ? p.name.slice(0, 16) + '...' : p.name
        })) || []}
      />

      {/* Inventory Reset Modal */}
      {showResetAllModal && (
        <div className="fixed inset-0 z-[200] bg-slate-950/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl max-w-md w-full p-6 shadow-2xl border border-rose-200 animate-in zoom-in-95">
            <h3 className="font-black text-rose-600 text-base uppercase tracking-tight mb-2">
              Reset Riwayat Mutasi Stok
            </h3>
            <p className="text-xs text-slate-600 mb-4 leading-relaxed">
              Tindakan ini untuk membersihkan data percobaan sebelum rilis resmi. Semua catatan mutasi stok akan dihapus.
            </p>

            <div className="space-y-4 mb-6">
              <label className="flex items-center gap-3 p-4 bg-slate-50 rounded-2xl border border-slate-100 cursor-pointer hover:bg-white transition-all">
                <input
                  type="checkbox"
                  checked={keepOpeningBalance}
                  onChange={(e) => setKeepOpeningBalance(e.target.checked)}
                  className="w-5 h-5 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                />
                <div>
                  <p className="text-xs font-black text-slate-900 uppercase">Pertahankan Stok Awal (Opening Balance)</p>
                  <p className="text-[10px] text-slate-500 font-medium">Jangan hapus saldo awal yang diinput saat tambah produk baru.</p>
                </div>
              </label>

              <div className="p-4 bg-rose-50 rounded-2xl border border-rose-100">
                <label className="text-[10px] font-black text-rose-800 uppercase tracking-widest block mb-2">
                  Ketik "RESET STOK" untuk konfirmasi:
                </label>
                <input
                  type="text"
                  value={resetConfirmWord}
                  onChange={(e) => setResetConfirmWord(e.target.value)}
                  placeholder="RESET STOK"
                  className="w-full bg-white border border-rose-200 rounded-xl px-3 py-2.5 text-sm font-black uppercase text-rose-700 tracking-widest focus:outline-none focus:ring-2 focus:ring-rose-400"
                />
              </div>
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  setShowResetAllModal(false);
                  setResetConfirmWord('');
                }}
                disabled={isResetting}
                className="flex-1 py-3 font-bold text-xs uppercase tracking-wider text-slate-500 hover:bg-slate-100 rounded-xl cursor-pointer"
              >
                Batal
              </button>
              <button
                type="button"
                onClick={handleResetAll}
                disabled={isResetting || resetConfirmWord !== 'RESET STOK'}
                className="flex-1 py-3 bg-rose-600 hover:bg-rose-500 text-white font-black text-xs uppercase tracking-wider rounded-xl shadow-lg shadow-rose-200 disabled:opacity-50 cursor-pointer"
              >
                {isResetting ? 'Mereset...' : 'Reset Sekarang'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
