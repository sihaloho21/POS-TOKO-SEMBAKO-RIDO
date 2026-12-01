import { db } from '../database';
import { StockService } from './stock-service';
import { ProductService } from './product-service';
import { BundleService } from './bundle-service';
import { AuditEngine } from '../audit-engine';
import { cloudSetDoc } from '../firestore-realtime';

export interface IntegrityReport {
  timestamp: string;
  status: 'OK' | 'ISSUES_FOUND';
  checks: {
    name: string;
    status: 'PASS' | 'FAIL';
    message: string;
  }[];
}

export class IntegrityService {
  static async runFullCheck(): Promise<IntegrityReport> {
    const checks: IntegrityReport['checks'] = [];
    const timestamp = new Date().toISOString();

    // 1. Stock Integrity Check
    try {
      const products = await db.products.toArray();
      let stockIssues = 0;
      for (const p of products) {
        const calculatedStock = await StockService.getDerivedStock(p.productId);
        
        // Allow for some minor deviation if initial stock wasn't from a movement (though in this system it should be)
        if (Math.abs(calculatedStock - p.stock) > 0.001) {
          stockIssues++;
        }
      }
      checks.push({
        name: 'Stock Consistency',
        status: stockIssues === 0 ? 'PASS' : 'FAIL',
        message: stockIssues === 0 
          ? 'Semua stok produk konsisten dengan histori mutasi.' 
          : `Ditemukan ${stockIssues} produk dengan ketidaksesuaian histori stok.`
      });
    } catch (err) {
      checks.push({ name: 'Stock Consistency', status: 'FAIL', message: 'Gagal memproses pengecekan stok.' });
    }

    // 2. Finance Integrity Check
    try {
      const financeEvents = await db.financeEvents.toArray();
      const storageTotals: Record<string, number> = {
        'WARUNG': 0,
        'IKAN': 0,
        'UANG_DIGITAL': 0
      };

      for (const event of financeEvents) {
        if (event.direction === 'IN') {
          storageTotals[event.storageId] += event.amount;
        } else {
          storageTotals[event.storageId] -= event.amount;
        }
      }

      // In this app, we don't store "currentBalance" in a separate table yet, 
      // it's always derived from events. So it's inherently consistent with itself,
      // but we check if any storage has negative balance which might be an operational issue.
      const negativeStorages = Object.entries(storageTotals).filter(([_, bal]) => bal < 0);
      
      checks.push({
        name: 'Finance Health',
        status: negativeStorages.length === 0 ? 'PASS' : 'FAIL',
        message: negativeStorages.length === 0
          ? 'Semua saldo penyimpanan uang valid.'
          : `Peringatan: Saldo negatif terdeteksi pada ${negativeStorages.map(s => s[0]).join(', ')}.`
      });
    } catch (err) {
      checks.push({ name: 'Finance Health', status: 'FAIL', message: 'Gagal memproses pengecekan finansial.' });
    }

    // 3. Orphaned Transactions Check
    try {
      const transactions = await db.transactions.toArray();
      const syncQueue = await db.syncQueue.toArray();
      const unsyncedTx = transactions.filter(tx => 
        tx.status === 'COMPLETED' && !syncQueue.find(q => q.entityId === tx.transactionId)
      );

      checks.push({
        name: 'Sync Integrity',
        status: unsyncedTx.length === 0 ? 'PASS' : 'FAIL',
        message: unsyncedTx.length === 0
          ? 'Semua transaksi terdaftar di antrian sinkronisasi.'
          : `${unsyncedTx.length} transaksi tidak ditemukan di antrian sinkronisasi (Data Loss Risk).`
      });
    } catch (err) {
      checks.push({ name: 'Sync Integrity', status: 'FAIL', message: 'Gagal memproses pengecekan sinkronisasi.' });
    }

    return {
      timestamp,
      status: checks.every(c => c.status === 'PASS') ? 'OK' : 'ISSUES_FOUND',
      checks
    };
  }

  static async reconcileDerivedBalances(): Promise<void> {
    const products = await db.products.toArray();
    for (const p of products) {
      const derived = await StockService.getDerivedStock(p.productId);
      if (Math.abs(derived - p.stock) > 0.001) {
        await db.products.update(p.productId, { stock: derived });
      }
    }
  }

  /**
   * Recalculates historical transaction item hppSnapshot values based on product conversion rules
   * and current WAC/HPP data so Finance P&L and Receipt Details reflect true unit costs.
   * Strictly restricted to OWNER role.
   */
  static async recalculateHistoricalTransactionHpp(params: {
    userId: string;
    role: string;
    deviceId: string;
  }): Promise<{ totalChecked: number; updatedTransactions: number; updatedItems: number }> {
    if (params.role !== 'OWNER') {
      throw new Error('Hanya Owner yang berhak melakukan rekalkulasi HPP transaksi historis.');
    }

    const [transactions, products, costs, bundles] = await Promise.all([
      db.transactions.toArray(),
      db.products.toArray(),
      db.productCosts.toArray(),
      db.bundles.toArray()
    ]);

    const productMap = new Map(products.map(p => [p.productId, p]));
    const costMap = new Map(costs.map(c => [c.productId, c.hpp]));
    const bundleMap = new Map(bundles.map(b => [b.bundleId, b]));

    let totalChecked = 0;
    let updatedTransactions = 0;
    let updatedItems = 0;

    for (const tx of transactions) {
      if (tx.status === 'VOIDED' || tx.status === 'CANCELLED') continue;
      if (!tx.items || tx.items.length === 0) continue;

      totalChecked++;
      let txChanged = false;
      const updatedTxItems = [];

      for (const item of tx.items) {
        const nextItem = { ...item };

        if (item.isBundle || bundleMap.has(item.productId)) {
          nextItem.isBundle = true;
          let targetBundleHpp = Number(item.hppSnapshot || 0);

          if (item.bundleComponentsSnapshot && item.bundleComponentsSnapshot.length > 0) {
            targetBundleHpp = Number(
              item.bundleComponentsSnapshot
                .reduce((sum, c) => sum + Number(c.subtotalHpp || 0), 0)
                .toFixed(2)
            );
          } else if (bundleMap.has(item.productId)) {
            const calc = await BundleService.calculateBundleWac(item.productId);
            targetBundleHpp = Number((calc.totalHpp * Number(item.quantity || 1)).toFixed(2));
          }

          if (Math.abs(Number(item.hppSnapshot || 0) - targetBundleHpp) > 0.01) {
            nextItem.hppSnapshot = targetBundleHpp;
            txChanged = true;
            updatedItems++;
          }
        } else {
          const prod = productMap.get(item.productId);
          if (prod) {
            const baseHpp = costMap.get(prod.productId) ?? prod.hpp ?? 0;
            const correctUnitHpp = ProductService.calculateUnitHpp(prod, item.unit, baseHpp);

            if (Number(item.hppSnapshot ?? -1) !== correctUnitHpp) {
              nextItem.hppSnapshot = correctUnitHpp;
              txChanged = true;
              updatedItems++;
            }
          }
        }

        updatedTxItems.push(nextItem);
      }

      if (txChanged) {
        const updatedTx = {
          ...tx,
          items: updatedTxItems
        };
        await db.transactions.put(updatedTx);
        await cloudSetDoc('transactions', tx.transactionId, updatedTx);
        updatedTransactions++;
      }
    }

    await AuditEngine.log({
      userId: params.userId,
      role: params.role,
      deviceId: params.deviceId,
      action: 'RECALCULATE_HISTORICAL_HPP',
      module: 'FINANCE',
      referenceId: `RECALC-${Date.now()}`,
      after: { totalChecked, updatedTransactions, updatedItems },
      reason: 'Rekalkulasi HPP Snapshot transaksi lama sesuai aturan konversi multi-satuan'
    });

    return { totalChecked, updatedTransactions, updatedItems };
  }
}
