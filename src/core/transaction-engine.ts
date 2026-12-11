import { v4 as uuidv4 } from 'uuid';
import { db } from './database';
import { cloudSetDoc, cloudUpdateDoc } from './firestore-realtime';
import type {
  Transaction,
  TransactionItem,
  StockMovement,
  FinanceEvent,
  Receivable,
  Product,
  MoneyStorageId,
  StockMovementType,
  BusinessConflict,
} from './types';
import { addDays } from 'date-fns';
import { AuditEngine } from './audit-engine';
import { LoyaltyEngine } from './loyalty-engine';
import { LoyaltySettingsService } from './services/loyalty-settings-service';
import { StockService, getMovementDelta, isMovementIn } from './services/stock-service';
import { ProductService } from './services/product-service';
import { BundleService } from './services/bundle-service';
import { PricingEngine } from './pricing-engine';
import { StoreStatusService } from './services/store-status-service';
import { FinanceService } from './services/finance-service';
import { PerformanceTracker } from './services/performance-tracker';
import { calculateGajianDueDate } from './utils/gajian-tempo';
import { assertSessionRole, assertOwnerSession } from './utils/security-guard';
import { getLocalDateString } from './utils/date-helper';

interface PendingMovementAudit {
  stockMovementId: string;
  userId: string;
  role: string;
  deviceId: string;
  productId: string;
  productName: string;
  movementType: StockMovementType;
  qty: number;
  unit: string;
  baseQty: number;
  delta: number;
  newDerivedStock: number;
  reason: string;
}

interface PendingShortageConflict {
  productId: string;
  productName: string;
  currentStock: number;
  userId: string;
  deviceId: string;
  referenceId: string;
  reason: string;
}

export class TransactionEngine {
  /**
   * Computes derived stock purely from local Dexie stockMovements (transaction-safe).
   * Call `StockService.getDerivedStock(pid)` before starting `db.transaction` to pre-warm cloud movements.
   */
  private static async computeDexieDerivedStock(productId: string, fallbackProduct?: Product): Promise<number> {
    const movements = await db.stockMovements.where('productId').equals(productId).toArray();
    const seenIds = new Set<string>();
    const uniqueMovements: StockMovement[] = [];
    for (const m of movements) {
      const key =
        m.stockMovementId ||
        `${m.referenceId}_${m.movementType}_${m.clientTimestamp || m.timestamp || ''}`;
      if (seenIds.has(key)) continue;
      seenIds.add(key);
      uniqueMovements.push(m);
    }

    if (uniqueMovements.length === 0) {
      const product = fallbackProduct || (await db.products.get(productId));
      const cachedStock = Number(product?.stock || 0);
      if (product && product.productType !== 'BUNDLE' && cachedStock > 0) {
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
   * Cari penjualan yang sudah ada berdasarkan idempotencyKey (Batch 2 Grup A).
   * Cek tabel lokal dulu (index Dexie v15), lalu antrean sync (payload
   * transaksi yang belum terkirim tapi record lokalnya hilang).
   * Mengembalikan transactionId bila ditemukan.
   */
  private static async findSaleByIdempotencyKey(idempotencyKey: string): Promise<string | undefined> {
    try {
      const existing = await db.transactions.where('idempotencyKey').equals(idempotencyKey).first();
      if (existing) return existing.transactionId;
    } catch {
      // Index belum ada (DB lama sebelum migrasi v15): fallback scan.
      const existing = await db.transactions
        .filter((t) => t.idempotencyKey === idempotencyKey)
        .first();
      if (existing) return existing.transactionId;
    }
    const queued = await db.syncQueue
      .where('entityType')
      .equals('transactions')
      .filter((q) => q.status !== 'SYNCED' && q.payload?.idempotencyKey === idempotencyKey)
      .first();
    return queued?.payload?.transactionId as string | undefined;
  }

  /**
   * Writes a StockMovement and updates derived Product.stock purely via Dexie + syncQueue
   * so it executes safely inside `db.transaction`. Collects audit data for post-commit logging.
   */
  private static async writeStockMovementInTx(params: {
    product: Product;
    movementType: StockMovementType;
    qty: number;
    unit: string;
    baseQty: number;
    referenceId: string;
    transactionId: string;
    segmentId: string;
    reason: string;
    costSnapshot?: number;
    userId: string;
    role: string;
    deviceId: string;
    timestamp: string;
    pendingAudits: PendingMovementAudit[];
    /**
     * Batch atomik sync cloud (Batch 2 Grup A). Bila diisi, antrean sync
     * movement ini membawa batchId tersebut dan dikirim SyncEngine sebagai
     * bagian dari satu Firestore writeBatch penjualan. Update stok produk
     * (cloudUpdateDoc 'products') sengaja TIDAK masuk batch — stok turunan
     * bisa dihitung ulang dari ledger movement.
     */
    batchId?: string;
  }): Promise<number> {
    const { product } = params;
    const unit = (params.unit || product.baseUnit || 'PCS').trim().toUpperCase();
    const baseQty = Math.abs(params.baseQty);
    const movementDelta = getMovementDelta({ movementType: params.movementType, baseQty });
    const isDirectionIn = isMovementIn(params.movementType);

    let resolvedCost = params.costSnapshot;
    if (resolvedCost === undefined) {
      const costDoc = await db.productCosts.get(product.productId);
      resolvedCost = costDoc?.hpp ?? product.hpp ?? 0;
    }

    const stockMovementId = uuidv4();
    const movement: StockMovement = {
      stockMovementId,
      productId: product.productId,
      referenceId: params.referenceId,
      transactionId: params.transactionId,
      movementType: params.movementType,
      qty: Math.abs(params.qty),
      unit,
      baseQty,
      segmentId: params.segmentId,
      clientTimestamp: params.timestamp,
      serverTimestamp: null,
      deviceId: params.deviceId,
      userId: params.userId,
      reason: params.reason,
      costSnapshot: resolvedCost,
      createdAt: params.timestamp,
      // Kunci idempotensi per movement (Batch 2 Grup A): satu movement =
      // satu key, berbeda dari batchId penjualan yang dipakai bersama.
      idempotencyKey: uuidv4(),
      quantity: movementDelta,
      type: isDirectionIn ? 'IN' : 'OUT',
      referenceType: 'TRANSACTION',
      timestamp: params.timestamp,
    };

    await cloudSetDoc('stockMovements', stockMovementId, movement, {
      ...(params.batchId ? { batchId: params.batchId } : {}),
      idempotencyKey: movement.idempotencyKey,
    });
    const derivedStock = await this.computeDexieDerivedStock(product.productId, product);
    await cloudUpdateDoc('products', product.productId, {
      stock: derivedStock,
      updatedAt: params.timestamp,
    });

    params.pendingAudits.push({
      stockMovementId,
      userId: params.userId,
      role: params.role,
      deviceId: params.deviceId,
      productId: product.productId,
      productName: product.name,
      movementType: params.movementType,
      qty: Math.abs(params.qty),
      unit,
      baseQty,
      delta: movementDelta,
      newDerivedStock: derivedStock,
      reason: params.reason,
    });

    return derivedStock;
  }

  private static async writeShortageConflictInTx(params: PendingShortageConflict): Promise<void> {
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
        requiresOwnerApproval: isExcessive,
      },
      status: 'PENDING',
    };

    await cloudSetDoc('conflicts', conflictId, conflict);
    const notifId = `NOTIF_SHORTAGE_${params.productId}_${Date.now()}`;
    await cloudSetDoc('notifications', notifId, {
      notificationId: notifId,
      severity: isExcessive ? 'URGENT' : 'WARNING',
      referenceId: conflictId,
      message: `Review Stok! Produk ${params.productName} memiliki shortage stok (${params.currentStock}). ${
        isExcessive
          ? 'Shortage berlebih memerlukan audit dan persetujuan Owner.'
          : 'Segera lakukan opname atau penerimaan barang.'
      }`,
      isRead: false,
      createdAt: timestamp,
    });
  }

  static async createSale(params: {
    cashierId: string;
    deviceId: string;
    shiftId: string;
    customerId?: string;
    items: TransactionItem[];
    discount: number;
    paymentMethodId: string;
    moneyStorageId: MoneyStorageId;
    type: 'SALE' | 'GAJIAN';
    /**
     * Penukaran poin loyalti (Batch 3 Grup C). Poin dipotong atomik di
     * dalam transaksi ini — bukan oleh pemanggil setelah penjualan.
     * `loyaltyDiscount` adalah porsi diskon (Rp) yang berasal dari poin
     * dan wajib sama dengan pointsToRedeem x pointRedemptionValue.
     * Diskon loyalti tanpa pointsRedeemed ditolak (lihat validasi di
     * bawah). Bila tidak ada penukaran, keduanya 0 / tidak diisi.
     */
    loyaltyPointsToRedeem?: number;
    loyaltyDiscount?: number;
    allowInsufficientStock?: boolean;
    allowStoreClosedOverride?: boolean;
    overrideAuthorizedBy?: string;
    partialPayment?: {
      paidCashAmount: number;
      remainingDebtAmount: number;
      dueDate?: string;
    };
    gajianDueDate?: string;
    /**
     * Kunci idempotensi penjualan (Batch 2 Grup A). Satu uuid per percobaan
     * checkout, dibuat pemanggil (POS). Bila tidak dikirim, dibuat di sini.
     * Retry dengan key yang sama mengembalikan transactionId yang sudah ada.
     * Key ini sekaligus menjadi batchId antrean sync penjualan.
     */
    idempotencyKey?: string;
  }): Promise<string> {
    const startTime = performance.now();

    // 1. Server-style RBAC & Session verification
    const actor = await assertSessionRole(['OWNER', 'KASIR'], params.cashierId);

    let hasOwnerOverride = actor.role === 'OWNER';
    if (!hasOwnerOverride && params.overrideAuthorizedBy) {
      const overrideUser = await db.users.get(params.overrideAuthorizedBy);
      if (overrideUser && overrideUser.status === 'ACTIVE' && overrideUser.role === 'OWNER') {
        hasOwnerOverride = true;
      }
    }

    // 1b. Idempotensi penjualan (Batch 2 Grup A): retry dengan key yang sama
    // mengembalikan penjualan yang sudah ada, tanpa membuat record baru.
    // batchId antrean sync = key ini, dipakai bersama oleh semua dokumen
    // penjualan (transactions, stockMovements, financeEvents, receivables,
    // receivablePayments) — lihat langkah 9.
    const idempotencyKey = params.idempotencyKey?.trim() || uuidv4();
    const batchId = idempotencyKey;
    const existingTransactionId = await this.findSaleByIdempotencyKey(idempotencyKey);
    if (existingTransactionId) {
      return existingTransactionId;
    }

    // 2. Store Status Check (Kasir cannot sell when TUTUP)
    const isStoreOpen = await StoreStatusService.isStoreOpen();
    if (!isStoreOpen && actor.role !== 'OWNER') {
      throw new Error(
        'STORE_CLOSED: Toko sedang TUTUP. Kasir tidak dapat membuat transaksi baru. Hubungi Owner untuk membuka toko.'
      );
    }

    // 3. Validate Shift State
    if (params.shiftId === 'OWNER-DIRECT') {
      if (actor.role !== 'OWNER') {
        throw new Error('Hanya Owner yang dapat memproses transaksi tanpa sesi shift kasir.');
      }
    } else {
      const shift = await db.shifts.get(params.shiftId);
      if (!shift || shift.status !== 'OPEN') {
        throw new Error('Shift kasir tidak valid atau sudah ditutup. Silakan buka sesi shift baru terlebih dahulu.');
      }
    }

    // 4. Block Checkout during Active Stock Opname
    const activeOpname = await db.stockOpnames
      .filter((o) => o.status === 'DRAFT' || o.status === 'FINALIZING')
      .first();
    if (activeOpname) {
      throw new Error(
        `Transaksi ditolak: Sedang ada proses Stock Opname aktif (${activeOpname.opnameId.slice(-6).toUpperCase()}). Selesaikan opname terlebih dahulu agar stok tetap akurat.`
      );
    }

    // 5. Cart & Discount Validation
    if (!params.items || params.items.length === 0) {
      throw new Error('Keranjang belanja kosong. Tambahkan minimal 1 produk.');
    }

    for (const item of params.items) {
      if (!Number.isFinite(item.quantity) || item.quantity <= 0) {
        throw new Error(`Kuantitas tidak valid untuk produk "${item.nameSnapshot}".`);
      }
      if (!Number.isFinite(item.unitPrice) || item.unitPrice < 0 || !Number.isFinite(item.netPrice) || item.netPrice < 0) {
        throw new Error(`Harga tidak valid untuk produk "${item.nameSnapshot}".`);
      }
    }

    const discount = Number(params.discount || 0);
    if (!Number.isFinite(discount) || discount < 0) {
      throw new Error('Nominal diskon tidak boleh negatif.');
    }

    // Rekonsiliasi total: jangan percaya params.items[].subtotal dari pemanggil.
    // subtotal tiap item dihitung ulang dari qty x netPrice (netPrice = harga
    // satuan bersih setelah diskon per item; fallback ke unitPrice - discount
    // bila netPrice tidak terisi oleh pemanggil lama), total = sum(subtotal) - discount.
    const pricedItems: TransactionItem[] = params.items.map((item) => {
      const netPrice = Number.isFinite(item.netPrice)
        ? item.netPrice
        : Math.max(0, item.unitPrice - (item.discount || 0));
      return { ...item, netPrice, subtotal: Math.round(item.quantity * netPrice) };
    });

    const subtotal = pricedItems.reduce((acc, item) => acc + item.subtotal, 0);
    if (discount > subtotal) {
      throw new Error(`Diskon (Rp ${discount.toLocaleString()}) tidak boleh melebihi subtotal belanja (Rp ${subtotal.toLocaleString()}).`);
    }
    const total = subtotal - discount;

    // 5b. Validasi penukaran poin loyalti (Batch 3 Grup C) — di service,
    // bukan hanya di UI POS. Cek pra-transaksi di sini; saldo dibaca
    // ulang di dalam transaksi atomik (redeemPointsInTx) sehingga race
    // dua checkout bersamaan tetap aman.
    const pointsToRedeem = Math.floor(Number(params.loyaltyPointsToRedeem || 0));
    const loyaltyDiscountParam = params.loyaltyDiscount === undefined ? 0 : Number(params.loyaltyDiscount);
    if (!Number.isFinite(pointsToRedeem) || pointsToRedeem < 0) {
      throw new Error('Jumlah poin yang ditukar tidak valid.');
    }
    if (!Number.isFinite(loyaltyDiscountParam) || loyaltyDiscountParam < 0) {
      throw new Error('Nominal diskon poin loyalti tidak valid.');
    }
    // Diskon loyalti tanpa pointsRedeemed = ditolak: mencegah diskon
    // gratis yang tidak pernah memotong poin pelanggan.
    if (loyaltyDiscountParam > 0 && pointsToRedeem <= 0) {
      throw new Error(
        'LOYALTY_REDEEM_REQUIRED: Diskon loyalti (Rp ' +
          loyaltyDiscountParam.toLocaleString() +
          ') dikirim tanpa jumlah poin yang ditukar (pointsRedeemed). Penjualan ditolak.'
      );
    }
    let minRedeemPoints = 0;
    if (pointsToRedeem > 0) {
      if (!params.customerId) {
        throw new Error('Penukaran poin loyalti wajib memilih pelanggan.');
      }
      const loyaltySettings = await LoyaltySettingsService.getSettings();
      if (!loyaltySettings.isEnabled) {
        throw new Error('Program loyalitas sedang nonaktif. Penukaran poin tidak dapat dilakukan.');
      }
      const redeemCustomer = await db.customers.get(params.customerId);
      if (!redeemCustomer) {
        throw new Error('Pelanggan penukaran poin tidak ditemukan.');
      }
      if (loyaltySettings.excludeReseller && redeemCustomer.isReseller) {
        throw new Error('Pelanggan reseller tidak dapat menukar poin loyalti.');
      }
      minRedeemPoints = loyaltySettings.minRedemptionPoints;
      if (pointsToRedeem < minRedeemPoints) {
        throw new Error(
          `Minimal penukaran poin adalah ${minRedeemPoints.toLocaleString()} Pts (diminta ${pointsToRedeem.toLocaleString()} Pts).`
        );
      }
      if (pointsToRedeem > (redeemCustomer.loyaltyPoints || 0)) {
        throw new Error(
          `Saldo poin tidak mencukupi (tersedia ${(redeemCustomer.loyaltyPoints || 0).toLocaleString()} Pts, diminta ${pointsToRedeem.toLocaleString()} Pts).`
        );
      }
      const expectedLoyaltyDiscount = pointsToRedeem * loyaltySettings.pointRedemptionValue;
      if (loyaltyDiscountParam !== expectedLoyaltyDiscount) {
        throw new Error(
          `Diskon poin (Rp ${loyaltyDiscountParam.toLocaleString()}) tidak sesuai dengan ${pointsToRedeem.toLocaleString()} Pts x Rp ${loyaltySettings.pointRedemptionValue.toLocaleString()} (seharusnya Rp ${expectedLoyaltyDiscount.toLocaleString()}).`
        );
      }
      if (expectedLoyaltyDiscount > discount) {
        throw new Error(
          `Diskon poin (Rp ${expectedLoyaltyDiscount.toLocaleString()}) melebihi total diskon transaksi (Rp ${discount.toLocaleString()}).`
        );
      }
    }

    // Verifikasi harga via PricingEngine (Batch 3 Grup A). Batch 2 hanya
    // menghitung ulang subtotal dari netPrice pemanggil (qty x netPrice),
    // tanpa memeriksa apakah netPrice pemanggil itu sendiri benar — harga
    // dari client yang dimanipulasi (mis. Rp 0 / tier palsu) akan lolos.
    // Di sini setiap item dihitung ulang dari master produk + pelanggan
    // (harga satuan, tier qty, diskon reseller, pembulatan GAJIAN) dan
    // ditolak bila selisihnya material (> Rp 1 per satuan, di luar
    // pembulatan unitPrice = round(subtotal/qty)).
    // - Diskon per item pemanggil (item.discount) dikurangkan dari harga
    //   satuan sistem; diskon keranjang (member/loyalty) TIDAK diperiksa
    //   di sini karena sudah menjadi params.discount di atas.
    // - Item titipan dilewati: harganya dari ConsignmentItem.salePrice,
    //   bukan dari PricingEngine.
    // - Produk yang tidak ditemukan / NONAKTIF dilewati di sini dan tetap
    //   ditolak di langkah 8 dengan pesan yang sama seperti sebelumnya.
    // - Tidak ada circular import: PricingEngine hanya mengimpor types.
    // - CUSTOMER_SPECIFIC tidak diverifikasi karena tidak ada model
    //   datanya (tidak ada harga per pelanggan di Product/Customer);
    //   engine tidak pernah menghasilkan priceSource itu.
    // - Satu-satunya pemanggil createSale adalah POS.executeFinalSale
    //   yang membangun cart dengan PricingEngine yang sama, sehingga
    //   harga yang sah selalu lolos; yang ditolak hanyalah harga yang
    //   berubah setelah item masuk keranjang (mis. admin ubah harga) atau
    //   harga yang tidak berasal dari engine.
    {
      const verifyCustomer = params.customerId
        ? await db.customers.get(params.customerId)
        : undefined;
      for (const item of pricedItems) {
        if (item.isConsignment) continue;
        const product = await db.products.get(item.productId);
        if (!product || product.status !== 'ACTIVE') continue;
        const expected = PricingEngine.calculateCartItemPricing({
          product,
          customer: verifyCustomer,
          transactionType: params.type,
          unit: item.unit,
          quantity: item.quantity,
        });
        const itemDiscount = Math.max(0, Number(item.discount || 0));
        const expectedNetPrice = Math.max(0, expected.unitPrice - itemDiscount);
        const unitPriceDiff = Math.abs(Number(item.unitPrice) - expected.unitPrice);
        const netPriceDiff = Math.abs(Number(item.netPrice) - expectedNetPrice);
        if (unitPriceDiff > 1 || netPriceDiff > 1) {
          throw new Error(
            `HARGA_TIDAK_VALID: Harga "${item.nameSnapshot}" (${item.quantity} ${item.unit}) tidak sesuai harga sistem — pemanggil: Rp ${Number(item.unitPrice).toLocaleString()}/satuan (net Rp ${Number(item.netPrice).toLocaleString()}), sistem: Rp ${expected.unitPrice.toLocaleString()}/satuan (net Rp ${expectedNetPrice.toLocaleString()}). Muat ulang keranjang / tambahkan ulang produk dan coba lagi.`
          );
        }
      }
    }

    // 6. Customer, Partial Payment & Credit Limit Validation
    if (params.type === 'GAJIAN' || params.partialPayment) {
      if (!params.customerId) {
        throw new Error('Pelanggan wajib dipilih untuk transaksi Gajian / Pembayaran Sebagian (Piutang).');
      }
      const customer = await db.customers.get(params.customerId);
      if (!customer || customer.status !== 'ACTIVE') {
        throw new Error('Data pelanggan tidak ditemukan atau sudah tidak aktif.');
      }

      if (params.partialPayment) {
        const paidCash = Number(params.partialPayment.paidCashAmount);
        const remDebt = Number(params.partialPayment.remainingDebtAmount);
        if (!Number.isFinite(paidCash) || paidCash < 0 || !Number.isFinite(remDebt) || remDebt <= 0) {
          throw new Error('Nominal pembayaran tunai sebagian (DP) dan sisa piutang tidak valid.');
        }
        if (Math.abs(paidCash + remDebt - total) > 1) {
          throw new Error('Jumlah pembayaran DP ditambah sisa piutang harus sama dengan total transaksi.');
        }
      }

      const activeDebts = await db.receivables
        .where('customerId')
        .equals(customer.customerId)
        .filter((r) => r.remainingAmount > 0 && r.status !== 'VOIDED')
        .toArray();
      const currentDebt = activeDebts.reduce((s, r) => s + Number(r.remainingAmount || 0), 0);
      const addedDebt = params.partialPayment ? params.partialPayment.remainingDebtAmount : total;

      if ((customer.creditLimit <= 0 || currentDebt + addedDebt > customer.creditLimit) && !hasOwnerOverride) {
        throw new Error(
          `Limit kredit pelanggan "${customer.name}" (Limit: Rp ${customer.creditLimit.toLocaleString()}, Hutang saat ini: Rp ${currentDebt.toLocaleString()}) tidak mencukupi. Diperlukan otorisasi Owner.`
        );
      }
    }

    // 7. Pre-warm Cloud stockMovements before entering Dexie transaction
    const productIdsToWarm = new Set<string>();
    for (const item of params.items) {
      if (item.isConsignment) continue;
      const p = await db.products.get(item.productId);
      if (!p) continue;
      if (p.productType === 'BUNDLE') {
        const bundle = await db.bundles.get(item.productId);
        if (bundle) {
          for (const c of bundle.components) {
            const cid = c.componentProductId || c.productId;
            if (cid) productIdsToWarm.add(cid);
          }
        }
      } else {
        productIdsToWarm.add(p.productId);
      }
    }
    for (const pid of productIdsToWarm) {
      await StockService.getDerivedStock(pid);
    }

    // 8. Validate items, consignment stock, bundles, and snapshot HPP
    const effectiveAllowShortage = Boolean(params.allowInsufficientStock) && hasOwnerOverride;
    // Pakai harga hasil rekonsiliasi (bagian 5), bukan subtotal mentah pemanggil.
    const resolvedItems: TransactionItem[] = pricedItems.map((item) => ({ ...item }));

    for (const item of resolvedItems) {
      if (item.isConsignment) {
        const ci = await db.consignmentItems.get(item.productId);
        if (!ci) {
          throw new Error(`Barang titipan dengan ID ${item.productId} tidak ditemukan.`);
        }
        if (ci.status !== 'ACTIVE') {
          throw new Error(`Barang titipan "${ci.name}" sudah tidak aktif.`);
        }
        if (ci.currentStock < item.quantity && !effectiveAllowShortage) {
          throw new Error(
            `Stok titipan "${ci.name}" tidak mencukupi (Sisa: ${ci.currentStock}, Diminta: ${item.quantity}).`
          );
        }
        item.hppSnapshot = ci.costPrice;
        item.isConsignment = true;
        continue;
      }

      const product = await db.products.get(item.productId);
      if (!product) {
        throw new Error(`Produk "${item.nameSnapshot}" tidak ditemukan di database.`);
      }
      if (product.status !== 'ACTIVE') {
        throw new Error(`Produk "${product.name}" berstatus NONAKTIF dan tidak dapat dijual.`);
      }

      if (product.productType === 'BUNDLE') {
        const bundleValidation = await BundleService.validateBundleForSale(
          item.productId,
          item.quantity,
          effectiveAllowShortage
        );
        if (!bundleValidation.valid) {
          throw new Error(bundleValidation.error || `Validasi paket ${product.name} gagal.`);
        }
        item.isBundle = true;
        item.hppSnapshot = bundleValidation.totalHpp;
        item.bundleComponentsSnapshot = await BundleService.createBundleSnapshot(
          item.productId,
          item.quantity
        );
      } else {
        ProductService.convertToBaseUnitStrict(product, item.quantity, item.unit);
        const stockValidation = await StockService.validateSaleItems([item], effectiveAllowShortage);
        if (!stockValidation.valid) {
          throw new Error(stockValidation.error || 'Stok tidak mencukupi untuk item penjualan.');
        }
        const costDoc = await db.productCosts.get(item.productId);
        const baseHpp = costDoc?.hpp ?? product.hpp ?? 0;
        item.hppSnapshot = ProductService.calculateUnitHpp(product, item.unit, baseHpp);
      }
    }

    // Batch 7: penjualan non-tunai (QRIS/TRANSFER) wajib masuk kantong
    // UANG_DIGITAL. POS memang mengarahkan ke sana saat metode dipilih,
    // tapi pemilih storage di modal checkout masih bisa diubah manual
    // ke WARUNG/BUAH/IKAN — dana digital lalu tercatat sebagai kas
    // tunai dan menggelembungkan saldo laci (ledger menghitung semua
    // event non-isNonCash per storageId). Normalisasi di engine agar
    // jalur mana pun yang memanggil createSale tidak bisa salah alokasi.
    // Sengaja TIDAK memakai isNonCash: dana digital benar-benar masuk
    // sehingga saldo UANG_DIGITAL harus bertambah di ledger & dashboard;
    // menandainya isNonCash justru menghapusnya dari saldo. Penjualan
    // tunai normal tidak berubah: shift-service hanya menghitung
    // expectedCash dari metode CASH + storage laci.
    const isNonCashMethod = ['QRIS', 'TRANSFER'].includes(
      (params.paymentMethodId || '').trim().toUpperCase()
    );
    const effectiveMoneyStorageId: MoneyStorageId = isNonCashMethod
      ? 'UANG_DIGITAL'
      : params.moneyStorageId;

    const transactionId = uuidv4();
    const timestamp = new Date().toISOString();
    const localDate = getLocalDateString(new Date(timestamp));

    const transaction: Transaction = {
      transactionId,
      receiptNumber: `REC-${localDate.replace(/-/g, '')}-${Date.now().toString().slice(-6)}-${uuidv4().slice(0, 4).toUpperCase()}`,
      type: params.type,
      status: 'COMPLETED',
      customerId: params.customerId,
      cashierId: actor.userId,
      deviceId: params.deviceId,
      shiftId: params.shiftId,
      items: resolvedItems,
      subtotal,
      discount,
      total,
      paymentMethodId: params.paymentMethodId,
      moneyStorageId: effectiveMoneyStorageId,
      loyaltyPointsEarned: 0,
      loyaltyPointsRedeemed: pointsToRedeem,
      clientTimestamp: timestamp,
      idempotencyKey,
      paidAmount: params.partialPayment ? params.partialPayment.paidCashAmount : (params.type === 'GAJIAN' ? 0 : total),
      remainingDebtAmount: params.partialPayment
        ? params.partialPayment.remainingDebtAmount
        : params.type === 'GAJIAN'
        ? total
        : 0,
    };

    // Pre-calculate loyalty points before entering transaction (reads settings)
    if ((params.type === 'SALE' || params.type === 'GAJIAN') && params.customerId) {
      transaction.loyaltyPointsEarned = await LoyaltyEngine.calculatePoints(transaction);
    }

    const pendingMovementAudits: PendingMovementAudit[] = [];

    // 9. Atomic Dexie Transaction for all financial, stock, receivable & loyalty records
    await db.transaction(
      'rw',
      [
        db.transactions,
        db.stockMovements,
        db.products,
        db.productCosts,
        db.consignmentItems,
        db.receivables,
        db.receivablePayments,
        db.financeEvents,
        db.loyaltyEvents,
        db.customers,
        db.conflicts,
        db.notifications,
        db.syncQueue,
      ],
      async () => {
        // Re-verify stock atomically inside tx
        for (const item of resolvedItems) {
          if (item.isConsignment) {
            const ci = await db.consignmentItems.get(item.productId);
            if (!ci || ci.status !== 'ACTIVE') {
              throw new Error(`Barang titipan "${item.nameSnapshot}" tidak aktif atau tidak ditemukan.`);
            }
            if (ci.currentStock < item.quantity) {
              throw new Error(`Stok titipan "${ci.name}" tidak mencukupi (Sisa: ${ci.currentStock}).`);
            }
            await cloudUpdateDoc('consignmentItems', ci.id, {
              currentStock: Number((ci.currentStock - item.quantity).toFixed(4)),
              totalSold: Number(((ci.totalSold || 0) + item.quantity).toFixed(4)),
              updatedAt: timestamp,
            });
            continue;
          }

          const product = await db.products.get(item.productId);
          if (!product) continue;

          if (product.productType === 'BUNDLE' && item.bundleComponentsSnapshot) {
            for (const comp of item.bundleComponentsSnapshot) {
              const compProduct = await db.products.get(comp.componentProductId);
              if (!compProduct) continue;

              const compDerivedBefore = await this.computeDexieDerivedStock(comp.componentProductId, compProduct);
              if (compDerivedBefore < comp.totalQty && !effectiveAllowShortage) {
                throw new Error(
                  `Stok komponen paket "${comp.nameSnapshot}" tidak mencukupi (Sisa: ${compDerivedBefore}, Diminta: ${comp.totalQty}).`
                );
              }

              const compStock = await this.writeStockMovementInTx({
                product: compProduct,
                movementType: 'BUNDLE_COMPONENT_OUT',
                qty: comp.totalQty,
                unit: comp.unit,
                baseQty: comp.totalQty,
                referenceId: transactionId,
                transactionId,
                segmentId:
                  compProduct.productType === 'FRUIT'
                    ? 'BUAH'
                    : compProduct.productType === 'FISH'
                    ? 'IKAN'
                    : 'WARUNG',
                reason: `Komponen Paket ${product.name} (${item.quantity}x)`,
                costSnapshot: comp.wacSnapshot,
                userId: actor.userId,
                role: actor.role,
                deviceId: params.deviceId,
                timestamp,
                pendingAudits: pendingMovementAudits,
                batchId,
              });

              if (compStock < 0) {
                await this.writeShortageConflictInTx({
                  productId: comp.componentProductId,
                  productName: comp.nameSnapshot,
                  currentStock: compStock,
                  userId: actor.userId,
                  deviceId: params.deviceId,
                  referenceId: transactionId,
                  reason: `Penjualan paket ${product.name} dengan Owner Override menyebabkan shortage komponen ${comp.nameSnapshot} (${compStock} ${comp.unit}).`,
                });
              }
            }
          } else {
            // Batch 3 Grup A: strict (satuan sudah divalidasi strict di
            // langkah 8 sebelum transaksi; di sini penegasan ulang agar
            // tidak ada jalur 1:1 diam-diam di dalam transaksi atomik).
            const { baseQty } = ProductService.convertToBaseUnitStrict(product, item.quantity, item.unit);
            const derivedBefore = await this.computeDexieDerivedStock(product.productId, product);
            if (derivedBefore < baseQty && !effectiveAllowShortage) {
              throw new Error(
                `Stok "${product.name}" tidak mencukupi (Sisa: ${derivedBefore} ${product.baseUnit}, Diminta: ${baseQty} ${product.baseUnit}).`
              );
            }

            const costDoc = await db.productCosts.get(product.productId);
            const derivedStock = await this.writeStockMovementInTx({
              product,
              movementType: 'SALE_OUT',
              qty: item.quantity,
              unit: item.unit,
              baseQty,
              referenceId: transactionId,
              transactionId,
              segmentId:
                product.productType === 'FRUIT' || effectiveMoneyStorageId === 'BUAH'
                  ? 'BUAH'
                  : effectiveMoneyStorageId === 'IKAN'
                  ? 'IKAN'
                  : 'WARUNG',
              reason: 'SALE_OUT',
              costSnapshot: costDoc?.hpp ?? product.hpp,
              userId: actor.userId,
              role: actor.role,
              deviceId: params.deviceId,
              timestamp,
              pendingAudits: pendingMovementAudits,
              batchId,
            });

            if (derivedStock < 0) {
              await this.writeShortageConflictInTx({
                productId: product.productId,
                productName: product.name,
                currentStock: derivedStock,
                userId: actor.userId,
                deviceId: params.deviceId,
                referenceId: transactionId,
                reason: `Penjualan kasir (${transaction.receiptNumber}) menyebabkan stok negatif: ${derivedStock} ${product.baseUnit}`,
              });
            }
          }
        }

        // Finance & Receivables
        if (params.partialPayment && params.customerId) {
          const customer = await db.customers.get(params.customerId);
          const receivableId = uuidv4();
          const dueDate =
            params.partialPayment.dueDate ||
            addDays(new Date(), customer?.defaultDueDateDays || 30).toISOString();

          const receivable: Receivable = {
            receivableId,
            transactionId,
            customerId: params.customerId,
            totalAmount: total,
            paidAmount: params.partialPayment.paidCashAmount,
            remainingAmount: params.partialPayment.remainingDebtAmount,
            dueDate,
            status: params.partialPayment.paidCashAmount > 0 ? 'PARTIAL' : 'OPEN',
            sourceType: 'POS_SALE',
            shiftId: params.shiftId,
            createdAt: timestamp,
            idempotencyKey: uuidv4(),
          };
          await cloudSetDoc('receivables', receivableId, receivable, {
            batchId,
            idempotencyKey: receivable.idempotencyKey,
          });
          transaction.receivableId = receivableId;

          let dpFinanceEventId: string | undefined;
          if (params.partialPayment.paidCashAmount > 0) {
            dpFinanceEventId = uuidv4();
            const financeEvent: FinanceEvent = {
              financeEventId: dpFinanceEventId,
              amount: params.partialPayment.paidCashAmount,
              storageId: effectiveMoneyStorageId,
              direction: 'IN',
              referenceId: transactionId,
              referenceType: 'TRANSACTION',
              description: `Pembayaran sebagian tunai (DP) Nota #${transaction.receiptNumber} - Pelanggan: ${
                customer?.name || 'Pelanggan'
              } (Sisa Piutang: Rp ${params.partialPayment.remainingDebtAmount.toLocaleString()})`,
              userId: actor.userId,
              deviceId: params.deviceId,
              shiftId: params.shiftId,
              timestamp,
              idempotencyKey: uuidv4(),
            };
            await cloudSetDoc('financeEvents', dpFinanceEventId, financeEvent, {
              batchId,
              idempotencyKey: financeEvent.idempotencyKey,
            });

            const paymentId = uuidv4();
            const dpPaymentIdempotencyKey = uuidv4();
            await cloudSetDoc('receivablePayments', paymentId, {
              paymentId,
              receivableId,
              amount: params.partialPayment.paidCashAmount,
              paymentMethodId: params.paymentMethodId,
              moneyStorageId: effectiveMoneyStorageId,
              userId: actor.userId,
              deviceId: params.deviceId,
              shiftId: params.shiftId,
              financeEventId: dpFinanceEventId,
              timestamp,
              paymentDate: localDate,
              notes: `Pembayaran tunai awal (DP) saat transaksi POS #${transaction.receiptNumber}`,
              idempotencyKey: dpPaymentIdempotencyKey,
            }, { batchId, idempotencyKey: dpPaymentIdempotencyKey });
          }
        } else if (params.type === 'GAJIAN' && params.customerId) {
          const customer = await db.customers.get(params.customerId);
          const receivableId = uuidv4();
          const dueDate =
            params.gajianDueDate ||
            calculateGajianDueDate(
              customer?.gajianTempoType || 'TANGGAL_6_7',
              customer?.gajianDate || 7,
              new Date(timestamp)
            ).toISOString();

          const receivable: Receivable = {
            receivableId,
            transactionId,
            customerId: params.customerId,
            totalAmount: total,
            paidAmount: 0,
            remainingAmount: total,
            dueDate,
            status: 'OPEN',
            sourceType: 'GAJIAN',
            shiftId: params.shiftId,
            createdAt: timestamp,
            idempotencyKey: uuidv4(),
          };
          await cloudSetDoc('receivables', receivableId, receivable, {
            batchId,
            idempotencyKey: receivable.idempotencyKey,
          });
          transaction.receivableId = receivableId;
        } else if (total > 0) {
          const financeEventId = uuidv4();
          const financeEvent: FinanceEvent = {
            financeEventId,
            amount: total,
            storageId: effectiveMoneyStorageId,
            direction: 'IN',
            referenceId: transactionId,
            referenceType: 'TRANSACTION',
            description: `Penjualan POS #${transaction.receiptNumber} (${params.paymentMethodId})`,
            userId: actor.userId,
            deviceId: params.deviceId,
            shiftId: params.shiftId,
            timestamp,
            idempotencyKey: uuidv4(),
          };
          await cloudSetDoc('financeEvents', financeEventId, financeEvent, {
            batchId,
            idempotencyKey: financeEvent.idempotencyKey,
          });
        }

        await cloudSetDoc('transactions', transactionId, transaction, {
          batchId,
          idempotencyKey,
        });

        // Pemotongan poin penukaran atomik di dalam transaksi yang sama
        // (Batch 3 Grup C). Gagal di sini = seluruh penjualan rollback,
        // jadi tidak pernah ada diskon poin tanpa pemotongan poin.
        // Saldo dibaca ulang di dalam transaksi (redeemPointsInTx).
        if (pointsToRedeem > 0 && params.customerId) {
          await LoyaltyEngine.redeemPointsInTx({
            customerId: params.customerId,
            points: pointsToRedeem,
            transactionId,
            receiptNumber: transaction.receiptNumber,
            batchId,
            timestamp,
            minRedemptionPoints: minRedeemPoints,
          });
        }

        if (transaction.loyaltyPointsEarned > 0 && params.customerId) {
          await LoyaltyEngine.recordEarnEvent(params.customerId, transaction.loyaltyPointsEarned, transactionId);
        }
      }
    );

    // 10. Post-commit Audit Logs (uses crypto.subtle, outside Dexie tx)
    for (const a of pendingMovementAudits) {
      await AuditEngine.log({
        userId: a.userId,
        role: a.role,
        deviceId: a.deviceId,
        action: `STOCK_MOVEMENT_${a.movementType}`,
        module: 'INVENTORY',
        referenceId: a.stockMovementId,
        after: {
          productId: a.productId,
          productName: a.productName,
          movementType: a.movementType,
          qty: a.qty,
          unit: a.unit,
          baseQty: a.baseQty,
          delta: a.delta,
          newDerivedStock: a.newDerivedStock,
          reason: a.reason,
        },
      });
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId,
      action: 'CREATE_TRANSACTION',
      module: 'POS',
      referenceId: transactionId,
      after: transaction,
    });

    // Audit pemotongan poin (ditulis setelah commit; pemotongan poin
    // sendiri sudah terjadi atomik di dalam transaksi di atas).
    if (pointsToRedeem > 0 && params.customerId) {
      await AuditEngine.log({
        userId: actor.userId,
        role: actor.role,
        deviceId: params.deviceId,
        action: 'LOYALTY_POINTS_REDEEMED',
        module: 'CUSTOMERS',
        referenceId: transactionId,
        after: {
          customerId: params.customerId,
          loyaltyPointsRedeemed: pointsToRedeem,
          loyaltyDiscount: loyaltyDiscountParam,
          receiptNumber: transaction.receiptNumber,
        },
      });
    }

    const durationMs = Math.round(performance.now() - startTime);
    PerformanceTracker.recordTransactionMetric({
      transactionId,
      receiptNumber: transaction.receiptNumber,
      type: params.type,
      durationMs,
      itemCount: resolvedItems.reduce((sum, item) => sum + (item.quantity || 1), 0),
      timestamp,
    });

    return transactionId;
  }

  /**
   * Mengubah / mengoreksi transaksi tunai yang sudah terlanjur selesai menjadi pembayaran sebagian (OWNER ONLY).
   */
  static async convertToPartialPaymentWithReceivable(params: {
    transactionId: string;
    actualPaidAmount: number;
    customerId: string;
    dueDate?: string;
    notes?: string;
    userId: string;
    role: string;
    deviceId: string;
  }): Promise<{ receivableId: string; remainingDebt: number; receiptNumber: string }> {
    const actor = await assertOwnerSession(
      params.userId,
      'Akses ditolak: Hanya Owner yang dapat mengoreksi transaksi menjadi piutang.'
    );

    const tx = await db.transactions.get(params.transactionId);
    if (!tx) {
      throw new Error('Data transaksi tidak ditemukan.');
    }
    if (tx.status !== 'COMPLETED' || tx.type === 'RETURN' || tx.type === 'VOID') {
      throw new Error('Hanya transaksi penjualan berstatus COMPLETED yang dapat dikonversi ke piutang.');
    }
    if (!Number.isFinite(params.actualPaidAmount) || params.actualPaidAmount < 0) {
      throw new Error('Nominal uang yang diterima tidak valid.');
    }
    if (params.actualPaidAmount >= tx.total) {
      throw new Error(
        `Nominal uang yang diterima (Rp ${params.actualPaidAmount.toLocaleString()}) harus lebih kecil dari total belanja (Rp ${tx.total.toLocaleString()}) untuk mencatat sisa utang.`
      );
    }
    if (tx.receivableId) {
      throw new Error('Transaksi ini sudah terhubung dengan catatan piutang.');
    }

    const customer = await db.customers.get(params.customerId);
    if (!customer || customer.status !== 'ACTIVE') {
      throw new Error('Data pelanggan aktif wajib dipilih untuk pencatatan piutang.');
    }

    const remainingDebt = tx.total - params.actualPaidAmount;
    const receivableId = uuidv4();
    const timestamp = new Date().toISOString();
    const dueDate = params.dueDate || addDays(new Date(), customer.defaultDueDateDays || 30).toISOString();
    const localDate = getLocalDateString(new Date(timestamp));

    await db.transaction(
      'rw',
      [db.receivables, db.receivablePayments, db.financeEvents, db.transactions, db.syncQueue],
      async () => {
        // Batch 7 — Idempotensi: cek duplikat SEBELUM membuat, di dalam
        // transaksi. Retry/klik ganda setelah konversi pertama (yang
        // sudah menulis receivable + tx.receivableId secara atomik)
        // tertahan di sini, bukan membuat piutang kedua.
        const existingReceivable = await db.receivables
          .where('transactionId')
          .equals(tx.transactionId)
          .first();
        if (existingReceivable) {
          throw new Error('Transaksi ini sudah terhubung dengan catatan piutang.');
        }

        // Batch 7 — Limit kredit seperti createSale, dicek di dalam
        // transaksi (baca ulang customer + piutang aktif, bukan snapshot
        // pra-transaksi) agar dua konversi bersamaan tidak sama-sama
        // lolos. Sisa utang konversi ini dihitung sebagai utang baru.
        const freshCustomer = await db.customers.get(params.customerId);
        if (!freshCustomer || freshCustomer.status !== 'ACTIVE') {
          throw new Error('Data pelanggan aktif wajib dipilih untuk pencatatan piutang.');
        }
        const activeDebts = await db.receivables
          .where('customerId')
          .equals(params.customerId)
          .filter((r) => r.remainingAmount > 0 && r.status !== 'VOIDED')
          .toArray();
        const currentDebt = activeDebts.reduce((s, r) => s + Number(r.remainingAmount || 0), 0);
        if (freshCustomer.creditLimit <= 0 || currentDebt + remainingDebt > freshCustomer.creditLimit) {
          throw new Error(
            `Limit kredit pelanggan "${freshCustomer.name}" (Limit: Rp ${freshCustomer.creditLimit.toLocaleString()}, Hutang saat ini: Rp ${currentDebt.toLocaleString()}) tidak mencukupi untuk sisa piutang Rp ${remainingDebt.toLocaleString()}.`
          );
        }

        const receivableIdempotencyKey = uuidv4();
        const receivable: Receivable = {
          receivableId,
          transactionId: tx.transactionId,
          customerId: params.customerId,
          totalAmount: tx.total,
          paidAmount: params.actualPaidAmount,
          remainingAmount: remainingDebt,
          dueDate,
          status: params.actualPaidAmount > 0 ? 'PARTIAL' : 'OPEN',
          sourceType: 'POS_SALE',
          shiftId: tx.shiftId,
          createdAt: timestamp,
          idempotencyKey: receivableIdempotencyKey,
        };
        await cloudSetDoc('receivables', receivableId, receivable, {
          idempotencyKey: receivableIdempotencyKey,
        });

        const existingEvents = await db.financeEvents
          .where('referenceId')
          .equals(tx.transactionId)
          .filter((fe) => fe.referenceType === 'TRANSACTION' && fe.direction === 'IN')
          .toArray();

        let linkedFinanceEventId: string | undefined;

        if (existingEvents.length > 0) {
          const firstEvt = existingEvents[0];
          linkedFinanceEventId = firstEvt.financeEventId;
          await cloudUpdateDoc('financeEvents', firstEvt.financeEventId, {
            amount: params.actualPaidAmount,
            description: `Penyesuaian Tunai Diterima: Rp ${params.actualPaidAmount.toLocaleString()} (Nota #${tx.receiptNumber}, Sisa Rp ${remainingDebt.toLocaleString()} jadi Piutang ${customer.name})`,
          });
        } else if (params.actualPaidAmount > 0) {
          linkedFinanceEventId = uuidv4();
          const financeEventIdempotencyKey = uuidv4();
          await cloudSetDoc('financeEvents', linkedFinanceEventId, {
            financeEventId: linkedFinanceEventId,
            amount: params.actualPaidAmount,
            storageId: tx.moneyStorageId || 'WARUNG',
            direction: 'IN',
            referenceId: tx.transactionId,
            referenceType: 'TRANSACTION',
            description: `Penyesuaian Tunai Diterima Nota #${tx.receiptNumber} (${customer.name})`,
            userId: actor.userId,
            deviceId: params.deviceId,
            shiftId: tx.shiftId,
            timestamp,
            idempotencyKey: financeEventIdempotencyKey,
          }, { idempotencyKey: financeEventIdempotencyKey });
        }

        if (params.actualPaidAmount > 0) {
          const paymentId = uuidv4();
          const dpPaymentIdempotencyKey = uuidv4();
          await cloudSetDoc('receivablePayments', paymentId, {
            paymentId,
            receivableId,
            amount: params.actualPaidAmount,
            paymentMethodId: tx.paymentMethodId || 'CASH',
            moneyStorageId: tx.moneyStorageId || 'WARUNG',
            userId: actor.userId,
            deviceId: params.deviceId,
            shiftId: tx.shiftId,
            financeEventId: linkedFinanceEventId,
            timestamp,
            paymentDate: localDate,
            notes: `Pembayaran awal saat transaksi #${tx.receiptNumber} (Disahkan penyesuaian piutang)`,
            idempotencyKey: dpPaymentIdempotencyKey,
          }, { idempotencyKey: dpPaymentIdempotencyKey });
        }

        await cloudUpdateDoc('transactions', tx.transactionId, {
          customerId: params.customerId,
          paidAmount: params.actualPaidAmount,
          remainingDebtAmount: remainingDebt,
          receivableId,
        });
      }
    );

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId,
      action: 'CONVERT_TO_PARTIAL_RECEIVABLE',
      module: 'POS_TRANSACTIONS',
      referenceId: tx.transactionId,
      before: {
        total: tx.total,
        customerId: tx.customerId,
      },
      after: {
        receivableId,
        paidAmount: params.actualPaidAmount,
        remainingDebt,
        customerId: params.customerId,
      },
    });

    return {
      receivableId,
      remainingDebt,
      receiptNumber: tx.receiptNumber,
    };
  }

  static async processReturnOrVoid(params: {
    transactionId: string;
    userId: string;
    role: string;
    actionType: 'VOID' | 'RETURN' | 'REFUND';
    reason: string;
  }): Promise<void> {
    const actor = await assertSessionRole(['OWNER'], params.userId, 'Akses ditolak: Hanya Owner yang dapat membatalkan (Void/Return) transaksi.');

    const transaction = await db.transactions.get(params.transactionId);
    if (!transaction) throw new Error('Transaksi tidak ditemukan.');
    if (transaction.status === 'VOIDED' || transaction.status === 'CANCELLED') {
      throw new Error('Transaksi sudah dibatalkan sebelumnya.');
    }
    if (transaction.type === 'RETURN' || transaction.type === 'VOID') {
      throw new Error('Transaksi retur/void tidak dapat di-void ulang.');
    }

    // Pre-warm stock movements for items
    for (const item of transaction.items) {
      if (item.isConsignment) continue;
      if (item.isBundle && item.bundleComponentsSnapshot?.length) {
        for (const comp of item.bundleComponentsSnapshot) {
          await StockService.getDerivedStock(comp.componentProductId);
        }
      } else {
        await StockService.getDerivedStock(item.productId);
      }
    }

    const activeShift = await db.shifts
      .filter((s) => s.status === 'OPEN' && s.userId === actor.userId)
      .first();
    const voidShiftId = activeShift ? activeShift.shiftId : transaction.shiftId;

    const timestamp = new Date().toISOString();
    const newStatus = params.actionType === 'VOID' ? 'VOIDED' : 'CANCELLED';
    const pendingMovementAudits: PendingMovementAudit[] = [];
    // Jumlah poin yang benar-benar dikembalikan/dibalik di dalam
    // transaksi ini — dipakai audit log pasca-commit.
    let refundedRedeemedPoints = 0;
    let earnedReversedPoints = 0;

    await db.transaction(
      'rw',
      [
        db.transactions,
        db.stockMovements,
        db.products,
        db.productCosts,
        db.consignmentItems,
        db.receivables,
        db.receivablePayments,
        db.financeEvents,
        db.loyaltyEvents,
        db.customers,
        db.syncQueue,
      ],
      async () => {
        // --- Hitung poin loyalti yang masih boleh dikembalikan/dibalik ---
        // QuickRefund sebelumnya sudah mengembalikan sebagian poin tukar
        // (dilacak kumulatif di transaction.loyaltyPointsRefunded) dan
        // membalik sebagian poin earned (event REVERSAL merujuk ke nota
        // RETURN-nya). Tanpa pengurangan ini, void penuh setelah retur
        // sebagian akan mengembalikan/membalik poin yang sama dua kali.
        // priorReturns dipakai juga di bawah untuk koreksi kas.
        const priorReturns = await db.transactions
          .filter((t) => t.type === 'RETURN' && t.originalTransactionId === params.transactionId)
          .toArray();
        // Batch 7: kuantitas per produk yang sudah dikembalikan via
        // QuickRefund sebelumnya. Void penuh di bawah hanya boleh
        // mengembalikan SISA yang belum diretur — tanpa pengurangan ini
        // stok (termasuk komponen bundle & barang titipan) kembali 2x.
        const alreadyReturnedQtyByProduct = new Map<string, number>();
        for (const pr of priorReturns) {
          for (const prItem of pr.items) {
            alreadyReturnedQtyByProduct.set(
              prItem.productId,
              (alreadyReturnedQtyByProduct.get(prItem.productId) || 0) + (prItem.quantity || 0)
            );
          }
        }
        const redeemedTotal = Math.floor(Number(transaction.loyaltyPointsRedeemed || 0));
        const alreadyRefundedPoints = Math.floor(Number(transaction.loyaltyPointsRefunded || 0));
        // Full void/return: kembalikan SEMUA sisa poin tukar yang belum
        // pernah dikembalikan.
        const pointsToRefundRedeemed = Math.max(0, redeemedTotal - alreadyRefundedPoints);
        let priorEarnedReversed = 0;
        if (priorReturns.length > 0) {
          const priorReversalEvents = await db.loyaltyEvents
            .where('referenceId')
            .anyOf(priorReturns.map((t) => t.transactionId))
            .filter((ev) => ev.type === 'REVERSAL')
            .toArray();
          priorEarnedReversed = priorReversalEvents.reduce(
            (sum, ev) => sum + Math.abs(Number(ev.points || 0)),
            0
          );
        }
        const earnedToReverse = Math.max(
          0,
          Math.floor(Number(transaction.loyaltyPointsEarned || 0)) - priorEarnedReversed
        );

        await cloudUpdateDoc('transactions', params.transactionId, {
          status: newStatus,
          serverTimestamp: timestamp,
          voidReason: params.reason,
          voidActionType: params.actionType,
        });

        // Reverse Stock Movements — hanya sisa kuantitas yang belum
        // pernah diretur via QuickRefund (lihat alreadyReturnedQtyByProduct).
        for (const item of transaction.items) {
          const remainingQty = Math.max(
            0,
            Number(item.quantity || 0) - (alreadyReturnedQtyByProduct.get(item.productId) || 0)
          );
          if (remainingQty <= 0) continue;

          if (item.isConsignment) {
            const ci = await db.consignmentItems.get(item.productId);
            if (ci) {
              await cloudUpdateDoc('consignmentItems', ci.id, {
                currentStock: Number(((ci.currentStock || 0) + remainingQty).toFixed(4)),
                totalSold: Math.max(0, Number(((ci.totalSold || 0) - remainingQty).toFixed(4))),
                updatedAt: timestamp,
              });
            }
            continue;
          }

          if (item.isBundle && item.bundleComponentsSnapshot?.length) {
            const compReversalType =
              params.actionType === 'VOID' ? 'VOID_REVERSAL_IN' : 'BUNDLE_RETURN_COMPONENT_IN';
            for (const comp of item.bundleComponentsSnapshot) {
              const compProduct = await db.products.get(comp.componentProductId);
              if (!compProduct) continue;

              // Komponen dipulihkan proporsional dengan sisa item yang
              // belum diretur: qtyPerBundle x sisa, atau (totalQty /
              // qty item asal) x sisa bila qtyPerBundle tidak ada.
              const compPerUnit = comp.qtyPerBundle
                ? comp.qtyPerBundle
                : Number(item.quantity || 0) > 0
                  ? comp.totalQty / Number(item.quantity)
                  : comp.totalQty;
              const compQtyToRestore = Number((compPerUnit * remainingQty).toFixed(4));
              if (compQtyToRestore <= 0) continue;

              // Batch 3 Grup A: strict — komponen paket void/retur tidak
              // boleh memakai faktor 1:1 diam-diam.
              const baseQty = ProductService.convertToBaseUnitStrict(compProduct, compQtyToRestore, comp.unit).baseQty;
              await this.writeStockMovementInTx({
                product: compProduct,
                movementType: compReversalType,
                qty: compQtyToRestore,
                unit: comp.unit,
                baseQty,
                referenceId: params.transactionId,
                transactionId: params.transactionId,
                segmentId:
                  compProduct.productType === 'FRUIT'
                    ? 'BUAH'
                    : compProduct.productType === 'FISH'
                    ? 'IKAN'
                    : 'WARUNG',
                reason:
                  params.reason ||
                  (params.actionType === 'VOID'
                    ? `Batal Transaksi (Void) Komponen Paket ${item.nameSnapshot}`
                    : `Retur Komponen Paket: ${item.nameSnapshot}`),
                costSnapshot: comp.wacSnapshot,
                userId: actor.userId,
                role: actor.role,
                deviceId: transaction.deviceId,
                timestamp,
                pendingAudits: pendingMovementAudits,
              });
            }
          } else {
            const product = await db.products.get(item.productId);
            if (!product) continue;

            // Batch 3 Grup A: strict — void/retur tidak boleh mengembalikan
            // stok dengan faktor 1:1 diam-diam bila satuan item tidak dikenal.
            const { baseQty } = ProductService.convertToBaseUnitStrict(product, remainingQty, item.unit);
            const reversalType = params.actionType === 'VOID' ? 'VOID_REVERSAL_IN' : 'SALE_RETURN_IN';
            await this.writeStockMovementInTx({
              product,
              movementType: reversalType,
              qty: remainingQty,
              unit: item.unit,
              baseQty,
              referenceId: params.transactionId,
              transactionId: params.transactionId,
              segmentId:
                product.productType === 'FRUIT' || transaction.moneyStorageId === 'BUAH'
                  ? 'BUAH'
                  : transaction.moneyStorageId === 'IKAN'
                  ? 'IKAN'
                  : 'WARUNG',
              reason: params.reason || reversalType,
              costSnapshot: item.hppSnapshot ?? product.hpp,
              userId: actor.userId,
              role: actor.role,
              deviceId: transaction.deviceId,
              timestamp,
              pendingAudits: pendingMovementAudits,
            });
          }
        }

        // Lookup linked Receivable (for GAJIAN, partial-payment SALE, or converted transactions)
        let receivable = transaction.receivableId
          ? await db.receivables.get(transaction.receivableId)
          : undefined;
        if (!receivable) {
          receivable = await db.receivables.where('transactionId').equals(params.transactionId).first();
        }

        // Compute net actual cash collected per storageId so partial DP / GAJIAN / partial QuickRefunds never over-refund
        const netCollectedByStorage = new Map<MoneyStorageId, number>();

        const txInEvents = await db.financeEvents
          .where('referenceId')
          .equals(params.transactionId)
          .filter((fe) => fe.referenceType === 'TRANSACTION' && fe.direction === 'IN' && !fe.isNonCash)
          .toArray();
        for (const fe of txInEvents) {
          netCollectedByStorage.set(
            fe.storageId,
            (netCollectedByStorage.get(fe.storageId) || 0) + Number(fe.amount || 0)
          );
        }

        if (receivable) {
          const recPayEvents = await db.financeEvents
            .where('referenceId')
            .equals(receivable.receivableId)
            .filter((fe) => fe.referenceType === 'RECEIVABLE_PAYMENT' && fe.direction === 'IN' && !fe.isNonCash)
            .toArray();
          for (const fe of recPayEvents) {
            netCollectedByStorage.set(
              fe.storageId,
              (netCollectedByStorage.get(fe.storageId) || 0) + Number(fe.amount || 0)
            );
          }

          if (receivable.status !== 'VOIDED') {
            await cloudUpdateDoc('receivables', receivable.receivableId, {
              status: 'VOIDED',
              remainingAmount: 0,
            });
          }
        }

        // Subtract any cash refunds already issued via prior QuickRefund RETURN transactions
        // (priorReturns sudah diambil di awal transaksi ini, dipakai juga
        // untuk koreksi poin loyalti di atas).
        for (const pr of priorReturns) {
          const prOutEvents = await db.financeEvents
            .where('referenceId')
            .equals(pr.transactionId)
            .filter((fe) => fe.direction === 'OUT' && !fe.isNonCash)
            .toArray();
          for (const outEv of prOutEvents) {
            netCollectedByStorage.set(
              outEv.storageId,
              (netCollectedByStorage.get(outEv.storageId) || 0) - Number(outEv.amount || 0)
            );
          }
        }

        // Issue exact cash reversal per storageId
        for (const [storageId, netCollected] of netCollectedByStorage.entries()) {
          if (netCollected <= 0) continue;
          const reverseFinance: FinanceEvent = {
            financeEventId: uuidv4(),
            amount: netCollected,
            storageId,
            direction: 'OUT',
            referenceId: params.transactionId,
            referenceType: params.actionType === 'VOID' ? 'VOID' : 'RETURN',
            description: `${params.actionType} Transaksi #${transaction.receiptNumber} (${transaction.paymentMethodId}) • ${params.reason}`,
            userId: actor.userId,
            deviceId: transaction.deviceId,
            shiftId: voidShiftId,
            timestamp,
          };
          await cloudSetDoc('financeEvents', reverseFinance.financeEventId, reverseFinance);
        }

        // Reverse Loyalty Points if earned — hanya sisa yang belum dibalik
        // oleh QuickRefund sebelumnya (earnedToReverse sudah dikurangi
        // priorEarnedReversed di awal transaksi ini).
        if (earnedToReverse > 0 && transaction.customerId) {
          await LoyaltyEngine.recordReversalEvent(
            transaction.customerId,
            earnedToReverse,
            params.transactionId
          );
          earnedReversedPoints = earnedToReverse;
        }

        // Kembalikan poin yang dulu ditukar (follow-up Batch 3: poin
        // tukar hangus saat void/return). Full void/return: semua sisa
        // poin tukar kembali ke saldo pelanggan. Atomik di dalam
        // transaksi Dexie yang sama via refundRedeemedPointsInTx —
        // bila void gagal, poin tidak berubah. Counter kumulatif
        // loyaltyPointsRefunded diperbarui agar retur berikutnya
        // (bila ada) tidak mengembalikan poin yang sama dua kali.
        if (pointsToRefundRedeemed > 0 && transaction.customerId) {
          refundedRedeemedPoints = await LoyaltyEngine.refundRedeemedPointsInTx({
            customerId: transaction.customerId,
            points: pointsToRefundRedeemed,
            transactionId: params.transactionId,
            returnTransactionId: params.transactionId,
            receiptNumber: transaction.receiptNumber,
            timestamp,
          });
          if (refundedRedeemedPoints > 0) {
            await cloudUpdateDoc('transactions', params.transactionId, {
              loyaltyPointsRefunded: alreadyRefundedPoints + refundedRedeemedPoints,
            });
          }
        }
      }
    );

    // Post-commit Audit Logs
    for (const a of pendingMovementAudits) {
      await AuditEngine.log({
        userId: a.userId,
        role: a.role,
        deviceId: a.deviceId,
        action: `STOCK_MOVEMENT_${a.movementType}`,
        module: 'INVENTORY',
        referenceId: a.stockMovementId,
        after: {
          productId: a.productId,
          productName: a.productName,
          movementType: a.movementType,
          qty: a.qty,
          unit: a.unit,
          baseQty: a.baseQty,
          delta: a.delta,
          newDerivedStock: a.newDerivedStock,
          reason: a.reason,
        },
      });
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: transaction.deviceId,
      action: `${params.actionType}_TRANSACTION`,
      module: 'POS',
      referenceId: params.transactionId,
      reason: params.reason,
      after: { ...transaction, status: newStatus },
    });

    // Audit pengembalian poin tukar (ditulis setelah commit; pengembalian
    // poin sendiri sudah terjadi atomik di dalam transaksi di atas).
    if (refundedRedeemedPoints > 0 && transaction.customerId) {
      await AuditEngine.log({
        userId: actor.userId,
        role: actor.role,
        deviceId: transaction.deviceId,
        action: 'LOYALTY_POINTS_REFUNDED',
        module: 'CUSTOMERS',
        referenceId: params.transactionId,
        after: {
          customerId: transaction.customerId,
          loyaltyPointsRefunded: refundedRedeemedPoints,
          loyaltyPointsRefundedCumulative:
            Math.floor(Number(transaction.loyaltyPointsRefunded || 0)) + refundedRedeemedPoints,
          loyaltyPointsRedeemed: transaction.loyaltyPointsRedeemed || 0,
          loyaltyPointsEarnedReversed: earnedReversedPoints,
          receiptNumber: transaction.receiptNumber,
        },
      });
    }
  }

  static async voidTransaction(
    transactionId: string,
    userId: string,
    deviceId: string,
    reason: string
  ): Promise<void> {
    const actor = await assertSessionRole(['OWNER'], userId, 'Akses ditolak: Hanya Owner yang dapat melakukan VOID transaksi.');
    await this.processReturnOrVoid({
      transactionId,
      userId: actor.userId,
      role: actor.role,
      actionType: 'VOID',
      reason,
    });
  }

  static async processQuickRefund(params: {
    originalTransactionId: string;
    staffId: string;
    staffName: string;
    staffRole: string;
    authorizedBy: string;
    reason: string;
    itemsToReturn: {
      productId: string;
      nameSnapshot: string;
      quantity: number;
      unit: string;
      unitPrice: number;
      subtotal: number;
      restock: boolean;
      isBundle?: boolean;
      isConsignment?: boolean;
      bundleComponentsSnapshot?: any[];
    }[];
    refundAmount: number;
    refundStorageId: MoneyStorageId;
    refundPaymentMethod: string;
    notes?: string;
  }): Promise<Transaction> {
    const startTime = performance.now();
    const actor = await assertSessionRole(['OWNER', 'KASIR'], params.staffId);

    if (actor.role !== 'OWNER' && !params.authorizedBy?.trim()) {
      throw new Error('Otorisasi Owner/Manager wajib diisi sebelum memproses Quick Refund.');
    }

    const originalTx = await db.transactions.get(params.originalTransactionId);
    if (!originalTx) {
      throw new Error('Transaksi asal tidak ditemukan.');
    }
    if (
      originalTx.status === 'VOIDED' ||
      originalTx.status === 'CANCELLED' ||
      originalTx.type === 'RETURN' ||
      originalTx.type === 'VOID'
    ) {
      throw new Error('Transaksi asal sudah dibatalkan atau merupakan nota retur.');
    }
    if (!params.itemsToReturn || params.itemsToReturn.length === 0) {
      throw new Error('Pilih minimal satu barang untuk diretur.');
    }
    if (!Number.isFinite(params.refundAmount) || params.refundAmount <= 0) {
      throw new Error('Nominal pengembalian dana harus lebih besar dari Rp 0.');
    }

    // 0. Cumulative Return & Proportional Discount Validation
    let pastReturns: Transaction[] = [];
    try {
      pastReturns = await db.transactions
        .where('originalTransactionId')
        .equals(originalTx.transactionId)
        .filter((tx) => tx.type === 'RETURN')
        .toArray();
    } catch {
      pastReturns = await db.transactions
        .filter(
          (tx) =>
            tx.type === 'RETURN' &&
            (tx.originalTransactionId === originalTx.transactionId ||
              tx.originalReceiptNumber === originalTx.receiptNumber)
        )
        .toArray();
    }

    const alreadyReturnedMap = new Map<string, number>();
    let priorReturnedAmount = 0;
    for (const pr of pastReturns) {
      priorReturnedAmount += Number(pr.total || 0);
      for (const item of pr.items) {
        const current = alreadyReturnedMap.get(item.productId) || 0;
        alreadyReturnedMap.set(item.productId, current + (item.quantity || 0));
      }
    }

    let selectedGrossRefund = 0;
    for (const retItem of params.itemsToReturn) {
      if (!Number.isFinite(retItem.quantity) || retItem.quantity <= 0) {
        throw new Error(`Kuantitas retur tidak valid untuk "${retItem.nameSnapshot}".`);
      }
      const origItem = originalTx.items.find((i) => i.productId === retItem.productId);
      if (!origItem) {
        throw new Error(`Barang "${retItem.nameSnapshot}" tidak ditemukan pada transaksi asal.`);
      }
      const alreadyReturned = alreadyReturnedMap.get(retItem.productId) || 0;
      const maxAvailable = Math.max(0, origItem.quantity - alreadyReturned);
      if (retItem.quantity > maxAvailable + 0.001) {
        throw new Error(
          `Kuantitas retur untuk "${retItem.nameSnapshot}" (${retItem.quantity}) melebihi sisa yang dapat diretur (${maxAvailable} ${retItem.unit}).`
        );
      }
      selectedGrossRefund += retItem.quantity * origItem.unitPrice;
    }

    const remainingTxRefundable = Math.max(0, Number(originalTx.total || 0) - priorReturnedAmount);
    const origSubtotal = Number(originalTx.subtotal || 0);
    const discountRatio =
      origSubtotal > 0 ? Math.max(0, Math.min(1, Number(originalTx.total || 0) / origSubtotal)) : 1;
    const maxProportionalRefund = Math.min(
      remainingTxRefundable,
      Math.round(selectedGrossRefund * discountRatio)
    );

    if (params.refundAmount > maxProportionalRefund + 1) {
      throw new Error(
        `Nominal pengembalian (Rp ${params.refundAmount.toLocaleString()}) melebihi nilai bersih proporsional setelah diskon / sisa transaksi (Maks: Rp ${maxProportionalRefund.toLocaleString()}).`
      );
    }

    // Pre-warm stock movements (barang titipan tidak memakai derived stock)
    for (const item of params.itemsToReturn) {
      if (item.isConsignment) continue;
      if (item.isBundle && item.bundleComponentsSnapshot?.length) {
        for (const comp of item.bundleComponentsSnapshot) {
          await StockService.getDerivedStock(comp.componentProductId);
        }
      } else {
        await StockService.getDerivedStock(item.productId);
      }
    }

    const timestamp = new Date().toISOString();
    const returnTxId = uuidv4();
    const shortCode = Date.now().toString().slice(-4);
    const returnReceiptNumber = `RET-${originalTx.receiptNumber.replace(/^INV-/, '')}-${shortCode}`;

    // Poin tukar yang sudah dikembalikan oleh retur sebelumnya (kumulatif
    // di originalTx.loyaltyPointsRefunded) dan jumlah poin tukar yang
    // dikembalikan oleh retur ini — dipakai update kumulatif di langkah 5
    // dan audit log pasca-commit.
    const alreadyRefundedRedeemedPoints = Math.floor(Number(originalTx.loyaltyPointsRefunded || 0));
    let refundedRedeemedPoints = 0;

    const activeShift = await db.shifts
      .filter((s) => s.status === 'OPEN' && s.userId === actor.userId)
      .first();
    const returnShiftId = activeShift ? activeShift.shiftId : originalTx.shiftId;

    const pendingMovementAudits: PendingMovementAudit[] = [];

    const returnItems: TransactionItem[] = params.itemsToReturn.map((i) => {
      const origItem = originalTx.items.find((o) => o.productId === i.productId);
      const effectiveUnitPrice = origItem ? Math.round(origItem.unitPrice * discountRatio) : i.unitPrice;
      const effectiveSubtotal = Math.round(i.quantity * effectiveUnitPrice);
      return {
        productId: i.productId,
        nameSnapshot: i.nameSnapshot,
        barcodeSnapshot: origItem?.barcodeSnapshot || '',
        quantity: i.quantity,
        unit: i.unit,
        unitPrice: effectiveUnitPrice,
        priceSource: 'NORMAL',
        discount: 0,
        netPrice: effectiveUnitPrice,
        subtotal: effectiveSubtotal,
        hppSnapshot: origItem?.hppSnapshot,
        isBundle: i.isBundle,
        isConsignment: i.isConsignment,
        bundleComponentsSnapshot: i.bundleComponentsSnapshot,
      };
    });

    // Rekonsiliasi total nota retur: total = sum(subtotal item retur), bukan
    // params.refundAmount. Kas yang benar-benar keluar tetap memakai
    // params.refundAmount (actualCashRefund); selisih pembulatan per item
    // terhadap refundAmount dicatat di laporan, bukan disamakan paksa.
    const returnTotal = returnItems.reduce((s, i) => s + (i.subtotal || 0), 0);

    const returnTx: Transaction = {
      transactionId: returnTxId,
      receiptNumber: returnReceiptNumber,
      type: 'RETURN',
      status: 'COMPLETED',
      customerId: originalTx.customerId,
      cashierId: actor.userId,
      deviceId: originalTx.deviceId,
      shiftId: returnShiftId,
      items: returnItems,
      subtotal: returnTotal,
      discount: 0,
      total: returnTotal,
      paymentMethodId: params.refundPaymentMethod,
      moneyStorageId: params.refundStorageId,
      loyaltyPointsEarned: 0,
      clientTimestamp: timestamp,
      originalTransactionId: originalTx.transactionId,
      originalReceiptNumber: originalTx.receiptNumber,
      returnReason: params.reason,
      authorizedBy: params.authorizedBy,
      isRestocked: params.itemsToReturn.some((i) => i.restock),
    };

    await db.transaction(
      'rw',
      [
        db.transactions,
        db.stockMovements,
        db.products,
        db.productCosts,
        db.consignmentItems,
        db.receivables,
        db.financeEvents,
        db.loyaltyEvents,
        db.customers,
        db.syncQueue,
      ],
      async () => {
        // 1. Stock Movements
        for (const item of params.itemsToReturn) {
          if (item.quantity <= 0) continue;

          // Batch 7: barang titipan — pulihkan stok titipan seperti
          // processReturnOrVoid. Sebelumnya uang kembali tapi
          // currentStock tidak pulih dan totalSold tetap terhitung
          // terjual. restock=true: stok kembali + totalSold berkurang.
          // restock=false (rusak/cacat): barang tidak kembali ke stok
          // jual, tapi penjualan batal sehingga totalSold tetap dikurangi.
          if (item.isConsignment) {
            const ci = await db.consignmentItems.get(item.productId);
            if (ci) {
              await cloudUpdateDoc('consignmentItems', ci.id, {
                ...(item.restock
                  ? { currentStock: Number(((ci.currentStock || 0) + item.quantity).toFixed(4)) }
                  : {}),
                totalSold: Math.max(0, Number(((ci.totalSold || 0) - item.quantity).toFixed(4))),
                updatedAt: timestamp,
              });
            }
            continue;
          }

          if (item.isBundle && item.bundleComponentsSnapshot?.length) {
            for (const comp of item.bundleComponentsSnapshot) {
              const compProduct = await db.products.get(comp.componentProductId);
              if (!compProduct) continue;

              const compSegmentId =
                compProduct.productType === 'FRUIT'
                  ? 'BUAH'
                  : compProduct.productType === 'FISH'
                  ? 'IKAN'
                  : 'WARUNG';
              const totalCompQty = comp.qtyPerBundle
                ? comp.qtyPerBundle * item.quantity
                : comp.totalQty;
              // Batch 3 Grup A: strict — komponen paket QuickRefund tidak
              // boleh memakai faktor 1:1 diam-diam.
              const baseQty = ProductService.convertToBaseUnitStrict(compProduct, totalCompQty, comp.unit).baseQty;

              await this.writeStockMovementInTx({
                product: compProduct,
                movementType: item.restock ? 'BUNDLE_RETURN_COMPONENT_IN' : 'DAMAGED_OUT',
                qty: totalCompQty,
                unit: comp.unit,
                baseQty,
                referenceId: returnTxId,
                transactionId: returnTxId,
                segmentId: compSegmentId,
                reason: item.restock
                  ? `Retur Paket (${params.reason}): ${item.nameSnapshot}`
                  : `Barang Rusak Cacat (${params.reason}): ${comp.nameSnapshot}`,
                costSnapshot: comp.wacSnapshot,
                userId: actor.userId,
                role: actor.role,
                deviceId: originalTx.deviceId,
                timestamp,
                pendingAudits: pendingMovementAudits,
              });
            }
          } else {
            const product = await db.products.get(item.productId);
            if (!product) continue;

            // Batch 3 Grup A: strict — QuickRefund tidak boleh mengembalikan
            // stok dengan faktor 1:1 diam-diam bila satuan item tidak dikenal.
            const baseQty = ProductService.convertToBaseUnitStrict(product, item.quantity, item.unit).baseQty;
            const segmentId =
              product.productType === 'FRUIT' || originalTx.moneyStorageId === 'BUAH'
                ? 'BUAH'
                : originalTx.moneyStorageId === 'IKAN'
                ? 'IKAN'
                : 'WARUNG';

            await this.writeStockMovementInTx({
              product,
              movementType: item.restock ? 'SALE_RETURN_IN' : 'DAMAGED_OUT',
              qty: item.quantity,
              unit: item.unit,
              baseQty,
              referenceId: returnTxId,
              transactionId: returnTxId,
              segmentId,
              reason: item.restock
                ? `Quick Refund (${params.reason}): ${item.nameSnapshot}`
                : `Barang Rusak Tidak Direstock (${params.reason}): ${item.nameSnapshot}`,
              costSnapshot: product.hpp ?? 0,
              userId: actor.userId,
              role: actor.role,
              deviceId: originalTx.deviceId,
              timestamp,
              pendingAudits: pendingMovementAudits,
            });
          }
        }

        // 2. Finance Outflow & Receivable Deduction
        let deductedFromReceivable = 0;
        let actualCashRefund = params.refundAmount;

        let linkedReceivable = originalTx.receivableId
          ? await db.receivables.get(originalTx.receivableId)
          : undefined;
        if (!linkedReceivable) {
          linkedReceivable = await db.receivables
            .where('transactionId')
            .equals(originalTx.transactionId)
            .first();
        }

        if (linkedReceivable && linkedReceivable.remainingAmount > 0 && linkedReceivable.status !== 'VOIDED') {
          deductedFromReceivable = Math.min(params.refundAmount, linkedReceivable.remainingAmount);
          actualCashRefund = params.refundAmount - deductedFromReceivable;

          const newRemaining = Math.max(0, linkedReceivable.remainingAmount - deductedFromReceivable);
          const newStatus =
            newRemaining === 0
              ? 'PAID'
              : linkedReceivable.paidAmount > 0
              ? 'PARTIAL'
              : linkedReceivable.status;

          await cloudUpdateDoc('receivables', linkedReceivable.receivableId, {
            remainingAmount: newRemaining,
            status: newStatus,
          });
        }

        if (actualCashRefund > 0) {
          const refundFinance: FinanceEvent = {
            financeEventId: uuidv4(),
            amount: actualCashRefund,
            storageId: params.refundStorageId,
            direction: 'OUT',
            referenceId: returnTxId,
            referenceType: 'RETURN',
            description: `Pengembalian Uang (Quick Refund) Nota #${returnReceiptNumber} dari #${originalTx.receiptNumber} (${params.refundPaymentMethod}) • ${params.reason}${
              deductedFromReceivable > 0
                ? ` [Potong Piutang: Rp ${deductedFromReceivable.toLocaleString()}]`
                : ''
            }`,
            userId: actor.userId,
            deviceId: originalTx.deviceId,
            shiftId: returnShiftId,
            timestamp,
          };
          await cloudSetDoc('financeEvents', refundFinance.financeEventId, refundFinance);
        }

        // Refund ini melunasi transaksi bila kumulatif uang yang sudah
        // dikembalikan (nota retur sebelumnya + refund ini) mencapai
        // total transaksi asal. Dipakai juga di langkah 3b: pada refund
        // pelunasan, semua sisa poin (tukar maupun earned) dikembalikan
        // agar tidak ada sisa pembulatan yang hangus.
        const isCumulativeFullRefund =
          priorReturnedAmount + params.refundAmount >= Number(originalTx.total || 0) - 1;

        // 3. Proportional Loyalty Reversal
        if (originalTx.loyaltyPointsEarned > 0 && originalTx.customerId) {
          const ratio = Math.min(1, params.refundAmount / Math.max(1, originalTx.total));
          // Cap kumulatif: retur kedua/ketiga tidak boleh membalik earned
          // melebihi yang pernah diperoleh (pembulatan Math.round di tiap
          // retur bisa menjumlah melebihi earned). Sisa yang belum dibalik
          // dihitung dari event REVERSAL retur sebelumnya.
          let priorEarnedReversed = 0;
          if (pastReturns.length > 0) {
            const priorReversalEvents = await db.loyaltyEvents
              .where('referenceId')
              .anyOf(pastReturns.map((t) => t.transactionId))
              .filter((ev) => ev.type === 'REVERSAL')
              .toArray();
            priorEarnedReversed = priorReversalEvents.reduce(
              (sum, ev) => sum + Math.abs(Number(ev.points || 0)),
              0
            );
          }
          const earnedRemaining = Math.max(
            0,
            Math.floor(Number(originalTx.loyaltyPointsEarned)) - priorEarnedReversed
          );
          const pointsToReverse = isCumulativeFullRefund
            ? earnedRemaining
            : Math.min(earnedRemaining, Math.round(originalTx.loyaltyPointsEarned * ratio));
          if (pointsToReverse > 0) {
            await LoyaltyEngine.recordReversalEvent(
              originalTx.customerId,
              pointsToReverse,
              returnTxId
            );
          }
        }

        // 3b. Pengembalian poin yang ditukar (follow-up Batch 3: poin
        // tukar hangus saat retur sebagian).
        // Rumus proporsional: refundAmount / total transaksi asal —
        // SAMA dengan rasio pembalikan earned di atas, karena yang
        // dikembalikan adalah uang yang benar-benar keluar
        // (params.refundAmount), bukan subtotal item retur (returnTotal
        // bisa selisih pembulatan per item). floor agar tidak pernah
        // mengembalikan poin lebih dari nilai uangnya; bila refund ini
        // melunasi transaksi, kembalikan SEMUA sisa poin agar tidak ada
        // sisa pembulatan yang hangus. Total kumulatif dibatasi
        // loyaltyPointsRedeemed asli via remainingRedeemed.
        if (Number(originalTx.loyaltyPointsRedeemed || 0) > 0 && originalTx.customerId) {
          const remainingRedeemed = Math.max(
            0,
            Math.floor(Number(originalTx.loyaltyPointsRedeemed)) - alreadyRefundedRedeemedPoints
          );
          const ratio = Math.min(1, params.refundAmount / Math.max(1, originalTx.total));
          let pointsToRefund = isCumulativeFullRefund
            ? remainingRedeemed
            : Math.floor(Number(originalTx.loyaltyPointsRedeemed) * ratio);
          pointsToRefund = Math.max(0, Math.min(remainingRedeemed, pointsToRefund));
          if (pointsToRefund > 0) {
            refundedRedeemedPoints = await LoyaltyEngine.refundRedeemedPointsInTx({
              customerId: originalTx.customerId,
              points: pointsToRefund,
              transactionId: originalTx.transactionId,
              returnTransactionId: returnTxId,
              receiptNumber: originalTx.receiptNumber,
              timestamp,
            });
          }
        }

        // 4. Persist Return Transaction
        await cloudSetDoc('transactions', returnTxId, returnTx);

        // 5. Update Original Transaction cumulatively
        // (isCumulativeFullRefund sudah dihitung sebelum langkah 3.)
        const updateOriginal: Partial<Transaction> = {
          voidReason: `Ada pengembalian dana: ${returnReceiptNumber} (${params.reason})`,
          voidActionType: 'REFUND',
          approvalStatus: 'APPROVED',
          // Counter kumulatif poin tukar yang dikembalikan — retur
          // berikutnya membaca field ini agar tidak mengembalikan poin
          // yang sama dua kali.
          ...(refundedRedeemedPoints > 0
            ? { loyaltyPointsRefunded: alreadyRefundedRedeemedPoints + refundedRedeemedPoints }
            : {}),
        };
        if (isCumulativeFullRefund) {
          updateOriginal.status = 'VOIDED';
        }
        await cloudUpdateDoc('transactions', originalTx.transactionId, updateOriginal);
      }
    );

    // 6. Post-commit Audit Logging
    for (const a of pendingMovementAudits) {
      await AuditEngine.log({
        userId: a.userId,
        role: a.role,
        deviceId: a.deviceId,
        action: `STOCK_MOVEMENT_${a.movementType}`,
        module: 'INVENTORY',
        referenceId: a.stockMovementId,
        after: {
          productId: a.productId,
          productName: a.productName,
          movementType: a.movementType,
          qty: a.qty,
          unit: a.unit,
          baseQty: a.baseQty,
          delta: a.delta,
          newDerivedStock: a.newDerivedStock,
          reason: a.reason,
        },
      });
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: originalTx.deviceId,
      action: 'QUICK_REFUND',
      module: 'TRANSACTIONS',
      referenceId: returnTxId,
      reason: `${params.reason} (Otorisasi: ${params.authorizedBy})`,
      after: returnTx,
    });

    // Audit pengembalian poin tukar (ditulis setelah commit; pengembalian
    // poin sendiri sudah terjadi atomik di dalam transaksi di atas).
    if (refundedRedeemedPoints > 0 && originalTx.customerId) {
      await AuditEngine.log({
        userId: actor.userId,
        role: actor.role,
        deviceId: originalTx.deviceId,
        action: 'LOYALTY_POINTS_REFUNDED',
        module: 'CUSTOMERS',
        referenceId: returnTxId,
        after: {
          customerId: originalTx.customerId,
          originalTransactionId: originalTx.transactionId,
          loyaltyPointsRefunded: refundedRedeemedPoints,
          loyaltyPointsRefundedCumulative:
            alreadyRefundedRedeemedPoints + refundedRedeemedPoints,
          loyaltyPointsRedeemed: originalTx.loyaltyPointsRedeemed || 0,
          receiptNumber: originalTx.receiptNumber,
        },
      });
    }

    PerformanceTracker.recordTransactionMetric({
      transactionId: returnTxId,
      receiptNumber: returnReceiptNumber,
      type: 'VOID',
      durationMs: Math.max(1, Math.round(performance.now() - startTime)),
      itemCount: params.itemsToReturn.length,
      timestamp,
    });

    return returnTx;
  }

  static async settleReceivable(params: {
    cashierId: string;
    role?: string;
    deviceId: string;
    shiftId: string;
    customerId: string;
    receivableId: string;
    amount: number;
    paymentMethodId: string;
    moneyStorageId: MoneyStorageId;
    paymentDate?: string;
    notes?: string;
    /**
     * Kunci idempotensi pembayaran (Batch 2 Grup A). Satu uuid per
     * alokasi/pembayaran; retry dengan key yang sama mengembalikan hasil
     * pembayaran yang sudah ada. Bila tidak dikirim, dibuat di
     * FinanceService.recordReceivablePayment.
     */
    idempotencyKey?: string;
  }): Promise<{ financeEventId: string; paymentId: string; remainingAmount: number; status: 'PARTIAL' | 'PAID' }> {
    const result = await FinanceService.recordReceivablePayment(params);
    return {
      financeEventId: result.financeEventId,
      paymentId: result.paymentId,
      remainingAmount: result.remainingAmount,
      status: result.status,
    };
  }
}
