// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// The API and the worker are two processes; here they are two copies of the
// module on one fake Redis. Printing itself is faked.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const fake = vi.hoisted(() => ({
  store: new Map<string, Buffer>(),
  list: [] as string[],
  down: false,
  seen: [] as Buffer[],
}));

vi.mock('ioredis', () => {
  class Redis {
    status = 'wait';
    private closed = false;
    on() { return this; }
    async connect() { if (fake.down) throw new Error('down'); this.status = 'ready'; }
    disconnect() { this.closed = true; this.status = 'end'; }
    private up() { if (fake.down || this.closed) throw new Error('Connection is closed.'); }
    async get(k: string) { this.up(); return fake.store.get(k)?.toString() ?? null; }
    async getBuffer(k: string) { this.up(); return fake.store.get(k) ?? null; }
    async getdelBuffer(k: string) { this.up(); const v = fake.store.get(k) ?? null; fake.store.delete(k); return v; }
    async set(k: string, v: string | Buffer) { this.up(); const b = Buffer.from(v as string); fake.seen.push(b); fake.store.set(k, b); return 'OK'; }
    async exists(k: string) { this.up(); return fake.store.has(k) ? 1 : 0; }
    async del(...ks: string[]) { this.up(); ks.forEach((k) => fake.store.delete(k)); return ks.length; }
    async lpush(_k: string, id: string) { this.up(); fake.list.unshift(id); return fake.list.length; }
    async brpop(k: string) {
      this.up();
      const id = fake.list.pop();
      if (id) return [k, id];
      await new Promise((r) => setTimeout(r, 5));
      return null;
    }
  }
  return { default: Redis };
});
vi.mock('../desktop/profile.js', async (original) => ({ ...(await original<typeof import('../desktop/profile.js')>()), redisEnabled: () => true }));
vi.mock('./pdf-browser.js', () => ({ closeSharedBrowser: async () => undefined }));

type Link = typeof import('./pdf-worker-link.js');
const load = async (): Promise<Link> => { vi.resetModules(); return import('./pdf-worker-link.js'); };
const spec = { html: '<p>Secret Client LLC</p>', allow: 'nothing' as const, landscape: true };

let api: Link;
let worker: Link;
let close: (() => Promise<void>) | undefined;

beforeEach(async () => {
  fake.store.clear(); fake.list.length = 0; fake.seen.length = 0; fake.down = false;
  api = await load();
  worker = await load();
});
afterEach(async () => {
  fake.down = false;
  await close?.();
  close = undefined;
  api._resetPdfWorkerLinkForTests();
  delete process.env['PDF_RENDER_IN_WORKER'];
});

const offer = async (render: Parameters<Link['startPdfRenderWorker']>[0]) => {
  const h = await worker.startPdfRenderWorker(render);
  close = h ? () => h.close() : undefined;
  return h;
};

describe('PDF rendering by the worker', () => {
  it('prints the same request in the worker and leaves nothing readable or left over in Redis', async () => {
    const got: unknown[] = [];
    await offer(async (s) => { got.push(s); return Buffer.from('%PDF-1.7 Secret Client LLC'); });
    expect((await api.renderInWorker(spec))?.toString()).toBe('%PDF-1.7 Secret Client LLC');
    expect(got).toEqual([spec]);
    expect(Buffer.concat(fake.seen).includes('Secret Client')).toBe(false);
    expect([...fake.store.keys()]).toEqual(['mybooks:pdf:worker']);
  });

  it('gives each caller its own document, more of them than the worker takes at once', async () => {
    let now = 0, most = 0;
    await offer(async (s) => {
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, 10));
      now--;
      return Buffer.from(`pdf ${s.html}`);
    });
    await api.renderInWorker(spec); // connects
    const all = await Promise.all(Array.from({ length: 12 }, (_, i) => api.renderInWorker({ ...spec, html: `doc ${i}` })));
    expect(all.map(String)).toEqual(Array.from({ length: 12 }, (_, i) => `pdf doc ${i}`));
    expect(most).toBeLessThanOrEqual(4);
  });

  it('answers null, so the API prints, with no worker, Redis down, or the worker switched off', async () => {
    expect(await api.renderInWorker(spec)).toBeNull();
    process.env['PDF_RENDER_IN_WORKER'] = '0';
    expect(await offer(async () => Buffer.from('x'))).toBeNull();
    expect(await api.renderInWorker(spec)).toBeNull();
    fake.down = true;
    expect(await api.renderInWorker(spec)).toBeNull();
  });

  it('answers null when the worker cannot print it, or stops part-way', async () => {
    await offer(async () => { throw new Error('chromium crashed'); });
    expect(await api.renderInWorker(spec)).toBeNull();
    await close?.();
    close = undefined;

    fake.store.set('mybooks:pdf:worker', Buffer.from('1')); // was here a moment ago
    const asked = api.renderInWorker(spec);
    setTimeout(() => fake.store.delete('mybooks:pdf:worker'), 50);
    expect(await asked).toBeNull();
    expect([...fake.store.keys()]).toEqual([]);
  });

  it('refuses a reply that was altered or belongs to another request', async () => {
    await offer(async () => Buffer.from('%PDF good'));
    const set = fake.store.set.bind(fake.store);
    const spy = vi.spyOn(fake.store, 'set').mockImplementation((k, v) => {
      if (k.startsWith('mybooks:pdf:out:')) v[v.length - 1]! ^= 1;
      return set(k, v);
    });
    expect(await api.renderInWorker(spec)).toBeNull();
    spy.mockRestore();
  });

  it('leaves very large documents to the API, and does not offer from a small container', async () => {
    let printed = 0;
    await offer(async () => { printed++; return Buffer.from('x'); });
    expect(await api.renderInWorker({ ...spec, html: 'x'.repeat(1_500_001) })).toBeNull();
    expect(printed).toBe(0);
    const MB = 1024 * 1024;
    expect([512, 768].map((m) => worker.enoughMemoryToPrint(m * MB))).toEqual([false, true]);
    expect(worker.enoughMemoryToPrint(0)).toBe(true);
    expect(worker.enoughMemoryToPrint(18446744073709552000)).toBe(true);
  });

  it('a worker never sends its own documents to itself', async () => {
    await offer(async () => Buffer.from('x'));
    expect(await worker.renderInWorker(spec)).toBeNull();
  });
});
