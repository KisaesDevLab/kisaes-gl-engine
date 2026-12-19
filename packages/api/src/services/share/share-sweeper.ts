// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Sweeps for peer screen share: TTL/idle session expiry (13.6), approval
// lapse (3.11), Live Help requests (re-alert, expiry, 365-day purge), and
// daily audit-retention purge (12.8). Interval-based with
// the shared scheduler advisory lock, like the other appliance schedulers —
// API and worker can both boot it without double-firing.

import { env } from '../../config/env.js';
import { log } from '../../utils/logger.js';

const SWEEP_INTERVAL_MS = 15_000;
const RETENTION_INTERVAL_MS = 60 * 60_000; // check hourly, purge is idempotent

let sweepTimer: ReturnType<typeof setInterval> | null = null;
let retentionTimer: ReturnType<typeof setInterval> | null = null;

async function sweepOnce(): Promise<void> {
  const shareService = await import('./share.service.js');
  const ended = await shareService.sweepExpiredSessions();
  const lapsed = await shareService.sweepLapsedParticipants();
  if (ended > 0 || lapsed > 0) {
    log.info({ component: 'share-sweeper', event: 'sweep', endedSessions: ended, lapsedParticipants: lapsed });
  }
  // Live Help: re-alert, expire, close requests whose session ended, purge.
  const help = await import('../live-help/help.service.js');
  const h = await help.sweep();
  if (h.realerted + h.expired + h.closed + h.purged > 0) {
    log.info({ component: 'share-sweeper', event: 'help_sweep', ...h });
  }
}

async function retentionOnce(): Promise<void> {
  const shareService = await import('./share.service.js');
  const purged = await shareService.purgeExpiredAudit();
  if (purged > 0) {
    log.info({ component: 'share-sweeper', event: 'retention_purge', sessionsPurged: purged });
  }
}

/** With sharing off there are no sessions, but the Help log still has to
 *  lose rows past 365 days, so only that runs (hourly). */
function startHelpLogPurgeOnly(): void {
  const lockedPurge = async () => {
    const { withSchedulerLock } = await import('../../utils/scheduler-lock.js');
    const help = await import('../live-help/help.service.js');
    await withSchedulerLock('help-log-purge', async () => {
      const purged = await help.purgeOldRequests();
      if (purged > 0) log.info({ component: 'share-sweeper', event: 'help_log_purge', purged });
    });
  };
  retentionTimer = setInterval(() => {
    lockedPurge().catch((err) => log.warn({ component: 'share-sweeper', event: 'help_purge_error', message: err instanceof Error ? err.message : String(err) }));
  }, RETENTION_INTERVAL_MS);
  retentionTimer.unref?.();
}

export function startShareSweeper(): void {
  if (!env.SHARE_ENABLED) {
    startHelpLogPurgeOnly();
    return;
  }
  console.log('[Share] Sweeper registered (15s lifecycle sweep, hourly retention check)');
  const lockedSweep = async () => {
    const { withSchedulerLock } = await import('../../utils/scheduler-lock.js');
    await withSchedulerLock('share-sweeper', sweepOnce);
  };
  const lockedRetention = async () => {
    const { withSchedulerLock } = await import('../../utils/scheduler-lock.js');
    await withSchedulerLock('share-retention', retentionOnce);
  };
  sweepTimer = setInterval(() => {
    lockedSweep().catch((err) => log.warn({ component: 'share-sweeper', event: 'sweep_error', message: err instanceof Error ? err.message : String(err) }));
  }, SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();
  retentionTimer = setInterval(() => {
    lockedRetention().catch((err) => log.warn({ component: 'share-sweeper', event: 'retention_error', message: err instanceof Error ? err.message : String(err) }));
  }, RETENTION_INTERVAL_MS);
  retentionTimer.unref?.();
}

export function stopShareSweeper(): void {
  if (sweepTimer) clearInterval(sweepTimer);
  if (retentionTimer) clearInterval(retentionTimer);
  sweepTimer = null;
  retentionTimer = null;
}
