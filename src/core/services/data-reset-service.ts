import { v4 as uuidv4 } from 'uuid';
import { collection, doc, getDocs, writeBatch, deleteDoc } from 'firebase/firestore';
import { db } from '../database';
import { db as firestoreDb, auth } from '../../firebase/config';
import { cloudDeleteDoc, cloudSetDoc, cloudUpdateDoc } from '../firestore-realtime';
import { AuditEngine } from '../audit-engine';
import { SyncEngine } from '../sync-engine';
import { CloudAuthService } from './cloud-auth-service';
import { CostingEngine } from '../costing-engine';
import { PerformanceTracker } from './performance-tracker';
import { assertOwnerSession } from '../utils/security-guard';
import type { FinanceEvent, StockMovement } from '../types';

export interface DataResetResult {
  success: boolean;
  count: number;
  message: string;
  cloudErrors?: string[];
}

export class DataResetService {
  private static async assertOwner(userId?: string) {
    return assertOwnerSession(
      userId,
      'Akses ditolak: Operasi reset dan penghapusan massal hanya diizinkan untuk peran OWNER terverifikasi.'
    );
  }

  private static async safeCloudOp(
    op: () => Promise<any>,
    cloudErrors: string[],
    label: string
  ): Promise<void> {
    try {
      await op();
    } catch (err: any) {
      const msg = `${label}: ${err?.message || String(err)}`;
      console.warn('Cloud operation warning:', msg);
      cloudErrors.push(msg);
    }
  }

  /**
   * Builds the reversal of one ledger entry: same amount/storage, opposite
   * direction, referenceType ADJUSTMENT, referencing the original event.
   * The original entry is KEPT — the ledger stays an immutable audit trail
   * and the reversal nets its cash effect to zero. Returns null for
   * entries with no usable amount.
   */
  private static buildReversalEvent(
    original: FinanceEvent,
    actorUserId: string,
    deviceId: string,
    reason: string
  ): FinanceEvent | null {
    const amount = Number(original.amount || 0);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    return {
      financeEventId: uuidv4(),
      amount,
      storageId: original.storageId,
      direction: original.direction === 'IN' ? 'OUT' : 'IN',
      referenceId: original.financeEventId,
      referenceType: 'ADJUSTMENT',
      description: `Reversal reset (${reason}): ${original.description || original.referenceType} #${original.financeEventId.slice(0, 8)} Rp ${amount.toLocaleString('id-ID')}`,
      userId: actorUserId,
      deviceId,
      ...(original.shiftId ? { shiftId: original.shiftId } : {}),
      ...(original.isNonCash ? { isNonCash: true } : {}),
      timestamp: new Date().toISOString()
    };
  }

  /**
   * Writes a reversal entry per original event via cloudSetDoc (local +
   * sync queue). Failures are collected in cloudErrors, never thrown.
   * Returns how many reversals were actually written/queued.
   */
  private static async reverseFinanceEvents(
    events: FinanceEvent[],
    actorUserId: string,
    deviceId: string,
    reason: string,
    cloudErrors: string[]
  ): Promise<number> {
    let reversed = 0;
    for (const evt of events) {
      const reversal = this.buildReversalEvent(evt, actorUserId, deviceId, reason);
      if (!reversal) continue;
      const errorsBefore = cloudErrors.length;
      await this.safeCloudOp(
        () => cloudSetDoc('financeEvents', reversal.financeEventId, reversal),
        cloudErrors,
        `financeEvents/reversal-${reversal.financeEventId}`
      );
      if (cloudErrors.length === errorsBefore) reversed++;
    }
    return reversed;
  }

  /**
   * Recomputes WAC/HPP for the given products by replaying their REMAINING
   * stock movements in chronological order (opening balance + purchases at
   * costSnapshot; OUT movements consume stock at the running WAC; zero-qty
   * official cost adjustments re-base the WAC). Only writes when the
   * recomputed HPP differs from the stored one. A product left without any
   * cost basis keeps its current HPP — it is never zeroed blindly.
   * Failures are collected in cloudErrors, never thrown.
   */
  private static async recalculateWacForProducts(
    productIds: Iterable<string>,
    callerUserId: string,
    cloudErrors: string[]
  ): Promise<{ recalculated: number; changed: number }> {
    const inTypes = new Set([
      'OPENING_BALANCE',
      'PURCHASE_IN',
      'SALE_RETURN_IN',
      'BUNDLE_RETURN_COMPONENT_IN',
      'STOCK_OPNAME_IN',
      'ADJUSTMENT_IN',
      'VOID_REVERSAL_IN',
      'IN'
    ]);
    const outTypes = new Set([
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
    ]);
    let recalculated = 0;
    let changed = 0;

    for (const productId of new Set(productIds)) {
      const product = await db.products.get(productId);
      if (!product || product.productType === 'BUNDLE') continue;
      const cost = await db.productCosts.get(productId);
      const currentHpp = cost?.hpp ?? product.hpp ?? 0;

      const movements = await db.stockMovements.where('productId').equals(productId).toArray();
      movements.sort((a, b) => {
        const ta = a.clientTimestamp || a.createdAt || a.timestamp || '';
        const tb = b.clientTimestamp || b.createdAt || b.timestamp || '';
        return ta < tb ? -1 : ta > tb ? 1 : 0;
      });

      let qty = 0;
      let value = 0;
      let wac = currentHpp;
      for (const m of movements) {
        const mType = (m.movementType || '').toUpperCase();
        const rawBase = m.baseQty ?? m.qty ?? (m.quantity !== undefined ? Math.abs(m.quantity) : 0);
        const base = Math.abs(Number(rawBase) || 0);
        const snapshot = Number(m.costSnapshot || 0);
        if (base <= 0) {
          // Zero-qty official HPP correction re-bases the running WAC.
          if ((mType === 'ADJUSTMENT_IN' || mType === 'ADJUSTMENT_OUT') && snapshot > 0) {
            wac = snapshot;
            value = qty * wac;
          }
          continue;
        }
        if (inTypes.has(mType)) {
          const unitCost = snapshot > 0 ? snapshot : wac;
          value += base * unitCost;
          qty += base;
          wac = qty > 0 ? value / qty : unitCost;
        } else if (outTypes.has(mType)) {
          const consumed = Math.min(base, qty);
          value -= consumed * wac;
          qty -= consumed;
          if (qty <= 0) {
            qty = 0;
            value = 0;
          }
        }
      }

      const newHpp = qty > 0 ? Math.round(value / qty) : Math.round(wac);
      recalculated++;
      if (newHpp !== currentHpp) {
        const errorsBefore = cloudErrors.length;
        try {
          await CostingEngine.updateHpp(productId, newHpp, callerUserId);
        } catch (err: any) {
          cloudErrors.push(`wac/${productId}: ${err?.message || String(err)}`);
        }
        if (cloudErrors.length === errorsBefore) changed++;
      }
    }
    return { recalculated, changed };
  }

  private static calculateDerivedStockFromMovements(movements: StockMovement[]): number {
    let derived = 0;
    for (const m of movements) {
      const rawBase = m.baseQty ?? m.qty ?? (m.quantity !== undefined ? Math.abs(m.quantity) : 0);
      const base = isNaN(rawBase) ? 0 : Math.abs(rawBase);
      const mType = (m.movementType || '').toUpperCase();

      if ([
        'OPENING_BALANCE',
        'PURCHASE_IN',
        'SALE_RETURN_IN',
        'BUNDLE_RETURN_COMPONENT_IN',
        'STOCK_OPNAME_IN',
        'ADJUSTMENT_IN',
        'VOID_REVERSAL_IN',
        'IN',
      ].includes(mType)) {
        derived += base;
      } else if ([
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
        'OUT',
      ].includes(mType)) {
        derived -= base;
      }
    }
    return Number(derived.toFixed(4));
  }

  private static async reconcileAllStocks(cloudErrors: string[]): Promise<void> {
    const products = await db.products.toArray();
    const now = new Date().toISOString();
    for (const p of products) {
      if (p.productType === 'BUNDLE') continue;
      const movements = await db.stockMovements.where('productId').equals(p.productId).toArray();
      const nextStock = this.calculateDerivedStockFromMovements(movements);
      await db.products.update(p.productId, { stock: nextStock, updatedAt: now });
      await this.safeCloudOp(
        () => cloudUpdateDoc('products', p.productId, { stock: nextStock, updatedAt: now }),
        cloudErrors,
        `products/${p.productId}`
      );
    }
  }

  // ==========================================
  // 1. SHIFT MANAGEMENT
  // ==========================================

  static async deleteShifts(
    shiftIds: string[],
    userId: string,
    _role: string,
    deviceId: string = 'device-1'
  ): Promise<DataResetResult> {
    const actor = await this.assertOwner(userId);
    if (!shiftIds || shiftIds.length === 0) {
      return { success: true, count: 0, message: 'Tidak ada shift yang dipilih.' };
    }

    const cloudErrors: string[] = [];
    let deletedCount = 0;
    for (const shiftId of shiftIds) {
      await db.shifts.delete(shiftId);
      await this.safeCloudOp(
        () => cloudDeleteDoc('shifts', shiftId),
        cloudErrors,
        `shifts/${shiftId}`
      );
      deletedCount++;
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'BULK_DELETE_SHIFTS',
      module: 'SHIFT_MANAGEMENT',
      after: { shiftIds, count: deletedCount, cloudErrorsCount: cloudErrors.length },
    });

    return {
      success: true,
      count: deletedCount,
      cloudErrors: cloudErrors.length > 0 ? cloudErrors : undefined,
      message: `Berhasil menghapus ${deletedCount} riwayat shift.${cloudErrors.length > 0 ? ` (${cloudErrors.length} kegagalan antrian cloud)` : ''}`,
    };
  }

  static async resetAllShifts(
    userId: string,
    _role: string,
    deviceId: string = 'device-1'
  ): Promise<DataResetResult> {
    const actor = await this.assertOwner(userId);

    const allShifts = await db.shifts.toArray();
    const count = allShifts.length;
    const cloudErrors: string[] = [];

    for (const shift of allShifts) {
      await db.shifts.delete(shift.shiftId);
      await this.safeCloudOp(
        () => cloudDeleteDoc('shifts', shift.shiftId),
        cloudErrors,
        `shifts/${shift.shiftId}`
      );
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'RESET_ALL_SHIFTS',
      module: 'SHIFT_MANAGEMENT',
      after: { count, cloudErrorsCount: cloudErrors.length },
    });

    return {
      success: true,
      count,
      cloudErrors: cloudErrors.length > 0 ? cloudErrors : undefined,
      message: `Seluruh riwayat shift (${count} data) berhasil di-reset bersih.`,
    };
  }

  // ==========================================
  // 2. TRANSACTION / SALES HISTORY
  // ==========================================

  static async deleteTransactions(
    transactionIds: string[],
    userId: string,
    _role: string,
    deviceId: string = 'device-1'
  ): Promise<DataResetResult> {
    const actor = await this.assertOwner(userId);
    if (!transactionIds || transactionIds.length === 0) {
      return { success: true, count: 0, message: 'Tidak ada transaksi yang dipilih.' };
    }

    const cloudErrors: string[] = [];
    let deletedCount = 0;

    for (const txId of transactionIds) {
      // 1. Delete associated receivables, payments, and payment finance events
      const linkedReceivables = await db.receivables
        .filter((r) => r.transactionId === txId)
        .toArray();

      for (const rec of linkedReceivables) {
        const payments = await db.receivablePayments
          .filter((p) => p.receivableId === rec.receivableId)
          .toArray();

        for (const p of payments) {
          await db.receivablePayments.delete(p.paymentId);
          await this.safeCloudOp(
            () => cloudDeleteDoc('receivablePayments', p.paymentId),
            cloudErrors,
            `receivablePayments/${p.paymentId}`
          );
        }

        const recFinEvents = await db.financeEvents
          .filter((fe) => fe.referenceId === rec.receivableId)
          .toArray();
        for (const fe of recFinEvents) {
          await db.financeEvents.delete(fe.financeEventId);
          await this.safeCloudOp(
            () => cloudDeleteDoc('financeEvents', fe.financeEventId),
            cloudErrors,
            `financeEvents/${fe.financeEventId}`
          );
        }

        await db.receivables.delete(rec.receivableId);
        await this.safeCloudOp(
          () => cloudDeleteDoc('receivables', rec.receivableId),
          cloudErrors,
          `receivables/${rec.receivableId}`
        );
      }

      // 2. Clean associated stock movements, finance events, and loyalty events
      const movements = await db.stockMovements
        .filter((m) => m.transactionId === txId || m.referenceId === txId)
        .toArray();
      for (const m of movements) {
        await db.stockMovements.delete(m.stockMovementId);
        await this.safeCloudOp(
          () => cloudDeleteDoc('stockMovements', m.stockMovementId),
          cloudErrors,
          `stockMovements/${m.stockMovementId}`
        );
      }

      const finEvents = await db.financeEvents
        .filter((fe) => fe.referenceId === txId)
        .toArray();
      for (const fe of finEvents) {
        await db.financeEvents.delete(fe.financeEventId);
        await this.safeCloudOp(
          () => cloudDeleteDoc('financeEvents', fe.financeEventId),
          cloudErrors,
          `financeEvents/${fe.financeEventId}`
        );
      }

      const loyaltyEvents = await db.loyaltyEvents
        .filter((le) => le.referenceId === txId)
        .toArray();
      for (const le of loyaltyEvents) {
        await db.loyaltyEvents.delete(le.loyaltyEventId);
        await this.safeCloudOp(
          () => cloudDeleteDoc('loyaltyEvents', le.loyaltyEventId),
          cloudErrors,
          `loyaltyEvents/${le.loyaltyEventId}`
        );
      }

      // 3. Delete transaction from local Dexie & Cloud
      await db.transactions.delete(txId);
      await this.safeCloudOp(
        () => cloudDeleteDoc('transactions', txId),
        cloudErrors,
        `transactions/${txId}`
      );
      deletedCount++;
    }

    await this.reconcileAllStocks(cloudErrors);

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'BULK_DELETE_TRANSACTIONS',
      module: 'SALES_TRANSACTIONS',
      after: { transactionIds, count: deletedCount, cloudErrorsCount: cloudErrors.length },
    });

    return {
      success: true,
      count: deletedCount,
      cloudErrors: cloudErrors.length > 0 ? cloudErrors : undefined,
      message: `Berhasil menghapus ${deletedCount} riwayat transaksi penjualan & merekonsiliasi stok.`,
    };
  }

  static async resetAllTransactions(
    userId: string,
    _role: string,
    deviceId: string = 'device-1'
  ): Promise<DataResetResult> {
    const actor = await this.assertOwner(userId);

    const allTxs = await db.transactions.toArray();
    const count = allTxs.length;
    const cloudErrors: string[] = [];

    for (const tx of allTxs) {
      const linkedReceivables = await db.receivables
        .filter((r) => r.transactionId === tx.transactionId)
        .toArray();

      for (const rec of linkedReceivables) {
        const payments = await db.receivablePayments
          .filter((p) => p.receivableId === rec.receivableId)
          .toArray();

        for (const p of payments) {
          await db.receivablePayments.delete(p.paymentId);
          await this.safeCloudOp(
            () => cloudDeleteDoc('receivablePayments', p.paymentId),
            cloudErrors,
            `receivablePayments/${p.paymentId}`
          );
        }

        const recFinEvents = await db.financeEvents
          .filter((fe) => fe.referenceId === rec.receivableId)
          .toArray();
        for (const fe of recFinEvents) {
          await db.financeEvents.delete(fe.financeEventId);
          await this.safeCloudOp(
            () => cloudDeleteDoc('financeEvents', fe.financeEventId),
            cloudErrors,
            `financeEvents/${fe.financeEventId}`
          );
        }

        await db.receivables.delete(rec.receivableId);
        await this.safeCloudOp(
          () => cloudDeleteDoc('receivables', rec.receivableId),
          cloudErrors,
          `receivables/${rec.receivableId}`
        );
      }

      const movements = await db.stockMovements
        .filter((m) => m.transactionId === tx.transactionId || m.referenceId === tx.transactionId)
        .toArray();

      for (const m of movements) {
        await db.stockMovements.delete(m.stockMovementId);
        await this.safeCloudOp(
          () => cloudDeleteDoc('stockMovements', m.stockMovementId),
          cloudErrors,
          `stockMovements/${m.stockMovementId}`
        );
      }

      const finEvents = await db.financeEvents
        .filter((fe) => fe.referenceId === tx.transactionId)
        .toArray();
      for (const fe of finEvents) {
        await db.financeEvents.delete(fe.financeEventId);
        await this.safeCloudOp(
          () => cloudDeleteDoc('financeEvents', fe.financeEventId),
          cloudErrors,
          `financeEvents/${fe.financeEventId}`
        );
      }

      await db.transactions.delete(tx.transactionId);
      await this.safeCloudOp(
        () => cloudDeleteDoc('transactions', tx.transactionId),
        cloudErrors,
        `transactions/${tx.transactionId}`
      );
    }

    await this.reconcileAllStocks(cloudErrors);

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'RESET_ALL_TRANSACTIONS',
      module: 'SALES_TRANSACTIONS',
      after: { count, cloudErrorsCount: cloudErrors.length },
    });

    return {
      success: true,
      count,
      cloudErrors: cloudErrors.length > 0 ? cloudErrors : undefined,
      message: `Seluruh riwayat transaksi penjualan (${count} transaksi) dan mutasi stok terkait berhasil di-reset bersih.`,
    };
  }

  // ==========================================
  // 3. INVENTORY & STOCK HISTORY
  // ==========================================

  static async resetInventoryStock(
    keepOpeningBalance: boolean,
    userId: string,
    _role: string,
    deviceId: string = 'device-1'
  ): Promise<DataResetResult> {
    const actor = await this.assertOwner(userId);

    const allMovements = await db.stockMovements.toArray();
    const cloudErrors: string[] = [];
    let deletedCount = 0;

    for (const m of allMovements) {
      if (keepOpeningBalance && m.movementType === 'OPENING_BALANCE') {
        continue;
      }
      await db.stockMovements.delete(m.stockMovementId);
      await this.safeCloudOp(
        () => cloudDeleteDoc('stockMovements', m.stockMovementId),
        cloudErrors,
        `stockMovements/${m.stockMovementId}`
      );
      deletedCount++;
    }

    await this.reconcileAllStocks(cloudErrors);

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'RESET_INVENTORY_STOCK',
      module: 'INVENTORY',
      after: { movementsDeleted: deletedCount, keptOpeningBalance: keepOpeningBalance, cloudErrorsCount: cloudErrors.length },
    });

    return {
      success: true,
      count: deletedCount,
      cloudErrors: cloudErrors.length > 0 ? cloudErrors : undefined,
      message: `Riwayat mutasi stok berhasil dibersihkan (${deletedCount} log dihapus). Stok produk telah direkonsiliasi.`,
    };
  }

  // ==========================================
  // 3. CUSTOMER DATABASE
  // ==========================================

  static async deleteCustomers(
    customerIds: string[],
    userId: string,
    _role: string,
    deviceId: string = 'device-1'
  ): Promise<DataResetResult> {
    const actor = await this.assertOwner(userId);
    if (!customerIds || customerIds.length === 0) {
      return { success: true, count: 0, message: 'Tidak ada pelanggan yang dipilih.' };
    }

    // Prevent deleting customers who still have active receivables
    const activeDebts = await db.receivables
      .filter((r) => customerIds.includes(r.customerId) && r.remainingAmount > 0 && r.status !== 'VOIDED')
      .toArray();
    if (activeDebts.length > 0) {
      const cust = await db.customers.get(activeDebts[0].customerId);
      throw new Error(
        `Tidak dapat menghapus pelanggan "${cust?.name || activeDebts[0].customerId}" karena masih memiliki piutang aktif sebesar Rp ${activeDebts[0].remainingAmount.toLocaleString()}.`
      );
    }

    const cloudErrors: string[] = [];
    let deletedCount = 0;
    for (const custId of customerIds) {
      const loyaltyEvents = await db.loyaltyEvents
        .filter((l) => l.customerId === custId)
        .toArray();

      for (const le of loyaltyEvents) {
        await db.loyaltyEvents.delete(le.loyaltyEventId);
        await this.safeCloudOp(
          () => cloudDeleteDoc('loyaltyEvents', le.loyaltyEventId),
          cloudErrors,
          `loyaltyEvents/${le.loyaltyEventId}`
        );
      }

      await db.customers.delete(custId);
      await this.safeCloudOp(
        () => cloudDeleteDoc('customers', custId),
        cloudErrors,
        `customers/${custId}`
      );
      deletedCount++;
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'BULK_DELETE_CUSTOMERS',
      module: 'CUSTOMER_DATABASE',
      after: { customerIds, count: deletedCount, cloudErrorsCount: cloudErrors.length },
    });

    return {
      success: true,
      count: deletedCount,
      cloudErrors: cloudErrors.length > 0 ? cloudErrors : undefined,
      message: `Berhasil menghapus ${deletedCount} data pelanggan.`,
    };
  }

  static async resetAllCustomers(
    userId: string,
    _role: string,
    deviceId: string = 'device-1'
  ): Promise<DataResetResult> {
    const actor = await this.assertOwner(userId);

    const activeDebts = await db.receivables
      .filter((r) => r.remainingAmount > 0 && r.status !== 'VOIDED')
      .count();
    if (activeDebts > 0) {
      throw new Error(
        `Tidak dapat mereset seluruh pelanggan karena masih ada ${activeDebts} tagihan piutang aktif yang belum lunas.`
      );
    }

    const allCustomers = await db.customers.toArray();
    const count = allCustomers.length;
    const cloudErrors: string[] = [];

    for (const cust of allCustomers) {
      const loyaltyEvents = await db.loyaltyEvents
        .filter((l) => l.customerId === cust.customerId)
        .toArray();

      for (const le of loyaltyEvents) {
        await db.loyaltyEvents.delete(le.loyaltyEventId);
        await this.safeCloudOp(
          () => cloudDeleteDoc('loyaltyEvents', le.loyaltyEventId),
          cloudErrors,
          `loyaltyEvents/${le.loyaltyEventId}`
        );
      }

      await db.customers.delete(cust.customerId);
      await this.safeCloudOp(
        () => cloudDeleteDoc('customers', cust.customerId),
        cloudErrors,
        `customers/${cust.customerId}`
      );
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'RESET_ALL_CUSTOMERS',
      module: 'CUSTOMER_DATABASE',
      after: { count, cloudErrorsCount: cloudErrors.length },
    });

    return {
      success: true,
      count,
      cloudErrors: cloudErrors.length > 0 ? cloudErrors : undefined,
      message: `Seluruh database pelanggan (${count} pelanggan) berhasil di-reset bersih.`,
    };
  }

  // ==========================================
  // 4. FISH MANAGEMENT (DEATH LOGS & PROCUREMENTS)
  // ==========================================

  static async deleteFishDeathLogs(
    movementIds: string[],
    userId: string,
    _role: string,
    deviceId: string = 'device-1'
  ): Promise<DataResetResult> {
    const actor = await this.assertOwner(userId);
    if (!movementIds || movementIds.length === 0) {
      return { success: true, count: 0, message: 'Tidak ada log kematian ikan yang dipilih.' };
    }

    const cloudErrors: string[] = [];
    let deletedCount = 0;
    for (const id of movementIds) {
      await db.stockMovements.delete(id);
      await this.safeCloudOp(
        () => cloudDeleteDoc('stockMovements', id),
        cloudErrors,
        `stockMovements/${id}`
      );
      deletedCount++;
    }

    await this.reconcileAllStocks(cloudErrors);

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'BULK_DELETE_FISH_DEATH_LOGS',
      module: 'FISH_MANAGEMENT',
      after: { movementIds, count: deletedCount, cloudErrorsCount: cloudErrors.length },
    });

    return {
      success: true,
      count: deletedCount,
      cloudErrors: cloudErrors.length > 0 ? cloudErrors : undefined,
      message: `Berhasil menghapus ${deletedCount} catatan kematian ikan.`,
    };
  }

  static async resetFishHistory(
    userId: string,
    _role: string,
    deviceId: string = 'device-1'
  ): Promise<DataResetResult> {
    const actor = await this.assertOwner(userId);
    const cloudErrors: string[] = [];

    const deathMovements = await db.stockMovements
      .filter(
        (m) =>
          m.movementType === 'FISH_DEAD_OUT' ||
          (m.segmentId === 'IKAN' && !!m.reason?.toLowerCase().includes('ikan mati'))
      )
      .toArray();

    for (const m of deathMovements) {
      await db.stockMovements.delete(m.stockMovementId);
      await this.safeCloudOp(
        () => cloudDeleteDoc('stockMovements', m.stockMovementId),
        cloudErrors,
        `stockMovements/${m.stockMovementId}`
      );
    }

    await this.safeCloudOp(
      () =>
        cloudSetDoc('settings', 'fish_procurement_cycles', {
          id: 'fish_procurement_cycles',
          data: [],
        }),
      cloudErrors,
      'settings/fish_procurement_cycles'
    );

    await this.reconcileAllStocks(cloudErrors);

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'RESET_FISH_HISTORY',
      module: 'FISH_MANAGEMENT',
      after: {
        deletedDeathLogsCount: deathMovements.length,
        cyclesReset: true,
        cloudErrorsCount: cloudErrors.length,
      },
    });

    return {
      success: true,
      count: deathMovements.length,
      cloudErrors: cloudErrors.length > 0 ? cloudErrors : undefined,
      message: `Riwayat kematian ikan (${deathMovements.length} log) dan siklus pengadaan WAC berhasil di-reset.`,
    };
  }

  // ==========================================
  // 5. FINANCE LEDGER
  // ==========================================

  static async deleteFinanceEvents(
    eventIds: string[],
    userId: string,
    _role: string,
    deviceId: string = 'device-1'
  ): Promise<DataResetResult> {
    const actor = await this.assertOwner(userId);
    if (!eventIds || eventIds.length === 0) {
      return { success: true, count: 0, message: 'Tidak ada entri buku kas yang dipilih.' };
    }

    const cloudErrors: string[] = [];
    let deletedCount = 0;
    for (const eventId of eventIds) {
      await db.financeEvents.delete(eventId);
      await this.safeCloudOp(
        () => cloudDeleteDoc('financeEvents', eventId),
        cloudErrors,
        `financeEvents/${eventId}`
      );
      deletedCount++;
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'BULK_DELETE_FINANCE_EVENTS',
      module: 'FINANCE_LEDGER',
      after: { eventIds, count: deletedCount, cloudErrorsCount: cloudErrors.length },
    });

    return {
      success: true,
      count: deletedCount,
      cloudErrors: cloudErrors.length > 0 ? cloudErrors : undefined,
      message: `Berhasil menghapus ${deletedCount} catatan buku kas.`,
    };
  }

  static async resetFinanceLedger(
    userId: string,
    _role: string,
    deviceId: string = 'device-1'
  ): Promise<DataResetResult> {
    const actor = await this.assertOwner(userId);

    const allEvents = await db.financeEvents.toArray();
    const count = allEvents.length;
    const cloudErrors: string[] = [];

    // Reversal instead of silent delete: every original entry is KEPT and
    // gets an opposite-direction ADJUSTMENT entry, so net balances return
    // to zero while the audit trail survives. Re-running the reset stays
    // net-zero (it reverses originals and prior reversals alike).
    const reversalCount = await this.reverseFinanceEvents(
      allEvents,
      actor.userId,
      deviceId,
      'reset buku kas',
      cloudErrors
    );

    // WAC/HPP for products whose purchase cash was reversed (their purchase
    // records stay, so the replay should reproduce the current HPP and
    // normally writes nothing — it only corrects drift).
    const affectedProductIds = new Set<string>();
    for (const evt of allEvents) {
      if (evt.referenceType !== 'PURCHASE') continue;
      const purchase = await db.purchases.get(evt.referenceId);
      if (purchase) {
        for (const item of purchase.items || []) {
          if (item.productId) affectedProductIds.add(item.productId);
        }
        continue;
      }
      const inst = await db.payLaterInstallments.get(evt.referenceId);
      if (inst) {
        const bill = await db.payLaterBills.get(inst.billId);
        const linked = bill ? await db.purchases.get(bill.purchaseId) : undefined;
        if (linked) {
          for (const item of linked.items || []) {
            if (item.productId) affectedProductIds.add(item.productId);
          }
        }
        continue;
      }
      const sr = await db.supplierReturns.get(evt.referenceId);
      if (sr) {
        for (const item of sr.items || []) {
          if (item.productId) affectedProductIds.add(item.productId);
        }
      }
    }
    const wacResult =
      affectedProductIds.size > 0
        ? await this.recalculateWacForProducts(affectedProductIds, actor.userId, cloudErrors)
        : { recalculated: 0, changed: 0 };

    const hasCloudErrors = cloudErrors.length > 0;

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'RESET_FINANCE_LEDGER',
      module: 'FINANCE_LEDGER',
      after: {
        count,
        reversalCount,
        wacRecalculated: wacResult.recalculated,
        wacChanged: wacResult.changed,
        cloudErrorsCount: cloudErrors.length
      },
    });

    return {
      success: !hasCloudErrors,
      count,
      cloudErrors: hasCloudErrors ? cloudErrors : undefined,
      message: `Buku kas di-reset dengan reversal: ${count} entri asli dipertahankan dan ${reversalCount} entri reversal dibuat sehingga saldo kembali nol.${wacResult.changed > 0 ? ` HPP dihitung ulang (${wacResult.changed} produk berubah).` : ''}${hasCloudErrors ? ` PERHATIAN: ${cloudErrors.length} operasi cloud gagal — saldo lokal & cloud bisa berbeda, periksa antrean sync.` : ''}`,
    };
  }

  // ==========================================
  // 6. ORDER SCHEDULE & TO-DO LIST
  // ==========================================

  static async deletePrepOrders(
    orderIds: string[],
    userId: string,
    _role: string,
    deviceId: string = 'device-1'
  ): Promise<DataResetResult> {
    const actor = await this.assertOwner(userId);
    if (!orderIds || orderIds.length === 0) {
      return { success: true, count: 0, message: 'Tidak ada jadwal pesanan yang dipilih.' };
    }

    const cloudErrors: string[] = [];
    let deletedCount = 0;
    for (const orderId of orderIds) {
      await db.prepOrders.delete(orderId);
      await this.safeCloudOp(
        () => cloudDeleteDoc('prepOrders', orderId),
        cloudErrors,
        `prepOrders/${orderId}`
      );
      deletedCount++;
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'BULK_DELETE_PREP_ORDERS',
      module: 'SCHEDULE_TO_DO',
      after: { orderIds, count: deletedCount, cloudErrorsCount: cloudErrors.length },
    });

    return {
      success: true,
      count: deletedCount,
      cloudErrors: cloudErrors.length > 0 ? cloudErrors : undefined,
      message: `Berhasil menghapus ${deletedCount} jadwal pesanan.`,
    };
  }

  static async resetAllPrepOrders(
    userId: string,
    _role: string,
    deviceId: string = 'device-1'
  ): Promise<DataResetResult> {
    const actor = await this.assertOwner(userId);

    const allOrders = await db.prepOrders.toArray();
    const count = allOrders.length;
    const cloudErrors: string[] = [];

    for (const order of allOrders) {
      await db.prepOrders.delete(order.orderId);
      await this.safeCloudOp(
        () => cloudDeleteDoc('prepOrders', order.orderId),
        cloudErrors,
        `prepOrders/${order.orderId}`
      );
    }

    if (typeof window !== 'undefined') {
      localStorage.setItem('riama_prep_orders_seeded_v1', 'true');
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'RESET_ALL_PREP_ORDERS',
      module: 'SCHEDULE_TO_DO',
      after: { count, cloudErrorsCount: cloudErrors.length },
    });

    return {
      success: true,
      count,
      cloudErrors: cloudErrors.length > 0 ? cloudErrors : undefined,
      message: `Seluruh jadwal pesanan & to-do (${count} data) berhasil di-reset bersih untuk peluncuran resmi.`,
    };
  }

  // ==========================================
  // 7. PURCHASES & FAKTUR PEMBELIAN
  // ==========================================

  static async deletePurchases(
    purchaseIds: string[],
    userId: string,
    _role: string,
    deviceId: string = 'device-1'
  ): Promise<DataResetResult> {
    const actor = await this.assertOwner(userId);
    if (!purchaseIds || purchaseIds.length === 0) {
      return { success: true, count: 0, message: 'Tidak ada faktur pembelian yang dipilih.' };
    }

    const cloudErrors: string[] = [];
    let deletedCount = 0;
    let reversalCount = 0;
    const affectedProductIds = new Set<string>();

    for (const pId of purchaseIds) {
      const purchase = await db.purchases.get(pId);
      if (purchase) {
        for (const item of purchase.items || []) {
          if (item.productId) affectedProductIds.add(item.productId);
        }

        // Reverse the cash tied to this purchase BEFORE deleting its records
        // (pola resetAllPurchases): pembayaran faktur / biaya tambahan
        // (referenceId = purchaseId). Original dipertahankan; reversal
        // menihilkan efek kasnya.
        const purchaseEvents = await db.financeEvents
          .filter((fe) => fe.referenceId === pId)
          .toArray();
        reversalCount += await this.reverseFinanceEvents(
          purchaseEvents,
          actor.userId,
          deviceId,
          `hapus pembelian #${purchase.invoiceNumber || pId.slice(0, 8)}`,
          cloudErrors
        );
      }

      const bills = await db.payLaterBills.filter((b) => b.purchaseId === pId).toArray();
      for (const b of bills) {
        const insts = await db.payLaterInstallments.filter((i) => i.billId === b.billId).toArray();
        for (const inst of insts) {
          // Reverse pembayaran cicilan SPayLater (referenceId = installmentId)
          // sebelum cicilan dihapus (pola resetAllPurchases).
          const instEvents = await db.financeEvents
            .filter((fe) => fe.referenceId === inst.installmentId)
            .toArray();
          reversalCount += await this.reverseFinanceEvents(
            instEvents,
            actor.userId,
            deviceId,
            `hapus cicilan SPayLater #${purchase?.invoiceNumber || pId.slice(0, 8)}`,
            cloudErrors
          );
          await db.payLaterInstallments.delete(inst.installmentId);
          await this.safeCloudOp(
            () => cloudDeleteDoc('payLaterInstallments', inst.installmentId),
            cloudErrors,
            `payLaterInstallments/${inst.installmentId}`
          );
        }
        await db.payLaterBills.delete(b.billId);
        await this.safeCloudOp(
          () => cloudDeleteDoc('payLaterBills', b.billId),
          cloudErrors,
          `payLaterBills/${b.billId}`
        );
      }

      const movements = await db.stockMovements
        .filter((m) => m.referenceId === pId || m.transactionId === pId)
        .toArray();
      for (const m of movements) {
        await db.stockMovements.delete(m.stockMovementId);
        await this.safeCloudOp(
          () => cloudDeleteDoc('stockMovements', m.stockMovementId),
          cloudErrors,
          `stockMovements/${m.stockMovementId}`
        );
      }

      await db.purchases.delete(pId);
      await this.safeCloudOp(
        () => cloudDeleteDoc('purchases', pId),
        cloudErrors,
        `purchases/${pId}`
      );
      deletedCount++;
    }

    // Hapus retur supplier yang terikat faktur yang dihapus (pola
    // resetAllPurchases): refund kas retur dibalik dulu, lalu dokumen
    // retur dihapus. Movement SUPPLIER_RETURN_OUT retur dibiarkan seperti
    // pada resetAllPurchases — stok akhir dihitung ulang oleh
    // reconcileAllStocks di bawah.
    const linkedReturns = await db.supplierReturns
      .filter((sr) => purchaseIds.includes(sr.purchaseId))
      .toArray();
    for (const sr of linkedReturns) {
      for (const item of sr.items || []) {
        if (item.productId) affectedProductIds.add(item.productId);
      }
      const refundEvents = await db.financeEvents
        .filter((fe) => fe.referenceId === sr.returnId)
        .toArray();
      reversalCount += await this.reverseFinanceEvents(
        refundEvents,
        actor.userId,
        deviceId,
        `hapus retur supplier #${sr.invoiceNumber || sr.returnId.slice(0, 8)}`,
        cloudErrors
      );
      await db.supplierReturns.delete(sr.returnId);
      await this.safeCloudOp(
        () => cloudDeleteDoc('supplierReturns', sr.returnId),
        cloudErrors,
        `supplierReturns/${sr.returnId}`
      );
    }

    await this.reconcileAllStocks(cloudErrors);

    // HPP dihitung ulang dari basis biaya yang tersisa (pola
    // resetAllPurchases): faktur yang dihapus tidak lagi berkontribusi.
    const wacResult =
      affectedProductIds.size > 0
        ? await this.recalculateWacForProducts(affectedProductIds, actor.userId, cloudErrors)
        : { recalculated: 0, changed: 0 };

    const hasCloudErrors = cloudErrors.length > 0;

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'BULK_DELETE_PURCHASES',
      module: 'PURCHASES',
      after: {
        purchaseIds,
        count: deletedCount,
        reversalCount,
        wacRecalculated: wacResult.recalculated,
        wacChanged: wacResult.changed,
        cloudErrorsCount: cloudErrors.length
      },
    });

    return {
      success: !hasCloudErrors,
      count: deletedCount,
      cloudErrors: hasCloudErrors ? cloudErrors : undefined,
      message: `Berhasil menghapus ${deletedCount} faktur pembelian.${reversalCount > 0 ? ` ${reversalCount} mutasi kas dibalik (reversal).` : ''}${wacResult.changed > 0 ? ` HPP dihitung ulang (${wacResult.changed} produk berubah).` : ''}${hasCloudErrors ? ` PERHATIAN: ${cloudErrors.length} operasi cloud gagal — data lokal & cloud bisa berbeda, periksa antrean sync.` : ''}`,
    };
  }

  static async resetAllPurchases(
    userId: string,
    _role: string,
    deviceId: string = 'device-1'
  ): Promise<DataResetResult> {
    const actor = await this.assertOwner(userId);

    const allPurchases = await db.purchases.toArray();
    const count = allPurchases.length;
    const cloudErrors: string[] = [];
    const affectedProductIds = new Set<string>();
    let reversalCount = 0;

    for (const p of allPurchases) {
      for (const item of p.items || []) {
        if (item.productId) affectedProductIds.add(item.productId);
      }

      // Reverse the cash tied to this purchase BEFORE deleting its records
      // (original entries are kept; the reversal nets their cash effect):
      // - purchase payment / additional-cost expense (referenceId = purchaseId)
      // - PayLater installment payments (referenceId = installmentId)
      const purchaseEvents = await db.financeEvents
        .filter((fe) => fe.referenceId === p.purchaseId)
        .toArray();
      reversalCount += await this.reverseFinanceEvents(
        purchaseEvents,
        actor.userId,
        deviceId,
        `reset pembelian #${p.invoiceNumber || p.purchaseId.slice(0, 8)}`,
        cloudErrors
      );

      const bills = await db.payLaterBills.filter((b) => b.purchaseId === p.purchaseId).toArray();
      for (const b of bills) {
        const insts = await db.payLaterInstallments.filter((i) => i.billId === b.billId).toArray();
        for (const inst of insts) {
          const instEvents = await db.financeEvents
            .filter((fe) => fe.referenceId === inst.installmentId)
            .toArray();
          reversalCount += await this.reverseFinanceEvents(
            instEvents,
            actor.userId,
            deviceId,
            `reset cicilan SPayLater #${p.invoiceNumber || p.purchaseId.slice(0, 8)}`,
            cloudErrors
          );
          await db.payLaterInstallments.delete(inst.installmentId);
          await this.safeCloudOp(
            () => cloudDeleteDoc('payLaterInstallments', inst.installmentId),
            cloudErrors,
            `payLaterInstallments/${inst.installmentId}`
          );
        }
        await db.payLaterBills.delete(b.billId);
        await this.safeCloudOp(
          () => cloudDeleteDoc('payLaterBills', b.billId),
          cloudErrors,
          `payLaterBills/${b.billId}`
        );
      }

      const movements = await db.stockMovements
        .filter((m) => m.referenceId === p.purchaseId || m.transactionId === p.purchaseId)
        .toArray();

      for (const m of movements) {
        await db.stockMovements.delete(m.stockMovementId);
        await this.safeCloudOp(
          () => cloudDeleteDoc('stockMovements', m.stockMovementId),
          cloudErrors,
          `stockMovements/${m.stockMovementId}`
        );
      }

      await db.purchases.delete(p.purchaseId);
      await this.safeCloudOp(
        () => cloudDeleteDoc('purchases', p.purchaseId),
        cloudErrors,
        `purchases/${p.purchaseId}`
      );
    }

    const allReturns = await db.supplierReturns.toArray();
    for (const sr of allReturns) {
      for (const item of sr.items || []) {
        if (item.productId) affectedProductIds.add(item.productId);
      }
      // Reverse cash refunds tied to the return (referenceId = returnId).
      const refundEvents = await db.financeEvents
        .filter((fe) => fe.referenceId === sr.returnId)
        .toArray();
      reversalCount += await this.reverseFinanceEvents(
        refundEvents,
        actor.userId,
        deviceId,
        `reset retur supplier #${sr.invoiceNumber || sr.returnId.slice(0, 8)}`,
        cloudErrors
      );
      await db.supplierReturns.delete(sr.returnId);
      await this.safeCloudOp(
        () => cloudDeleteDoc('supplierReturns', sr.returnId),
        cloudErrors,
        `supplierReturns/${sr.returnId}`
      );
    }

    await this.reconcileAllStocks(cloudErrors);

    // Recompute WAC/HPP from the remaining cost basis (opening balance /
    // surviving purchases). Purchases just deleted no longer contribute.
    const wacResult = await this.recalculateWacForProducts(
      affectedProductIds,
      actor.userId,
      cloudErrors
    );

    const hasCloudErrors = cloudErrors.length > 0;

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'RESET_ALL_PURCHASES',
      module: 'PURCHASES',
      after: {
        count,
        reversalCount,
        wacRecalculated: wacResult.recalculated,
        wacChanged: wacResult.changed,
        cloudErrorsCount: cloudErrors.length
      },
    });

    return {
      success: !hasCloudErrors,
      count,
      cloudErrors: hasCloudErrors ? cloudErrors : undefined,
      message: `Seluruh riwayat pembelian (${count} faktur) di-reset: ${reversalCount} mutasi kas dibalik (reversal) dan HPP dihitung ulang (${wacResult.changed} produk berubah).${hasCloudErrors ? ` PERHATIAN: ${cloudErrors.length} operasi cloud gagal — data lokal & cloud bisa berbeda, periksa antrean sync.` : ''}`,
    };
  }

  // ==========================================
  // 8. STOCK OPNAME HISTORY
  // ==========================================

  static async resetAllStockOpnames(
    userId: string,
    _role: string,
    deviceId: string = 'device-1'
  ): Promise<DataResetResult> {
    const actor = await this.assertOwner(userId);

    const allOpnames = await db.stockOpnames.toArray();
    const count = allOpnames.length;
    const cloudErrors: string[] = [];

    for (const op of allOpnames) {
      await db.stockOpnames.delete(op.opnameId);
      await this.safeCloudOp(
        () => cloudDeleteDoc('stockOpnames', op.opnameId),
        cloudErrors,
        `stockOpnames/${op.opnameId}`
      );
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'RESET_ALL_STOCK_OPNAMES',
      module: 'INVENTORY',
      after: { count, cloudErrorsCount: cloudErrors.length },
    });

    return {
      success: true,
      count,
      cloudErrors: cloudErrors.length > 0 ? cloudErrors : undefined,
      message: `Seluruh riwayat stock opname (${count} data) berhasil di-reset bersih.`,
    };
  }

  // ==========================================
  // 9. DIGITAL SERVICES
  // ==========================================

  static async deleteDigitalServices(
    serviceIds: string[],
    userId: string,
    _role: string,
    deviceId: string = 'device-1'
  ): Promise<DataResetResult> {
    const actor = await this.assertOwner(userId);
    if (!serviceIds || serviceIds.length === 0) {
      return { success: true, count: 0, message: 'Tidak ada transaksi digital yang dipilih.' };
    }

    const cloudErrors: string[] = [];
    let deletedCount = 0;
    const serviceIdSet = new Set(serviceIds);
    const linkedEvents = await db.financeEvents
      .filter((ev) => serviceIdSet.has(ev.referenceId))
      .toArray();

    for (const ev of linkedEvents) {
      await db.financeEvents.delete(ev.financeEventId);
      await this.safeCloudOp(
        () => cloudDeleteDoc('financeEvents', ev.financeEventId),
        cloudErrors,
        `financeEvents/${ev.financeEventId}`
      );
    }

    for (const sId of serviceIds) {
      await db.digitalServices.delete(sId);
      await this.safeCloudOp(
        () => cloudDeleteDoc('digitalServices', sId),
        cloudErrors,
        `digitalServices/${sId}`
      );
      deletedCount++;
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'BULK_DELETE_DIGITAL_SERVICES',
      module: 'DIGITAL_SERVICES',
      after: {
        serviceIds,
        count: deletedCount,
        financeEventsDeleted: linkedEvents.length,
        cloudErrorsCount: cloudErrors.length
      },
    });

    return {
      success: true,
      count: deletedCount,
      cloudErrors: cloudErrors.length > 0 ? cloudErrors : undefined,
      message: `Berhasil menghapus ${deletedCount} transaksi layanan digital beserta ${linkedEvents.length} mutasi kas terkait.`,
    };
  }

  static async resetAllDigitalServices(
    userId: string,
    _role: string,
    deviceId: string = 'device-1'
  ): Promise<DataResetResult> {
    const actor = await this.assertOwner(userId);

    const allServices = await db.digitalServices.toArray();
    const count = allServices.length;
    const cloudErrors: string[] = [];
    const allServiceIdSet = new Set(allServices.map((s) => s.serviceId));

    const linkedEvents = await db.financeEvents
      .filter((ev) => allServiceIdSet.has(ev.referenceId))
      .toArray();
    for (const ev of linkedEvents) {
      await db.financeEvents.delete(ev.financeEventId);
      await this.safeCloudOp(
        () => cloudDeleteDoc('financeEvents', ev.financeEventId),
        cloudErrors,
        `financeEvents/${ev.financeEventId}`
      );
    }

    for (const s of allServices) {
      await db.digitalServices.delete(s.serviceId);
      await this.safeCloudOp(
        () => cloudDeleteDoc('digitalServices', s.serviceId),
        cloudErrors,
        `digitalServices/${s.serviceId}`
      );
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'RESET_ALL_DIGITAL_SERVICES',
      module: 'DIGITAL_SERVICES',
      after: { count, financeEventsDeleted: linkedEvents.length, cloudErrorsCount: cloudErrors.length },
    });

    return {
      success: true,
      count,
      cloudErrors: cloudErrors.length > 0 ? cloudErrors : undefined,
      message: `Seluruh riwayat layanan digital (${count} transaksi & ${linkedEvents.length} mutasi kas terkait) berhasil di-reset bersih.`,
    };
  }

  // ==========================================
  // 10. CONSIGNMENT (TITIPAN BARANG)
  // ==========================================

  static async resetConsignmentHistory(
    userId: string,
    _role: string,
    deviceId: string = 'device-1'
  ): Promise<DataResetResult> {
    const actor = await this.assertOwner(userId);
    const cloudErrors: string[] = [];

    const settlements = await db.consignmentSettlements.toArray();
    const settlementFinanceIds = new Set(
      settlements.map((s) => s.financeEventId).filter((id): id is string => Boolean(id))
    );
    const settlementItemIds = new Set(settlements.map((s) => s.itemId));

    const linkedEvents = await db.financeEvents
      .filter(
        (ev) =>
          settlementFinanceIds.has(ev.financeEventId) ||
          (settlementItemIds.has(ev.referenceId) &&
            ev.referenceType === 'PURCHASE' &&
            (ev.description || '').startsWith('Setoran Barang Titipan:'))
      )
      .toArray();
    for (const ev of linkedEvents) {
      await db.financeEvents.delete(ev.financeEventId);
      await this.safeCloudOp(
        () => cloudDeleteDoc('financeEvents', ev.financeEventId),
        cloudErrors,
        `financeEvents/${ev.financeEventId}`
      );
    }

    for (const s of settlements) {
      await db.consignmentSettlements.delete(s.id);
      await this.safeCloudOp(
        () => cloudDeleteDoc('consignmentSettlements', s.id),
        cloudErrors,
        `consignmentSettlements/${s.id}`
      );
    }

    const arrivals = await db.consignmentArrivals.toArray();
    for (const a of arrivals) {
      await db.consignmentArrivals.delete(a.id);
      await this.safeCloudOp(
        () => cloudDeleteDoc('consignmentArrivals', a.id),
        cloudErrors,
        `consignmentArrivals/${a.id}`
      );
    }

    const allItems = await db.consignmentItems.toArray();
    const resetTime = new Date().toISOString();
    for (const item of allItems) {
      await db.consignmentItems.update(item.id, {
        totalSold: 0,
        lastSettlementAt: undefined,
        updatedAt: resetTime,
      });
      await this.safeCloudOp(
        () =>
          cloudUpdateDoc('consignmentItems', item.id, {
            totalSold: 0,
            lastSettlementAt: null,
            updatedAt: resetTime,
          }),
        cloudErrors,
        `consignmentItems/${item.id}`
      );
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'RESET_CONSIGNMENT_HISTORY',
      module: 'CONSIGNMENT',
      after: {
        settlementsDeleted: settlements.length,
        arrivalsDeleted: arrivals.length,
        financeEventsDeleted: linkedEvents.length,
        cloudErrorsCount: cloudErrors.length,
      },
    });

    return {
      success: true,
      count: settlements.length + arrivals.length,
      cloudErrors: cloudErrors.length > 0 ? cloudErrors : undefined,
      message: `Riwayat konsinyasi (${settlements.length} setoran & ${arrivals.length} stok masuk) berhasil di-reset.`,
    };
  }

  // ==========================================
  // 11. AUDIT LOGS
  // ==========================================

  static async resetAuditLogs(
    userId: string,
    _role: string,
    deviceId: string = 'device-1'
  ): Promise<DataResetResult> {
    const actor = await this.assertOwner(userId);

    const allLogs = await db.auditLogs.toArray();
    const count = allLogs.length;
    const cloudErrors: string[] = [];

    for (const log of allLogs) {
      await db.auditLogs.delete(log.auditId);
      await this.safeCloudOp(
        () => cloudDeleteDoc('auditLogs', log.auditId),
        cloudErrors,
        `auditLogs/${log.auditId}`
      );
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'RESET_AUDIT_LOGS',
      module: 'SYSTEM',
      after: { count, cloudErrorsCount: cloudErrors.length },
    });

    return {
      success: true,
      count,
      cloudErrors: cloudErrors.length > 0 ? cloudErrors : undefined,
      message: `Seluruh log audit (${count} data) berhasil dibersihkan.`,
    };
  }

  // ==========================================
  // 12. GLOBAL LAUNCH RESET (KEEP INVENTORY/PRODUCTS & PAYROLL)
  // ==========================================

  static async resetAllExceptInventoryAndPayroll(
    userId: string,
    _role: string,
    deviceId: string = 'device-1',
    onProgress?: (statusText: string) => void
  ): Promise<DataResetResult & {
    localDeleted: number;
    cloudDeleted: number;
    preservedProducts: number;
    preservedPayrolls: number;
    rebaselinedStockMovements: number;
  }> {
    const actor = await this.assertOwner(userId);

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      throw new Error(
        'Koneksi internet diperlukan untuk mereset database Cloud Firestore sekaligus dengan data lokal.'
      );
    }

    if (!auth.currentUser) {
      const cloudUser = await CloudAuthService.ensureAuthenticated().catch(() => null);
      if (!cloudUser) {
        throw new Error(
          'Akun Google Cloud belum terhubung. Hubungkan akun Google Owner di Pengaturan sebelum melakukan reset global Cloud Firestore.'
        );
      }
    }

    const PRESERVED_COLLECTIONS = new Set([
      'products',
      'productCosts',
      'bundles',
      'payrolls',
      'bonusCategories',
      'users',
      'paymentMethods',
      'settings',
    ]);

    SyncEngine.stop();

    const cloudErrors: string[] = [];

    try {
      onProgress?.('Menyinkronkan perubahan Inventory & Payroll yang tertunda sebelum reset...');
      await SyncEngine.processQueue().catch((err) => {
        console.warn('Pre-reset queue flush notice:', err);
      });

      // Preserve any remaining queued changes for non-wiped collections
      const queueItems = await db.syncQueue.toArray();
      const nonPreservedQueueIds = queueItems
        .filter((q) => !PRESERVED_COLLECTIONS.has(q.entityType))
        .map((q) => q.queueId!)
        .filter(Boolean);
      if (nonPreservedQueueIds.length > 0) {
        await db.syncQueue.bulkDelete(nonPreservedQueueIds);
      }

      const preservedProductsList = await db.products.toArray();
      const preservedCosts = await db.productCosts.toArray();
      const costMap = new Map(preservedCosts.map((c) => [c.productId, c.hpp]));
      const preservedPayrollsCount = await db.payrolls.count();

      const CLOUD_COLLECTIONS_TO_WIPE = [
        'transactions',
        'TRANSACTION',
        'TRANSACTIONS',
        'transaction',
        'receivables',
        'receivablePayments',
        'shifts',
        'customers',
        'loyaltyEvents',
        'suppliers',
        'purchases',
        'supplierReturns',
        'payLaterBills',
        'payLaterInstallments',
        'financeEvents',
        'stockOpnames',
        'digitalServices',
        'prepOrders',
        'consignmentItems',
        'consignmentArrivals',
        'consignmentSettlements',
        'conflicts',
        'notifications',
        'auditLogs',
        'stockMovements',
        '_health',
      ];

      let cloudDeleted = 0;
      const BATCH_LIMIT = 400;

      for (const colName of CLOUD_COLLECTIONS_TO_WIPE) {
        onProgress?.(`Menghapus koleksi Cloud: ${colName}...`);
        try {
          const snap = await getDocs(collection(firestoreDb, colName));
          if (!snap.empty) {
            const docs = snap.docs;
            for (let i = 0; i < docs.length; i += BATCH_LIMIT) {
              const chunk = docs.slice(i, i + BATCH_LIMIT);
              const batch = writeBatch(firestoreDb);
              for (const d of chunk) {
                batch.delete(d.ref);
              }
              await batch.commit();
              cloudDeleted += chunk.length;
            }
          }
        } catch (err: any) {
          cloudErrors.push(`wipe/${colName}: ${err?.message || String(err)}`);
        }
      }

      await this.safeCloudOp(
        () => deleteDoc(doc(firestoreDb, 'settings', 'fish_procurement_cycles')),
        cloudErrors,
        'settings/fish_procurement_cycles'
      );
      await this.safeCloudOp(
        () => deleteDoc(doc(firestoreDb, 'settings', 'minimal_fish_seeded')),
        cloudErrors,
        'settings/minimal_fish_seeded'
      );

      onProgress?.('Membersihkan database lokal perangkat...');
      const LOCAL_TABLES_TO_CLEAR = [
        'transactions',
        'receivables',
        'receivablePayments',
        'shifts',
        'customers',
        'loyaltyEvents',
        'suppliers',
        'purchases',
        'supplierReturns',
        'payLaterBills',
        'payLaterInstallments',
        'financeEvents',
        'stockOpnames',
        'digitalServices',
        'prepOrders',
        'consignmentItems',
        'consignmentArrivals',
        'consignmentSettlements',
        'conflicts',
        'notifications',
        'auditLogs',
        'stockMovements',
      ] as const;

      let localDeleted = 0;
      for (const tableName of LOCAL_TABLES_TO_CLEAR) {
        const table = db[tableName];
        localDeleted += await table.count();
        await table.clear();
      }

      await db.settings.bulkDelete(['fish_procurement_cycles', 'minimal_fish_seeded']).catch(() => {});

      onProgress?.('Menjaga konsistensi stok awal Inventory Management...');
      const now = new Date().toISOString();
      const baselineMovements: StockMovement[] = [];

      for (const p of preservedProductsList) {
        if (p.productType === 'BUNDLE') continue;
        const stockVal = Number(p.stock || 0);
        if (stockVal === 0) continue;

        const isPositive = stockVal > 0;
        const absQty = Math.abs(stockVal);
        const hppSnapshot = costMap.get(p.productId) ?? p.hpp ?? 0;

        baselineMovements.push({
          stockMovementId: uuidv4(),
          productId: p.productId,
          referenceId: 'reset_opening_balance',
          movementType: isPositive ? 'OPENING_BALANCE' : 'ADJUSTMENT_OUT',
          qty: absQty,
          unit: p.baseUnit || 'PCS',
          baseQty: absQty,
          segmentId: p.productType === 'FISH' ? 'IKAN' : p.productType === 'FRUIT' ? 'BUAH' : 'WARUNG',
          clientTimestamp: now,
          serverTimestamp: null,
          deviceId,
          userId: actor.userId,
          reason: 'Stok Awal (Dipertahankan saat Reset Sistem)',
          costSnapshot: hppSnapshot,
          createdAt: now,
          quantity: stockVal,
          type: isPositive ? 'IN' : 'OUT',
          referenceType: 'STOCK_ADJUSTMENT',
          timestamp: now,
        });
      }

      if (baselineMovements.length > 0) {
        await db.stockMovements.bulkPut(baselineMovements);

        for (let i = 0; i < baselineMovements.length; i += BATCH_LIMIT) {
          const chunk = baselineMovements.slice(i, i + BATCH_LIMIT);
          const batch = writeBatch(firestoreDb);
          for (const mv of chunk) {
            const cleanMv = JSON.parse(JSON.stringify(mv));
            batch.set(doc(firestoreDb, 'stockMovements', mv.stockMovementId), cleanMv);
          }
          await batch.commit();
        }
      }

      PerformanceTracker.clearMetrics();
      if (typeof window !== 'undefined') {
        localStorage.removeItem('last_auto_backup');
        localStorage.removeItem('riama_prep_orders_seeded_v1');
      }

      await AuditEngine.log({
        userId: actor.userId,
        role: actor.role,
        deviceId,
        action: 'RESET_ALL_EXCEPT_INVENTORY_AND_PAYROLL',
        module: 'SYSTEM',
        after: {
          localDeleted,
          cloudDeleted,
          preservedProducts: preservedProductsList.length,
          preservedPayrolls: preservedPayrollsCount,
          rebaselinedStockMovements: baselineMovements.length,
          cloudErrorsCount: cloudErrors.length,
        },
      });

      return {
        success: true,
        count: localDeleted + cloudDeleted,
        localDeleted,
        cloudDeleted,
        preservedProducts: preservedProductsList.length,
        preservedPayrolls: preservedPayrollsCount,
        rebaselinedStockMovements: baselineMovements.length,
        cloudErrors: cloudErrors.length > 0 ? cloudErrors : undefined,
        message: `Reset selesai! ${localDeleted} data lokal & ${cloudDeleted} dokumen Cloud dihapus. ${preservedProductsList.length} Produk Inventory & ${preservedPayrollsCount} data Penggajian Karyawan tetap aman.${cloudErrors.length > 0 ? ` (${cloudErrors.length} koleksi/dokumen gagal dibersihkan di cloud)` : ''}`,
      };
    } finally {
      SyncEngine.start();
    }
  }
}
