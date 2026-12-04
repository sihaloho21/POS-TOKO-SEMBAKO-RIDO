import { v4 as uuidv4 } from 'uuid';
import { db } from '../database';
import type { Supplier } from '../types';
import { AuditEngine } from '../audit-engine';
import { cloudSetDoc, cloudUpdateDoc, cloudDeleteDoc } from '../firestore-realtime';
import { assertOwnerSession, assertSessionRole } from '../utils/security-guard';

export class SupplierService {
  static async getAllSuppliers(): Promise<Supplier[]> {
    return await db.suppliers.toArray();
  }

  static async getSupplierById(supplierId: string): Promise<Supplier | undefined> {
    return await db.suppliers.get(supplierId);
  }

  static async createSupplier(params: {
    name: string;
    phone?: string;
    address?: string;
    notes?: string;
    status?: 'ACTIVE' | 'INACTIVE';
    userId: string;
    deviceId?: string;
  }): Promise<Supplier> {
    const actor = await assertSessionRole(
      ['OWNER', 'MANAGER'],
      params.userId,
      'Akses ditolak: Hanya Owner atau Manager yang dapat menambah supplier.'
    );

    const trimmedName = (params.name || '').trim();
    if (!trimmedName) {
      throw new Error('Nama supplier wajib diisi.');
    }

    const existingAll = await db.suppliers.toArray();
    const dup = existingAll.find(s => s.name.trim().toLowerCase() === trimmedName.toLowerCase());
    if (dup) {
      throw new Error(`Supplier dengan nama "${trimmedName}" sudah terdaftar.`);
    }

    const supplierId = uuidv4();
    const now = new Date().toISOString();

    const supplier: Supplier = {
      supplierId,
      name: trimmedName,
      phone: params.phone?.trim() || undefined,
      address: params.address?.trim() || undefined,
      notes: params.notes?.trim() || undefined,
      status: params.status || 'ACTIVE',
      createdAt: now,
      updatedAt: now
    };

    await cloudSetDoc('suppliers', supplierId, supplier);

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId || 'device-1',
      action: 'CREATE_SUPPLIER',
      module: 'SUPPLIERS',
      referenceId: supplierId,
      after: supplier,
      reason: `Menambahkan supplier baru: ${supplier.name}`
    });

    return supplier;
  }

  static async updateSupplier(
    supplierId: string,
    updates: Partial<Omit<Supplier, 'supplierId' | 'createdAt'>>,
    userId: string,
    deviceId = 'device-1'
  ): Promise<Supplier> {
    const actor = await assertSessionRole(
      ['OWNER', 'MANAGER'],
      userId,
      'Akses ditolak: Hanya Owner atau Manager yang dapat memperbarui data supplier.'
    );

    const existing = await db.suppliers.get(supplierId);
    if (!existing) {
      throw new Error('Supplier tidak ditemukan');
    }

    const nextName = updates.name !== undefined ? updates.name.trim() : existing.name;
    if (!nextName) {
      throw new Error('Nama supplier wajib diisi.');
    }

    const existingAll = await db.suppliers.toArray();
    const dup = existingAll.find(
      s => s.supplierId !== supplierId && s.name.trim().toLowerCase() === nextName.toLowerCase()
    );
    if (dup) {
      throw new Error(`Supplier dengan nama "${nextName}" sudah terdaftar.`);
    }

    const now = new Date().toISOString();
    const updated: Supplier = {
      ...existing,
      ...updates,
      name: nextName,
      updatedAt: now
    };

    await cloudUpdateDoc('suppliers', supplierId, updated);

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'UPDATE_SUPPLIER',
      module: 'SUPPLIERS',
      referenceId: supplierId,
      before: existing,
      after: updated,
      reason: `Memperbarui data supplier: ${updated.name}`
    });

    return updated;
  }

  static async deleteSupplier(
    supplierId: string,
    userId: string,
    deviceId = 'device-1'
  ): Promise<{ deleted: boolean; deactivated: boolean; message: string }> {
    const actor = await assertOwnerSession(
      userId,
      'Akses ditolak: Hanya Owner yang berwenang menghapus atau menonaktifkan supplier.'
    );

    const existing = await db.suppliers.get(supplierId);
    if (!existing) {
      throw new Error('Supplier tidak ditemukan');
    }

    const purchaseCount = await db.purchases.where('supplierId').equals(supplierId).count();
    const returnCount = await db.supplierReturns.where('supplierId').equals(supplierId).count();
    const consignmentCount = await db.consignmentItems.filter(c => c.supplierId === supplierId).count();
    const refTotal = purchaseCount + returnCount + consignmentCount;

    const now = new Date().toISOString();

    if (refTotal > 0) {
      await cloudUpdateDoc('suppliers', supplierId, {
        status: 'INACTIVE',
        updatedAt: now
      });

      await AuditEngine.log({
        userId: actor.userId,
        role: actor.role,
        deviceId,
        action: 'DEACTIVATE_SUPPLIER',
        module: 'SUPPLIERS',
        referenceId: supplierId,
        reason: `Menonaktifkan supplier ${existing.name} (Memiliki ${purchaseCount} faktur, ${returnCount} retur, ${consignmentCount} konsinyasi)`
      });

      return {
        deleted: false,
        deactivated: true,
        message: `Supplier "${existing.name}" memiliki riwayat transaksi terkait, sehingga dinonaktifkan (status INACTIVE) untuk menjaga integritas pembukuan.`
      };
    }

    await cloudDeleteDoc('suppliers', supplierId);

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'DELETE_SUPPLIER',
      module: 'SUPPLIERS',
      referenceId: supplierId,
      before: existing,
      reason: `Menghapus supplier ${existing.name}`
    });

    return {
      deleted: true,
      deactivated: false,
      message: `Supplier "${existing.name}" berhasil dihapus.`
    };
  }

  static async seedSampleSuppliersIfEmpty(_userId: string): Promise<boolean> {
    // Auto/sample seeding disabled: suppliers must be added manually by Admin/Owner
    return false;
  }
}

