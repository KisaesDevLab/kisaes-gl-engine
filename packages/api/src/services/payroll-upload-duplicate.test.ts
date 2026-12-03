// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// The upload-time "this file has been imported before" warning follows the
// same rule as the hard check at post time: a posted import of the same
// file for the same company. An upload abandoned before posting is not an
// import, so uploading the file again must not warn.

import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { companies, payrollImportSessions, payrollProviderTemplates } from '../db/schema/index.js';
import * as authService from './auth.service.js';
import * as importService from './payroll-import.service.js';
import { seedPayrollTemplates } from './payroll-templates.seed.js';

const tenantIds: string[] = [];
const files: string[] = [];

async function cleanTenant(tid: string) {
  await db.execute(sql`DELETE FROM payroll_import_rows WHERE session_id IN (SELECT id FROM payroll_import_sessions WHERE tenant_id = ${tid})`);
  await db.execute(sql`DELETE FROM payroll_import_errors WHERE session_id IN (SELECT id FROM payroll_import_sessions WHERE tenant_id = ${tid})`);
  for (const tbl of ['payroll_import_sessions', 'audit_log', 'accounts', 'companies']) {
    await db.execute(sql`DELETE FROM ${sql.identifier(tbl)} WHERE tenant_id = ${tid}`);
  }
  await db.execute(sql`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE tenant_id = ${tid})`);
  for (const tbl of ['user_permissions', 'user_tenant_access', 'users']) {
    await db.execute(sql`DELETE FROM ${sql.identifier(tbl)} WHERE tenant_id = ${tid}`);
  }
  await db.execute(sql`DELETE FROM tenants WHERE id = ${tid}`);
}

afterEach(async () => {
  while (files.length) { try { fs.unlinkSync(files.pop()!); } catch { /* already gone */ } }
  while (tenantIds.length) await cleanTenant(tenantIds.pop()!);
});

const CSV = 'Employee Name,Check Date,Gross Pay,Federal Income Tax,Net Pay\nSample Worker,2026-11-30,1000.00,100.00,900.00\n';

describe('payroll upload duplicate warning', () => {
  it('warns only when the same file was posted for the same company', async () => {
    const reg = await authService.register({
      email: `payroll-dup-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`, password: 'password123',
      displayName: 'Owner', companyName: 'Payroll Dup Co',
    });
    const tenantId = reg.user.tenantId;
    tenantIds.push(tenantId);
    const [company] = await db.select().from(companies).where(eq(companies.tenantId, tenantId)).limit(1);
    const [other] = await db.insert(companies).values({ tenantId, businessName: 'Second Co' }).returning();

    const upload = async (companyId: string) => {
      const r = await importService.uploadPayrollFile(tenantId, companyId,
        { buffer: Buffer.from(CSV), originalname: 'register.csv' }, undefined, {}, reg.user.id);
      if (r.session.filePath) files.push(r.session.filePath);
      return r;
    };

    const first = await upload(company!.id);
    expect(first.preview.isDuplicate).toBe(false);

    // Uploaded but never posted: a second upload is not a duplicate.
    expect((await upload(company!.id)).preview.isDuplicate).toBe(false);

    await db.update(payrollImportSessions).set({ status: 'posted' }).where(eq(payrollImportSessions.id, first.session.id));
    expect((await upload(company!.id)).preview.isDuplicate).toBe(true);

    // Posted for another company: not a duplicate here.
    expect((await upload(other!.id)).preview.isDuplicate).toBe(false);
  });

  it('a chosen template names the provider instead of the header guess', async () => {
    const reg = await authService.register({
      email: `payroll-tpl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`, password: 'password123',
      displayName: 'Owner', companyName: 'Payroll Template Co',
    });
    const tenantId = reg.user.tenantId;
    tenantIds.push(tenantId);
    const [company] = await db.select().from(companies).where(eq(companies.tenantId, tenantId)).limit(1);
    await seedPayrollTemplates();
    const [generic] = await db.select().from(payrollProviderTemplates)
      .where(and(eq(payrollProviderTemplates.providerKey, 'custom'), eq(payrollProviderTemplates.isSystem, true))).limit(1);

    // The standard column names match the Gusto signature.
    const csv = 'Employee Name,Check Date,Gross Pay,Federal Income Tax,Social Security (Employee),Net Pay\nSample Worker,2026-11-30,1000.00,100.00,62.00,838.00\n';
    const up = async (templateId?: string) => {
      const r = await importService.uploadPayrollFile(tenantId, company!.id,
        { buffer: Buffer.from(csv), originalname: 'register.csv' }, undefined, templateId ? { templateId } : {}, reg.user.id);
      if (r.session.filePath) files.push(r.session.filePath);
      return r;
    };
    expect((await up()).preview.detectedProvider).toBe('gusto');
    const chosen = await up(generic!.id);
    expect(chosen.preview.detectedProvider).toBeNull();
    expect(chosen.session.detectedProvider).toBeNull();
    expect(chosen.preview.importMode).toBe('employee_level');
  });
});
