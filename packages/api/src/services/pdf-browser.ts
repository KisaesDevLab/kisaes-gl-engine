// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * One headless Chromium per process, shared by every HTML-to-PDF path
 * (invoices, report exports, report packs, the Transaction Report,
 * financial statements, portal PDFs).
 *
 * Each launch used to start its own Chromium (200-400 MB), with no limit,
 * so a handful of PDFs at once could push the API container past its
 * memory limit and restart it for every user. Now:
 *
 * - The browser is launched once, lazily, and relaunched if it dies.
 * - At most PDF_RENDER_CONCURRENCY pages render at once (default 2); later
 *   renders wait their turn instead of adding memory.
 * - Multi-section documents get their own browser context (cheap, isolated
 *   cookies and cache), closed when the document is done.
 */

import puppeteer, { type Browser, type BrowserContext, type Page } from 'puppeteer';

const LAUNCH_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  // No component updates, safe-browsing lists or other phone-homes.
  '--disable-background-networking',
];

function renderConcurrency(): number {
  const raw = Number(process.env['PDF_RENDER_CONCURRENCY']);
  return Number.isInteger(raw) && raw >= 1 && raw <= 16 ? raw : 2;
}

// ── shared browser ────────────────────────────────────────────────

let browserPromise: Promise<Browser> | null = null;

export function getSharedBrowser(): Promise<Browser> {
  if (!browserPromise) {
    browserPromise = puppeteer
      .launch({
        headless: true,
        args: LAUNCH_ARGS,
        executablePath: process.env['PUPPETEER_EXECUTABLE_PATH'] || undefined,
      })
      .then((browser) => {
        // If Chromium dies (OOM kill, crash), drop the cached promise so the
        // next render relaunches instead of failing forever.
        browser.on('disconnected', () => {
          browserPromise = null;
        });
        return browser;
      })
      .catch((err: unknown) => {
        // A failed launch must not be cached, or every later PDF fails with
        // the same stale error until restart.
        browserPromise = null;
        throw err;
      });
  }
  return browserPromise;
}

/** Close the shared browser (shutdown and tests). Safe when none is open. */
export async function closeSharedBrowser(): Promise<void> {
  const pending = browserPromise;
  browserPromise = null;
  if (!pending) return;
  try {
    const browser = await pending;
    await browser.close();
  } catch {
    // Launch failed or already closed: nothing to release.
  }
}

// ── render slots ──────────────────────────────────────────────────

let active = 0;
const waiting: Array<() => void> = [];

async function acquireSlot(): Promise<void> {
  if (active < renderConcurrency()) {
    active++;
    return;
  }
  await new Promise<void>((resolve) => waiting.push(resolve));
  // The releaser handed its slot straight to us; `active` is unchanged.
}

function releaseSlot(): void {
  const next = waiting.shift();
  if (next) {
    next();
  } else {
    active--;
  }
}

/** Renders in progress and waiting, for tests and diagnostics. */
export function pdfRenderStats(): { active: number; waiting: number } {
  return { active, waiting: waiting.length };
}

/** Something pages can be opened on: the shared browser or one of its contexts. */
export interface PageSource {
  newPage(): Promise<Page>;
}

/**
 * Open a page, run `fn` on it, close it. Holds one render slot for the
 * whole time, so no more than PDF_RENDER_CONCURRENCY pages exist at once.
 * `source` defaults to the shared browser.
 */
export async function withPdfPage<T>(fn: (page: Page) => Promise<T>, source?: PageSource): Promise<T> {
  await acquireSlot();
  try {
    const from = source ?? (await getSharedBrowser());
    const page = await from.newPage();
    try {
      return await fn(page);
    } finally {
      await page.close().catch(() => undefined);
    }
  } finally {
    releaseSlot();
  }
}

/**
 * A browser context on the shared browser for a document rendered in
 * several sections. Close it when done; that closes only the context,
 * never the shared browser.
 */
export async function openPdfContext(): Promise<BrowserContext> {
  const browser = await getSharedBrowser();
  return browser.createBrowserContext();
}
