import { db } from '../database';
import { cloudUpdateDoc, cloudDeleteDoc, firestoreDb } from '../firestore-realtime';
import { AuditEngine } from '../audit-engine';
import type { Receivable, ReceivablePayment } from '../types';
import { assertOwnerSession } from '../utils/security-guard';
import { doc, getDoc } from 'firebase/firestore';

export class ReceivableService {
  /**
   * Updates the due date of a receivable.
   */
  static async updateDueDate(
    receivableId: string,
    newDueDate: string,
    reason: string,
    userId: string,
    deviceId: string,
    _role?: string
  ): Promise<void> {
    const actor = await assertOwnerSession(
      userId,
      'Akses ditolak: Hanya Owner yang diperbolehkan mengubah tanggal jatuh tempo piutang.'
    );

    const parsedDue = new Date(newDueDate);
    if (!newDueDate || Number.isNaN(parsedDue.getTime())) {
      throw new Error('Format tanggal jatuh tempo tidak valid.');
    }

    const receivable = await db.receivables.get(receivableId);
    if (!receivable) throw new Error('Piutang tidak ditemukan');
    if (receivable.status === 'PAID' || receivable.status === 'VOIDED') {
      throw new Error('Jatuh tempo tidak dapat diubah pada piutang yang sudah lunas atau dibatalkan.');
    }

    const timestamp = new Date().toISOString();
    const updates = {
      dueDate: newDueDate,
      updatedAt: timestamp
    };

    await cloudUpdateDoc('receivables', receivableId, updates);

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'UPDATE_RECEIVABLE_DUE_DATE',
      module: 'RECEIVABLES',
      referenceId: receivableId,
      before: { dueDate: receivable.dueDate },
      after: { dueDate: newDueDate, reason }
    });
  }

  /**
   * Deletes a receivable and all associated payments/finance events.
   * Restricted to verified Owner session.
   */
  static async deleteReceivable(
    receivableId: string,
    userId: string,
    deviceId: string,
    _role?: string
  ): Promise<void> {
    const actor = await assertOwnerSession(
      userId,
      'Hanya Owner yang diperbolehkan menghapus data piutang.'
    );

    let receivable = await db.receivables.get(receivableId);

    if (!receivable && typeof navigator !== 'undefined' && navigator.onLine) {
      try {
        const docSnap = await getDoc(doc(firestoreDb, 'receivables', receivableId));
        if (docSnap.exists()) {
          receivable = docSnap.data() as Receivable;
        }
      } catch (err) {
        console.error('Cloud fallback lookup failed:', err);
      }
    }

    const payments = await db.receivablePayments
      .where('receivableId')
      .equals(receivableId)
      .toArray();

    // Collect all finance event IDs tied to this receivable (payments + direct advance expense)
    const feIdsToDelete = new Set<string>();
    for (const p of payments) {
      if (p.financeEventId) feIdsToDelete.add(p.financeEventId);
      const legacyPaymentFes = await db.financeEvents
        .where('referenceId')
        .equals(p.paymentId)
        .toArray();
      legacyPaymentFes.forEach(fe => feIdsToDelete.add(fe.financeEventId));
    }

    const recRefFes = await db.financeEvents
      .where('referenceId')
      .equals(receivableId)
      .toArray();
    for (const fe of recRefFes) {
      if (fe.referenceType === 'RECEIVABLE_PAYMENT' || fe.referenceType === 'EXPENSE' || fe.referenceType === 'POTONG_GAJI') {
        feIdsToDelete.add(fe.financeEventId);
      }
    }

    const transaction = receivable?.transactionId
      ? await db.transactions.get(receivable.transactionId)
      : undefined;

    const linkedShift = receivable
      ? await db.shifts
          .filter(
            s =>
              s.staffReceivableId === receivableId ||
              (Boolean(receivable.shiftId) && s.shiftId === receivable.shiftId)
          )
          .first()
      : undefined;

    await db.transaction(
      'rw',
      [db.receivables, db.receivablePayments, db.financeEvents, db.transactions, db.shifts, db.syncQueue],
      async () => {
        await cloudDeleteDoc('receivables', receivableId);

        for (const feId of feIdsToDelete) {
          await cloudDeleteDoc('financeEvents', feId);
        }

        for (const payment of payments) {
          await cloudDeleteDoc('receivablePayments', payment.paymentId);
        }

        if (transaction) {
          await cloudUpdateDoc('transactions', transaction.transactionId, {
            receivableId: undefined,
            status: 'VOIDED'
          });
        }

        if (linkedShift) {
          await cloudUpdateDoc('shifts', linkedShift.shiftId, {
            discrepancyApprovalStatus: 'PENDING',
            staffReceivableId: undefined,
            discrepancyResolvedBy: undefined,
            discrepancyResolvedAt: undefined,
            discrepancyResolutionNotes: undefined
          });
        }
      }
    );

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'DELETE_RECEIVABLE',
      module: 'RECEIVABLES',
      referenceId: receivableId,
      before: receivable || { receivableId },
      reason: 'Dihapus secara manual oleh Owner'
    });
  }

  /**
   * Deletes a single payment record and reverses its linked FinanceEvent.
   * Recalculates the receivable balance.
   */
  static async deletePayment(
    paymentId: string,
    userId: string,
    deviceId: string,
    _role?: string
  ): Promise<void> {
    const actor = await assertOwnerSession(
      userId,
      'Hanya Owner yang diperbolehkan menghapus data pembayaran.'
    );

    let payment = await db.receivablePayments.get(paymentId);

    if (!payment && typeof navigator !== 'undefined' && navigator.onLine) {
      try {
        const docSnap = await getDoc(doc(firestoreDb, 'receivablePayments', paymentId));
        if (docSnap.exists()) {
          payment = docSnap.data() as ReceivablePayment;
        }
      } catch (err) {
        console.error('Cloud fallback lookup for payment failed:', err);
      }
    }

    if (!payment) {
      await cloudDeleteDoc('receivablePayments', paymentId);
      await db.receivablePayments.delete(paymentId);
      return;
    }

    const receivableId = payment.receivableId;
    let receivable = await db.receivables.get(receivableId);
    if (!receivable && typeof navigator !== 'undefined' && navigator.onLine) {
      try {
        const docSnap = await getDoc(doc(firestoreDb, 'receivables', receivableId));
        if (docSnap.exists()) {
          receivable = docSnap.data() as Receivable;
        }
      } catch {
        // ignore
      }
    }

    // Collect linked FinanceEvent IDs reliably
    const feIdsToDelete = new Set<string>();
    if (payment.financeEventId) {
      feIdsToDelete.add(payment.financeEventId);
    }

    const legacyPaymentFes = await db.financeEvents
      .where('referenceId')
      .equals(paymentId)
      .toArray();
    legacyPaymentFes.forEach(fe => feIdsToDelete.add(fe.financeEventId));

    // Fallback: FinanceService.recordReceivablePayment stores referenceId = receivableId
    if (feIdsToDelete.size === 0) {
      const recFes = await db.financeEvents
        .where('referenceId')
        .equals(receivableId)
        .toArray();
      const matchedFe =
        recFes.find(
          fe =>
            (fe.referenceType === 'RECEIVABLE_PAYMENT' || fe.referenceType === 'POTONG_GAJI') &&
            Math.abs(fe.amount - payment!.amount) < 0.01 &&
            fe.timestamp === payment!.timestamp
        ) ||
        recFes.find(
          fe =>
            (fe.referenceType === 'RECEIVABLE_PAYMENT' || fe.referenceType === 'POTONG_GAJI') &&
            Math.abs(fe.amount - payment!.amount) < 0.01 &&
            fe.userId === payment!.userId
        );
      if (matchedFe) {
        feIdsToDelete.add(matchedFe.financeEventId);
      }
    }

    await db.transaction(
      'rw',
      [db.financeEvents, db.receivablePayments, db.receivables, db.syncQueue],
      async () => {
        for (const feId of feIdsToDelete) {
          await cloudDeleteDoc('financeEvents', feId);
        }

        await cloudDeleteDoc('receivablePayments', paymentId);

        if (receivable) {
          const remainingPayments = await db.receivablePayments
            .where('receivableId')
            .equals(receivableId)
            .toArray();

          const newPaidAmount = remainingPayments.reduce((sum, p) => sum + p.amount, 0);
          const newRemainingAmount = Math.max(0, receivable.totalAmount - newPaidAmount);
          const newStatus: 'PAID' | 'PARTIAL' | 'OPEN' =
            newRemainingAmount <= 0 ? 'PAID' : newPaidAmount > 0 ? 'PARTIAL' : 'OPEN';

          await cloudUpdateDoc('receivables', receivableId, {
            paidAmount: newPaidAmount,
            remainingAmount: newRemainingAmount,
            status: newStatus,
            updatedAt: new Date().toISOString()
          });
        }
      }
    );

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'DELETE_RECEIVABLE_PAYMENT',
      module: 'RECEIVABLES',
      referenceId: paymentId,
      before: payment,
      reason: 'Dihapus secara manual oleh Owner'
    });
  }
}
