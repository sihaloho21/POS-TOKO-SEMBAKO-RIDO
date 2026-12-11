import { db } from '../database';
import type { CashierShift, FinanceEvent, BusinessConflict, Receivable } from '../types';
import { v4 as uuidv4 } from 'uuid';
import { AuditEngine } from '../audit-engine';
import { StoreStatusService } from './store-status-service';
import { DiscrepancyNotificationService } from './discrepancy-notification-service';
import { cloudSetDoc, cloudUpdateDoc } from '../firestore-realtime';
import { assertOwnerSession, assertSessionRole } from '../utils/security-guard';
import { getLocalDateString } from '../utils/date-helper';

const RESOLVED_DISCREPANCY_STATUSES = new Set([
  'APPROVED',
  'CHARGED_TO_CASHIER',
  'STORE_EXPENSE',
  'REJECTED',
]);

export interface ShiftClosingMetrics {
  shift: CashierShift;
  transactionCount: number;
  omzet: number;
  cashIn: number;
  cashOut: number;
  cashSales: number;
  paymentBreakdown: Record<string, number>;
  storageBreakdown: Record<string, number>;
  expectedCash: number;
}

export class ShiftService {
  /**
   * Opens a new shift for a user and device.
   * Enforces: "Satu user maksimal satu active shift".
   * Supports: "Satu shift dapat menggunakan beberapa device".
   */
  static async openShift(params: {
    userId: string;
    deviceId: string;
    startingCash: number;
    startingCashBills?: number;
    startingCashCoins?: number;
    notes?: string;
    startNotes?: string;
  }): Promise<string> {
    const actor = await assertSessionRole(
      ['OWNER', 'KASIR'],
      params.userId,
      'Akses ditolak: Hanya Kasir atau Owner yang dapat membuka shift.'
    );

    const bills = params.startingCashBills !== undefined ? Number(params.startingCashBills) : undefined;
    const coins = params.startingCashCoins !== undefined ? Number(params.startingCashCoins) : undefined;
    if ((bills !== undefined && (!Number.isFinite(bills) || bills < 0)) ||
        (coins !== undefined && (!Number.isFinite(coins) || coins < 0))) {
      throw new Error('Modal uang lembaran/koin tidak boleh bernilai negatif.');
    }

    const startingCash = Number(params.startingCash);
    if (!Number.isFinite(startingCash) || startingCash < 0) {
      throw new Error('Modal awal shift harus berupa angka valid dan tidak boleh negatif.');
    }

    // Check if this user already has an active shift on ANY device
    const existingForUser = await db.shifts
      .where('status')
      .equals('OPEN')
      .filter(s => s.userId === actor.userId)
      .first();

    if (existingForUser) {
      // If user already has an active shift, attach this device to it and sync to cloud
      const currentDevices = existingForUser.deviceIds ? [...existingForUser.deviceIds] : [existingForUser.deviceId];
      if (!currentDevices.includes(params.deviceId)) {
        currentDevices.push(params.deviceId);
        await cloudUpdateDoc('shifts', existingForUser.shiftId, { deviceIds: currentDevices });
      }
      return existingForUser.shiftId;
    }

    // Check if another user has an active shift on this specific device
    const existingOnDevice = await db.shifts
      .where('status')
      .equals('OPEN')
      .filter(s => Boolean(s.deviceId === params.deviceId || (s.deviceIds && s.deviceIds.includes(params.deviceId))))
      .first();

    if (existingOnDevice && existingOnDevice.userId !== actor.userId) {
      throw new Error(`OVERLAP: Terdapat shift aktif oleh kasir lain di perangkat ${params.deviceId}. Harap selesaikan shift tersebut terlebih dahulu.`);
    }

    const shiftId = uuidv4();
    const timestamp = new Date().toISOString();
    const startNotes = params.startNotes || params.notes || '';

    const shift: CashierShift = {
      shiftId,
      userId: actor.userId,
      deviceId: params.deviceId,
      deviceIds: [params.deviceId],
      startTime: timestamp,
      startingCash,
      startingCashBills: bills,
      startingCashCoins: coins,
      startNotes,
      notes: startNotes,
      status: 'OPEN'
    };

    await db.shifts.add(shift);

    // Modal awal HANYA dicatat di record shift (startingCash) — bukan
    // sebagai FinanceEvent CAPITAL IN. Modal itu uang yang sudah ada di
    // laci/kas, bukan setoran modal baru; membukukannya tiap buka shift
    // menggelembungkan saldo ledger (getLedgerBalances) sebesar
    // startingCash setiap kali shift dibuka. Setoran modal sungguhan tetap
    // dicatat manual Owner lewat Finance (CAPITAL), bukan dari sini.

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId,
      action: 'OPEN_SHIFT',
      module: 'SHIFT',
      referenceId: shiftId,
      after: shift
    });

    // Add to cloud sync
    await cloudSetDoc('shifts', shiftId, shift);

    return shiftId;
  }

  /**
   * Attaches an additional device to an active shift.
   * "Satu shift dapat menggunakan beberapa device."
   */
  static async attachDeviceToShift(shiftId: string, deviceId: string): Promise<void> {
    const shift = await db.shifts.get(shiftId);
    if (!shift || shift.status !== 'OPEN') return;

    const deviceIds = shift.deviceIds ? [...shift.deviceIds] : [shift.deviceId];
    if (!deviceIds.includes(deviceId)) {
      deviceIds.push(deviceId);
      await cloudUpdateDoc('shifts', shiftId, { deviceIds });
    }
  }

  /**
   * Calculates closing metrics for a shift.
   * Displays:
   * - transaction count
   * - omzet (net after returns)
   * - cash in
   * - cash out
   * - payment breakdown
   * - expected cash
   */
  static async getShiftClosingMetrics(shiftId: string): Promise<ShiftClosingMetrics> {
    const shift = await db.shifts.get(shiftId);
    if (!shift) {
      throw new Error('Shift tidak ditemukan.');
    }

    const transactions = await db.transactions
      .where('shiftId')
      .equals(shiftId)
      .filter(tx => tx.status === 'COMPLETED')
      .toArray();

    const transactionCount = transactions.length;
    let omzet = 0;

    const paymentBreakdown: Record<string, number> = {
      CASH: 0,
      QRIS: 0,
      TRANSFER: 0,
      CARD: 0,
      HUTANG: 0
    };

    const storageBreakdown: Record<string, number> = {
      WARUNG: 0,
      IKAN: 0,
      BUAH: 0,
      UANG_DIGITAL: 0
    };

    let cashSales = 0;
    const isDrawerStorage = (s: string) => s === 'WARUNG' || s === 'IKAN' || s === 'BUAH';

    for (const tx of transactions) {
      const storage = tx.moneyStorageId || 'WARUNG';
      const total = Number(tx.total || 0);
      const method = (tx.paymentMethodId || 'CASH').toUpperCase();

      if (tx.type === 'RETURN') {
        // Hanya omzet & storageBreakdown yang dikoreksi di sini. Kas yang
        // keluar untuk refund TIDAK dikurangkan dari transaksi RETURN,
        // karena sudah masuk cashOut lewat FinanceEvent OUT-nya
        // (referenceType RETURN/VOID, ditulis transaction-engine) — kas
        // yang benar-benar keluar = nominal event, bukan total nota retur
        // (bisa beda bila sebagian refund dipotong dari piutang).
        omzet -= total;
        storageBreakdown[storage] = (storageBreakdown[storage] || 0) - total;
        continue;
      }

      omzet += total;
      storageBreakdown[storage] = (storageBreakdown[storage] || 0) + total;

      const remainingDebt = Number(tx.remainingDebtAmount || 0);
      if (tx.type === 'GAJIAN' && remainingDebt <= 0 && (tx.paidAmount === undefined || tx.paidAmount === 0)) {
        paymentBreakdown.HUTANG = (paymentBreakdown.HUTANG || 0) + total;
        continue;
      }

      if (remainingDebt > 0 || tx.type === 'GAJIAN') {
        const paidNow = Math.max(0, Number(tx.paidAmount ?? (total - remainingDebt)));
        const debtPart = Math.max(0, remainingDebt || (total - paidNow));
        if (debtPart > 0) {
          paymentBreakdown.HUTANG = (paymentBreakdown.HUTANG || 0) + debtPart;
        }
        if (paidNow > 0) {
          paymentBreakdown[method] = (paymentBreakdown[method] || 0) + paidNow;
          if (method === 'CASH' && isDrawerStorage(storage)) {
            cashSales += paidNow;
          }
        }
        continue;
      }

      paymentBreakdown[method] = (paymentBreakdown[method] || 0) + total;
      if (method === 'CASH' && isDrawerStorage(storage)) {
        cashSales += total;
      }
    }

    // Build lookup of financeEvents to avoid double-counting POS DP already counted in cashSales
    const allFinanceEvents = await db.financeEvents.toArray();
    const financeEventById = new Map(allFinanceEvents.map(e => [e.financeEventId, e]));

    // Cash in from receivable payments belonging to this shift (excluding POS DP already included in tx.paidAmount)
    const shiftPayments = await db.receivablePayments
      .filter(p => {
        if (p.shiftId) {
          return p.shiftId === shiftId;
        }
        return Boolean(
          p.userId === shift.userId &&
          p.timestamp >= shift.startTime &&
          (!shift.endTime || p.timestamp <= shift.endTime)
        );
      })
      .toArray();

    let cashFromReceivables = 0;
    for (const p of shiftPayments) {
      if (p.financeEventId) {
        const linkedFe = financeEventById.get(p.financeEventId);
        if (linkedFe && linkedFe.referenceType === 'TRANSACTION') {
          // Already included via tx.paidAmount above
          continue;
        }
      }
      const storage = p.moneyStorageId || 'WARUNG';
      if ((p.paymentMethodId || 'CASH').toUpperCase() === 'CASH' && isDrawerStorage(storage)) {
        cashFromReceivables += Number(p.amount || 0);
      }
    }

    // Cash out: expenses or petty cash out from drawer during this shift (excluding closing reconciliation adjustment)
    // Events recorded without a shiftId (legacy / manual entries) fall back to
    // the shift time window for the same cashier, mirroring the receivable
    // payments fallback above — otherwise expectedCash is overstated.
    const expenses = allFinanceEvents.filter(e => {
      const linkedToShift = e.shiftId
        ? e.shiftId === shiftId || e.referenceId === shiftId
        : Boolean(
            e.userId === shift.userId &&
            e.timestamp >= shift.startTime &&
            (!shift.endTime || e.timestamp <= shift.endTime)
          );
      return (
        linkedToShift &&
        e.direction === 'OUT' &&
        !e.isNonCash &&
        e.referenceType !== 'ADJUSTMENT' &&
        e.financeEventId !== shift.reconciliationEventId &&
        isDrawerStorage(e.storageId)
      );
    });
    const cashOut = expenses.reduce((acc, e) => acc + Number(e.amount || 0), 0);

    // Satu-satunya sumber kebenaran arus kas keluar adalah FinanceEvent
    // (cashOut di bawah, sudah termasuk refund/void tunai). expectedCash
    // = modal awal + penjualan tunai + pelunasan piutang tunai - kas keluar.
    const cashIn = shift.startingCash + cashSales + cashFromReceivables;
    const expectedCash = shift.startingCash + cashSales + cashFromReceivables - cashOut;

    return {
      shift,
      transactionCount,
      omzet,
      cashIn,
      cashOut,
      cashSales,
      paymentBreakdown,
      storageBreakdown,
      expectedCash
    };
  }

  /**
   * Books the reconciliation FinanceEvent for a shift discrepancy.
   * The event adjusts the WARUNG drawer by |discrepancy| and must only be
   * booked once a discrepancy is accepted (Owner approval, within-tolerance
   * close, charge to cashier, or store expense) — never while it is still
   * PENDING. Returns the event id, or undefined when there is no discrepancy
   * or one was already booked for this shift.
   */
  private static async bookReconciliationEvent(params: {
    shift: CashierShift;
    discrepancy: number;
    endTimestamp: string;
    deviceId?: string;
    actorUserId: string;
  }): Promise<string | undefined> {
    const { shift, discrepancy } = params;
    if (discrepancy === 0 || shift.reconciliationEventId) return shift.reconciliationEventId;

    const reconciliationEventId = uuidv4();
    const reconciliationEvent: FinanceEvent = {
      financeEventId: reconciliationEventId,
      amount: Math.abs(discrepancy),
      storageId: 'WARUNG',
      direction: discrepancy > 0 ? 'IN' : 'OUT',
      referenceId: shift.shiftId,
      referenceType: 'ADJUSTMENT',
      description: `Rekonsiliasi selisih tutup shift #${shift.shiftId.slice(-6).toUpperCase()} (${discrepancy > 0 ? 'Surplus' : 'Defisit'})`,
      userId: params.actorUserId,
      deviceId: params.deviceId || shift.deviceId,
      shiftId: shift.shiftId,
      timestamp: params.endTimestamp
    };

    await db.financeEvents.add(reconciliationEvent);
    await cloudSetDoc('financeEvents', reconciliationEvent.financeEventId, reconciliationEvent);
    return reconciliationEventId;
  }

  /**
   * Performs clock out / closing with full discrepancy audit and reconciliation.
   * Enforces:
   * - active session role validation
   * - discrepancy reason required
   * - discrepancies exceeding threshold entered by Kasir are routed to Owner audit queue (PENDING)
   * - the reconciliation/adjustment event is booked ONLY when the discrepancy
   *   is accepted at close time (Owner closing, or within tolerance). A PENDING
   *   over-threshold discrepancy books nothing until the Owner approves it
   *   (approveShiftDiscrepancy) or accepts it as a charge/store expense —
   *   so a cashier cannot unilaterally write a large deficit into the books.
   * - generates reconciliation/adjustment event without directly modifying the transactions ledger
   */
  static async clockOut(params: {
    shiftId: string;
    callerUserId?: string;
    actualCash: number;
    transactionCount?: number;
    discrepancyReason?: string;
    approvedByOwner?: string;
    endNotes?: string;
    notes?: string;
    currentDeviceId?: string;
    cashDenominations?: Record<string, number>;
  }): Promise<CashierShift> {
    const actor = await assertSessionRole(
      ['OWNER', 'KASIR'],
      params.callerUserId,
      'Akses ditolak: Sesi tidak valid untuk menutup shift.'
    );

    const shift = await db.shifts.get(params.shiftId);
    if (!shift || shift.status === 'CLOSED') {
      throw new Error('Shift tidak ditemukan atau sudah ditutup.');
    }

    if (actor.userId !== shift.userId && actor.role === 'KASIR') {
      throw new Error('Akses ditolak: Anda hanya dapat menutup shift milik Anda sendiri.');
    }

    const actualCash = Number(params.actualCash);
    if (!Number.isFinite(actualCash) || actualCash < 0) {
      throw new Error('Jumlah uang fisik laci tidak boleh negatif atau tidak valid.');
    }

    const metrics = await this.getShiftClosingMetrics(params.shiftId);
    const expectedCash = metrics.expectedCash;
    const discrepancy = actualCash - expectedCash;

    let approvedByOwner: string | undefined;

    // Discrepancy validation
    if (discrepancy !== 0) {
      if (!params.discrepancyReason || !params.discrepancyReason.trim()) {
        throw new Error('Selisih kas terdeteksi. Alasan / Reason selisih wajib diisi!');
      }

      const threshold = await StoreStatusService.getDiscrepancyThreshold();
      if (actor.role === 'OWNER') {
        approvedByOwner = actor.name;
      } else if (Math.abs(discrepancy) <= threshold) {
        // Selisih masih di bawah toleransi operasional; tetap tercatat untuk audit
        approvedByOwner = undefined;
      }
    }

    const endTimestamp = new Date().toISOString();
    const endNotes = params.endNotes || params.notes || '';
    const combinedNotes = shift.notes 
      ? (endNotes ? `${shift.notes} | Tutup: ${endNotes}` : shift.notes)
      : endNotes;

    // Generate reconciliation/adjustment event ONLY when the discrepancy is
    // accepted at close time (Owner closing, or within tolerance). A PENDING
    // over-threshold discrepancy entered by a cashier books nothing yet —
    // the event is created later by approveShiftDiscrepancy /
    // resolveDiscrepancyToStaffReceivable / resolveDiscrepancyToStoreExpense.
    let reconciliationEventId: string | undefined;
    if (discrepancy !== 0 && approvedByOwner) {
      reconciliationEventId = await this.bookReconciliationEvent({
        shift,
        discrepancy,
        endTimestamp,
        deviceId: params.currentDeviceId || shift.deviceId,
        actorUserId: actor.userId
      });
    }

    const updatedShift: CashierShift = {
      ...shift,
      status: 'CLOSED',
      endTime: endTimestamp,
      totalTransactionCount: params.transactionCount ?? metrics.transactionCount,
      totalSales: metrics.omzet,
      cashIn: metrics.cashIn,
      cashOut: metrics.cashOut,
      paymentBreakdown: metrics.paymentBreakdown,
      storageBreakdown: metrics.storageBreakdown,
      expectedCash,
      actualCash,
      discrepancy,
      discrepancyReason: params.discrepancyReason?.trim(),
      discrepancyApprovalStatus: discrepancy === 0 ? undefined : (approvedByOwner ? 'APPROVED' : 'PENDING'),
      discrepancyApprovedBy: approvedByOwner,
      discrepancyApprovedAt: approvedByOwner ? endTimestamp : undefined,
      cashDenominations: params.cashDenominations,
      reconciliationEventId,
      endNotes: endNotes || shift.endNotes,
      notes: combinedNotes
    };

    await db.shifts.put(updatedShift);
    await cloudSetDoc('shifts', params.shiftId, updatedShift);

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.currentDeviceId || shift.deviceId,
      action: 'CLOSE_SHIFT',
      module: 'SHIFT',
      referenceId: params.shiftId,
      before: shift,
      after: updatedShift
    });

    // If discrepancy occurred, dispatch notification and create business conflict if not approved yet
    if (discrepancy !== 0) {
      try {
        const cashierUser = await db.users.get(shift.userId);
        await DiscrepancyNotificationService.notifyOwnerSignificantDiscrepancy({
          shiftId: params.shiftId,
          cashierId: shift.userId,
          cashierName: cashierUser?.name,
          deviceId: params.currentDeviceId || shift.deviceId,
          expectedCash,
          actualCash,
          discrepancy,
          reason: params.discrepancyReason || 'Selisih penutupan shift kasir'
        });
      } catch (notifyErr) {
        console.warn('Failed to dispatch discrepancy alert:', notifyErr);
      }

      if (!approvedByOwner) {
        try {
          const conflictId = uuidv4();
          const conflict: BusinessConflict = {
            conflictId,
            type: 'SHIFT_DISCREPANCY',
            entityType: 'shift',
            entityId: params.shiftId,
            timestamp: endTimestamp,
            deviceId: params.currentDeviceId || shift.deviceId,
            userId: shift.userId,
            details: {
              shiftId: params.shiftId,
              cashierId: shift.userId,
              expectedCash,
              actualCash,
              discrepancy,
              reason: params.discrepancyReason
            },
            status: 'PENDING'
          };
          await cloudSetDoc('conflicts', conflictId, conflict);
        } catch (conflictErr) {
          console.warn('Failed to record shift discrepancy conflict:', conflictErr);
        }
      }
    }

    return updatedShift;
  }

  /**
   * Approves a shift discrepancy during the Owner Approval Workflow.
   */
  static async approveShiftDiscrepancy(params: {
    shiftId: string;
    ownerUserId: string;
    ownerName: string;
    notes?: string;
  }): Promise<CashierShift> {
    const actor = await assertOwnerSession(
      params.ownerUserId,
      'Akses ditolak: Hanya Owner yang berwenang menyetujui selisih shift.'
    );

    const shift = await db.shifts.get(params.shiftId);
    if (!shift) throw new Error('Shift tidak ditemukan.');

    if (RESOLVED_DISCREPANCY_STATUSES.has(shift.discrepancyApprovalStatus || '')) {
      throw new Error('Selisih shift ini sudah selesai ditindaklanjuti sebelumnya.');
    }

    const timestamp = new Date().toISOString();
    const approverName = actor.name || params.ownerName;
    const updatedShift: CashierShift = {
      ...shift,
      discrepancyApprovalStatus: 'APPROVED',
      discrepancyApprovedBy: approverName,
      discrepancyApprovedAt: timestamp,
      endNotes: params.notes 
        ? (shift.endNotes ? `${shift.endNotes} | Disetujui Owner: ${params.notes}` : `Disetujui Owner: ${params.notes}`) 
        : shift.endNotes
    };

    // The discrepancy was PENDING, so no reconciliation event was booked at
    // close time. Book it now that the Owner has accepted the discrepancy.
    if ((shift.discrepancy || 0) !== 0 && !shift.reconciliationEventId) {
      updatedShift.reconciliationEventId = await this.bookReconciliationEvent({
        shift,
        discrepancy: shift.discrepancy || 0,
        endTimestamp: timestamp,
        deviceId: shift.deviceId,
        actorUserId: actor.userId
      });
    }

    await db.shifts.put(updatedShift);
    await cloudSetDoc('shifts', params.shiftId, updatedShift);

    // Resolve corresponding conflict in db.conflicts and sync
    const conflict = await db.conflicts
      .where('entityId')
      .equals(params.shiftId)
      .first();

    if (conflict) {
      await cloudUpdateDoc('conflicts', conflict.conflictId, {
        status: 'RESOLVED',
        resolvedBy: approverName,
        resolvedAt: timestamp,
        details: {
          ...conflict.details,
          resolution: 'APPROVED',
          notes: params.notes
        }
      });
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: shift.deviceId,
      action: 'APPROVE_SHIFT_DISCREPANCY',
      module: 'SHIFT',
      referenceId: params.shiftId,
      reason: params.notes || 'Owner menyetujui selisih shift',
      before: shift,
      after: updatedShift
    });

    return updatedShift;
  }

  /**
   * Rejects a shift discrepancy in the Owner Approval Workflow.
   * The shift stays CLOSED, but the discrepancy is NOT booked to the cash
   * book (no reconciliation FinanceEvent is created) and the cashier is not
   * charged — the Owner refuses to accept the reported figures. The
   * discrepancy remains visible as REJECTED with the Owner's notes, so the
   * cashier must recount / re-close with correct figures instead.
   */
  static async rejectShiftDiscrepancy(params: {
    shiftId: string;
    ownerUserId: string;
    ownerName: string;
    notes?: string;
  }): Promise<CashierShift> {
    const actor = await assertOwnerSession(
      params.ownerUserId,
      'Akses ditolak: Hanya Owner yang berwenang menolak selisih shift.'
    );

    const shift = await db.shifts.get(params.shiftId);
    if (!shift) throw new Error('Shift tidak ditemukan.');

    if (RESOLVED_DISCREPANCY_STATUSES.has(shift.discrepancyApprovalStatus || '')) {
      throw new Error('Selisih shift ini sudah selesai ditindaklanjuti sebelumnya.');
    }

    const timestamp = new Date().toISOString();
    const rejecterName = actor.name || params.ownerName;
    const resolutionNotes = params.notes?.trim() || 'Selisih ditolak Owner — angka tutup shift tidak diterima, hitung ulang kas.';
    const updatedShift: CashierShift = {
      ...shift,
      discrepancyApprovalStatus: 'REJECTED',
      discrepancyResolvedBy: rejecterName,
      discrepancyResolvedAt: timestamp,
      discrepancyResolutionNotes: resolutionNotes,
      endNotes: shift.endNotes
        ? `${shift.endNotes} | Ditolak Owner: ${resolutionNotes}`
        : `Ditolak Owner: ${resolutionNotes}`
    };

    await db.shifts.put(updatedShift);
    await cloudSetDoc('shifts', params.shiftId, updatedShift);

    const conflict = await db.conflicts
      .where('entityId')
      .equals(params.shiftId)
      .first();

    if (conflict) {
      await cloudUpdateDoc('conflicts', conflict.conflictId, {
        status: 'RESOLVED',
        resolvedBy: rejecterName,
        resolvedAt: timestamp,
        details: {
          ...conflict.details,
          resolution: 'REJECTED',
          notes: resolutionNotes
        }
      });
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: shift.deviceId,
      action: 'REJECT_SHIFT_DISCREPANCY',
      module: 'SHIFT',
      referenceId: params.shiftId,
      reason: resolutionNotes,
      before: shift,
      after: updatedShift
    });

    return updatedShift;
  }

  /**
   * Requests a manual investigation for a shift discrepancy in the Owner Approval Workflow.
   */
  static async requestManualInvestigation(params: {
    shiftId: string;
    ownerUserId: string;
    ownerName: string;
    investigationNotes: string;
  }): Promise<CashierShift> {
    const actor = await assertOwnerSession(
      params.ownerUserId,
      'Akses ditolak: Hanya Owner yang berwenang meminta investigasi selisih shift.'
    );

    const shift = await db.shifts.get(params.shiftId);
    if (!shift) throw new Error('Shift tidak ditemukan.');

    if (RESOLVED_DISCREPANCY_STATUSES.has(shift.discrepancyApprovalStatus || '')) {
      throw new Error('Selisih shift ini sudah selesai ditindaklanjuti sebelumnya.');
    }

    if (!params.investigationNotes?.trim()) {
      throw new Error('Instruksi / Catatan investigasi wajib diisi.');
    }

    const timestamp = new Date().toISOString();
    const requesterName = actor.name || params.ownerName;
    const updatedShift: CashierShift = {
      ...shift,
      discrepancyApprovalStatus: 'INVESTIGATION_REQUESTED',
      investigationNotes: params.investigationNotes.trim(),
      investigationRequestedBy: requesterName,
      investigationRequestedAt: timestamp
    };

    await db.shifts.put(updatedShift);
    await cloudSetDoc('shifts', params.shiftId, updatedShift);

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: shift.deviceId,
      action: 'REQUEST_SHIFT_INVESTIGATION',
      module: 'SHIFT',
      referenceId: params.shiftId,
      reason: params.investigationNotes.trim(),
      before: shift,
      after: updatedShift
    });

    return updatedShift;
  }

  /**
   * Resolves an unresolved cash discrepancy by charging it to the cashier as a staff debt / receivable.
   * Owner-confirmed policy: "Bebankan ke kasir atau catat piutang kasir".
   */
  static async resolveDiscrepancyToStaffReceivable(params: {
    shiftId: string;
    ownerUserId: string;
    dueDate?: string;
    notes?: string;
  }): Promise<{ shift: CashierShift; receivable: Receivable }> {
    const actor = await assertOwnerSession(
      params.ownerUserId,
      'Akses ditolak: Hanya Owner yang berwenang membebankan selisih kas ke kasir.'
    );
    const ownerUser = actor;

    const shift = await db.shifts.get(params.shiftId);
    if (!shift) throw new Error('Shift tidak ditemukan.');

    if (RESOLVED_DISCREPANCY_STATUSES.has(shift.discrepancyApprovalStatus || '') || shift.staffReceivableId) {
      throw new Error('Selisih shift ini sudah selesai ditindaklanjuti sebelumnya.');
    }

    const discrepancy = shift.discrepancy || 0;
    if (discrepancy >= 0) {
      throw new Error('Hanya selisih kas defisit (minus) yang dapat dibebankan ke kasir.');
    }
    const amountToCharge = Math.abs(discrepancy);

    const cashierUser = await db.users.get(shift.userId);
    const cashierName = cashierUser?.name || shift.userId;

    const timestamp = new Date().toISOString();

    // Find or create customer entity for this staff member
    let staffCustomer = await db.customers
      .filter(c => Boolean(c.name.toLowerCase() === `kasir - ${cashierName}`.toLowerCase() || (c.notes && c.notes.includes(shift.userId))))
      .first();

    if (!staffCustomer) {
      const customerId = uuidv4();
      staffCustomer = {
        customerId,
        name: `Kasir - ${cashierName}`,
        phone: (cashierUser as any)?.phone || '',
        notes: `Akun Piutang Karyawan / Kasir: ${cashierName} (ID: ${shift.userId})`,
        isReseller: false,
        creditLimit: 10000000,
        defaultDueDateDays: 30,
        loyaltyPoints: 0,
        status: 'ACTIVE',
        createdAt: timestamp,
        updatedAt: timestamp
      };
      await db.customers.add(staffCustomer);
      await cloudSetDoc('customers', customerId, staffCustomer);
    }

    // Default due date: +30 days local date or specified
    let targetDueDate = params.dueDate?.trim();
    if (!targetDueDate) {
      const d = new Date();
      d.setDate(d.getDate() + 30);
      targetDueDate = getLocalDateString(d);
    } else if (Number.isNaN(Date.parse(targetDueDate))) {
      throw new Error('Tanggal jatuh tempo tidak valid.');
    }

    const resolutionNotes = params.notes?.trim() || `Dibebankan ke kasir ${cashierName} atas selisih kas shift senilai Rp ${amountToCharge.toLocaleString()}`;

    // Create Receivable record classified explicitly as staff debt
    const receivableId = uuidv4();
    const staffReceivable: Receivable = {
      receivableId,
      transactionId: `SHIFT-${shift.shiftId.slice(-8).toUpperCase()}`,
      customerId: staffCustomer.customerId,
      totalAmount: amountToCharge,
      paidAmount: 0,
      remainingAmount: amountToCharge,
      dueDate: targetDueDate,
      status: 'OPEN',
      isStaffDebt: true,
      sourceType: 'SHIFT_DISCREPANCY',
      shiftId: shift.shiftId,
      notes: resolutionNotes,
      createdAt: timestamp
    };

    await db.receivables.add(staffReceivable);
    await cloudSetDoc('receivables', receivableId, staffReceivable);

    // The discrepancy was PENDING, so no reconciliation event was booked at
    // close time. The deficit is real cash short, so book it now that the
    // Owner accepts it as a charge to the cashier (the receivable is the
    // claim to recover it, the event is the cash-book adjustment).
    let reconciliationEventId = shift.reconciliationEventId;
    if (discrepancy !== 0 && !reconciliationEventId) {
      reconciliationEventId = await this.bookReconciliationEvent({
        shift,
        discrepancy,
        endTimestamp: timestamp,
        deviceId: shift.deviceId,
        actorUserId: actor.userId
      });
    }

    const updatedShift: CashierShift = {
      ...shift,
      discrepancyApprovalStatus: 'CHARGED_TO_CASHIER',
      discrepancyResolvedBy: ownerUser.name,
      discrepancyResolvedAt: timestamp,
      discrepancyResolutionNotes: resolutionNotes,
      reconciliationEventId,
      staffReceivableId: receivableId,
      endNotes: shift.endNotes 
        ? `${shift.endNotes} | Tanggungan Kasir: Rp ${amountToCharge.toLocaleString()} (${resolutionNotes})` 
        : `Tanggungan Kasir: Rp ${amountToCharge.toLocaleString()} (${resolutionNotes})`
    };

    await db.shifts.put(updatedShift);
    await cloudSetDoc('shifts', params.shiftId, updatedShift);

    // Resolve corresponding conflict in db.conflicts and sync
    const conflict = await db.conflicts
      .where('entityId')
      .equals(params.shiftId)
      .first();

    if (conflict) {
      await cloudUpdateDoc('conflicts', conflict.conflictId, {
        status: 'RESOLVED',
        resolvedBy: ownerUser.name,
        resolvedAt: timestamp,
        details: {
          ...conflict.details,
          resolution: 'CHARGED_TO_CASHIER',
          receivableId,
          notes: resolutionNotes
        }
      });
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: shift.deviceId,
      action: 'CHARGE_DISCREPANCY_TO_CASHIER',
      module: 'SHIFT',
      referenceId: params.shiftId,
      reason: resolutionNotes,
      before: shift,
      after: { updatedShift, receivableId }
    });

    return { shift: updatedShift, receivable: staffReceivable };
  }

  /**
   * Resolves a shift discrepancy by accepting it as a store operational expense/allowance (e.g., small coin rounding).
   */
  static async resolveDiscrepancyToStoreExpense(params: {
    shiftId: string;
    ownerUserId: string;
    notes?: string;
  }): Promise<CashierShift> {
    const actor = await assertOwnerSession(
      params.ownerUserId,
      'Akses ditolak: Hanya Owner yang berwenang menyetujui selisih sebagai beban toko.'
    );
    const ownerUser = actor;

    const shift = await db.shifts.get(params.shiftId);
    if (!shift) throw new Error('Shift tidak ditemukan.');

    if (RESOLVED_DISCREPANCY_STATUSES.has(shift.discrepancyApprovalStatus || '')) {
      throw new Error('Selisih shift ini sudah selesai ditindaklanjuti sebelumnya.');
    }

    const timestamp = new Date().toISOString();
    const resolutionNotes = params.notes?.trim() || 'Disetujui sebagai beban toleransi operasional / pembulatan toko';

    // The discrepancy was PENDING, so no reconciliation event was booked at
    // close time. Book it now that the Owner accepts the discrepancy as a
    // store expense.
    let reconciliationEventId = shift.reconciliationEventId;
    if ((shift.discrepancy || 0) !== 0 && !reconciliationEventId) {
      reconciliationEventId = await this.bookReconciliationEvent({
        shift,
        discrepancy: shift.discrepancy || 0,
        endTimestamp: timestamp,
        deviceId: shift.deviceId,
        actorUserId: actor.userId
      });
    }

    const updatedShift: CashierShift = {
      ...shift,
      discrepancyApprovalStatus: 'STORE_EXPENSE',
      discrepancyResolvedBy: ownerUser.name,
      discrepancyResolvedAt: timestamp,
      discrepancyResolutionNotes: resolutionNotes,
      reconciliationEventId,
      endNotes: shift.endNotes 
        ? `${shift.endNotes} | Beban Toko: ${resolutionNotes}` 
        : `Beban Toko: ${resolutionNotes}`
    };

    await db.shifts.put(updatedShift);
    await cloudSetDoc('shifts', params.shiftId, updatedShift);

    // Resolve corresponding conflict in db.conflicts and sync
    const conflict = await db.conflicts
      .where('entityId')
      .equals(params.shiftId)
      .first();

    if (conflict) {
      await cloudUpdateDoc('conflicts', conflict.conflictId, {
        status: 'RESOLVED',
        resolvedBy: ownerUser.name,
        resolvedAt: timestamp,
        details: {
          ...conflict.details,
          resolution: 'STORE_EXPENSE',
          notes: resolutionNotes
        }
      });
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: shift.deviceId,
      action: 'RESOLVE_DISCREPANCY_STORE_EXPENSE',
      module: 'SHIFT',
      referenceId: params.shiftId,
      reason: resolutionNotes,
      before: shift,
      after: updatedShift
    });

    return updatedShift;
  }

  static async closeShift(shiftId: string, actualCash: number, transactionCount?: number, notes?: string): Promise<void> {
    await this.clockOut({ shiftId, actualCash, transactionCount, notes });
  }

  /**
   * Retrieves current active shift.
   * If userId is provided, checks if the user has an active shift across ANY device,
   * attaching deviceId to the active shift if needed.
   */
  static async getCurrentShift(deviceId: string, userId?: string): Promise<CashierShift | undefined> {
    if (userId) {
      return db.shifts
        .where('status')
        .equals('OPEN')
        .filter(s => s.userId === userId)
        .first();
    }

    if (deviceId) {
      const deviceShift = await db.shifts
        .where('status')
        .equals('OPEN')
        .filter(s => Boolean(s.deviceId === deviceId || (s.deviceIds && s.deviceIds.includes(deviceId))))
        .first();

      if (deviceShift) return deviceShift;
    }

    return undefined;
  }

  static async getActiveShifts(): Promise<CashierShift[]> {
    return db.shifts
      .where('status')
      .equals('OPEN')
      .toArray();
  }

  /**
   * Returns the shiftId of the OPEN shift on a device (the cash-drawer shift),
   * or undefined when no shift is open. Never throws: callers use it only to
   * attribute ledger entries, so a lookup failure must not block the entry.
   */
  static async getActiveShiftId(deviceId?: string): Promise<string | undefined> {
    try {
      if (!deviceId) return undefined;
      const shift = await this.getCurrentShift(deviceId);
      return shift?.shiftId;
    } catch (err) {
      console.warn('Gagal membaca shift aktif untuk atribusi kas:', err);
      return undefined;
    }
  }
}
