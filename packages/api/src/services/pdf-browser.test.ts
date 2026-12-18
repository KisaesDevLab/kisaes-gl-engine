// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// pdf-browser: one Chromium per process, at most PDF_RENDER_CONCURRENCY
// pages at once. puppeteer is mocked; the test counts launches and the
// pages open at the same time.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  launches: 0,
  open: 0,
  maxOpen: 0,
  contexts: 0,
  contextsClosed: 0,
  disconnect: null as null | (() => void),
  failNextLaunch: false,
}));

vi.mock('puppeteer', () => {
  const newPage = async () => {
    state.open++;
    state.maxOpen = Math.max(state.maxOpen, state.open);
    return { close: async () => { state.open--; } };
  };
  return {
    default: {
      launch: async () => {
        state.launches++;
        if (state.failNextLaunch) {
          state.failNextLaunch = false;
          throw new Error('launch failed');
        }
        return {
          newPage,
          on: (ev: string, h: () => void) => { if (ev === 'disconnected') state.disconnect = h; },
          close: async () => undefined,
          createBrowserContext: async () => {
            state.contexts++;
            return { newPage, close: async () => { state.contextsClosed++; } };
          },
        };
      },
    },
  };
});

import { closeSharedBrowser, openPdfContext, pdfRenderStats, withPdfPage } from './pdf-browser.js';

const tick = () => new Promise((r) => setTimeout(r, 5));

beforeEach(async () => {
  await closeSharedBrowser();
  state.launches = 0;
  state.open = 0;
  state.maxOpen = 0;
  delete process.env['PDF_RENDER_CONCURRENCY'];
});

describe('pdf-browser', () => {
  it('launches one browser for many renders and runs at most 2 pages at once', async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => withPdfPage(async () => { await tick(); return i; })),
    );
    expect(results).toEqual([0, 1, 2, 3, 4, 5]);
    expect(state.launches).toBe(1);
    expect(state.maxOpen).toBe(2);
    expect(state.open).toBe(0);
    expect(pdfRenderStats()).toEqual({ active: 0, waiting: 0 });
  });

  it('honours PDF_RENDER_CONCURRENCY', async () => {
    process.env['PDF_RENDER_CONCURRENCY'] = '3';
    await Promise.all(Array.from({ length: 7 }, () => withPdfPage(async () => { await tick(); })));
    expect(state.maxOpen).toBe(3);
  });

  it('frees the slot and closes the page when a render throws', async () => {
    await expect(withPdfPage(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(state.open).toBe(0);
    expect(pdfRenderStats()).toEqual({ active: 0, waiting: 0 });
  });

  it('relaunches after the browser disconnects or a launch fails', async () => {
    await withPdfPage(async () => undefined);
    state.disconnect?.();
    await withPdfPage(async () => undefined);
    expect(state.launches).toBe(2);

    await closeSharedBrowser();
    state.failNextLaunch = true;
    await expect(withPdfPage(async () => undefined)).rejects.toThrow('launch failed');
    await withPdfPage(async () => undefined);
    expect(state.launches).toBe(4);
    expect(pdfRenderStats()).toEqual({ active: 0, waiting: 0 });
  });

  it('gives multi-section documents a context on the shared browser', async () => {
    const ctx = await openPdfContext();
    await Promise.all([1, 2, 3].map(() => withPdfPage(async () => { await tick(); }, ctx)));
    await ctx.close();
    expect(state.launches).toBe(1);
    expect(state.contextsClosed).toBe(state.contexts);
    expect(state.maxOpen).toBe(2);
  });
});
