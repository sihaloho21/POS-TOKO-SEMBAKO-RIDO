import { v4 as uuidv4 } from 'uuid';
import { format } from 'date-fns';
import { db } from '../database';
import { cloudSetDoc, cloudUpdateDoc } from '../firestore-realtime';
import type { Receivable, Customer, FinanceEvent, User, CashierShift, ReceivablePayment, MoneyStorageId } from '../types';
import { AuditEngine } from '../audit-engine';
import { assertOwnerSession } from '../utils/security-guard';
import { FinanceService } from './finance-service';
import { getLocalDateString, isFutureLocalDate } from '../utils/date-helper';

export interface CreateStaffKasbonParams {
  cashierUserId: string;
  sourceType: 'SHIFT_DISCREPANCY' | 'DIRECT_CASH_ADVANCE';
  amount: number;
  shiftId?: string;
  dueDate: string;
  notes: string;
  ownerUserId: string;
  moneyStorageId?: MoneyStorageId;
  deviceId?: string;
}

export interface StaffDebtItem {
  receivable: Receivable;
  customer: Customer;
  cashierUser?: User;
  shift?: CashierShift;
  sourceType: 'SHIFT_DISCREPANCY' | 'DIRECT_CASH_ADVANCE';
  totalAmount: number;
  paidAmount: number;
  remainingAmount: number;
  dueDate: string;
  status: Receivable['status'];
  createdAt: string;
}

export class StaffDebtService {
  /**
   * Formally creates or records a Kasbon (Cash Advance / Staff Debt)
   * assigned to a specific cashier account.
   */
  static async createStaffKasbon(params: CreateStaffKasbonParams): Promise<{
    receivable: Receivable;
    customer: Customer;
  }> {
    const actor = await assertOwnerSession(
      params.ownerUserId,
      'Akses ditolak: Hanya Owner yang berwenang mencatat kasbon karyawan.'
    );
    const owner = actor;

    const cashierUser = await db.users.get(params.cashierUserId);
    if (!cashierUser) {
      throw new Error('Data kasir tidak ditemukan.');
    }

    if (!Number.isFinite(params.amount) || params.amount <= 0) {
      throw new Error('Nominal kasbon harus lebih besar dari 0.');
    }

    if (!params.dueDate || Number.isNaN(Date.parse(params.dueDate))) {
      throw new Error('Tanggal jatuh tempo kasbon tidak valid.');
    }

    let targetShift: CashierShift | undefined = undefined;
    if (params.sourceType === 'SHIFT_DISCREPANCY') {
      if (!params.shiftId) {
        throw new Error('ID Shift wajib dipilih untuk pembebanan selisih kas laci.');
      }
      targetShift = await db.shifts.get(params.shiftId);
      if (!targetShift) {
        throw new Error('Data shift tidak ditemukan.');
      }
      if (targetShift.status !== 'CLOSED') {
        throw new Error('Shift belum ditutup. Selesaikan clock-out sebelum membebankan selisih kas.');
      }
      if (typeof targetShift.discrepancy !== 'number' || targetShift.discrepancy >= 0) {
        throw new Error('Shift ini tidak memiliki defisit (selisih kurang) kas untuk dibebankan.');
      }
      const expectedDeficit = Math.abs(targetShift.discrepancy);
      if (Math.abs(params.amount - expectedDeficit) > 1) {
        throw new Error(
          `Nominal beban shift harus sama dengan nilai defisit shift (Rp ${expectedDeficit.toLocaleString()}).`
        );
      }
      if (targetShift.staffReceivableId || targetShift.discrepancyApprovalStatus === 'CHARGED_TO_CASHIER') {
        throw new Error('Selisih shift ini sudah dibebankan sebagai kasbon sebelumnya.');
      }
      const existingShiftRec = await db.receivables
        .filter(
          r =>
            r.status !== 'VOIDED' &&
            (r.shiftId === params.shiftId ||
              r.transactionId === `SHIFT-${params.shiftId!.slice(-8).toUpperCase()}`)
        )
        .first();
      if (existingShiftRec) {
        throw new Error('Sudah terdapat kasbon aktif untuk sesi shift ini.');
      }
    }

    const storageId: MoneyStorageId = params.moneyStorageId || 'WARUNG';
    if (params.sourceType === 'DIRECT_CASH_ADVANCE') {
      const balances = await FinanceService.getLedgerBalances();
      const available = balances[storageId] || 0;
      if (available < params.amount) {
        throw new Error(
          `Saldo Kas ${storageId.replace('_', ' ')} (Rp ${available.toLocaleString()}) tidak mencukupi untuk pencairan kasbon Rp ${params.amount.toLocaleString()}.`
        );
      }
    }

    const timestamp = new Date().toISOString();
    const cashierName = cashierUser.name;

    // 1. Find or create staff customer profile
    let staffCustomer = await db.customers
      .filter(c =>
        Boolean(
          c.name.toLowerCase() === `kasir - ${cashierName}`.toLowerCase() ||
            (c.notes && c.notes.includes(params.cashierUserId))
        )
      )
      .first();

    const isNewCustomer = !staffCustomer;
    if (!staffCustomer) {
      const customerId = uuidv4();
      staffCustomer = {
        customerId,
        name: `Kasir - ${cashierName}`,
        phone: (cashierUser as any)?.phone || '',
        notes: `Akun Piutang Karyawan / Kasir: ${cashierName} (ID: ${params.cashierUserId})`,
        isReseller: false,
        creditLimit: 10000000,
        defaultDueDateDays: 30,
        loyaltyPoints: 0,
        status: 'ACTIVE',
        createdAt: timestamp,
        updatedAt: timestamp
      };
    }

    // 2. Determine reference and create Receivable
    const receivableId = uuidv4();
    const transactionId =
      params.sourceType === 'SHIFT_DISCREPANCY' && targetShift
        ? `SHIFT-${targetShift.shiftId.slice(-8).toUpperCase()}`
        : `KASBON-${receivableId.slice(-8).toUpperCase()}`;

    const staffReceivable: Receivable = {
      receivableId,
      transactionId,
      customerId: staffCustomer.customerId,
      totalAmount: params.amount,
      paidAmount: 0,
      remainingAmount: params.amount,
      dueDate: params.dueDate,
      status: 'OPEN',
      isStaffDebt: true,
      sourceType: params.sourceType,
      ...(params.shiftId ? { shiftId: params.shiftId } : {}),
      notes: params.notes.trim(),
      createdAt: timestamp
    };

    const financeEvent: FinanceEvent | null =
      params.sourceType === 'DIRECT_CASH_ADVANCE'
        ? {
            financeEventId: uuidv4(),
            amount: params.amount,
            storageId,
            direction: 'OUT',
            referenceId: receivableId,
            referenceType: 'EXPENSE',
            description: `Pemberian Kasbon Karyawan kepada ${cashierName}: ${params.notes.trim()}`,
            userId: actor.userId,
            deviceId: params.deviceId || 'system',
            timestamp
          }
        : null;

    const existingConflict =
      params.sourceType === 'SHIFT_DISCREPANCY' && params.shiftId
        ? await db.conflicts.where('entityId').equals(params.shiftId).first()
        : undefined;

    await db.transaction(
      'rw',
      [db.customers, db.receivables, db.financeEvents, db.shifts, db.conflicts, db.syncQueue],
      async () => {
        if (isNewCustomer) {
          await cloudSetDoc('customers', staffCustomer!.customerId, staffCustomer);
        }

        await cloudSetDoc('receivables', receivableId, staffReceivable);

        if (financeEvent) {
          await cloudSetDoc('financeEvents', financeEvent.financeEventId, financeEvent);
        }

        if (params.sourceType === 'SHIFT_DISCREPANCY' && targetShift && params.shiftId) {
          const resolutionNotes =
            params.notes.trim() || `Selisih kas laci dibebankan ke kasir ${cashierName}`;
          const updatedShift = {
            ...targetShift,
            discrepancyApprovalStatus: 'CHARGED_TO_CASHIER' as const,
            discrepancyResolvedBy: owner.name,
            discrepancyResolvedAt: timestamp,
            discrepancyResolutionNotes: resolutionNotes,
            staffReceivableId: receivableId,
            endNotes: targetShift.endNotes
              ? `${targetShift.endNotes} | Tanggungan Kasir: Rp ${params.amount.toLocaleString()} (${resolutionNotes})`
              : `Tanggungan Kasir: Rp ${params.amount.toLocaleString()} (${resolutionNotes})`
          };
          await cloudUpdateDoc('shifts', params.shiftId, updatedShift);

          if (existingConflict) {
            await cloudUpdateDoc('conflicts', existingConflict.conflictId, {
              status: 'RESOLVED',
              resolvedBy: owner.name,
              resolvedAt: timestamp,
              details: {
                ...existingConflict.details,
                resolution: 'CHARGED_TO_CASHIER',
                receivableId,
                resolutionNotes
              }
            });
          }
        }
      }
    );

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId || 'system',
      action: 'CREATE_STAFF_KASBON',
      module: 'KASBON_MANAGEMENT',
      referenceId: receivableId,
      after: {
        receivableId,
        cashierId: params.cashierUserId,
        cashierName,
        sourceType: params.sourceType,
        amount: params.amount,
        dueDate: params.dueDate,
        notes: params.notes,
        authorizedBy: owner.name,
        timestamp
      }
    });

    return { receivable: staffReceivable, customer: staffCustomer };
  }

  /**
   * Fetches all staff debt / kasbon items with linked customers and shifts.
   */
  static async getStaffDebts(): Promise<StaffDebtItem[]> {
    const receivables = await db.receivables.toArray();
    const customers = await db.customers.toArray();
    const customerMap = new Map(customers.map(c => [c.customerId, c]));

    const users = await db.users.toArray();
    const userMap = new Map(users.map(u => [u.userId, u]));

    const shifts = await db.shifts.toArray();

    const items: StaffDebtItem[] = [];

    for (const r of receivables) {
      const customer = customerMap.get(r.customerId);
      const isFlaggedStaff = Boolean(
        r.isStaffDebt || r.sourceType === 'SHIFT_DISCREPANCY' || r.sourceType === 'DIRECT_CASH_ADVANCE'
      );
      const isStaffCustomer = Boolean(
        customer &&
          (customer.name.toLowerCase().startsWith('kasir') ||
            customer.notes?.includes('Akun Piutang Karyawan') ||
            customer.notes?.includes('Kasbon'))
      );

      const isShiftReceivable = r.transactionId.startsWith('SHIFT-') || r.transactionId.startsWith('KASBON-');

      if (isFlaggedStaff || isStaffCustomer || isShiftReceivable) {
        let matchedShift: CashierShift | undefined = undefined;
        let matchedUser: User | undefined = undefined;

        for (const s of shifts) {
          if (
            s.staffReceivableId === r.receivableId ||
            (r.shiftId && s.shiftId === r.shiftId) ||
            (s.shiftId && r.transactionId.includes(s.shiftId.slice(-8).toUpperCase()))
          ) {
            matchedShift = s;
            matchedUser = userMap.get(s.userId);
            break;
          }
        }

        if (!matchedUser && customer) {
          for (const u of users) {
            if (customer.name.toLowerCase().includes(u.name.toLowerCase()) || customer.notes?.includes(u.userId)) {
              matchedUser = u;
              break;
            }
          }
        }

        const isDiscrepancy =
          r.sourceType === 'SHIFT_DISCREPANCY' || Boolean(matchedShift || r.transactionId.startsWith('SHIFT-'));

        items.push({
          receivable: r,
          customer: customer || {
            customerId: r.customerId,
            name: matchedUser ? `Kasir - ${matchedUser.name}` : 'Kasir Toko',
            isReseller: false,
            creditLimit: 0,
            defaultDueDateDays: 30,
            loyaltyPoints: 0,
            status: 'ACTIVE',
            createdAt: r.createdAt,
            updatedAt: r.createdAt
          },
          cashierUser: matchedUser,
          shift: matchedShift,
          sourceType: isDiscrepancy ? 'SHIFT_DISCREPANCY' : 'DIRECT_CASH_ADVANCE',
          totalAmount: r.totalAmount,
          paidAmount: r.paidAmount,
          remainingAmount: r.remainingAmount,
          dueDate: r.dueDate,
          status: r.status,
          createdAt: r.createdAt
        });
      }
    }

    return items.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }

  /**
   * Records a partial or full repayment for a Staff Kasbon
   */
  static async recordStaffKasbonPayment(params: {
    receivableId: string;
    amount: number;
    paymentMethod: 'POTONG_GAJI' | 'CASH' | 'TRANSFER' | 'QRIS';
    moneyStorageId?: MoneyStorageId;
    paymentDate?: string;
    notes?: string;
    ownerUserId: string;
    deviceId?: string;
  }): Promise<{
    payment: ReceivablePayment;
    receivable: Receivable;
    isFullSettlement: boolean;
  }> {
    const actor = await assertOwnerSession(
      params.ownerUserId,
      'Akses ditolak: Hanya Owner yang berwenang memproses pelunasan/potong kasbon kasir.'
    );

    if (!params.amount || !Number.isFinite(params.amount) || params.amount <= 0) {
      throw new Error('Nominal pembayaran / cicilan harus lebih dari Rp 0.');
    }

    const receivable = await db.receivables.get(params.receivableId);
    if (!receivable) {
      throw new Error('Data kasbon piutang tidak ditemukan.');
    }
    if (receivable.status === 'VOIDED' || receivable.status === 'PAID' || receivable.remainingAmount <= 0) {
      throw new Error('Kasbon ini sudah lunas atau dibatalkan.');
    }

    if (params.amount > receivable.remainingAmount) {
      throw new Error(
        `Nominal pembayaran (Rp ${params.amount.toLocaleString()}) melebihi sisa tanggungan kasbon (Rp ${receivable.remainingAmount.toLocaleString()}).`
      );
    }

    if (params.paymentDate && isFutureLocalDate(params.paymentDate)) {
      throw new Error('Tanggal pembayaran kasbon tidak boleh di masa depan.');
    }

    const now = new Date();
    const timestamp = now.toISOString();
    const effectivePaymentDate = params.paymentDate?.trim().slice(0, 10) || getLocalDateString(now);

    // Nilai awal dari snapshot pra-transaksi; nilai FINAL dihitung ulang
    // dari record fresh DI DALAM db.transaction di bawah — snapshot ini
    // bisa basi bila dua pelunasan atas kasbon yang sama berjalan bersamaan.
    let newPaidAmount = receivable.paidAmount + params.amount;
    let newRemainingAmount = Math.max(0, receivable.totalAmount - newPaidAmount);
    let isFullSettlement = newRemainingAmount <= 0;
    let newStatus: Receivable['status'] = isFullSettlement ? 'PAID' : 'PARTIAL';

    let linkedShift: CashierShift | undefined = undefined;
    const shifts = await db.shifts.toArray();
    for (const s of shifts) {
      if (
        s.staffReceivableId === params.receivableId ||
        (receivable.shiftId && s.shiftId === receivable.shiftId) ||
        (s.shiftId && receivable.transactionId.includes(s.shiftId.slice(-8).toUpperCase()))
      ) {
        linkedShift = s;
        break;
      }
    }

    const paymentId = uuidv4();
    const storageId: MoneyStorageId = params.moneyStorageId || 'WARUNG';
    const financeEventId = uuidv4();

    const paymentRecord: ReceivablePayment = {
      paymentId,
      receivableId: params.receivableId,
      amount: params.amount,
      paymentMethodId: params.paymentMethod,
      moneyStorageId: params.paymentMethod === 'CASH' ? storageId : 'UANG_DIGITAL',
      userId: actor.userId,
      deviceId: params.deviceId || 'system',
      ...(linkedShift ? { shiftId: linkedShift.shiftId } : {}),
      financeEventId,
      timestamp,
      paymentDate: effectivePaymentDate,
      notes:
        params.notes?.trim() ||
        (isFullSettlement
          ? `Pelunasan penuh kasbon ${receivable.transactionId} via ${params.paymentMethod}`
          : `Pembayaran cicilan kasbon ${receivable.transactionId} via ${params.paymentMethod}`)
    };

    const isCashOrDigital =
      params.paymentMethod === 'CASH' || params.paymentMethod === 'TRANSFER' || params.paymentMethod === 'QRIS';
    const targetStorage: MoneyStorageId = params.paymentMethod === 'CASH' ? storageId : 'UANG_DIGITAL';

    const financeEvent: FinanceEvent = isCashOrDigital
      ? {
          financeEventId,
          amount: params.amount,
          storageId: targetStorage,
          direction: 'IN',
          referenceId: params.receivableId,
          referenceType: 'RECEIVABLE_PAYMENT',
          description: `${isFullSettlement ? 'Pelunasan' : 'Cicilan'} Kasbon Kasir #${receivable.transactionId} (${params.paymentMethod})${
            linkedShift ? ` [Shift #${linkedShift.shiftId.slice(-6).toUpperCase()}]` : ''
          }`,
          userId: actor.userId,
          deviceId: params.deviceId || 'system',
          ...(linkedShift ? { shiftId: linkedShift.shiftId } : {}),
          timestamp
        }
      : {
          financeEventId,
          amount: params.amount,
          storageId: 'WARUNG',
          direction: 'OUT',
          referenceId: params.receivableId,
          referenceType: 'POTONG_GAJI',
          isNonCash: true,
          description: `Potong Gaji Kasbon Kasir #${receivable.transactionId}${
            linkedShift ? ` [Shift #${linkedShift.shiftId.slice(-6).toUpperCase()}]` : ''
          }`,
          userId: actor.userId,
          deviceId: params.deviceId || 'system',
          ...(linkedShift ? { shiftId: linkedShift.shiftId } : {}),
          timestamp
        };

    await db.transaction(
      'rw',
      [db.receivables, db.receivablePayments, db.financeEvents, db.shifts, db.syncQueue],
      async () => {
        // Baca-ulang + hitung DI DALAM transaksi: jalur ini sebelumnya
        // memakai snapshot pra-transaksi tanpa baca-ulang sama sekali, jadi
        // dua pelunasan bersamaan bisa saling menimpa paidAmount/
        // remainingAmount dan melunasi kasbon dua kali.
        const fresh = await db.receivables.get(params.receivableId);
        if (!fresh) {
          throw new Error('Data kasbon piutang tidak ditemukan.');
        }
        if (fresh.status === 'VOIDED' || fresh.status === 'PAID' || fresh.remainingAmount <= 0) {
          throw new Error('Kasbon ini sudah lunas atau dibatalkan.');
        }
        if (params.amount > fresh.remainingAmount) {
          throw new Error(
            `Nominal pembayaran (Rp ${params.amount.toLocaleString()}) melebihi sisa tanggungan kasbon terkini (Rp ${fresh.remainingAmount.toLocaleString()}).`
          );
        }
        newPaidAmount = fresh.paidAmount + params.amount;
        newRemainingAmount = Math.max(0, fresh.totalAmount - newPaidAmount);
        isFullSettlement = newRemainingAmount <= 0;
        newStatus = isFullSettlement ? 'PAID' : 'PARTIAL';

        // Samakan label Pelunasan/Cicilan pada deskripsi dengan hasil
        // hitung dari record fresh.
        financeEvent.description = `${isFullSettlement ? 'Pelunasan' : 'Cicilan'} Kasbon Kasir #${receivable.transactionId} (${params.paymentMethod})${
          linkedShift ? ` [Shift #${linkedShift.shiftId.slice(-6).toUpperCase()}]` : ''
        }`;
        if (!params.notes?.trim()) {
          paymentRecord.notes = isFullSettlement
            ? `Pelunasan penuh kasbon ${receivable.transactionId} via ${params.paymentMethod}`
            : `Pembayaran cicilan kasbon ${receivable.transactionId} via ${params.paymentMethod}`;
        }

        await cloudUpdateDoc('receivables', params.receivableId, {
          paidAmount: newPaidAmount,
          remainingAmount: newRemainingAmount,
          status: newStatus,
          updatedAt: timestamp
        });

        await cloudSetDoc('receivablePayments', paymentId, paymentRecord);
        await cloudSetDoc('financeEvents', financeEventId, financeEvent);

        if (linkedShift) {
          const shiftNote = `[${format(now, 'dd/MM/yyyy HH:mm')}] ${
            isFullSettlement ? 'LUNAS' : 'Cicilan'
          } Rp ${params.amount.toLocaleString()} (${params.paymentMethod})`;

          await cloudUpdateDoc('shifts', linkedShift.shiftId, {
            endNotes: linkedShift.endNotes ? `${linkedShift.endNotes} | ${shiftNote}` : shiftNote
          });
        }
      }
    );

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId || 'system',
      action: isFullSettlement ? 'FULL_SETTLE_STAFF_KASBON' : 'PARTIAL_REPAY_STAFF_KASBON',
      module: 'KASBON_MANAGEMENT',
      referenceId: params.receivableId,
      after: {
        paymentId,
        financeEventId,
        amount: params.amount,
        paymentMethod: params.paymentMethod,
        paidAmount: newPaidAmount,
        remainingAmount: newRemainingAmount,
        status: newStatus
      }
    });

    const finalReceivable = (await db.receivables.get(params.receivableId))!;
    return {
      payment: paymentRecord,
      receivable: finalReceivable,
      isFullSettlement
    };
  }

  /**
   * Fetches the complete payment and repayment history for all staff kasbon
   */
  static async getStaffRepaymentHistory(): Promise<{
    payment: ReceivablePayment;
    receivable: Receivable;
    customer: Customer;
    cashierUser?: User;
    shift?: CashierShift;
    originalDiscrepancy?: number;
    sourceType: 'SHIFT_DISCREPANCY' | 'DIRECT_CASH_ADVANCE';
    isFullSettlement: boolean;
    recorderName: string;
  }[]> {
    const allStaffDebts = await this.getStaffDebts();
    const debtMap = new Map(allStaffDebts.map(d => [d.receivable.receivableId, d]));

    const allPayments = await db.receivablePayments.toArray();
    const users = await db.users.toArray();
    const userMap = new Map(users.map(u => [u.userId, u.name]));

    const staffPayments = allPayments.filter(p => debtMap.has(p.receivableId));

    staffPayments.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

    return staffPayments.map(p => {
      const debt = debtMap.get(p.receivableId)!;
      const isFull = debt.receivable.remainingAmount <= 0;
      const recorderName = userMap.get(p.userId) || p.userId;

      return {
        payment: p,
        receivable: debt.receivable,
        customer: debt.customer,
        cashierUser: debt.cashierUser,
        shift: debt.shift,
        originalDiscrepancy: debt.shift ? debt.shift.discrepancy : undefined,
        sourceType: debt.sourceType,
        isFullSettlement: isFull,
        recorderName
      };
    });
  }
}
