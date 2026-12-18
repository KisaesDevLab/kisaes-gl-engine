// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { expectStamp } from '../services/stale-context.js';
import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import {
  createProjectSchema, updateProjectSchema, projectFiltersSchema,
  createProjectTypeSchema, updateProjectTypeSchema, projectTypeFiltersSchema,
} from '@kis-books/shared';
import { authenticate } from '../middleware/auth.js';
import { requireResource } from '../middleware/permission.js';
import { companyContext } from '../middleware/company.js';
import { validate } from '../middleware/validate.js';
import { describe } from '../middleware/describe.js';
import { idempotent } from '../middleware/idempotent.js';
import { AppError } from '../utils/errors.js';
import * as projectsService from '../services/projects.service.js';

// Projects (projects-v1; ClientLedger U-35). Projects and project types come
// under the contacts right (Q-P47ae): reading needs contacts read, changing
// them contacts write.
const idParams = z.object({ id: z.string().uuid() });

const projectShape = '{id, customerId, name, status (not_started | in_progress | on_hold | done), projectTypeId (or null), '
  + 'startDate, endDate (YYYY-MM-DD or null), description, isActive, importBatchId (the history import that made it, or null), companyId, createdAt, updatedAt}';
const projectRules = 'A name is unique per customer (case-insensitive; 409 PROJECT_NAME_IN_USE). Sales documents (invoice, sales receipt, '
  + 'credit memo) carry one projectId in the header, stamped on every line; other documents carry lines[].projectId on lines '
  + 'that name a customer. An inactive project is refused on new entries (400 PROJECT_INACTIVE); an edit or copy that keeps it is allowed.';

export const projectsRouter = Router();
projectsRouter.use(authenticate);
projectsRouter.use(requireResource('contacts'));
projectsRouter.use(companyContext);

// company-scope-v2: another company's project is 404 before the stamp precheck.
async function projectInCompany(req: Request, _res: Response, next: NextFunction) {
  if (idParams.safeParse(req.params).success) await projectsService.getById(req.tenantId, req.params['id']!, req.companyId);
  next();
}

projectsRouter.get('/', describe({
  summary: 'List projects',
  description: `projects-v1: {data: [${projectShape}], total} by name; inactive projects only with includeInactive=true. `
    + `Filters: customerId, status, projectTypeId, search (name contains). ${projectRules}`,
  query: projectFiltersSchema,
}), async (req, res) => {
  const parsed = projectFiltersSchema.safeParse(req.query);
  if (!parsed.success) throw AppError.badRequest(parsed.error.issues[0]?.message ?? 'Invalid query', 'VALIDATION_ERROR');
  res.json(await projectsService.list(req.tenantId, parsed.data, req.companyId));
});

projectsRouter.post('/', idempotent({ successStatus: 201 }), validate(createProjectSchema), describe({
  summary: 'Create a project',
  description: `projects-v1: response 201 {project: ${projectShape}}. customerId must be a customer of this company (400). `
    + `status defaults to in_progress. ${projectRules}`,
  body: createProjectSchema,
}), async (req, res) => {
  const project = await projectsService.create(req.tenantId, req.body, req.userId, req.companyId);
  res.status(201).json({ project });
});

projectsRouter.get('/:id', describe({
  summary: 'Get a project',
  description: `projects-v1: {project: ${projectShape}}; another company's is 404.`,
  params: idParams,
}), async (req, res) => {
  res.json({ project: await projectsService.getById(req.tenantId, req.params['id']!, req.companyId) });
});

projectsRouter.put('/:id', idempotent({
  successStatus: 200,
  replay: async (req) => ({ project: await projectsService.getById(req.tenantId, req.params['id']!, req.companyId) }),
}), projectInCompany, expectStamp('projects', 'id', { precheck: true }), validate(updateProjectSchema), describe({
  summary: 'Edit a project',
  description: 'projects-v1: omitted fields keep their values. A new customerId moves the project, only while no transaction, line '
    + 'or template names it (409 PROJECT_IN_USE: merge the customers instead). isActive false hides it from new entries; '
    + `entries that have it keep it. Response {project}. ${projectRules}`,
  body: updateProjectSchema,
  params: idParams,
}), async (req, res) => {
  res.json({ project: await projectsService.update(req.tenantId, req.params['id']!, req.body, req.userId, req.companyId) });
});

projectsRouter.delete('/:id', projectInCompany, expectStamp('projects', 'id', { precheck: true }), describe({
  summary: 'Delete a project',
  description: 'projects-v1: deletes a project nothing names; 409 PROJECT_IN_USE when a transaction, line or template does '
    + '(make it inactive instead). A saved report naming a deleted project shows it as missing. Response {message}.',
  params: idParams,
}), async (req, res) => {
  await projectsService.remove(req.tenantId, req.params['id']!, req.userId, req.companyId);
  res.json({ message: 'Deleted' });
});

// ── Project types (the company's list) ──────────────────────────────

const typeShape = '{id, name, sortOrder, isActive, companyId, createdAt, updatedAt}';

export const projectTypesRouter = Router();
projectTypesRouter.use(authenticate);
projectTypesRouter.use(requireResource('contacts'));
projectTypesRouter.use(companyContext);

async function typeInCompany(req: Request, _res: Response, next: NextFunction) {
  if (idParams.safeParse(req.params).success) await projectsService.getType(req.tenantId, req.params['id']!, req.companyId);
  next();
}

projectTypesRouter.get('/', describe({
  summary: 'List project types',
  description: `projects-v1: {data: [${typeShape}]} by sortOrder and name; inactive types only with includeInactive=true.`,
  query: projectTypeFiltersSchema,
}), async (req, res) => {
  const parsed = projectTypeFiltersSchema.safeParse(req.query);
  if (!parsed.success) throw AppError.badRequest(parsed.error.issues[0]?.message ?? 'Invalid query', 'VALIDATION_ERROR');
  res.json(await projectsService.listTypes(req.tenantId, parsed.data, req.companyId));
});

projectTypesRouter.post('/', idempotent({ successStatus: 201 }), validate(createProjectTypeSchema), describe({
  summary: 'Create a project type',
  description: `projects-v1: response 201 {projectType: ${typeShape}}. A name already used (case-insensitive) is 409 PROJECT_TYPE_NAME_IN_USE.`,
  body: createProjectTypeSchema,
}), async (req, res) => {
  const projectType = await projectsService.createType(req.tenantId, req.body, req.userId, req.companyId);
  res.status(201).json({ projectType });
});

projectTypesRouter.get('/:id', describe({
  summary: 'Get a project type',
  description: `projects-v1: {projectType: ${typeShape}}; another company's is 404.`,
  params: idParams,
}), async (req, res) => {
  res.json({ projectType: await projectsService.getType(req.tenantId, req.params['id']!, req.companyId) });
});

projectTypesRouter.put('/:id', idempotent({
  successStatus: 200,
  replay: async (req) => ({ projectType: await projectsService.getType(req.tenantId, req.params['id']!, req.companyId) }),
}), typeInCompany, expectStamp('project_types', 'id', { precheck: true }), validate(updateProjectTypeSchema), describe({
  summary: 'Edit a project type',
  description: 'projects-v1: omitted fields keep their values. Response {projectType}. Errors as create; 404 for another company\'s.',
  body: updateProjectTypeSchema,
  params: idParams,
}), async (req, res) => {
  res.json({ projectType: await projectsService.updateType(req.tenantId, req.params['id']!, req.body, req.userId, req.companyId) });
});

projectTypesRouter.delete('/:id', typeInCompany, expectStamp('project_types', 'id', { precheck: true }), describe({
  summary: 'Delete a project type',
  description: 'projects-v1: deletes a type no project uses; 409 PROJECT_TYPE_IN_USE otherwise (make it inactive instead). Response {message}.',
  params: idParams,
}), async (req, res) => {
  await projectsService.removeType(req.tenantId, req.params['id']!, req.userId, req.companyId);
  res.json({ message: 'Deleted' });
});
