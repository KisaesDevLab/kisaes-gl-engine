// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { z } from 'zod';
import { customValuesSchema } from './custom-fields.js';
import { itemOpeningSchema } from './inventory.js';
import { sortBySchema, sortDirSchema } from './list-view.js';
import { ITEM_TYPES } from '../types/items.js';

export const itemSortKeys = ['name', 'price', 'taxable', 'status'] as const;

const boolParam = z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean().optional());

// GET /items query. Parsed with zod like every other list (the route used
// to hand-read `is_active` while the client sent `isActive`, so the
// Active/Inactive select silently did nothing).
export const itemFiltersSchema = z.object({
  isActive: boolParam,
  // Item kind (U-39a item-kinds-sales-v1; inventory_part U-39b item-types-v1).
  itemType: z.enum(ITEM_TYPES).optional(),
  isTaxable: boolParam,
  search: z.string().optional(),
  sortBy: sortBySchema(itemSortKeys),
  sortDir: sortDirSchema.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

// Item kinds (U-39a, item-kinds-sales-v1): service (default), non_inventory,
// other_charge, discount, subtotal. A discount item takes discountPercent (a
// percent off, 0 < p <= 100, at most 4 places) or unitPrice (the amount off,
// 0 or more), not both; a subtotal item takes neither. Discount items are
// taxable unless isTaxable is false (a taxable discount reduces the taxable
// base, Q-P20t).
export const itemDiscountPercentSchema = z.string().trim()
  .regex(/^\d{1,3}(\.\d{1,4})?$/, 'A percent with at most 4 decimal places')
  .refine((v) => Number(v) > 0 && Number(v) <= 100, 'The discount percent must be above 0 and at most 100');

// Purchase side and inventory fields (U-39b, item-types-v1). Money and
// quantities are decimal strings, never JSON numbers: purchaseCost 0 or
// more with at most 4 places; reorderPoint 0 or more and reorderQuantity
// above 0, at most 4 places each (below 100,000,000).
export const itemPurchaseCostSchema = z.string().trim()
  .regex(/^\d{1,15}(\.\d{1,4})?$/, 'A cost of 0 or more with at most 4 decimal places');
export const itemQuantitySettingSchema = z.string().trim()
  .regex(/^\d{1,8}(\.\d{1,4})?$/, 'A quantity of 0 or more with at most 4 decimal places');
const purchaseFields = {
  purchaseDescription: z.string().max(4000).nullish(),
  purchaseCost: itemPurchaseCostSchema.nullish(),
  expenseAccountId: z.string().uuid().nullish(),
  preferredVendorId: z.string().uuid().nullish(),
  assetAccountId: z.string().uuid().nullish(),
  cogsAccountId: z.string().uuid().nullish(),
  reorderPoint: itemQuantitySettingSchema.nullish(),
  reorderQuantity: itemQuantitySettingSchema.nullish(),
  unitLabel: z.string().trim().max(10, 'A unit label has at most 10 characters').nullish(),
  // Units of measure (U-161, units-of-measure-v1): a unit set of the company
  // and the default purchase / sale units (units of that set; null = the
  // base unit). The set changes only while no line names the item (409
  // UNIT_IN_USE). unitLabel stays the display unit of an item without a set.
  unitSetId: z.string().uuid().nullish(),
  defaultPurchaseUnitId: z.string().uuid().nullish(),
  defaultSaleUnitId: z.string().uuid().nullish(),
  // Custom fields (custom-fields-v1): values keyed by field id; a key sent
  // sets or (null / "") clears that value, keys left out keep theirs.
  customValues: customValuesSchema.optional(),
  // Group items (item-groups-v1, U-339): a group's members in order, each an
  // item of the company (service, non_inventory, other_charge or
  // inventory_part; never a group, discount or subtotal) with its quantity
  // per one of the group (above 0, at most 4 places); 1 to 50 members, one
  // level. Sent on an edit, the list replaces the members. printMembers: the
  // default for a new sales line (print the members, or one line).
  members: z.array(z.object({
    itemId: z.string().uuid(),
    quantity: z.string().trim().regex(/^\d{1,8}(\.\d{1,4})?$/, 'A quantity above 0 with at most 4 decimal places')
      .refine((v) => Number(v) > 0, 'A member quantity must be above 0'),
  }).strict()).max(50).optional(),
  printMembers: z.boolean().optional(),
};

export const createItemSchema = z.object({
  name: z.string().min(1, 'Name is required').max(255),
  description: z.string().nullish(),
  itemType: z.enum(ITEM_TYPES).default('service'),
  unitPrice: z.string().nullish(),
  discountPercent: itemDiscountPercentSchema.nullish(),
  incomeAccountId: z.string().uuid(),
  isTaxable: z.boolean().default(true),
  // The item's sales tax code (U-147); null = from isTaxable.
  taxCodeId: z.string().uuid().nullish(),
  ...purchaseFields,
  // An inventory part's opening stock (U-159, inventory-adjust-v1, Q-P24h):
  // posted with the item as an inventory adjustment against Opening Balances.
  opening: itemOpeningSchema.optional(),
});

export const updateItemSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  description: z.string().nullish(),
  itemType: z.enum(ITEM_TYPES).optional(),
  unitPrice: z.string().nullish(),
  discountPercent: itemDiscountPercentSchema.nullish(),
  incomeAccountId: z.string().uuid().optional(),
  isTaxable: z.boolean().optional(),
  taxCodeId: z.string().uuid().nullish(),
  isActive: z.boolean().optional(),
  ...purchaseFields,
  // updatedAt as last read (item-types-v1): a mismatch is 409 STALE.
  expectedUpdatedAt: z.string().datetime({ offset: true }).optional(),
});

// CSV-import body for POST /items/import. The frontend reads the CSV
// client-side, parses each row into a partial item, and sends the array.
// `unitPrice` arrives as a string (decimal) since CSV values are textual.
export const itemsImportRowSchema = z.object({
  name: z.string().min(1).max(255),
  description: z.string().max(2000).optional(),
  unitPrice: z.string().max(40).optional(),
  incomeAccountName: z.string().max(255).optional(),
  isTaxable: z.boolean().optional(),
});

export const itemsImportSchema = z.object({
  items: z.array(itemsImportRowSchema).min(1).max(10_000),
});
export type ItemsImportInput = z.infer<typeof itemsImportSchema>;
