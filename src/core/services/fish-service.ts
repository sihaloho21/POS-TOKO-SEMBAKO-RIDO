import { v4 as uuidv4 } from 'uuid';
import { db } from '../database';
import type { Product, Supplier, StockMovement, ProductCost, FinanceEvent } from '../types';
import { CostingEngine } from '../costing-engine';
import { StockService, getMovementDelta } from './stock-service';
import { FinanceService } from './finance-service';
import { AuditEngine } from '../audit-engine';
import { cloudSetDoc, cloudUpdateDoc } from '../firestore-realtime';
import { assertSessionRole, resolveAuthenticatedActor } from '../utils/security-guard';
import { getLocalDateString } from '../utils/date-helper';

export interface MinimalFishDef {
  productId: string;
  name: string;
  barcode: string;
  sku: string;
  normalPrice: number;
  initialHpp: number;
  initialStock: number;
  minStock: number;
  targetStock: number;
}

export const MINIMAL_FISH_SPECIES: MinimalFishDef[] = [];

export const MINIMAL_FISH_SUPPLIERS: Array<{
  supplierId: string;
  name: string;
  phone: string;
  address: string;
  notes: string;
  status: 'ACTIVE';
}> = [];

export interface FishProcurementCycle {
  cycleId: string;
  cycleNumber: number;
  productId: string;
  productName: string;
  supplierId?: string;
  supplierName: string;
  purchaseKg: number;
  purchasePriceKg: number;
  stockBeforeKg: number;
  wacBeforeKg: number;
  stockAfterKg: number;
  wacAfterKg: number;
  wacChange: number;
  timestamp: string;
  dateLabel: string;
  notes?: string;
}

export interface RecordFishDeathParams {
  productId: string;
  deathKg: number;
  date?: string;
  notes?: string;
  userId: string;
  deviceId?: string;
}

export interface FishPurchaseParams {
  productId: string;
  supplierId: string;
  purchaseKg: number;
  purchasePricePerKg: number;
  invoiceNumber?: string;
  moneyStorageId?: 'WARUNG' | 'IKAN';
  userId: string;
  deviceId?: string;
}

export class FishService {
  /**
   * Pure calculation of Weighted Average Cost (WAC) per KG:
   * WAC/kg = total cost stock / total kg stock.
   *
   * Example:
   * 20 kg @ 28.000 + 30 kg @ 32.000
   * = total 1.520.000 / 50 kg
   * = 30.400/kg.
   */
  static calculateWac(
    currentStockKg: number,
    currentWacKg: number,
    incomingKg: number,
    incomingPricePerKg: number
  ): {
    currentValue: number;
    incomingValue: number;
    totalValue: number;
    totalStockKg: number;
    newWacKg: number;
  } {
    const validCurrentStock = Math.max(0, currentStockKg);
    const validIncomingKg = Math.max(0, incomingKg);
    
    const currentValue = validCurrentStock * currentWacKg;
    const incomingValue = validIncomingKg * incomingPricePerKg;
    const totalValue = currentValue + incomingValue;
    const totalStockKg = validCurrentStock + validIncomingKg;

    const newWacKg = totalStockKg > 0 ? Math.round(totalValue / totalStockKg) : incomingPricePerKg;

    return {
      currentValue,
      incomingValue,
      totalValue,
      totalStockKg,
      newWacKg
    };
  }

  /**
   * Auto-seeding disabled: fish products must be added manually by Admin/Owner.
   */
  static async ensureMinimalFishProducts(_userId: string = 'SYSTEM'): Promise<number> {
    return 0;
  }

  /**
   * Auto-seeding disabled: fish suppliers must be added manually by Admin/Owner.
   */
  static async ensureFishSuppliers(_userId: string = 'SYSTEM'): Promise<number> {
    return 0;
  }

  /**
   * Records fish mortality (Ikan Mati):
   * - Reduces stock in KG
   * - Snapshots current WAC/kg
   * - Enters into Stock Loss
   * - Reduces Net Profit
   */
  static async recordFishDeath(params: RecordFishDeathParams): Promise<{
    movement: StockMovement;
    lossKg: number;
    wacSnapshot: number;
    lossAmountRp: number;
  }> {
    const actor = await resolveAuthenticatedActor(params.userId);
    if (!Number.isFinite(params.deathKg) || params.deathKg <= 0) {
      throw new Error('Bobot ikan mati harus lebih besar dari 0 KG.');
    }

    const product = await db.products.get(params.productId);
    if (!product) throw new Error('Produk ikan tidak ditemukan.');
    if (product.productType !== 'FISH') {
      throw new Error('Produk yang dipilih bukan kategori ikan.');
    }

    const currentStockKg = await StockService.getDerivedStock(params.productId);
    const lossKg = Number(params.deathKg);
    if (lossKg > currentStockKg + 0.0001) {
      throw new Error(
        `Stok ${product.name} tidak mencukupi (tersedia ${currentStockKg.toFixed(2)} KG, dicatat mati ${lossKg.toFixed(2)} KG).`
      );
    }

    const costDoc = await db.productCosts.get(params.productId);
    const currentWacKg = costDoc?.hpp ?? product.hpp ?? 0;
    const lossAmountRp = Math.round(lossKg * currentWacKg);
    let timestamp = new Date().toISOString();
    if (params.date) {
      if (params.date.includes('T')) {
        timestamp = params.date;
      } else {
        const timePart = new Date().toTimeString().split(' ')[0];
        const parsedDate = new Date(`${params.date}T${timePart}`);
        if (Number.isNaN(parsedDate.getTime())) {
          throw new Error('Tanggal mortalitas tidak valid.');
        }
        timestamp = parsedDate.toISOString();
      }
    }
    const reasonText = params.notes?.trim() 
      ? `Ikan mati/tidak layak jual: ${params.notes.trim()}`
      : 'Ikan mati/tidak layak jual (Mortalitas harian)';

    // Record stock movement (FISH_DEAD_OUT)
    const movement = await StockService.recordMovement({
      productId: params.productId,
      movementType: 'FISH_DEAD_OUT',
      qty: lossKg,
      unit: 'KG',
      baseQty: lossKg,
      referenceId: `fish_dead_${uuidv4().slice(0, 8)}`,
      segmentId: 'IKAN',
      reason: reasonText,
      costSnapshot: currentWacKg,
      userId: actor.userId,
      deviceId: params.deviceId || 'device-1',
      timestamp
    });

    // Audit log
    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId || 'device-1',
      action: 'FISH_DEATH_LOSS',
      module: 'FISH_MANAGEMENT',
      referenceId: movement.stockMovementId,
      after: {
        productId: params.productId,
        productName: product.name,
        lossKg,
        wacSnapshot: currentWacKg,
        lossAmountRp,
        reason: reasonText
      }
    });

    return {
      movement,
      lossKg,
      wacSnapshot: currentWacKg,
      lossAmountRp
    };
  }

  /**
   * Stok turunan dari ledger movement lokal SAJA (tanpa getDocs cloud —
   * tidak boleh ada panggilan cloud di dalam db.transaction). Cermin
   * TransactionEngine.computeDexieDerivedStock.
   */
  private static async computeDexieDerivedStock(productId: string, fallbackProduct?: Product): Promise<number> {
    const movements = await db.stockMovements.where('productId').equals(productId).toArray();
    const seenIds = new Set<string>();
    const uniqueMovements: StockMovement[] = [];
    for (const m of movements) {
      const key =
        m.stockMovementId || `${m.referenceId}_${m.movementType}_${m.clientTimestamp || m.timestamp || ''}`;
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
   * Quick fish purchase batch directly updating WAC and stock.
   */
  static async recordFishPurchase(params: FishPurchaseParams): Promise<{
    oldWacKg: number;
    newWacKg: number;
    totalCost: number;
    newStockKg: number;
  }> {
    const actor = await assertSessionRole(
      ['OWNER'],
      params.userId,
      'Akses ditolak: Hanya OWNER yang diperbolehkan melakukan restock pembelian ikan.'
    );

    // Blokir kulakan selama Stock Opname aktif (Batch 7): stok yang masuk
    // di tengah opname akan mengacaukan selisih fisik vs sistem. Pola sama
    // seperti blokir checkout di transaction-engine.
    const activeOpname = await db.stockOpnames
      .filter((o) => o.status === 'DRAFT' || (o.status as string) === 'FINALIZING')
      .first();
    if (activeOpname) {
      throw new Error(
        `Kulakan ikan ditolak: Sedang ada proses Stock Opname aktif (${activeOpname.opnameId.slice(-6).toUpperCase()}). Selesaikan opname terlebih dahulu agar stok tetap akurat.`
      );
    }

    if (!Number.isFinite(params.purchaseKg) || params.purchaseKg <= 0) {
      throw new Error('Bobot pembelian ikan harus lebih besar dari 0 KG.');
    }
    if (!Number.isFinite(params.purchasePricePerKg) || params.purchasePricePerKg <= 0) {
      throw new Error('Harga beli per KG harus lebih besar dari Rp 0.');
    }

    const product = await db.products.get(params.productId);
    if (!product) throw new Error('Produk ikan tidak ditemukan.');
    if (product.productType !== 'FISH') {
      throw new Error('Produk yang dipilih bukan kategori ikan.');
    }

    const storageId = params.moneyStorageId || 'IKAN';
    const totalCost = Math.round(params.purchaseKg * params.purchasePricePerKg);
    // Cek saldo cepat sebelum transaksi (gagal cepat); saldo dicek ulang
    // DI DALAM transaksi di bawah agar tidak memakai snapshot basi.
    const balances = await FinanceService.getLedgerBalances();
    const availableBalance = balances[storageId] || 0;
    if (availableBalance < totalCost) {
      throw new Error(
        `Saldo kas ${storageId} (Rp ${availableBalance.toLocaleString('id-ID')}) tidak mencukupi untuk pembayaran restock ikan sebesar Rp ${totalCost.toLocaleString('id-ID')}.`
      );
    }

    const timestamp = new Date().toISOString();
    const purchaseId = uuidv4();
    const supplierDoc = params.supplierId ? await db.suppliers.get(params.supplierId) : undefined;
    const supplierName = supplierDoc?.name || 'Supplier Ikan';
    const dateLabel = new Date(timestamp).toLocaleDateString('id-ID', { day: '2-digit', month: 'short' });

    const stockMovementId = uuidv4();
    const movement: StockMovement = {
      stockMovementId,
      productId: params.productId,
      referenceId: purchaseId,
      transactionId: purchaseId,
      movementType: 'PURCHASE_IN',
      qty: params.purchaseKg,
      unit: 'KG',
      baseQty: params.purchaseKg,
      segmentId: 'IKAN',
      clientTimestamp: timestamp,
      serverTimestamp: null,
      deviceId: params.deviceId || 'device-1',
      userId: actor.userId,
      reason: `Restock Ikan: ${params.purchaseKg} KG @ Rp ${params.purchasePricePerKg.toLocaleString()}/kg`,
      costSnapshot: params.purchasePricePerKg,
      createdAt: timestamp,
      quantity: params.purchaseKg,
      type: 'IN',
      referenceType: 'STOCK_ADJUSTMENT',
      timestamp
    };

    const financeEvent: FinanceEvent = {
      financeEventId: uuidv4(),
      amount: totalCost,
      storageId,
      direction: 'OUT',
      referenceId: purchaseId,
      referenceType: 'PURCHASE',
      description: `Restock Ikan: ${product.name} (${params.purchaseKg} KG @ Rp ${params.purchasePricePerKg.toLocaleString('id-ID')})`,
      userId: actor.userId,
      deviceId: params.deviceId || 'device-1',
      timestamp
    };

    // Nilai akhir dihitung DI DALAM transaksi (lihat bawah) agar return &
    // audit memakai stok/WAC yang benar-benar tertulis, bukan snapshot luar.
    let freshOldWacKg = 0;
    let freshWacCalc: ReturnType<typeof FishService.calculateWac> | undefined;
    let freshNewStockKg = 0;

    await db.transaction(
      'rw',
      [db.products, db.productCosts, db.stockMovements, db.financeEvents, db.settings, db.syncQueue],
      async () => {
        // Baca ulang stok/WAC/saldo DI DALAM transaksi (Batch 7): dua
        // kulakan bersamaan tidak boleh menghitung WAC dari snapshot basi
        // yang sama. getDerivedStock TIDAK dipakai di sini karena bisa
        // memanggil cloud (getDocs) — dilarang di dalam transaksi.
        const txCostDoc = await db.productCosts.get(params.productId);
        const txOldWacKg = txCostDoc?.hpp ?? product.hpp ?? 0;
        const txCurrentStockKg = await this.computeDexieDerivedStock(params.productId, product);
        const txWacCalc = this.calculateWac(
          txCurrentStockKg,
          txOldWacKg,
          params.purchaseKg,
          params.purchasePricePerKg
        );
        const txNewStockKg = Number((txCurrentStockKg + params.purchaseKg).toFixed(4));

        // Saldo dicek ulang di dalam transaksi (bukan snapshot luar).
        const txBalances = await FinanceService.getLedgerBalances();
        const txAvailable = txBalances[storageId] || 0;
        if (txAvailable < totalCost) {
          throw new Error(
            `Saldo kas ${storageId} (Rp ${txAvailable.toLocaleString('id-ID')}) tidak mencukupi untuk pembayaran restock ikan sebesar Rp ${totalCost.toLocaleString('id-ID')}.`
          );
        }

        freshOldWacKg = txOldWacKg;
        freshWacCalc = txWacCalc;
        freshNewStockKg = txNewStockKg;

        const txProduct = await db.products.get(params.productId);
        let updatedRules = txProduct?.conversionRules;
        if (txProduct && Array.isArray(txProduct.conversionRules) && txProduct.conversionRules.length > 0) {
          updatedRules = txProduct.conversionRules.map(rule => {
            if (rule.isHppManual) return rule;
            if (rule.hpp !== undefined || rule.factor > 0) {
              return {
                ...rule,
                hpp: Math.round(txWacCalc.newWacKg * (rule.factor || 1)),
                isHppManual: false
              };
            }
            return rule;
          });
        }

        await cloudSetDoc('productCosts', params.productId, {
          productId: params.productId,
          hpp: txWacCalc.newWacKg,
          updatedAt: timestamp
        });

        await cloudSetDoc('stockMovements', stockMovementId, movement);

        await cloudUpdateDoc('products', params.productId, {
          hpp: txWacCalc.newWacKg,
          stock: txNewStockKg,
          updatedAt: timestamp,
          ...(updatedRules ? { conversionRules: updatedRules } : {})
        });

        await cloudSetDoc('financeEvents', financeEvent.financeEventId, financeEvent);

        const cyclesDoc = await db.settings.get('fish_procurement_cycles');
        const existingCycles: FishProcurementCycle[] = Array.isArray(cyclesDoc?.data)
          ? [...cyclesDoc.data]
          : [];
        const productCycleCount = existingCycles.filter(
          c => c.productId === params.productId && c.cycleId !== purchaseId
        ).length;
        const newCycle: FishProcurementCycle = {
          cycleId: purchaseId,
          cycleNumber: productCycleCount + 1,
          productId: params.productId,
          productName: product.name,
          supplierId: params.supplierId,
          supplierName,
          purchaseKg: params.purchaseKg,
          purchasePriceKg: params.purchasePricePerKg,
          stockBeforeKg: txCurrentStockKg,
          wacBeforeKg: txOldWacKg,
          stockAfterKg: txWacCalc.totalStockKg,
          wacAfterKg: txWacCalc.newWacKg,
          wacChange: txWacCalc.newWacKg - txOldWacKg,
          timestamp,
          dateLabel,
          notes: `Faktur #${params.invoiceNumber || purchaseId.slice(0, 8)}`
        };
        const dedupedCycles = existingCycles.filter(c => c.cycleId !== purchaseId);
        dedupedCycles.push(newCycle);
        await cloudSetDoc('settings', 'fish_procurement_cycles', {
          id: 'fish_procurement_cycles',
          data: dedupedCycles
        });
      }
    );

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId || 'device-1',
      action: 'FISH_RESTOCK_WAC',
      module: 'FISH_MANAGEMENT',
      referenceId: purchaseId,
      after: {
        product: product.name,
        qtyKg: params.purchaseKg,
        pricePerKg: params.purchasePricePerKg,
        oldWac: freshOldWacKg,
        newWac: freshWacCalc?.newWacKg ?? 0,
        totalCost
      }
    });

    return {
      oldWacKg: freshOldWacKg,
      newWacKg: freshWacCalc?.newWacKg ?? 0,
      totalCost,
      newStockKg: freshNewStockKg
    };
  }

  /**
   * Save a procurement cycle point to persistent history (deduplicated by cycleId).
   */
  static async recordProcurementCycle(cycle: FishProcurementCycle): Promise<void> {
    const doc = await db.settings.get('fish_procurement_cycles');
    const existing: FishProcurementCycle[] = Array.isArray(doc?.data) ? [...doc.data] : [];
    const deduped = existing.filter(c => c.cycleId !== cycle.cycleId);
    const productCycles = deduped.filter(c => c.productId === cycle.productId);
    const normalizedCycle: FishProcurementCycle = {
      ...cycle,
      cycleNumber: cycle.cycleNumber > 0 ? cycle.cycleNumber : productCycles.length + 1
    };
    deduped.push(normalizedCycle);
    await cloudSetDoc('settings', 'fish_procurement_cycles', {
      id: 'fish_procurement_cycles',
      data: deduped
    });
  }

  /**
   * Get all procurement cycles, filterable by productId.
   */
  static async getProcurementCycles(productId?: string): Promise<FishProcurementCycle[]> {
    const doc = await db.settings.get('fish_procurement_cycles');
    const cycles: FishProcurementCycle[] = doc?.data || [];

    try {
      // Also inspect stock movements for any purchase logs of fish products
      const movements = await db.stockMovements
        .filter(m => m.movementType === 'PURCHASE_IN' && m.segmentId === 'IKAN')
        .toArray();

      const existingIds = new Set(cycles.map(c => c.cycleId));
      for (const m of movements) {
        if (!existingIds.has(m.referenceId)) {
          const prod = await db.products.get(m.productId);
          if (prod && prod.productType === 'FISH') {
            const costDoc = await db.productCosts.get(m.productId);
            const currentDerivedStock = await StockService.getDerivedStock(m.productId);
            const ts = m.clientTimestamp || m.createdAt || m.timestamp || new Date().toISOString();
            const dateLabel = new Date(ts).toLocaleDateString('id-ID', { day: '2-digit', month: 'short' });
            const purchasePrice = m.costSnapshot || prod.hpp || 0;
            const currentWac = costDoc?.hpp || prod.hpp || purchasePrice;
            const qty = m.baseQty || m.qty || 0;

            cycles.push({
              cycleId: m.referenceId,
              cycleNumber: cycles.filter(c => c.productId === m.productId).length + 1,
              productId: m.productId,
              productName: prod.name,
              supplierName: 'Supplier Ikan',
              purchaseKg: qty,
              purchasePriceKg: purchasePrice,
              stockBeforeKg: Math.max(0, currentDerivedStock - qty),
              wacBeforeKg: currentWac,
              stockAfterKg: currentDerivedStock,
              wacAfterKg: currentWac,
              wacChange: 0,
              timestamp: ts,
              dateLabel,
              notes: m.reason
            });
            existingIds.add(m.referenceId);
          }
        }
      }
    } catch (e) {
      console.warn('Procurement logs sync warning:', e);
    }

    // Sort chronologically
    cycles.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

    if (productId && productId !== 'ALL') {
      return cycles.filter(c => c.productId === productId);
    }
    return cycles;
  }

  /**
   * Auto-seeding disabled: procurement cycles are only built from real purchase movements.
   */
  static async ensureSampleProcurementCycles(): Promise<FishProcurementCycle[]> {
    const doc = await db.settings.get('fish_procurement_cycles');
    return doc?.data || [];
  }

  /**
   * Daily Profit Report Impact for Fish Retail:
   * Calculates Today's Gross Profit, Fish Death Loss, and Net Profit.
   */
  static async getDailyFishProfitReport(targetDateStr?: string): Promise<{
    dateStr: string;
    totalRevenue: number;
    totalHpp: number;
    grossProfit: number;
    fishDeathKg: number;
    fishDeathLossRp: number;
    deathEventsCount: number;
    netProfit: number;
  }> {
    const todayPrefix = targetDateStr || getLocalDateString();
    
    // 1. Transactions for today (local calendar day)
    const txs = await db.transactions
      .where('status')
      .equals('COMPLETED')
      .filter(tx => getLocalDateString(tx.clientTimestamp) === todayPrefix)
      .toArray();

    let totalRevenue = 0;
    let totalHpp = 0;

    for (const tx of txs) {
      if (tx.items) {
        for (const item of tx.items) {
          const prod = await db.products.get(item.productId);
          if (prod?.productType === 'FISH') {
            const rev = item.subtotal || (item.unitPrice * item.quantity);
            const hpp = (item.hppSnapshot || prod.hpp || 0) * item.quantity;
            totalRevenue += rev;
            totalHpp += hpp;
          }
        }
      }
    }

    const grossProfit = totalRevenue - totalHpp;

    // 2. Fish death movements for today (local calendar day)
    const movements = await db.stockMovements
      .filter(m => 
        (m.movementType === 'FISH_DEAD_OUT' || (m.segmentId === 'IKAN' && m.reason?.toLowerCase().includes('ikan mati'))) &&
        getLocalDateString(m.clientTimestamp || m.createdAt || '') === todayPrefix
      )
      .toArray();

    let fishDeathKg = 0;
    let fishDeathLossRp = 0;

    for (const m of movements) {
      const qty = m.baseQty || m.qty || 0;
      const wac = m.costSnapshot || 0;
      fishDeathKg += qty;
      fishDeathLossRp += (qty * wac);
    }

    const netProfit = grossProfit - fishDeathLossRp;

    return {
      dateStr: todayPrefix,
      totalRevenue,
      totalHpp,
      grossProfit,
      fishDeathKg,
      fishDeathLossRp,
      deathEventsCount: movements.length,
      netProfit
    };
  }

  /**
   * Event-based Stock Opname specifically for Fish Retail in KG.
   */
  static async recordFishOpnameEvent(params: {
    items: { productId: string; physicalKg: number }[];
    notes?: string;
    userId: string;
    deviceId?: string;
  }): Promise<{ opnameId: string; adjustmentsCount: number }> {
    const actor = await assertSessionRole(
      ['OWNER'],
      params.userId,
      'Akses ditolak: Hanya OWNER yang dapat memfinalisasi stock opname ikan.'
    );

    const opnameId = uuidv4();
    const timestamp = new Date().toISOString();
    let adjustmentsCount = 0;

    const opnameItemsSnapshot: {
      productId: string;
      nameSnapshot: string;
      expectedQty: number;
      physicalQty: number;
    }[] = [];

    for (const item of params.items) {
      const physicalKg = Number(item.physicalKg);
      if (!Number.isFinite(physicalKg) || physicalKg < 0) {
        throw new Error('Berat timbangan fisik tidak boleh negatif.');
      }

      const product = await db.products.get(item.productId);
      if (!product) continue;

      const currentStockKg = await StockService.getDerivedStock(item.productId);
      const diffKg = Number((physicalKg - currentStockKg).toFixed(4));
      const costDoc = await db.productCosts.get(item.productId);
      const wacKg = costDoc?.hpp ?? product.hpp ?? 0;

      opnameItemsSnapshot.push({
        productId: item.productId,
        nameSnapshot: product.name,
        expectedQty: currentStockKg,
        physicalQty: physicalKg
      });

      if (Math.abs(diffKg) > 0.0001) {
        const movementType = diffKg > 0 ? 'STOCK_OPNAME_IN' : 'STOCK_OPNAME_OUT';
        const absDiff = Math.abs(diffKg);

        await StockService.recordMovement({
          productId: item.productId,
          movementType,
          qty: absDiff,
          unit: 'KG',
          baseQty: absDiff,
          referenceId: opnameId,
          segmentId: 'IKAN',
          reason: `Opname Ikan (${diffKg > 0 ? 'Surplus' : 'Susut Timbangan'} ${absDiff} KG) - ${params.notes || 'Penimbangan Fisik berkala'}`,
          costSnapshot: wacKg,
          userId: actor.userId,
          deviceId: params.deviceId || 'device-1',
          timestamp
        });

        adjustmentsCount++;
      }
    }

    // Save stock opname document
    await cloudSetDoc('stockOpnames', opnameId, {
      opnameId,
      status: 'COMPLETED',
      createdBy: actor.userId,
      deviceId: params.deviceId || 'device-1',
      items: opnameItemsSnapshot,
      finalizedBy: actor.userId,
      finalizedAt: timestamp,
      createdAt: timestamp,
      updatedAt: timestamp
    });

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId || 'device-1',
      action: 'FISH_OPNAME',
      module: 'FISH_MANAGEMENT',
      referenceId: opnameId,
      after: { adjustmentsCount, notes: params.notes }
    });

    return { opnameId, adjustmentsCount };
  }
}
