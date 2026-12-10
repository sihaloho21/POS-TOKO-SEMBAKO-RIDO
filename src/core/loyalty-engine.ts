import { db } from './database';
import type { LoyaltyEvent, Transaction, Customer, MemberTierConfig } from './types';
import { v4 as uuidv4 } from 'uuid';
import { LoyaltySettingsService, DEFAULT_LOYALTY_SETTINGS } from './services/loyalty-settings-service';
import { cloudSetDoc, cloudUpdateDoc } from './firestore-realtime';
import { assertSessionRole } from './utils/security-guard';
import { AuditEngine } from './audit-engine';

export interface CustomerLoyaltyStats {
  currentPoints: number;
  totalEarned: number;
  totalRedeemed: number;
  totalSpend: number;
  tier: string;
  tierId: string;
  tierDiscountPercent: number;
  tierColorScheme: string;
  nextTier: string | null;
  pointsToNextTier: number;
  spendToNextTier: number;
  progressPercent: number;
  tierPerks: string[];
  pointRedemptionValue: number;
  pointsRupiahValue: number;
  qualificationBasis: 'LIFETIME_POINTS' | 'LIFETIME_SPEND';
}

export class LoyaltyEngine {
  /**
   * Calculate loyalty points based on transaction total and dynamic settings.
   */
  static async calculatePoints(transaction: Transaction): Promise<number> {
    if (!transaction.customerId) return 0;
    const settings = await LoyaltySettingsService.getSettings();
    if (!settings.isEnabled) return 0;

    const customer = await db.customers.get(transaction.customerId);
    if (!customer) return 0;
    if (settings.excludeReseller && customer.isReseller) return 0;

    const pointsRatio = Math.max(1, settings.pointsPerAmount);
    const eligiblePaidAmount =
      transaction.paidAmount !== undefined
        ? Math.min(transaction.total, Math.max(0, Number(transaction.paidAmount)))
        : transaction.type === 'GAJIAN'
        ? 0
        : Math.max(0, transaction.total);
    return Math.floor(eligiblePaidAmount / pointsRatio);
  }

  /**
   * Calculate potential loyalty points preview from an amount directly.
   */
  static calculatePointsForAmount(
    amount: number,
    isReseller: boolean = false,
    pointsPerAmount: number = DEFAULT_LOYALTY_SETTINGS.pointsPerAmount,
    excludeReseller: boolean = true
  ): number {
    if (excludeReseller && isReseller) return 0;
    if (amount <= 0) return 0;
    const ratio = Math.max(1, pointsPerAmount);
    return Math.floor(amount / ratio);
  }

  /**
   * Record earn event when transaction is completed in POS.
   */
  static async recordEarnEvent(customerId: string, points: number, transactionId: string): Promise<void> {
    const cleanPoints = Math.floor(Number(points));
    if (!Number.isFinite(cleanPoints) || cleanPoints <= 0) return;

    const timestamp = new Date().toISOString();
    const event: LoyaltyEvent = {
      loyaltyEventId: uuidv4(),
      customerId,
      type: 'EARN',
      points: cleanPoints,
      referenceId: transactionId,
      referenceType: 'TRANSACTION',
      timestamp
    };

    const customer = await db.customers.get(customerId);
    await db.transaction('rw', [db.loyaltyEvents, db.customers, db.syncQueue], async () => {
      await cloudSetDoc('loyaltyEvents', event.loyaltyEventId, event);
      if (customer) {
        const newTotal = (customer.loyaltyPoints || 0) + cleanPoints;
        await cloudUpdateDoc('customers', customerId, {
          loyaltyPoints: newTotal,
          updatedAt: timestamp
        });
      }
    });
  }

  /**
   * Record reversal event when a transaction is refunded/returned.
   */
  static async recordReversalEvent(customerId: string, points: number, transactionId: string): Promise<void> {
    const cleanPoints = Math.floor(Number(points));
    if (!Number.isFinite(cleanPoints) || cleanPoints <= 0) return;

    const timestamp = new Date().toISOString();
    const event: LoyaltyEvent = {
      loyaltyEventId: uuidv4(),
      customerId,
      type: 'REVERSAL',
      points: -cleanPoints,
      referenceId: transactionId,
      referenceType: 'TRANSACTION',
      timestamp
    };

    const customer = await db.customers.get(customerId);
    await db.transaction('rw', [db.loyaltyEvents, db.customers, db.syncQueue], async () => {
      await cloudSetDoc('loyaltyEvents', event.loyaltyEventId, event);
      if (customer) {
        const newTotal = Math.max(0, (customer.loyaltyPoints || 0) - cleanPoints);
        await cloudUpdateDoc('customers', customerId, {
          loyaltyPoints: newTotal,
          updatedAt: timestamp
        });
      }
    });
  }

  /**
   * Record manual adjustment or point redemption by authorized staff or POS.
   *
   * Batch 3 Grup C: penukaran (REDEEM) wajib memenuhi
   * minRedemptionPoints dari pengaturan loyalitas — cek ini sebelumnya
   * hanya ada di UI POS, sehingga pemanggil lain bisa menukar di bawah
   * minimum. `bypassMinRedemption` hanya untuk koreksi saldo manual
   * oleh Owner di profil pelanggan (CustomerModal), bukan untuk
   * penukaran diskon; pemanggil penukaran diskon tidak boleh mengisinya.
   */
  static async recordAdjustmentEvent(params: {
    customerId: string;
    type: 'EARN' | 'REDEEM';
    points: number;
    reason: string;
    referenceId?: string;
    actorUserId?: string;
    deviceId?: string;
    bypassMinRedemption?: boolean;
  }): Promise<void> {
    const { customerId, type, points, reason, referenceId, actorUserId, deviceId } = params;
    const cleanPoints = Math.floor(Number(points));
    if (!Number.isFinite(cleanPoints) || cleanPoints <= 0) {
      throw new Error('Jumlah poin penyesuaian harus lebih besar dari 0.');
    }
    if (!reason || !reason.trim()) {
      throw new Error('Alasan / keterangan penyesuaian poin wajib diisi.');
    }

    if (type === 'REDEEM' && !params.bypassMinRedemption) {
      const settings = await LoyaltySettingsService.getSettings();
      if (cleanPoints < settings.minRedemptionPoints) {
        throw new Error(
          `Minimal penukaran poin adalah ${settings.minRedemptionPoints.toLocaleString()} Pts (diminta ${cleanPoints.toLocaleString()} Pts).`
        );
      }
    }

    const actor = await assertSessionRole(
      ['OWNER', 'MANAGER', 'KASIR'],
      actorUserId,
      'Akses ditolak: Anda harus login sebagai staf aktif untuk menyesuaikan poin loyalitas.'
    );

    const customer = await db.customers.get(customerId);
    if (!customer) {
      throw new Error('Pelanggan tidak ditemukan.');
    }

    const currentPoints = customer.loyaltyPoints || 0;
    if (type === 'REDEEM' && currentPoints < cleanPoints) {
      throw new Error(
        `Saldo poin tidak mencukupi (tersedia ${currentPoints.toLocaleString()} Pts, diminta ${cleanPoints.toLocaleString()} Pts).`
      );
    }

    const timestamp = new Date().toISOString();
    const eventPoints = type === 'EARN' ? cleanPoints : -cleanPoints;
    const newTotal = Math.max(0, currentPoints + eventPoints);

    const event: LoyaltyEvent = {
      loyaltyEventId: uuidv4(),
      customerId,
      type,
      points: eventPoints,
      referenceId: referenceId || `ADJ-${Date.now().toString().slice(-6)}`,
      referenceType: type === 'REDEEM' ? 'REDEEM' : 'ADJUSTMENT',
      timestamp,
      notes: reason.trim()
    };

    await db.transaction('rw', [db.loyaltyEvents, db.customers, db.syncQueue], async () => {
      await cloudSetDoc('loyaltyEvents', event.loyaltyEventId, event);
      await cloudUpdateDoc('customers', customerId, {
        loyaltyPoints: newTotal,
        updatedAt: timestamp
      });
    });

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: deviceId || 'system',
      action: type === 'REDEEM' ? 'LOYALTY_POINTS_REDEEMED' : 'LOYALTY_POINTS_ADJUSTED',
      module: 'CUSTOMERS',
      referenceId: event.loyaltyEventId,
      before: { customerId, loyaltyPoints: currentPoints },
      after: { customerId, loyaltyPoints: newTotal, delta: eventPoints, reason: reason.trim() }
    });
  }

  /**
   * Potong poin penukaran di DALAM transaksi Dexie pemanggil (dipakai
   * TransactionEngine.createSale — Batch 3 Grup C).
   *
   * Berbeda dari recordAdjustmentEvent, method ini TIDAK membuka
   * db.transaction sendiri dan TIDAK menulis audit log: pemanggil sudah
   * berada di dalam transaksi atomik (tabel loyaltyEvents, customers,
   * syncQueue tercakup) dan audit ditulis pemanggil setelah commit.
   * Saldo dibaca ulang di dalam transaksi, jadi dua checkout bersamaan
   * untuk pelanggan yang sama tidak bisa sama-sama lolos dari cek saldo
   * pra-transaksi. Bila saldo/minimum tidak terpenuhi, method ini throw
   * dan SELURUH penjualan (termasuk diskonnya) dibatalkan — tidak ada
   * lagi diskon gratis karena pemotongan gagal setelah penjualan.
   * `minRedemptionPoints` dikirim pemanggil (sudah dibaca sebelum
   * transaksi) agar method ini tidak membaca tabel settings di dalam
   * transaksi.
   */
  static async redeemPointsInTx(params: {
    customerId: string;
    points: number;
    transactionId: string;
    receiptNumber?: string;
    batchId?: string;
    timestamp: string;
    minRedemptionPoints: number;
  }): Promise<void> {
    const cleanPoints = Math.floor(Number(params.points));
    if (!Number.isFinite(cleanPoints) || cleanPoints <= 0) {
      throw new Error('Jumlah poin yang ditukar harus lebih besar dari 0.');
    }
    if (cleanPoints < params.minRedemptionPoints) {
      throw new Error(
        `Minimal penukaran poin adalah ${params.minRedemptionPoints.toLocaleString()} Pts (diminta ${cleanPoints.toLocaleString()} Pts). Penjualan dibatalkan.`
      );
    }
    const customer = await db.customers.get(params.customerId);
    if (!customer) {
      throw new Error('Pelanggan tidak ditemukan. Penjualan dibatalkan.');
    }
    const currentPoints = customer.loyaltyPoints || 0;
    if (currentPoints < cleanPoints) {
      throw new Error(
        `Saldo poin tidak mencukupi (tersedia ${currentPoints.toLocaleString()} Pts, diminta ${cleanPoints.toLocaleString()} Pts). Penjualan dibatalkan — diskon poin tidak diberikan.`
      );
    }

    const event: LoyaltyEvent = {
      loyaltyEventId: uuidv4(),
      customerId: params.customerId,
      type: 'REDEEM',
      points: -cleanPoints,
      referenceId: params.transactionId,
      referenceType: 'REDEEM',
      timestamp: params.timestamp,
      notes: `Tukar poin diskon belanja Nota #${params.receiptNumber || params.transactionId}`,
    };

    await cloudSetDoc('loyaltyEvents', event.loyaltyEventId, event, {
      ...(params.batchId ? { batchId: params.batchId } : {}),
    });
    await cloudUpdateDoc('customers', params.customerId, {
      loyaltyPoints: currentPoints - cleanPoints,
      updatedAt: params.timestamp,
    });
  }

  /**
   * Kembalikan poin yang dulu ditukar (REDEEM) ke saldo pelanggan,
   * di DALAM transaksi Dexie pemanggil (dipakai
   * TransactionEngine.processReturnOrVoid / processQuickRefund —
   * follow-up Batch 3: poin tukar hangus saat void/return).
   *
   * Pola sama seperti redeemPointsInTx: method ini TIDAK membuka
   * db.transaction sendiri dan TIDAK menulis audit log; pemanggil
   * sudah berada di dalam transaksi atomik (tabel loyaltyEvents,
   * customers, syncQueue, transactions tercakup) dan audit ditulis
   * pemanggil setelah commit. Bila transaksi pemanggil gagal,
   * pengembalian poin ikut rollback — poin tidak berubah.
   *
   * Event memakai tipe baru 'REFUND' (poin positif: poin kembali ke
   * saldo), BUKAN 'REDEEM' baru dan bukan 'REVERSAL': REVERSAL
   * membalik poin EARN (poin negatif, mengurangi totalEarned di
   * statistik), sedangkan REFUND membatalkan penukaran (mengurangi
   * totalRedeemed di statistik). 'REFUND' juga sudah ditambahkan ke
   * isValidLoyaltyEvent di firestore.rules/DRAFT_firestore.rules
   * agar event ini lolos sinkronisasi cloud.
   *
   * Mengembalikan jumlah poin yang benar-benar dikreditkan (0 bila
   * poin <= 0 atau pelanggan tidak ditemukan — pelanggan yang
   * terhapus tidak boleh menggagalkan void/return).
   */
  static async refundRedeemedPointsInTx(params: {
    customerId: string;
    points: number;
    transactionId: string;
    returnTransactionId?: string;
    receiptNumber?: string;
    batchId?: string;
    timestamp: string;
  }): Promise<number> {
    const cleanPoints = Math.floor(Number(params.points));
    if (!Number.isFinite(cleanPoints) || cleanPoints <= 0) return 0;

    const customer = await db.customers.get(params.customerId);
    if (!customer) return 0;

    const event: LoyaltyEvent = {
      loyaltyEventId: uuidv4(),
      customerId: params.customerId,
      type: 'REFUND',
      points: cleanPoints,
      referenceId: params.returnTransactionId || params.transactionId,
      referenceType: 'TRANSACTION',
      timestamp: params.timestamp,
      notes: `Pengembalian poin tukar (void/retur) Nota #${params.receiptNumber || params.transactionId}`,
    };

    await cloudSetDoc('loyaltyEvents', event.loyaltyEventId, event, {
      ...(params.batchId ? { batchId: params.batchId } : {}),
    });
    await cloudUpdateDoc('customers', params.customerId, {
      loyaltyPoints: (customer.loyaltyPoints || 0) + cleanPoints,
      updatedAt: params.timestamp,
    });
    return cleanPoints;
  }

  /**
   * Get full audit history of loyalty events for customer.
   */
  static async getHistory(customerId: string): Promise<LoyaltyEvent[]> {
    return db.loyaltyEvents
      .where('customerId')
      .equals(customerId)
      .reverse()
      .sortBy('timestamp');
  }

  /**
   * Get comprehensive customer loyalty statistics and tier level evaluated against dynamic settings.
   */
  static async getCustomerStats(customerId: string): Promise<CustomerLoyaltyStats> {
    const [customer, events, settings, transactions] = await Promise.all([
      db.customers.get(customerId),
      db.loyaltyEvents.where('customerId').equals(customerId).toArray(),
      LoyaltySettingsService.getSettings(),
      db.transactions.where('customerId').equals(customerId).toArray().catch(() =>
        db.transactions.filter(t => t.customerId === customerId).toArray()
      )
    ]);

    const currentPoints = customer?.loyaltyPoints || 0;
    let totalEarned = 0;
    let totalRedeemed = 0;

    for (const ev of events) {
      if (ev.type === 'EARN') {
        totalEarned += ev.points;
      } else if (ev.type === 'REVERSAL') {
        totalEarned = Math.max(0, totalEarned + ev.points);
      } else if (ev.type === 'REDEEM') {
        totalRedeemed += Math.abs(ev.points);
      } else if (ev.type === 'REFUND') {
        // Pengembalian poin tukar (void/retur): total yang "ditukar"
        // bersih berkurang, bukan total yang "diperoleh" bertambah.
        totalRedeemed = Math.max(0, totalRedeemed - Math.abs(ev.points));
      }
    }

    // Total net spend in completed sales (subtract returns)
    const totalSpend = Math.max(
      0,
      transactions
        .filter(tx => tx.status === 'COMPLETED')
        .reduce((sum, tx) => sum + (tx.type === 'RETURN' ? -(tx.total || 0) : (tx.total || 0)), 0)
    );

    // Score for tier qualification
    const qualificationScore = settings.qualificationBasis === 'LIFETIME_SPEND'
      ? totalSpend
      : Math.max(totalEarned, currentPoints);

    // Sort tiers by minThreshold ascending
    const sortedTiers = [...(settings.tiers || [])].sort((a, b) => a.minThreshold - b.minThreshold);

    // Find current tier
    let activeTier: MemberTierConfig = sortedTiers[0] || {
      id: 'tier-default',
      name: 'MEMBER',
      minThreshold: 0,
      discountPercent: 0,
      colorScheme: 'BRONZE',
      perks: ['Akses Promo Sembako']
    };
    let nextTierConfig: MemberTierConfig | null = null;

    for (let i = 0; i < sortedTiers.length; i++) {
      if (qualificationScore >= sortedTiers[i].minThreshold) {
        activeTier = sortedTiers[i];
        nextTierConfig = sortedTiers[i + 1] || null;
      } else {
        if (!nextTierConfig) nextTierConfig = sortedTiers[i];
        break;
      }
    }

    let pointsToNextTier = 0;
    let spendToNextTier = 0;
    let progressPercent = 100;

    if (nextTierConfig) {
      const currentTierThreshold = activeTier.minThreshold;
      const nextThreshold = nextTierConfig.minThreshold;
      const span = Math.max(1, nextThreshold - currentTierThreshold);
      const progressAmount = Math.max(0, qualificationScore - currentTierThreshold);

      progressPercent = Math.min(100, Math.max(0, Math.round((progressAmount / span) * 100)));

      if (settings.qualificationBasis === 'LIFETIME_SPEND') {
        spendToNextTier = Math.max(0, nextThreshold - qualificationScore);
        pointsToNextTier = Math.ceil(spendToNextTier / Math.max(1, settings.pointsPerAmount));
      } else {
        pointsToNextTier = Math.max(0, nextThreshold - qualificationScore);
        spendToNextTier = pointsToNextTier * Math.max(1, settings.pointsPerAmount);
      }
    }

    const pointsRupiahValue = currentPoints * settings.pointRedemptionValue;

    return {
      currentPoints,
      totalEarned,
      totalRedeemed,
      totalSpend,
      tier: activeTier.name,
      tierId: activeTier.id,
      tierDiscountPercent: activeTier.discountPercent || 0,
      tierColorScheme: activeTier.colorScheme || 'BRONZE',
      nextTier: nextTierConfig ? `${nextTierConfig.name} (${settings.qualificationBasis === 'LIFETIME_SPEND' ? `Rp ${nextTierConfig.minThreshold.toLocaleString()}` : `${nextTierConfig.minThreshold} Pts`})` : null,
      pointsToNextTier,
      spendToNextTier,
      progressPercent,
      tierPerks: activeTier.perks || [],
      pointRedemptionValue: settings.pointRedemptionValue,
      pointsRupiahValue,
      qualificationBasis: settings.qualificationBasis
    };
  }

  /**
   * Determine member tier discount applicable for customer during POS sale
   */
  static async getCustomerTierDiscount(customerId: string): Promise<{
    tierName: string;
    discountPercent: number;
    colorScheme: string;
  }> {
    const stats = await this.getCustomerStats(customerId);
    return {
      tierName: stats.tier,
      discountPercent: stats.tierDiscountPercent,
      colorScheme: stats.tierColorScheme
    };
  }
}
