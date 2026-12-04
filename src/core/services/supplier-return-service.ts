import { v4 as uuidv4 } from 'uuid';
import { db } from '../database';
import type { MoneyStorageId, Product, SupplierReturn, SupplierReturnItem } from '../types';
import { AuditEngine } from '../audit-engine';
import { StockService } from './stock-service';
import { FinanceService } from './finance-service';
import { cloudSetDoc, cloudUpdateDoc } from '../firestore-realtime';
import { assertSessionRole } from '../utils/security-guard';

export class SupplierReturnService {
  static async processReturn(params: {
    supplierId: string;
    purchaseId?: string;
    items: { productId: string; quantity: number; unit: string; price: number }[];
    moneyStorageId: MoneyStorageId;
    userId: string;
    deviceId: string;
    reason: string;
  }): Promise<string> {
    const actor = await assertSessionRole(
      ['OWNER', 'MANAGER'],
      params.userId,
      'Akses ditolak: Hanya Owner atau Manager yang berwenang memproses retur supplier.'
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
      if (unitUsed.toUpperCase() !== product.baseUnit.toUpperCase()) {
        const conversion = product.conversionRules?.find(
          r => r.toUnit.toUpperCase() === unitUsed.toUpperCase()
        );
        if (conversion && conversion.factor > 0) {
          baseQty = item.quantity * conversion.factor;
        }
      }

      const availableStock = await StockService.getDerivedStock(item.productId);
      if (availableStock < baseQty) {
        throw new Error(
          `Stok "${product.name}" tidak mencukupi untuk retur (Tersedia: ${availableStock} ${product.baseUnit}, Diminta: ${baseQty} ${product.baseUnit}).`
        );
      }

      if (linkedPurchase) {
        const matchingPurchaseItems = linkedPurchase.items.filter(pi => pi.productId === item.productId);
        if (matchingPurchaseItems.length === 0) {
          throw new Error(`Produk "${product.name}" tidak ada dalam faktur #${linkedPurchase.invoiceNumber}.`);
        }
        let maxPurchasedBase = 0;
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
        product
      });
    }

    const returnId = uuidv4();
    const timestamp = new Date().toISOString();

    for (const { returnItem, product } of validatedItems) {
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

      await StockService.recordMovement({
        productId: returnItem.productId,
        movementType: 'SUPPLIER_RETURN_OUT',
        qty: returnItem.quantity,
        unit: returnItem.unit,
        baseQty: returnItem.baseQty,
        referenceId: returnId,
        segmentId,
        reason: params.reason?.trim() || 'Retur Barang ke Supplier (SUPPLIER_RETURN_OUT)',
        costSnapshot: returnItem.price,
        userId: actor.userId,
        deviceId: params.deviceId,
        timestamp
      });
    }

    // Offset unpaid invoice / PayLater installments before issuing cash refund
    let payableReducedAmount = 0;
    let cashRefundAmount = totalRefundAmount;

    if (linkedPurchase && linkedPurchase.status !== 'PAID' && totalRefundAmount > 0) {
      const activeBill = await db.payLaterBills
        .where('purchaseId')
        .equals(linkedPurchase.purchaseId)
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

        const nextPurchaseTotal = Math.max(0, linkedPurchase.total - payableReducedAmount);
        await cloudUpdateDoc('purchases', linkedPurchase.purchaseId, {
          total: nextPurchaseTotal,
          status: nextPurchaseTotal <= 0 || remainingPendingAfter <= 0 ? 'PAID' : linkedPurchase.status
        });
      } else {
        payableReducedAmount = Math.min(totalRefundAmount, linkedPurchase.total);
        cashRefundAmount = Math.max(0, totalRefundAmount - payableReducedAmount);
        const nextTotal = Math.max(0, linkedPurchase.total - payableReducedAmount);
        await cloudUpdateDoc('purchases', linkedPurchase.purchaseId, {
          total: nextTotal,
          status: nextTotal <= 0 ? 'CANCELLED' : linkedPurchase.status
        });
      }
    }

    let financeEventId: string | undefined;
    if (cashRefundAmount > 0) {
      const financeEvent = await FinanceService.recordLedgerEntry({
        amount: cashRefundAmount,
        storageId: params.moneyStorageId,
        direction: 'IN',
        referenceId: returnId,
        referenceType: 'PURCHASE',
        description: `Refund Retur Supplier ${supplier.name}${linkedPurchase ? ` (#${linkedPurchase.invoiceNumber})` : ''} (${params.reason || 'Retur Barang'})`,
        userId: actor.userId,
        role: actor.role,
        deviceId: params.deviceId,
        timestamp
      });
      financeEventId = financeEvent.financeEventId;
    }

    const supplierReturn: SupplierReturn = {
      returnId,
      supplierId: params.supplierId,
      purchaseId: linkedPurchase?.purchaseId || '',
      invoiceNumber: linkedPurchase?.invoiceNumber,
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
      createdAt: timestamp
    };

    await cloudSetDoc('supplierReturns', returnId, supplierReturn);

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

