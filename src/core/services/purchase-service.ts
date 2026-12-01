import { v4 as uuidv4 } from 'uuid';
import { db } from '../database';
import type { Purchase, PurchaseItem, StockMovement, FinanceEvent, MoneyStorageId } from '../types';
import { CostingEngine } from '../costing-engine';
import { AuditEngine } from '../audit-engine';
import { StockService } from './stock-service';
import { ProductService } from './product-service';
import { cloudSetDoc } from '../firestore-realtime';

export class PurchaseService {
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
    const purchaseId = uuidv4();
    const timestamp = new Date().toISOString();
    
    const additionalCost = Math.max(0, params.additionalCost || 0);
    const allocation = params.additionalCostAllocation || 'CAPITALIZE_INTO_WAC';

    // 1. Calculate items subtotal (discount is row-level discount, matching Purchases UI & ReceiptScannerModal)
    let itemsSubtotal = 0;
    for (const item of params.items) {
      const qty = Math.max(0, Number(item.quantity) || 0);
      const unitPrice = Math.max(0, Number(item.purchasePrice) || 0);
      const rowDiscount = Math.max(0, Number(item.discount) || 0);
      itemsSubtotal += Math.max(0, (unitPrice * qty) - rowDiscount);
    }

    const totalInvoice = itemsSubtotal + additionalCost;
    const purchaseItems: PurchaseItem[] = [];
    const additionalCostMappings: { productId: string; productName: string; allocatedCost: number }[] = [];

    for (const item of params.items) {
      const qty = Math.max(0, Number(item.quantity) || 0);
      const unitPrice = Math.max(0, Number(item.purchasePrice) || 0);
      const rowDiscount = Math.max(0, Number(item.discount) || 0);
      const itemSubtotal = Math.max(0, (unitPrice * qty) - rowDiscount);

      // Allocate additional cost if Owner chose to capitalize into WAC
      let itemAdditionalCostShare = 0;
      if (additionalCost > 0 && allocation === 'CAPITALIZE_INTO_WAC') {
        itemAdditionalCostShare = itemsSubtotal > 0
          ? Math.round((itemSubtotal / itemsSubtotal) * additionalCost)
          : Math.round(additionalCost / params.items.length);
      }

      const effectiveTotalItemCost = itemSubtotal + itemAdditionalCostShare;

      purchaseItems.push({
        ...item,
        effectiveCost: qty > 0 ? Math.round(effectiveTotalItemCost / qty) : unitPrice,
        total: effectiveTotalItemCost
      });

      const product = await db.products.get(item.productId);
      if (!product) continue;

      additionalCostMappings.push({
        productId: item.productId,
        productName: product.name,
        allocatedCost: itemAdditionalCostShare
      });

      // Convert quantity, purchase price, and discount into base-unit equivalents
      const { baseQty: convertedBaseQty } = ProductService.convertToBaseUnit(product, qty, item.unit);
      const baseQty = convertedBaseQty > 0 ? convertedBaseQty : qty;
      const purchasePricePerBase = baseQty > 0 ? (unitPrice * qty) / baseQty : unitPrice;
      const discountPerBase = baseQty > 0 ? rowDiscount / baseQty : 0;

      // 1. Calculate New WAC with base-unit effective purchase cost
      const newWac = await CostingEngine.calculateNewWac({
        productId: item.productId,
        purchaseQty: baseQty,
        purchasePrice: purchasePricePerBase,
        discountPerUnit: discountPerBase,
        additionalCostTotal: itemAdditionalCostShare
      });
      await CostingEngine.updateHpp(item.productId, newWac);

      // 2. Record Stock Movement via StockService (derives stock)
      await StockService.recordMovement({
        productId: item.productId,
        movementType: 'PURCHASE_IN',
        qty,
        unit: item.unit,
        baseQty,
        referenceId: purchaseId,
        segmentId: product.productType === 'FISH' ? 'IKAN' : product.productType === 'FRUIT' ? 'BUAH' : 'WARUNG',
        reason: `Penerimaan Pembelian Faktur #${params.invoiceNumber || purchaseId} (Diskon: Rp ${rowDiscount.toLocaleString()}${itemAdditionalCostShare > 0 ? `, Biaya Tambahan WAC: Rp ${itemAdditionalCostShare.toLocaleString()}` : ''})`,
        costSnapshot: baseQty > 0 ? Math.round(effectiveTotalItemCost / baseQty) : Math.round(purchasePricePerBase),
        userId: params.userId || 'SYSTEM',
        deviceId: params.deviceId || 'LOCAL',
        timestamp
      });
    }

    const purchase: Purchase = {
      purchaseId,
      supplierId: params.supplierId,
      invoiceNumber: params.invoiceNumber,
      status: params.paymentStatus === 'PAID' ? 'PAID' : (params.paymentStatus === 'SPAYLATER' ? 'PAYABLE' : 'CONFIRMED'),
      items: purchaseItems,
      total: totalInvoice,
      timestamp,
      createdAt: timestamp
    };

    await cloudSetDoc('purchases', purchaseId, purchase);

    // If SPAYLATER, create the bill and installments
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

    // purchases synced above via cloudSetDoc

    // 3. Handle additional cost audit and operational expense if chosen
    if (additionalCost > 0) {
      if (allocation === 'OPERATIONAL_EXPENSE') {
        // Only record immediate cash outflow if purchase is PAID
        if (params.paymentStatus === 'PAID' && params.moneyStorageId) {
          const expenseEvent: FinanceEvent = {
            financeEventId: uuidv4(),
            amount: additionalCost,
            storageId: params.moneyStorageId,
            direction: 'OUT',
            referenceId: purchaseId,
            referenceType: 'EXPENSE',
            description: `Biaya Tambahan / Ongkir Faktur #${params.invoiceNumber} (${params.additionalCostNotes || 'Beban Opex'})`,
            userId: params.userId,
            deviceId: params.deviceId,
            timestamp
          };
          await cloudSetDoc('financeEvents', expenseEvent.financeEventId, expenseEvent);
        }

        await AuditEngine.log({
          userId: params.userId,
          role: 'OWNER',
          deviceId: params.deviceId,
          action: 'PURCHASE_ADDITIONAL_COST_EXPENSED',
          module: 'COSTING',
          referenceId: purchaseId,
          after: {
            invoiceNumber: params.invoiceNumber,
            additionalCost,
            paymentStatus: params.paymentStatus,
            treatment: 'OPERATIONAL_EXPENSE',
            notes: params.additionalCostNotes || 'Beban operasional logistik/pengiriman pembelian'
          }
        });
      } else {
        await AuditEngine.log({
          userId: params.userId,
          role: 'OWNER',
          deviceId: params.deviceId,
          action: 'PURCHASE_ADDITIONAL_COST_CAPITALIZED',
          module: 'COSTING',
          referenceId: purchaseId,
          after: {
            invoiceNumber: params.invoiceNumber,
            additionalCost,
            paymentStatus: params.paymentStatus,
            treatment: 'CAPITALIZE_INTO_WAC',
            notes: params.additionalCostNotes || 'Kapitalisasi biaya tambahan ke WAC produk',
            mapping: additionalCostMappings
          }
        });
      }
    }

    // 4. Handle Finance (Outflow if PAID)
    if (params.paymentStatus === 'PAID' && params.moneyStorageId) {
      const goodsAmount = allocation === 'OPERATIONAL_EXPENSE' ? itemsSubtotal : totalInvoice;

      const financeEvent: FinanceEvent = {
        financeEventId: uuidv4(),
        amount: goodsAmount,
        storageId: params.moneyStorageId,
        direction: 'OUT',
        referenceId: purchaseId,
        referenceType: 'PURCHASE',
        description: `Pembayaran Pembelian Faktur #${params.invoiceNumber}`,
        userId: params.userId,
        deviceId: params.deviceId,
        timestamp
      };
      await cloudSetDoc('financeEvents', financeEvent.financeEventId, financeEvent);
    }

    // 5. Audit
    await AuditEngine.log({
      userId: params.userId,
      role: 'OWNER',
      deviceId: params.deviceId,
      action: 'CREATE_PURCHASE',
      module: 'PURCHASES',
      referenceId: purchaseId,
      after: purchase
    });

    return purchaseId;
  }

  static async payPurchasePayable(params: {
    purchaseId: string;
    moneyStorageId: MoneyStorageId;
    userId: string;
    deviceId: string;
  }): Promise<void> {
    const purchase = await db.purchases.get(params.purchaseId);
    if (!purchase) throw new Error('Data pembelian tidak ditemukan.');
    if (purchase.status === 'PAID') throw new Error('Faktur pembelian ini sudah lunas.');

    const timestamp = new Date().toISOString();
    const financeEvent: FinanceEvent = {
      financeEventId: uuidv4(),
      amount: purchase.total,
      storageId: params.moneyStorageId,
      direction: 'OUT',
      referenceId: purchase.purchaseId,
      referenceType: 'PURCHASE',
      description: `Pelunasan Hutang Supplier Faktur #${purchase.invoiceNumber}`,
      userId: params.userId,
      deviceId: params.deviceId,
      timestamp
    };

    const updatedPurchase: Purchase = {
      ...purchase,
      status: 'PAID'
    };

    await cloudSetDoc('purchases', params.purchaseId, updatedPurchase);
    await cloudSetDoc('financeEvents', financeEvent.financeEventId, financeEvent);

    await AuditEngine.log({
      userId: params.userId,
      role: 'OWNER',
      deviceId: params.deviceId,
      action: 'PAY_SUPPLIER_PAYABLE',
      module: 'PURCHASES',
      referenceId: params.purchaseId,
      before: { status: purchase.status },
      after: { status: 'PAID', amount: purchase.total, storageId: params.moneyStorageId }
    });
  }
}
