// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { z } from 'zod';

// Projects (ClientLedger U-35, projects-v1). A customer's projects, each with
// a status, an optional type from the company's list, dates and an active
// flag. Sales documents (invoice, sales receipt, credit memo) carry one
// project in the header, stamped on every line; other documents carry a
// project per line on lines that name a customer.

export const PROJECT_STATUS_VALUES = ['not_started', 'in_progress', 'on_hold', 'done'] as const;
export type ProjectStatus = (typeof PROJECT_STATUS_VALUES)[number];

const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

export const createProjectSchema = z.object({
  customerId: z.string().uuid(),
  name: z.string().trim().min(1, 'Name is required').max(100),
  status: z.enum(PROJECT_STATUS_VALUES).optional(),
  projectTypeId: z.string().uuid().nullable().optional(),
  startDate: dateSchema.nullable().optional(),
  endDate: dateSchema.nullable().optional(),
  description: z.string().max(2000).nullable().optional(),
  isActive: z.boolean().optional(),
}).refine((v) => !v.startDate || !v.endDate || v.endDate >= v.startDate, { path: ['endDate'], message: 'The end date can’t be before the start date' });

/** Omitted fields keep their values. customerId moves the project (409 PROJECT_IN_USE when it is used). */
export const updateProjectSchema = z.object({
  customerId: z.string().uuid().optional(),
  name: z.string().trim().min(1).max(100).optional(),
  status: z.enum(PROJECT_STATUS_VALUES).optional(),
  projectTypeId: z.string().uuid().nullable().optional(),
  startDate: dateSchema.nullable().optional(),
  endDate: dateSchema.nullable().optional(),
  description: z.string().max(2000).nullable().optional(),
  isActive: z.boolean().optional(),
});

const boolParam = z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean().optional());

export const projectFiltersSchema = z.object({
  customerId: z.string().uuid().optional(),
  status: z.enum(PROJECT_STATUS_VALUES).optional(),
  projectTypeId: z.string().uuid().optional(),
  search: z.string().max(100).optional(),
  includeInactive: boolParam,
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

export const createProjectTypeSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(60),
  sortOrder: z.number().int().min(0).max(1000).optional(),
});

export const updateProjectTypeSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  sortOrder: z.number().int().min(0).max(1000).optional(),
  isActive: z.boolean().optional(),
});

export const projectTypeFiltersSchema = z.object({ includeInactive: boolParam });

/**
 * A line's project as sent: a uuid, null for none, or left out. Left out on
 * every line of an edit (and no projectsComplete) keeps the stored projects
 * on the lines that match (projects-v1 keep rule).
 */
export const lineProjectIdSchema = z.string().uuid().nullable().optional();

export type CreateProjectInput = z.infer<typeof createProjectSchema>;
export type UpdateProjectInput = z.infer<typeof updateProjectSchema>;
export type ProjectFilters = z.infer<typeof projectFiltersSchema>;
export type CreateProjectTypeInput = z.infer<typeof createProjectTypeSchema>;
export type UpdateProjectTypeInput = z.infer<typeof updateProjectTypeSchema>;
export type ProjectTypeFilters = z.infer<typeof projectTypeFiltersSchema>;
