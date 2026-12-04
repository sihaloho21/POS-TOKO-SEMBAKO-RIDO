import React, { useState, useMemo } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/core/database';
import { SupplierReturnService } from '@/core/services/supplier-return-service';
import { useAuthStore } from '@/core/auth-store';
import { useDeviceId } from '@/core/device-store';
import { useToastStore } from '@/core/toast-store';
import { 
  Undo2, 
  Search, 
  Trash2, 
  Package, 
  Plus,
  ArrowDownLeft,
  History
} from 'lucide-react';

import type { MoneyStorageId } from '@/core/types';

export default function SupplierReturn() {
  const { currentUser } = useAuthStore();
  const { addToast } = useToastStore();
  const deviceId = useDeviceId();
  const [selectedSupplierId, setSelectedSupplierId] = useState('');
  const [selectedPurchaseId, setSelectedPurchaseId] = useState('');
  const [selectedStorage, setSelectedStorage] = useState<MoneyStorageId>('WARUNG');
  const [productSearch, setProductSearch] = useState('');
  const [items, setItems] = useState<{ productId: string; name: string; quantity: number; unit: string; price: number }[]>([]);
  const [reason, setReason] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);

  const suppliers = useLiveQuery(() => db.suppliers.where('status').equals('ACTIVE').toArray());
  const products = useLiveQuery(() => db.products.where('status').equals('ACTIVE').toArray());
  const costs = useLiveQuery(() => db.productCosts.toArray());
  const purchases = useLiveQuery(() => db.purchases.orderBy('timestamp').reverse().toArray());
  const returnHistory = useLiveQuery(() => db.supplierReturns.orderBy('timestamp').reverse().toArray());

  const supplierPurchases = useMemo(() => {
    if (!selectedSupplierId || !purchases) return [];
    return purchases.filter(p => p.supplierId === selectedSupplierId && p.status !== 'CANCELLED');
  }, [selectedSupplierId, purchases]);

  const addItem = (product: any) => {
    if (items.find(i => i.productId === product.productId)) return;
    const hpp = costs?.find(c => c.productId === product.productId)?.hpp ?? product.hpp ?? 0;
    setItems([...items, { 
      productId: product.productId, 
      name: product.name, 
      quantity: 1, 
      unit: product.baseUnit, 
      price: hpp 
    }]);
  };

  const updateItem = (productId: string, field: string, value: any) => {
    setItems(items.map(i => i.productId === productId ? { ...i, [field]: value } : i));
  };

  const removeItem = (productId: string) => {
    setItems(items.filter(i => i.productId !== productId));
  };

  const handleSubmit = async () => {
    if (!selectedSupplierId || items.length === 0 || !currentUser) {
      addToast('Pilih supplier dan tambahkan item.', 'error');
      return;
    }

    for (const item of items) {
      if (!Number.isFinite(item.quantity) || item.quantity <= 0) {
        addToast(`Jumlah retur untuk "${item.name}" harus lebih dari 0.`, 'error');
        return;
      }
      if (!Number.isFinite(item.price) || item.price < 0) {
        addToast(`Harga refund untuk "${item.name}" tidak boleh negatif.`, 'error');
        return;
      }
    }

    setIsProcessing(true);
    try {
      await SupplierReturnService.processReturn({
        supplierId: selectedSupplierId,
        purchaseId: selectedPurchaseId || undefined,
        items,
        moneyStorageId: selectedStorage,
        userId: currentUser.userId,
        deviceId,
        reason
      });
      addToast('Retur supplier berhasil dicatat.', 'success');
      setItems([]);
      setSelectedPurchaseId('');
      setReason('');
    } catch (error: any) {
      addToast('Gagal mencatat retur: ' + (error?.message || 'Terjadi kesalahan'), 'error');
    } finally {
      setIsProcessing(false);
    }
  };

  return (
    <div className="space-y-8">
      <div className="flex justify-between items-center">
        <div>
          <h2 className="text-2xl font-black text-slate-900 uppercase tracking-tight">Retur Supplier</h2>
          <p className="text-slate-500 text-sm font-medium">Kembalikan stok ke supplier, potong hutang faktur, atau terima refund kas.</p>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
        {/* Config Section */}
        <div className="lg:col-span-1 space-y-6">
          <div className="bg-white p-6 rounded-3xl border border-slate-200 shadow-sm space-y-4">
            <div className="space-y-2">
              <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Pilih Supplier</label>
              <select 
                className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl font-bold text-slate-900 outline-none focus:ring-2 focus:ring-blue-500 transition-all"
                value={selectedSupplierId ?? ''}
                onChange={(e) => {
                  setSelectedSupplierId(e.target.value);
                  setSelectedPurchaseId('');
                }}
              >
                <option value="">-- Pilih Supplier --</option>
                {suppliers?.map(s => <option key={s.supplierId} value={s.supplierId}>{s.name}</option>)}
              </select>
            </div>

            {selectedSupplierId && (
              <div className="space-y-2">
                <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Faktur Referensi (Opsional)</label>
                <select
                  className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl font-bold text-slate-900 text-xs outline-none focus:ring-2 focus:ring-blue-500 transition-all"
                  value={selectedPurchaseId}
                  onChange={(e) => setSelectedPurchaseId(e.target.value)}
                >
                  <option value="">-- Retur Umum (Tanpa Link Faktur) --</option>
                  {supplierPurchases.map(p => (
                    <option key={p.purchaseId} value={p.purchaseId}>
                      #{p.invoiceNumber} ({p.status === 'PAID' ? 'Lunas' : 'Hutang'}) - Rp {p.total.toLocaleString('id-ID')}
                    </option>
                  ))}
                </select>
                <p className="text-[10px] text-slate-400 font-medium">
                  Jika faktur masih berstatus hutang/PayLater, nilai retur otomatis memotong sisa tagihan sebelum masuk kas.
                </p>
              </div>
            )}

            <div className="space-y-2">
              <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Penyimpanan Refund (Storage)</label>
              <div className="grid grid-cols-4 gap-2">
                {(['WARUNG', 'IKAN', 'BUAH', 'UANG_DIGITAL'] as const).map(s => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => setSelectedStorage(s)}
                    className={`py-2 rounded-lg text-[10px] font-black uppercase tracking-widest border transition-all ${
                      selectedStorage === s ? 'bg-blue-600 text-white border-blue-600 shadow-lg shadow-blue-200' : 'bg-white text-slate-400 border-slate-200 hover:border-slate-300'
                    }`}
                  >
                    {s === 'UANG_DIGITAL' ? 'DIGITAL' : s}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-2">
              <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Alasan Retur</label>
              <textarea 
                className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl font-bold text-slate-900 outline-none focus:ring-2 focus:ring-blue-500 transition-all min-h-[100px]"
                placeholder="Contoh: Barang rusak / expired..."
                value={reason ?? ''}
                onChange={(e) => setReason(e.target.value)}
              />
            </div>
          </div>

          <div className="bg-white p-6 rounded-3xl border border-slate-200 shadow-sm">
            <h4 className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-4">Cari Produk Untuk Diretur</h4>
            <div className="relative mb-4">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" size={16} />
              <input 
                type="text" 
                placeholder="Scan / Cari..." 
                value={productSearch ?? ''}
                onChange={(e) => setProductSearch(e.target.value)}
                className="w-full pl-10 pr-4 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold outline-none focus:bg-white focus:ring-2 focus:ring-blue-500" 
              />
            </div>
            <div className="space-y-2 max-h-[300px] overflow-y-auto custom-scrollbar pr-2">
              {products
                ?.filter(p => !productSearch || p.name.toLowerCase().includes(productSearch.toLowerCase()) || p.barcode.includes(productSearch) || (p.sku && p.sku.toLowerCase().includes(productSearch.toLowerCase())))
                .slice(0, 10)
                .map(p => (
                <button 
                  key={p.productId}
                  type="button"
                  onClick={() => addItem(p)}
                  className="w-full flex items-center justify-between p-3 bg-slate-50 rounded-xl hover:bg-blue-50 transition-colors group text-left"
                >
                  <div className="flex-1 min-w-0">
                    <p className="text-xs font-bold text-slate-900 uppercase truncate">{p.name}</p>
                    <p className="text-[10px] text-slate-400 font-bold uppercase tracking-widest">HPP: Rp {(costs?.find(c => c.productId === p.productId)?.hpp ?? p.hpp ?? 0).toLocaleString()}</p>
                  </div>
                  <Plus size={16} className="text-slate-300 group-hover:text-blue-500 transition-all" />
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Items Section */}
        <div className="lg:col-span-2 space-y-6">
          <div className="bg-white rounded-3xl border border-slate-200 shadow-sm overflow-hidden flex flex-col min-h-[500px]">
            <div className="p-6 border-b border-slate-100 flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 bg-amber-50 text-amber-600 rounded-xl flex items-center justify-center">
                  <Undo2 size={20} />
                </div>
                <h3 className="font-black text-slate-900 uppercase tracking-tight">Daftar Barang Retur</h3>
              </div>
              <p className="text-sm font-black text-blue-600 tabular-nums">
                Total Refund: Rp {items.reduce((acc, i) => acc + (i.quantity * i.price), 0).toLocaleString()}
              </p>
            </div>

            <div className="flex-1 overflow-y-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-slate-50/50 text-slate-400 text-[10px] uppercase tracking-widest font-black border-b border-slate-100">
                    <th className="px-6 py-4">Produk</th>
                    <th className="px-6 py-4 text-center">Jumlah</th>
                    <th className="px-6 py-4 text-right">Harga Refund</th>
                    <th className="px-6 py-4 text-right">Subtotal</th>
                    <th className="px-6 py-4"></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {items.map(item => {
                    const prod = products?.find(p => p.productId === item.productId);
                    const availableUnits = prod
                      ? Array.from(new Set([prod.baseUnit, ...(prod.saleUnits || []), ...(prod.conversionRules || []).map(r => r.toUnit), item.unit].filter(Boolean)))
                      : [item.unit];
                    return (
                      <tr key={item.productId} className="hover:bg-slate-50/50 transition-colors">
                        <td className="px-6 py-4">
                          <span className="text-xs font-bold text-slate-900 uppercase">{item.name}</span>
                        </td>
                        <td className="px-6 py-4 text-center">
                          <div className="flex items-center justify-center gap-2">
                            <input 
                              type="number"
                              min="0.01"
                              step="any"
                              className="w-16 px-2 py-1 bg-white border border-slate-200 rounded-lg text-xs font-black text-center"
                              value={item.quantity ?? 1}
                              onChange={(e) => updateItem(item.productId, 'quantity', Number(e.target.value))}
                            />
                            {availableUnits.length > 1 ? (
                              <select
                                value={item.unit}
                                onChange={(e) => updateItem(item.productId, 'unit', e.target.value)}
                                className="px-2 py-1 bg-slate-50 border border-slate-200 rounded-lg text-[10px] font-black text-slate-700 uppercase outline-none"
                              >
                                {availableUnits.map(u => (
                                  <option key={u} value={u}>{u}</option>
                                ))}
                              </select>
                            ) : (
                              <span className="text-[10px] font-black text-slate-400 uppercase">{item.unit}</span>
                            )}
                          </div>
                        </td>
                        <td className="px-6 py-4 text-right">
                          <input 
                            type="number"
                            min="0"
                            className="w-24 px-2 py-1 bg-white border border-slate-200 rounded-lg text-xs font-black text-right"
                            value={item.price ?? 0}
                            onChange={(e) => updateItem(item.productId, 'price', Number(e.target.value))}
                          />
                        </td>
                        <td className="px-6 py-4 text-right font-black text-slate-900 text-xs tabular-nums">
                          Rp {Math.round(item.quantity * item.price).toLocaleString()}
                        </td>
                        <td className="px-6 py-4 text-right">
                          <button type="button" onClick={() => removeItem(item.productId)} className="text-slate-300 hover:text-rose-500 transition-all"><Trash2 size={16} /></button>
                        </td>
                      </tr>
                    );
                  })}
                  {items.length === 0 && (
                    <tr>
                      <td colSpan={5} className="py-20 text-center">
                        <div className="flex flex-col items-center justify-center text-slate-300">
                          <Package size={48} className="mb-4 opacity-20" />
                          <p className="text-sm font-bold uppercase tracking-widest">Belum ada item ditambahkan</p>
                        </div>
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            <div className="p-8 border-t border-slate-100 bg-slate-50/30">
              <button 
                type="button"
                onClick={handleSubmit}
                disabled={isProcessing || items.length === 0}
                className="w-full py-4 bg-blue-600 text-white font-black uppercase tracking-[0.2em] rounded-2xl hover:bg-blue-500 shadow-xl shadow-blue-200 transition-all flex items-center justify-center gap-3 disabled:bg-slate-200 disabled:text-slate-400 disabled:shadow-none"
              >
                {isProcessing ? 'Memproses...' : 'Konfirmasi Retur Supplier'}
                <ArrowDownLeft size={20} />
              </button>
            </div>
          </div>

          {/* Riwayat Retur Supplier */}
          <div className="bg-white rounded-3xl border border-slate-200 shadow-sm overflow-hidden">
            <div className="p-6 border-b border-slate-100 flex items-center gap-3">
              <div className="w-9 h-9 bg-slate-100 text-slate-600 rounded-xl flex items-center justify-center">
                <History size={18} />
              </div>
              <div>
                <h3 className="font-black text-slate-900 text-sm uppercase tracking-tight">Riwayat Retur Supplier</h3>
                <p className="text-[10px] text-slate-400 font-bold uppercase tracking-wider">{returnHistory?.length || 0} Catatan Retur</p>
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-slate-50/50 text-slate-400 text-[10px] uppercase tracking-widest font-black border-b border-slate-100">
                    <th className="px-6 py-3">Tanggal</th>
                    <th className="px-6 py-3">Supplier / Faktur</th>
                    <th className="px-6 py-3">Alasan</th>
                    <th className="px-6 py-3 text-right">Potong Hutang</th>
                    <th className="px-6 py-3 text-right">Refund Kas</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {(!returnHistory || returnHistory.length === 0) ? (
                    <tr>
                      <td colSpan={5} className="px-6 py-8 text-center text-slate-400 font-bold uppercase text-[10px]">
                        Belum ada riwayat retur supplier
                      </td>
                    </tr>
                  ) : (
                    returnHistory.slice(0, 20).map(ret => (
                      <tr key={ret.returnId} className="hover:bg-slate-50/50">
                        <td className="px-6 py-3 font-bold text-slate-500">{new Date(ret.timestamp).toLocaleDateString('id-ID')}</td>
                        <td className="px-6 py-3">
                          <div className="font-black text-slate-900 uppercase">{suppliers?.find(s => s.supplierId === ret.supplierId)?.name || 'Supplier'}</div>
                          {ret.invoiceNumber && <div className="text-[10px] text-slate-400 font-bold">#{ret.invoiceNumber}</div>}
                        </td>
                        <td className="px-6 py-3 text-slate-600 font-medium max-w-xs truncate">{ret.reason || '-'}</td>
                        <td className="px-6 py-3 text-right font-black text-amber-600 tabular-nums">
                          Rp {(ret.payableReducedAmount || 0).toLocaleString('id-ID')}
                        </td>
                        <td className="px-6 py-3 text-right font-black text-emerald-600 tabular-nums">
                          Rp {(ret.cashRefundAmount || 0).toLocaleString('id-ID')}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

