import { v4 as uuidv4 } from 'uuid';
import { db } from '../database';
import { cloudSetDoc, cloudUpdateDoc, firestoreDb } from '../firestore-realtime';
import type { FinanceEvent, Receivable, ReceivablePayment, MoneyStorageId } from '../types';
import { AuditEngine } from '../audit-engine';
import { assertOwnerSession, assertSessionRole } from '../utils/security-guard';
import { getLocalDateString, isFutureLocalDate } from '../utils/date-helper';
import { doc, getDoc } from 'firebase/firestore';

const VALID_STORAGES: ReadonlyArray<MoneyStorageId> = ['WARUNG', 'IKAN', 'UANG_DIGITAL', 'BUAH'];
const OWNER_ONLY_LEDGER_TYPES = new Set(['CAPITAL', 'PRIVE', 'INTERNAL_TRANSFER']);

export interface LedgerBalances {
  WARUNG: number;
  IKAN: number;
  UANG_DIGITAL: number;
  BUAH: number;
  TOTAL: number;
  [key: string]: number;
}

export interface RecordReceivablePaymentParams {
  cashierId: string;
  role?: string;
  deviceId: string;
  shiftId?: string;
  customerId: string;
  receivableId: string;
  amount: number;
  paymentMethodId: string;
  moneyStorageId: MoneyStorageId;
  paymentDate?: string;
  notes?: string;
  /**
   * Kunci idempotensi pembayaran. Satu uuid per alokasi/pembayaran;
   * retry dengan key yang sama mengembalikan hasil pembayaran yang sudah
   * ada, bukan membuat pembayaran ganda. Menggantikan guard duplikat
   * 5 detik. Bila tidak dikirim, dibuat di sini. Pemanggil boleh memakai
   * key deterministik (mis. bulkId + receivableId).
   */
  idempotencyKey?: string;
}

export interface RecordReceivablePaymentResult {
  financeEventId: string;
  paymentId: string;
  remainingAmount: number;
  status: 'PARTIAL' | 'PAID';
  storageBalanceAfter: number;
  balances: LedgerBalances;
  /** True bila hasil ini berasal dari pembayaran yang sudah tercatat sebelumnya (dedupe idempotencyKey). */
  deduped?: boolean;
}

export interface AddFinanceTransactionParams {
  amount: number;
  storageId: MoneyStorageId;
  direction?: 'IN' | 'OUT';
  referenceId: string;
  referenceType?: FinanceEvent['referenceType'];
  description?: string;
  userId: string;
  role?: string;
  deviceId: string;
  timestamp?: string;
  // Optional fields when settling a receivable simultaneously
  receivableId?: string;
  customerId?: string;
  paymentMethodId?: string;
  paymentDate?: string;
  shiftId?: string;
  notes?: string;
  /** Kunci idempotensi pembayaran; diteruskan ke recordReceivablePayment. */
  idempotencyKey?: string;
}

export class FinanceService {
  static assertValidStorage(storageId: MoneyStorageId): void {
    if (!VALID_STORAGES.includes(storageId)) {
      throw new Error(`Penyimpanan kas tidak valid: ${storageId}`);
    }
  }

  /**
   * Logs a transaction to the Finance Ledger with the given referenceId (e.g. receivable record),
   * and if receivableId is provided or referenceType === 'RECEIVABLE_PAYMENT', atomically updates
   * the receivable balance, payment history, and audit logs.
   */
  static async addTransaction(
    params: AddFinanceTransactionParams
  ): Promise<RecordReceivablePaymentResult> {
    const targetReceivableId = params.receivableId || params.referenceId;
    const isReceivableRef =
      Boolean(params.receivableId) ||
      params.referenceType === 'RECEIVABLE_PAYMENT' ||
      Boolean(await db.receivables.get(targetReceivableId));

    if (isReceivableRef) {
      let existingRec = await db.receivables.get(targetReceivableId);
      if (!existingRec && typeof navigator !== 'undefined' && navigator.onLine) {
        try {
          const snap = await getDoc(doc(firestoreDb, 'receivables', targetReceivableId));
          if (snap.exists()) existingRec = snap.data() as Receivable;
        } catch {
          // ignore
        }
      }
      if (existingRec) {
        return this.recordReceivablePayment({
          cashierId: params.userId,
          role: params.role,
          deviceId: params.deviceId,
          shiftId: params.shiftId,
          customerId: params.customerId || existingRec.customerId,
          receivableId: existingRec.receivableId,
          amount: params.amount,
          paymentMethodId: params.paymentMethodId || params.storageId,
          moneyStorageId: params.storageId,
          paymentDate: params.paymentDate || (params.timestamp ? params.timestamp.slice(0, 10) : undefined),
          notes: params.notes || params.description,
          idempotencyKey: params.idempotencyKey
        });
      }
      throw new Error(`Data piutang (${targetReceivableId}) tidak ditemukan.`);
    }

    const event = await this.recordLedgerEntry({
      amount: params.amount,
      storageId: params.storageId,
      direction: params.direction || 'IN',
      referenceId: params.referenceId,
      referenceType: params.referenceType || 'RECEIVABLE_PAYMENT',
      description: params.description || params.notes,
      userId: params.userId,
      role: params.role,
      deviceId: params.deviceId,
      shiftId: params.shiftId,
      timestamp: params.timestamp
    });

    const balances = await this.getLedgerBalances();
    return {
      financeEventId: event.financeEventId,
      paymentId: event.financeEventId,
      remainingAmount: 0,
      status: 'PAID',
      storageBalanceAfter: balances[params.storageId],
      balances
    };
  }

  /**
   * Computes current derived ledger balances across all money storages
   * (WARUNG, IKAN, UANG_DIGITAL, BUAH) directly from immutable FinanceEvent entries.
   * Non-cash events (e.g. POTONG_GAJI accounting markers) do not alter drawer cash balances.
   */
  static async getLedgerBalances(): Promise<LedgerBalances> {
    const allEvents = await db.financeEvents.toArray();
    const balances: LedgerBalances = {
      WARUNG: 0,
      IKAN: 0,
      UANG_DIGITAL: 0,
      BUAH: 0,
      TOTAL: 0
    };

    for (const event of allEvents) {
      if (event.isNonCash) continue;
      const amount = Number(event.amount || 0);
      if (!Number.isFinite(amount)) continue;
      if (event.direction === 'IN') {
        balances[event.storageId] = (balances[event.storageId] || 0) + amount;
      } else {
        balances[event.storageId] = (balances[event.storageId] || 0) - amount;
      }
    }

    balances.TOTAL =
      (balances.WARUNG || 0) +
      (balances.IKAN || 0) +
      (balances.UANG_DIGITAL || 0) +
      (balances.BUAH || 0);
    return balances;
  }

  /**
   * Records a general FinanceEvent entry, logs an audit entry, and queues for sync.
   */
  static async recordLedgerEntry(params: {
    amount: number;
    storageId: MoneyStorageId;
    direction: 'IN' | 'OUT';
    referenceId: string;
    referenceType: FinanceEvent['referenceType'];
    description?: string;
    userId: string;
    role?: string;
    deviceId: string;
    shiftId?: string;
    isNonCash?: boolean;
    timestamp?: string;
  }): Promise<FinanceEvent> {
    this.assertValidStorage(params.storageId);
    if (!Number.isFinite(params.amount) || params.amount <= 0) {
      throw new Error('Nominal transaksi kas harus lebih dari Rp 0');
    }

    const actor = OWNER_ONLY_LEDGER_TYPES.has(params.referenceType)
      ? await assertOwnerSession(
          params.userId,
          `Akses ditolak: Hanya Owner yang dapat mencatat transaksi ${params.referenceType}.`
        )
      : await assertSessionRole(['OWNER', 'KASIR'], params.userId);

    const effectiveTimestamp = params.timestamp || new Date().toISOString();
    const financeEventId = uuidv4();
    const financeEvent: FinanceEvent = {
      financeEventId,
      amount: params.amount,
      storageId: params.storageId,
      direction: params.direction,
      referenceId: params.referenceId,
      referenceType: params.referenceType,
      description: params.description,
      userId: actor.userId,
      deviceId: params.deviceId,
      ...(params.shiftId ? { shiftId: params.shiftId } : {}),
      ...(params.isNonCash ? { isNonCash: true } : {}),
      timestamp: effectiveTimestamp
    };

    await db.transaction('rw', [db.financeEvents, db.syncQueue], async () => {
      await cloudSetDoc('financeEvents', financeEventId, financeEvent);
    });

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId,
      action: `FINANCE_LEDGER_${params.direction}`,
      module: 'FINANCE',
      referenceId: financeEvent.financeEventId,
      reason: params.description || `${params.referenceType} (${params.direction})`,
      after: financeEvent
    });

    return financeEvent;
  }

  /**
   * Atomically transfers funds between two storages after verifying source balance and OWNER authorization.
   */
  static async transferBetweenStorages(params: {
    fromStorage: MoneyStorageId;
    toStorage: MoneyStorageId;
    amount: number;
    notes?: string;
    userId: string;
    deviceId: string;
  }): Promise<{ transferRef: string; outEvent: FinanceEvent; inEvent: FinanceEvent }> {
    this.assertValidStorage(params.fromStorage);
    this.assertValidStorage(params.toStorage);
    if (params.fromStorage === params.toStorage) {
      throw new Error('Kas asal dan kas tujuan tidak boleh sama.');
    }
    if (!Number.isFinite(params.amount) || params.amount <= 0) {
      throw new Error('Nominal transfer harus lebih dari Rp 0.');
    }

    const actor = await assertOwnerSession(
      params.userId,
      'Akses ditolak: Hanya Owner yang berwenang melakukan transfer antar kas.'
    );

    const balances = await this.getLedgerBalances();
    const available = balances[params.fromStorage] || 0;
    if (available < params.amount) {
      throw new Error(
        `Saldo ${params.fromStorage.replace('_', ' ')} (Rp ${available.toLocaleString()}) tidak mencukupi untuk transfer Rp ${params.amount.toLocaleString()}.`
      );
    }

    const timestamp = new Date().toISOString();
    const transferRef = `trf_${uuidv4().slice(0, 8)}`;
    const noteSuffix = params.notes?.trim() ? ` • ${params.notes.trim()}` : '';

    const outEvent: FinanceEvent = {
      financeEventId: uuidv4(),
      amount: params.amount,
      storageId: params.fromStorage,
      direction: 'OUT',
      referenceId: transferRef,
      referenceType: 'INTERNAL_TRANSFER',
      description: `Transfer Keluar ke ${params.toStorage.replace('_', ' ')}${noteSuffix}`,
      userId: actor.userId,
      deviceId: params.deviceId,
      timestamp
    };

    const inEvent: FinanceEvent = {
      financeEventId: uuidv4(),
      amount: params.amount,
      storageId: params.toStorage,
      direction: 'IN',
      referenceId: transferRef,
      referenceType: 'INTERNAL_TRANSFER',
      description: `Transfer Masuk dari ${params.fromStorage.replace('_', ' ')}${noteSuffix}`,
      userId: actor.userId,
      deviceId: params.deviceId,
      timestamp
    };

    await db.transaction('rw', [db.financeEvents, db.syncQueue], async () => {
      await cloudSetDoc('financeEvents', outEvent.financeEventId, outEvent);
      await cloudSetDoc('financeEvents', inEvent.financeEventId, inEvent);
    });

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId,
      action: 'FINANCE_INTERNAL_TRANSFER',
      module: 'FINANCE',
      referenceId: transferRef,
      reason: `Transfer Rp ${params.amount.toLocaleString()} (${params.fromStorage} -> ${params.toStorage})`,
      after: { transferRef, outEvent, inEvent }
    });

    return { transferRef, outEvent, inEvent };
  }

  /**
   * Cari pembayaran piutang yang sudah ada berdasarkan idempotencyKey
   * (Batch 2 Grup A). Cek tabel lokal dulu (index Dexie v15), lalu antrean sync.
   */
  private static async findPaymentByIdempotencyKey(idempotencyKey: string): Promise<ReceivablePayment | undefined> {
    try {
      const existing = await db.receivablePayments.where('idempotencyKey').equals(idempotencyKey).first();
      if (existing) return existing;
    } catch {
      // Index belum ada (DB lama sebelum migrasi v15): fallback scan.
      const existing = await db.receivablePayments
        .filter((p) => p.idempotencyKey === idempotencyKey)
        .first();
      if (existing) return existing;
    }
    const queued = await db.syncQueue
      .where('entityType')
      .equals('receivablePayments')
      .filter((q) => q.status !== 'SYNCED' && q.payload?.idempotencyKey === idempotencyKey)
      .first();
    return queued?.payload as ReceivablePayment | undefined;
  }

  /**
   * Susun hasil untuk retry idempoten: pembayaran yang sudah ada, dengan
   * sisa piutang & saldo kas terkini (bukan nilai saat pembayaran pertama).
   */
  private static async buildExistingPaymentResult(
    payment: ReceivablePayment
  ): Promise<RecordReceivablePaymentResult> {
    const balances = await this.getLedgerBalances();
    const currentRec = await db.receivables.get(payment.receivableId);
    const remainingAmount = currentRec ? currentRec.remainingAmount : 0;
    const status: 'PARTIAL' | 'PAID' = currentRec?.status === 'PAID' ? 'PAID' : 'PARTIAL';
    return {
      financeEventId: payment.financeEventId || payment.paymentId,
      paymentId: payment.paymentId,
      remainingAmount,
      status,
      storageBalanceAfter: balances[payment.moneyStorageId] ?? 0,
      balances
    };
  }

  /**
   * Atomically processes a debt/receivable repayment
   */
  static async recordReceivablePayment(
    params: RecordReceivablePaymentParams
  ): Promise<RecordReceivablePaymentResult> {
    this.assertValidStorage(params.moneyStorageId);
    if (!params.amount || !Number.isFinite(params.amount) || params.amount <= 0) {
      throw new Error('Nominal pembayaran harus lebih dari Rp 0');
    }

    const actor = await assertSessionRole(['OWNER', 'KASIR'], params.cashierId);

    let receivable = await db.receivables.get(params.receivableId);
    if (!receivable && typeof navigator !== 'undefined' && navigator.onLine) {
      try {
        const snap = await getDoc(doc(firestoreDb, 'receivables', params.receivableId));
        if (snap.exists()) {
          receivable = snap.data() as Receivable;
          await db.receivables.put(receivable);
        }
      } catch {
        // ignore fallback lookup error
      }
    }
    if (!receivable) {
      throw new Error('Data piutang tidak ditemukan');
    }

    // Idempotensi (Batch 2 Grup A): menggantikan guard duplikat 5 detik.
    // Retry dengan key yang sama mengembalikan hasil pembayaran yang sudah
    // ada — tanpa financeEvent/pembayaran ganda. Cek dilakukan SEBELUM guard
    // status/sisa piutang, karena retry yang sah justru datang setelah
    // piutang berkurang/lunas akibat pembayaran pertama. Pembayaran sah yang
    // berbeda (nominal sama, hari sama) HARUS memakai key berbeda; key yang
    // sama untuk dua pembayaran berbeda akan tertahan sebagai duplikat.
    const idempotencyKey = params.idempotencyKey?.trim() || uuidv4();
    const existingPayment = await this.findPaymentByIdempotencyKey(idempotencyKey);
    if (existingPayment) {
      return this.buildExistingPaymentResult(existingPayment);

    }

    if (receivable.status === 'VOIDED' || receivable.status === 'PAID' || receivable.remainingAmount <= 0) {
      throw new Error('Piutang ini sudah lunas atau dibatalkan.');
    }
    if (params.amount > receivable.remainingAmount) {
      throw new Error('Nominal pembayaran melebihi sisa tagihan piutang');
    }

    const now = new Date();
    let effectiveTimestamp = now.toISOString();
    const todayStr = getLocalDateString(now);

    if (params.paymentDate) {
      const cleanDateStr = params.paymentDate.trim().slice(0, 10);
      if (isFutureLocalDate(cleanDateStr)) {
        throw new Error('Tanggal pembayaran tidak boleh di masa depan.');
      }
      const createdDateStr = getLocalDateString(receivable.createdAt);
      if (cleanDateStr < createdDateStr) {
        throw new Error(`Tanggal pembayaran (${cleanDateStr}) tidak boleh sebelum tanggal nota (${createdDateStr}).`);
      }

      const parsedDate = new Date(
        params.paymentDate.includes('T') ? params.paymentDate : `${cleanDateStr}T00:00:00`
      );
      if (Number.isNaN(parsedDate.getTime())) {
        throw new Error('Format tanggal pembayaran tidak valid.');
      }
      if (cleanDateStr !== todayStr) {
        parsedDate.setHours(now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds());
        effectiveTimestamp = parsedDate.toISOString();
      }
    }

    // (Guard duplikat 5 detik dihapus — digantikan cek idempotencyKey di atas, Batch 2 Grup A.)

    const customer = await db.customers.get(params.customerId);
    const tx = await db.transactions.get(receivable.transactionId);
    const receiptRef = tx?.receiptNumber || receivable.transactionId.slice(0, 8).toUpperCase();
    const customerLabel = customer?.name || 'Pelanggan';

    const paymentId = uuidv4();
    // Nilai awal dari snapshot pra-transaksi (dipakai membangun deskripsi
    // sementara); nilai FINAL dihitung ulang dari record fresh DI DALAM
    // db.transaction di bawah — snapshot ini bisa basi bila dua pembayaran
    // atas piutang yang sama berjalan bersamaan.
    let newPaidAmount = receivable.paidAmount + params.amount;
    let newRemainingAmount = Math.max(0, receivable.totalAmount - newPaidAmount);
    let newStatus: 'PARTIAL' | 'PAID' = newRemainingAmount <= 0 ? 'PAID' : 'PARTIAL';

    const defaultDesc = `${
      newRemainingAmount <= 0 ? 'Pelunasan' : 'Cicilan'
    } Piutang #${receiptRef} - ${customerLabel} (${params.paymentMethodId})`;
    const finalDescription = params.notes?.trim()
      ? `${defaultDesc} • Catatan: ${params.notes.trim()}`
      : defaultDesc;

    const financeEventId = uuidv4();
    const financeEvent: FinanceEvent = {
      financeEventId,
      amount: params.amount,
      storageId: params.moneyStorageId,
      direction: 'IN',
      referenceId: params.receivableId,
      referenceType: 'RECEIVABLE_PAYMENT',
      description: finalDescription,
      userId: actor.userId,
      deviceId: params.deviceId,
      ...(params.shiftId ? { shiftId: params.shiftId } : {}),
      timestamp: effectiveTimestamp,
      idempotencyKey: uuidv4()
    };

    const paymentRecord: ReceivablePayment = {
      paymentId,
      receivableId: params.receivableId,
      amount: params.amount,
      paymentMethodId: params.paymentMethodId,
      moneyStorageId: params.moneyStorageId,
      userId: actor.userId,
      deviceId: params.deviceId,
      ...(params.shiftId ? { shiftId: params.shiftId } : {}),
      financeEventId,
      timestamp: effectiveTimestamp,
      paymentDate: params.paymentDate?.trim().slice(0, 10) || todayStr,
      notes: params.notes?.trim() || undefined,
      idempotencyKey
    };

    const balancesBefore = await this.getLedgerBalances();
    const storageBalanceBefore = balancesBefore[params.moneyStorageId] || 0;
    const storageBalanceAfter = storageBalanceBefore + params.amount;

    // Cek ulang idempotency DI DALAM transaksi: dua percobaan bersamaan
    // dengan key yang sama bisa sama-sama lolos cek di luar tx; yang kalah
    // tidak menulis apa pun dan mengembalikan hasil pemenang.
    let racedDuplicate: ReceivablePayment | undefined;
    await db.transaction(
      'rw',
      [db.financeEvents, db.receivablePayments, db.receivables, db.syncQueue],
      async () => {
        racedDuplicate = await this.findPaymentByIdempotencyKey(idempotencyKey);
        if (racedDuplicate) return;

        // Baca-ulang + hitung DI DALAM transaksi: dua pembayaran bersamaan
        // atas piutang yang sama harus berurutan pada angka terkini, bukan
        // pada snapshot pra-transaksi (kalau tidak, pembayaran kedua
        // menimpa paidAmount/remainingAmount pembayaran pertama).
        const freshRec = await db.receivables.get(params.receivableId);
        if (!freshRec) {
          throw new Error('Data piutang tidak ditemukan');
        }
        if (freshRec.status === 'VOIDED' || freshRec.status === 'PAID' || freshRec.remainingAmount <= 0) {
          throw new Error('Piutang ini sudah lunas atau dibatalkan.');
        }
        if (params.amount > freshRec.remainingAmount) {
          throw new Error('Nominal pembayaran melebihi sisa tagihan piutang terkini.');
        }
        newPaidAmount = freshRec.paidAmount + params.amount;
        newRemainingAmount = Math.max(0, freshRec.totalAmount - newPaidAmount);
        newStatus = newRemainingAmount <= 0 ? 'PAID' : 'PARTIAL';

        // Samakan label Pelunasan/Cicilan pada deskripsi dengan hasil
        // hitung dari record fresh.
        const freshDefaultDesc = `${
          newRemainingAmount <= 0 ? 'Pelunasan' : 'Cicilan'
        } Piutang #${receiptRef} - ${customerLabel} (${params.paymentMethodId})`;
        financeEvent.description = params.notes?.trim()
          ? `${freshDefaultDesc} • Catatan: ${params.notes.trim()}`
          : freshDefaultDesc;

        await cloudSetDoc('financeEvents', financeEventId, financeEvent, {
          idempotencyKey: financeEvent.idempotencyKey
        });
        await cloudSetDoc('receivablePayments', paymentId, paymentRecord, { idempotencyKey });
        await cloudUpdateDoc('receivables', params.receivableId, {
          paidAmount: newPaidAmount,
          remainingAmount: newRemainingAmount,
          status: newStatus,
          updatedAt: effectiveTimestamp
        });
      }
    );

    if (racedDuplicate) {
      return this.buildExistingPaymentResult(racedDuplicate);
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId,
      action: 'SETTLE_RECEIVABLE',
      module: 'RECEIVABLES',
      referenceId: params.receivableId,
      reason: finalDescription,
      after: {
        paymentId,
        financeEventId,
        amount: params.amount,
        paidAmount: newPaidAmount,
        remainingAmount: newRemainingAmount,
        status: newStatus
      }
    });

    const updatedBalances: LedgerBalances = {
      ...balancesBefore,
      [params.moneyStorageId]: storageBalanceAfter,
      TOTAL: balancesBefore.TOTAL + params.amount
    };

    return {
      financeEventId: financeEvent.financeEventId,
      paymentId,
      remainingAmount: newRemainingAmount,
      status: newStatus,
      storageBalanceAfter,
      balances: updatedBalances
    };
  }
}
