import React, { useEffect, useMemo, useState } from 'react';
import {
  Apple,
  Eye,
  Fish,
  Layers,
  LayoutGrid,
  List,
  Minus,
  Package,
  Plus,
  Store,
  Weight,
} from 'lucide-react';
import type { ConsignmentItem, Customer, Product, TransactionItem } from '@/core/types';
import { PricingEngine } from '@/core/pricing-engine';
import { formatMultiUnitBreakdown, getProductAvailableUnits } from '@/core/utils/unit-helper';

interface POSProductCatalogProps {
  products: Product[];
  activeConsignments: ConsignmentItem[];
  bundleStocks: Record<string, number>;
  cart: TransactionItem[];
  selectedCustomer: Customer | null;
  transactionType: 'SALE' | 'GAJIAN';
  search: string;
  selectedCategoryTab: 'ALL' | 'FRUIT' | 'FISH' | 'BUNDLE' | 'SEMBAKO' | 'TITIPAN';
  onSelectCategoryTab: (tab: 'ALL' | 'FRUIT' | 'FISH' | 'BUNDLE' | 'SEMBAKO' | 'TITIPAN') => void;
  onAddToCart: (product: Product, qtyOrKg?: number, preferredUnit?: string) => void;
  onUpdateQuantity: (productId: string, delta: number, unit?: string) => void;
  onAddConsignmentToCart: (item: ConsignmentItem, qty?: number) => void;
  onInspectBundle: (bundleId: string, e?: React.MouseEvent) => void;
  onQuickAddMissingProduct: (barcodeOrQuery: string) => void;
}

const VIEW_MODE_STORAGE_KEY = 'pos_catalog_view_mode';

function isWeightedProduct(product: Product): boolean {
  return (
    product.productType === 'FISH' ||
    ((product.productType === 'FRUIT' || !product.productType) &&
      (product.baseUnit || '').toUpperCase() === 'KG')
  );
}

function ProductThumbnail({
  product,
  size = 'md',
}: {
  product: Product;
  size?: 'sm' | 'md';
}) {
  const [imgFailed, setImgFailed] = useState(false);
  const boxSize = size === 'sm' ? 'w-9 h-9 rounded-lg' : 'w-10 h-10 rounded-xl';
  const iconSize = size === 'sm' ? 18 : 20;

  useEffect(() => {
    setImgFailed(false);
  }, [product.photoUrl]);

  if (product.photoUrl && !imgFailed) {
    return (
      <img
        src={product.photoUrl}
        alt={product.name}
        referrerPolicy="no-referrer"
        onError={() => setImgFailed(true)}
        className={`${boxSize} object-cover border border-slate-200 bg-slate-50 shrink-0`}
      />
    );
  }

  const isFruit = product.productType === 'FRUIT' || product.categoryId === 'BUAH';
  const isFish = product.productType === 'FISH';
  const isBundle = product.productType === 'BUNDLE';

  if (isFruit) {
    return (
      <div
        className={`${boxSize} bg-emerald-50 border border-emerald-200/80 text-emerald-700 flex items-center justify-center shrink-0`}
      >
        <Apple size={iconSize} />
      </div>
    );
  }
  if (isFish) {
    return (
      <div
        className={`${boxSize} bg-sky-50 border border-sky-200/80 text-sky-700 flex items-center justify-center shrink-0`}
      >
        <Fish size={iconSize} />
      </div>
    );
  }
  if (isBundle) {
    return (
      <div
        className={`${boxSize} bg-indigo-50 border border-indigo-200/80 text-indigo-700 flex items-center justify-center shrink-0`}
      >
        <Layers size={iconSize} />
      </div>
    );
  }

  return (
    <div
      className={`${boxSize} bg-slate-100 border border-slate-200/80 text-slate-700 flex items-center justify-center shrink-0`}
    >
      <Package size={iconSize} />
    </div>
  );
}

function getCategoryLabel(product: Product): string {
  if (product.productType === 'BUNDLE') return 'Paket Bundling';
  if (product.productType === 'FISH') return 'Ikan Segar';
  if (product.productType === 'FRUIT' || product.categoryId === 'BUAH') return 'Buah Segar';
  return 'Sembako';
}

export function POSProductCatalog({
  products,
  activeConsignments,
  bundleStocks,
  cart,
  selectedCustomer,
  transactionType,
  search,
  selectedCategoryTab,
  onSelectCategoryTab,
  onAddToCart,
  onUpdateQuantity,
  onAddConsignmentToCart,
  onInspectBundle,
  onQuickAddMissingProduct,
}: POSProductCatalogProps) {
  const [viewMode, setViewMode] = useState<'grid' | 'list'>(() => {
    try {
      return localStorage.getItem(VIEW_MODE_STORAGE_KEY) === 'list' ? 'list' : 'grid';
    } catch {
      return 'grid';
    }
  });
  const [onlyInStock, setOnlyInStock] = useState(false);

  const handleViewModeChange = (mode: 'grid' | 'list') => {
    setViewMode(mode);
    try {
      localStorage.setItem(VIEW_MODE_STORAGE_KEY, mode);
    } catch {
      // Ignore storage quota / private mode issues
    }
  };

  const cartQtyMap = useMemo(() => {
    const map = new Map<string, { totalQty: number; items: TransactionItem[] }>();
    for (const item of cart) {
      const key = `${item.isConsignment ? 'consign:' : ''}${item.productId}`;
      const existing = map.get(key) || { totalQty: 0, items: [] };
      existing.totalQty = Number((existing.totalQty + item.quantity).toFixed(2));
      existing.items.push(item);
      map.set(key, existing);
    }
    return map;
  }, [cart]);

  const visibleProducts = useMemo(() => {
    if (!onlyInStock) return products;
    return products.filter((p) => {
      if (p.productType === 'BUNDLE') return (bundleStocks[p.productId] ?? 0) > 0;
      return (p.stock || 0) > 0;
    });
  }, [products, onlyInStock, bundleStocks]);

  const totalVisibleCount = visibleProducts.length + activeConsignments.length;

  const categoryTabs: Array<{
    id: 'ALL' | 'FRUIT' | 'FISH' | 'BUNDLE' | 'SEMBAKO' | 'TITIPAN';
    label: string;
  }> = [
    { id: 'ALL', label: 'Semua' },
    { id: 'SEMBAKO', label: 'Sembako' },
    { id: 'FRUIT', label: 'Buah Segar' },
    { id: 'FISH', label: 'Ikan Segar' },
    { id: 'BUNDLE', label: 'Paket Sembako' },
    { id: 'TITIPAN', label: 'Titipan' },
  ];

  return (
    <>
      {/* Category Filters & Catalog View Controls */}
      <div className="px-3.5 py-2.5 border-b border-slate-200 bg-white flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {categoryTabs.map((tab) => {
            const active = selectedCategoryTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => onSelectCategoryTab(tab.id)}
                className={`min-h-[36px] px-3 py-1.5 rounded-xl text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  active
                    ? tab.id === 'FRUIT'
                      ? 'bg-emerald-600 text-white shadow-xs'
                      : 'bg-blue-600 text-white shadow-xs'
                    : 'bg-slate-100 hover:bg-slate-200 text-slate-700'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2 ml-auto shrink-0">
          <span className="text-xs font-medium text-slate-500 tabular-nums hidden sm:inline">
            {totalVisibleCount} produk
          </span>

          <button
            type="button"
            onClick={() => setOnlyInStock((prev) => !prev)}
            className={`min-h-[36px] px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              onlyInStock
                ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
            }`}
            title="Sembunyikan produk yang stoknya habis"
          >
            {onlyInStock ? 'Stok Tersedia' : 'Semua Stok'}
          </button>

          <div
            className="flex items-center p-0.5 bg-slate-100 border border-slate-200 rounded-lg"
            role="group"
            aria-label="Mode tampilan katalog"
          >
            <button
              type="button"
              onClick={() => handleViewModeChange('grid')}
              aria-pressed={viewMode === 'grid'}
              className={`min-h-[32px] px-2.5 py-1 rounded-md text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap ${
                viewMode === 'grid'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
              title="Tampilan Kartu"
            >
              <LayoutGrid size={14} />
              <span className="hidden sm:inline">Kartu</span>
            </button>
            <button
              type="button"
              onClick={() => handleViewModeChange('list')}
              aria-pressed={viewMode === 'list'}
              className={`min-h-[32px] px-2.5 py-1 rounded-md text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap ${
                viewMode === 'list'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
              title="Tampilan Daftar"
            >
              <List size={14} />
              <span className="hidden sm:inline">Daftar</span>
            </button>
          </div>
        </div>
      </div>

      {/* Product Catalog Viewport */}
      <div className="flex-1 overflow-y-auto p-3.5 bg-slate-50/60 custom-scrollbar">
        {totalVisibleCount > 0 ? (
          viewMode === 'grid' ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4 gap-3">
              {visibleProducts.map((product) => {
                const isBundle = product.productType === 'BUNDLE';
                const isWeighted = isWeightedProduct(product);
                const availableUnits = getProductAvailableUnits(product);
                const baseUnitLabel = isWeighted ? 'KG' : product.baseUnit || 'PCS';
                const availableBundles = isBundle ? bundleStocks[product.productId] ?? 0 : 0;
                const numericStock = isBundle ? availableBundles : Number(product.stock || 0);
                const isOutOfStock = numericStock <= 0;
                const isLowStock =
                  !isOutOfStock && !isBundle && numericStock <= (product.minimumStock || 0);

                const activeBasePricing = PricingEngine.calculateItemPrice({
                  product,
                  customer: selectedCustomer || undefined,
                  transactionType,
                  unit: product.baseUnit || 'PCS',
                });

                const cartInfo = cartQtyMap.get(product.productId);
                const inCartQty = cartInfo?.totalQty || 0;
                const singleCartItem =
                  cartInfo && cartInfo.items.length === 1 ? cartInfo.items[0] : null;

                const tiers = (product.qtyPriceTiers || [])
                  .slice()
                  .sort((a, b) => a.qty - b.qty);

                return (
                  <div
                    key={product.productId}
                    role="button"
                    tabIndex={0}
                    onClick={() => onAddToCart(product)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onAddToCart(product);
                      }
                    }}
                    className={`group flex flex-col justify-between p-3.5 rounded-2xl border text-left transition-all cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
                      inCartQty > 0
                        ? 'bg-blue-50/40 border-blue-500 ring-1 ring-blue-500/20 shadow-xs'
                        : isOutOfStock
                          ? 'bg-slate-50 border-slate-200 hover:border-slate-300'
                          : 'bg-white border-slate-200 hover:border-blue-400 hover:shadow-sm'
                    }`}
                  >
                    {/* Top Row: Icon + Metadata + Cart/Stock Indicator */}
                    <div>
                      <div className="flex items-start justify-between gap-2.5 mb-2.5">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <ProductThumbnail product={product} />
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500 truncate">
                              <span>{getCategoryLabel(product)}</span>
                              <span aria-hidden="true">·</span>
                              <span className="font-semibold text-slate-600">{baseUnitLabel}</span>
                            </div>
                            <div className="mt-0.5 text-xs font-semibold tabular-nums">
                              {isOutOfStock ? (
                                <span className="text-rose-700">Stok Habis</span>
                              ) : isLowStock ? (
                                <span className="text-amber-700">
                                  Menipis: {formatMultiUnitBreakdown(product.stock, product.baseUnit, product.conversionRules)}
                                </span>
                              ) : isBundle ? (
                                <span className="text-indigo-700">
                                  Tersedia {availableBundles} paket
                                </span>
                              ) : (
                                <span
                                  className="text-slate-600 block truncate"
                                  title={`${product.stock} ${product.baseUnit}`}
                                >
                                  Stok:{' '}
                                  {formatMultiUnitBreakdown(
                                    product.stock,
                                    product.baseUnit,
                                    product.conversionRules
                                  )}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>

                        {inCartQty > 0 && (
                          <span className="text-xs font-bold text-blue-700 bg-blue-100/90 px-2 py-0.5 rounded-lg tabular-nums shrink-0">
                            {inCartQty}x
                          </span>
                        )}
                      </div>

                      {/* Product Title (up to 2 crisp readable lines) */}
                      <h3
                        className={`text-sm font-bold leading-snug line-clamp-2 min-h-[2.5rem] ${
                          isOutOfStock ? 'text-slate-600' : 'text-slate-900'
                        }`}
                        title={product.name}
                      >
                        {product.name}
                      </h3>
                    </div>

                    {/* Bottom Pricing + Quick Controls */}
                    <div className="mt-3 pt-2.5 border-t border-slate-100 space-y-2">
                      <div className="flex items-baseline justify-between gap-2">
                        <div className="flex items-baseline gap-1 flex-wrap">
                          <span className="text-base font-extrabold text-slate-900 tabular-nums">
                            Rp {activeBasePricing.price.toLocaleString('id-ID')}
                          </span>
                          <span className="text-xs font-medium text-slate-500">
                            /{baseUnitLabel.toLowerCase()}
                          </span>
                          {activeBasePricing.price < (product.normalPrice || 0) && (
                            <span className="text-xs text-slate-400 line-through tabular-nums ml-1">
                              Rp {(product.normalPrice || 0).toLocaleString('id-ID')}
                            </span>
                          )}
                          {activeBasePricing.price > (product.normalPrice || 0) && (
                            <span className="text-[11px] font-semibold text-amber-700 ml-1">
                              ({transactionType === 'GAJIAN' ? 'Tempo' : 'Reseller'})
                            </span>
                          )}
                        </div>

                        {isBundle && (
                          <button
                            type="button"
                            onClick={(e) => onInspectBundle(product.productId, e)}
                            className="min-h-[28px] px-2 py-1 text-xs font-semibold text-indigo-700 hover:bg-indigo-50 rounded-lg flex items-center gap-1 shrink-0 transition-colors cursor-pointer"
                            title="Lihat rincian isi paket"
                          >
                            <Eye size={13} />
                            <span>Isi</span>
                          </button>
                        )}
                      </div>

                      {/* Multi-unit quick buttons OR Qty Tiers OR Weighted/Inline Stepper */}
                      {availableUnits.length > 1 ? (
                        <div
                          className="flex flex-wrap gap-1.5"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {availableUnits.map((u) => {
                            const unitPricing = PricingEngine.calculateItemPrice({
                              product,
                              customer: selectedCustomer || undefined,
                              transactionType,
                              unit: u.unit,
                            });
                            const shouldWeighUnit = isWeighted && u.unit === baseUnitLabel;
                            return (
                              <button
                                key={u.unit}
                                type="button"
                                onClick={() =>
                                  shouldWeighUnit
                                    ? onAddToCart(product)
                                    : onAddToCart(product, 1, u.unit)
                                }
                                className="flex-1 min-w-[95px] min-h-[36px] px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-blue-600 text-slate-800 hover:text-white border border-slate-200 hover:border-blue-600 text-xs font-semibold transition-colors flex items-center justify-between gap-1.5 cursor-pointer"
                                title={
                                  shouldWeighUnit
                                    ? `Timbang ${u.unit} (Rp ${unitPricing.price.toLocaleString('id-ID')}/${u.unit})`
                                    : `Tambah 1 ${u.unit} (Rp ${unitPricing.price.toLocaleString('id-ID')})`
                                }
                              >
                                <span className="truncate">
                                  {shouldWeighUnit ? `Timbang ${u.unit}` : `+ ${u.unit}`}
                                </span>
                                <span className="tabular-nums font-bold shrink-0">
                                  Rp {unitPricing.price.toLocaleString('id-ID')}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      ) : isWeighted ? (
                        <div className="flex items-center justify-between text-xs font-semibold text-blue-700 bg-blue-50/80 border border-blue-200/70 rounded-xl px-3 py-2 group-hover:bg-blue-600 group-hover:text-white transition-colors">
                          <span className="flex items-center gap-1.5">
                            <Weight size={14} />
                            Timbang &amp; Tambah
                          </span>
                          <Plus size={15} />
                        </div>
                      ) : singleCartItem ? (
                        <div
                          className="flex items-center justify-between bg-white border border-blue-300 rounded-xl p-1"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            aria-label={`Kurangi ${product.name}`}
                            onClick={() =>
                              onUpdateQuantity(
                                product.productId,
                                -1,
                                singleCartItem.unit
                              )
                            }
                            className="min-w-[34px] min-h-[34px] flex items-center justify-center rounded-lg text-slate-700 hover:bg-rose-50 hover:text-rose-700 transition-colors cursor-pointer"
                          >
                            <Minus size={15} />
                          </button>
                          <span className="text-xs font-bold text-slate-900 tabular-nums px-2">
                            {singleCartItem.quantity} {singleCartItem.unit}
                          </span>
                          <button
                            type="button"
                            aria-label={`Tambah ${product.name}`}
                            onClick={() =>
                              onUpdateQuantity(
                                product.productId,
                                1,
                                singleCartItem.unit
                              )
                            }
                            className="min-w-[34px] min-h-[34px] flex items-center justify-center rounded-lg bg-blue-600 text-white hover:bg-blue-700 transition-colors cursor-pointer"
                          >
                            <Plus size={15} />
                          </button>
                        </div>
                      ) : (
                        <div className="flex items-center justify-between text-xs font-semibold text-slate-700 bg-slate-100/90 group-hover:bg-blue-600 group-hover:text-white rounded-xl px-3 py-2 transition-colors">
                          <span>Tambah ke Keranjang</span>
                          <Plus size={15} />
                        </div>
                      )}

                      {/* Optional Quantity Tier Quick-Add (e.g., 3 BATANG = Rp 5.000) */}
                      {tiers.length > 0 && (
                        <div
                          className="flex flex-wrap gap-1.5 pt-1"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {tiers.slice(0, 2).map((tier) => (
                            <button
                              key={`${tier.unit}-${tier.qty}`}
                              type="button"
                              onClick={() =>
                                onAddToCart(product, tier.qty, tier.unit)
                              }
                              className="min-h-[30px] px-2.5 py-1 rounded-lg bg-emerald-50 hover:bg-emerald-600 text-emerald-800 hover:text-white border border-emerald-200 hover:border-emerald-600 text-[11px] font-bold tabular-nums transition-colors cursor-pointer whitespace-nowrap"
                              title={`Tambah langsung ${tier.qty} ${tier.unit} seharga Rp ${tier.price.toLocaleString('id-ID')}`}
                            >
                              {tier.qty} {tier.unit} = Rp{' '}
                              {tier.price.toLocaleString('id-ID')}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}

              {/* Consignment (Titipan) Cards */}
              {activeConsignments.map((ci) => {
                const cartInfo = cartQtyMap.get(`consign:${ci.id}`);
                const inCartQty = cartInfo?.totalQty || 0;

                return (
                  <div
                    key={`consign-${ci.id}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => onAddConsignmentToCart(ci, 1)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onAddConsignmentToCart(ci, 1);
                      }
                    }}
                    className={`group flex flex-col justify-between p-3.5 rounded-2xl border text-left transition-all cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 ${
                      inCartQty > 0
                        ? 'bg-amber-50/60 border-amber-500 ring-1 ring-amber-500/20 shadow-xs'
                        : 'bg-white border-amber-200 hover:border-amber-500 hover:shadow-sm'
                    }`}
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2.5 mb-2.5">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <div className="w-10 h-10 rounded-xl bg-amber-50 border border-amber-200 text-amber-700 flex items-center justify-center shrink-0">
                            <Store size={20} />
                          </div>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 text-[11px] font-medium text-amber-800">
                              <span>Titipan</span>
                              <span aria-hidden="true">·</span>
                              <span>PCS</span>
                            </div>
                            <div className="mt-0.5 text-xs font-semibold text-slate-600 tabular-nums">
                              Stok: {ci.currentStock} PCS
                            </div>
                          </div>
                        </div>

                        {inCartQty > 0 && (
                          <span className="text-xs font-bold text-amber-900 bg-amber-200/80 px-2 py-0.5 rounded-lg tabular-nums shrink-0">
                            {inCartQty}x
                          </span>
                        )}
                      </div>

                      <h3
                        className="text-sm font-bold text-slate-900 leading-snug line-clamp-2 min-h-[2.5rem]"
                        title={ci.name}
                      >
                        {ci.name}
                      </h3>
                    </div>

                    <div className="mt-3 pt-2.5 border-t border-amber-100 space-y-2">
                      <div className="flex items-baseline gap-1">
                        <span className="text-base font-extrabold text-slate-900 tabular-nums">
                          Rp {ci.salePrice.toLocaleString('id-ID')}
                        </span>
                        <span className="text-xs font-medium text-slate-500">/pcs</span>
                      </div>
                      <div className="flex items-center justify-between text-xs font-semibold text-amber-900 bg-amber-50 group-hover:bg-amber-500 group-hover:text-slate-950 rounded-xl px-3 py-2 transition-colors">
                        <span>Tambah Titipan</span>
                        <Plus size={15} />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            /* Fast Compact List View */
            <div className="space-y-2">
              {visibleProducts.map((product) => {
                const isBundle = product.productType === 'BUNDLE';
                const isWeighted = isWeightedProduct(product);
                const availableUnits = getProductAvailableUnits(product);
                const baseUnitLabel = isWeighted ? 'KG' : product.baseUnit || 'PCS';
                const availableBundles = isBundle ? bundleStocks[product.productId] ?? 0 : 0;
                const numericStock = isBundle ? availableBundles : Number(product.stock || 0);
                const isOutOfStock = numericStock <= 0;

                const activeBasePricing = PricingEngine.calculateItemPrice({
                  product,
                  customer: selectedCustomer || undefined,
                  transactionType,
                  unit: product.baseUnit || 'PCS',
                });

                const cartInfo = cartQtyMap.get(product.productId);
                const inCartQty = cartInfo?.totalQty || 0;

                return (
                  <div
                    key={product.productId}
                    role="button"
                    tabIndex={0}
                    onClick={() => onAddToCart(product)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onAddToCart(product);
                      }
                    }}
                    className={`flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3 rounded-xl border transition-all cursor-pointer select-none ${
                      inCartQty > 0
                        ? 'bg-blue-50/40 border-blue-500'
                        : 'bg-white border-slate-200 hover:border-blue-400'
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <ProductThumbnail product={product} size="sm" />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <h3 className="text-sm font-bold text-slate-900 truncate">
                            {product.name}
                          </h3>
                          {inCartQty > 0 && (
                            <span className="text-xs font-bold text-blue-700 bg-blue-100 px-1.5 py-0.5 rounded tabular-nums shrink-0">
                              {inCartQty}x
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 text-xs text-slate-500 flex-wrap">
                          <span>{getCategoryLabel(product)}</span>
                          <span aria-hidden="true">·</span>
                          <span
                            className={
                              isOutOfStock ? 'text-rose-700 font-semibold' : 'text-slate-600'
                            }
                          >
                            {isOutOfStock
                              ? 'Stok Habis'
                              : isBundle
                                ? `Tersedia ${availableBundles} paket`
                                : `Stok: ${formatMultiUnitBreakdown(
                                    product.stock,
                                    product.baseUnit,
                                    product.conversionRules
                                  )}`}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div
                      className="flex items-center justify-between sm:justify-end gap-2.5 flex-wrap shrink-0"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {availableUnits.length > 1 ? (
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {availableUnits.map((u) => {
                            const unitPricing = PricingEngine.calculateItemPrice({
                              product,
                              customer: selectedCustomer || undefined,
                              transactionType,
                              unit: u.unit,
                            });
                            const shouldWeighUnit = isWeighted && u.unit === baseUnitLabel;
                            return (
                              <button
                                key={u.unit}
                                type="button"
                                onClick={() =>
                                  shouldWeighUnit
                                    ? onAddToCart(product)
                                    : onAddToCart(product, 1, u.unit)
                                }
                                className="min-h-[36px] px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-blue-600 text-slate-800 hover:text-white border border-slate-200 hover:border-blue-600 text-xs font-semibold tabular-nums transition-colors cursor-pointer whitespace-nowrap"
                              >
                                {shouldWeighUnit ? `Timbang ${u.unit}` : `+ ${u.unit}`} · Rp{' '}
                                {unitPricing.price.toLocaleString('id-ID')}
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                        <>
                          <div className="text-left sm:text-right">
                            <span className="text-sm font-extrabold text-slate-900 tabular-nums">
                              Rp {activeBasePricing.price.toLocaleString('id-ID')}
                            </span>
                            <span className="text-xs text-slate-500 ml-1">
                              /{baseUnitLabel.toLowerCase()}
                            </span>
                          </div>

                          {isBundle && (
                            <button
                              type="button"
                              onClick={(e) => onInspectBundle(product.productId, e)}
                              className="min-h-[36px] px-2.5 py-1 rounded-lg border border-indigo-200 text-indigo-700 hover:bg-indigo-50 text-xs font-semibold flex items-center gap-1 cursor-pointer"
                            >
                              <Eye size={13} />
                              Isi
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => onAddToCart(product)}
                            className="min-h-[36px] px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
                          >
                            {isWeighted ? <Weight size={14} /> : <Plus size={14} />}
                            <span>{isWeighted ? 'Timbang' : 'Tambah'}</span>
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}

              {activeConsignments.map((ci) => {
                const cartInfo = cartQtyMap.get(`consign:${ci.id}`);
                const inCartQty = cartInfo?.totalQty || 0;
                return (
                  <div
                    key={`consign-list-${ci.id}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => onAddConsignmentToCart(ci, 1)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onAddConsignmentToCart(ci, 1);
                      }
                    }}
                    className={`flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3 rounded-xl border transition-all cursor-pointer select-none ${
                      inCartQty > 0
                        ? 'bg-amber-50/60 border-amber-500'
                        : 'bg-white border-amber-200 hover:border-amber-500'
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <div className="w-9 h-9 rounded-lg bg-amber-50 border border-amber-200 text-amber-700 flex items-center justify-center shrink-0">
                        <Store size={18} />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <h3 className="text-sm font-bold text-slate-900 truncate">
                            {ci.name}
                          </h3>
                          {inCartQty > 0 && (
                            <span className="text-xs font-bold text-amber-900 bg-amber-200 px-1.5 py-0.5 rounded tabular-nums shrink-0">
                              {inCartQty}x
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-slate-600 tabular-nums">
                          Titipan · Stok: {ci.currentStock} PCS
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center justify-between sm:justify-end gap-3 shrink-0">
                      <span className="text-sm font-extrabold text-slate-900 tabular-nums">
                        Rp {ci.salePrice.toLocaleString('id-ID')}{' '}
                        <span className="text-xs font-normal text-slate-500">/pcs</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => onAddConsignmentToCart(ci, 1)}
                        className="min-h-[36px] px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-600 text-slate-950 text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <Plus size={14} />
                        <span>Tambah</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )
        ) : (
          <div className="flex flex-col items-center justify-center h-full min-h-[260px] text-center p-8 text-slate-600">
            <Package size={44} className="mb-2.5 text-slate-400" />
            <p className="font-bold text-sm text-slate-800">Produk tidak ditemukan</p>
            <p className="text-xs text-slate-600 mt-1">
              {onlyInStock
                ? 'Tidak ada produk dengan stok tersedia pada kategori/pencarian ini.'
                : 'Coba ubah kata kunci pencarian atau pilih kategori lain.'}
            </p>
            {onlyInStock && (
              <button
                type="button"
                onClick={() => setOnlyInStock(false)}
                className="mt-3 px-4 py-2 bg-slate-900 text-white rounded-xl text-xs font-semibold hover:bg-slate-800 cursor-pointer"
              >
                Tampilkan Semua Stok
              </button>
            )}
            {search.trim() && (
              <button
                type="button"
                onClick={() => onQuickAddMissingProduct(search)}
                className="mt-2.5 px-4 py-2 bg-emerald-600 text-white rounded-xl text-xs font-bold hover:bg-emerald-500 shadow-xs cursor-pointer"
              >
                + Daftarkan &quot;{search}&quot; Sekarang
              </button>
            )}
          </div>
        )}
      </div>
    </>
  );
}
