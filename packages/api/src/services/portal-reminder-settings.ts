// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// The two portal switches the reminder senders have to honour:
//
//   "Enable reminders"                 portal_settings_per_practice.reminders_enabled,
//                                      with a per-company override in
//                                      portal_settings_per_company.reminders_enabled
//                                      (NULL = follow the practice setting).
//   "Track when reminders are opened"  portal_settings_per_practice.open_tracking_enabled.
//
// Both were stored and shown on screen but no sender read them. The reader
// below is what the SCHEDULED scans use (unanswered questions, document
// requests, uncategorized transactions). One-off sends a person presses
// (first notice of a document request, Remind now, report notice, Send all)
// are not reminders in this sense and do not consult remindersEnabled.

import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { companies, portalSettingsPerCompany, portalSettingsPerPractice } from '../db/schema/index.js';

export interface ReminderSettingsReader {
  /** May scheduled reminders go out for this tenant (and company, when known)? */
  remindersEnabled(tenantId: string, companyId: string | null | undefined): Promise<boolean>;
  /** May emails carry the open-tracking pixel? */
  openTrackingEnabled(tenantId: string): Promise<boolean>;
}

/**
 * A reader with a cache that lives as long as the reader. Make one per scan
 * or dispatch run: one query per tenant and per company however many rows
 * the run looks at, and a changed setting takes effect on the next run.
 */
export function createReminderSettingsReader(): ReminderSettingsReader {
  const practice = new Map<string, Promise<{ remindersEnabled: boolean; openTrackingEnabled: boolean }>>();
  const company = new Map<string, Promise<boolean | null>>();

  const practiceFor = (tenantId: string) => {
    let p = practice.get(tenantId);
    if (!p) {
      p = db
        .select({
          remindersEnabled: portalSettingsPerPractice.remindersEnabled,
          openTrackingEnabled: portalSettingsPerPractice.openTrackingEnabled,
        })
        .from(portalSettingsPerPractice)
        .where(eq(portalSettingsPerPractice.tenantId, tenantId))
        .limit(1)
        // No row = never changed = the column defaults (both on).
        .then((rows) => rows[0] ?? { remindersEnabled: true, openTrackingEnabled: true });
      practice.set(tenantId, p);
    }
    return p;
  };

  const companyOverrideFor = (tenantId: string, companyId: string) => {
    const key = `${tenantId}|${companyId}`;
    let p = company.get(key);
    if (!p) {
      p = db
        .select({ remindersEnabled: portalSettingsPerCompany.remindersEnabled })
        .from(portalSettingsPerCompany)
        // The join keeps the read inside the tenant.
        .innerJoin(companies, eq(companies.id, portalSettingsPerCompany.companyId))
        .where(and(eq(portalSettingsPerCompany.companyId, companyId), eq(companies.tenantId, tenantId)))
        .limit(1)
        .then((rows) => rows[0]?.remindersEnabled ?? null);
      company.set(key, p);
    }
    return p;
  };

  return {
    async remindersEnabled(tenantId, companyId) {
      if (companyId) {
        const override = await companyOverrideFor(tenantId, companyId);
        if (override !== null) return override;
      }
      return (await practiceFor(tenantId)).remindersEnabled;
    },
    async openTrackingEnabled(tenantId) {
      return (await practiceFor(tenantId)).openTrackingEnabled;
    },
  };
}

/**
 * The 1x1 open-tracking image for an email, or nothing when the firm has
 * switched open tracking off. Click tracking on the portal link is separate
 * and stays.
 */
export function openTrackingPixelHtml(linkBase: string, sendId: string, enabled: boolean): string {
  if (!enabled) return '';
  return `<img src="${linkBase}/api/portal/track/${sendId}/open.gif" width="1" height="1" alt="" style="display:none">`;
}
