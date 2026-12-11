import { v4 as uuidv4 } from 'uuid';
import { format } from 'date-fns';
import { db } from '@/core/database';
import type { PayrollRecord, BonusCategory, PayrollBonusItem, MoneyStorageId, FinanceEvent, Receivable, ReceivablePayment } from '@/core/types';
import { cloudSetDoc, cloudDeleteDoc, cloudUpdateDoc } from '@/core/firestore-realtime';
import { AuditEngine } from '@/core/audit-engine';
import { assertOwnerSession } from '@/core/utils/security-guard';
import { getLocalDateString, isFutureLocalDate } from '@/core/utils/date-helper';
import { FinanceService } from './finance-service';
import { StaffDebtService } from './staff-debt-service';
import { ShiftService } from './shift-service';

export const DEFAULT_BONUS_CATEGORIES: Array<{ name: string; description: string }> = [];

export class PayrollService {
  /**
   * Auto-seeding disabled: bonus categories are only created when explicitly input by Owner/Admin.
   */
  static async ensureDefaultBonusCategories(): Promise<void> {
    return;
  }

  /**
   * Get all active bonus categories for selection in forms
   */
  static async getActiveBonusCategories(): Promise<BonusCategory[]> {
    return await db.bonusCategories.filter(c => c.isActive).toArray();
  }

  /**
   * Get all bonus categories (including disabled ones) for management
   */
  static async getAllBonusCategories(): Promise<BonusCategory[]> {
    return await db.bonusCategories.toArray();
  }

  /**
   * Add or update a bonus category with Owner authorization and realtime Cloud Firestore sync
   */
  static async saveBonusCategory(
    cat: {
      id?: string;
      name: string;
      description?: string;
      isActive?: boolean;
    },
    callerUserId?: string
  ): Promise<string> {
    const actor = await assertOwnerSession(
      callerUserId,
      'Akses ditolak: Hanya Owner yang dapat mengelola kategori bonus.'
    );

    const trimmedName = (cat.name || '').trim();
    if (!trimmedName) {
      throw new Error('Nama kategori bonus wajib diisi.');
    }

    const existingAll = await db.bonusCategories.toArray();
    const duplicate = existingAll.find(
      c => c.id !== cat.id && c.name.trim().toLowerCase() === trimmedName.toLowerCase()
    );
    if (duplicate) {
      throw new Error(`Kategori bonus "${trimmedName}" sudah terdaftar.`);
    }

    const now = new Date().toISOString();
    const id = cat.id || `bonus-cat-${Date.now()}`;
    const existing = cat.id ? await db.bonusCategories.get(cat.id) : null;

    const data: BonusCategory = {
      id,
      name: trimmedName,
      description: cat.description?.trim() || '',
      isSystem: existing ? existing.isSystem : false,
      isActive: cat.isActive !== undefined ? cat.isActive : true,
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now
    };

    await cloudSetDoc('bonusCategories', id, data);

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: 'system',
      action: existing ? 'UPDATE_BONUS_CATEGORY' : 'CREATE_BONUS_CATEGORY',
      module: 'PAYROLL',
      referenceId: id,
      after: data
    });

    return id;
  }

  /**
   * Toggle category active state (Owner only)
   */
  static async toggleCategoryActive(id: string, callerUserId?: string): Promise<void> {
    const actor = await assertOwnerSession(
      callerUserId,
      'Akses ditolak: Hanya Owner yang dapat mengubah status kategori bonus.'
    );
    const cat = await db.bonusCategories.get(id);
    if (!cat) {
      throw new Error('Kategori bonus tidak ditemukan.');
    }
    const updatedAt = new Date().toISOString();
    const newActive = !cat.isActive;

    await cloudUpdateDoc('bonusCategories', id, {
      isActive: newActive,
      updatedAt
    });

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: 'system',
      action: 'TOGGLE_BONUS_CATEGORY',
      module: 'PAYROLL',
      referenceId: id,
      before: { isActive: cat.isActive },
      after: { isActive: newActive }
    });
  }

  /**
   * Delete category cleanly from Cloud & Local (Owner only, protected if referenced)
   */
  static async deleteCategory(id: string, callerUserId?: string): Promise<void> {
    const actor = await assertOwnerSession(
      callerUserId,
      'Akses ditolak: Hanya Owner yang dapat menghapus kategori bonus.'
    );
    const cat = await db.bonusCategories.get(id);
    if (!cat) return;
    if (cat.isSystem) {
      throw new Error('Kategori sistem bawaan tidak dapat dihapus. Nonaktifkan saja jika tidak dipakai.');
    }

    const usedInPayroll = await db.payrolls
      .filter(p => Array.isArray(p.bonuses) && p.bonuses.some(b => b.categoryId === id))
      .first();
    if (usedInPayroll) {
      throw new Error(
        `Kategori "${cat.name}" sudah digunakan pada riwayat penggajian. Nonaktifkan kategori agar riwayat tetap akurat.`
      );
    }

    await cloudDeleteDoc('bonusCategories', id);

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: 'system',
      action: 'DELETE_BONUS_CATEGORY',
      module: 'PAYROLL',
      referenceId: id,
      before: cat
    });
  }

  /**
   * Returns active (unpaid) staff kasbon receivables matching a staff userId.
   */
  static async getActiveStaffKasbonTotal(employeeId?: string): Promise<{
    totalRemaining: number;
    receivableIds: string[];
  }> {
    if (!employeeId) return { totalRemaining: 0, receivableIds: [] };
    const staffDebts = await StaffDebtService.getStaffDebts();
    const matching = staffDebts.filter(
      d =>
        d.cashierUser?.userId === employeeId &&
        d.status !== 'PAID' &&
        d.status !== 'VOIDED' &&
        d.remainingAmount > 0
    );
    return {
      totalRemaining: matching.reduce((sum, d) => sum + d.remainingAmount, 0),
      receivableIds: matching.map(d => d.receivable.receivableId)
    };
  }

  /**
   * Create a new payroll record with Owner verification, storage balance validation,
   * duplicate-period prevention, optional staff kasbon settlement, and Real-Time Cloud Firestore Sync.
   */
  static async createPayroll(params: {
    employeeId?: string;
    employeeName: string;
    periodMonth: number;
    periodYear: number;
    paymentDate: string;
    baseSalary: number;
    bonuses: PayrollBonusItem[];
    deductions: number;
    paymentMethod: 'CASH_WARUNG' | 'CASH_IKAN' | 'TRANSFER' | 'DIGITAL';
    notes?: string;
    isBackdated: boolean;
    affectCashBalance: boolean;
    settleStaffKasbon?: boolean;
    currentUserId: string;
    deviceId?: string;
  }): Promise<PayrollRecord> {
    const actor = await assertOwnerSession(
      params.currentUserId,
      'Akses Ditolak: Hanya Owner yang berwenang memproses penggajian karyawan.'
    );

    const trimmedName = (params.employeeName || '').trim();
    if (!trimmedName) {
      throw new Error('Nama karyawan wajib diisi.');
    }

    const periodMonth = Number(params.periodMonth);
    const periodYear = Number(params.periodYear);
    if (!Number.isInteger(periodMonth) || periodMonth < 1 || periodMonth > 12) {
      throw new Error('Bulan periode penggajian tidak valid (1-12).');
    }
    if (!Number.isInteger(periodYear) || periodYear < 2000 || periodYear > 2100) {
      throw new Error('Tahun periode penggajian tidak valid.');
    }

    if (params.employeeId) {
      const empUser = await db.users.get(params.employeeId);
      if (!empUser) {
        throw new Error('Data akun karyawan yang dipilih tidak ditemukan.');
      }
    }

    const baseSalary = Number(params.baseSalary);
    const deductions = Number(params.deductions) || 0;
    if (!Number.isFinite(baseSalary) || baseSalary < 0) {
      throw new Error('Nominal gaji pokok tidak boleh negatif.');
    }
    if (!Number.isFinite(deductions) || deductions < 0) {
      throw new Error('Nominal potongan/kasbon tidak boleh negatif.');
    }

    for (const b of params.bonuses || []) {
      const amt = Number(b.amount);
      if (!Number.isFinite(amt) || amt < 0) {
        throw new Error(`Nominal bonus "${b.categoryName}" tidak valid.`);
      }
    }

    const totalBonus = (params.bonuses || []).reduce((sum, b) => sum + (Number(b.amount) || 0), 0);
    if (baseSalary <= 0 && totalBonus <= 0) {
      throw new Error('Gaji pokok atau bonus harus memiliki nominal lebih dari Rp 0.');
    }

    if (deductions > baseSalary + totalBonus) {
      throw new Error('Nominal potongan tidak boleh melebihi total gaji pokok + bonus.');
    }

    const cleanPaymentDate = (params.paymentDate || '').trim().slice(0, 10) || getLocalDateString();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanPaymentDate) || Number.isNaN(Date.parse(`${cleanPaymentDate}T12:00:00`))) {
      throw new Error('Format tanggal pembayaran tidak valid.');
    }
    if (isFutureLocalDate(cleanPaymentDate)) {
      throw new Error('Tanggal pembayaran gaji tidak boleh di masa depan.');
    }

    // Duplicate period check per employee — WAJIB di dalam transaksi yang sama
    // (lihat blok db.transaction di bawah), bukan check-then-act di luar, agar
    // dua proses penggajian bersamaan tidak lolos berdua. Cek di sini dihapus.

    const now = new Date().toISOString();
    const payrollId = `pr-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const totalAmount = Math.max(0, baseSalary + totalBonus - deductions);

    // Map payment method accurately to cash vault storage
    let storageId: MoneyStorageId = 'WARUNG';
    if (params.paymentMethod === 'CASH_IKAN') {
      storageId = 'IKAN';
    } else if (params.paymentMethod === 'TRANSFER' || params.paymentMethod === 'DIGITAL') {
      storageId = 'UANG_DIGITAL';
    }

    if (params.affectCashBalance && totalAmount > 0) {
      const balances = await FinanceService.getLedgerBalances();
      const available = balances[storageId] || 0;
      if (available < totalAmount) {
        throw new Error(
          `Saldo ${storageId.replace('_', ' ')} (Rp ${available.toLocaleString('id-ID')}) tidak mencukupi untuk membayar gaji Rp ${totalAmount.toLocaleString('id-ID')}.`
        );
      }
    }

    // Pra-validasi pelunasan kasbon (baca saja, di luar transaksi). Otorisasi
    // Owner sudah diverifikasi melalui sesi Google terverifikasi (assertOwnerSession).
    // Hanya bila affectCashBalance true: arsip/backdated (affectCashBalance
    // false) tidak benar-benar membayar gaji, jadi tidak boleh melunasi
    // kasbon — dan tidak boleh gagal hanya karena karyawan tak punya kasbon.
    let staffDebts: Awaited<ReturnType<typeof StaffDebtService.getStaffDebts>> = [];
    if (params.settleStaffKasbon && params.affectCashBalance && deductions > 0) {
      if (!params.employeeId) {
        throw new Error('Pelunasan otomatis kasbon membutuhkan karyawan terdaftar.');
      }

      staffDebts = (await StaffDebtService.getStaffDebts())
        .filter(
          d =>
            d.cashierUser?.userId === params.employeeId &&
            d.status !== 'PAID' &&
            d.status !== 'VOIDED' &&
            d.remainingAmount > 0
        )
        .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

      const totalActiveKasbon = staffDebts.reduce((sum, d) => sum + d.remainingAmount, 0);
      if (totalActiveKasbon <= 0) {
        throw new Error(`Karyawan ${trimmedName} tidak memiliki sisa kasbon aktif untuk dipotong.`);
      }
      if (deductions > totalActiveKasbon) {
        throw new Error(
          `Nominal potongan kasbon (Rp ${deductions.toLocaleString('id-ID')}) melebihi total sisa kasbon aktif karyawan (Rp ${totalActiveKasbon.toLocaleString('id-ID')}).`
        );
      }
    }

    // Satu transaksi Dexie atomik: cek duplikat periode + cek saldo + pelunasan
    // kasbon (POTONG_GAJI) + kas keluar + record payroll. Gagal di satu langkah
    // membatalkan semuanya. Tulis lokal memakai cloudSetDoc/cloudUpdateDoc
    // langsung (tanpa transaksi sendiri); FinanceService.recordLedgerEntry dan
    // StaffDebtService.recordStaffKasbonPayment TIDAK dipanggil di sini karena
    // keduanya membuka db.transaction + AuditEngine.log sendiri. Audit tetap
    // dicatat setelah commit (AuditEngine memakai crypto.subtle).
    let financeEventId: string | undefined = undefined;
    let record: PayrollRecord | undefined = undefined;
    const pendingKasbonAudits: Array<{
      paymentId: string;
      financeEventId: string;
      amount: number;
      paidAmount: number;
      remainingAmount: number;
      status: 'PARTIAL' | 'PAID';
      receivableId: string;
      isFullSettlement: boolean;
    }> = [];

    // Shift aktif perangkat (bila ada) untuk atribusi kas keluar gaji.
    const payrollShiftId = await ShiftService.getActiveShiftId(params.deviceId || 'main-pos');

    await db.transaction(
      'rw',
      [db.payrolls, db.financeEvents, db.receivables, db.receivablePayments, db.shifts, db.syncQueue],
      async () => {
        // 1. Cek duplikat periode DI DALAM transaksi yang sama.
        const existingPeriod = await db.payrolls
          .filter(r => {
            if (r.periodMonth !== periodMonth || r.periodYear !== periodYear) return false;
            if (params.employeeId && r.employeeId) {
              return r.employeeId === params.employeeId;
            }
            return r.employeeName.trim().toLowerCase() === trimmedName.toLowerCase();
          })
          .first();
        if (existingPeriod) {
          throw new Error(
            `Penggajian untuk ${trimmedName} pada periode ${String(periodMonth).padStart(2, '0')}/${periodYear} sudah pernah dicatat.`
          );
        }

        // 2. Cek saldo ulang DI DALAM transaksi (saldo bisa berubah sejak cek awal).
        if (params.affectCashBalance && totalAmount > 0) {
          const balances = await FinanceService.getLedgerBalances();
          const available = balances[storageId] || 0;
          if (available < totalAmount) {
            throw new Error(
              `Saldo ${storageId.replace('_', ' ')} (Rp ${available.toLocaleString('id-ID')}) tidak mencukupi untuk membayar gaji Rp ${totalAmount.toLocaleString('id-ID')}.`
            );
          }
        }

        // 3. Pelunasan kasbon otomatis via POTONG_GAJI (inline).
        // Di-gate pada affectCashBalance: arsip/backdated (affectCashBalance
        // false) tidak mengeluarkan kas, jadi potongan gaji tidak boleh
        // melunasi kasbon — kasbon tetap berjalan dan dilunasi gaji
        // berikutnya yang benar-benar dibayar tunai.
        if (params.settleStaffKasbon && params.affectCashBalance && deductions > 0) {
          let remainingToAllocate = deductions;
          for (const debt of staffDebts) {
            if (remainingToAllocate <= 0) break;
            const fresh = await db.receivables.get(debt.receivable.receivableId);
            if (!fresh || fresh.status === 'PAID' || fresh.status === 'VOIDED' || fresh.remainingAmount <= 0) {
              continue;
            }
            const payAmt = Math.min(remainingToAllocate, fresh.remainingAmount);
            const newPaidAmount = fresh.paidAmount + payAmt;
            const newRemainingAmount = Math.max(0, fresh.totalAmount - newPaidAmount);
            const isFullSettlement = newRemainingAmount <= 0;
            const newStatus: 'PARTIAL' | 'PAID' = isFullSettlement ? 'PAID' : 'PARTIAL';

            const linkedShift = (await db.shifts.toArray()).find(
              s =>
                s.staffReceivableId === fresh.receivableId ||
                (fresh.shiftId && s.shiftId === fresh.shiftId) ||
                (s.shiftId && fresh.transactionId.includes(s.shiftId.slice(-8).toUpperCase()))
            );

            const paymentId = uuidv4();
            const kasbonFinanceEventId = uuidv4();
            const paymentRecord: ReceivablePayment = {
              paymentId,
              receivableId: fresh.receivableId,
              amount: payAmt,
              paymentMethodId: 'POTONG_GAJI',
              moneyStorageId: 'UANG_DIGITAL',
              userId: actor.userId,
              deviceId: params.deviceId || 'main-pos',
              ...(linkedShift ? { shiftId: linkedShift.shiftId } : {}),
              financeEventId: kasbonFinanceEventId,
              timestamp: now,
              paymentDate: cleanPaymentDate,
              notes: `Potong Gaji periode ${String(periodMonth).padStart(2, '0')}/${periodYear} (Ref Payroll #${payrollId.slice(-6).toUpperCase()})`
            };
            const kasbonFinanceEvent: FinanceEvent = {
              financeEventId: kasbonFinanceEventId,
              amount: payAmt,
              storageId: 'WARUNG',
              direction: 'OUT',
              referenceId: fresh.receivableId,
              referenceType: 'POTONG_GAJI',
              isNonCash: true,
              description: `Potong Gaji Kasbon Kasir #${fresh.transactionId}${
                linkedShift ? ` [Shift #${linkedShift.shiftId.slice(-6).toUpperCase()}]` : ''
              }`,
              userId: actor.userId,
              deviceId: params.deviceId || 'main-pos',
              ...(linkedShift ? { shiftId: linkedShift.shiftId } : {}),
              timestamp: now
            };

            await cloudUpdateDoc('receivables', fresh.receivableId, {
              paidAmount: newPaidAmount,
              remainingAmount: newRemainingAmount,
              status: newStatus,
              updatedAt: now
            });
            await cloudSetDoc('receivablePayments', paymentId, paymentRecord);
            await cloudSetDoc('financeEvents', kasbonFinanceEventId, kasbonFinanceEvent);

            if (linkedShift) {
              const shiftNote = `[${format(new Date(now), 'dd/MM/yyyy HH:mm')}] ${
                isFullSettlement ? 'LUNAS' : 'Cicilan'
              } Rp ${payAmt.toLocaleString()} (POTONG_GAJI)`;
              await cloudUpdateDoc('shifts', linkedShift.shiftId, {
                endNotes: linkedShift.endNotes ? `${linkedShift.endNotes} | ${shiftNote}` : shiftNote
              });
            }

            pendingKasbonAudits.push({
              paymentId,
              financeEventId: kasbonFinanceEventId,
              amount: payAmt,
              paidAmount: newPaidAmount,
              remainingAmount: newRemainingAmount,
              status: newStatus,
              receivableId: fresh.receivableId,
              isFullSettlement
            });
            remainingToAllocate -= payAmt;
          }
          if (remainingToAllocate > 0) {
            throw new Error(
              `Sisa kasbon aktif karyawan berubah saat pemrosesan (kurang Rp ${remainingToAllocate.toLocaleString('id-ID')}). Penggajian dibatalkan; silakan ulangi.`
            );
          }
        }

        // 4. Kas keluar penggajian (inline, meniru FinanceService.recordLedgerEntry).
        if (params.affectCashBalance && totalAmount > 0) {
          const eventTimestamp =
            cleanPaymentDate === getLocalDateString()
              ? now
              : new Date(`${cleanPaymentDate}T12:00:00`).toISOString();
          const financeEvent: FinanceEvent = {
            financeEventId: uuidv4(),
            amount: totalAmount,
            storageId,
            direction: 'OUT',
            referenceId: payrollId,
            referenceType: 'EXPENSE',
            description: `Penggajian ${trimmedName} (${periodMonth}/${periodYear}) - ${params.isBackdated ? 'Histori Lampau' : 'Reguler'} [${params.paymentMethod}]`,
            userId: actor.userId,
            deviceId: params.deviceId || 'main-pos',
            ...(payrollShiftId ? { shiftId: payrollShiftId } : {}),
            timestamp: eventTimestamp
          };
          await cloudSetDoc('financeEvents', financeEvent.financeEventId, financeEvent);
          financeEventId = financeEvent.financeEventId;
        }

        // 5. Record payroll.
        record = {
          id: payrollId,
          employeeId: params.employeeId,
          employeeName: trimmedName,
          periodMonth,
          periodYear,
          paymentDate: cleanPaymentDate,
          baseSalary,
          bonuses: (params.bonuses || []).map(b => ({
            categoryId: b.categoryId,
            categoryName: b.categoryName,
            amount: Number(b.amount) || 0,
            notes: b.notes?.trim()
          })),
          totalBonus,
          deductions,
          totalAmount,
          paymentMethod: params.paymentMethod,
          notes: params.notes?.trim(),
          isBackdated: Boolean(params.isBackdated),
          affectCashBalance: Boolean(params.affectCashBalance),
          financeEventId,
          createdBy: actor.userId,
          createdAt: now,
          updatedAt: now
        };
        await cloudSetDoc('payrolls', payrollId, record);
      }
    );

    // Post-commit: audit log (di luar transaksi).
    for (const ka of pendingKasbonAudits) {
      await AuditEngine.log({
        userId: actor.userId,
        role: actor.role,
        deviceId: params.deviceId || 'main-pos',
        action: ka.isFullSettlement ? 'FULL_SETTLE_STAFF_KASBON' : 'PARTIAL_REPAY_STAFF_KASBON',
        module: 'KASBON_MANAGEMENT',
        referenceId: ka.receivableId,
        after: {
          paymentId: ka.paymentId,
          financeEventId: ka.financeEventId,
          amount: ka.amount,
          paymentMethod: 'POTONG_GAJI',
          paidAmount: ka.paidAmount,
          remainingAmount: ka.remainingAmount,
          status: ka.status
        }

      });
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId || 'main-pos',
      action: 'CREATE_PAYROLL',
      module: 'PAYROLL',
      referenceId: payrollId,
      after: record
    });

    return record!;
  }


  /**
   * Delete a payroll record and roll back any associated financeEvent from both Cloud & Local.
   * Restricted to verified Owner session.
   */
  static async deletePayroll(payrollId: string, callerUserIdOrRole: string): Promise<void> {
    const actor = await assertOwnerSession(
      callerUserIdOrRole !== 'OWNER' ? callerUserIdOrRole : undefined,
      'Akses Ditolak: Hanya Owner yang diperbolehkan menghapus data penggajian.'
    );

    const record = await db.payrolls.get(payrollId);
    if (!record) {
      throw new Error('Data penggajian tidak ditemukan.');
    }

    // Pelunasan kasbon yang dibuat createPayroll TIDAK disimpan sebagai
    // referensi di PayrollRecord — satu-satunya tautan adalah catatan
    // "Ref Payroll #XXXXXX" pada ReceivablePayment POTONG_GAJI yang dibuat
    // langkah 3 createPayroll (payrollId.slice(-6).toUpperCase()). Cari
    // semua pembayaran itu agar bisa dibatalkan bersama record gaji.
    const payrollRef = `Ref Payroll #${payrollId.slice(-6).toUpperCase()}`;
    const kasbonPayments = await db.receivablePayments
      .filter(p => p.paymentMethodId === 'POTONG_GAJI' && Boolean(p.notes?.includes(payrollRef)))
      .toArray();

    // Satu transaksi Dexie atomik: batalkan pelunasan kasbon + hapus
    // finance event kas keluar gaji + hapus record payroll. Gagal di satu
    // langkah membatalkan semuanya (kasbon tidak setengah kembali).
    await db.transaction(
      'rw',
      [db.payrolls, db.financeEvents, db.receivables, db.receivablePayments, db.syncQueue],
      async () => {
        // 1. Batalkan tiap pelunasan kasbon dari gaji ini: kembalikan sisa
        //    kasbon (kurangi paidAmount sebesar pembayaran itu), lalu hapus
        //    payment + finance event POTONG_GAJI-nya.
        for (const payment of kasbonPayments) {
          const fresh = await db.receivables.get(payment.receivableId);
          if (fresh) {
            const restoredPaid = Math.max(0, fresh.paidAmount - payment.amount);
            const restoredRemaining = Math.max(0, fresh.totalAmount - restoredPaid);
            // Status dipulihkan dari angka; VOIDED/OVERDUE dipertahankan
            // (VOIDED terminal, OVERDUE tetap berlaku selama sisa > 0).
            const restoredStatus: Receivable['status'] =
              fresh.status === 'VOIDED' || fresh.status === 'OVERDUE'
                ? fresh.status
                : restoredRemaining <= 0
                  ? 'PAID'
                  : restoredPaid > 0
                    ? 'PARTIAL'
                    : 'OPEN';
            await cloudUpdateDoc('receivables', fresh.receivableId, {
              paidAmount: restoredPaid,
              remainingAmount: restoredRemaining,
              status: restoredStatus,
              updatedAt: new Date().toISOString()
            });
          }
          if (payment.financeEventId) {
            await cloudDeleteDoc('financeEvents', payment.financeEventId);
          }
          await cloudDeleteDoc('receivablePayments', payment.paymentId);
        }

        // 2. Hapus finance event kas keluar gaji (perilaku lama).
        if (record.financeEventId) {
          await cloudDeleteDoc('financeEvents', record.financeEventId);
        }

        // 3. Hapus record payroll.
        await cloudDeleteDoc('payrolls', payrollId);
      }
    );

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: 'system',
      action: 'DELETE_PAYROLL',
      module: 'PAYROLL',
      referenceId: payrollId,
      before: record
    });
  }

  /**
   * Get all registered active staff/users for dropdown selection
   */
  static async getRegisteredStaff(): Promise<Array<{ id: string; name: string; role: string }>> {
    const users = await db.users.filter(u => u.status !== 'INACTIVE').toArray();
    return users.map(u => ({ id: u.userId, name: u.name, role: u.role }));
  }

  /**
   * SINKRONISASI OTOMATIS BONUS KINERJA
   * Menghitung akumulasi bonus secara otomatis dari data transaksi riil (productType FISH/DIGITAL, shift kasir)
   * berdasarkan tanggal kalender lokal pada periode bulan & tahun yang dipilih.
   */
  static async calculateAutoBonuses(params: {
    employeeId?: string;
    employeeName?: string;
    periodMonth: number;
    periodYear: number;
  }): Promise<PayrollBonusItem[]> {
    const results: PayrollBonusItem[] = [];
    const padMonth = String(params.periodMonth).padStart(2, '0');
    const periodPrefix = `${params.periodYear}-${padMonth}`;

    try {
      let resolvedEmployeeId = (params.employeeId || '').trim();
      if (!resolvedEmployeeId && params.employeeName?.trim()) {
        const cleanTargetName = params.employeeName.trim().toLowerCase();
        const matchedUser = await db.users
          .filter(u => u.status !== 'INACTIVE' && (u.name || '').trim().toLowerCase() === cleanTargetName)
          .first();
        if (matchedUser) {
          resolvedEmployeeId = matchedUser.userId;
        }
      }

      // Never award entire store's transactions/shifts to an unlinked manual employee name
      if (!resolvedEmployeeId) {
        return results;
      }

      const products = await db.products.toArray();
      const productTypeMap = new Map(products.map(p => [p.productId, p.productType]));

      const transactions = await db.transactions
        .filter(t => {
          const ts = t.clientTimestamp || t.serverTimestamp || '';
          if (!ts) return false;
          const localDate = getLocalDateString(ts);
          const matchDate = localDate.startsWith(periodPrefix);
          const isCompleted = t.status === 'COMPLETED';
          if (!matchDate || !isCompleted || t.type === 'RETURN' || t.type === 'VOID') return false;

          return t.cashierId === resolvedEmployeeId;
        })
        .toArray();

      // 1A. Bonus Penjualan Ikan (2% dari omzet produk bertipe FISH atau storage IKAN)
      let fishTotal = 0;
      let fishTxCount = 0;

      for (const tx of transactions) {
        if (tx.moneyStorageId === 'IKAN') {
          fishTotal += tx.total || 0;
          fishTxCount++;
        } else if (Array.isArray(tx.items)) {
          let txHasFish = false;
          for (const item of tx.items) {
            if (productTypeMap.get(item.productId) === 'FISH') {
              fishTotal += item.subtotal || 0;
              txHasFish = true;
            }
          }
          if (txHasFish) fishTxCount++;
        }
      }

      if (fishTotal > 0) {
        const fishBonus = Math.min(fishTotal, Math.max(Math.round(fishTotal * 0.02), 25000));
        results.push({
          categoryId: 'bonus-cat-2',
          categoryName: 'Bonus Penjualan Ikan',
          amount: fishBonus,
          notes: `Otomatis: 2% dari total penjualan ikan Rp ${fishTotal.toLocaleString('id-ID')} (${fishTxCount} transaksi)`
        });
      }

      // 1B. Bonus Penjualan Digital (Rp 1.000 per transaksi digital/produk DIGITAL)
      const digitalTxList = transactions.filter(t =>
        t.type === 'DIGITAL_SERVICE' ||
        t.moneyStorageId === 'UANG_DIGITAL' ||
        (Array.isArray(t.items) && t.items.some(i => productTypeMap.get(i.productId) === 'DIGITAL'))
      );

      if (digitalTxList.length > 0) {
        const digitalBonus = digitalTxList.length * 1000;
        results.push({
          categoryId: 'bonus-cat-3',
          categoryName: 'Bonus Penjualan Digital',
          amount: digitalBonus,
          notes: `Otomatis: Komisi Rp 1.000 x ${digitalTxList.length} transaksi digital & PPOB`
        });
      }

      // 2. Shift kerja karyawan yang tuntas pada periode bulan lokal tersebut
      const shifts = await db.shifts
        .filter(s => {
          const sDate = s.startTime || '';
          if (!sDate) return false;
          const matchDate = getLocalDateString(sDate).startsWith(periodPrefix);
          const isClosed = s.status === 'CLOSED';
          if (!matchDate || !isClosed) return false;
          return s.userId === resolvedEmployeeId;
        })
        .toArray();

      if (shifts.length > 0) {
        const shiftBonus = shifts.length * 10000;
        results.push({
          categoryId: 'bonus-cat-4',
          categoryName: 'Bonus Disiplin',
          amount: shiftBonus,
          notes: `Otomatis: ${shifts.length} shift kerja terselesaikan dengan tertib & tuntas`
        });
      }
    } catch (err) {
      console.warn('Gagal menghitung otomatis bonus kinerja:', err);
    }

    return results;
  }
}

