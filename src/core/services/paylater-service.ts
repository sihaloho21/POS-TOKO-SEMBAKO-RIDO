import { v4 as uuidv4 } from 'uuid';
import { db } from '../database';
import type { PayLaterBill, PayLaterInstallment, MoneyStorageId } from '../types';
import { FinanceService } from './finance-service';
import { AuditEngine } from '../audit-engine';
import { addMonths, setDate } from 'date-fns';
import { cloudSetDoc, cloudUpdateDoc } from '../firestore-realtime';
import { assertSessionRole } from '../utils/security-guard';

export class PayLaterService {
  /**
   * Generates a ShopeePayLater bill and its scheduled installments.
   * Due date is automatically set to the 25th of the following month(s).
   */
  static async createPayLaterBill(params: {
    purchaseId: string;
    supplierId: string;
    totalAmount: number;
    tenor: 1 | 3;
    createdAt: string;
  }): Promise<string> {
    if (!Number.isFinite(params.totalAmount) || params.totalAmount <= 0) {
      throw new Error('Total tagihan SPayLater harus lebih dari Rp 0.');
    }
    if (params.tenor !== 1 && params.tenor !== 3) {
      throw new Error('Tenor SPayLater hanya mendukung 1 atau 3 bulan.');
    }

    const billId = uuidv4();
    const bill: PayLaterBill = {
      billId,
      purchaseId: params.purchaseId,
      supplierId: params.supplierId,
      totalAmount: params.totalAmount,
      tenor: params.tenor,
      status: 'ACTIVE',
      createdAt: params.createdAt
    };

    const installments: PayLaterInstallment[] = [];
    const installmentAmount = Math.round(params.totalAmount / params.tenor);
    const purchaseDate = new Date(params.createdAt);

    for (let i = 1; i <= params.tenor; i++) {
      const dueDate = setDate(addMonths(purchaseDate, i), 25);

      installments.push({
        installmentId: uuidv4(),
        billId,
        amount:
          i === params.tenor
            ? params.totalAmount - installmentAmount * (params.tenor - 1)
            : installmentAmount,
        dueDate: dueDate.toISOString(),
        status: 'PENDING'
      });
    }

    await cloudSetDoc('payLaterBills', billId, bill);
    for (const inst of installments) {
      await cloudSetDoc('payLaterInstallments', inst.installmentId, inst);
    }

    return billId;
  }

  /**
   * Records payment for a specific installment, deducts from chosen cash storage after checking balance,
   * and marks the linked Purchase as PAID once all installments settle.
   */
  static async payInstallment(params: {
    installmentId: string;
    moneyStorageId: MoneyStorageId;
    userId: string;
    role: string;
    deviceId: string;
  }): Promise<void> {
    const actor = await assertSessionRole(
      ['OWNER', 'MANAGER'],
      params.userId,
      'Akses ditolak: Hanya Owner atau Manager yang berwenang membayar cicilan PayLater.'
    );
    FinanceService.assertValidStorage(params.moneyStorageId);

    const inst = await db.payLaterInstallments.get(params.installmentId);
    if (!inst) throw new Error('Data cicilan tidak ditemukan.');
    if (inst.status === 'PAID') throw new Error('Cicilan ini sudah dibayar sebelumnya.');

    const bill = await db.payLaterBills.get(inst.billId);
    if (!bill) throw new Error('Tagihan induk SPayLater tidak ditemukan.');
    if (bill.status === 'CANCELLED') throw new Error('Tagihan SPayLater ini telah dibatalkan.');

    if (inst.amount > 0) {
      const balances = await FinanceService.getLedgerBalances();
      const available = balances[params.moneyStorageId] || 0;
      if (available < inst.amount) {
        throw new Error(
          `Saldo ${params.moneyStorageId.replace('_', ' ')} (Rp ${available.toLocaleString('id-ID')}) tidak mencukupi untuk membayar cicilan Rp ${inst.amount.toLocaleString('id-ID')}.`
        );
      }
    }

    const now = new Date().toISOString();
    let financeEventId: string | undefined;

    if (inst.amount > 0) {
      const financeEvent = await FinanceService.recordLedgerEntry({
        amount: inst.amount,
        storageId: params.moneyStorageId,
        direction: 'OUT',
        referenceId: params.installmentId,
        referenceType: 'PURCHASE',
        description: `Bayar Cicilan SPayLater Faktur Purchase #${bill.purchaseId.slice(0, 8)}`,
        userId: actor.userId,
        role: actor.role,
        deviceId: params.deviceId,
        timestamp: now
      });
      financeEventId = financeEvent.financeEventId;
    }

    const updatedInstallment: PayLaterInstallment = {
      ...inst,
      status: 'PAID',
      paidAt: now,
      moneyStorageId: params.moneyStorageId,
      financeEventId
    };

    await cloudSetDoc('payLaterInstallments', params.installmentId, updatedInstallment);

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId,
      action: 'PAYLATER_INSTALLMENT_PAID',
      module: 'FINANCE',
      referenceId: params.installmentId,
      after: { installment: updatedInstallment, storage: params.moneyStorageId }
    });

    const allInsts = await db.payLaterInstallments.where('billId').equals(inst.billId).toArray();
    const allPaid = allInsts.every(it =>
      it.installmentId === params.installmentId ? true : it.status === 'PAID'
    );

    if (allPaid) {
      await cloudUpdateDoc('payLaterBills', inst.billId, { status: 'PAID' });
      const linkedPurchase = await db.purchases.get(bill.purchaseId);
      if (linkedPurchase && linkedPurchase.status !== 'PAID' && linkedPurchase.status !== 'CANCELLED') {
        await cloudUpdateDoc('purchases', bill.purchaseId, { status: 'PAID' });
      }
    }
  }
}

