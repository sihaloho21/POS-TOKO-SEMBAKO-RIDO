import { v4 as uuidv4 } from 'uuid';
import { db } from '../database';
import type { Supplier } from '../types';
import { AuditEngine } from '../audit-engine';
import { cloudSetDoc, cloudUpdateDoc, cloudDeleteDoc } from '../firestore-realtime';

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
    const supplierId = uuidv4();
    const now = new Date().toISOString();

    const supplier: Supplier = {
      supplierId,
      name: params.name.trim(),
      phone: params.phone?.trim() || undefined,
      address: params.address?.trim() || undefined,
      notes: params.notes?.trim() || undefined,
      status: params.status || 'ACTIVE',
      createdAt: now,
      updatedAt: now,
    };

    // Save locally + queue instant Cloud Firestore sync
    await cloudSetDoc('suppliers', supplierId, supplier);

    // Audit trail
    await AuditEngine.log({
      userId: params.userId,
      role: 'OWNER',
      deviceId: params.deviceId || 'device-1',
      action: 'CREATE_SUPPLIER',
      module: 'SUPPLIERS',
      referenceId: supplierId,
      after: supplier,
      reason: `Menambahkan supplier baru: ${supplier.name}`,
    });

    return supplier;
  }

  static async updateSupplier(
    supplierId: string,
    updates: Partial<Omit<Supplier, 'supplierId' | 'createdAt'>>,
    userId: string,
    deviceId = 'device-1'
  ): Promise<Supplier> {
    const existing = await db.suppliers.get(supplierId);
    if (!existing) {
      throw new Error('Supplier tidak ditemukan');
    }

    const now = new Date().toISOString();
    const updated: Supplier = {
      ...existing,
      ...updates,
      updatedAt: now,
    };

    // Update locally + queue instant Cloud Firestore sync
    await cloudUpdateDoc('suppliers', supplierId, updated);

    // Audit log
    await AuditEngine.log({
      userId,
      role: 'OWNER',
      deviceId,
      action: 'UPDATE_SUPPLIER',
      module: 'SUPPLIERS',
      referenceId: supplierId,
      before: existing,
      after: updated,
      reason: `Memperbarui data supplier: ${updated.name}`,
    });

    return updated;
  }

  static async deleteSupplier(
    supplierId: string,
    userId: string,
    deviceId = 'device-1'
  ): Promise<{ deleted: boolean; deactivated: boolean; message: string }> {
    const existing = await db.suppliers.get(supplierId);
    if (!existing) {
      throw new Error('Supplier tidak ditemukan');
    }

    // Check if supplier has purchase transactions
    const purchaseCount = await db.purchases.where('supplierId').equals(supplierId).count();

    const now = new Date().toISOString();

    if (purchaseCount > 0) {
      // Cannot hard delete because of ledger integrity - deactivate instead
      await cloudUpdateDoc('suppliers', supplierId, {
        status: 'INACTIVE',
        updatedAt: now,
      });

      await AuditEngine.log({
        userId,
        role: 'OWNER',
        deviceId,
        action: 'DEACTIVATE_SUPPLIER',
        module: 'SUPPLIERS',
        referenceId: supplierId,
        reason: `Menonaktifkan supplier ${existing.name} (Memiliki riwayat ${purchaseCount} faktur pembelian)`,
      });

      return {
        deleted: false,
        deactivated: true,
        message: `Supplier "${existing.name}" memiliki ${purchaseCount} riwayat faktur pembelian, sehingga dinonaktifkan (status INACTIVE) untuk menjaga integritas pembukuan.`,
      };
    }

    // Hard delete safely if no purchase history exists
    await cloudDeleteDoc('suppliers', supplierId);

    await AuditEngine.log({
      userId,
      role: 'OWNER',
      deviceId,
      action: 'DELETE_SUPPLIER',
      module: 'SUPPLIERS',
      referenceId: supplierId,
      before: existing,
      reason: `Menghapus supplier ${existing.name}`,
    });

    return {
      deleted: true,
      deactivated: false,
      message: `Supplier "${existing.name}" berhasil dihapus.`,
    };
  }

  static async seedSampleSuppliersIfEmpty(_userId: string): Promise<boolean> {
    // Auto/sample seeding disabled: suppliers must be added manually by Admin/Owner
    return false;
  }
}
