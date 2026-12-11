import { v4 as uuidv4 } from 'uuid';
import { db } from '../database';
import type { Purchase, PurchaseItem, MoneyStorageId, Product, FinanceEvent, StockMovement } from '../types';
import { AuditEngine } from '../audit-engine';
import { getMovementDelta, isMovementIn } from './stock-service';
import { FinanceService } from './finance-service';
import { ShiftService } from './shift-service';
import { cloudSetDoc, cloudUpdateDoc } from '../firestore-realtime';
import { assertSessionRole } from '../utils/security-guard';

export class PurchaseService {
  /**
   * Stok turunan murni dari stockMovements lokal (aman di dalam db.transaction).
   * Meniru TransactionEngine.computeDexieDerivedStock.
   */
  private static async computeLocalDerivedStock(productId: string, fallbackProduct?: Product): Promise<number> {
    const movements = await db.stockMovements.where('productId').equals(productId).toArray();
    const seenIds = new Set<string>();
    let derived = 0;
    let hasMovement = false;
    for (const m of movements) {
      const key =
        m.stockMovementId ||
        `${m.referenceId}_${m.movementType}_${m.clientTimestamp || m.timestamp || ''}`;
      if (seenIds.has(key)) continue;
      seenIds.add(key);
      hasMovement = true;
      derived += m.movementType ? getMovementDelta(m) : Number(m.quantity || 0);
    }
    if (!hasMovement) {
      const product = fallbackProduct || (await db.products.get(productId));
      const cachedStock = Number(product?.stock || 0);
      if (product && product.productType !== 'BUNDLE' && cachedStock > 0) {
        return Number(cachedStock.toFixed(4));
      }
      return 0;
    }
    return Number(derived.toFixed(4));
  }

  /**
   * Cerminan CostingEngine.calculateNewWac dengan stok turunan lokal (tanpa
   * panggilan Firestore seperti StockService.getDerivedStock), sehingga aman
   * dan konsisten di dalam db.transaction — termasuk bila produk yang sama
   * muncul dua kali dalam satu faktur (entri kedua melihat hasil entri pertama).
   */
  private static async calculateNewWacInTx(params: {
    productId: string;
    purchaseQty: number;
    purchasePrice: number;
    discountPerUnit?: number;
    additionalCostTotal?: number;
  }): Promise<number> {
    const product = await db.products.get(params.productId);
    const cost = await db.productCosts.get(params.productId);
    if (!product) throw new Error('Product not found');
    const discountPerUnit = params.discountPerUnit || 0;
    const additionalCostAllocated = params.additionalCostTotal || 0;

    const derivedStock = await this.computeLocalDerivedStock(params.productId, product);
    const currentStock = Math.max(0, Number.isFinite(derivedStock) ? derivedStock : Number(product.stock || 0));
    const currentHpp = cost?.hpp ?? product.hpp ?? 0;

    const effectiveUnitPrice = Math.max(0, params.purchasePrice - discountPerUnit);
    const effectivePurchaseCost = params.purchaseQty * effectiveUnitPrice + additionalCostAllocated;

    if (currentStock === 0) {
      const unitCost =
        params.purchaseQty > 0
          ? Math.round(effectivePurchaseCost / params.purchaseQty)
          : Math.round(effectiveUnitPrice);
      return Number.isFinite(unitCost) && unitCost >= 0 ? unitCost : 0;
    }

    const oldStockValue = currentStock * currentHpp;
    const totalNewStock = currentStock + params.purchaseQty;
    if (totalNewStock <= 0) {
      return Math.round(effectiveUnitPrice);
    }

    const newWac = (oldStockValue + effectivePurchaseCost) / totalNewStock;
    return Number.isFinite(newWac) && newWac >= 0 ? Math.round(newWac) : Math.round(currentHpp);
  }

  /**
   * Cerminan CostingEngine.updateHpp tanpa assertSessionRole (aktor sudah
   * diverifikasi OWNER/MANAGER di awal createPurchase; assert itu membaca
   * db.users yang tidak termasuk cakupan transaksi).
   */
  private static async applyHppInTx(productId: string, newHpp: number, timestamp: string): Promise<void> {
    const roundedHpp = Math.round(newHpp);
    await cloudSetDoc('productCosts', productId, {
      productId,
      hpp: roundedHpp,
      updatedAt: timestamp
    });

    const product = await db.products.get(productId);
    let updatedRules = product?.conversionRules;
    if (product && Array.isArray(product.conversionRules) && product.conversionRules.length > 0) {
      updatedRules = product.conversionRules.map(rule => {
        if (rule.isHppManual) return rule;
        if (rule.hpp !== undefined || rule.factor > 0) {
          return {
            ...rule,
            hpp: Math.round(roundedHpp * (rule.factor || 1)),
            isHppManual: false
          };
        }
        return rule;
      });
    }

    const updates: Partial<Product> = {
      hpp: roundedHpp,
      updatedAt: timestamp,
      ...(updatedRules ? { conversionRules: updatedRules } : {})
    };
    await cloudUpdateDoc('products', productId, updates);
  }

  /**
   * Menulis satu StockMovement PURCHASE_IN + update stok turunan produk di
   * dalam transaksi (cerminan StockService.recordMovement tanpa pre-warm
   * Firestore dan tanpa AuditEngine.log). Audit dikumpulkan pemanggil untuk
   * dicatat setelah commit.
   */
  private static async writePurchaseMovementInTx(params: {
    product: Product;
    quantity: number;
    unit: string;
    baseQty: number;
    purchaseId: string;
    segmentId: string;
    reason: string;
    costSnapshot: number;
    userId: string;
    deviceId: string;
    timestamp: string;
    pendingAudits: Array<{
      stockMovementId: string;
      productId: string;
      productName: string;
      qty: number;
      unit: string;
      baseQty: number;
      delta: number;
      newDerivedStock: number;
      reason: string;
    }>;
  }): Promise<number> {
    const { product } = params;
    const unit = (params.unit || product.baseUnit || 'PCS').trim().toUpperCase();
    const baseQty = Math.abs(params.baseQty);
    const movementDelta = getMovementDelta({ movementType: 'PURCHASE_IN', baseQty });
    const stockMovementId = uuidv4();
    const movement: StockMovement = {
      stockMovementId,
      productId: product.productId,
      referenceId: params.purchaseId,
      transactionId: params.purchaseId,
      movementType: 'PURCHASE_IN',
      qty: Math.abs(params.quantity),
      unit,
      baseQty,
      segmentId: params.segmentId,
      clientTimestamp: params.timestamp,
      serverTimestamp: null,
      deviceId: params.deviceId,
      userId: params.userId,
      reason: params.reason,
      costSnapshot: params.costSnapshot,
      createdAt: params.timestamp,
      quantity: movementDelta,
      type: isMovementIn('PURCHASE_IN') ? 'IN' : 'OUT',
      referenceType: 'STOCK_ADJUSTMENT',
      timestamp: params.timestamp
    };

    const derivedBefore = await this.computeLocalDerivedStock(product.productId, product);
    const derivedStock = Number((derivedBefore + movementDelta).toFixed(4));

    await cloudSetDoc('stockMovements', stockMovementId, movement);
    await cloudUpdateDoc('products', product.productId, {
      stock: derivedStock,
      updatedAt: params.timestamp
    });

    params.pendingAudits.push({
      stockMovementId,
      productId: product.productId,
      productName: product.name,
      qty: Math.abs(params.quantity),
      unit,
      baseQty,
      delta: movementDelta,
      newDerivedStock: derivedStock,
      reason: params.reason
    });

    return derivedStock;
  }

  static async createPurchase(params: {
    supplierId: string;
    invoiceNumber: string;
    items: {
      productId: string;
      quantity: number;
      unit: string;
      purchasePrice: number;
      discount: number;
    }[];
    additionalCost?: number;
    additionalCostAllocation?: 'CAPITALIZE_INTO_WAC' | 'OPERATIONAL_EXPENSE';
    additionalCostNotes?: string;
    paymentStatus: 'PAID' | 'PAYABLE' | 'SPAYLATER';
    tenor?: 1 | 3;
    moneyStorageId?: MoneyStorageId;
    userId: string;
    deviceId: string;
  }): Promise<string> {
    const actor = await assertSessionRole(
      ['OWNER'],
      params.userId,
      'Akses ditolak: Hanya Owner yang berwenang mencatat faktur pembelian.'
    );

    // Blokir pembelian selama Stock Opname aktif (Batch 7): stok yang masuk
    // di tengah opname akan mengacaukan selisih fisik vs sistem. Pola sama
    // seperti blokir checkout di transaction-engine.
    const activeOpname = await db.stockOpnames
      .filter((o) => o.status === 'DRAFT' || (o.status as string) === 'FINALIZING')
      .first();
    if (activeOpname) {
      throw new Error(
        `Pembelian ditolak: Sedang ada proses Stock Opname aktif (${activeOpname.opnameId.slice(-6).toUpperCase()}). Selesaikan opname terlebih dahulu agar stok tetap akurat.`
      );
    }

    // Shift open on this device (if any): cash-outs below are attributed to
    // it so the shift's expectedCash reflects the purchase payment.
    const activeShiftId = await ShiftService.getActiveShiftId(params.deviceId);

    if (!params.supplierId?.trim()) {
      throw new Error('Supplier wajib dipilih.');
    }
    const supplier = await db.suppliers.get(params.supplierId);
    if (!supplier) {
      throw new Error('Data supplier tidak ditemukan.');
    }
    const cleanInvoice = (params.invoiceNumber || '').trim();
    if (!cleanInvoice) {
      throw new Error('Nomor faktur / invoice pembelian wajib diisi.');
    }
    if (!Array.isArray(params.items) || params.items.length === 0) {
      throw new Error('Daftar barang pembelian tidak boleh kosong.');
    }

    const additionalCost = Number(params.additionalCost || 0);
    if (!Number.isFinite(additionalCost) || additionalCost < 0) {
      throw new Error('Biaya tambahan pembelian tidak boleh negatif.');
    }
    const allocation = params.additionalCostAllocation || 'CAPITALIZE_INTO_WAC';

    // Pre-validate all items & compute totals before any mutation
    let itemsSubtotal = 0;
    const validatedEntries: Array<{
      item: typeof params.items[number];
      product: Product;
      factor: number;
      baseQty: number;
      effectiveUnitPrice: number;
      itemSubtotal: number;
    }> = [];

    for (const item of params.items) {
      const product = await db.products.get(item.productId);
      if (!product) {
        throw new Error(`Produk dengan ID ${item.productId} tidak ditemukan di master produk.`);
      }
      if (!Number.isFinite(item.quantity) || item.quantity <= 0) {
        throw new Error(`Kuantitas pembelian untuk "${product.name}" harus lebih dari 0.`);
      }
      if (!Number.isFinite(item.purchasePrice) || item.purchasePrice <= 0) {
        throw new Error(`Harga beli satuan untuk "${product.name}" harus lebih dari Rp 0.`);
      }
      const discount = Number(item.discount || 0);
      if (!Number.isFinite(discount) || discount < 0 || discount > item.purchasePrice) {
        throw new Error(`Diskon untuk "${product.name}" tidak valid.`);
      }

      const effectiveUnitPrice = item.purchasePrice - discount;
      const itemSubtotal = effectiveUnitPrice * item.quantity;
      itemsSubtotal += itemSubtotal;

      let factor = 1;
      let baseQty = item.quantity;
      if (item.unit) {
        const { ProductService } = await import('./product-service');
        const converted = ProductService.convertToBaseUnitStrict(product, item.quantity, item.unit);
        factor = converted.factor;
        baseQty = converted.baseQty;
      }

      validatedEntries.push({
        item: { ...item, discount },
        product,
        factor,
        baseQty,
        effectiveUnitPrice,
        itemSubtotal
      });
    }

    const totalInvoice = itemsSubtotal + additionalCost;

    if (params.paymentStatus === 'PAID') {
      if (!params.moneyStorageId) {
        throw new Error('Sumber dana kas wajib dipilih untuk pembelian lunas.');
      }
      FinanceService.assertValidStorage(params.moneyStorageId);
      const balances = await FinanceService.getLedgerBalances();
      const available = balances[params.moneyStorageId] || 0;
      if (available < totalInvoice) {
        throw new Error(
          `Saldo ${params.moneyStorageId.replace('_', ' ')} (Rp ${available.toLocaleString('id-ID')}) tidak mencukupi untuk pembayaran faktur Rp ${totalInvoice.toLocaleString('id-ID')}.`
        );
      }
    }

    const purchaseId = uuidv4();
    const timestamp = new Date().toISOString();

    // Pra-hitung murni di luar transaksi: alokasi biaya tambahan per item,
    // daftar item pembelian, dan pemetaan alokasi (dipakai record + audit).
    const additionalCostShares: number[] = [];
    const purchaseItems: PurchaseItem[] = [];
    const additionalCostMappings: { productId: string; productName: string; allocatedCost: number }[] = [];

    for (const entry of validatedEntries) {
      const { item, product, effectiveUnitPrice, itemSubtotal } = entry;
      let itemAdditionalCostShare = 0;
      if (additionalCost > 0 && allocation === 'CAPITALIZE_INTO_WAC') {
        itemAdditionalCostShare = itemsSubtotal > 0
          ? Math.round((itemSubtotal / itemsSubtotal) * additionalCost)
          : Math.round(additionalCost / validatedEntries.length);
      }
      additionalCostShares.push(itemAdditionalCostShare);
      purchaseItems.push({
        ...item,
        effectiveCost: effectiveUnitPrice + (item.quantity > 0 ? itemAdditionalCostShare / item.quantity : 0),
        total: itemSubtotal + itemAdditionalCostShare
      });
      additionalCostMappings.push({
        productId: item.productId,
        productName: product.name,
        allocatedCost: itemAdditionalCostShare
      });
    }

    const purchase: Purchase = {
      purchaseId,
      supplierId: params.supplierId,
      invoiceNumber: cleanInvoice,
      status: params.paymentStatus === 'PAID' ? 'PAID' : 'PAYABLE',
      items: purchaseItems,
      total: totalInvoice,
      timestamp,
      createdAt: timestamp
    };

    // Satu transaksi Dexie atomik: WAC + stok + faktur + tagihan PayLater +
    // kas keluar. StockService.recordMovement, CostingEngine.updateHpp, dan
    // FinanceService.recordLedgerEntry TIDAK dipanggil di sini karena membuka
    // db.transaction / AuditEngine.log sendiri; tulis dilakukan inline lewat
    // helper *_InTx di atas. Audit dicatat setelah commit.
    const pendingMovementAudits: Array<{
      stockMovementId: string;
      productId: string;
      productName: string;
      qty: number;
      unit: string;
      baseQty: number;
      delta: number;
      newDerivedStock: number;
      reason: string;
    }> = [];

    await db.transaction(
      'rw',
      [db.purchases, db.products, db.productCosts, db.stockMovements, db.financeEvents, db.payLaterBills, db.payLaterInstallments, db.syncQueue],
      async () => {
        // Cek saldo ulang DI DALAM transaksi (saldo bisa berubah sejak cek awal).
        if (params.paymentStatus === 'PAID' && params.moneyStorageId) {
          const balances = await FinanceService.getLedgerBalances();
          const available = balances[params.moneyStorageId] || 0;
          if (available < totalInvoice) {
            throw new Error(
              `Saldo ${params.moneyStorageId.replace('_', ' ')} (Rp ${available.toLocaleString('id-ID')}) tidak mencukupi untuk pembayaran faktur Rp ${totalInvoice.toLocaleString('id-ID')}.`
            );
          }
        }

        for (let entryIndex = 0; entryIndex < validatedEntries.length; entryIndex++) {
          const entry = validatedEntries[entryIndex];
          const { item, product, factor, baseQty, itemSubtotal } = entry;
          const itemAdditionalCostShare = additionalCostShares[entryIndex];

          const purchasePricePerBase = factor > 0 ? item.purchasePrice / factor : item.purchasePrice;
          const discountPerBase = factor > 0 ? item.discount / factor : item.discount;

          const newWac = await PurchaseService.calculateNewWacInTx({
            productId: item.productId,
            purchaseQty: baseQty,
            purchasePrice: purchasePricePerBase,
            discountPerUnit: discountPerBase,
            additionalCostTotal: itemAdditionalCostShare
          });
          await PurchaseService.applyHppInTx(item.productId, newWac, timestamp);

          const segmentId =
            product.productType === 'FISH'
              ? 'IKAN'
              : product.productType === 'FRUIT'
              ? 'BUAH'
              : 'WARUNG';

          await PurchaseService.writePurchaseMovementInTx({
            product,
            quantity: item.quantity,
            unit: item.unit || product.baseUnit,
            baseQty,
            purchaseId,
            segmentId,
            reason: `Penerimaan Pembelian Faktur #${cleanInvoice} (Diskon: Rp ${item.discount.toLocaleString('id-ID')}${itemAdditionalCostShare > 0 ? `, Biaya Tambahan WAC: Rp ${itemAdditionalCostShare.toLocaleString('id-ID')}` : ''})`,
            costSnapshot: Math.round((itemSubtotal + itemAdditionalCostShare) / (baseQty || 1)),
            userId: actor.userId,
            deviceId: params.deviceId || 'LOCAL',
            timestamp,
            pendingAudits: pendingMovementAudits
          });
        }

      await cloudSetDoc('purchases', purchaseId, purchase);

      if (params.paymentStatus === 'SPAYLATER') {
        const { PayLaterService } = await import('./paylater-service');
        await PayLaterService.createPayLaterBill({
          purchaseId,
          supplierId: params.supplierId,
          totalAmount: totalInvoice,
          tenor: params.tenor || 1,
          createdAt: timestamp
        });
      }

      if (additionalCost > 0 && allocation === 'OPERATIONAL_EXPENSE') {
        if (params.paymentStatus === 'PAID' && params.moneyStorageId) {
          // Biaya tambahan opex (inline, meniru FinanceService.recordLedgerEntry).
          const opexEvent: FinanceEvent = {
            financeEventId: uuidv4(),
            amount: additionalCost,
            storageId: params.moneyStorageId,
            direction: 'OUT',
            referenceId: purchaseId,
            referenceType: 'EXPENSE',
            description: `Biaya Tambahan / Ongkir Faktur #${cleanInvoice} (${params.additionalCostNotes || 'Beban Opex'})`,
            userId: actor.userId,
            deviceId: params.deviceId,
            shiftId: activeShiftId,
            timestamp
          };
          await cloudSetDoc('financeEvents', opexEvent.financeEventId, opexEvent);
        }
      }

      if (params.paymentStatus === 'PAID' && params.moneyStorageId) {
        const goodsAmount = allocation === 'OPERATIONAL_EXPENSE' ? itemsSubtotal : totalInvoice;
        if (goodsAmount > 0) {
          // Pembayaran barang (inline, meniru FinanceService.recordLedgerEntry).
          const goodsEvent: FinanceEvent = {
            financeEventId: uuidv4(),
            amount: goodsAmount,
            storageId: params.moneyStorageId,
            direction: 'OUT',
            referenceId: purchaseId,
            referenceType: 'PURCHASE',
            description: `Pembayaran Pembelian Faktur #${cleanInvoice}`,
            userId: actor.userId,
            deviceId: params.deviceId,
            shiftId: activeShiftId,
            timestamp
          };
          await cloudSetDoc('financeEvents', goodsEvent.financeEventId, goodsEvent);
        }
      }
    });

    // Post-commit: audit log (di luar transaksi).
    for (const a of pendingMovementAudits) {
      await AuditEngine.log({
        userId: actor.userId,
        role: 'SYSTEM',
        deviceId: params.deviceId || 'LOCAL',
        action: 'STOCK_MOVEMENT_PURCHASE_IN',
        module: 'INVENTORY',
        referenceId: a.stockMovementId,
        after: {
          productId: a.productId,
          productName: a.productName,
          movementType: 'PURCHASE_IN',
          qty: a.qty,
          unit: a.unit,
          baseQty: a.baseQty,
          delta: a.delta,
          newDerivedStock: a.newDerivedStock,
          reason: a.reason
        }
      });
    }

    if (additionalCost > 0) {
      if (allocation === 'OPERATIONAL_EXPENSE') {
        await AuditEngine.log({
          userId: actor.userId,
          role: actor.role,
          deviceId: params.deviceId,
          action: 'PURCHASE_ADDITIONAL_COST_EXPENSED',
          module: 'COSTING',
          referenceId: purchaseId,
          after: {
            invoiceNumber: cleanInvoice,
            additionalCost,
            paymentStatus: params.paymentStatus,
            treatment: 'OPERATIONAL_EXPENSE',
            notes: params.additionalCostNotes || 'Beban operasional logistik/pengiriman pembelian'
          }
        });
      } else {
        await AuditEngine.log({
          userId: actor.userId,
          role: actor.role,
          deviceId: params.deviceId,
          action: 'PURCHASE_ADDITIONAL_COST_CAPITALIZED',
          module: 'COSTING',
          referenceId: purchaseId,
          after: {
            invoiceNumber: cleanInvoice,
            additionalCost,
            paymentStatus: params.paymentStatus,
            treatment: 'CAPITALIZE_INTO_WAC',
            notes: params.additionalCostNotes || 'Kapitalisasi biaya tambahan ke WAC produk',
            mapping: additionalCostMappings
          }
        });
      }
    }


    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId,
      action: 'CREATE_PURCHASE',
      module: 'PURCHASES',
      referenceId: purchaseId,
      after: purchase
    });

    return purchaseId;
  }

  /**
   * Cari finance event pelunasan hutang berdasarkan idempotencyKey (Batch 7).
   * financeEvents tidak punya index idempotencyKey (Dexie v15) — pakai scan
   * filter lokal, lalu antrean sync (menutupi retry sebelum sync terkirim).
   */
  private static async findPayablePaymentByIdempotencyKey(
    idempotencyKey: string
  ): Promise<FinanceEvent | undefined> {
    const existing = await db.financeEvents
      .filter((e) => e.idempotencyKey === idempotencyKey)
      .first();
    if (existing) return existing;
    const queued = await db.syncQueue
      .where('entityType')
      .equals('financeEvents')
      .filter((q) => q.status !== 'SYNCED' && q.payload?.idempotencyKey === idempotencyKey)
      .first();
    return queued?.payload as FinanceEvent | undefined;
  }

  static async payPurchasePayable(params: {
    purchaseId: string;
    moneyStorageId: MoneyStorageId;
    userId: string;
    deviceId: string;
  }): Promise<void> {
    const actor = await assertSessionRole(
      ['OWNER'],
      params.userId,
      'Akses ditolak: Hanya Owner yang berwenang melunasi hutang supplier.'
    );
    FinanceService.assertValidStorage(params.moneyStorageId);

    const purchase = await db.purchases.get(params.purchaseId);
    if (!purchase) throw new Error('Data pembelian tidak ditemukan.');
    if (purchase.status === 'PAID') throw new Error('Faktur pembelian ini sudah lunas.');
    if (purchase.status === 'CANCELLED') throw new Error('Faktur pembelian yang dibatalkan tidak dapat dilunasi.');

    const linkedPayLater = await db.payLaterBills
      .where('purchaseId')
      .equals(params.purchaseId)
      .filter(b => b.status === 'ACTIVE')
      .first();
    if (linkedPayLater) {
      throw new Error('Faktur ini menggunakan skema SPayLater. Silakan bayar per cicilan di tab Hutang PayLater.');
    }

    // Idempotensi (Batch 7): satu faktur hanya boleh dilunasi sekali.
    // Kunci deterministik per faktur — retry / klik ganda mengembalikan
    // tanpa menulis finance event kedua.
    const idempotencyKey = `pay_payable_${params.purchaseId}`;
    const existingPayment = await this.findPayablePaymentByIdempotencyKey(idempotencyKey);
    if (existingPayment) return;

    const shiftId = await ShiftService.getActiveShiftId(params.deviceId);

    // Cek saldo cepat sebelum transaksi (gagal cepat); saldo dicek ulang
    // DI DALAM transaksi di bawah agar tidak memakai snapshot basi.
    if (purchase.total > 0) {
      const balances = await FinanceService.getLedgerBalances();
      const available = balances[params.moneyStorageId] || 0;
      if (available < purchase.total) {
        throw new Error(
          `Saldo ${params.moneyStorageId.replace('_', ' ')} (Rp ${available.toLocaleString('id-ID')}) tidak mencukupi untuk pelunasan Rp ${purchase.total.toLocaleString('id-ID')}.`
        );
      }
    }

    // Cek ulang status/saldo & tulis event kas + status PAID dalam satu
    // transaksi atomik: dua pelunasan bersamaan tidak bisa sama-sama lolos,
    // dan gagal di tengah tidak meninggalkan kas keluar tanpa status PAID
    // (atau sebaliknya). Event kas ditulis langsung via cloudSetDoc
    // (pola transaction-engine) agar tidak membuka transaksi bersarang
    // dengan audit log di dalamnya.
    let racedDuplicate: FinanceEvent | undefined;
    await db.transaction(
      'rw',
      [db.purchases, db.payLaterBills, db.financeEvents, db.syncQueue],
      async () => {
        racedDuplicate = await this.findPayablePaymentByIdempotencyKey(idempotencyKey);
        if (racedDuplicate) return;

        const fresh = await db.purchases.get(params.purchaseId);
        if (!fresh) throw new Error('Data pembelian tidak ditemukan.');
        if (fresh.status === 'PAID') throw new Error('Faktur pembelian ini sudah lunas.');
        if (fresh.status === 'CANCELLED') throw new Error('Faktur pembelian yang dibatalkan tidak dapat dilunasi.');

        const freshBill = await db.payLaterBills
          .where('purchaseId')
          .equals(params.purchaseId)
          .filter(b => b.status === 'ACTIVE')
          .first();
        if (freshBill) {
          throw new Error('Faktur ini menggunakan skema SPayLater. Silakan bayar per cicilan di tab Hutang PayLater.');
        }

        if (fresh.total > 0) {
          const balances = await FinanceService.getLedgerBalances();
          const available = balances[params.moneyStorageId] || 0;
          if (available < fresh.total) {
            throw new Error(
              `Saldo ${params.moneyStorageId.replace('_', ' ')} (Rp ${available.toLocaleString('id-ID')}) tidak mencukupi untuk pelunasan Rp ${fresh.total.toLocaleString('id-ID')}.`
            );
          }

          const financeEvent: FinanceEvent = {
            financeEventId: uuidv4(),
            amount: fresh.total,
            storageId: params.moneyStorageId,
            direction: 'OUT',
            referenceId: fresh.purchaseId,
            referenceType: 'PURCHASE',
            description: `Pelunasan Hutang Supplier Faktur #${fresh.invoiceNumber}`,
            userId: actor.userId,
            deviceId: params.deviceId,
            ...(shiftId ? { shiftId } : {}),
            timestamp: new Date().toISOString(),
            idempotencyKey
          };
          await cloudSetDoc('financeEvents', financeEvent.financeEventId, financeEvent, { idempotencyKey });
        }

        await cloudUpdateDoc('purchases', params.purchaseId, { status: 'PAID' });
      }
    );

    if (racedDuplicate) return;

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId,
      action: 'PAY_SUPPLIER_PAYABLE',
      module: 'PURCHASES',
      referenceId: params.purchaseId,
      before: { status: purchase.status },
      after: { status: 'PAID', amount: purchase.total, storageId: params.moneyStorageId }
    });
  }
}

