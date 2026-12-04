import { v4 as uuidv4 } from 'uuid';
import { db } from '../database';
import type { Product, StockMovement, FinanceEvent } from '../types';
import { StockService } from './stock-service';
import { FinanceService } from './finance-service';
import { AuditEngine } from '../audit-engine';
import { cloudSetDoc, cloudUpdateDoc } from '../firestore-realtime';
import { assertSessionRole, resolveAuthenticatedActor } from '../utils/security-guard';

export interface FruitProductDef {
  productId: string;
  name: string;
  barcode: string;
  sku: string;
  normalPrice: number;
  initialHpp: number;
  initialStock: number;
  minStock: number;
  targetStock: number;
  baseUnit: string;
  notes?: string;
}

export const DEFAULT_FRUIT_SPECIES: FruitProductDef[] = [];

export class FruitService {
  /**
   * Auto-seeding disabled: fruit catalog items must always be added manually.
   */
  static async ensureMinimalFruitProducts(_userId: string = 'SYSTEM'): Promise<number> {
    return 0;
  }

  /**
   * Catat Penyusutan / Buah Rusak / Buah Busuk
   */
  static async recordFruitWaste(params: {
    productId: string;
    qtyKg: number;
    reason: 'Buah busuk / rusak' | 'Susut timbangan alami' | 'Sortir afkir' | 'Lainnya';
    notes?: string;
    userId: string;
    role?: string;
    deviceId: string;
  }): Promise<StockMovement> {
    const actor = await resolveAuthenticatedActor(params.userId);
    if (!Number.isFinite(params.qtyKg) || params.qtyKg <= 0) {
      throw new Error('Jumlah penyusutan harus lebih dari 0.');
    }

    const product = await db.products.get(params.productId);
    if (!product) {
      throw new Error('Produk buah tidak ditemukan.');
    }
    if (product.productType !== 'FRUIT') {
      throw new Error('Produk yang dipilih bukan kategori buah.');
    }

    const unit = product.baseUnit || 'KG';
    const currentStock = await StockService.getDerivedStock(params.productId);
    if (params.qtyKg > currentStock + 0.0001) {
      throw new Error(
        `Stok ${product.name} tidak mencukupi untuk dicatat susut (tersedia ${currentStock} ${unit}, diminta ${params.qtyKg} ${unit}).`
      );
    }

    const costDoc = await db.productCosts.get(params.productId);
    const hpp = costDoc?.hpp ?? product.hpp ?? 0;
    const now = new Date().toISOString();

    const movement = await StockService.recordMovement({
      productId: params.productId,
      movementType: 'DAMAGED_OUT',
      qty: params.qtyKg,
      unit,
      baseQty: params.qtyKg,
      referenceId: `waste_${uuidv4().slice(0, 8)}`,
      segmentId: 'BUAH',
      reason: `${params.reason}${params.notes ? ` - ${params.notes}` : ''}`,
      costSnapshot: hpp,
      userId: actor.userId,
      deviceId: params.deviceId,
      timestamp: now
    });

    await AuditEngine.log({
      action: 'RECORD_FRUIT_WASTE',
      module: 'FRUIT_MANAGEMENT',
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId,
      referenceId: movement.stockMovementId,
      after: {
        productId: product.productId,
        name: product.name,
        wasteQty: params.qtyKg,
        unit,
        lossAmount: Math.round(params.qtyKg * hpp),
        reason: params.reason,
        notes: params.notes
      }
    });

    return movement;
  }

  /**
   * Catat Kulakan / Pengadaan Buah Masuk (Procurement & Finance Out)
   */
  static async recordFruitProcurement(params: {
    productId: string;
    incomingKg: number;
    purchasePricePerKg: number;
    supplierName?: string;
    notes?: string;
    userId: string;
    role?: string;
    deviceId: string;
  }): Promise<{ movement: StockMovement; newHpp: number; totalCost: number; unit: string }> {
    const actor = await assertSessionRole(
      ['OWNER', 'MANAGER'],
      params.userId,
      'Akses ditolak: Hanya OWNER atau MANAGER yang diperbolehkan melakukan kulakan buah.'
    );

    if (!Number.isFinite(params.incomingKg) || params.incomingKg <= 0) {
      throw new Error('Jumlah kulakan harus lebih besar dari 0.');
    }
    if (!Number.isFinite(params.purchasePricePerKg) || params.purchasePricePerKg <= 0) {
      throw new Error('Harga beli satuan harus lebih besar dari Rp 0.');
    }

    const product = await db.products.get(params.productId);
    if (!product) throw new Error('Produk buah tidak ditemukan.');
    if (product.productType !== 'FRUIT') {
      throw new Error('Produk yang dipilih bukan kategori buah.');
    }

    const unit = product.baseUnit || 'KG';
    const totalCost = Math.round(params.incomingKg * params.purchasePricePerKg);
    const balances = await FinanceService.getLedgerBalances();
    const availableBuah = balances.BUAH || 0;
    if (availableBuah < totalCost) {
      throw new Error(
        `Saldo Kas BUAH (Rp ${availableBuah.toLocaleString('id-ID')}) tidak mencukupi untuk kulakan sebesar Rp ${totalCost.toLocaleString('id-ID')}. Setor modal kas buah terlebih dahulu.`
      );
    }

    const currentStock = await StockService.getDerivedStock(params.productId);
    const costDoc = await db.productCosts.get(params.productId);
    const currentHpp = costDoc?.hpp ?? product.hpp ?? 0;

    // Hitung Weighted Average Cost (WAC) baru
    const validCurrentStock = Math.max(0, currentStock);
    const currentValue = validCurrentStock * currentHpp;
    const incomingValue = params.incomingKg * params.purchasePricePerKg;
    const totalQty = validCurrentStock + params.incomingKg;
    const newHpp = totalQty > 0 ? Math.round((currentValue + incomingValue) / totalQty) : Math.round(params.purchasePricePerKg);

    const now = new Date().toISOString();
    const purchaseRef = `kulakan_buah_${uuidv4().slice(0, 8)}`;
    const newStock = Number((currentStock + params.incomingKg).toFixed(4));
    const stockMovementId = uuidv4();

    const movement: StockMovement = {
      stockMovementId,
      productId: params.productId,
      referenceId: purchaseRef,
      transactionId: purchaseRef,
      movementType: 'PURCHASE_IN',
      qty: params.incomingKg,
      unit,
      baseQty: params.incomingKg,
      segmentId: 'BUAH',
      clientTimestamp: now,
      serverTimestamp: null,
      deviceId: params.deviceId,
      userId: actor.userId,
      reason: `Kulakan Buah: ${product.name} (${params.incomingKg} ${unit} @ Rp ${params.purchasePricePerKg.toLocaleString()})${params.supplierName ? ` dari ${params.supplierName}` : ''}`,
      costSnapshot: params.purchasePricePerKg,
      createdAt: now,
      quantity: params.incomingKg,
      type: 'IN',
      referenceType: 'STOCK_ADJUSTMENT',
      timestamp: now
    };

    const financeEvent: FinanceEvent = {
      financeEventId: uuidv4(),
      amount: totalCost,
      storageId: 'BUAH',
      direction: 'OUT',
      referenceId: purchaseRef,
      referenceType: 'PURCHASE',
      description: `Kulakan Buah: ${product.name} ${params.incomingKg} ${unit} @ Rp ${params.purchasePricePerKg.toLocaleString()} (${params.supplierName || 'Pasar Buah'})`,
      userId: actor.userId,
      deviceId: params.deviceId,
      timestamp: now
    };

    await db.transaction(
      'rw',
      [db.products, db.productCosts, db.stockMovements, db.financeEvents, db.syncQueue],
      async () => {
        await cloudSetDoc('stockMovements', stockMovementId, movement);
        await cloudUpdateDoc('products', product.productId, {
          hpp: newHpp,
          stock: newStock,
          updatedAt: now
        });
        await cloudSetDoc('productCosts', product.productId, {
          productId: product.productId,
          hpp: newHpp,
          updatedAt: now
        });
        await cloudSetDoc('financeEvents', financeEvent.financeEventId, financeEvent);
      }
    );

    await AuditEngine.log({
      action: 'RECORD_FRUIT_PROCUREMENT',
      module: 'FRUIT_MANAGEMENT',
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId,
      referenceId: purchaseRef,
      after: {
        product: product.name,
        incomingQty: params.incomingKg,
        unit,
        purchasePricePerUnit: params.purchasePricePerKg,
        totalCost,
        previousHpp: currentHpp,
        newHpp
      }
    });

    return { movement, newHpp, totalCost, unit };
  }

  /**
   * Mengambil statistik ringkas performa penjualan buah & valuasi stok
   */
  static async getFruitSummary() {
    const products = await db.products.filter(p => p.productType === 'FRUIT').toArray();
    const fruitMap = new Map(products.map(p => [p.productId, p]));
    const transactions = await db.transactions.where('status').equals('COMPLETED').toArray();
    const movements = await db.stockMovements.filter(m => m.segmentId === 'BUAH').toArray();
    const balances = await FinanceService.getLedgerBalances();

    // 1. Calculate Fruit Revenue & HPP
    let fruitRevenue = 0;
    let fruitHpp = 0;
    let totalFruitKgSold = 0;

    for (const tx of transactions) {
      if (!tx.items) continue;
      for (const item of tx.items) {
        const fruitProd = fruitMap.get(item.productId);
        if (fruitProd) {
          fruitRevenue += item.subtotal;
          fruitHpp += (item.hppSnapshot || 0) * item.quantity;
          const factor = Number((item as any).conversionFactor || 1);
          const itemUnit = (item.unit || fruitProd.baseUnit || 'KG').toUpperCase();
          const ruleFactor =
            itemUnit === (fruitProd.baseUnit || 'KG').toUpperCase()
              ? 1
              : (fruitProd.conversionRules?.find(r => r.toUnit.toUpperCase() === itemUnit)?.factor ?? factor);
          totalFruitKgSold += item.quantity * (ruleFactor > 0 ? ruleFactor : 1);
        }
      }
    }

    const fruitGrossProfit = fruitRevenue - fruitHpp;

    // 2. Calculate Waste & Loss
    let wasteKg = 0;
    let wasteLossRp = 0;

    for (const m of movements) {
      if (['DAMAGED_OUT', 'LOST_OUT', 'EXPIRED_OUT'].includes(m.movementType)) {
        const qty = m.baseQty || m.qty || 0;
        wasteKg += qty;
        wasteLossRp += qty * (m.costSnapshot || 0);
      }
    }

    // 3. Current Inventory Valuation
    const costs = await db.productCosts.toArray();
    const costMap = new Map(costs.map(c => [c.productId, c.hpp]));
    let totalCurrentKg = 0;
    let totalValuationRp = 0;

    for (const p of products) {
      const stock = Math.max(0, p.stock || 0);
      const canonicalHpp = costMap.get(p.productId) ?? p.hpp ?? 0;
      totalCurrentKg += stock;
      totalValuationRp += stock * canonicalHpp;
    }

    return {
      fruitCount: products.length,
      fruitRevenue,
      fruitHpp,
      fruitGrossProfit,
      totalFruitKgSold,
      wasteKg,
      wasteLossRp,
      totalCurrentKg,
      totalValuationRp,
      cashFruitBalance: balances.BUAH || 0
    };
  }
}
