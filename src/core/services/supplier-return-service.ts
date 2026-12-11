import { v4 as uuidv4 } from 'uuid';
import { db } from '../database';
import type { MoneyStorageId, Product, StockMovement, SupplierReturn, SupplierReturnItem, FinanceEvent } from '../types';
import { AuditEngine } from '../audit-engine';
import { StockService, getMovementDelta } from './stock-service';
import { FinanceService } from './finance-service';
import { cloudSetDoc, cloudUpdateDoc } from '../firestore-realtime';
import { assertSessionRole } from '../utils/security-guard';

interface PendingReturnMovementAudit {
  stockMovementId: string;
  userId: string;
  deviceId: string;
  productId: string;
  productName: string;
  qty: number;
  unit: string;
  baseQty: number;
  delta: number;
  newDerivedStock: number;
  reason: string;
}

export class SupplierReturnService {
  /**
   * Cari retur supplier yang sudah ada berdasarkan idempotencyKey (Batch 7).
   * SupplierReturn tidak punya index idempotencyKey — scan filter lokal,
   * lalu antrean sync (menutupi retry sebelum sync terkirim).
   */
  private static async findReturnByIdempotencyKey(idempotencyKey: string): Promise<SupplierReturn | undefined> {
    const existing = await db.supplierReturns
      .filter((sr) => (sr as SupplierReturn & { idempotencyKey?: string }).idempotencyKey === idempotencyKey)
      .first();
    if (existing) return existing;
    const queued = await db.syncQueue
      .where('entityType')
      .equals('supplierReturns')
      .filter((q) => q.status !== 'SYNCED' && q.payload?.idempotencyKey === idempotencyKey)
      .first();
    return queued?.payload as SupplierReturn | undefined;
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
   * Tulis satu movement SUPPLIER_RETURN_OUT di dalam transaksi pemanggil
   * (cermin TransactionEngine.writeStockMovementInTx): stok dicek ulang
   * dari ledger lokal, lalu movement + update stok produk ditulis tanpa
   * transaksi/audit sendiri. Audit ditunda ke pemanggil (setelah commit).
   */
  private static async writeReturnMovementInTx(params: {
    product: Product;
    returnItem: SupplierReturnItem;
    returnId: string;
    segmentId: string;
    reason: string;
    userId: string;
    deviceId: string;
    timestamp: string;
    idempotencyKey: string;
    pendingAudits: PendingReturnMovementAudit[];
  }): Promise<number> {
    const derivedBefore = await this.computeDexieDerivedStock(params.product.productId, params.product);
    if (derivedBefore - params.returnItem.baseQty < -0.0001) {
      throw new Error(
        `Stok "${params.product.name}" tidak mencukupi untuk retur (Tersedia: ${derivedBefore} ${params.product.baseUnit}, Diminta: ${params.returnItem.baseQty} ${params.product.baseUnit}).`
      );
    }

    const movementDelta = getMovementDelta({
      movementType: 'SUPPLIER_RETURN_OUT',
      baseQty: params.returnItem.baseQty
    });
    const stockMovementId = uuidv4();
    const movement: StockMovement = {
      stockMovementId,
      productId: params.product.productId,
      referenceId: params.returnId,
      transactionId: params.returnId,
      movementType: 'SUPPLIER_RETURN_OUT',
      qty: Math.abs(params.returnItem.quantity),
      unit: params.returnItem.unit,
      baseQty: params.returnItem.baseQty,
      segmentId: params.segmentId,
      clientTimestamp: params.timestamp,
      serverTimestamp: null,
      deviceId: params.deviceId,
      userId: params.userId,
      reason: params.reason,
      costSnapshot: params.returnItem.price,
      createdAt: params.timestamp,
      idempotencyKey: params.idempotencyKey,
      quantity: movementDelta,
      type: 'OUT',
      referenceType: 'STOCK_ADJUSTMENT',
      timestamp: params.timestamp
    };

    await cloudSetDoc('stockMovements', stockMovementId, movement, { idempotencyKey: params.idempotencyKey });
    const derivedStock = await this.computeDexieDerivedStock(params.product.productId, params.product);
    await cloudUpdateDoc('products', params.product.productId, {
      stock: derivedStock,
      updatedAt: params.timestamp
    });

    params.pendingAudits.push({
      stockMovementId,
      userId: params.userId,
      deviceId: params.deviceId,
      productId: params.product.productId,
      productName: params.product.name,
      qty: Math.abs(params.returnItem.quantity),
      unit: params.returnItem.unit,
      baseQty: params.returnItem.baseQty,
      delta: movementDelta,
      newDerivedStock: derivedStock,
      reason: params.reason
    });

    return derivedStock;
  }

  static async processReturn(params: {
    supplierId: string;
    purchaseId?: string;
    items: { productId: string; quantity: number; unit: string; price: number }[];
    moneyStorageId: MoneyStorageId;
    userId: string;
    deviceId: string;
    reason: string;
    /** Kunci idempotensi retur (Batch 7). Retry dengan key yang sama mengembalikan returnId yang sudah ada. */
    idempotencyKey?: string;
  }): Promise<string> {
    const actor = await assertSessionRole(
      ['OWNER'],
      params.userId,
      'Akses ditolak: Hanya Owner yang berwenang memproses retur supplier.'
    );
    FinanceService.assertValidStorage(params.moneyStorageId);

    if (!params.supplierId?.trim()) {
      throw new Error('Supplier wajib dipilih.');
    }
    const supplier = await db.suppliers.get(params.supplierId);
    if (!supplier) {
      throw new Error('Data supplier tidak ditemukan.');
    }
    if (!Array.isArray(params.items) || params.items.length === 0) {
      throw new Error('Daftar barang retur tidak boleh kosong.');
    }

    const linkedPurchase = params.purchaseId
      ? await db.purchases.get(params.purchaseId)
      : undefined;

    if (params.purchaseId) {
      if (!linkedPurchase) {
        throw new Error('Faktur pembelian referensi tidak ditemukan.');
      }
      if (linkedPurchase.supplierId !== params.supplierId) {
        throw new Error('Faktur pembelian tidak sesuai dengan supplier yang dipilih.');
      }
      if (linkedPurchase.status === 'CANCELLED') {
        throw new Error('Faktur pembelian yang dibatalkan tidak dapat diretur.');
      }
    }

    // Track prior returns against the linked purchase to prevent over-returning
    const priorReturnedBaseQty = new Map<string, number>();
    if (linkedPurchase) {
      const priorReturns = await db.supplierReturns
        .where('purchaseId')
        .equals(linkedPurchase.purchaseId)
        .toArray();
      for (const pr of priorReturns) {
        for (const it of pr.items || []) {
          priorReturnedBaseQty.set(
            it.productId,
            (priorReturnedBaseQty.get(it.productId) || 0) + (it.baseQty || it.quantity || 0)
          );
        }
      }
    }

    const validatedItems: Array<{
      returnItem: SupplierReturnItem;
      product: Product;
      /** Total kuantitas faktur (satuan dasar) — dipakai cek ulang di dalam transaksi. */
      maxPurchasedBase?: number;
    }> = [];
    let totalRefundAmount = 0;

    for (const item of params.items) {
      const product = await db.products.get(item.productId);
      if (!product) {
        throw new Error(`Produk dengan ID ${item.productId} tidak ditemukan di master produk.`);
      }
      if (!Number.isFinite(item.quantity) || item.quantity <= 0) {
        throw new Error(`Jumlah retur untuk "${product.name}" harus lebih dari 0.`);
      }
      if (!Number.isFinite(item.price) || item.price < 0) {
        throw new Error(`Harga refund untuk "${product.name}" tidak valid.`);
      }

      const unitUsed = (item.unit || product.baseUnit).trim();
      let baseQty = item.quantity;
      let unitFactor = 1;
      if (unitUsed.toUpperCase() !== product.baseUnit.toUpperCase()) {
        const conversion = product.conversionRules?.find(
          r => r.toUnit.toUpperCase() === unitUsed.toUpperCase()
        );
        if (conversion && conversion.factor > 0) {
          unitFactor = conversion.factor;
          baseQty = item.quantity * conversion.factor;
        }
      }
      // Harga refund per satuan dasar — dipakai untuk cap harga (Batch 7).
      const pricePerBase = item.price / unitFactor;

      const availableStock = await StockService.getDerivedStock(item.productId);
      if (availableStock < baseQty) {
        throw new Error(
          `Stok "${product.name}" tidak mencukupi untuk retur (Tersedia: ${availableStock} ${product.baseUnit}, Diminta: ${baseQty} ${product.baseUnit}).`
        );
      }

      let maxPurchasedBase: number | undefined;
      if (linkedPurchase) {
        const matchingPurchaseItems = linkedPurchase.items.filter(pi => pi.productId === item.productId);
        if (matchingPurchaseItems.length === 0) {
          throw new Error(`Produk "${product.name}" tidak ada dalam faktur #${linkedPurchase.invoiceNumber}.`);
        }
        maxPurchasedBase = 0;
        for (const pi of matchingPurchaseItems) {
          let piBase = pi.quantity;
          if (pi.unit && pi.unit.toUpperCase() !== product.baseUnit.toUpperCase()) {
            const conv = product.conversionRules?.find(
              r => r.toUnit.toUpperCase() === pi.unit.toUpperCase()
            );
            if (conv && conv.factor > 0) piBase = pi.quantity * conv.factor;
          }
          maxPurchasedBase += piBase;
        }
        const alreadyReturned = priorReturnedBaseQty.get(item.productId) || 0;
        if (alreadyReturned + baseQty > maxPurchasedBase + 0.0001) {
          throw new Error(
            `Total retur "${product.name}" melebihi kuantitas pada faktur #${linkedPurchase.invoiceNumber} (Sisa dapat diretur: ${Math.max(0, maxPurchasedBase - alreadyReturned)} ${product.baseUnit}).`
          );
        }

        // Cap harga refund (Batch 7): harga refund per satuan dasar tidak
        // boleh melebihi harga beli (harga - diskon) per satuan dasar pada
        // faktur yang diretur — mencegah refund fiktif di atas harga beli.
        let capPerBase: number | undefined;
        for (const pi of matchingPurchaseItems) {
          const effective = (pi.purchasePrice || 0) - (pi.discount || 0);
          let piFactor = 1;
          if (pi.unit && pi.unit.toUpperCase() !== product.baseUnit.toUpperCase()) {
            const conv = product.conversionRules?.find(
              r => r.toUnit.toUpperCase() === pi.unit.toUpperCase()
            );
            if (conv && conv.factor > 0) piFactor = conv.factor;
          }
          const perBase = effective / piFactor;
          capPerBase = capPerBase === undefined ? perBase : Math.max(capPerBase, perBase);
        }
        if (capPerBase === undefined || capPerBase <= 0) {
          throw new Error(`Tidak ada harga beli acuan untuk "${product.name}" pada faktur #${linkedPurchase.invoiceNumber}; retur ditolak.`);
        }
        if (pricePerBase > capPerBase + 0.01) {
          throw new Error(
            `Harga refund "${product.name}" (Rp ${Math.round(pricePerBase).toLocaleString('id-ID')} per ${product.baseUnit}) melebihi harga beli pada faktur #${linkedPurchase.invoiceNumber} (maks Rp ${Math.round(capPerBase).toLocaleString('id-ID')} per ${product.baseUnit}).`
          );
        }
      } else {
        // Retur Umum (tanpa faktur): satu-satunya acuan adalah HPP produk
        // saat ini. Tanpa HPP acuan, atau bila harga refund melebihi HPP,
        // retur ditolak (paling aman — mencegah refund fiktif tanpa dasar).
        const costDoc = await db.productCosts.get(item.productId);
        const currentHpp = costDoc?.hpp ?? product.hpp ?? 0;
        if (!Number.isFinite(currentHpp) || currentHpp <= 0) {
          throw new Error(`Retur tanpa faktur untuk "${product.name}" ditolak: tidak ada HPP acuan produk.`);
        }
        if (pricePerBase > currentHpp + 0.01) {
          throw new Error(
            `Harga refund "${product.name}" (Rp ${Math.round(pricePerBase).toLocaleString('id-ID')} per ${product.baseUnit}) melebihi HPP produk saat ini (Rp ${Math.round(currentHpp).toLocaleString('id-ID')}). Retur tanpa faktur ditolak.`
          );
        }
      }

      const subtotal = Math.round(item.quantity * item.price);
      totalRefundAmount += subtotal;

      validatedItems.push({
        returnItem: {
          productId: item.productId,
          nameSnapshot: product.name,
          quantity: item.quantity,
          baseQty,
          unit: unitUsed,
          price: item.price,
          subtotal
        },
        product,
        maxPurchasedBase
      });
    }

    // Idempotensi (Batch 7): retry / klik ganda dengan key yang sama
    // mengembalikan retur yang sudah ada tanpa memproses ulang.
    const idempotencyKey = params.idempotencyKey?.trim() || uuidv4();
    const existingReturn = await this.findReturnByIdempotencyKey(idempotencyKey);
    if (existingReturn) {
      return existingReturn.returnId;
    }

    const returnId = uuidv4();
    const timestamp = new Date().toISOString();
    const pendingMovementAudits: PendingReturnMovementAudit[] = [];

    // Atomik (Batch 7): movement stok, potong cicilan/tagihan, refund kas,
    // dan dokumen retur ditulis dalam SATU transaksi Dexie — gagal di
    // tengah = rollback penuh, tidak ada lagi retur setengah jalan
    // (mis. stok sudah keluar tapi dokumen retur belum tertulis).
    // recordMovement / recordLedgerEntry TIDAK dipakai di sini: keduanya
    // membuka transaksi sendiri + menulis audit log (tabel di luar scope
    // + crypto await) yang tidak boleh berjalan di dalam transaksi —
    // pola yang dipakai adalah tulis langsung via cloudSetDoc seperti
    // TransactionEngine.writeStockMovementInTx, audit ditunda pasca-commit.
    let racedDuplicate: SupplierReturn | undefined;
    let financeEventId: string | undefined;
    let payableReducedAmount = 0;
    let cashRefundAmount = totalRefundAmount;
    let supplierReturn: (SupplierReturn & { idempotencyKey: string }) | undefined;

    await db.transaction(
      'rw',
      [
        db.products,
        db.stockMovements,
        db.financeEvents,
        db.payLaterBills,
        db.payLaterInstallments,
        db.purchases,
        db.supplierReturns,
        db.syncQueue
      ],
      async () => {
        racedDuplicate = await this.findReturnByIdempotencyKey(idempotencyKey);
        if (racedDuplicate) return;

        // Baca ulang retur sebelumnya DI DALAM transaksi: retur lain yang
        // masuk bersamaan tidak boleh membuat total retur melewati faktur.
        if (linkedPurchase) {
          const freshPrior = await db.supplierReturns
            .where('purchaseId')
            .equals(linkedPurchase.purchaseId)
            .toArray();
          const freshReturned = new Map<string, number>();
          for (const pr of freshPrior) {
            for (const it of pr.items || []) {
              freshReturned.set(
                it.productId,
                (freshReturned.get(it.productId) || 0) + (it.baseQty || it.quantity || 0)
              );
            }
          }
          for (const v of validatedItems) {
            if (v.maxPurchasedBase === undefined) continue;
            const already = freshReturned.get(v.returnItem.productId) || 0;
            if (already + v.returnItem.baseQty > v.maxPurchasedBase + 0.0001) {
              throw new Error(
                `Total retur "${v.product.name}" melebihi kuantitas pada faktur #${linkedPurchase.invoiceNumber} (Sisa dapat diretur: ${Math.max(0, v.maxPurchasedBase - already)} ${v.product.baseUnit}).`
              );
            }
          }
        }

        for (let idx = 0; idx < validatedItems.length; idx++) {
          const { returnItem, product } = validatedItems[idx];
          const segmentId =
            product.productType === 'FISH'
              ? 'IKAN'
              : product.productType === 'FRUIT'
              ? 'BUAH'
              : params.moneyStorageId === 'IKAN'
              ? 'IKAN'
              : params.moneyStorageId === 'BUAH'
              ? 'BUAH'
              : 'WARUNG';

          await this.writeReturnMovementInTx({
            product,
            returnItem,
            returnId,
            segmentId,
            reason: params.reason?.trim() || 'Retur Barang ke Supplier (SUPPLIER_RETURN_OUT)',
            userId: actor.userId,
            deviceId: params.deviceId,
            timestamp,
            idempotencyKey: `supplier_return_${returnId}_${product.productId}_${idx}`,
            pendingAudits: pendingMovementAudits
          });
        }

        // Offset unpaid invoice / PayLater installments before issuing cash refund
        payableReducedAmount = 0;
        cashRefundAmount = totalRefundAmount;
        const freshPurchase = linkedPurchase
          ? await db.purchases.get(linkedPurchase.purchaseId)
          : undefined;

        if (freshPurchase && freshPurchase.status !== 'PAID' && totalRefundAmount > 0) {
          const activeBill = await db.payLaterBills
            .where('purchaseId')
            .equals(freshPurchase.purchaseId)
            .filter(b => b.status === 'ACTIVE')
            .first();

          if (activeBill) {
            const pendingInsts = (await db.payLaterInstallments
              .where('billId')
              .equals(activeBill.billId)
              .filter(i => i.status === 'PENDING')
              .toArray()).sort((a, b) => new Date(b.dueDate).getTime() - new Date(a.dueDate).getTime());

            const pendingTotal = pendingInsts.reduce((sum, i) => sum + i.amount, 0);
            payableReducedAmount = Math.min(totalRefundAmount, pendingTotal);
            cashRefundAmount = Math.max(0, totalRefundAmount - payableReducedAmount);

            let leftToReduce = payableReducedAmount;
            for (const inst of pendingInsts) {
              if (leftToReduce <= 0) break;
              const deduction = Math.min(leftToReduce, inst.amount);
              const nextAmt = Math.max(0, inst.amount - deduction);
              if (nextAmt === 0) {
                await cloudUpdateDoc('payLaterInstallments', inst.installmentId, {
                  amount: 0,
                  status: 'PAID',
                  paidAt: timestamp
                });
              } else {
                await cloudUpdateDoc('payLaterInstallments', inst.installmentId, {
                  amount: nextAmt
                });
              }
              leftToReduce -= deduction;
            }

            const nextBillTotal = Math.max(0, activeBill.totalAmount - payableReducedAmount);
            const remainingPendingAfter = pendingTotal - payableReducedAmount;
            await cloudUpdateDoc('payLaterBills', activeBill.billId, {
              totalAmount: nextBillTotal,
              status: remainingPendingAfter <= 0 ? 'PAID' : 'ACTIVE'
            });

            const nextPurchaseTotal = Math.max(0, freshPurchase.total - payableReducedAmount);
            await cloudUpdateDoc('purchases', freshPurchase.purchaseId, {
              total: nextPurchaseTotal,
              status: nextPurchaseTotal <= 0 || remainingPendingAfter <= 0 ? 'PAID' : freshPurchase.status
            });
          } else {
            payableReducedAmount = Math.min(totalRefundAmount, freshPurchase.total);
            cashRefundAmount = Math.max(0, totalRefundAmount - payableReducedAmount);
            const nextTotal = Math.max(0, freshPurchase.total - payableReducedAmount);
            await cloudUpdateDoc('purchases', freshPurchase.purchaseId, {
              total: nextTotal,
              status: nextTotal <= 0 ? 'CANCELLED' : freshPurchase.status
            });
          }
        }

        if (cashRefundAmount > 0) {
          const refundEventId = uuidv4();
          const refundKey = `supplier_return_refund_${returnId}`;
          const refundEvent: FinanceEvent = {
            financeEventId: refundEventId,
            amount: cashRefundAmount,
            storageId: params.moneyStorageId,
            direction: 'IN',
            referenceId: returnId,
            referenceType: 'PURCHASE',
            description: `Refund Retur Supplier ${supplier.name}${freshPurchase ? ` (#${freshPurchase.invoiceNumber})` : ''} (${params.reason || 'Retur Barang'})`,
            userId: actor.userId,
            deviceId: params.deviceId,
            timestamp,
            idempotencyKey: refundKey
          };
          await cloudSetDoc('financeEvents', refundEventId, refundEvent, { idempotencyKey: refundKey });
          financeEventId = refundEventId;
        }

        supplierReturn = {
          returnId,
          supplierId: params.supplierId,
          purchaseId: freshPurchase?.purchaseId || '',
          invoiceNumber: freshPurchase?.invoiceNumber,
          items: validatedItems.map(v => v.returnItem),
          totalRefundAmount,
          cashRefundAmount,
          payableReducedAmount,
          moneyStorageId: params.moneyStorageId,
          reason: params.reason?.trim() || 'Retur Barang ke Supplier',
          financeEventId,
          userId: actor.userId,
          deviceId: params.deviceId,
          timestamp,
          createdAt: timestamp,
          idempotencyKey
        };

        await cloudSetDoc('supplierReturns', returnId, supplierReturn, { idempotencyKey });
      }
    );

    if (racedDuplicate) {
      return racedDuplicate.returnId;
    }

    // Audit pasca-commit (AuditEngine membuka transaksi sendiri dan
    // memakai crypto.subtle — tidak boleh di dalam transaksi di atas).
    for (const a of pendingMovementAudits) {
      await AuditEngine.log({
        userId: a.userId,
        role: 'SYSTEM',
        deviceId: a.deviceId,
        action: 'STOCK_MOVEMENT_SUPPLIER_RETURN_OUT',
        module: 'INVENTORY',
        referenceId: a.stockMovementId,
        after: {
          productId: a.productId,
          productName: a.productName,
          movementType: 'SUPPLIER_RETURN_OUT',
          qty: a.qty,
          unit: a.unit,
          baseQty: a.baseQty,
          delta: a.delta,
          newDerivedStock: a.newDerivedStock,
          reason: a.reason
        }
      });
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId,
      action: 'SUPPLIER_RETURN',
      module: 'PURCHASING',
      referenceId: returnId,
      after: supplierReturn
    });

    return returnId;
  }
}

