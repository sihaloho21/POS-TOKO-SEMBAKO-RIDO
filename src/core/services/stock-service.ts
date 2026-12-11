import { v4 as uuidv4 } from 'uuid';
import { db } from '../database';
import type { 
  Product, 
  StockMovement, 
  StockMovementType, 
  StockAdjustmentReason, 
  BusinessConflict 
} from '../types';
import { collection, getDocs, query, where } from 'firebase/firestore';
import { AuditEngine } from '../audit-engine';
import { firestoreDb, cloudUpdateDoc, cloudSetDoc } from '../firestore-realtime';
import { assertSessionRole } from '../utils/security-guard';

/**
 * Batch 3 Grup B — dedup peringatan fallback cache stok turunan.
 * getDerivedStock dipanggil di banyak jalur panas (validasi POS, opname,
 * integrity check), jadi satu produk hanya diperingatkan maks 1x per hari
 * per sesi agar audit log & notifikasi tidak dibanjiri entri duplikat.
 */
const cacheFallbackWarned = new Set<string>();

export function getMovementDelta(movement: { 
  movementType?: StockMovementType | string; 
  baseQty?: number; 
  qty?: number; 
  quantity?: number;
  type?: 'IN' | 'OUT' | string;
}): number {
  const rawBase = movement.baseQty ?? movement.qty ?? (movement.quantity !== undefined ? Math.abs(movement.quantity) : 0);
  const base = isNaN(rawBase) ? 0 : Math.abs(rawBase);

  const mType = (movement.movementType || '').toUpperCase();

  // Inflow types (Stock Tambah)
  if ([
    'OPENING_BALANCE',
    'PURCHASE_IN',
    'SALE_RETURN_IN',
    'BUNDLE_RETURN_COMPONENT_IN',
    'STOCK_OPNAME_IN',
    'ADJUSTMENT_IN',
    'VOID_REVERSAL_IN',
    'IN'
  ].includes(mType)) {
    return base;
  }

  // Outflow types (Stock Berkurang)
  if ([
    'SALE_OUT',
    'SALE',
    'BUNDLE_COMPONENT_OUT',
    'STOCK_OPNAME_OUT',
    'DAMAGED_OUT',
    'LOST_OUT',
    'EXPIRED_OUT',
    'FISH_DEAD_OUT',
    'ADJUSTMENT_OUT',
    'VOID_REVERSAL_OUT',
    'SUPPLIER_RETURN_OUT',
    'OUT'
  ].includes(mType)) {
    return -base;
  }

  if (mType === 'OTHER_VALIDATED_MOVEMENT') {
    return base;
  }

  // Fallback to legacy fields
  if (movement.type === 'IN') return base;
  if (movement.type === 'OUT') return -base;
  if (movement.quantity !== undefined && !isNaN(movement.quantity)) return movement.quantity;

  return 0;
}

export function isMovementIn(type: StockMovementType): boolean {
  return [
    'OPENING_BALANCE',
    'PURCHASE_IN',
    'SALE_RETURN_IN',
    'BUNDLE_RETURN_COMPONENT_IN',
    'STOCK_OPNAME_IN',
    'ADJUSTMENT_IN',
    'VOID_REVERSAL_IN'
  ].includes(type);
}

export interface RecordMovementParams {
  productId: string;
  movementType: StockMovementType;
  qty: number;
  unit: string;
  baseQty?: number;
  referenceId: string;
  transactionId?: string;
  segmentId?: 'WARUNG' | 'IKAN' | 'BUAH' | string;
  reason: string;
  costSnapshot?: number;
  userId?: string;
  deviceId?: string;
  timestamp?: string;
  allowNegative?: boolean;
  /**
   * Kunci idempotensi movement (Batch 2 Grup A). Satu uuid per percobaan
   * pencatatan; retry dengan key yang sama mengembalikan movement yang
   * sudah ada. Bila tidak dikirim, dibuat di recordMovement.
   */
  idempotencyKey?: string;
}

export interface StockShortage {
  productId: string;
  productName: string;
  requestedBaseQty: number;
  availableStock: number;
  shortageQty: number;
}

export class StockService {
  /**
   * Calculate derived stock balance for a product directly from the movement ledger.
   * Stock balance must be derived, never an arbitrary stock = stock + 1.
   * Automatically pulls missing cloud movements or reconciles legacy opening stock when ledger is empty.
   */
  static async getDerivedStock(productId: string): Promise<number> {
    let movements = await db.stockMovements
      .where('productId')
      .equals(productId)
      .toArray();

    // If local ledger has no movements for this product, check Cloud Firestore first when online
    if (movements.length === 0 && typeof navigator !== 'undefined' && navigator.onLine) {
      try {
        const pendingDeletes = await db.syncQueue
          .where('entityType')
          .equals('stockMovements')
          .toArray();
        const pendingDeleteIds = new Set(
          pendingDeletes
            .filter(q => q.status !== 'SYNCED' && q.action === 'DELETE')
            .map(q => String(q.entityId))
        );

        const q = query(collection(firestoreDb, 'stockMovements'), where('productId', '==', productId));
        const snap = await getDocs(q);
        if (!snap.empty) {
          const cloudMovements: StockMovement[] = [];
          snap.forEach((d) => {
            const data = d.data() as any;
            const stockMovementId = String(data.stockMovementId || d.id);
            if (pendingDeleteIds.has(stockMovementId) || pendingDeleteIds.has(d.id)) return;
            cloudMovements.push({
              ...data,
              id: d.id,
              stockMovementId
            });
          });
          if (cloudMovements.length > 0) {
            await db.stockMovements.bulkPut(cloudMovements).catch(() => {});
            movements = await db.stockMovements
              .where('productId')
              .equals(productId)
              .toArray();
          }
        }
      } catch (err) {
        console.warn(`Cloud stockMovements lookup notice for ${productId}:`, err);
      }
    }

    // Deduplicate movements by stockMovementId in case legacy sync created duplicate cloud doc IDs
    const seenIds = new Set<string>();
    const uniqueMovements: StockMovement[] = [];
    for (const m of movements) {
      const key = m.stockMovementId || `${m.referenceId}_${m.movementType}_${m.clientTimestamp || m.timestamp || ''}`;
      if (seenIds.has(key)) continue;
      seenIds.add(key);
      uniqueMovements.push(m);
    }

    // Read-only fallback when no ledger movements exist (never auto-creates records on read).
    // Batch 3 Grup B: fallback ke cache product.stock TIDAK BOLEH diam-diam —
    // nilai yang dikembalikan di sini bukan hasil hitung ledger, jadi dicatat
    // ke audit log dan diberi notifikasi WARNING yang terlihat di aplikasi.
    // Hanya bila cache > 0 (nilai fallback benar-benar dipakai); bila cache 0,
    // hasil 0 sama dengan ledger kosong sehingga tidak ada yang menyesatkan.
    if (uniqueMovements.length === 0) {
      const product = await db.products.get(productId);
      const cachedStock = Number(product?.stock || 0);
      if (product && product.productType !== 'BUNDLE' && cachedStock > 0) {
        void StockService.flagDerivedStockCacheFallback(productId, product.name, cachedStock);
        return Number(cachedStock.toFixed(4));
      }
      return 0;
    }

    let derived = 0;
    for (const m of uniqueMovements) {
      if (m.movementType) {
        derived += getMovementDelta(m);
      } else if (m.quantity !== undefined) {
        derived += m.quantity;
      }
    }

    return Number(derived.toFixed(4));
  }

  /**
   * Batch 3 Grup B: tandai pemakaian fallback cache pada getDerivedStock.
   * Audit log + notifikasi WARNING (terlihat di aplikasi, tersinkron ke cloud
   * via cloudSetDoc seperti flagStockShortageConflict). Fire-and-forget dan
   * tidak pernah throw — kegagalan pencatatan tidak boleh menggagalkan
   * pembacaan stok, dan pemanggilan ini bisa terjadi di dalam transaksi
   * Dexie lain sehingga AuditEngine.log wajib dibungkus try/catch.
   */
  private static async flagDerivedStockCacheFallback(
    productId: string,
    productName: string,
    cachedStock: number
  ): Promise<void> {
    try {
      const day = new Date().toISOString().slice(0, 10);
      const key = `${productId}:${day}`;
      if (cacheFallbackWarned.has(key)) return;
      cacheFallbackWarned.add(key);

      const timestamp = new Date().toISOString();
      await AuditEngine.log({
        userId: 'SYSTEM',
        role: 'SYSTEM',
        deviceId: 'device-1',
        action: 'DERIVED_STOCK_CACHE_FALLBACK',
        module: 'INVENTORY',
        referenceId: productId,
        after: {
          productId,
          productName,
          cachedStock,
          source: 'product.stock cache (ledger mutasi kosong)',
          warning:
            'Stok yang ditampilkan/dipakai BUKAN hasil hitung ledger mutasi stok, melainkan nilai cache lama. Lakukan opname / catat OPENING_BALANCE agar ledger menjadi sumber kebenaran.'
        },
        reason: 'Ledger mutasi stok kosong (lokal & cloud); stok turunan memakai cache product.stock.'
      });

      const notifId = `NOTIF_DERIVED_STOCK_${productId}_${day}`;
      await cloudSetDoc('notifications', notifId, {
        notificationId: notifId,
        severity: 'WARNING',
        referenceId: productId,
        message: `Perhatian Stok: ${productName} belum punya riwayat mutasi stok, jadi stok ${cachedStock} yang tampil berasal dari nilai cache lama (bukan hitungan ledger). Segera lakukan opname atau catat stok awal agar tercatat benar.`,
        isRead: false,
        createdAt: timestamp
      });
    } catch {
      // Pencatatan peringatan tidak boleh menggagalkan pembacaan stok.
    }
  }

  /**
   * Batch 3 Grup B: catat setiap koreksi product.stock hasil rekonsiliasi
   * ke audit log (before/after). Tidak pernah throw.
   */
  private static async auditStockCorrection(params: {
    productId: string;
    productName?: string;
    beforeStock: number;
    afterStock: number;
    source: string;
  }): Promise<void> {
    try {
      await AuditEngine.log({
        userId: 'SYSTEM',
        role: 'SYSTEM',
        deviceId: 'device-1',
        action: 'RECONCILE_PRODUCT_STOCK',
        module: 'INVENTORY',
        referenceId: params.productId,
        before: {
          productId: params.productId,
          productName: params.productName,
          cachedStock: params.beforeStock
        },
        after: {
          productId: params.productId,
          productName: params.productName,
          derivedStock: params.afterStock
        },
        reason: `Stok cache produk dikoreksi ke total turunan ledger mutasi stok (${params.source}).`
      });
    } catch {
      // Audit tidak boleh menggagalkan rekonsiliasi.
    }
  }

  /**
   * Batch 3 Grup B: kegagalan sinkronisasi cloud hasil rekonsiliasi stok
   * tidak lagi hanya console.warn — dicatat juga ke audit log agar terlihat
   * dan bisa ditindaklanjuti. Nilai lokal tetap memakai total turunan ledger.
   */
  private static reportCloudStockSyncFailure(productId: string, err: unknown): void {
    console.warn(`Cloud stock reconcile notice for ${productId}:`, (err as any)?.message || err);
    void AuditEngine.log({
      userId: 'SYSTEM',
      role: 'SYSTEM',
      deviceId: 'device-1',
      action: 'RECONCILE_PRODUCT_STOCK_CLOUD_FAILED',
      module: 'INVENTORY',
      referenceId: productId,
      after: { error: (err as any)?.message || String(err) },
      reason: 'Sinkronisasi stok hasil rekonsiliasi ke cloud gagal; nilai lokal tetap memakai total turunan ledger.'
    }).catch(() => {});
  }

  /**
   * Reconcile cached product.stock with the actual derived ledger total.
   * Batch 3 Grup B: hanya menulis bila benar-benar berbeda, dan setiap
   * penimpaan product.stock tercatat di audit log (bukan diam-diam).
   */
  static async reconcileProductStock(productId: string): Promise<number> {
    const derivedStock = await this.getDerivedStock(productId);
    const timestamp = new Date().toISOString();

    const product = await db.products.get(productId);
    const currentStock = Number(product?.stock || 0);
    if (Math.abs(derivedStock - currentStock) <= 0.001) {
      return derivedStock;
    }

    await db.products.update(productId, {
      stock: derivedStock,
      updatedAt: timestamp
    });

    await this.auditStockCorrection({
      productId,
      productName: product?.name,
      beforeStock: currentStock,
      afterStock: derivedStock,
      source: 'reconcileProductStock'
    });

    // Update cloud Firestore directly in background
    cloudUpdateDoc('products', productId, { stock: derivedStock }).catch(err => {
      this.reportCloudStockSyncFailure(productId, err);
    });

    return derivedStock;
  }

  /**
   * Repair any mismatches where product.stock differs from its movement ledger (e.g. after cloud sync).
   * Batch 3 Grup B: setiap koreksi tercatat di audit log (before/after),
   * dan kegagalan sync cloud juga diaudit — bukan hanya console.warn / catch kosong.
   */
  static async syncDerivedStocksToProducts(): Promise<number> {
    const products = await db.products.toArray();
    let updatedCount = 0;
    for (const p of products) {
      if (p.productType === 'BUNDLE') continue;
      const derived = await this.getDerivedStock(p.productId);
      const current = Number(p.stock || 0);
      if (Math.abs(derived - current) > 0.001) {
        await db.products.update(p.productId, {
          stock: derived,
          updatedAt: new Date().toISOString()
        });
        await this.auditStockCorrection({
          productId: p.productId,
          productName: p.name,
          beforeStock: current,
          afterStock: derived,
          source: 'syncDerivedStocksToProducts'
        });
        cloudUpdateDoc('products', p.productId, { stock: derived }).catch((err) => {
          this.reportCloudStockSyncFailure(p.productId, err);
        });
        updatedCount++;
      }
    }
    return updatedCount;
  }

  /**
   * Reconcile all products in the database.
   */
  static async reconcileAllProducts(): Promise<Record<string, number>> {
    const products = await db.products.toArray();
    const result: Record<string, number> = {};

    for (const p of products) {
      const derived = await this.reconcileProductStock(p.productId);
      result[p.productId] = derived;
    }

    return result;
  }

  /**
   * Cari movement yang sudah ada berdasarkan idempotencyKey (Batch 2 Grup A).
   * Cek tabel lokal dulu (index Dexie v15), lalu antrean sync.
   */
  private static async findMovementByIdempotencyKey(idempotencyKey: string): Promise<StockMovement | undefined> {
    try {
      const existing = await db.stockMovements.where('idempotencyKey').equals(idempotencyKey).first();
      if (existing) return existing;
    } catch {
      // Index belum ada (DB lama sebelum migrasi v15): fallback scan.
      const existing = await db.stockMovements
        .filter((m) => m.idempotencyKey === idempotencyKey)
        .first();
      if (existing) return existing;
    }
    const queued = await db.syncQueue
      .where('entityType')
      .equals('stockMovements')
      .filter((q) => q.status !== 'SYNCED' && q.payload?.idempotencyKey === idempotencyKey)
      .first();
    return queued?.payload as StockMovement | undefined;
  }

  /**
   * Record a validated stock movement. Single gateway for stock updates.
   */
  static async recordMovement(params: RecordMovementParams): Promise<StockMovement> {
    if (!Number.isFinite(params.qty) || params.qty <= 0) {
      throw new Error('Kuantitas pergerakan stok harus lebih besar dari 0.');
    }

    const product = await db.products.get(params.productId);
    if (!product) {
      throw new Error(`Produk dengan ID ${params.productId} tidak ditemukan.`);
    }

    // Idempotensi (Batch 2 Grup A): retry dengan key yang sama mengembalikan
    // movement yang sudah ada — tanpa movement ganda, tanpa audit ganda.
    const idempotencyKey = params.idempotencyKey?.trim() || uuidv4();
    const existingMovement = await this.findMovementByIdempotencyKey(idempotencyKey);
    if (existingMovement) {
      return existingMovement;
    }

    const timestamp = params.timestamp || new Date().toISOString();
    const unit = (params.unit || product.baseUnit || 'PCS').trim().toUpperCase();
    const normBase = (product.baseUnit || 'PCS').trim().toUpperCase();

    // Calculate baseQty
    let baseQty = params.baseQty !== undefined ? Number(params.baseQty) : Number(params.qty);
    if (!Number.isFinite(baseQty) || baseQty <= 0) {
      throw new Error('Kuantitas dasar pergerakan stok harus lebih besar dari 0.');
    }
    if (params.baseQty === undefined && unit !== normBase) {
      const conversion =
        product.conversionRules?.find(r => (r.toUnit || '').trim().toUpperCase() === unit && r.factor > 0) ||
        product.conversionRules?.find(
          r => (r.fromUnit || '').trim().toUpperCase() === unit && (r.toUnit || '').trim().toUpperCase() === normBase && r.factor > 0
        );
      if (!conversion) {
        throw new Error(
          `Satuan "${unit}" tidak terdaftar pada aturan konversi produk "${product.name}" (satuan dasar: ${normBase}).`
        );
      }
      baseQty = Number((params.qty * conversion.factor).toFixed(4));
    }

    const movementDelta = getMovementDelta({
      movementType: params.movementType,
      baseQty
    });

    const isDirectionIn = isMovementIn(params.movementType);
    const segmentId =
      params.segmentId ||
      (product.productType === 'FISH' ? 'IKAN' : product.productType === 'FRUIT' ? 'BUAH' : 'WARUNG');
    const deviceId = params.deviceId || 'device-1';
    const userId = params.userId || 'SYSTEM';

    // Pre-warm cloud movements BEFORE entering Dexie transaction (never run getDocs inside db.transaction)
    await this.getDerivedStock(params.productId);

    const costDoc = params.costSnapshot === undefined ? await db.productCosts.get(params.productId) : undefined;
    const resolvedCostSnapshot = params.costSnapshot !== undefined
      ? params.costSnapshot
      : (costDoc?.hpp ?? product.hpp ?? 0);

    const stockMovementId = uuidv4();
    const movement: StockMovement = {
      stockMovementId,
      productId: params.productId,
      referenceId: params.referenceId,
      transactionId: params.transactionId || params.referenceId,
      movementType: params.movementType,
      qty: Math.abs(params.qty),
      unit,
      baseQty,
      segmentId,
      clientTimestamp: timestamp,
      serverTimestamp: null,
      deviceId,
      userId,
      reason: params.reason,
      costSnapshot: resolvedCostSnapshot,
      createdAt: timestamp,
      idempotencyKey,

      // Legacy compatibility fields
      quantity: movementDelta,
      type: isDirectionIn ? 'IN' : 'OUT',
      referenceType: params.referenceId.startsWith('tx_') || params.transactionId ? 'TRANSACTION' : 'STOCK_ADJUSTMENT',
      timestamp
    };

    let derivedStock = 0;

    await db.transaction('rw', db.products, db.stockMovements, db.syncQueue, async () => {
      const txProduct = await db.products.get(params.productId);
      const localMovements = await db.stockMovements.where('productId').equals(params.productId).toArray();

      const seenIds = new Set<string>();
      const uniqueLocal: StockMovement[] = [];
      for (const m of localMovements) {
        const key = m.stockMovementId || `${m.referenceId}_${m.movementType}_${m.clientTimestamp || m.timestamp || ''}`;
        if (seenIds.has(key)) continue;
        seenIds.add(key);
        uniqueLocal.push(m);
      }

      let currentStock = 0;
      if (uniqueLocal.length === 0) {
        const cachedStock = Number(txProduct?.stock || 0);
        if (
          txProduct &&
          txProduct.productType !== 'BUNDLE' &&
          params.movementType !== 'OPENING_BALANCE' &&
          cachedStock > 0
        ) {
          currentStock = cachedStock;
        }
      } else {
        for (const m of uniqueLocal) {
          currentStock += m.movementType ? getMovementDelta(m) : Number(m.quantity || 0);
        }
      }
      currentStock = Number(currentStock.toFixed(4));

      derivedStock = Number((currentStock + movementDelta).toFixed(4));
      if (!isDirectionIn && !params.allowNegative && derivedStock < -0.0001) {
        throw new Error(
          `Stok ${product.name} tidak mencukupi (tersedia ${currentStock} ${normBase}, diminta keluar ${baseQty} ${normBase}).`
        );
      }

      await cloudSetDoc('stockMovements', stockMovementId, movement, { idempotencyKey });
      await cloudUpdateDoc('products', params.productId, {
        stock: derivedStock,
        updatedAt: timestamp
      });
    });

    // Audit log post-commit (uses crypto.subtle)
    await AuditEngine.log({
      userId,
      role: 'SYSTEM',
      deviceId,
      action: `STOCK_MOVEMENT_${params.movementType}`,
      module: 'INVENTORY',
      referenceId: stockMovementId,
      after: {
        productId: params.productId,
        productName: product.name,
        movementType: params.movementType,
        qty: params.qty,
        unit,
        baseQty,
        delta: movementDelta,
        newDerivedStock: derivedStock,
        reason: params.reason
      }
    });

    return movement;
  }

  /**
   * Process manual stock adjustment with required reasons.
   */
  static async recordAdjustment(params: {
    productId: string;
    adjustmentReason: StockAdjustmentReason | string;
    qty: number;
    unit?: string;
    direction: 'IN' | 'OUT';
    userId: string;
    role: string;
    deviceId?: string;
    notes?: string;
    isOwnerOverride?: boolean;
  }): Promise<StockMovement> {
    if (!Number.isFinite(params.qty) || params.qty <= 0) {
      throw new Error('Jumlah penyesuaian stok harus lebih besar dari 0.');
    }

    const actor = await assertSessionRole(
      ['OWNER'],
      params.userId,
      'Akses Ditolak: Hanya Owner yang diperbolehkan melakukan penyesuaian stok manual.'
    );
    if (params.isOwnerOverride && actor.role !== 'OWNER') {
      throw new Error('Akses Ditolak: Hanya OWNER yang diperbolehkan mengaktifkan override stok negatif.');
    }

    // Blokir penyesuaian manual selama Stock Opname aktif (Batch 7): stok
    // yang berubah di tengah opname akan mengacaukan selisih fisik vs
    // sistem. Pola sama seperti blokir checkout di transaction-engine.
    const activeOpname = await db.stockOpnames
      .filter((o) => o.status === 'DRAFT' || (o.status as string) === 'FINALIZING')
      .first();
    if (activeOpname) {
      throw new Error(
        `Penyesuaian stok ditolak: Sedang ada proses Stock Opname aktif (${activeOpname.opnameId.slice(-6).toUpperCase()}). Selesaikan opname terlebih dahulu agar stok tetap akurat.`
      );
    }

    const product = await db.products.get(params.productId);
    if (!product) throw new Error('Produk tidak ditemukan.');

    const unit = (params.unit || product.baseUnit || 'PCS').trim().toUpperCase();
    const normBase = (product.baseUnit || 'PCS').trim().toUpperCase();
    let baseQty = Math.abs(params.qty);
    if (unit !== normBase) {
      const conv =
        product.conversionRules?.find(r => (r.toUnit || '').trim().toUpperCase() === unit && r.factor > 0) ||
        product.conversionRules?.find(
          r => (r.fromUnit || '').trim().toUpperCase() === unit && (r.toUnit || '').trim().toUpperCase() === normBase && r.factor > 0
        );
      if (!conv) {
        throw new Error(
          `Satuan penyesuaian "${unit}" tidak terdaftar pada konversi produk "${product.name}" (satuan dasar: ${normBase}).`
        );
      }
      baseQty = Number((Math.abs(params.qty) * conv.factor).toFixed(4));
    }

    const currentStock = await this.getDerivedStock(params.productId);

    // Normal flow prevents negative stock
    if (params.direction === 'OUT' && currentStock - baseQty < -0.0001 && !params.isOwnerOverride) {
      throw new Error(
        `Penyesuaian stok ditolak: Stok tidak mencukupi. Stok saat ini ${currentStock} ${product.baseUnit}, permohonan keluar ${baseQty} ${product.baseUnit}. Memerlukan Owner override untuk kekurangan stok.`
      );
    }

    // Determine movementType
    let movementType: StockMovementType;
    if (params.direction === 'IN') {
      if (params.adjustmentReason === 'Kesalahan stok opname') {
        movementType = 'STOCK_OPNAME_IN';
      } else {
        movementType = 'ADJUSTMENT_IN';
      }
    } else {
      switch (params.adjustmentReason) {
        case 'Rusak':
          movementType = 'DAMAGED_OUT';
          break;
        case 'Hilang':
          movementType = 'LOST_OUT';
          break;
        case 'Kadaluarsa':
          movementType = 'EXPIRED_OUT';
          break;
        case 'Ikan mati/tidak layak jual':
          movementType = 'FISH_DEAD_OUT';
          break;
        case 'Kesalahan stok opname':
          movementType = 'STOCK_OPNAME_OUT';
          break;
        case 'Salah Input':
        case 'Lainnya':
        default:
          movementType = 'ADJUSTMENT_OUT';
          break;
      }
    }

    const referenceId = `adj_${uuidv4().slice(0, 8)}`;
    const fullReason = params.notes 
      ? `${params.adjustmentReason} - ${params.notes}`
      : params.adjustmentReason;

    const movement = await this.recordMovement({
      productId: params.productId,
      movementType,
      qty: Math.abs(params.qty),
      unit,
      baseQty,
      referenceId,
      reason: fullReason,
      userId: actor.userId,
      deviceId: params.deviceId || 'device-1',
      allowNegative: Boolean(params.isOwnerOverride)
    });

    // Check if adjustment created negative shortage with Owner override
    const newStock = await this.getDerivedStock(params.productId);
    if (newStock < 0) {
      await this.flagStockShortageConflict({
        productId: params.productId,
        productName: product.name,
        currentStock: newStock,
        userId: actor.userId,
        deviceId: params.deviceId || 'device-1',
        referenceId,
        reason: `Penyesuaian stok (${fullReason}) menyebabkan stok negatif: ${newStock} ${product.baseUnit}`
      });
    }

    return movement;
  }

  /**
   * Validate stock availability for sale items before processing transaction.
   * If normal flow: prevents negative stock.
   * If owner override: allows insufficient stock, but flags shortage as STOCK_PENDING_REVIEW.
   */
  static async validateSaleItems(
    items: { productId: string; quantity: number; unit?: string }[],
    allowInsufficientStock: boolean = false
  ): Promise<{
    valid: boolean;
    shortages: StockShortage[];
    error?: string;
  }> {
    const shortages: StockShortage[] = [];

    for (const item of items) {
      const product = await db.products.get(item.productId);
      if (!product) continue;

      // Skip bundles if components are checked separately
      if (product.productType === 'BUNDLE') {
        const bundle = await db.bundles.get(item.productId);
        if (bundle) {
          for (const comp of bundle.components) {
            const compId = comp.componentProductId || comp.productId;
            if (!compId) continue;
            const compProduct = await db.products.get(compId);
            if (!compProduct) continue;
            const qtyPerBundle = Number(comp.qtyPerBundle || comp.qty || 1);
            const compReqBaseQty = qtyPerBundle * item.quantity;
            const available = await this.getDerivedStock(compId);
            if (available < compReqBaseQty) {
              shortages.push({
                productId: compId,
                productName: `${compProduct.name} (Komponen Paket ${product.name})`,
                requestedBaseQty: compReqBaseQty,
                availableStock: available,
                shortageQty: compReqBaseQty - available
              });
            }
          }
        }
        continue;
      }

      let baseQty = item.quantity;
      const itemUnit = (item.unit || '').trim().toUpperCase();
      const baseUnit = (product.baseUnit || 'PCS').trim().toUpperCase();
      if (itemUnit && itemUnit !== baseUnit) {
        const conv =
          product.conversionRules?.find(r => (r.toUnit || '').trim().toUpperCase() === itemUnit && r.factor > 0) ||
          product.conversionRules?.find(
            r => (r.fromUnit || '').trim().toUpperCase() === itemUnit && (r.toUnit || '').trim().toUpperCase() === baseUnit && r.factor > 0
          );
        if (!conv) {
          throw new Error(
            `Satuan jual "${itemUnit}" tidak terdaftar pada konversi produk "${product.name}" (satuan dasar: ${baseUnit}).`
          );
        }
        baseQty = item.quantity * conv.factor;
      }

      const available = await this.getDerivedStock(item.productId);
      if (available < baseQty) {
        shortages.push({
          productId: item.productId,
          productName: product.name,
          requestedBaseQty: baseQty,
          availableStock: available,
          shortageQty: baseQty - available
        });
      }
    }

    if (shortages.length > 0 && !allowInsufficientStock) {
      const details = shortages
        .map(s => `${s.productName} (Sisa: ${s.availableStock}, Diminta: ${s.requestedBaseQty})`)
        .join(', ');
      return {
        valid: false,
        shortages,
        error: `Transaksi dibatalkan: Stok tidak mencukupi untuk ${details}. Hubungi Owner jika ingin mengaktifkan Override Penjualan Stok Kurang.`
      };
    }

    return {
      valid: true,
      shortages
    };
  }

  /**
   * If an Owner override produces shortage, log as STOCK_PENDING_REVIEW conflict.
   * If excessive shortage, flag for urgent owner approval.
   */
  static async flagStockShortageConflict(params: {
    productId: string;
    productName: string;
    currentStock: number;
    userId: string;
    deviceId: string;
    referenceId: string;
    reason: string;
  }): Promise<void> {
    const isExcessive = Math.abs(params.currentStock) >= 10;
    const conflictId = `conf_stock_${uuidv4().slice(0, 8)}`;
    const timestamp = new Date().toISOString();

    const conflict: BusinessConflict = {
      conflictId,
      type: 'STOCK_PENDING_REVIEW',
      entityType: 'products',
      entityId: params.productId,
      deviceId: params.deviceId,
      userId: params.userId,
      timestamp,
      details: {
        productName: params.productName,
        currentDerivedStock: params.currentStock,
        referenceId: params.referenceId,
        reason: params.reason,
        isExcessive,
        requiresOwnerApproval: isExcessive
      },
      status: 'PENDING'
    };

    await cloudSetDoc('conflicts', conflictId, conflict);

    // Create notification synced to cloud
    const notifId = `NOTIF_SHORTAGE_${params.productId}_${new Date().getTime()}`;
    await cloudSetDoc('notifications', notifId, {
      notificationId: notifId,
      severity: isExcessive ? 'URGENT' : 'WARNING',
      referenceId: conflictId,
      message: `Review Stok! Produk ${params.productName} memiliki shortage stok (${params.currentStock}). ${isExcessive ? 'Shortage berlebih memerlukan audit dan persetujuan Owner.' : 'Segera lakukan opname atau penerimaan barang.'}`,
      isRead: false,
      createdAt: timestamp
    });
  }

  /**
   * Multi-device offline oversell resolution:
   * Retains all original cashier transactions, flags excess as STOCK_CONFLICT.
   */
  static async handleOfflineOversellConflict(params: {
    productId: string;
    productName: string;
    excessShortage: number;
    transactionIds: string[];
    deviceId: string;
    userId: string;
  }): Promise<void> {
    const conflictId = `conf_oversell_${uuidv4().slice(0, 8)}`;
    const timestamp = new Date().toISOString();

    const conflict: BusinessConflict = {
      conflictId,
      type: 'STOCK_CONFLICT',
      entityType: 'products',
      entityId: params.productId,
      deviceId: params.deviceId,
      userId: params.userId,
      timestamp,
      details: {
        productName: params.productName,
        excessShortage: params.excessShortage,
        transactionIds: params.transactionIds,
        message: 'Multi-device offline oversell terdeteksi. Semua transaksi kasir dipertahankan; kekurangan stok dicatat untuk rekonsiliasi stok opname atau restock supplier.'
      },
      status: 'PENDING'
    };

    await cloudSetDoc('conflicts', conflictId, conflict);
  }
}
