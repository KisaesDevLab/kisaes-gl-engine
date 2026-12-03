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
import { PayrollLineType } from '@kis-books/shared';
import { db } from '../db/index.js';
import { accounts, companies, payrollImportSessions, payrollProviderTemplates } from '../db/schema/index.js';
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

  it('Auto-Map fills withholdings and employer taxes from a single payroll liabilities account', async () => {
    const reg = await authService.register({
      email: `payroll-map-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`, password: 'password123',
      displayName: 'Owner', companyName: 'Payroll Map Co',
    });
    const tenantId = reg.user.tenantId;
    tenantIds.push(tenantId);
    const [company] = await db.select().from(companies).where(eq(companies.tenantId, tenantId)).limit(1);
    const mk = async (name: string, accountType: string, accountNumber: string) =>
      (await db.insert(accounts).values({ tenantId, companyId: company!.id, name, accountType, accountNumber }).returning())[0]!.id;
    // The default chart registration seeds: one "Payroll Liabilities"
    // account and one "Employee Wages and Taxes" expense.
    const byName = async (name: string) =>
      (await db.select().from(accounts).where(and(eq(accounts.tenantId, tenantId), eq(accounts.name, name))).limit(1))[0]!.id;
    const liab = await byName('Payroll Liabilities');
    const wages = await byName('Employee Wages and Taxes');
    void mk;

    const m = await importService.autoMapAccounts(tenantId, company!.id);
    expect(m[PayrollLineType.GROSS_WAGES_EXPENSE]).toBe(wages);
    expect(m[PayrollLineType.EMPLOYER_TAX_EXPENSE]).toBe(wages);
    for (const t of [PayrollLineType.FIT_PAYABLE, PayrollLineType.SIT_PAYABLE, PayrollLineType.SS_PAYABLE,
      PayrollLineType.MEDICARE_PAYABLE, PayrollLineType.FUTA_PAYABLE, PayrollLineType.SUTA_PAYABLE,
      PayrollLineType.HEALTH_INS_PAYABLE, PayrollLineType.RETIREMENT_PAYABLE, PayrollLineType.OTHER_TAX_PAYABLE]) {
      expect(m[t]).toBe(liab);
    }
  });

  it('Auto-Map keeps a specific payable account when there is one', async () => {
    const reg = await authService.register({
      email: `payroll-map2-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`, password: 'password123',
      displayName: 'Owner', companyName: 'Payroll Map Two Co',
    });
    const tenantId = reg.user.tenantId;
    tenantIds.push(tenantId);
    const [company] = await db.select().from(companies).where(eq(companies.tenantId, tenantId)).limit(1);
    const mk = async (name: string, accountType: string, accountNumber: string) =>
      (await db.insert(accounts).values({ tenantId, companyId: company!.id, name, accountType, accountNumber }).returning())[0]!.id;
    const liab = (await db.select().from(accounts).where(and(eq(accounts.tenantId, tenantId), eq(accounts.name, 'Payroll Liabilities'))).limit(1))[0]!.id;
    const fit = await mk('Federal Tax Payable', 'liability', '29410');
    const m = await importService.autoMapAccounts(tenantId, company!.id);
    expect(m[PayrollLineType.FIT_PAYABLE]).toBe(fit);
    expect(m[PayrollLineType.SIT_PAYABLE]).toBe(liab);
  });

  it('takes the pay period and check date from the rows when none was given at upload', async () => {
    const reg = await authService.register({
      email: `payroll-dates-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`, password: 'password123',
      displayName: 'Owner', companyName: 'Payroll Dates Co',
    });
    const tenantId = reg.user.tenantId;
    tenantIds.push(tenantId);
    const [company] = await db.select().from(companies).where(eq(companies.tenantId, tenantId)).limit(1);
    const csv = [
      'Name,Start,End,Paid,Gross,Net',
      'A Worker,2026-11-16,2026-11-30,2026-11-30,1000.00,900.00',
      'B Worker,2026-11-15,2026-11-29,2026-11-30,800.00,700.00',
    ].join('\n') + '\n';
    const mappings = {
      employee_name: { source: 'Name' }, pay_period_start: { source: 'Start' }, pay_period_end: { source: 'End' },
      check_date: { source: 'Paid' }, gross_pay: { source: 'Gross' }, net_pay: { source: 'Net' },
    };
    const up = async (options: { checkDate?: string }) => {
      const r = await importService.uploadPayrollFile(tenantId, company!.id,
        { buffer: Buffer.from(csv), originalname: 'dates.csv' }, undefined, options, reg.user.id);
      if (r.session.filePath) files.push(r.session.filePath);
      return r.session.id;
    };
    const sessionOf = async (id: string) => (await db.select().from(payrollImportSessions).where(eq(payrollImportSessions.id, id)))[0]!;

    const a = await up({});
    await importService.applyMapping(tenantId, a, { header_row: 0, data_start_row: 1, mappings });
    expect(await sessionOf(a)).toMatchObject({ payPeriodStart: '2026-11-15', payPeriodEnd: '2026-11-30', checkDate: '2026-11-30' });

    // A re-map refreshes dates that came from the rows.
    await importService.applyMapping(tenantId, a, { header_row: 0, data_start_row: 1, mappings: { ...mappings, check_date: { source: 'End' } } });
    expect((await sessionOf(a)).checkDate).toBeNull(); // two different dates in that column

    // A date typed at upload is kept.
    const b = await up({ checkDate: '2026-12-01' });
    await importService.applyMapping(tenantId, b, { header_row: 0, data_start_row: 1, mappings });
    expect(await sessionOf(b)).toMatchObject({ checkDate: '2026-12-01', payPeriodStart: '2026-11-15' });
  });
});

describe('payDatesFromRows', () => {
  it('takes the earliest start, the latest end, and a check date only when there is one', () => {
    expect(importService.payDatesFromRows([
      { pay_period_start: '2026-11-16', pay_period_end: '2026-11-30', check_date: '2026-11-30' },
      { pay_period_start: '2026-11-15', pay_period_end: '2026-11-29', check_date: '2026-11-30' },
    ])).toEqual({ payPeriodStart: '2026-11-15', payPeriodEnd: '2026-11-30', checkDate: '2026-11-30' });
    expect(importService.payDatesFromRows([{ check_date: '2026-11-15' }, { check_date: '2026-11-30' }]))
      .toEqual({ payPeriodStart: null, payPeriodEnd: null, checkDate: null });
    expect(importService.payDatesFromRows([{ check_date: '11/30/2026' }]).checkDate).toBeNull();
  });
});
