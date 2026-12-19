// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Live Help (Build Plans/LIVE_HELP_PLAN.md): a client company's user asks
// their firm for help, and a firm staff member sees their MyBooks screen.
// The firm's Help settings, the request inputs, and the "open now?" check the
// API and the screens share.

import { z } from 'zod';

/** Re-alert staff when a request has waited this long. */
export const LIVE_HELP_REALERT_MINUTES = 3;
/** A request no one joins ends here, and the client is offered a callback. */
export const LIVE_HELP_EXPIRE_MINUTES = 10;
/** Help requests (the Firm → Help log) are deleted after this many days. */
export const LIVE_HELP_LOG_DAYS = 365;
/** A staff member plus one invited colleague. */
export const LIVE_HELP_MAX_VIEWERS = 2;
export const LIVE_HELP_NOTE_MAX = 500;

export const LIVE_HELP_DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
export type LiveHelpDay = (typeof LIVE_HELP_DAYS)[number];

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'A time like 08:30');

/** Closing may be 24:00: open until midnight. */
const closeHhmm = z.string().regex(/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/, 'A time like 17:30, or 24:00 for midnight');

export const liveHelpDayHoursSchema = z.object({ open: hhmm, close: closeHhmm })
  .refine((d) => d.open < d.close, { message: 'Closing time must be after opening time', path: ['close'] });
export type LiveHelpDayHours = z.infer<typeof liveHelpDayHoursSchema>;

/** A day left out is closed all day. */
export const liveHelpWeeklyHoursSchema = z.object({
  sun: liveHelpDayHoursSchema.optional(),
  mon: liveHelpDayHoursSchema.optional(),
  tue: liveHelpDayHoursSchema.optional(),
  wed: liveHelpDayHoursSchema.optional(),
  thu: liveHelpDayHoursSchema.optional(),
  fri: liveHelpDayHoursSchema.optional(),
  sat: liveHelpDayHoursSchema.optional(),
}).strict();
export type LiveHelpWeeklyHours = z.infer<typeof liveHelpWeeklyHoursSchema>;

function isCalendarDate(s: string): boolean {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const liveHelpSettingsSchema = z.object({
  enabled: z.boolean(),
  timeZone: z.string().min(1).max(64).refine(isTimeZone, 'Not a known time zone'),
  weeklyHours: liveHelpWeeklyHoursSchema,
  /** YYYY-MM-DD dates in the firm's time zone, Help closed all day. */
  closedDates: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'A date like 2026-12-24').refine(isCalendarDate, 'Not a real date')).max(366),
  contactPhone: z.string().trim().max(40).nullable(),
  contactEmail: z.string().trim().email().max(255).nullable(),
});
export type LiveHelpSettings = z.infer<typeof liveHelpSettingsSchema>;

export const LIVE_HELP_DEFAULTS: LiveHelpSettings = {
  enabled: false,
  timeZone: 'UTC',
  weeklyHours: {
    mon: { open: '09:00', close: '17:00' },
    tue: { open: '09:00', close: '17:00' },
    wed: { open: '09:00', close: '17:00' },
    thu: { open: '09:00', close: '17:00' },
    fri: { open: '09:00', close: '17:00' },
  },
  closedDates: [],
  contactPhone: null,
  contactEmail: null,
};

/** The firm's local date, weekday and HH:MM at an instant. */
export function liveHelpLocalTime(at: Date, timeZone: string): { date: string; day: LiveHelpDay; time: string } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(at);
  const get = (t: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === t)?.value ?? '';
  const day = get('weekday').slice(0, 3).toLowerCase() as LiveHelpDay;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, day, time: `${get('hour')}:${get('minute')}` };
}

/** Whether Help is open at an instant: on, not a closed date, inside the day's hours. */
export function isLiveHelpOpen(s: LiveHelpSettings, at: Date): boolean {
  if (!s.enabled) return false;
  const local = liveHelpLocalTime(at, s.timeZone);
  if (s.closedDates.includes(local.date)) return false;
  const hours = s.weeklyHours[local.day];
  return !!hours && local.time >= hours.open && local.time < hours.close;
}

/** Client: ask the firm for help. The page is a route pattern, never ids or a query. */
export const createHelpRequestSchema = z.object({
  pagePath: z.string().max(200).regex(/^\/[A-Za-z0-9/_:-]*$/, 'A route such as /banking/feed').optional(),
});
export type CreateHelpRequestInput = z.infer<typeof createHelpRequestSchema>;

export const helpCallbackSchema = z.object({
  note: z.string().trim().min(1).max(LIVE_HELP_NOTE_MAX),
});

export const helpInviteSchema = z.object({ userId: z.string().uuid() });

export const HELP_REQUEST_STATUSES = ['waiting', 'active', 'ended', 'expired', 'cancelled'] as const;
export type HelpRequestStatus = (typeof HELP_REQUEST_STATUSES)[number];

export const helpLogQuerySchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  tenantId: z.string().uuid().optional(),
  staffUserId: z.string().uuid().optional(),
  outcome: z.enum(HELP_REQUEST_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
export type HelpLogQuery = z.infer<typeof helpLogQuerySchema>;
