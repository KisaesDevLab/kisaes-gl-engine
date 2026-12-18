// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { withPdfPage, type PageSource } from './pdf-browser.js';
import { renderInWorker } from './pdf-worker-link.js';

/** One HTML document to print, as plain data, so another process can do it. */
export interface PdfRenderSpec {
  html: string;
  /**
   * What the page may load besides the document itself (about: and data:):
   * nothing, local files, or http(s) pictures from anywhere but link-local
   * and cloud metadata addresses. Scripts run only with 'web'.
   */
  allow: 'nothing' | 'files' | 'web';
  landscape?: boolean;
  /** All four margins, e.g. '0.5in'. */
  margin?: string | { top: string; bottom: string; left: string; right: string };
  format?: 'Letter' | 'A4';
  /** Paper, orientation and margins come from the document's CSS @page rule; waits for its fonts. */
  cssPage?: boolean;
}

// SSRF guard for the rendered page's subresource fetches (logo/image
// URLs come from tenant-editable theme JSON). Only http(s) to
// non-link-local hosts is allowed; cloud metadata endpoints are the
// concrete target here.
function isBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'metadata.google.internal' || host === 'metadata.goog') return true;
  if (host.startsWith('169.254.')) return true; // IPv4 link-local (AWS/GCP/Azure metadata)
  if (host.startsWith('fe80:')) return true; // IPv6 link-local
  if (host === 'fd00:ec2::254') return true; // AWS IMDSv2 IPv6
  return false;
}

/** Whether a page printed with `allow` may load `rawUrl`. */
export function mayLoad(rawUrl: string, allow: PdfRenderSpec['allow']): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol === 'about:' || url.protocol === 'data:') return true;
  if (allow === 'files') return url.protocol === 'file:';
  if (allow === 'web') return (url.protocol === 'http:' || url.protocol === 'https:') && !isBlockedHost(url.hostname);
  return false;
}

/**
 * Print in this process. `source` is the shared browser unless the caller has
 * its own context.
 */
export function renderPdfHere(spec: PdfRenderSpec, source?: PageSource): Promise<Buffer> {
  return withPdfPage(async (page) => {
    // Defense-in-depth for stored XSS in user-supplied data (memos, addresses,
    // document numbers) and letter bodies rendered verbatim: even if markup
    // slips past escaping, with scripts off and the network closed it can
    // neither execute nor send anything out during rendering.
    if (spec.allow !== 'web') await page.setJavaScriptEnabled(false);
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (mayLoad(req.url(), spec.allow)) void req.continue();
      else void req.abort();
    });
    await page.setContent(spec.html, { waitUntil: 'load' });
    if (spec.cssPage) {
      await page.evaluateHandle('document.fonts.ready').catch(() => undefined);
      return Buffer.from(await page.pdf({ preferCSSPageSize: true, printBackground: true }));
    }
    const m = spec.margin ?? '0.5in';
    return Buffer.from(await page.pdf({
      format: spec.format ?? 'Letter',
      landscape: spec.landscape ?? false,
      margin: typeof m === 'string' ? { top: m, bottom: m, left: m, right: m } : m,
      printBackground: true,
    }));
  }, source);
}

/**
 * Print to PDF: in the worker process when one offers it (pdf-worker-link.ts),
 * so a large document doesn't take memory and processor time from the API's
 * other users; otherwise in this process.
 */
export async function renderPdf(spec: PdfRenderSpec, source?: PageSource): Promise<Buffer> {
  return (await renderInWorker(spec)) ?? renderPdfHere(spec, source);
}
