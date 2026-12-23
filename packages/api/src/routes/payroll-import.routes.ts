// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { requireMaintenanceInLan } from '../desktop/maintenance.js';
import { Router, type Request } from 'express';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { transactions, payrollImportSessions } from '../db/schema/index.js';
import { idempotent } from '../middleware/idempotent.js';
import { closingPasswordLimiter } from '../middleware/closing-password-limiter.js';
import { lockContextMiddleware } from '../services/lock-context.js';
import { markIdempotencyNoop } from '../services/idempotency-context.js';
import { z } from 'zod';
import multer from 'multer';
import { authenticate } from '../middleware/auth.js';
import { requireResource } from '../middleware/permission.js';
import { companyContext, assertCompanyAccess, excludedCompanyIds } from '../middleware/company.js';
import { validate } from '../middleware/validate.js';
import { AppError } from '../utils/errors.js';
import {
  payrollUploadSchema,
  applyMappingSchema,
  saveTemplateSchema,
  updateTemplateSchema,
  saveDescriptionMapSchema,
  postChecksSchema,
  postCheckRegisterSchema,
  generateJeSchema,
  payrollSessionFiltersSchema,
  reversePayrollSchema,
  postPayrollSchema,
  accountMappingSaveSchema,
} from '@kis-books/shared';
import * as importService from '../services/payroll-import.service.js';
import * as validationService from '../services/payroll-validation.service.js';
import * as checkRegisterService from '../services/payroll-check-register.service.js';
import * as jeService from '../services/payroll-je.service.js';
import * as modeBService from '../services/payroll-modeb.service.js';

const uuidParam = z.string().uuid();

const PAYROLL_MIME_TYPES = [
  'text/csv',
  'text/plain',
  'text/tab-separated-values',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel',
];

// Zip-container and binary signatures we reject even if the extension or
// MIME claims CSV. Without this, a renamed `evil.exe` uploaded with a
// blank MIME was accepted by the extension-only fallback.
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]); // xlsx is a zip
const OLE_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0]); // xls
const PE_MAGIC = Buffer.from([0x4d, 0x5a]);              // Windows exe
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const MACHO_MAGICS = [
  Buffer.from([0xfe, 0xed, 0xfa, 0xce]),
  Buffer.from([0xfe, 0xed, 0xfa, 0xcf]),
  Buffer.from([0xcf, 0xfa, 0xed, 0xfe]),
  Buffer.from([0xca, 0xfe, 0xba, 0xbe]),
];

function startsWith(buf: Buffer, magic: Buffer): boolean {
  return buf.length >= magic.length && buf.subarray(0, magic.length).equals(magic);
}

function verifyPayrollContent(file: Express.Multer.File): void {
  const buf = file.buffer;
  const name = file.originalname.toLowerCase();
  const err = () => { throw new Error('Uploaded payroll file content does not match its declared type.'); };
  if (name.endsWith('.xlsx')) {
    if (!startsWith(buf, ZIP_MAGIC)) err();
    return;
  }
  if (name.endsWith('.xls')) {
    if (!startsWith(buf, OLE_MAGIC)) err();
    return;
  }
  // .csv / .tsv / .txt — no magic, so reject anything that's obviously a
  // binary executable or archive.
  if (
    startsWith(buf, ZIP_MAGIC) ||
    startsWith(buf, OLE_MAGIC) ||
    startsWith(buf, PE_MAGIC) ||
    startsWith(buf, ELF_MAGIC) ||
    MACHO_MAGICS.some((m) => startsWith(buf, m))
  ) err();
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (PAYROLL_MIME_TYPES.includes(file.mimetype)) {
      cb(null, true);
      return;
    }
    // Browsers occasionally send `application/octet-stream` for CSV
    // uploads — allow an extension fallback only in that case so that
    // an attacker can't bypass the MIME allowlist by claiming
    // something else (e.g. `application/x-msdownload`). The magic-byte
    // check in the handler rejects anything binary regardless.
    const permissiveMime = file.mimetype === 'application/octet-stream' || file.mimetype === '';
    const ext = file.originalname.toLowerCase();
    const allowedExt = ext.endsWith('.csv') || ext.endsWith('.tsv') || ext.endsWith('.xlsx') || ext.endsWith('.xls') || ext.endsWith('.txt');
    if (permissiveMime && allowedExt) {
      cb(null, true);
    } else {
      cb(new Error(`File type ${file.mimetype} is not allowed. Accepted: .csv, .tsv, .xlsx, .xls, .txt`));
    }
  },
});

export const payrollImportRouter = Router();
payrollImportRouter.use(authenticate);
payrollImportRouter.use(companyContext);
payrollImportRouter.use(requireResource('payroll_import'));

// Sessions span the tenant's companies. One of a company the user is
// excluded from (accountant_company_exclusions, the rule companyContext
// applies to X-Company-Id) does not exist for that user: every
// /sessions/:id route (read, map, validate, post, reverse, checks, delete)
// answers 404 "Import session not found", the answer for an unknown id.
// Mounted before the handlers, so it also runs before `idempotent`, whose
// replay reads the session. A session with no company is not restricted.
payrollImportRouter.use('/sessions/:id', async (req, _res, next) => {
  const parsed = uuidParam.safeParse(req.params['id']);
  // Not a uuid: left to the route (400 from its own parse, or no route).
  if (!parsed.success) { next(); return; }
  const excluded = await excludedCompanyIds(req);
  if (excluded.size === 0) { next(); return; }
  const [row] = await db.select({ companyId: payrollImportSessions.companyId }).from(payrollImportSessions)
    .where(and(eq(payrollImportSessions.tenantId, req.tenantId), eq(payrollImportSessions.id, parsed.data)))
    .limit(1);
  if (row?.companyId && excluded.has(row.companyId)) throw AppError.notFound('Import session not found');
  next();
});

// ── Upload ──
payrollImportRouter.post('/upload',
  upload.fields([
    { name: 'file', maxCount: 1 },
    { name: 'companionFile', maxCount: 1 },
  ]),
  async (req, res) => {
    const files = req.files as { [fieldname: string]: Express.Multer.File[] };
    const mainFile = files['file']?.[0];
    if (!mainFile) {
      res.status(400).json({ error: { message: 'No file uploaded' } });
      return;
    }

    try {
      verifyPayrollContent(mainFile);
    } catch (err: any) {
      res.status(400).json({ error: { message: err.message || 'Invalid upload' } });
      return;
    }

    // Validate body fields
    const opts = payrollUploadSchema.parse(req.body);
    // A company named in the form gets the same test as X-Company-Id: of
    // this tenant, and not one the user is excluded from (403 otherwise).
    if (opts.companyId) await assertCompanyAccess(req, opts.companyId);

    const companionFile = files['companionFile']?.[0];
    if (companionFile) {
      try {
        verifyPayrollContent(companionFile);
      } catch (err: any) {
        res.status(400).json({ error: { message: err.message || 'Invalid companion file' } });
        return;
      }
    }
    const result = await importService.uploadPayrollFile(
      req.tenantId,
      // Fall back to the company resolved by the companyContext middleware
      // (req.companyId). The raw multipart upload doesn't send X-Company-Id,
      // so opts.companyId is usually absent — without this fallback the
      // session is created with company_id = null and saveDescriptionMap
      // later 400s ("Session must have a company"), which silently blocks the
      // Payroll Relief (Mode B) mapping step.
      opts.companyId || req.companyId || undefined,
      { buffer: mainFile.buffer, originalname: mainFile.originalname },
      companionFile ? { buffer: companionFile.buffer, originalname: companionFile.originalname } : undefined,
      {
        templateId: opts.templateId,
        importMode: opts.importMode,
        payPeriodStart: opts.payPeriodStart,
        payPeriodEnd: opts.payPeriodEnd,
        checkDate: opts.checkDate,
      },
      req.userId,
    );

    // A check register uploaded on its own is the checks file itself.
    if (result.session?.importMode === 'check_register') {
      await checkRegisterService.storeCheckRegisterFile(
        req.tenantId,
        result.session.id,
        mainFile.buffer,
        mainFile.originalname,
      );
    }

    // Parse companion file (Mode B checks) if present
    if (companionFile && result.session) {
      await modeBService.parseAndStoreChecks(
        req.tenantId,
        result.session.id,
        companionFile.buffer,
        companionFile.originalname,
      );
    }

    res.status(201).json(result);
  },
);

// ── Preview ──
payrollImportRouter.get('/sessions/:id/preview', async (req, res) => {
  const sessionId = uuidParam.parse(req.params['id']);
  const preview = await importService.getPreview(req.tenantId, sessionId);
  res.json(preview);
});

// ── Apply Column Mapping (Mode A) ──
payrollImportRouter.post('/sessions/:id/apply-mapping', validate(applyMappingSchema), async (req, res) => {
  const sessionId = uuidParam.parse(req.params['id']);
  const result = await importService.applyMapping(req.tenantId, sessionId, req.body);
  res.json(result);
});

// ── Description Map (Mode B) ──
payrollImportRouter.get('/sessions/:id/description-map', async (req, res) => {
  const sessionId = uuidParam.parse(req.params['id']);
  const result = await importService.getDescriptionMap(req.tenantId, sessionId);
  res.json({ mappings: result });
});

payrollImportRouter.put('/sessions/:id/description-map', validate(saveDescriptionMapSchema), async (req, res) => {
  const sessionId = uuidParam.parse(req.params['id']);
  await importService.saveDescriptionMap(
    req.tenantId,
    sessionId,
    req.body.providerKey,
    req.body.mappings,
  );
  res.json({ success: true });
});

// ── Validate (dispatches Mode A vs Mode B) ──
payrollImportRouter.post('/sessions/:id/validate', async (req, res) => {
  const sessionId = uuidParam.parse(req.params['id']);
  const result = await validationService.dispatchValidation(req.tenantId, sessionId);
  res.json(result);
});

// ── Generate JE Preview ──
payrollImportRouter.post('/sessions/:id/generate-je', validate(generateJeSchema), async (req, res) => {
  const sessionId = uuidParam.parse(req.params['id']);
  const session = await importService.getSession(req.tenantId, sessionId);
  if (session.importMode === 'check_register') {
    throw AppError.badRequest('Check-register imports post as checks — use the check register step');
  }
  let result;
  if (session.importMode === 'prebuilt_je') {
    result = await modeBService.generateModeBJE(req.tenantId, sessionId);
  } else {
    result = await jeService.generateJE(req.tenantId, sessionId, req.body);
  }
  // previewToken (U-244): send it back on POST /post to refuse a changed preview.
  res.json({ ...result, previewToken: jeService.previewTokenOf(result.previews) });
});

// ── Post JE ──
// U-244/U-245 (payroll-import-post-v1): Idempotency-Key, then the closing
// password (closingPassword / overrideConfirmed, U-15), in the order the
// checks routes use. A replay without a stored body reads the session.
const readPosted = async (req: Request) => {
  const session = await importService.getSession(req.tenantId, uuidParam.parse(req.params['id']));
  const journalEntryIds = jeService.sessionEntryIds(session);
  return { journalEntryIds, count: journalEntryIds.length };
};

payrollImportRouter.post('/sessions/:id/post',  requireMaintenanceInLan(), idempotent({ successStatus: 200, replay: readPosted }),
  closingPasswordLimiter, lockContextMiddleware, validate(postPayrollSchema), async (req, res) => {
    const sessionId = uuidParam.parse(req.params['id']);
    const session = await importService.getSession(req.tenantId, sessionId);
    if (session.importMode === 'check_register') {
      throw AppError.badRequest('Check-register imports post as checks — use the check register step');
    }
    const { forcePost, aggregationMode, tagId, lineTags, departmentTagMap, previewToken, discardEmployeeDetail } = req.body;
    const tags = { tagId, lineTags };
    const opts = { previewToken, discardEmployeeDetail };
    let result;
    if (session.importMode === 'prebuilt_je') {
      // Mode B already carries a tag per description; departmentTagMap is ignored.
      result = await modeBService.postModeBJE(req.tenantId, sessionId, req.userId, forcePost, req.companyId, tags, opts);
    } else {
      result = await jeService.postJE(req.tenantId, sessionId, req.userId, forcePost, aggregationMode, req.companyId, tags, departmentTagMap, opts);
    }
    // The overlap prompt writes nothing: the key is not claimed, so the
    // confirmed retry (forcePost) may use a new key or the same one.
    if ('requiresConfirmation' in result) markIdempotencyNoop();
    res.json(result);
  });

// ── Reverse ──
const readReversed = async (req: Request) => {
  const session = await importService.getSession(req.tenantId, uuidParam.parse(req.params['id']));
  const ids = jeService.sessionEntryIds(session);
  const voided = ids.length > 0
    ? (await db.select({ id: transactions.id }).from(transactions)
        .where(and(eq(transactions.tenantId, req.tenantId), inArray(transactions.id, ids), eq(transactions.status, 'void')))).map(t => t.id)
    : [];
  return { reversed: voided.length, journalEntryIds: voided };
};

payrollImportRouter.post('/sessions/:id/reverse',  requireMaintenanceInLan(), idempotent({ successStatus: 200, replay: readReversed }),
  closingPasswordLimiter, lockContextMiddleware, validate(reversePayrollSchema), async (req, res) => {
    const sessionId = uuidParam.parse(req.params['id']);
    const result = await jeService.reverseJE(req.tenantId, sessionId, req.body.reason, req.userId);
    res.json(result);
  });
// ── Check Register (Mode B) ──
payrollImportRouter.get('/sessions/:id/checks', async (req, res) => {
  const sessionId = uuidParam.parse(req.params['id']);
  const result = await modeBService.getChecks(req.tenantId, sessionId);
  res.json({ checks: result });
});

// ── Check Register (standalone checks import) ──
payrollImportRouter.get('/sessions/:id/check-register', async (req, res) => {
  const sessionId = uuidParam.parse(req.params['id']);
  const result = await checkRegisterService.getCheckRegister(req.tenantId, sessionId);
  res.json(result);
});

payrollImportRouter.post('/sessions/:id/check-register/post',  requireMaintenanceInLan(), validate(postCheckRegisterSchema), async (req, res) => {
  const sessionId = uuidParam.parse(req.params['id']);
  const result = await checkRegisterService.postCheckRegister(req.tenantId, sessionId, req.body, req.userId, req.companyId);
  res.json(result);
});

payrollImportRouter.post('/sessions/:id/checks/post',  requireMaintenanceInLan(), validate(postChecksSchema), async (req, res) => {
  const sessionId = uuidParam.parse(req.params['id']);
  const result = await modeBService.postChecks(
    req.tenantId, sessionId, req.body.bankAccountId, req.body.clearingAccountId, req.body.checkIds, req.userId, req.companyId,
  );
  res.json(result);
});

// ── Templates ──
payrollImportRouter.get('/templates', async (req, res) => {
  const templates = await importService.listTemplates(req.tenantId);
  res.json({ templates });
});

payrollImportRouter.get('/templates/:id', async (req, res) => {
  const templateId = uuidParam.parse(req.params['id']);
  const template = await importService.getTemplate(req.tenantId, templateId);
  res.json({ template });
});

payrollImportRouter.post('/templates', validate(saveTemplateSchema), async (req, res) => {
  const template = await importService.createTemplate(req.tenantId, req.body);
  res.status(201).json({ template });
});

payrollImportRouter.put('/templates/:id', validate(updateTemplateSchema), async (req, res) => {
  const templateId = uuidParam.parse(req.params['id']);
  const template = await importService.updateTemplate(req.tenantId, templateId, req.body);
  res.json({ template });
});

payrollImportRouter.delete('/templates/:id', async (req, res) => {
  const templateId = uuidParam.parse(req.params['id']);
  await importService.deleteTemplate(req.tenantId, templateId);
  res.json({ success: true });
});

// ── Sessions List / Detail / Delete ──
payrollImportRouter.get('/sessions', async (req, res) => {
  const filters = payrollSessionFiltersSchema.parse(req.query);
  // Sessions of companies the user is excluded from are left out (rows and total).
  const result = await importService.listSessions(req.tenantId, filters, { excludeCompanyIds: await excludedCompanyIds(req) });
  res.json(result);
});

payrollImportRouter.get('/sessions/:id', async (req, res) => {
  const sessionId = uuidParam.parse(req.params['id']);
  const session = await importService.getSession(req.tenantId, sessionId);
  res.json({ session });
});

payrollImportRouter.delete('/sessions/:id', async (req, res) => {
  const sessionId = uuidParam.parse(req.params['id']);
  await importService.deleteSession(req.tenantId, sessionId, req.userId);
  res.json({ success: true });
});

// ── Account Mappings ──
// The company comes from the path, so it is tested as X-Company-Id is
// (assertCompanyAccess): of this tenant, user not excluded, else 403.
payrollImportRouter.get('/account-mappings/:companyId', async (req, res) => {
  const companyId = await assertCompanyAccess(req, uuidParam.parse(req.params['companyId']));
  const mappings = await importService.getAccountMappings(req.tenantId, companyId);
  res.json({ mappings });
});

payrollImportRouter.put('/account-mappings/:companyId', validate(accountMappingSaveSchema), async (req, res) => {
  const companyId = await assertCompanyAccess(req, uuidParam.parse(req.params['companyId']));
  await importService.saveAccountMappings(req.tenantId, companyId, req.body.mappings);
  res.json({ success: true });
});

payrollImportRouter.post('/account-mappings/:companyId/auto-map', async (req, res) => {
  const companyId = await assertCompanyAccess(req, uuidParam.parse(req.params['companyId']));
  const suggestions = await importService.autoMapAccounts(req.tenantId, companyId);
  res.json({ suggestions });
});
