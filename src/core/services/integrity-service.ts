import { db } from '../database';
import { StockService } from './stock-service';
import { ProductService } from './product-service';
import { BundleService } from './bundle-service';
import { AuditEngine } from '../audit-engine';
import { cloudSetDoc } from '../firestore-realtime';
import { assertOwnerSession } from '../utils/security-guard';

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
    } catch {
      checks.push({ name: 'Stock Consistency', status: 'FAIL', message: 'Gagal memproses pengecekan stok.' });
    }

    // 2. Finance Integrity Check (all 4 storages including BUAH)
    try {
      const financeEvents = await db.financeEvents.toArray();
      const storageTotals: Record<string, number> = {
        WARUNG: 0,
        IKAN: 0,
        BUAH: 0,
        UANG_DIGITAL: 0
      };

      for (const event of financeEvents) {
        if (event.isNonCash) continue;
        if (typeof storageTotals[event.storageId] !== 'number') {
          storageTotals[event.storageId] = 0;
        }
        if (event.direction === 'IN') {
          storageTotals[event.storageId] += event.amount;
        } else {
          storageTotals[event.storageId] -= event.amount;
        }
      }

      const negativeStorages = Object.entries(storageTotals).filter(([, bal]) => bal < 0);

      checks.push({
        name: 'Finance Health',
        status: negativeStorages.length === 0 ? 'PASS' : 'FAIL',
        message: negativeStorages.length === 0
          ? 'Semua saldo penyimpanan uang (WARUNG, IKAN, BUAH, UANG_DIGITAL) valid.'
          : `Peringatan: Saldo negatif terdeteksi pada ${negativeStorages.map(s => `${s[0]} (Rp ${s[1].toLocaleString()})`).join(', ')}.`
      });
    } catch {
      checks.push({ name: 'Finance Health', status: 'FAIL', message: 'Gagal memproses pengecekan finansial.' });
    }

    // 3. Sync Integrity Check (failed, conflict, or stalled sync queue items)
    try {
      const [failedOrConflictQueue, pendingConflicts] = await Promise.all([
        db.syncQueue.where('status').anyOf(['FAILED', 'CONFLICT']).toArray(),
        db.conflicts.where('status').equals('PENDING').count()
      ]);

      const issueCount = failedOrConflictQueue.length + pendingConflicts;

      checks.push({
        name: 'Sync Integrity',
        status: issueCount === 0 ? 'PASS' : 'FAIL',
        message: issueCount === 0
          ? 'Tidak ada antrian sinkronisasi gagal atau konflik data tertunda.'
          : `${failedOrConflictQueue.length} item antrian gagal/konflik & ${pendingConflicts} konflik bisnis menunggu resolusi.`
      });
    } catch {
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
        const beforeStock = Number(p.stock || 0);
        await db.products.update(p.productId, { stock: derived });
        // Batch 3 Grup B: penimpaan product.stock hasil rekonsiliasi wajib
        // tercatat di audit log (before/after), bukan diam-diam.
        try {
          await AuditEngine.log({
            userId: 'SYSTEM',
            role: 'SYSTEM',
            deviceId: 'device-1',
            action: 'RECONCILE_PRODUCT_STOCK',
            module: 'INVENTORY',
            referenceId: p.productId,
            before: { productId: p.productId, productName: p.name, cachedStock: beforeStock },
            after: { productId: p.productId, productName: p.name, derivedStock: derived },
            reason: 'Stok cache produk dikoreksi ke total turunan ledger mutasi stok (reconcileDerivedBalances).'
          });
        } catch {
          // Audit tidak boleh menggagalkan rekonsiliasi.
        }
      }
    }
  }

  /**
   * Repairs missing or invalid (<= 0) historical transaction item hppSnapshot values.
   * Batch 3 Grup B: jalur forceOverwrite DIHAPUS. hppSnapshot yang sudah beku
   * (non-nol) tidak pernah ditimpa — fungsi ini hanya memperbaiki snapshot
   * yang kosong/nol. Bila ada HPP historis yang diyakini salah, perbaiki
   * lewat koreksi manual per transaksi dengan audit log, bukan timpa massal.
   */
  static async recalculateHistoricalTransactionHpp(params: {
    userId: string;
    role?: string;
    deviceId: string;
  }): Promise<{ totalChecked: number; updatedTransactions: number; updatedItems: number }> {
    const actor = await assertOwnerSession(
      params.userId,
      'Hanya Owner terverifikasi yang berhak memperbaiki HPP transaksi historis.'
    );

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
    const beforeSample: any[] = [];

    for (const tx of transactions) {
      if (tx.status === 'VOIDED' || tx.status === 'CANCELLED') continue;
      if (!tx.items || tx.items.length === 0) continue;

      totalChecked++;
      let txChanged = false;
      const updatedTxItems = [];

      for (const item of tx.items) {
        const nextItem = { ...item };
        const hasFrozenSnapshot = typeof item.hppSnapshot === 'number' && Number.isFinite(item.hppSnapshot) && item.hppSnapshot > 0;

        // Snapshot beku tidak pernah ditimpa (jalur forceOverwrite sudah dihapus).
        if (hasFrozenSnapshot) {
          updatedTxItems.push(nextItem);
          continue;
        }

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
            beforeSample.push({ txId: tx.transactionId, productId: item.productId, prevHpp: item.hppSnapshot, nextHpp: targetBundleHpp });
            nextItem.hppSnapshot = targetBundleHpp;
            txChanged = true;
            updatedItems++;
          }
        } else {
          const prod = productMap.get(item.productId);
          if (prod) {
            const baseHpp = costMap.get(prod.productId) ?? prod.hpp ?? 0;
            // Batch 3 Grup A: calculateUnitHpp kini melempar error bila
            // satuan historis tidak punya rule konversi. Satu item seperti
            // itu tidak boleh menggagalkan perbaikan seluruh transaksi —
            // biarkan snapshot-nya apa adanya dan lanjut ke item berikut.
            let correctUnitHpp: number;
            try {
              correctUnitHpp = ProductService.calculateUnitHpp(prod, item.unit, baseHpp);
            } catch {
              updatedTxItems.push(nextItem);
              continue;
            }

            if (Number(item.hppSnapshot ?? -1) !== correctUnitHpp) {
              beforeSample.push({ txId: tx.transactionId, productId: item.productId, prevHpp: item.hppSnapshot, nextHpp: correctUnitHpp });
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
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId,
      action: 'RECALCULATE_HISTORICAL_HPP',
      module: 'FINANCE',
      referenceId: `RECALC-${Date.now()}`,
      before: { sampleChanges: beforeSample.slice(0, 20) },
      after: { totalChecked, updatedTransactions, updatedItems },
      reason: 'Perbaikan HPP Snapshot transaksi yang kosong/nol tanpa menimpa snapshot historis yang sudah valid (snapshot beku dipertahankan)'
    });

    return { totalChecked, updatedTransactions, updatedItems };
  }
}
