import { v4 as uuidv4 } from 'uuid';
import { db } from '../database';
import type { Product, Supplier, StockMovement, ProductCost } from '../types';
import { CostingEngine } from '../costing-engine';
import { StockService } from './stock-service';
import { AuditEngine } from '../audit-engine';
import { cloudSetDoc } from '../firestore-realtime';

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
    const product = await db.products.get(params.productId);
    if (!product) throw new Error('Produk ikan tidak ditemukan.');

    const costDoc = await db.productCosts.get(params.productId);
    const currentWacKg = costDoc?.hpp ?? product.hpp ?? 0;
    const lossKg = Math.abs(params.deathKg);
    const lossAmountRp = Math.round(lossKg * currentWacKg);
    let timestamp = new Date().toISOString();
    if (params.date) {
      if (params.date.includes('T')) {
        timestamp = params.date;
      } else {
        const timePart = new Date().toTimeString().split(' ')[0];
        timestamp = new Date(`${params.date}T${timePart}`).toISOString();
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
      userId: params.userId,
      deviceId: params.deviceId || 'device-1',
      timestamp
    });

    // Audit log
    await AuditEngine.log({
      userId: params.userId,
      role: 'OWNER',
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
   * Quick fish purchase batch directly updating WAC and stock.
   */
  static async recordFishPurchase(params: FishPurchaseParams): Promise<{
    oldWacKg: number;
    newWacKg: number;
    totalCost: number;
    newStockKg: number;
  }> {
    const product = await db.products.get(params.productId);
    if (!product) throw new Error('Produk ikan tidak ditemukan.');

    const costDoc = await db.productCosts.get(params.productId);
    const oldWacKg = costDoc?.hpp ?? product.hpp ?? 0;
    const currentStockKg = await StockService.getDerivedStock(params.productId);

    const wacCalc = this.calculateWac(
      currentStockKg,
      oldWacKg,
      params.purchaseKg,
      params.purchasePricePerKg
    );

    const timestamp = new Date().toISOString();
    const purchaseId = uuidv4();
    const totalCost = params.purchaseKg * params.purchasePricePerKg;

    // 1. Update WAC in database
    await CostingEngine.updateHpp(params.productId, wacCalc.newWacKg);

    // 2. Record Stock Movement (PURCHASE_IN)
    await StockService.recordMovement({
      productId: params.productId,
      movementType: 'PURCHASE_IN',
      qty: params.purchaseKg,
      unit: 'KG',
      baseQty: params.purchaseKg,
      referenceId: purchaseId,
      segmentId: 'IKAN',
      reason: `Restock Ikan: ${params.purchaseKg} KG @ Rp ${params.purchasePricePerKg.toLocaleString()}/kg`,
      costSnapshot: params.purchasePricePerKg,
      userId: params.userId,
      deviceId: params.deviceId || 'device-1',
      timestamp
    });

    // 3. Record Finance Outflow from IKAN storage
    const storageId = params.moneyStorageId || 'IKAN';
    const financeEventId = uuidv4();
    await cloudSetDoc('financeEvents', financeEventId, {
      financeEventId,
      amount: totalCost,
      storageId,
      direction: 'OUT',
      referenceId: purchaseId,
      referenceType: 'PURCHASE',
      userId: params.userId,
      deviceId: params.deviceId || 'device-1',
      timestamp
    });

    // 4. Audit
    await AuditEngine.log({
      userId: params.userId,
      role: 'OWNER',
      deviceId: params.deviceId || 'device-1',
      action: 'FISH_RESTOCK_WAC',
      module: 'FISH_MANAGEMENT',
      referenceId: purchaseId,
      after: {
        product: product.name,
        qtyKg: params.purchaseKg,
        pricePerKg: params.purchasePricePerKg,
        oldWac: oldWacKg,
        newWac: wacCalc.newWacKg,
        totalCost
      }
    });

    // 5. Record Procurement Cycle for WAC Evolution History Chart
    const supplierDoc = await db.suppliers.get(params.supplierId);
    const supplierName = supplierDoc?.name || (params.supplierId === 'sup_cikande' ? 'Supplier Ikan Cikande' : 'Supplier Ikan Pasar Rau');
    const dateLabel = new Date(timestamp).toLocaleDateString('id-ID', { day: '2-digit', month: 'short' });

    await this.recordProcurementCycle({
      cycleId: purchaseId,
      cycleNumber: 0,
      productId: params.productId,
      productName: product.name,
      supplierId: params.supplierId,
      supplierName,
      purchaseKg: params.purchaseKg,
      purchasePriceKg: params.purchasePricePerKg,
      stockBeforeKg: currentStockKg,
      wacBeforeKg: oldWacKg,
      stockAfterKg: wacCalc.totalStockKg,
      wacAfterKg: wacCalc.newWacKg,
      wacChange: wacCalc.newWacKg - oldWacKg,
      timestamp,
      dateLabel,
      notes: `Faktur #${params.invoiceNumber || purchaseId.slice(0, 8)}`
    });

    const newStockKg = await StockService.getDerivedStock(params.productId);

    return {
      oldWacKg,
      newWacKg: wacCalc.newWacKg,
      totalCost,
      newStockKg
    };
  }

  /**
   * Save a procurement cycle point to persistent history.
   */
  static async recordProcurementCycle(cycle: FishProcurementCycle): Promise<void> {
    const existing = await this.getProcurementCycles();
    const productCycles = existing.filter(c => c.productId === cycle.productId);
    cycle.cycleNumber = productCycles.length + 1;
    existing.push(cycle);
    await cloudSetDoc('settings', 'fish_procurement_cycles', {
      id: 'fish_procurement_cycles',
      data: existing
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
              supplierName: m.reason?.includes('Supplier') ? (m.reason.split('Supplier')[1]?.trim() || 'Supplier Ikan') : 'Supplier Mitra Ikan',
              purchaseKg: qty,
              purchasePriceKg: purchasePrice,
              stockBeforeKg: Math.max(0, prod.stock - qty),
              wacBeforeKg: currentWac,
              stockAfterKg: prod.stock,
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
    const todayPrefix = targetDateStr || new Date().toISOString().split('T')[0];
    
    // 1. Transactions for today
    const txs = await db.transactions
      .where('status')
      .equals('COMPLETED')
      .filter(tx => tx.clientTimestamp.startsWith(todayPrefix))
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

    // 2. Fish death movements for today
    const movements = await db.stockMovements
      .filter(m => 
        (m.movementType === 'FISH_DEAD_OUT' || (m.segmentId === 'IKAN' && m.reason?.toLowerCase().includes('ikan mati'))) &&
        (m.clientTimestamp?.startsWith(todayPrefix) || m.createdAt?.startsWith(todayPrefix))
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
      const product = await db.products.get(item.productId);
      if (!product) continue;

      const currentStockKg = await StockService.getDerivedStock(item.productId);
      const diffKg = Number((item.physicalKg - currentStockKg).toFixed(2));
      const costDoc = await db.productCosts.get(item.productId);
      const wacKg = costDoc?.hpp ?? product.hpp ?? 0;

      opnameItemsSnapshot.push({
        productId: item.productId,
        nameSnapshot: product.name,
        expectedQty: currentStockKg,
        physicalQty: item.physicalKg
      });

      if (diffKg !== 0) {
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
          userId: params.userId,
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
      createdBy: params.userId,
      deviceId: params.deviceId || 'device-1',
      items: opnameItemsSnapshot,
      finalizedBy: params.userId,
      finalizedAt: timestamp,
      createdAt: timestamp,
      updatedAt: timestamp
    });

    return { opnameId, adjustmentsCount };
  }
}
