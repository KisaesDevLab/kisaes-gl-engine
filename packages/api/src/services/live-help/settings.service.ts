// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Live Help: a firm's Help settings (Firm -> Help -> Settings). No row means
// Help is off with the defaults.

import { eq } from 'drizzle-orm';
import { LIVE_HELP_DEFAULTS, isLiveHelpOpen, type LiveHelpSettings } from '@kis-books/shared';
import { db } from '../../db/index.js';
import { firmHelpSettings } from '../../db/schema/index.js';
import { auditLog } from '../../middleware/audit.js';

export async function getSettings(firmId: string): Promise<{ settings: LiveHelpSettings; saved: boolean }> {
  const [row] = await db.select().from(firmHelpSettings).where(eq(firmHelpSettings.firmId, firmId)).limit(1);
  if (!row) return { settings: { ...LIVE_HELP_DEFAULTS }, saved: false };
  return {
    saved: true,
    settings: {
      enabled: row.enabled,
      timeZone: row.timeZone,
      weeklyHours: row.weeklyHours ?? {},
      closedDates: [...(row.closedDates ?? [])].sort(),
      contactPhone: row.contactPhone,
      contactEmail: row.contactEmail,
    },
  };
}

export async function saveSettings(firmId: string, input: LiveHelpSettings, userId: string): Promise<LiveHelpSettings> {
  const before = await getSettings(firmId);
  const values = {
    enabled: input.enabled,
    timeZone: input.timeZone,
    weeklyHours: input.weeklyHours,
    closedDates: [...new Set(input.closedDates)].sort(),
    contactPhone: input.contactPhone || null,
    contactEmail: input.contactEmail || null,
    updatedBy: userId,
    updatedAt: new Date(),
  };
  await db.insert(firmHelpSettings).values({ firmId, ...values })
    .onConflictDoUpdate({ target: firmHelpSettings.firmId, set: values });
  const after = await getSettings(firmId);
  await auditLog(firmId, 'update', 'firm_help_settings', firmId, before.saved ? before.settings : null, after.settings, userId);
  return after.settings;
}

/** Settings plus whether Help is open now, for the Firm -> Help header. */
export async function status(firmId: string, now: Date = new Date()): Promise<{ settings: LiveHelpSettings; saved: boolean; openNow: boolean }> {
  const { settings, saved } = await getSettings(firmId);
  return { settings, saved, openNow: isLiveHelpOpen(settings, now) };
}
